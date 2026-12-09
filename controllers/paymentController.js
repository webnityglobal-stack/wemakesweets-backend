// controllers/paymentController.js

const mongoose = require("mongoose");
const Order = require("../models/order");
const Payment = require("../models/payment");
const Product = require("../models/product");
const User = require("../models/user");
const Address = require("../models/address");

const {
  createCheckout,
  fetchFastRROrderDetails,
} = require("../services/fastrrService");

const { verifyHmac } = require("../utils/fastrrHmac");

const {
  createShiprocketOrder,
} = require("../services/shiprocketService");

const whatsappService = require("../services/whatsappService");
const {
  autoLinkSingleOrderIfUserExists,
  findUserByPhone,
} = require("../utils/guestOrderLinker");

const STALE_ONLINE_PAYMENT_TIMEOUT_MS = 30 * 60 * 1000;
const inFlightSyncs = new Map();
const inFlightWebhookLocks = new Map();

const inferIndianStateFromPincode = (pincode) => {
  const clean = String(pincode || "").replace(/\D/g, "");
  if (clean.length < 2) return null;
  const p2 = Number(clean.slice(0, 2));
  if (p2 === 11) return "Delhi";
  if (p2 === 12 || p2 === 13) return "Haryana";
  if (p2 >= 14 && p2 <= 16) return "Punjab";
  if (p2 === 17) return "Himachal Pradesh";
  if (p2 === 18 || p2 === 19) return "Jammu and Kashmir";
  if (p2 >= 20 && p2 <= 28) return "Uttar Pradesh";
  if (p2 >= 30 && p2 <= 34) return "Rajasthan";
  if (p2 >= 36 && p2 <= 39) return "Gujarat";
  if (p2 >= 40 && p2 <= 44) return "Maharashtra";
  if (p2 >= 45 && p2 <= 48) return "Madhya Pradesh";
  if (p2 === 49) return "Chhattisgarh";
  if (p2 === 50) return "Telangana";
  if (p2 >= 51 && p2 <= 53) return "Andhra Pradesh";
  if (p2 >= 56 && p2 <= 59) return "Karnataka";
  if (p2 >= 60 && p2 <= 64) return "Tamil Nadu";
  if (p2 >= 67 && p2 <= 69) return "Kerala";
  if (p2 >= 70 && p2 <= 74) return "West Bengal";
  if (p2 >= 75 && p2 <= 77) return "Odisha";
  if (p2 === 78) return "Assam";
  if (p2 >= 80 && p2 <= 85) return "Bihar";
  return null;
};

const isStalePendingPayment = (order, payment = null) => {
  const refDate =
    payment?.updatedAt ||
    payment?.createdAt ||
    order?.updatedAt ||
    order?.createdAt;
  if (!refDate) return false;
  const ageMs = Date.now() - new Date(refDate).getTime();
  return Number.isFinite(ageMs) && ageMs >= STALE_ONLINE_PAYMENT_TIMEOUT_MS;
};

const extractOrderIdFromRedirectUrl = (urlStr) => {
  if (!urlStr || typeof urlStr !== "string") return null;
  try {
    const parsed = new URL(urlStr);
    const oid = parsed.searchParams.get("orderId");
    return oid ? oid.trim() : null;
  } catch (_) {
    const match = urlStr.match(/[?&]orderId=([^&#]+)/i);
    return match ? decodeURIComponent(match[1]).trim() : null;
  }
};

// =====================================================
// HELPER: GET USER ID
// =====================================================

const getUserId = (req) => {
  return (
    req.userId ||
    req.user?.userId ||
    req.user?.id ||
    req.user?._id

    
  );
  
};



// =====================================================
// HELPER: FIRST AVAILABLE VALUE
// =====================================================

const getFirstValue = (...values) => {
  for (const value of values) {
    if (
      value !== undefined &&
      value !== null &&
      value !== ""
    ) {
      return value;
    }
  }

  return null;
};

// =====================================================
// HELPER: IS COD
// =====================================================

const isCODPayment = (paymentType) => {
  if (!paymentType) return false;
  const value = String(paymentType || "")
    .trim()
    .toUpperCase();

  return (
    value === "COD" ||
    value === "CASH_ON_DELIVERY" ||
    value === "CASH ON DELIVERY" ||
    value === "CASH-ON-DELIVERY" ||
    value === "CASH" ||
    value.includes("COD") ||
    value.includes("CASH ON DELIVERY")
  );
};

// =====================================================
// HELPER: NORMALIZE PHONE
// =====================================================

const normalizePhone = (phone) => {
  if (!phone) {
    return "9999999999";
  }

  const digits = String(phone).replace(/\D/g, "");
  const normalized = digits.slice(-10);

  if (!/^\d{10}$/.test(normalized)) {
    return "9999999999";
  }

  return normalized;
};

// =====================================================
// HELPER: PARSE ADDRESS DATA
// =====================================================

const parseAddressData = (sourceAddress, fallbackUser = null) => {
  if (!sourceAddress && !fallbackUser) return null;

  const addr = sourceAddress || {};
  const user = fallbackUser || {};

  const rawAddress = String(
    addr.line1 ||
      addr.address1 ||
      addr.address_1 ||
      addr.address_line_1 ||
      addr.address ||
      addr.address_line1 ||
      addr.full_address ||
      addr.street_address ||
      addr.street ||
      ""
  ).trim();

  // If there's no real address or it's just the placeholder "Customer Address",
  // do NOT invent a fake static address.
  if (!rawAddress || rawAddress === "Customer Address") {
    return null;
  }

  const rawFullName = [
    addr.first_name || addr.firstName,
    addr.last_name || addr.lastName,
  ]
    .filter(Boolean)
    .join(" ")
    .trim();

  const name =
    String(
      addr.name ||
        rawFullName ||
        addr.customer_name ||
        addr.customerName ||
        user.name ||
        ""
    ).trim() || "Customer";

  const phone = normalizePhone(
    addr.phone ||
      addr.mobile ||
      addr.phone_number ||
      addr.phoneNumber ||
      user.phone ||
      "9999999999"
  );

  const email = String(addr.email || user.email || "").trim();

  const address = rawAddress;

  const address2 = String(
    addr.line2 ||
      addr.address2 ||
      addr.address_2 ||
      addr.address_line_2 ||
      addr.address_line2 ||
      addr.landmark ||
      ""
  ).trim();

  const city = String(addr.city || addr.town || "").trim() || "Meerut";

  const pincode =
    String(
      addr.pincode ||
        addr.pin_code ||
        addr.zip ||
        addr.postal_code ||
        addr.postalCode ||
        addr.zipcode ||
        ""
    ).trim() || "250002";

  const state =
    String(addr.state || addr.province || "").trim() ||
    inferIndianStateFromPincode(pincode) ||
    "Uttar Pradesh";

  const country = String(addr.country || "").trim() || "India";

  return {
    name,
    phone,
    email,
    address,
    address2,
    city,
    state,
    pincode,
    country,
  };
};

// =====================================================
// HELPER: RESOLVE & SAVE ORDER ADDRESS
// =====================================================

const extractNestedAddress = (payload) => {
  if (!payload || typeof payload !== "object") return null;
  return (
    payload.shipping_address ||
    payload.result?.shipping_address ||
    payload.data?.shipping_address ||
    payload.result?.data?.shipping_address ||
    payload.order?.shipping_address ||
    payload.result?.order?.shipping_address ||
    payload.billing_address ||
    payload.result?.billing_address ||
    payload.data?.billing_address ||
    payload.order?.billing_address ||
    payload.customer_details?.shipping_address ||
    payload.result?.customer_details?.shipping_address ||
    null
  );
};

const resolveAndSaveOrderAddress = async (
  order,
  checkoutOrderDetails = null,
  webhookData = null
) => {
  try {
    // 1. Try checkoutOrderDetails (FastRR checkout order details)
    const checkoutAddress = extractNestedAddress(checkoutOrderDetails);

    // 2. Try webhookData (FastRR webhook)
    const webhookAddress = extractNestedAddress(webhookData);

    // 3. Try payment gatewayResponse
    let paymentAddress = null;
    if (order.paymentId) {
      const p = await Payment.findById(order.paymentId).lean();
      paymentAddress = extractNestedAddress(p?.gatewayResponse);
    }

    // 4. Try order.shippingAddress IF it has a real address
    const orderAddress =
      order.shippingAddress &&
      order.shippingAddress.address &&
      order.shippingAddress.address !== "Customer Address"
        ? order.shippingAddress
        : null;

    // 5. Try saved Address in DB
    let dbAddress = null;
    if (order.user) {
      dbAddress = await Address.findOne({ user: order.user })
        .sort({ isDefault: -1, updatedAt: -1 })
        .lean();
    }

    // 6. Try user's previous order with a valid address
    let lastOrderAddress = null;
    if (order.user) {
      const lastOrder = await Order.findOne({
        user: order.user,
        _id: { $ne: order._id },
        "shippingAddress.address": {
          $exists: true,
          $nin: [null, "", "Customer Address"],
        },
      })
        .sort({ createdAt: -1 })
        .lean();

      if (lastOrder?.shippingAddress?.address) {
        lastOrderAddress = lastOrder.shippingAddress;
      }
    }

    // 7. Try user profile & FastRR customer_details fallback
    let userDoc = null;
    if (order.user) {
      userDoc = await User.findById(order.user).lean();
    }
    const customerDetails =
      checkoutOrderDetails?.result?.customer_details ||
      checkoutOrderDetails?.customer_details ||
      checkoutOrderDetails?.data?.customer_details ||
      webhookData?.customer_details ||
      webhookData?.data?.customer_details ||
      webhookData?.customer ||
      null;
    const fallbackUser = userDoc || customerDetails || null;

    const hasValidAddress = (a) => {
      if (!a || typeof a !== "object") return false;
      const line = String(
        a.line1 ||
          a.address1 ||
          a.address_1 ||
          a.address_line_1 ||
          a.address ||
          a.address_line1 ||
          a.full_address ||
          a.street_address ||
          a.street ||
          ""
      ).trim();
      return Boolean(line && line !== "Customer Address");
    };

    // Precedence:
    // 1. Live FastRR Checkout Address (user selected/confirmed in the checkout modal)
    // 2. FastRR Webhook Address
    // 3. Payment Gateway Response Address
    // 4. Order's existing address (if valid)
    // 5. User's saved DB address
    // 6. User's last order address
    const candidate =
      (hasValidAddress(checkoutAddress) ? checkoutAddress : null) ||
      (hasValidAddress(webhookAddress) ? webhookAddress : null) ||
      (hasValidAddress(paymentAddress) ? paymentAddress : null) ||
      (hasValidAddress(orderAddress) ? orderAddress : null) ||
      (hasValidAddress(dbAddress) ? dbAddress : null) ||
      (hasValidAddress(lastOrderAddress) ? lastOrderAddress : null);

    if (!candidate) {
      console.log(`[Address] No valid address candidate found yet for order ${order.orderId}`);
      return false;
    }

    const parsed = parseAddressData(candidate, fallbackUser);

    if (parsed) {
      order.shippingAddress = parsed;
      order.markModified("shippingAddress");
      await order.save();

      // Auto-link guest order if an account already exists for this mobile number
      if (!order.user && parsed.phone) {
        await autoLinkSingleOrderIfUserExists(order);
      }

      // Persist to user's Address collection so future checkouts automatically have it
      if (order.user && parsed.address && parsed.address !== "Customer Address") {
        try {
          await Address.findOneAndUpdate(
            { user: order.user, pincode: parsed.pincode, address: parsed.address },
            {
              user: order.user,
              name: parsed.name,
              phone: parsed.phone,
              email: parsed.email,
              address: parsed.address,
              address2: parsed.address2 || "",
              city: parsed.city,
              state: parsed.state,
              pincode: parsed.pincode,
              country: parsed.country || "India",
              isDefault: true,
            },
            { upsert: true, new: true }
          );
        } catch (saveAddrErr) {
          console.warn("[Address] Could not auto-persist address to Address collection:", saveAddrErr.message);
        }
      }

      console.log(
        `[Address] Order ${order.orderId} shippingAddress saved:`,
        parsed.name,
        parsed.address,
        parsed.city,
        parsed.pincode
      );
      return true;
    }

    return false;
  } catch (err) {
    console.warn(
      `[Address] Failed to resolve address for ${order.orderId}:`,
      err.message
    );
    return false;
  }
};

// Backward compatible wrapper
const updateOrderAddressFromFastRR = async (
  order,
  checkoutOrderDetails
) => {
  return await resolveAndSaveOrderAddress(order, checkoutOrderDetails, null);
};

// =====================================================
// HELPER: CHECK PAYMENT SUCCESS STATUS
// =====================================================

const isPaymentSuccessful = (
  statusStr,
  checkoutDetails = null,
  webhookData = null
) => {
  const successValues = [
    "SUCCESS",
    "PAID",
    "COMPLETED",
    "SUCCESSFUL",
    "CHARGED",
    "CAPTURED",
    "SETTLED",
    "ORDER_CREATED",
    "ORDER_CONFIRMED",
    "CONFIRMED",
    "ORDER_PLACED",
    "PLACED",
    "PAYMENT_SUCCESS",
    "PAYMENT_SUCCESSFUL",
    "PAYMENT_CAPTURED",
  ];

  // Never treat an explicitly failed/cancelled payload as successful
  if (isPaymentFailed(statusStr, checkoutDetails, webhookData)) {
    return false;
  }

  if (
    statusStr &&
    successValues.includes(String(statusStr).trim().toUpperCase())
  ) {
    return true;
  }

  const cdCandidates = [
    checkoutDetails?.result?.status,
    checkoutDetails?.result?.payment_status,
    checkoutDetails?.result?.order_status,
    checkoutDetails?.result?.latest_stage,
    checkoutDetails?.result?.data?.status,
    checkoutDetails?.result?.data?.payment_status,
    checkoutDetails?.result?.data?.latest_stage,
    checkoutDetails?.status,
    checkoutDetails?.payment_status,
    checkoutDetails?.order_status,
    checkoutDetails?.latest_stage,
    checkoutDetails?.data?.status,
    checkoutDetails?.data?.payment_status,
    checkoutDetails?.data?.latest_stage,
    checkoutDetails?.data?.payment_details?.payment_status,
  ];
  if (
    cdCandidates.some((s) =>
      successValues.includes(String(s || "").trim().toUpperCase())
    )
  ) {
    return true;
  }

  const payments =
    checkoutDetails?.result?.payments ||
    checkoutDetails?.payments ||
    checkoutDetails?.data?.payments;
  if (Array.isArray(payments) && payments.length > 0) {
    const hasSuccess = payments.some((p) => {
      const pStatus = String(
        p?.payment_status || p?.status || ""
      )
        .trim()
        .toUpperCase();
      return successValues.includes(pStatus);
    });
    if (hasSuccess) return true;
  }

  const whCandidates = [
    webhookData?.status,
    webhookData?.result?.status,
    webhookData?.data?.status,
    webhookData?.latest_stage,
    webhookData?.result?.latest_stage,
    webhookData?.data?.latest_stage,
    webhookData?.payment_status,
    webhookData?.result?.payment_status,
    webhookData?.data?.payment_status,
    webhookData?.data?.payment_details?.payment_status,
    webhookData?.payment_details?.payment_status,
    webhookData?.payment_details?.status,
    webhookData?.paymentDetails?.payment_status,
    webhookData?.paymentDetails?.status,
    webhookData?.order_status,
    webhookData?.data?.order_status,
  ];
  if (
    whCandidates.some((s) =>
      successValues.includes(String(s || "").trim().toUpperCase())
    )
  ) {
    return true;
  }

  const whEvent = String(
    webhookData?.event || webhookData?.event_type || webhookData?.type || ""
  )
    .trim()
    .toLowerCase();
  if (
    whEvent.includes("order.paid") ||
    whEvent.includes("order.created") ||
    whEvent.includes("order.confirmed") ||
    whEvent.includes("order.placed") ||
    whEvent.includes("order.successful") ||
    whEvent.includes("payment.success") ||
    whEvent.includes("payment.captured") ||
    whEvent.includes("payment.paid") ||
    whEvent.includes("checkout.completed")
  ) {
    return true;
  }

  return false;
};

// =====================================================
// HELPER: CHECK PAYMENT FAILED STATUS
// =====================================================

const isPaymentFailed = (
  statusStr,
  checkoutDetails = null,
  webhookData = null
) => {
  const failValues = [
    "FAILED",
    "FAILURE",
    "CANCELLED",
    "CANCELED",
    "DECLINED",
    "EXPIRED",
    "USER_DROPPED",
    "DROPPED",
    "ABORTED",
    "PAYMENT_FAILED",
    "ORDER_CANCELLED",
    "REJECTED",
    "BOUNCED",
    "DISMISSED",
    "CANCEL",
    "VOID",
  ];

  if (
    statusStr &&
    failValues.includes(String(statusStr).trim().toUpperCase())
  ) {
    return true;
  }

  const cdCandidates = [
    checkoutDetails?.result?.payment_status,
    checkoutDetails?.result?.status,
    checkoutDetails?.result?.order_status,
    checkoutDetails?.result?.data?.status,
    checkoutDetails?.result?.data?.payment_status,
    checkoutDetails?.payment_status,
    checkoutDetails?.status,
    checkoutDetails?.order_status,
    checkoutDetails?.data?.status,
    checkoutDetails?.data?.payment_status,
  ];
  if (
    cdCandidates.some((s) =>
      failValues.includes(String(s || "").trim().toUpperCase())
    )
  ) {
    return true;
  }

  const payments =
    checkoutDetails?.result?.payments ||
    checkoutDetails?.payments ||
    checkoutDetails?.data?.payments;
  if (Array.isArray(payments) && payments.length > 0) {
    const hasFailed = payments.some((p) => {
      const pStatus = String(
        p?.payment_status || p?.status || ""
      )
        .trim()
        .toUpperCase();
      return failValues.includes(pStatus);
    });
    if (hasFailed) return true;
  }

  const whCandidates = [
    webhookData?.status,
    webhookData?.result?.status,
    webhookData?.data?.status,
    webhookData?.latest_stage,
    webhookData?.result?.latest_stage,
    webhookData?.data?.latest_stage,
    webhookData?.payment_status,
    webhookData?.result?.payment_status,
    webhookData?.data?.payment_status,
    webhookData?.data?.payment_details?.payment_status,
    webhookData?.payment_details?.status,
    webhookData?.paymentDetails?.status,
    webhookData?.order_status,
    webhookData?.data?.order_status,
  ];
  if (
    whCandidates.some((s) =>
      failValues.includes(String(s || "").trim().toUpperCase())
    )
  ) {
    return true;
  }

  const whEvent = String(
    webhookData?.event || webhookData?.event_type || webhookData?.type || ""
  )
    .trim()
    .toLowerCase();
  if (
    whEvent.includes("cancelled") ||
    whEvent.includes("canceled") ||
    whEvent.includes("failed") ||
    whEvent.includes("dismissed") ||
    whEvent.includes("declined") ||
    whEvent.includes("expired") ||
    whEvent.includes("dropped")
  ) {
    return true;
  }

  return false;
};

// =====================================================
// HELPER: MARK ORDER AND PAYMENT FAILED & CANCELLED
// =====================================================

const markOrderAndPaymentFailed = async (
  order,
  payment,
  reason = "Payment cancelled / failed",
  gatewayResponse = null
) => {
  try {
    const failReason = reason || "Payment cancelled / failed";

    // COD CHECK: Cash on Delivery ke time par payment status kabhi bhi FAILED nahi ho sakta
    const isCOD =
      order?.paymentMethod === "COD" ||
      payment?.paymentMethod === "COD";

    // Do not override already confirmed / paid / delivered / shipped orders
    if (
      order &&
      ["CONFIRMED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(
        String(order.orderStatus || "").toUpperCase()
      ) &&
      (String(order.paymentStatus || "").toUpperCase() === "PAID" || isCOD)
    ) {
      console.warn(
        `[markOrderAndPaymentFailed] Skipped: Order ${order.orderId} is ${order.paymentMethod} / ${order.orderStatus}`
      );
      return;
    }

    if (payment) {
      if (!isCOD) {
        payment.status = "FAILED";
        payment.failureReason = failReason;
      } else if (payment.status !== "PAID") {
        // COD order payment is cash on delivery — stays PENDING
        payment.status = "PENDING";
      }
      if (gatewayResponse) {
        payment.gatewayResponse = gatewayResponse;
      }
      await payment.save();
    } else if (order) {
      // Payment document nahi mila — try karo order se find karke
      try {
        const foundPayment = await Payment.findOne({ order: order._id });
        if (foundPayment && foundPayment.status !== "PAID") {
          if (!isCOD && foundPayment.paymentMethod !== "COD") {
            foundPayment.status = "FAILED";
            foundPayment.failureReason = failReason;
          } else {
            foundPayment.status = "PENDING";
          }
          if (gatewayResponse) {
            foundPayment.gatewayResponse = gatewayResponse;
          }
          await foundPayment.save();
          console.log(
            `[markOrderAndPaymentFailed] Payment found via order and updated for order ${order.orderId}`
          );
        }
      } catch (pErr) {
        console.warn("[markOrderAndPaymentFailed] Could not find/update payment by order:", pErr.message);
      }
    }

    if (order) {
      if (!isCOD) {
        order.paymentStatus = "FAILED";
      } else if (order.paymentStatus !== "PAID") {
        // COD order payment stays PENDING
        order.paymentStatus = "PENDING";
      }
      order.orderStatus = "CANCELLED";
      order.cancellationReason = failReason;
      if (!order.cancelledAt) {
        order.cancelledAt = new Date();
      }
      await order.save();

      // Ensure delivery address is resolved if missing
      if (
        !order.shippingAddress ||
        !order.shippingAddress.address ||
        order.shippingAddress.address === "Customer Address"
      ) {
        await resolveAndSaveOrderAddress(order, null, gatewayResponse);
      }
    }

    console.log(
      `[markOrderAndPaymentFailed] Order ${order?.orderId} marked CANCELLED, paymentStatus=${order?.paymentStatus}. Reason: ${failReason}`
    );
  } catch (err) {
    console.error("[markOrderAndPaymentFailed] Error:", err.message);
  }
};

// =====================================================
// FETCH + SAVE FASTRR CHECKOUT ADDRESS
// =====================================================

const fetchAndSaveCheckoutAddress = async (order, payment) => {
  try {
    if (!payment?.gatewayOrderId) {
      console.log(
        "FastRR gateway order ID not available. Address cannot be fetched yet."
      );
      return null;
    }

    const checkoutDetails = await fetchFastRROrderDetails(
      String(payment.gatewayOrderId)
    );

    await resolveAndSaveOrderAddress(order, checkoutDetails, null);

    return checkoutDetails;
  } catch (error) {
    console.error(
      "FETCH FASTRR CHECKOUT ADDRESS ERROR:",
      error?.response?.data || error.message
    );
    return null;
  }
};

// =====================================================
// SHIPROCKET PAYLOAD
// =====================================================

const isValidEmail = (email) =>
  typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

const formatShiprocketOrderDate = (dateVal) => {
  const d = dateVal ? new Date(dateVal) : new Date();
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 16).replace("T", " ");
  }
  return d.toISOString().slice(0, 16).replace("T", " ");
};

const buildShiprocketOrderPayload = (order, paymentMethod) => {
  const address = order.shippingAddress || {};

  const phone = normalizePhone(
    address.phone || order.user?.phone || ""
  );

  const shippableItems = (order.items || []).filter(
    (item) =>
      !/delivery/i.test(item.name || "") &&
      !/shipping/i.test(item.name || "") &&
      String(item.variantId) !== "9999999999"
  );

  const itemsToShip =
    shippableItems.length > 0 ? shippableItems : order.items || [];

  if (!itemsToShip.length) {
    throw new Error(`No shippable items found for order ${order.orderId}`);
  }

  const usedSkus = new Set();
  const shiprocketItems = itemsToShip.map((item, idx) => {
    const baseSku =
      String(
        item.sku ||
          item.product?._id?.toString() ||
          item.product?.toString() ||
          `SKU-${item.variantId || order.orderId}`
      ).trim() || `SKU-${idx + 1}`;
    let uniqueSku = baseSku;
    if (usedSkus.has(uniqueSku)) {
      uniqueSku = `${baseSku}-${idx + 1}`;
    }
    usedSkus.add(uniqueSku);

    return {
      name: item.name || "Sweet Item",
      sku: uniqueSku,
      units: Math.max(1, Number(item.quantity) || 1),
      selling_price: Math.max(0, Number(item.price) || 0),
    };
  });

  const totalPackageWeightRaw = itemsToShip.reduce((total, item) => {
    const weight = Number(item.weight || 0);
    const quantity = Number(item.quantity || 1);
    return total + weight * quantity;
  }, 0);

  // Variant weights in catalog are stored in grams (e.g., 250, 500, 1000) while
  // Shiprocket /orders/create/adhoc expects kilograms. Convert values >= 20 to kg.
  const normalizedWeightKg =
    totalPackageWeightRaw >= 20
      ? Number((totalPackageWeightRaw / 1000).toFixed(3))
      : Number(totalPackageWeightRaw);

  const firstPackageItem = itemsToShip[0] || {};

  const packageLength =
    Number.isFinite(Number(firstPackageItem.length)) &&
    Number(firstPackageItem.length) > 0
      ? Number(firstPackageItem.length)
      : Number(process.env.SHIPROCKET_PACKAGE_LENGTH) || 10;

  const packageBreadth =
    Number.isFinite(Number(firstPackageItem.breadth)) &&
    Number(firstPackageItem.breadth) > 0
      ? Number(firstPackageItem.breadth)
      : Number(process.env.SHIPROCKET_PACKAGE_BREADTH) || 10;

  const packageHeight =
    Number.isFinite(Number(firstPackageItem.height)) &&
    Number(firstPackageItem.height) > 0
      ? Number(firstPackageItem.height)
      : Number(process.env.SHIPROCKET_PACKAGE_HEIGHT) || 10;

  const packageWeight =
    Number.isFinite(normalizedWeightKg) && normalizedWeightKg > 0
      ? Math.max(0.1, normalizedWeightKg)
      : Number(process.env.SHIPROCKET_PACKAGE_WEIGHT) || 0.5;

  const isCOD =
    String(paymentMethod || "")
      .trim()
      .toUpperCase() === "COD";

  const billingName =
    String(address.name || order.user?.name || "").trim() || "Customer";
  const billingAddr = String(address.address || "").trim();
  if (!billingAddr || billingAddr === "Customer Address") {
    throw new Error(
      `Shipping address is missing or incomplete for order ${order.orderId}`
    );
  }
  const billingCity = String(address.city || "").trim() || "Meerut";
  const billingPincode =
    String(address.pincode || "")
      .replace(/\D/g, "")
      .slice(0, 6) || "250002";
  const billingState = String(address.state || "").trim() || "Uttar Pradesh";

  const fallbackEmail =
    process.env.SHIPROCKET_FALLBACK_EMAIL || "orders@wemakesweets.com";
  const rawEmail = String(address.email || order.user?.email || "").trim();
  const billingEmail = isValidEmail(rawEmail) ? rawEmail : fallbackEmail;

  const shippingCharge = Math.max(0, Number(order.shippingCharge || 0));
  const itemsSum = shiprocketItems.reduce(
    (sum, it) => sum + it.selling_price * it.units,
    0
  );
  const rawSubTotal = Number(
    order.subtotal ||
      itemsSum ||
      Math.max(0, Number(order.totalAmount || 0) - shippingCharge)
  );
  const subTotal = itemsSum > 0 ? itemsSum : Math.max(1, rawSubTotal);
  const rawDiscount = Math.max(
    0,
    Number(order.discount || order.couponDiscount || 0)
  );
  const totalDiscount = Math.min(rawDiscount, subTotal);

  return {
    order_id: order.orderId,
    order_date: formatShiprocketOrderDate(order.createdAt),
    pickup_location: process.env.SHIPROCKET_PICKUP_LOCATION || "warehouse",
    comment: "We Make Sweets Order",

    // BILLING
    billing_customer_name: billingName,
    billing_last_name: "",
    billing_address: billingAddr,
    billing_address_2: address.address2 || "",
    billing_city: billingCity,
    billing_pincode: billingPincode,
    billing_state: billingState,
    billing_country: address.country || "India",
    billing_email: billingEmail,
    billing_phone: phone,

    // SHIPPING
    shipping_is_billing: true,
    shipping_customer_name: billingName,
    shipping_last_name: "",
    shipping_address: billingAddr,
    shipping_address_2: address.address2 || "",
    shipping_city: billingCity,
    shipping_pincode: billingPincode,
    shipping_state: billingState,
    shipping_country: address.country || "India",
    shipping_email: billingEmail,
    shipping_phone: phone,

    // ITEMS
    order_items: shiprocketItems,

    // PAYMENT: Shiprocket expects "Prepaid" or "COD"
    payment_method: isCOD ? "COD" : "Prepaid",

    // CHARGES
    shipping_charges: shippingCharge,
    giftwrap_charges: 0,
    transaction_charges: 0,
    total_discount: totalDiscount,
    sub_total: subTotal,

    // PACKAGE
    length: packageLength,
    breadth: packageBreadth,
    height: packageHeight,
    weight: packageWeight,
  };
};

// =====================================================
// HELPER: SYNC FASTRR ORDER (COD vs ONLINE)
// =====================================================

const performSyncFastrrOrder = async (
  order,
  payment,
  checkoutOrderDetails = null,
  webhookData = null
) => {
  if (!order || !payment) return null;

  // Reload fresh documents to avoid stale state across concurrent calls
  const freshOrder =
    (await Order.findById(order._id).populate("items.product")) || order;
  const freshPayment = (await Payment.findById(payment._id)) || payment;

  // Save gatewayOrderId / paymentId / transactionId if discovered now
  const discoveredGatewayOrderId = getFirstValue(
    checkoutOrderDetails?.result?.order_id,
    checkoutOrderDetails?.result?.data?.order_id,
    checkoutOrderDetails?.order_id,
    checkoutOrderDetails?.data?.order_id,
    webhookData?.order_id,
    webhookData?.fastrr_order_id,
    webhookData?.result?.order_id,
    webhookData?.data?.order_id
  );
  if (
    discoveredGatewayOrderId &&
    !freshPayment.gatewayOrderId &&
    String(discoveredGatewayOrderId) !== freshOrder.orderId
  ) {
    freshPayment.gatewayOrderId = String(discoveredGatewayOrderId);
  }

  const discoveredPaymentId = getFirstValue(
    checkoutOrderDetails?.result?.payment_id,
    checkoutOrderDetails?.result?.payments?.[0]?.payment_id,
    checkoutOrderDetails?.result?.payments?.[0]?.id,
    webhookData?.payment_id,
    webhookData?.data?.payment_id,
    webhookData?.data?.payment_details?.payment_id,
    webhookData?.payment_details?.payment_id
  );
  if (discoveredPaymentId && !freshPayment.paymentId) {
    freshPayment.paymentId = String(discoveredPaymentId);
  }

  const discoveredTxnId = getFirstValue(
    checkoutOrderDetails?.result?.transaction_id,
    checkoutOrderDetails?.result?.payments?.[0]?.transaction_id,
    webhookData?.transaction_id,
    webhookData?.transactionId,
    webhookData?.data?.transaction_id,
    webhookData?.data?.payment_details?.transaction_id,
    webhookData?.paymentDetails?.transactionId,
    webhookData?.data?.paymentDetails?.transactionId
  );
  if (discoveredTxnId && !freshPayment.transactionId) {
    freshPayment.transactionId = String(discoveredTxnId);
  }

  const discoveredCartId = getFirstValue(
    webhookData?.cart_id,
    webhookData?.data?.cart_id,
    checkoutOrderDetails?.result?.cart_id
  );
  if (discoveredCartId) {
    const prevIds = Array.isArray(freshPayment.previousGatewayOrderIds)
      ? [...freshPayment.previousGatewayOrderIds]
      : [];
    if (!prevIds.includes(String(discoveredCartId))) {
      prevIds.push(String(discoveredCartId));
      freshPayment.previousGatewayOrderIds = prevIds;
    }
    if (!freshPayment.checkoutToken) {
      freshPayment.checkoutToken = String(discoveredCartId);
    }
  }

  // Extract payment type
  const webhookPaymentType = getFirstValue(
    webhookData?.payment_type,
    webhookData?.paymentType,
    webhookData?.payment_method,
    webhookData?.paymentMethod,
    webhookData?.payment_mode,
    webhookData?.paymentMode,
    webhookData?.paymentDetails?.paymentMode,
    webhookData?.paymentDetails?.paymentMethod,
    webhookData?.data?.paymentDetails?.paymentMode,
    webhookData?.cart_data?.payment_type,
    webhookData?.cart_data?.payment_method,
    webhookData?.result?.payment_type,
    webhookData?.result?.payment_method,
    webhookData?.data?.payment_type,
    webhookData?.data?.payment_method,
    webhookData?.data?.payment_details?.payment_method,
    webhookData?.payment_details?.payment_method
  );

  const fastrrPaymentType = getFirstValue(
    checkoutOrderDetails?.result?.payment_type,
    checkoutOrderDetails?.result?.paymentType,
    checkoutOrderDetails?.result?.payment_method,
    checkoutOrderDetails?.result?.paymentMethod,
    checkoutOrderDetails?.result?.payment_mode,
    checkoutOrderDetails?.result?.paymentMode,
    checkoutOrderDetails?.result?.payments?.[0]?.payment_method,
    checkoutOrderDetails?.result?.payments?.[0]?.paymentMethod,
    checkoutOrderDetails?.payment_type,
    checkoutOrderDetails?.data?.payment_type,
    checkoutOrderDetails?.data?.payment_method
  );

  const hasExplicitPaymentType = Boolean(webhookPaymentType || fastrrPaymentType);
  const cod = hasExplicitPaymentType
    ? isCODPayment(webhookPaymentType) || isCODPayment(fastrrPaymentType)
    : freshOrder.paymentMethod === "COD";
  const targetPaymentMethod = cod ? "COD" : "ONLINE";
  const targetPaymentStatus = cod ? "PENDING" : "PAID";

  console.log("========================================");
  console.log("SYNCING FASTRR ORDER:", freshOrder.orderId);
  console.log("Determined isCOD:", cod);
  console.log("Target Payment Method:", targetPaymentMethod);
  console.log("Target Payment Status:", targetPaymentStatus);
  console.log("========================================");

  // 1. Resolve & save address
  await resolveAndSaveOrderAddress(
    freshOrder,
    checkoutOrderDetails,
    webhookData
  );

  // 2. Extract final payable amount, discount, and coupon codes from FastRR
  const finalPayable = getFirstValue(
    checkoutOrderDetails?.result?.total_amount_payable,
    checkoutOrderDetails?.total_amount_payable,
    checkoutOrderDetails?.data?.total_amount_payable,
    webhookData?.result?.total_amount_payable,
    webhookData?.total_amount_payable,
    webhookData?.total_price,
    webhookData?.paymentDetails?.amount,
    webhookData?.data?.total_amount_payable,
    webhookData?.data?.order_amount,
    webhookData?.cart_data?.total_amount_payable,
    webhookData?.amount
  );

  const totalDiscount = getFirstValue(
    checkoutOrderDetails?.result?.total_discount,
    checkoutOrderDetails?.result?.coupon_discount,
    checkoutOrderDetails?.total_discount,
    checkoutOrderDetails?.coupon_discount,
    webhookData?.result?.total_discount,
    webhookData?.result?.coupon_discount,
    webhookData?.total_discount,
    webhookData?.coupon_discount,
    webhookData?.data?.total_discount
  );

  const subtotalPrice = getFirstValue(
    checkoutOrderDetails?.result?.subtotal_price,
    checkoutOrderDetails?.subtotal_price,
    webhookData?.result?.subtotal_price,
    webhookData?.subtotal_price,
    webhookData?.data?.subtotal_price,
    webhookData?.cart_data?.subtotal_price
  );

  const rawCouponCodes =
    checkoutOrderDetails?.result?.coupon_codes ||
    checkoutOrderDetails?.coupon_codes ||
    webhookData?.result?.coupon_codes ||
    webhookData?.coupon_codes ||
    webhookData?.data?.coupon_codes;

  let couponCode = null;
  if (Array.isArray(rawCouponCodes) && rawCouponCodes.length > 0) {
    couponCode = String(rawCouponCodes[0]).trim();
  } else if (typeof rawCouponCodes === "string" && rawCouponCodes.trim()) {
    couponCode = rawCouponCodes.trim();
  }

  if (
    subtotalPrice !== null &&
    Number.isFinite(Number(subtotalPrice)) &&
    Number(subtotalPrice) > 0
  ) {
    freshOrder.subtotal = Number(subtotalPrice);
  }

  let numericDiscount = 0;
  if (
    totalDiscount !== null &&
    Number.isFinite(Number(totalDiscount)) &&
    Number(totalDiscount) >= 0
  ) {
    numericDiscount = Number(totalDiscount);
  }

  if (
    finalPayable !== null &&
    Number.isFinite(Number(finalPayable)) &&
    Number(finalPayable) > 0
  ) {
    const numericPayable = Number(finalPayable);
    freshOrder.totalAmount = numericPayable;
    freshPayment.amount = numericPayable;

    if (numericDiscount === 0 && freshOrder.subtotal > numericPayable) {
      numericDiscount = Number(
        (
          freshOrder.subtotal +
          (freshOrder.shippingCharge || 0) -
          numericPayable
        ).toFixed(2)
      );
      if (numericDiscount < 0) numericDiscount = 0;
    }
  } else if (numericDiscount > 0 && freshOrder.subtotal > 0) {
    freshOrder.totalAmount = Math.max(
      0,
      Number(
        (
          freshOrder.subtotal +
          (freshOrder.shippingCharge || 0) -
          numericDiscount
        ).toFixed(2)
      )
    );
    freshPayment.amount = freshOrder.totalAmount;
  }

  freshOrder.discount = numericDiscount;
  freshOrder.couponDiscount = numericDiscount;
  if (couponCode) {
    freshOrder.couponCode = couponCode;
  }
  freshOrder.fastrrSyncedAt = new Date();

  console.log("FASTRR FINANCIAL SYNC:", {
    orderId: freshOrder.orderId,
    subtotal: freshOrder.subtotal,
    discount: freshOrder.discount,
    couponCode: freshOrder.couponCode,
    totalAmount: freshOrder.totalAmount,
    paymentAmount: freshPayment.amount,
  });

  // 3. Update Payment
  const alreadyPaid = freshPayment.status === "PAID";
  if (!alreadyPaid) {
    freshPayment.status = targetPaymentStatus;
    freshPayment.failureReason = null;
    if (!cod) {
      freshPayment.paidAt = freshPayment.paidAt || new Date();
    }
  }
  freshPayment.paymentMethod = targetPaymentMethod;
  freshPayment.gateway = cod ? "COD" : "FASTRR";
  if (webhookData) {
    freshPayment.gatewayResponse = webhookData;
  } else if (checkoutOrderDetails) {
    freshPayment.gatewayResponse = checkoutOrderDetails;
  }
  await freshPayment.save();

  // 4. Update Order (preserve advanced fulfillment statuses; recover from premature CANCELLED)
  freshOrder.paymentMethod = targetPaymentMethod;
  freshOrder.paymentStatus = targetPaymentStatus;
  if (
    !["PACKED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(
      String(freshOrder.orderStatus || "").toUpperCase()
    )
  ) {
    freshOrder.orderStatus = "CONFIRMED";
  }
  if (freshOrder.cancellationReason) {
    freshOrder.cancellationReason = null;
  }
  if (freshOrder.cancelledAt) {
    freshOrder.cancelledAt = null;
  }
  await freshOrder.save();

  // 5. Create Shiprocket Order if not created yet
  if (!freshOrder.shiprocket?.orderId) {
    try {
      // Ensure address is present before calling Shiprocket
      if (!freshOrder.shippingAddress || !freshOrder.shippingAddress.address) {
        await resolveAndSaveOrderAddress(
          freshOrder,
          checkoutOrderDetails,
          webhookData
        );
      }

      const shiprocketPaymentMethod = cod ? "COD" : "ONLINE";
      const shiprocketOrderData = buildShiprocketOrderPayload(
        freshOrder,
        shiprocketPaymentMethod
      );

      console.log(
        "CREATING SHIPROCKET ORDER FOR:",
        freshOrder.orderId,
        "payment_method:",
        shiprocketOrderData.payment_method
      );

      const shiprocketResponse = await createShiprocketOrder(
        shiprocketOrderData
      );

      console.log("Shiprocket Order Created:", shiprocketResponse);

      const srOrderId = String(
        shiprocketResponse?.order_id || shiprocketResponse?.orderId || ""
      ).trim();
      const srShipmentId = String(
        shiprocketResponse?.shipment_id || shiprocketResponse?.shipmentId || ""
      ).trim();

      if (srOrderId) {
        freshOrder.shiprocket.orderId = srOrderId;
        freshOrder.shiprocket.shipmentId = srShipmentId || null;
        freshOrder.shiprocket.status = "ORDER_CREATED";
        freshOrder.shiprocket.createdAt =
          freshOrder.shiprocket.createdAt || new Date();
        freshOrder.shiprocket.updatedAt = new Date();
        await freshOrder.save();
      } else {
        console.error(
          "Shiprocket response missing order_id:",
          shiprocketResponse
        );
      }
    } catch (srErr) {
      console.error(
        "Shiprocket order creation failed in syncFastrrOrder:",
        srErr.response?.data || srErr.message
      );
    }
  }

  // 6. Trigger WhatsApp notification
  whatsappService
    .sendOrderStatusNotification(freshOrder, "CONFIRMED")
    .catch((waErr) =>
      console.error(
        "WhatsApp confirmation notification error:",
        waErr.message
      )
    );

  // Reflect updated fields back onto caller's in-memory references as well
  Object.assign(order, freshOrder.toObject ? freshOrder.toObject() : {});
  order.paymentMethod = freshOrder.paymentMethod;
  order.paymentStatus = freshOrder.paymentStatus;
  order.orderStatus = freshOrder.orderStatus;
  order.shippingAddress = freshOrder.shippingAddress;
  order.shiprocket = freshOrder.shiprocket;
  order.fastrrSyncedAt = freshOrder.fastrrSyncedAt;
  order.cancellationReason = freshOrder.cancellationReason;
  order.cancelledAt = freshOrder.cancelledAt;

  payment.status = freshPayment.status;
  payment.paymentMethod = freshPayment.paymentMethod;
  payment.gatewayOrderId = freshPayment.gatewayOrderId;
  payment.paidAt = freshPayment.paidAt;

  return freshOrder;
};

const syncFastrrOrder = async (
  order,
  payment,
  checkoutOrderDetails = null,
  webhookData = null
) => {
  if (!order || !payment) return null;

  const lockKey = String(order._id || order.orderId);
  const previous = inFlightSyncs.get(lockKey) || Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(() =>
      performSyncFastrrOrder(order, payment, checkoutOrderDetails, webhookData)
    );
  inFlightSyncs.set(lockKey, current);

  try {
    return await current;
  } finally {
    if (inFlightSyncs.get(lockKey) === current) {
      inFlightSyncs.delete(lockKey);
    }
  }
};

// =====================================================
// 1. CREATE ONLINE PAYMENT / FASTRR CHECKOUT
//
// POST /api/payment/create
// =====================================================

const createPayment = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { orderId } = req.body;

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: "orderId is required",
      });
    }

    const order = await Order.findOne({
      orderId,
    }).populate("items.product");

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (order.user && userId && order.user.toString() !== userId.toString() && req.user?.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Access denied to this order",
      });
    }

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (!["ONLINE", "COD"].includes(order.paymentMethod)) {
      return res.status(400).json({
        success: false,
        message: "FastRR checkout is only available for ONLINE or COD orders",
      });
    }

    if (order.paymentMethod === "ONLINE" && order.paymentStatus === "PAID") {
      return res.status(400).json({
        success: false,
        message: "Order is already paid",
      });
    }

    // Agar order pehle se CANCELLED ho (payment fail/cancel ki wajah se) toh
    // allow karo retry — order ko PENDING pe reset karo
    if (
      order.orderStatus === "CANCELLED" &&
      order.paymentStatus === "FAILED" &&
      order.paymentMethod === "ONLINE"
    ) {
      console.log(
        `[createPayment] Retrying payment for cancelled order ${order.orderId} — resetting to PENDING`
      );
      order.orderStatus = "PENDING";
      order.paymentStatus = "PENDING";
      order.cancellationReason = null;
      order.cancelledAt = null;
      await order.save();
    } else if (order.orderStatus === "CANCELLED") {
      // Kisi aur wajah se CANCELLED hai (admin cancel etc.) — allow mat karo
      return res.status(400).json({
        success: false,
        message: "Order is cancelled and cannot be retried for payment",
      });
    }

    const amount = Number(order.totalAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid order amount",
      });
    }

    let payment = await Payment.findOne({
      order: order._id,
    });

    if (!payment) {
      payment = await Payment.create({
        order: order._id,
        orderId: order.orderId,
        user: order.user || userId || null,
        isGuest: order.isGuest || !order.user,
        guestId: order.guestId || req.guestId || null,
        amount,
        currency: "INR",
        paymentMethod: order.paymentMethod,
        gateway: "FASTRR",
        status: "PROCESSING",
      });
    } else {
      // Preserve previous gatewayOrderIds so delayed webhooks from earlier attempts still match
      const prevIds = Array.isArray(payment.previousGatewayOrderIds)
        ? [...payment.previousGatewayOrderIds]
        : [];
      if (payment.gatewayOrderId && !prevIds.includes(payment.gatewayOrderId)) {
        prevIds.push(payment.gatewayOrderId);
      }
      if (payment.checkoutToken && !prevIds.includes(payment.checkoutToken)) {
        prevIds.push(payment.checkoutToken);
      }

      // Existing payment ko reset karo for retry
      payment.previousGatewayOrderIds = prevIds;
      payment.amount = amount;
      payment.paymentMethod = order.paymentMethod;
      payment.gateway = "FASTRR";
      payment.status = "PROCESSING";
      payment.failureReason = null;
      payment.gatewayOrderId = null;
      payment.checkoutToken = null;
      payment.paymentId = null;
      payment.transactionId = null;
      await payment.save();
    }

    // Prepare FastRR items
    const items = [];
    for (const item of order.items) {
      const product = item.product;
      if (!product) {
        throw new Error(`Product missing for order item: ${item.name}`);
      }

      const variant = item.variantId
        ? product.variants?.id(item.variantId)
        : null;
      if (item.variantId && !variant) {
        throw new Error(`Variant not found for order item: ${item.name}`);
      }

      const resolvedShiprocketId =
        variant?.shiprocketId || product.shiprocketId;
      if (!resolvedShiprocketId) {
        throw new Error(`Shiprocket variant/product ID missing for: ${item.name}`);
      }

      const itemPrice = Number(
        item.price ??
        variant?.salePrice ??
        product.salePrice ??
        product.price ??
        0
      );

      const itemName = variant?.title
        ? `${product.name} - ${variant.title}`
        : product.name || item.name || "Sweet Item";

      let itemImage =
        product.images?.[0] ||
        item.image ||
        "https://wemakesweets.com/product1.webp";

      if (typeof itemImage === "string" && !/^https?:\/\//i.test(itemImage)) {
        const backendUrl = (
          process.env.BACKEND_URL ||
          "https://salmon-coyote-671066.hostingersite.com"
        ).replace(/\/$/, "");
        itemImage = `${backendUrl}${itemImage.startsWith("/") ? "" : "/"}${itemImage}`;
      }

      items.push({
        variant_id: String(resolvedShiprocketId),
        quantity: Number(item.quantity),
        catalog_data: {
          price: itemPrice,
          name: itemName,
          image_url: itemImage,
        },
      });
    }

    const deliveryCharge = Number(
      order.shippingCharge !== undefined && order.shippingCharge !== null
        ? order.shippingCharge
        : order.totalAmount && order.items?.length
          ? Math.max(
            0,
            order.totalAmount -
            order.items.reduce(
              (acc, it) =>
                acc + (Number(it.price) * Number(it.quantity) || 0),
              0
            )
          )
          : 0
    );

    if (deliveryCharge > 0) {
      items.push({
        variant_id: "9999999999",
        quantity: 1,
        catalog_data: {
          price: deliveryCharge,
          name: "Delivery Charges",
          image_url: "https://wemakesweets.com/delivery.png",
        },
      });
    }

    const frontendUrl = String(
      process.env.FRONTEND_URL || "https://wemakesweets.com"
    ).replace(/\/+$/, "");

    const activeUserId = userId || order.user;
    const userDoc = activeUserId && mongoose.isValidObjectId(activeUserId) ? await User.findById(activeUserId).lean() : null;
    const customerPhone = userDoc?.phone
      ? normalizePhone(userDoc.phone)
      : (order.shippingAddress?.phone ? normalizePhone(order.shippingAddress.phone) : "");
    const customerEmail = userDoc?.email || order.shippingAddress?.email || "";
    const customerName = userDoc?.name || order.shippingAddress?.name || "";

    const payload = {
      cart_data: {
        items,
      },
      redirect_url:
        `${frontendUrl}/payment/success` +
        `?orderId=${encodeURIComponent(order.orderId)}`,
      timestamp: new Date().toISOString(),
    };

    if (customerPhone && customerPhone !== "9999999999") {
      payload.customer = {
        phone: customerPhone,
        email: customerEmail,
        name: customerName,
      };
    } else if (customerEmail || customerName) {
      payload.customer = {
        email: customerEmail,
        name: customerName,
      };
    }

    // Resolve shipping address for FastRR prefill
    let resolvedAddress = null;
    if (
      order.shippingAddress &&
      order.shippingAddress.address &&
      order.shippingAddress.address !== "Customer Address"
    ) {
      resolvedAddress = order.shippingAddress;
    } else {
      const Address = require("../models/address");
      const savedAddress = !(activeUserId && mongoose.isValidObjectId(activeUserId))
        ? null
        : await Address.findOne({ user: activeUserId })
        .sort({ isDefault: -1, updatedAt: -1 })
        .lean();
      if (
        savedAddress &&
        savedAddress.address &&
        savedAddress.address !== "Customer Address"
      ) {
        resolvedAddress = savedAddress;
      }
    }

    if (resolvedAddress) {
      const rawName = (resolvedAddress.name || customerName || "Customer").trim();
      const nameParts = rawName.split(/\s+/);
      const firstName = nameParts[0] || "Customer";
      const lastName = nameParts.slice(1).join(" ") || "";
      const addrPhone = normalizePhone(resolvedAddress.phone || customerPhone);

      const addrPayload = {
        first_name: firstName,
        last_name: lastName,
        address1: resolvedAddress.address || "",
        address2: resolvedAddress.address2 || "",
        city: resolvedAddress.city || "Meerut",
        state: resolvedAddress.state || "Uttar Pradesh",
        pincode: String(resolvedAddress.pincode || "250002"),
        country: resolvedAddress.country || "India",
        phone: addrPhone,
      };

      payload.shipping_address = addrPayload;
      payload.billing_address = addrPayload;
    }

    console.log("========================================");
    console.log("CREATING FASTRR CHECKOUT");
    console.log("Order:", order.orderId);
    console.log("Order Payment Method:", order.paymentMethod);
    console.log(JSON.stringify(payload, null, 2));
    console.log("========================================");

    const fastrrResponse = await createCheckout(payload);

    const checkoutToken = getFirstValue(
      fastrrResponse?.result?.token,
      fastrrResponse?.token,
      fastrrResponse?.data?.token
    );

    const gatewayOrderId = getFirstValue(
      fastrrResponse?.result?.data?.order_id,
      fastrrResponse?.result?.order_id,
      fastrrResponse?.order_id,
      fastrrResponse?.data?.order_id,
      fastrrResponse?.gateway_order_id,
      fastrrResponse?.data?.gateway_order_id
    );

    if (!checkoutToken) {
      return res.status(502).json({
        success: false,
        message: "FastRR checkout token was not received",
        fastrrResponse,
      });
    }

    payment.gatewayOrderId = gatewayOrderId ? String(gatewayOrderId) : null;
    payment.checkoutToken = String(checkoutToken);
    payment.gatewayResponse = fastrrResponse;
    payment.status = "PROCESSING";
    await payment.save();

    order.paymentStatus = "PROCESSING";
    await order.save();

    if (payment.gatewayOrderId) {
      await fetchAndSaveCheckoutAddress(order, payment);
    }

    return res.status(200).json({
      success: true,
      message: "FASTRR checkout created successfully",
      paymentId: payment._id,
      orderId: order.orderId,
      amount: payment.amount,
      currency: payment.currency,
      status: payment.status,
      paymentMethod: order.paymentMethod,
      checkoutToken,
      gatewayOrderId: payment.gatewayOrderId,
      fastrrResponse,
    });
  } catch (error) {
    console.error(
      "CREATE PAYMENT ERROR:",
      error.response?.data || error.message
    );
    return res.status(error.response?.status || 500).json({
      success: false,
      message: "Unable to create FastRR payment",
      error: error.response?.data || error.message,
    });
  }
};

// =====================================================
// HELPER: FIND PAYMENT BY ANY IDENTIFIER
// =====================================================

const findPaymentByAnyIdentifier = async ({
  paymentId = null,
  orderId = null,
  gatewayOrderId = null,
  checkoutToken = null,
} = {}) => {
  let payment = null;

  if (paymentId && mongoose.isValidObjectId(paymentId)) {
    payment = await Payment.findById(paymentId);
  }
  if (!payment && gatewayOrderId) {
    const gwId = String(gatewayOrderId).trim();
    payment = await Payment.findOne({
      $or: [
        { gatewayOrderId: gwId },
        { previousGatewayOrderIds: gwId },
        { transactionId: gwId },
      ],
    });
  }
  if (!payment && orderId) {
    payment = await Payment.findOne({ orderId: String(orderId).trim() });
  }
  if (!payment && checkoutToken) {
    const tok = String(checkoutToken).trim();
    payment = await Payment.findOne({
      $or: [{ checkoutToken: tok }, { previousGatewayOrderIds: tok }],
    });
  }

  return payment;
};

// =====================================================
// HELPER: AUTO-CREATE ORDER & PAYMENT FROM FASTRR DATA
// Used when FastRR completes a checkout whose Order/Payment
// does not exist locally yet (e.g., Express/Buy-Now or
// missed pre-checkout order creation).
// =====================================================

const createOrderAndPaymentFromFastRR = async (
  gatewayOrderId,
  checkoutDetails = null,
  webhookData = null
) => {
  const src = checkoutDetails?.result || checkoutDetails?.data || checkoutDetails || {};
  const wh = webhookData?.result || webhookData?.data || webhookData || {};

  const platformOrderId = getFirstValue(
    extractOrderIdFromRedirectUrl(src?.redirect_url),
    extractOrderIdFromRedirectUrl(wh?.redirect_url),
    src?.platform_order_id,
    src?.custom_order_id,
    wh?.platform_order_id,
    wh?.custom_order_id
  );

  const whCartId = getFirstValue(wh?.cart_id, src?.cart_id);
  const whTxnId = getFirstValue(
    wh?.paymentDetails?.transactionId,
    wh?.transaction_id,
    wh?.transactionId,
    src?.transaction_id
  );

  // Guard: check if Order already exists for gatewayOrderId, cartId, transactionId, or orderId
  const idChecks = [];
  if (gatewayOrderId) {
    idChecks.push(
      { gatewayOrderId: String(gatewayOrderId) },
      { previousGatewayOrderIds: String(gatewayOrderId) }
    );
  }
  if (whCartId) {
    idChecks.push(
      { checkoutToken: String(whCartId) },
      { previousGatewayOrderIds: String(whCartId) }
    );
  }
  if (whTxnId) {
    idChecks.push({ transactionId: String(whTxnId) });
  }
  if (idChecks.length > 0) {
    const existingPay = await Payment.findOne({ $or: idChecks });
    if (existingPay) {
      const existingOrd = await Order.findById(existingPay.order).populate(
        "items.product"
      );
      if (existingOrd) {
        return { order: existingOrd, payment: existingPay };
      }
    }
  }

  if (platformOrderId) {
    const existingOrd = await Order.findOne({
      orderId: String(platformOrderId),
    }).populate("items.product");
    if (existingOrd) {
      let existingPay = await Payment.findOne({ order: existingOrd._id });
      if (!existingPay) {
        existingPay = await Payment.create({
          order: existingOrd._id,
          orderId: existingOrd.orderId,
          user: existingOrd.user || null,
          isGuest: existingOrd.isGuest,
          guestId: existingOrd.guestId || null,
          amount: existingOrd.totalAmount,
          currency: "INR",
          paymentMethod: existingOrd.paymentMethod,
          gateway: "FASTRR",
          gatewayOrderId: gatewayOrderId ? String(gatewayOrderId) : null,
          status: "PROCESSING",
        });
        existingOrd.paymentId = existingPay._id;
        await existingOrd.save();
      }
      return { order: existingOrd, payment: existingPay };
    }
  }

  const rawItems =
    src?.cart_data?.items ||
    src?.items ||
    src?.line_items ||
    src?.order_items ||
    wh?.cart_data?.items ||
    wh?.items ||
    wh?.line_items ||
    wh?.order_items ||
    [];

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return null;
  }

  const orderItems = [];
  let shippingCharge = 0;
  let computedSubtotal = 0;
  let fallbackProduct = null;

  for (const rawItem of rawItems) {
    const itemNameRaw = String(
      rawItem?.catalog_data?.name ||
        rawItem?.name ||
        rawItem?.title ||
        ""
    ).trim();
    const rawVariantId = getFirstValue(
      rawItem?.variant_id,
      rawItem?.variantId
    );

    if (
      String(rawVariantId) === "9999999999" ||
      /delivery\s*charges?/i.test(itemNameRaw) ||
      /shipping\s*charges?/i.test(itemNameRaw)
    ) {
      const qty = Math.max(1, Number(rawItem?.quantity || rawItem?.units || 1));
      const p = Number(
        rawItem?.catalog_data?.price ?? rawItem?.price ?? rawItem?.selling_price ?? 0
      );
      if (Number.isFinite(p) && p > 0) {
        shippingCharge += p * qty;
      }
      continue;
    }

    let product = null;
    let variant = null;

    if (rawVariantId && Number.isFinite(Number(rawVariantId))) {
      product = await Product.findOne({
        "variants.shiprocketId": Number(rawVariantId),
      });
      if (product) {
        variant = product.variants.find(
          (v) => Number(v.shiprocketId) === Number(rawVariantId)
        );
      } else {
        product = await Product.findOne({
          shiprocketId: Number(rawVariantId),
        });
      }
    }

    if (!product && rawItem?.sku) {
      product = await Product.findOne({
        "variants.sku": String(rawItem.sku).trim(),
      });
      if (product) {
        variant = product.variants.find(
          (v) => String(v.sku).trim() === String(rawItem.sku).trim()
        );
      }
    }

    const rawProdId = getFirstValue(rawItem?.product_id, rawItem?.productId);
    if (!product && rawProdId) {
      if (mongoose.isValidObjectId(rawProdId)) {
        product = await Product.findById(rawProdId);
      } else if (Number.isFinite(Number(rawProdId))) {
        product = await Product.findOne({ shiprocketId: Number(rawProdId) });
      }
    }

    if (!product) {
      if (!fallbackProduct) {
        fallbackProduct = await Product.findOne();
      }
      product = fallbackProduct;
    }

    if (!product) {
      return null;
    }

    const quantity = Math.max(
      1,
      Number(rawItem?.quantity || rawItem?.units || 1)
    );
    const price = Math.max(
      0,
      Number(
        rawItem?.catalog_data?.price ??
          rawItem?.price ??
          rawItem?.selling_price ??
          variant?.salePrice ??
          product.salePrice ??
          0
      )
    );
    const total = price * quantity;
    computedSubtotal += total;

    orderItems.push({
      product: product._id,
      variantId: variant ? variant._id : null,
      name:
        itemNameRaw ||
        (variant ? `${product.name} - ${variant.title}` : product.name),
      sku:
        String(rawItem?.sku || "").trim() ||
        (variant ? String(variant.sku || "").trim() : "") ||
        product._id.toString(),
      quantity,
      price,
      total,
      weight: variant ? Number(variant.weight || 0) : 0,
      length: variant ? Number(variant.length || 0) : 0,
      breadth: variant ? Number(variant.breadth || 0) : 0,
      height: variant ? Number(variant.height || 0) : 0,
    });
  }

  if (orderItems.length === 0) {
    return null;
  }

  const finalPayable = Number(
    getFirstValue(
      src?.total_amount_payable,
      wh?.total_amount_payable,
      wh?.total_price,
      wh?.paymentDetails?.amount,
      wh?.order_amount,
      wh?.amount,
      computedSubtotal + shippingCharge
    )
  );
  const explicitShippingPrice = Number(
    getFirstValue(wh?.shipping_price, src?.shipping_charges, 0)
  );
  if (shippingCharge === 0 && Number.isFinite(explicitShippingPrice) && explicitShippingPrice > 0) {
    shippingCharge = explicitShippingPrice;
  }
  const totalAmount =
    Number.isFinite(finalPayable) && finalPayable > 0
      ? finalPayable
      : computedSubtotal + shippingCharge;

  const addrCandidate =
    extractNestedAddress(checkoutDetails) || extractNestedAddress(webhookData);
  const customerObj =
    src?.customer_details ||
    src?.customer ||
    wh?.customer_details ||
    wh?.customer ||
    null;
  const parsedAddress = parseAddressData(addrCandidate, customerObj);

  const phoneToMatch =
    parsedAddress?.phone ||
    customerObj?.phone ||
    customerObj?.mobile ||
    null;
  let matchedUser = null;
  if (phoneToMatch && phoneToMatch !== "9999999999") {
    matchedUser = await findUserByPhone(phoneToMatch);
  }

  const paymentType = getFirstValue(
    wh?.payment_type,
    wh?.paymentType,
    wh?.payment_method,
    wh?.paymentDetails?.paymentMode,
    wh?.paymentDetails?.paymentMethod,
    src?.payment_type,
    src?.payment_method
  );
  const cod = isCODPayment(paymentType);

  const resolvedOrderId =
    platformOrderId ||
    `WMS-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

  const order = await Order.create({
    user: matchedUser ? matchedUser._id : null,
    isGuest: !matchedUser,
    guestId: matchedUser ? null : `fastrr_${Date.now()}`,
    orderId: resolvedOrderId,
    items: orderItems,
    subtotal: computedSubtotal,
    shippingCharge,
    totalAmount,
    paymentMethod: cod ? "COD" : "ONLINE",
    paymentStatus: "PROCESSING",
    orderStatus: "PENDING",
    shippingAddress: parsedAddress || null,
  });

  const payment = await Payment.create({
    order: order._id,
    orderId: order.orderId,
    user: order.user || null,
    isGuest: order.isGuest,
    guestId: order.guestId || null,
    amount: totalAmount,
    currency: "INR",
    paymentMethod: order.paymentMethod,
    gateway: cod ? "COD" : "FASTRR",
    gatewayOrderId:
      gatewayOrderId && String(gatewayOrderId) !== String(whCartId)
        ? String(gatewayOrderId)
        : null,
    checkoutToken: whCartId ? String(whCartId) : null,
    transactionId: whTxnId ? String(whTxnId) : null,
    previousGatewayOrderIds: whCartId ? [String(whCartId)] : [],
    status: "PROCESSING",
    gatewayResponse: webhookData || checkoutDetails,
  });

  order.paymentId = payment._id;
  await order.save();

  const populatedOrder = await Order.findById(order._id).populate(
    "items.product"
  );
  console.log(
    `[FastRR AutoCreate] Created Order ${order.orderId} & Payment ${payment._id} from FastRR gatewayOrderId=${gatewayOrderId}`
  );
  return { order: populatedOrder || order, payment };
};

// =====================================================
// HELPER: POLL FASTRR SETTLEMENT ONCE IF IN-FLIGHT
// =====================================================

const pollFastRRSettlement = async (gatewayOrderId, order) => {
  let checkoutDetails = await fetchFastRROrderDetails(String(gatewayOrderId));
  let isSuccess = isPaymentSuccessful(null, checkoutDetails, null);

  const cdStatus = String(
    checkoutDetails?.result?.status ||
      checkoutDetails?.result?.payment_status ||
      checkoutDetails?.status ||
      checkoutDetails?.payment_status ||
      ""
  )
    .trim()
    .toUpperCase();

  if (
    !isSuccess &&
    !isPaymentFailed(null, checkoutDetails, null) &&
    order?.paymentMethod === "ONLINE" &&
    ["INITIATED", "PROCESSING", "PENDING", "CREATED", ""].includes(cdStatus)
  ) {
    console.log(
      `[FastRR Poll] Order ${order.orderId} is ${cdStatus || "PENDING"}, waiting 2s for settlement...`
    );
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      checkoutDetails = await fetchFastRROrderDetails(String(gatewayOrderId));
      isSuccess = isPaymentSuccessful(null, checkoutDetails, null);
    } catch (_) {}
  }

  return { checkoutDetails, isSuccess, cdStatus };
};

// =====================================================
// PAYMENT SUCCESS / GET PAYMENT STATUS
// =====================================================

const paymentSuccess = async (req, res) => {
  try {
    const userId = getUserId(req);
    const input = { ...(req.query || {}), ...(req.body || {}) };
    const paymentId = input.paymentId;
    const orderId = input.orderId;
    const gatewayOrderId = getFirstValue(
      input.gatewayOrderId,
      input.fastrrOrderId,
      input.fastrr_order_id,
      input.order_id
    );
    const checkoutToken = getFirstValue(
      input.checkoutToken,
      input.token
    );

    let payment = await findPaymentByAnyIdentifier({
      paymentId,
      orderId,
      gatewayOrderId,
      checkoutToken,
    });

    if (!payment && gatewayOrderId) {
      try {
        const checkoutDetails = await fetchFastRROrderDetails(
          String(gatewayOrderId)
        );
        if (isPaymentSuccessful(null, checkoutDetails, null)) {
          const created = await createOrderAndPaymentFromFastRR(
            String(gatewayOrderId),
            checkoutDetails,
            null
          );
          if (created) {
            payment = created.payment;
          }
        }
      } catch (err) {
        console.warn("[PaymentSuccess] FastRR fallback lookup error:", err.message);
      }
    }

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment not found",
      });
    }

    if (
      payment.user &&
      userId &&
      payment.user.toString() !== userId.toString() &&
      req.user?.role !== "admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "Access denied to this payment",
      });
    }

    if (gatewayOrderId && !payment.gatewayOrderId && String(gatewayOrderId) !== payment.orderId) {
      payment.gatewayOrderId = String(gatewayOrderId);
      await payment.save();
    }

    let order = await Order.findById(payment.order).populate("items.product");
    if (
      order &&
      (order.orderStatus !== "CONFIRMED" ||
        !order.shiprocket?.orderId ||
        !order.fastrrSyncedAt)
    ) {
      if (payment.gatewayOrderId) {
        try {
          const { checkoutDetails, isSuccess, cdStatus } =
            await pollFastRRSettlement(payment.gatewayOrderId, order);

          if (isSuccess) {
            await syncFastrrOrder(order, payment, checkoutDetails, null);
            order = await Order.findById(order._id).populate("items.product");
          } else if (isPaymentFailed(null, checkoutDetails, null)) {
            console.log(
              `[PaymentSuccess] Payment explicitly failed/cancelled in FastRR for ${order.orderId}`
            );
            await markOrderAndPaymentFailed(
              order,
              payment,
              checkoutDetails?.result?.error ||
                checkoutDetails?.message ||
                "Payment cancelled / failed in FastRR",
              checkoutDetails
            );
            order = await Order.findById(order._id).populate("items.product");
          } else if (
            order.paymentStatus === "PAID" ||
            order.orderStatus === "CONFIRMED"
          ) {
            await syncFastrrOrder(order, payment, checkoutDetails, null);
            order = await Order.findById(order._id).populate("items.product");
          } else if (
            order.paymentMethod === "ONLINE" &&
            isStalePendingPayment(order, payment)
          ) {
            console.log(
              `[PaymentSuccess] Stale ONLINE payment abandoned for ${order.orderId} (FastRR status: ${cdStatus}). Marking FAILED.`
            );
            await markOrderAndPaymentFailed(
              order,
              payment,
              checkoutDetails?.result?.error ||
                checkoutDetails?.message ||
                "Payment not completed / session expired",
              checkoutDetails
            );
            order = await Order.findById(order._id).populate("items.product");
          } else {
            console.log(
              `[PaymentSuccess] Payment for ${order.orderId} still settling (FastRR status: ${cdStatus || "PENDING"}). Keeping PROCESSING.`
            );
          }
        } catch (fastrrErr) {
          console.warn(
            "Could not sync with FastRR in paymentSuccess:",
            fastrrErr.message
          );
          if (
            (order.paymentStatus === "PAID" ||
              order.orderStatus === "CONFIRMED") &&
            !order.shiprocket?.orderId
          ) {
            await syncFastrrOrder(order, payment, null, null);
            order = await Order.findById(order._id).populate("items.product");
          }
        }
      } else if (
        (order.paymentStatus === "PAID" ||
          order.orderStatus === "CONFIRMED") &&
        !order.shiprocket?.orderId
      ) {
        await syncFastrrOrder(order, payment, null, null);
        order = await Order.findById(order._id).populate("items.product");
      }
    }

    const freshPayment = await Payment.findById(payment._id);

    return res.status(200).json({
      success: true,
      message: "Payment status retrieved successfully",
      order,
      payment: {
        id: (freshPayment || payment)._id,
        orderId: (freshPayment || payment).orderId,
        amount: (freshPayment || payment).amount,
        status: (freshPayment || payment).status,
        paymentMethod: (freshPayment || payment).paymentMethod,
        paymentId: (freshPayment || payment).paymentId,
        transactionId: (freshPayment || payment).transactionId,
        gateway: (freshPayment || payment).gateway,
        gatewayOrderId: (freshPayment || payment).gatewayOrderId,
        paidAt: (freshPayment || payment).paidAt,
      },
    });
  } catch (error) {
    console.error("PAYMENT SUCCESS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to get payment status",
      error: error.message,
    });
  }
};

// =====================================================
// 2B. VERIFY PAYMENT & SYNC FASTRR ORDER
//
// POST /api/payment/verify
// =====================================================

const verifyPayment = async (req, res) => {
  try {
    const input = { ...(req.query || {}), ...(req.body || {}) };
    const orderId = input.orderId;
    const paymentId = input.paymentId;
    const gatewayOrderId = getFirstValue(
      input.gatewayOrderId,
      input.fastrrOrderId,
      input.fastrr_order_id,
      input.order_id
    );
    const checkoutToken = getFirstValue(input.checkoutToken, input.token);

    if (!orderId && !paymentId && !gatewayOrderId) {
      return res.status(400).json({
        success: false,
        message: "orderId or paymentId is required",
      });
    }

    let order = null;
    if (orderId) {
      order = await Order.findOne({ orderId: String(orderId) }).populate(
        "items.product"
      );
    }

    let payment = await findPaymentByAnyIdentifier({
      paymentId,
      orderId: order?.orderId || orderId,
      gatewayOrderId,
      checkoutToken,
    });

    if (!payment && order) {
      payment = await Payment.findOne({ order: order._id });
    }

    if (!order && payment) {
      order = await Order.findById(payment.order).populate("items.product");
    }

    if ((!order || !payment) && gatewayOrderId) {
      try {
        const checkoutDetails = await fetchFastRROrderDetails(
          String(gatewayOrderId)
        );
        if (isPaymentSuccessful(null, checkoutDetails, null)) {
          const created = await createOrderAndPaymentFromFastRR(
            String(gatewayOrderId),
            checkoutDetails,
            null
          );
          if (created) {
            order = created.order;
            payment = created.payment;
          }
        }
      } catch (err) {
        console.warn("[Verify] FastRR fallback lookup error:", err.message);
      }
    }

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment record not found",
      });
    }

    if (
      gatewayOrderId &&
      !payment.gatewayOrderId &&
      String(gatewayOrderId) !== order.orderId
    ) {
      payment.gatewayOrderId = String(gatewayOrderId);
      await payment.save();
    }

    // Auto-sync with FastRR if not confirmed or shiprocket order not created yet or not synced
    if (
      order.orderStatus !== "CONFIRMED" ||
      !order.shiprocket?.orderId ||
      !order.fastrrSyncedAt
    ) {
      if (payment.gatewayOrderId) {
        try {
          console.log("Verifying order with FastRR:", payment.gatewayOrderId);
          const { checkoutDetails, isSuccess, cdStatus } =
            await pollFastRRSettlement(payment.gatewayOrderId, order);

          if (isSuccess) {
            await syncFastrrOrder(order, payment, checkoutDetails, null);
          } else if (isPaymentFailed(null, checkoutDetails, null)) {
            console.log(
              `[Verify] Payment explicitly failed/cancelled in FastRR for order ${order.orderId}`
            );
            await markOrderAndPaymentFailed(
              order,
              payment,
              checkoutDetails?.result?.error ||
                checkoutDetails?.message ||
                "Payment cancelled by user",
              checkoutDetails
            );
          } else if (
            order.paymentStatus === "PAID" ||
            order.orderStatus === "CONFIRMED"
          ) {
            await syncFastrrOrder(order, payment, checkoutDetails, null);
          } else if (
            order.paymentMethod === "ONLINE" &&
            isStalePendingPayment(order, payment)
          ) {
            console.log(
              `[Verify] Stale ONLINE payment not completed for order ${order.orderId} (FastRR status: ${cdStatus}). Marking FAILED.`
            );
            await markOrderAndPaymentFailed(
              order,
              payment,
              checkoutDetails?.result?.error ||
                checkoutDetails?.message ||
                "Payment not completed / session expired",
              checkoutDetails
            );
          } else {
            console.log(
              `[Verify] ONLINE payment still settling for order ${order.orderId} (FastRR status: ${cdStatus || "PENDING"}). Keeping PROCESSING.`
            );
          }
        } catch (fastrrErr) {
          console.warn(
            "Could not sync with FastRR in verifyPayment:",
            fastrrErr.message
          );
          if (
            (order.paymentStatus === "PAID" ||
              order.orderStatus === "CONFIRMED") &&
            !order.shiprocket?.orderId
          ) {
            await syncFastrrOrder(order, payment, null, null);
          }
        }
      } else if (
        (order.paymentStatus === "PAID" ||
          order.orderStatus === "CONFIRMED") &&
        !order.shiprocket?.orderId
      ) {
        await syncFastrrOrder(order, payment, null, null);
      }
    }

    const updatedOrder = await Order.findById(order._id)
      .populate("items.product")
      .populate("paymentId");
    const updatedPayment = await Payment.findById(payment._id);

    return res.status(200).json({
      success: true,
      message: "Order verified successfully",
      order: updatedOrder,
      payment: updatedPayment || payment,
    });
  } catch (error) {
    console.error("VERIFY PAYMENT ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to verify payment",
      error: error.message,
    });
  }
};

// =====================================================
// 3. PAYMENT FAILED / CANCELLED
// =====================================================

const paymentFailed = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { paymentId, orderId, gatewayOrderId, reason, failureReason } =
      req.body;

    let payment = await findPaymentByAnyIdentifier({
      paymentId,
      orderId,
      gatewayOrderId,
    });

    let order = null;
    if (payment) {
      order = await Order.findById(payment.order);
    }
    if (!order && orderId) {
      order = await Order.findOne({ orderId });
      if (order && !payment) {
        payment = await Payment.findOne({ order: order._id });
      }
    }

    if (!payment && !order) {
      return res.status(404).json({
        success: false,
        message: "Payment or Order not found",
      });
    }

    if (
      (payment && payment.paymentMethod === "COD") ||
      (order && order.paymentMethod === "COD")
    ) {
      return res.status(400).json({
        success: false,
        message:
          "COD order does not use online payment failure flow. Payment status remains PENDING.",
        orderId: order?.orderId || payment?.orderId,
        paymentStatus: order?.paymentStatus || payment?.status || "PENDING",
      });
    }

    // Agar order already CONFIRMED/PAID hai toh cancel mat karo
    if (
      order &&
      ["CONFIRMED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(
        String(order?.orderStatus || "").toUpperCase()
      ) &&
      String(order?.paymentStatus || "").toUpperCase() === "PAID"
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Order is already confirmed/paid and cannot be cancelled via this route",
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
      });
    }

    // Double-check FastRR before cancelling: user may have dismissed modal right after payment settled
    if (payment?.gatewayOrderId && order) {
      try {
        const checkoutDetails = await fetchFastRROrderDetails(
          String(payment.gatewayOrderId)
        );
        if (isPaymentSuccessful(null, checkoutDetails, null)) {
          console.log(
            `[paymentFailed] FastRR reports payment SUCCESS for ${order.orderId} — syncing instead of cancelling.`
          );
          await syncFastrrOrder(order, payment, checkoutDetails, null);
          const confirmedOrder = await Order.findById(order._id).lean();
          const confirmedPayment = await Payment.findById(payment._id).lean();
          return res.status(200).json({
            success: true,
            message: "Payment was actually completed and order is confirmed",
            orderId: confirmedOrder?.orderId,
            orderStatus: confirmedOrder?.orderStatus || "CONFIRMED",
            paymentStatus: confirmedOrder?.paymentStatus || "PAID",
            payment: confirmedPayment,
            order: confirmedOrder,
          });
        }
      } catch (checkErr) {
        console.warn(
          "[paymentFailed] Could not verify with FastRR before cancelling:",
          checkErr.message
        );
      }
    }

    // Agar pehle se FAILED/CANCELLED hai toh idempotent response do
    if (
      order &&
      order.orderStatus === "CANCELLED" &&
      order.paymentStatus === "FAILED"
    ) {
      return res.status(200).json({
        success: true,
        message: "Payment is already marked as FAILED and order already CANCELLED",
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        payment: payment
          ? {
              id: payment._id,
              orderId: payment.orderId,
              status: payment.status,
              failureReason: payment.failureReason,
            }
          : null,
        order: {
          id: order._id,
          orderId: order.orderId,
          orderStatus: order.orderStatus,
          paymentStatus: order.paymentStatus,
          cancellationReason: order.cancellationReason,
          cancelledAt: order.cancelledAt,
        },
      });
    }

    const failReason =
      failureReason || reason || "Payment cancelled by user / failed";

    await markOrderAndPaymentFailed(order, payment, failReason, req.body);

    // Fresh data fetch karo DB se — stale in-memory values avoid karne ke liye
    const updatedOrder = order ? await Order.findById(order._id).lean() : null;
    const updatedPayment = payment
      ? await Payment.findById(payment._id).lean()
      : null;

    return res.status(200).json({
      success: true,
      message: "Payment marked as FAILED and order marked as CANCELLED",
      orderId: updatedOrder?.orderId || updatedPayment?.orderId,
      orderStatus: updatedOrder?.orderStatus || "CANCELLED",
      paymentStatus: updatedPayment?.status || "FAILED",
      payment: updatedPayment
        ? {
            id: updatedPayment._id,
            orderId: updatedPayment.orderId,
            status: updatedPayment.status,
            failureReason: updatedPayment.failureReason,
          }
        : null,
      order: updatedOrder
        ? {
            id: updatedOrder._id,
            orderId: updatedOrder.orderId,
            orderStatus: updatedOrder.orderStatus,
            paymentStatus: updatedOrder.paymentStatus,
            cancellationReason: updatedOrder.cancellationReason,
            cancelledAt: updatedOrder.cancelledAt,
          }
        : null,
    });
  } catch (error) {
    console.error("PAYMENT FAILED ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to update payment failure",
      error: error.message,
    });
  }
};

// =====================================================
// FASTRR WEBHOOK
// =====================================================

const processFastrrWebhookPayload = async (webhookData) => {
  const gatewayCandidateId = getFirstValue(
    webhookData?.order_id,
    webhookData?.orderId,
    webhookData?.fastrr_order_id,
    webhookData?.fastrrOrderId,
    webhookData?.result?.order_id,
    webhookData?.result?.orderId,
    webhookData?.data?.order_id,
    webhookData?.data?.orderId,
    webhookData?.data?.fastrr_order_id,
    webhookData?.order?.order_id
  );

  const platformOrderId = getFirstValue(
    webhookData?.platform_order_id,
    webhookData?.platformOrderId,
    webhookData?.custom_order_id,
    webhookData?.customOrderId,
    webhookData?.result?.platform_order_id,
    webhookData?.data?.platform_order_id,
    webhookData?.data?.custom_order_id,
    extractOrderIdFromRedirectUrl(webhookData?.redirect_url),
    extractOrderIdFromRedirectUrl(webhookData?.result?.redirect_url),
    extractOrderIdFromRedirectUrl(webhookData?.data?.redirect_url)
  );

  const checkoutToken = getFirstValue(
    webhookData?.token,
    webhookData?.checkout_token,
    webhookData?.checkoutToken,
    webhookData?.cart_id,
    webhookData?.result?.token,
    webhookData?.data?.token,
    webhookData?.data?.cart_id
  );

  const transactionId = getFirstValue(
    webhookData?.transaction_id,
    webhookData?.transactionId,
    webhookData?.paymentDetails?.transactionId,
    webhookData?.payment_details?.transaction_id,
    webhookData?.data?.transaction_id,
    webhookData?.data?.paymentDetails?.transactionId,
    webhookData?.data?.payment_details?.transaction_id
  );

  const webhookOrderId =
    gatewayCandidateId || platformOrderId || transactionId || checkoutToken;

  if (!webhookOrderId) {
    return {
      statusCode: 400,
      body: {
        success: false,
        message: "order_id is missing from webhook",
      },
    };
  }

  let payment = await findPaymentByAnyIdentifier({
    orderId: platformOrderId,
    gatewayOrderId: gatewayCandidateId || transactionId,
    checkoutToken,
  });

  let checkoutOrderDetails = null;
  const lookupGatewayId =
    payment?.gatewayOrderId ||
    (gatewayCandidateId ? String(gatewayCandidateId) : null);

  // Fetch authoritative FastRR details when needed
  if (lookupGatewayId) {
    try {
      checkoutOrderDetails = await fetchFastRROrderDetails(
        String(lookupGatewayId)
      );
    } catch (checkoutDetailsError) {
      console.warn(
        "Unable to fetch FastRR checkout order details in webhook:",
        checkoutDetailsError?.response?.data || checkoutDetailsError.message
      );
    }
  }

  // Retry Payment lookup using details from fetchFastRROrderDetails
  if (!payment && checkoutOrderDetails) {
    const cdPlatformOrderId = getFirstValue(
      extractOrderIdFromRedirectUrl(checkoutOrderDetails?.result?.redirect_url),
      extractOrderIdFromRedirectUrl(checkoutOrderDetails?.redirect_url),
      checkoutOrderDetails?.result?.platform_order_id,
      checkoutOrderDetails?.platform_order_id,
      checkoutOrderDetails?.data?.platform_order_id
    );
    const cdToken = getFirstValue(
      checkoutOrderDetails?.result?.token,
      checkoutOrderDetails?.result?.cart_id,
      checkoutOrderDetails?.token
    );
    payment = await findPaymentByAnyIdentifier({
      orderId: cdPlatformOrderId,
      gatewayOrderId: lookupGatewayId,
      checkoutToken: cdToken,
    });
  }

  const totalAmount = Number(
    getFirstValue(
      webhookData?.total_amount_payable,
      webhookData?.totalAmountPayable,
      webhookData?.total_price,
      webhookData?.paymentDetails?.amount,
      webhookData?.amount,
      webhookData?.data?.total_amount_payable,
      webhookData?.data?.order_amount,
      webhookData?.result?.total_amount_payable
    )
  );

  const whPhone = normalizePhone(
    getFirstValue(
      webhookData?.phone,
      webhookData?.customer_details?.phone,
      webhookData?.customer?.phone,
      webhookData?.shipping_address?.phone,
      webhookData?.billing_address?.phone,
      webhookData?.data?.customer_details?.phone,
      webhookData?.data?.customer?.phone,
      webhookData?.data?.shipping_address?.phone,
      checkoutOrderDetails?.result?.shipping_address?.phone,
      checkoutOrderDetails?.result?.customer_details?.phone
    )
  );

  // When webhook omits order_id (e.g. sends only cart_id + paymentDetails + shipping_address),
  // probe recent PROCESSING/PENDING ONLINE payments via FastRR details API to link the exact pre-created Order.
  if (!payment && (checkoutToken || transactionId)) {
    try {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const recentPayments = await Payment.find({
        paymentMethod: "ONLINE",
        status: { $in: ["PROCESSING", "PENDING"] },
        createdAt: { $gte: twoHoursAgo },
      })
        .sort({ createdAt: -1 })
        .limit(10);

      for (const candidatePay of recentPayments) {
        if (!candidatePay.gatewayOrderId) continue;
        try {
          const cd = await fetchFastRROrderDetails(
            String(candidatePay.gatewayOrderId)
          );
          const cdCartId = getFirstValue(
            cd?.result?.cart_id,
            cd?.cart_id,
            cd?.result?.token,
            cd?.token
          );
          const cdPhone = normalizePhone(
            getFirstValue(
              cd?.result?.shipping_address?.phone,
              cd?.result?.customer_details?.phone,
              cd?.result?.phone
            )
          );

          const cartMatches =
            checkoutToken &&
            cdCartId &&
            String(cdCartId) === String(checkoutToken);
          const phoneMatches =
            whPhone !== "9999999999" &&
            cdPhone !== "9999999999" &&
            cdPhone === whPhone &&
            isPaymentSuccessful(null, cd, null);

          if (cartMatches || phoneMatches) {
            payment = candidatePay;
            checkoutOrderDetails = cd;
            break;
          }
        } catch (_) {}
      }
    } catch (probeErr) {
      console.warn("[Webhook] Recent payment FastRR probe error:", probeErr.message);
    }
  }

  // Fallback 2: match by customer phone + amount on a recent PROCESSING/PENDING ONLINE order
  if (!payment && whPhone && whPhone !== "9999999999") {
    const recentOrders = await Order.find({
      paymentMethod: "ONLINE",
      paymentStatus: { $in: ["PROCESSING", "PENDING"] },
      "shippingAddress.phone": whPhone,
      createdAt: { $gte: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    })
      .sort({ createdAt: -1 })
      .limit(5);

    if (recentOrders.length === 1) {
      payment = await Payment.findOne({ order: recentOrders[0]._id });
    } else if (recentOrders.length > 1) {
      const matchedOrd = recentOrders.find(
        (o) =>
          Number.isFinite(totalAmount) &&
          Math.abs(Number(o.totalAmount) - totalAmount) <= 1.0
      );
      if (matchedOrd) {
        payment = await Payment.findOne({ order: matchedOrd._id });
      }
    }
  }

  // Fallback 3: for guest checkouts where initial shippingAddress was null and FastRR details
  // didn't have cart_id yet, match an unambiguous recent PROCESSING ONLINE order by amount + item variant_id
  if (!payment && Number.isFinite(totalAmount) && totalAmount > 0) {
    try {
      const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
      const recentUnlinkedOrders = await Order.find({
        paymentMethod: "ONLINE",
        paymentStatus: { $in: ["PROCESSING", "PENDING"] },
        createdAt: { $gte: fifteenMinsAgo },
      })
        .populate("items.product")
        .sort({ createdAt: -1 })
        .limit(10);

      const whItems = Array.isArray(webhookData?.items)
        ? webhookData.items
        : Array.isArray(webhookData?.cart_data?.items)
        ? webhookData.cart_data.items
        : [];
      const whVariantIds = new Set(
        whItems
          .map((it) => String(it?.variant_id || it?.variantId || "").trim())
          .filter(Boolean)
      );

      const candidates = recentUnlinkedOrders.filter((o) => {
        if (Math.abs(Number(o.totalAmount) - totalAmount) > 1.0) return false;
        if (whVariantIds.size === 0) return true;
        return (o.items || []).some((it) => {
          const prod = it.product;
          const v =
            prod && it.variantId && Array.isArray(prod.variants)
              ? prod.variants.find(
                  (vr) => String(vr._id) === String(it.variantId)
                )
              : null;
          const srId = String(v?.shiprocketId || prod?.shiprocketId || "").trim();
          return srId && whVariantIds.has(srId);
        });
      });

      if (candidates.length === 1) {
        payment = await Payment.findOne({ order: candidates[0]._id });
      }
    } catch (amtErr) {
      console.warn("[Webhook] Amount+item fallback lookup error:", amtErr.message);
    }
  }

  let order = payment
    ? await Order.findById(payment.order).populate("items.product")
    : null;

  const status = String(
    getFirstValue(
      webhookData?.status,
      webhookData?.result?.status,
      webhookData?.data?.status,
      webhookData?.latest_stage,
      webhookData?.result?.latest_stage,
      webhookData?.data?.latest_stage,
      webhookData?.payment_status,
      webhookData?.result?.payment_status,
      webhookData?.data?.payment_status,
      webhookData?.data?.payment_details?.payment_status,
      webhookData?.paymentDetails?.status,
      webhookData?.order_status,
      webhookData?.data?.order_status
    ) || ""
  )
    .trim()
    .toUpperCase();

  const paymentType = getFirstValue(
    webhookData?.payment_type,
    webhookData?.paymentType,
    webhookData?.payment_method,
    webhookData?.paymentDetails?.paymentMode,
    webhookData?.paymentDetails?.paymentMethod,
    webhookData?.result?.payment_type,
    webhookData?.result?.paymentType,
    webhookData?.data?.payment_type,
    webhookData?.data?.payment_method,
    webhookData?.data?.paymentDetails?.paymentMode,
    webhookData?.data?.payment_details?.payment_method,
    checkoutOrderDetails?.result?.payment_type,
    checkoutOrderDetails?.result?.payment_method
  );

  const webhookPaymentStatusOnly = String(
    getFirstValue(
      webhookData?.payment_status,
      webhookData?.result?.payment_status,
      webhookData?.data?.payment_status,
      webhookData?.data?.payment_details?.payment_status,
      webhookData?.payment_details?.payment_status,
      webhookData?.paymentDetails?.payment_status
    ) || ""
  )
    .trim()
    .toUpperCase();

  const isExplicitPendingOnlinePayment =
    !isCODPayment(paymentType) &&
    ["PENDING", "INITIATED", "PROCESSING", "CREATED", "ATTEMPTED"].includes(
      webhookPaymentStatusOnly
    );

  // Determine authoritative success/failure across webhook + checkoutOrderDetails
  const detailsShowSuccess = checkoutOrderDetails
    ? isPaymentSuccessful(null, checkoutOrderDetails, null)
    : false;
  const webhookShowsSuccess = isPaymentSuccessful(status, null, webhookData);
  const isSuccess = isExplicitPendingOnlinePayment
    ? detailsShowSuccess
    : detailsShowSuccess || webhookShowsSuccess;

  const isFailed =
    !isSuccess &&
    (isPaymentFailed(status, null, webhookData) ||
      (checkoutOrderDetails &&
        isPaymentFailed(null, checkoutOrderDetails, null)));

  // If no existing Order/Payment in DB yet and FastRR reports success/placed order,
  // auto-create both in DB so the order is never lost!
  if ((!payment || !order) && isSuccess) {
    const created = await createOrderAndPaymentFromFastRR(
      lookupGatewayId ||
        (gatewayCandidateId ? String(gatewayCandidateId) : null),
      checkoutOrderDetails,
      webhookData
    );
    if (created) {
      order = created.order;
      payment = created.payment;
    }
  }

  if (!payment || !order) {
    if (!isSuccess && !isFailed) {
      return {
        statusCode: 200,
        body: {
          success: true,
          message: "Intermediate FastRR webhook acknowledged (no local order yet)",
          status,
        },
      };
    }
    console.error(
      "Payment or Order not found for FastRR webhook:",
      webhookOrderId
    );
    return {
      statusCode: 404,
      body: {
        success: false,
        message: "Payment not found for webhook order",
      },
    };
  }

  // Persist discovered gatewayOrderId / cart_id / transactionId if missing
  let paymentMetaDirty = false;
  if (
    gatewayCandidateId &&
    !payment.gatewayOrderId &&
    String(gatewayCandidateId) !== order.orderId
  ) {
    payment.gatewayOrderId = String(gatewayCandidateId);
    paymentMetaDirty = true;
  }
  if (transactionId && !payment.transactionId) {
    payment.transactionId = String(transactionId);
    paymentMetaDirty = true;
  }
  if (checkoutToken) {
    const prevIds = Array.isArray(payment.previousGatewayOrderIds)
      ? [...payment.previousGatewayOrderIds]
      : [];
    if (!prevIds.includes(String(checkoutToken))) {
      prevIds.push(String(checkoutToken));
      payment.previousGatewayOrderIds = prevIds;
      paymentMetaDirty = true;
    }
    if (!payment.checkoutToken) {
      payment.checkoutToken = String(checkoutToken);
      paymentMetaDirty = true;
    }
  }
  if (paymentMetaDirty) {
    await payment.save();
  }

  // Validate amount ONLY if positive number was actually supplied
  if (
    Number.isFinite(totalAmount) &&
    totalAmount > 0 &&
    Math.abs(totalAmount - Number(order.totalAmount)) > 1.0
  ) {
    console.warn(
      `[Webhook Warning] Amount discrepancy: webhook ${totalAmount} vs order ${order.totalAmount}`
    );
  }

  // Idempotent short-circuit for duplicate webhooks when already fully synced & pushed to Shiprocket
  if (
    isSuccess &&
    order.orderStatus === "CONFIRMED" &&
    order.paymentStatus === "PAID" &&
    order.shiprocket?.orderId &&
    order.fastrrSyncedAt
  ) {
    console.log(
      `[Webhook] Duplicate success webhook ignored (already synced + Shiprocket created): ${order.orderId}`
    );
    return {
      statusCode: 200,
      body: {
        success: true,
        message: "FastRR order webhook already processed",
        orderId: order.orderId,
        paymentId: payment._id,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
        shippingAddress: order.shippingAddress,
        shiprocket: order.shiprocket,
      },
    };
  }

  // SUCCESS CASE
  if (isSuccess) {
    console.log("FASTRR SUCCESS WEBHOOK for order:", order.orderId);

    const syncedOrder = await syncFastrrOrder(
      order,
      payment,
      checkoutOrderDetails,
      webhookData
    );

    return {
      statusCode: 200,
      body: {
        success: true,
        message: "FastRR order webhook processed successfully",
        orderId: (syncedOrder || order).orderId,
        paymentId: payment._id,
        paymentMethod: (syncedOrder || order).paymentMethod,
        paymentStatus: (syncedOrder || order).paymentStatus,
        orderStatus: (syncedOrder || order).orderStatus,
        shippingAddress: (syncedOrder || order).shippingAddress,
        shiprocket: (syncedOrder || order).shiprocket,
      },
    };
  }

  // FAILED CASE (ONLY when FastRR explicitly reports failure/cancellation)
  if (isFailed) {
    console.log("FASTRR FAILURE WEBHOOK for order:", order.orderId);
    const failReason = getFirstValue(
      webhookData?.message,
      webhookData?.error,
      webhookData?.failure_reason,
      webhookData?.data?.failure_reason,
      "FastRR checkout/payment failed"
    );

    await markOrderAndPaymentFailed(order, payment, failReason, webhookData);

    return {
      statusCode: 200,
      body: {
        success: true,
        message: "FastRR failure webhook processed",
        orderId: order.orderId,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
      },
    };
  }

  // NON-TERMINAL / INTERMEDIATE CASE (INITIATED, PROCESSING, PENDING, checkout.initiated, etc.)
  // NEVER mark ONLINE orders FAILED on intermediate webhooks!
  if (order.paymentMethod === "ONLINE") {
    if (
      payment.status !== "PAID" &&
      order.paymentStatus !== "PAID" &&
      order.orderStatus !== "CONFIRMED"
    ) {
      payment.gatewayResponse = webhookData;
      if (payment.status === "PENDING") {
        payment.status = "PROCESSING";
      }
      await payment.save();
      if (order.paymentStatus === "PENDING") {
        order.paymentStatus = "PROCESSING";
        await order.save();
      }
    }

    console.log(
      `[Webhook] Intermediate status (${status || "UNKNOWN"}) received for ONLINE order ${order.orderId} — keeping ${order.paymentStatus}.`
    );

    return {
      statusCode: 200,
      body: {
        success: true,
        message: "FastRR intermediate webhook acknowledged",
        status,
        orderId: order.orderId,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
      },
    };
  }

  // COD orders ke liye sirf webhook data store karo
  payment.gatewayResponse = webhookData;
  payment.status = "PENDING";
  await payment.save();
  await order.save();

  return {
    statusCode: 200,
    body: {
      success: true,
      message: "FastRR webhook received",
      status,
      orderId: order.orderId,
      paymentStatus: payment.status,
    },
  };
};

const fastrrWebhook = async (req, res) => {
  try {
    console.log("========================================");
    console.log("FASTRR CHECKOUT WEBHOOK RECEIVED");
    console.log("========================================");

    let rawBody;
    if (Buffer.isBuffer(req.body)) {
      rawBody = req.body.toString("utf8");
    } else if (typeof req.body === "string") {
      rawBody = req.body;
    } else {
      rawBody = JSON.stringify(req.body);
    }

    console.log("Webhook Raw Body:", rawBody);

    const receivedApiKey =
      req.headers["x-api-key"] || req.headers["api-key"];
    const receivedHmac =
      req.headers["x-api-hmac-sha256"] ||
      req.headers["x-hmac-sha256"] ||
      req.headers["x-fastrr-hmac"];

    const requireWebhookHmac =
      String(process.env.REQUIRE_FASTRR_WEBHOOK_HMAC).toLowerCase() === "true";

    if (requireWebhookHmac) {
      if (!receivedApiKey || receivedApiKey !== process.env.FASTRR_API_KEY) {
        return res.status(401).json({
          success: false,
          message: "Invalid API key",
        });
      }

      if (!receivedHmac || !verifyHmac(rawBody, receivedHmac)) {
        return res.status(401).json({
          success: false,
          message: "Invalid HMAC",
        });
      }
    } else if (receivedHmac) {
      const validHmac = verifyHmac(rawBody, receivedHmac);
      if (!validHmac) {
        console.warn(
          "[Webhook Warning] HMAC present but did not match secret, proceeding since REQUIRE_FASTRR_WEBHOOK_HMAC is false"
        );
      }
    }

    let webhookData;
    try {
      webhookData = JSON.parse(rawBody);
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook JSON",
      });
    }

    console.log("Webhook Data:", JSON.stringify(webhookData, null, 2));

    const dedupeKey = String(
      getFirstValue(
        webhookData?.order_id,
        webhookData?.orderId,
        webhookData?.platform_order_id,
        webhookData?.cart_id,
        webhookData?.paymentDetails?.transactionId,
        webhookData?.transaction_id,
        webhookData?.token,
        webhookData?.data?.order_id,
        webhookData?.data?.cart_id,
        "global"
      )
    );

    const prevLock = inFlightWebhookLocks.get(dedupeKey) || Promise.resolve();
    const currentRun = prevLock
      .catch(() => {})
      .then(() => processFastrrWebhookPayload(webhookData));
    inFlightWebhookLocks.set(dedupeKey, currentRun);

    let result;
    try {
      result = await currentRun;
    } finally {
      if (inFlightWebhookLocks.get(dedupeKey) === currentRun) {
        inFlightWebhookLocks.delete(dedupeKey);
      }
    }

    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    console.error("FASTRR WEBHOOK ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to process FastRR webhook",
      error: error.message,
    });
  }
};

// =====================================================
// GET PAYMENT
// =====================================================

const getPayment = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { paymentId } = req.params;

    const query = mongoose.isValidObjectId(paymentId)
      ? { _id: paymentId }
      : { orderId: paymentId };

    const payment = await Payment.findOne(query)
      .populate(
        "order",
        "orderId totalAmount paymentStatus orderStatus paymentMethod shippingAddress"
      )
      .lean();

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment not found",
      });
    }

    return res.status(200).json({
      success: true,
      payment: {
        id: payment._id,
        orderId: payment.orderId,
        amount: payment.amount,
        currency: payment.currency,
        paymentMethod: payment.paymentMethod,
        gateway: payment.gateway,
        status: payment.status,
        paymentId: payment.paymentId,
        transactionId: payment.transactionId,
        gatewayOrderId: payment.gatewayOrderId,
        failureReason: payment.failureReason,
        paidAt: payment.paidAt,
        createdAt: payment.createdAt,
        updatedAt: payment.updatedAt,
        shippingAddress: payment.order?.shippingAddress || null,
      },
    });
  } catch (error) {
    console.error("GET PAYMENT ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to get payment",
      error: error.message,
    });
  }
};

// =====================================================
// GET FASTRR CHECKOUT DETAILS / ADDRESS
// =====================================================

const getCheckoutAddress = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { orderId } = req.params;

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: "Order ID is required",
      });
    }

    const order = await Order.findOne({
      orderId: String(orderId),
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (order.user && userId && order.user.toString() !== userId.toString() && req.user?.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Access denied to this order",
      });
    }

    const payment = await Payment.findOne({
      order: order._id,
    });

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment not found for this order",
      });
    }

    const gatewayOrderId = payment.gatewayOrderId;
    if (!gatewayOrderId) {
      return res.status(400).json({
        success: false,
        message: "FastRR gateway order ID not found for this payment",
      });
    }

    const checkoutDetails = await fetchFastRROrderDetails(
      String(gatewayOrderId)
    );

    await resolveAndSaveOrderAddress(order, checkoutDetails, null);

    return res.status(200).json({
      success: true,
      message: "Checkout details fetched successfully",
      orderId: order.orderId,
      gatewayOrderId,
      paymentMethod: order.paymentMethod,
      shippingAddress: order.shippingAddress,
      checkoutDetails,
    });
  } catch (error) {
    console.error(
      "GET CHECKOUT DETAILS ERROR:",
      error.response?.data || error.message
    );
    return res.status(error.response?.status || 500).json({
      success: false,
      message: "Unable to fetch checkout details",
      error: error.response?.data || error.message,
    });
  }
};

// =====================================================
// EXPORTS
// =====================================================

module.exports = {
  createPayment,
  paymentSuccess,
  verifyPayment,
  paymentFailed,
  fastrrWebhook,
  getPayment,
  getCheckoutAddress,
  syncFastrrOrder,
  isPaymentSuccessful,
  isPaymentFailed,
  isStalePendingPayment,
  markOrderAndPaymentFailed,
  resolveAndSaveOrderAddress,
  updateOrderAddressFromFastRR,
  buildShiprocketOrderPayload,
  parseAddressData,
  createOrderAndPaymentFromFastRR,
  findPaymentByAnyIdentifier,
};