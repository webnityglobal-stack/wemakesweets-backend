const axios = require("axios");
const SystemConfig = require("../models/systemConfig");

// In-memory cache for production phone number ID
let activeProductionPhoneId = null;
let activeProductionDisplayPhone = null;

// Load persisted production phone ID from MongoDB
const loadProductionPhoneIdFromDb = async () => {
  try {
    const config = await SystemConfig.findOne({
      key: "WHATSAPP_PRODUCTION_PHONE_ID",
    });
    if (config && config.value) {
      activeProductionPhoneId = String(config.value.phoneId || config.value);
      activeProductionDisplayPhone = config.value.displayPhone || null;
      console.log(
        `✅ [WhatsApp] Loaded Active Production Phone ID from DB: ${activeProductionPhoneId} (${activeProductionDisplayPhone})`
      );
      return activeProductionPhoneId;
    }
  } catch (err) {
    // Database might not be connected yet during initial module require
  }
  return null;
};

// Attempt initial load immediately
loadProductionPhoneIdFromDb();

/**
 * Set and persist active production phone number ID
 */
const setActivePhoneNumberId = async (phoneId, displayPhone) => {
  if (!phoneId) return;
  activeProductionPhoneId = String(phoneId);
  if (displayPhone) activeProductionDisplayPhone = String(displayPhone);

  try {
    await SystemConfig.findOneAndUpdate(
      { key: "WHATSAPP_PRODUCTION_PHONE_ID" },
      {
        key: "WHATSAPP_PRODUCTION_PHONE_ID",
        value: {
          phoneId: String(phoneId),
          displayPhone: displayPhone || "",
        },
        description: "Active WhatsApp Production Phone Number ID",
      },
      { upsert: true, new: true }
    );
    console.log(
      `💾 [WhatsApp] Persisted Active Production Phone ID: ${phoneId} (${displayPhone || "N/A"})`
    );
  } catch (err) {
    console.warn("⚠️ [WhatsApp] Could not persist phone ID to DB:", err.message);
  }
};

const getActiveProductionPhoneId = () => {
  return activeProductionPhoneId;
};

const getActiveProductionDisplayPhone = () => {
  return activeProductionDisplayPhone;
};

// WhatsApp API configuration
const getWhatsappConfig = (overridePhoneNumberId) => {
  const token =
    process.env.WHATSAPP_ACCESS_TOKEN ||
    "EAAjsv5YpFUUBSjgKBZCQwcrqx5PM7KgZBEfqSMg2eIJxANvxHrUz0qdrzzf3DGpu60vsiINkWchSeZBU8MNTAhZCrwIEiq6F7ZAKzVtSkcNBRuhBrrZCf4zgL4gKA1QcVmCYjcT9T1BRUZCQPACDEjOQP4rmzGakNsovVxZBZAh49zvDwmvdJ6XxhXQdDoAPl6x0cLQZDZD";
  const phoneNumberId =
    overridePhoneNumberId ||
    activeProductionPhoneId ||
    process.env.WHATSAPP_PHONE_NUMBER_ID ||
    "1363580763498984";
  let version = process.env.WHATSAPP_API_VERSION || "v21.0";
  if (!version.startsWith("v") || parseInt(version.slice(1)) > 23) {
    version = "v21.0";
  }

  return {
    token,
    phoneNumberId,
    version,
    url: `https://graph.facebook.com/${version}/${phoneNumberId}/messages`,
  };
};

/**
 * Format any phone number into E.164 standard without '+' or leading zeros
 * e.g., '+91 98765-43210' -> '919876543210'
 * '9876543210' (10 digits) -> '919876543210'
 */
const formatPhoneNumber = (phone) => {
  if (!phone) return "";
  let cleaned = String(phone).replace(/\D/g, "");
  // Strip leading zeros
  cleaned = cleaned.replace(/^0+/, "");
  // If user entered e.g. +91 09876543210
  if (cleaned.startsWith("910") && cleaned.length === 13) {
    cleaned = "91" + cleaned.slice(3);
  }
  // Standard 10-digit Indian phone number
  if (cleaned.length === 10) {
    cleaned = "91" + cleaned;
  }
  return cleaned;
};

/**
 * Core send helper for WhatsApp Cloud API
 */
const callWhatsappApi = async (payload, overridePhoneNumberId) => {
  if (!activeProductionPhoneId && !overridePhoneNumberId) {
    await loadProductionPhoneIdFromDb();
  }
  const { token, url } = getWhatsappConfig(overridePhoneNumberId);

  if (!token || !url) {
    console.error("❌ WhatsApp configuration missing in .env");
    return { success: false, error: "WhatsApp configuration missing" };
  }

  try {
    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });

    return { success: true, data: response.data };
  } catch (error) {
    const errorDetails = error.response ? error.response.data : error.message;
    console.error("❌ WhatsApp API Error:", JSON.stringify(errorDetails, null, 2));
    return { success: false, error: errorDetails };
  }
};

/**
 * Send standard plain text message
 */
const sendTextMessage = async (to, text, overridePhoneNumberId) => {
  const formattedPhone = formatPhoneNumber(to);
  if (!formattedPhone) return { success: false, error: "Invalid phone number" };

  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: formattedPhone,
    type: "text",
    text: { body: text },
  };

  return await callWhatsappApi(payload, overridePhoneNumberId);
};

/**
 * Send interactive buttons (up to 3 buttons)
 * @param {string} to - Recipient phone
 * @param {string} bodyText - Main text body
 * @param {Array<{id: string, title: string}>} buttons - Array of button objects (max 3)
 */
const sendInteractiveButtons = async (to, bodyText, buttons = [], overridePhoneNumberId) => {
  const formattedPhone = formatPhoneNumber(to);
  if (!formattedPhone) return { success: false, error: "Invalid phone number" };

  const formattedButtons = buttons.slice(0, 3).map((btn) => ({
    type: "reply",
    reply: {
      id: btn.id,
      title: btn.title.slice(0, 20), // Max 20 chars
    },
  }));

  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: formattedPhone,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: bodyText },
      action: { buttons: formattedButtons },
    },
  };

  return await callWhatsappApi(payload, overridePhoneNumberId);
};

/**
 * Send template message with auto-retry across language codes (en <-> en_US)
 * @param {string} to - Recipient phone
 * @param {string} templateName - Approved template name
 * @param {Array<string>} bodyParameters - Array of text parameter strings for {{1}}, {{2}}, etc.
 * @param {string} languageCode - Preferred language code (default 'en')
 * @param {string} overridePhoneNumberId - Optional phone number ID override
 * @param {Array<Object>} buttonComponents - Optional button components (e.g. for dynamic URL buttons)
 */
const sendTemplateMessage = async (
  to,
  templateName,
  bodyParameters = [],
  languageCode = "en",
  overridePhoneNumberId,
  buttonComponents = []
) => {
  const formattedPhone = formatPhoneNumber(to);
  if (!formattedPhone) return { success: false, error: "Invalid phone number" };

  const components = [];

  if (bodyParameters && bodyParameters.length > 0) {
    components.push({
      type: "body",
      parameters: bodyParameters.map((param) => ({
        type: "text",
        text: String(param || ""),
      })),
    });
  }

  if (buttonComponents && buttonComponents.length > 0) {
    components.push(...buttonComponents);
  }

  const buildPayload = (lang) => ({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: formattedPhone,
    type: "template",
    template: {
      name: templateName,
      language: { code: lang },
      components: components.length > 0 ? components : undefined,
    },
  });

  const englishVariants = ["en", "en_US", "en_GB"];
  const candidateCodes = englishVariants.includes(languageCode)
    ? [languageCode, ...englishVariants.filter((c) => c !== languageCode)]
    : [languageCode];

  let result = null;
  for (const code of candidateCodes) {
    result = await callWhatsappApi(buildPayload(code), overridePhoneNumberId);
    if (result.success) {
      return result;
    }
    const errStr = JSON.stringify(result.error || "");
    const isLangError =
      errStr.includes("132001") ||
      errStr.toLowerCase().includes("language") ||
      errStr.toLowerCase().includes("does not exist");
    if (!isLangError) {
      break;
    }
    console.log(
      `🔄 Template '${templateName}' not found in '${code}', trying alternate code...`
    );
  }

  return result;
};

// =====================================================
// 7 SPECIFIC TEMPLATE METHODS
// =====================================================

/**
 * 1. Welcome Message
 * Template: wms_welcome
 * {{1}} = Customer Name
 */
const sendWelcomeTemplate = async (to, customerName, overridePhoneNumberId) => {
  const name =
    customerName &&
    String(customerName).trim() &&
    !["friend", "customer"].includes(String(customerName).trim().toLowerCase())
      ? String(customerName).trim()
      : "Customer";

  // 1. Try with customerName variable (template has {{1}})
  let res = await sendTemplateMessage(
    to,
    "wms_welcome",
    [name],
    "en",
    overridePhoneNumberId
  );

  // 2. If failed due to template/parameter mismatch, retry without parameters (if template was created as static text)
  if (!res.success) {
    const errStr = JSON.stringify(res.error || "");
    if (
      errStr.includes("132001") ||
      errStr.includes("132000") ||
      errStr.toLowerCase().includes("does not exist") ||
      errStr.toLowerCase().includes("param")
    ) {
      console.log(
        "🔄 Retrying 'wms_welcome' without body parameters (in case template was created as static text)..."
      );
      const noParamRes = await sendTemplateMessage(
        to,
        "wms_welcome",
        [],
        "en",
        overridePhoneNumberId
      );
      if (noParamRes.success) return noParamRes;
      res = noParamRes;
    }
  }

  // 3. If still unavailable, fallback to hello_world template
  if (!res.success) {
    const errStr = JSON.stringify(res.error || "");
    if (
      errStr.includes("132001") ||
      errStr.includes("132000") ||
      errStr.toLowerCase().includes("does not exist") ||
      errStr.toLowerCase().includes("template")
    ) {
      console.warn(
        "⚠️ 'wms_welcome' template unavailable, falling back to 'hello_world' template..."
      );
      const helloRes = await sendTemplateMessage(
        to,
        "hello_world",
        [],
        "en_US",
        overridePhoneNumberId
      );
      if (helloRes.success) return helloRes;
    }
  }
  return res;
};

/**
 * Comprehensive Welcome Notification:
 * Attempts approved template 'wms_welcome' first (with en/en_US auto-retry).
 * If template fails (e.g. pending Meta approval), falls back to rich text message.
 */
const sendWelcomeNotification = async (to, customerName, overridePhoneNumberId) => {
  const formattedPhone = formatPhoneNumber(to);
  if (!formattedPhone) {
    console.warn("⚠️ Invalid phone number for welcome message:", to);
    return { success: false, error: "Invalid phone number" };
  }

  const name = customerName || "Friend";
  console.log(`📩 Initiating WhatsApp Welcome message to ${formattedPhone} (${name})...`);

  // Ensure production phone ID is loaded
  if (!activeProductionPhoneId && !overridePhoneNumberId) {
    await loadProductionPhoneIdFromDb();
  }

  // 1. Try sending the official wms_welcome template
  const templateResult = await sendWelcomeTemplate(formattedPhone, name, overridePhoneNumberId);
  if (templateResult.success) {
    console.log(`✅ [WhatsApp Welcome] Template 'wms_welcome' sent successfully to ${formattedPhone}`);
    return templateResult;
  }

  // Check if error is because user is not on WhatsApp (Error 131026)
  const errStr = JSON.stringify(templateResult.error || "");
  if (errStr.includes("131026") || errStr.toLowerCase().includes("not a valid whatsapp user")) {
    console.log(`ℹ️ [WhatsApp Welcome] Recipient ${formattedPhone} is not registered on WhatsApp.`);
    return { success: false, notOnWhatsApp: true, error: templateResult.error };
  }

  console.warn(
    `⚠️ [WhatsApp Welcome] Template 'wms_welcome' failed. Attempting text message fallback...`
  );

  // 2. Fallback: If template failed, try sending a rich text message
  // (Works if user already chatted with the bot within the 24-hr customer service window)
  const websiteUrl =
    process.env.FRONTEND_URL || "https://wemakesweets.com";
  const fallbackMessage =
    `🍬 *Welcome to WeMake Sweets & Snacks, ${name}!* 👋\n\n` +
    `We're delighted to have you with us! Discover our delicious range of authentic, traditional sweets and snacks, made fresh to bring sweetness to every celebration.\n\n` +
    `🛍️ *Browse & Order Online:*\n${websiteUrl}/products\n\n` +
    `Thank you for joining WeMake Sweets & Snacks! ❤️\n` +
    `_Reply *Hi* anytime to browse products, track orders, or get help._`;

  const textResult = await sendTextMessage(formattedPhone, fallbackMessage, overridePhoneNumberId);
  if (textResult.success) {
    console.log(
      `✅ [WhatsApp Welcome] Fallback text message sent successfully to ${formattedPhone}`
    );
    return textResult;
  }

  console.error(`❌ [WhatsApp Welcome] Both template and text fallback failed to send to ${formattedPhone}`);
  return {
    success: false,
    templateError: templateResult.error,
    textError: textResult.error,
  };
};

/**
 * 2. Login OTP
 * Template: wms_login_otp
 * {{1}} = OTP
 * In Meta Cloud API, wms_login_otp is an AUTHENTICATION template with:
 * - Body: *{{1}}* is your verification code...
 * - Dynamic URL "Copy code" button at index 0: requires URL suffix parameter {{1}}
 */
const sendLoginOtpTemplate = async (to, otp) => {
  const otpStr = String(otp || "").trim();

  // Primary attempt: Include button parameter for dynamic URL button at index 0
  const buttonComponents = [
    {
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [
        {
          type: "text",
          text: otpStr,
        },
      ],
    },
  ];

  let res = await sendTemplateMessage(
    to,
    "wms_login_otp",
    [otpStr],
    "en",
    undefined,
    buttonComponents
  );

  if (res.success) {
    return res;
  }

  const errStr = JSON.stringify(res.error || "");
  console.warn("⚠️ [WhatsApp OTP Template] Attempt with string index '0' failed:", errStr);

  // If failed with button/parameter error, retry with numeric index 0
  if (errStr.includes("button") || errStr.includes("131008")) {
    const numIndexButton = [
      {
        type: "button",
        sub_type: "url",
        index: 0,
        parameters: [
          {
            type: "text",
            text: otpStr,
          },
        ],
      },
    ];

    const retryNumeric = await sendTemplateMessage(
      to,
      "wms_login_otp",
      [otpStr],
      "en",
      undefined,
      numIndexButton
    );
    if (retryNumeric.success) return retryNumeric;

    // Also retry without button in case the template was modified in Meta
    const retryNoButton = await sendTemplateMessage(
      to,
      "wms_login_otp",
      [otpStr],
      "en"
    );
    if (retryNoButton.success) return retryNoButton;
  }

  return res;
};

/**
 * Send Password Reset OTP via WhatsApp:
 * 1. Tries wms_login_otp template (with en/en_US auto-retry)
 * 2. If template fails/pending, falls back to rich formatted text message
 */
const sendResetPasswordOtp = async (to, otp, customerName) => {
  const formattedPhone = formatPhoneNumber(to);
  if (!formattedPhone) {
    return { success: false, error: "Invalid phone number" };
  }

  const name = customerName || "Customer";
  console.log(`🔐 [WhatsApp Reset OTP] Sending OTP to ${formattedPhone} (${name})...`);

  // 1. Try sending the official OTP template (wms_login_otp)
  const templateResult = await sendLoginOtpTemplate(formattedPhone, otp);
  if (templateResult.success) {
    console.log(`✅ [WhatsApp Reset OTP] Template 'wms_login_otp' sent successfully to ${formattedPhone}`);
    return templateResult;
  }

  // Check if error is because user is not on WhatsApp (Error 131026)
  const errStr = JSON.stringify(templateResult.error || "");
  if (errStr.includes("131026") || errStr.toLowerCase().includes("not a valid whatsapp user")) {
    console.log(`ℹ️ [WhatsApp Reset OTP] Recipient ${formattedPhone} is not registered on WhatsApp.`);
    return { success: false, notOnWhatsApp: true, error: templateResult.error };
  }

  console.warn(`⚠️ [WhatsApp Reset OTP] Template failed, attempting text message fallback...`);

  // 2. Fallback: formatted text message (works if user has interacted with the bot within 24h)
  const fallbackMessage =
    `🔐 *WeMake Sweets & Snacks - Password Reset*\n\n` +
    `Hello ${name},\n\n` +
    `Your password reset verification code is:\n\n` +
    `👉 *${otp}*\n\n` +
    `This code is valid for 10 minutes.\n` +
    `For your security, please do not share this code with anyone.\n\n` +
    `_If you did not request a password reset, please ignore this message._`;

  const textResult = await sendTextMessage(formattedPhone, fallbackMessage);
  if (textResult.success) {
    console.log(`✅ [WhatsApp Reset OTP] Fallback text message sent successfully to ${formattedPhone}`);
    return textResult;
  }

  console.error(`❌ [WhatsApp Reset OTP] Both template and text fallback failed to send to ${formattedPhone}`);
  return {
    success: false,
    templateError: templateResult.error,
    textError: textResult.error,
  };
};

const sanitizeTemplateParam = (value, fallback = "N/A") => {
  const cleaned = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || fallback;
};

const formatOrderItems = (items = []) => {
  if (!Array.isArray(items) || items.length === 0) {
    return "WeMake Sweets & Snacks";
  }
  const parts = items
    .map((item) => {
      const itemName = String(item?.name || "Item").trim();
      const qty = Number(item?.quantity || 1);
      return qty > 1 ? `${itemName} x${qty}` : itemName;
    })
    .filter(Boolean);
  const summary = sanitizeTemplateParam(parts.join(", "), "WeMake Sweets & Snacks");
  return summary.length > 500 ? `${summary.slice(0, 497)}...` : summary;
};

const formatDeliveryDate = (value) => {
  if (!value) return "3-5 business days";
  const raw = String(value).trim();
  if (!raw) return "3-5 business days";
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }
  return sanitizeTemplateParam(raw, "3-5 business days");
};

/**
 * 3. Order Confirmed
 * Template: wms_order_confirmed
 * {{1}} = Customer Name, {{2}} = Order ID, {{3}} = Items
 */
const sendOrderConfirmedTemplate = async (to, customerName, orderId, items) => {
  const name = sanitizeTemplateParam(customerName, "Valued Customer");
  const oid = sanitizeTemplateParam(orderId, "Order");
  const itemsText = Array.isArray(items)
    ? formatOrderItems(items)
    : sanitizeTemplateParam(items, "WeMake Sweets & Snacks");

  return await sendTemplateMessage(to, "wms_order_confirmed", [
    name,
    oid,
    itemsText,
  ]);
};

/**
 * 4. Order Packed
 * Template: wms_order_packed
 * {{1}} = Customer Name, {{2}} = Order ID
 */
const sendOrderPackedTemplate = async (to, customerName, orderId) => {
  return await sendTemplateMessage(to, "wms_order_packed", [
    customerName || "Valued Customer",
    orderId,
  ]);
};

/**
 * 5. Order Shipped
 * Template: wms_order_shipped
 * {{1}} = Customer Name, {{2}} = Order ID, {{3}} = Courier, {{4}} = Tracking Link, {{5}} = Expected Delivery
 */
const sendOrderShippedTemplate = async (
  to,
  customerName,
  orderId,
  courier,
  trackingLink,
  deliveryDate
) => {
  const websiteUrl = (process.env.FRONTEND_URL || "https://wemakesweets.com").replace(/\/+$/, "");
  const name = sanitizeTemplateParam(customerName, "Valued Customer");
  const oid = sanitizeTemplateParam(orderId, "Order");
  const courierText = sanitizeTemplateParam(courier, "Our Delivery Partner");
  const trackingText = sanitizeTemplateParam(
    trackingLink,
    `${websiteUrl}/orders/${encodeURIComponent(oid)}`
  );
  const etaText = formatDeliveryDate(deliveryDate);

  return await sendTemplateMessage(to, "wms_order_shipped", [
    name,
    oid,
    courierText,
    trackingText,
    etaText,
  ]);
};

/**
 * 6. Out for Delivery
 * Template: wms_out_for_delivery
 * {{1}} = Customer Name, {{2}} = Order ID
 */
const sendOutForDeliveryTemplate = async (to, customerName, orderId) => {
  return await sendTemplateMessage(to, "wms_out_for_delivery", [
    customerName || "Valued Customer",
    orderId,
  ]);
};

/**
 * 7. Delivered
 * Template: wms_order_delivered
 * {{1}} = Customer Name, {{2}} = Review Link
 */
const sendOrderDeliveredTemplate = async (to, customerName, orderId, reviewLink) => {
  const websiteUrl = (process.env.FRONTEND_URL || "https://wemakesweets.com").replace(/\/+$/, "");
  const name =
    customerName &&
    String(customerName).trim() &&
    !["customer", "valued customer"].includes(String(customerName).trim().toLowerCase())
      ? sanitizeTemplateParam(customerName, "Customer")
      : "Customer";
  const link = sanitizeTemplateParam(reviewLink, `${websiteUrl}/my-orders`);

  return await sendTemplateMessage(to, "wms_order_delivered", [
    name,
    link,
  ]);
};

// =====================================================
// UNIFIED ORDER STATUS NOTIFIER
// =====================================================

/**
 * Unified helper to trigger appropriate WhatsApp notification on order status change
 * Safely resolves phone and customer name from order object or DB
 */
const sendOrderStatusNotification = async (orderOrId, newStatus) => {
  try {
    let order = orderOrId;
    if (typeof orderOrId === "string") {
      const Order = require("../models/order");
      order = await Order.findById(orderOrId).populate("user", "name phone");
    }

    if (!order) {
      console.warn("⚠️ sendOrderStatusNotification: Order not found");
      return;
    }

    // Determine phone and customer name
    let phone =
      (order.shippingAddress?.phone &&
      !["9999999999", "0000000000"].includes(String(order.shippingAddress.phone).trim())
        ? order.shippingAddress.phone
        : null) ||
      (order.user && typeof order.user === "object" ? order.user.phone : null);

    let customerName =
      (order.shippingAddress?.name &&
      !["customer", "valued customer"].includes(String(order.shippingAddress.name).trim().toLowerCase())
        ? order.shippingAddress.name
        : null) ||
      (order.user && typeof order.user === "object" ? order.user.name : null);

    if ((!phone || !customerName) && order.user) {
      try {
        const User = require("../models/user");
        const userDoc = await User.findById(order.user).lean();
        if (userDoc) {
          if (!phone) phone = userDoc.phone;
          if (!customerName) customerName = userDoc.name;
        }
      } catch (_) {}
    }

    if (!phone && order.shippingAddress?.phone) {
      phone = order.shippingAddress.phone;
    }

    customerName = customerName || "Customer";

    if (!phone) {
      console.warn(`⚠️ No phone number found for order ${order.orderId || order._id}`);
      return;
    }

    const orderId = order.orderId || String(order._id);
    let normalizedStatus = String(newStatus || "").toUpperCase().trim().replace(/\s+/g, "_");

    if (normalizedStatus === "IN_TRANSIT") {
      normalizedStatus = "SHIPPED";
    }
    if (
      normalizedStatus === "DELIVERED" ||
      normalizedStatus.includes("DELIVERED") ||
      normalizedStatus === "DELIVERY"
    ) {
      normalizedStatus = "DELIVERED";
    }
    if (
      normalizedStatus.includes("OUT_FOR_DELIVERY") ||
      normalizedStatus.includes("OUT_FOR_DELIV")
    ) {
      normalizedStatus = "OUT_FOR_DELIVERY";
    }

    // Prevent duplicate WhatsApp notifications for the same status on this order
    const Order = require("../models/order");
    const currentOrder = await Order.findById(order._id)
      .select("whatsappNotificationsSent")
      .lean();
    const alreadySent = currentOrder?.whatsappNotificationsSent || [];

    if (alreadySent.includes(normalizedStatus)) {
      console.log(
        `ℹ️ WhatsApp notification for '${normalizedStatus}' already sent for order ${orderId}. Skipping duplicate.`
      );
      return { success: true, message: "Already sent" };
    }

    console.log(`📲 WhatsApp Status Update: Order ${orderId} -> ${normalizedStatus} for ${phone} (${customerName})`);

    let result = null;
    switch (normalizedStatus) {
      case "CONFIRMED":
        result = await sendOrderConfirmedTemplate(
          phone,
          customerName,
          orderId,
          order.items
        );
        break;
      case "PACKED":
        result = await sendOrderPackedTemplate(phone, customerName, orderId);
        break;
      case "SHIPPED": {
        const websiteUrl = (process.env.FRONTEND_URL || "https://wemakesweets.com").replace(/\/+$/, "");
        let courierName = order.shiprocket?.courierName || "";
        let awbCode = order.shiprocket?.awbCode || "";
        let trackingUrl = order.shiprocket?.trackingUrl || "";
        let deliveryDate = "";

        if (order.shiprocket?.shipmentId || awbCode) {
          try {
            const { trackByShipment, trackByAWB } = require("./shiprocketService");
            const trackRes = order.shiprocket?.shipmentId
              ? await trackByShipment(order.shiprocket.shipmentId)
              : await trackByAWB(awbCode);

            const trackingData =
              (order.shiprocket?.shipmentId && trackRes?.[order.shiprocket.shipmentId]?.tracking_data) ||
              trackRes?.tracking_data ||
              (trackRes && typeof trackRes === "object" ? Object.values(trackRes)[0]?.tracking_data : null) ||
              null;

            const trackEntry = trackingData?.shipment_track?.[0] || {};
            if (!courierName && trackEntry.courier_name) {
              courierName = trackEntry.courier_name;
            }
            if (!awbCode && trackEntry.awb_code) {
              awbCode = trackEntry.awb_code;
            }
            if (!trackingUrl && trackingData?.track_url) {
              trackingUrl = trackingData.track_url;
            }
            deliveryDate = trackingData?.etd || trackEntry.edd || trackEntry.etd || "";
          } catch (srErr) {
            console.warn(
              `⚠️ [WhatsApp SHIPPED] Could not fetch Shiprocket tracking details for ${orderId}:`,
              srErr.message
            );
          }
        }

        const finalTrackingLink =
          trackingUrl ||
          (awbCode ? `https://shiprocket.co/tracking/${awbCode}` : `${websiteUrl}/orders/${encodeURIComponent(orderId)}`);

        result = await sendOrderShippedTemplate(
          phone,
          customerName,
          orderId,
          courierName,
          finalTrackingLink,
          deliveryDate
        );
        break;
      }
      case "OUT_FOR_DELIVERY":
        result = await sendOutForDeliveryTemplate(phone, customerName, orderId);
        break;
      case "DELIVERED": {
        const websiteUrl = (process.env.FRONTEND_URL || "https://wemakesweets.com").replace(/\/+$/, "");
        const singleItem =
          Array.isArray(order.items) && order.items.length === 1 ? order.items[0] : null;
        const singleProductId =
          singleItem?.product && typeof singleItem.product === "object"
            ? singleItem.product._id || singleItem.product.id
            : singleItem?.product;
        const reviewLink = singleProductId
          ? `${websiteUrl}/products/${singleProductId}#reviews`
          : `${websiteUrl}/my-orders`;

        result = await sendOrderDeliveredTemplate(
          phone,
          customerName,
          orderId,
          reviewLink
        );
        break;
      }
      default:
        console.log(`ℹ️ No WhatsApp template configured for status: ${normalizedStatus}`);
        return null;
    }

    if (result?.success) {
      console.log(`✅ WhatsApp ${normalizedStatus} notification sent successfully for ${orderId}`);
      await Order.updateOne(
        { _id: order._id },
        { $addToSet: { whatsappNotificationsSent: normalizedStatus } }
      ).catch(() => {});
    } else {
      console.warn(`⚠️ WhatsApp ${normalizedStatus} notification failed for ${orderId}:`, result?.error);
    }

    return result;
  } catch (error) {
    console.error("❌ Failed to send WhatsApp order status notification:", error.message);
  }
};

module.exports = {
  formatPhoneNumber,
  sendTextMessage,
  sendInteractiveButtons,
  sendTemplateMessage,
  sendWelcomeTemplate,
  sendWelcomeNotification,
  sendLoginOtpTemplate,
  sendResetPasswordOtp,
  sendOrderConfirmedTemplate,
  sendOrderPackedTemplate,
  sendOrderShippedTemplate,
  sendOutForDeliveryTemplate,
  sendOrderDeliveredTemplate,
  sendOrderStatusNotification,
  setActivePhoneNumberId,
  getActiveProductionPhoneId,
  getActiveProductionDisplayPhone,
  loadProductionPhoneIdFromDb,
};

