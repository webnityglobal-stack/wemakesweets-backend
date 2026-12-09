const User = require("../models/user");
const Product = require("../models/product");
const Order = require("../models/order");
const Payment = require("../models/payment");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const whatsappService = require("../services/whatsappService");


// ========================================
// GET ADMIN DASHBOARD
// ========================================

const getAdminDashboard = async (req, res) => {
  try {
    // =================================================
    // DATE RANGE - LAST 7 DAYS
    // =================================================

    const now = new Date();

    const sevenDaysAgo = new Date(now);

    sevenDaysAgo.setDate(
      sevenDaysAgo.getDate() - 6
    );

    sevenDaysAgo.setHours(0, 0, 0, 0);


    // =================================================
    // ALL ORDERS
    // =================================================

    const orders = await Order.find()
      .populate(
        "user",
        "name email phone"
      )
      .populate(
        "items.product",
        "name price images sku"
      )
      .sort({
        createdAt: -1,
      });


    // =================================================
    // VALID ORDERS
    // CANCELLED ORDERS SALES ME INCLUDE NAHI HONGE
    // =================================================

    const validOrders = orders.filter(
      (order) =>
        String(
          order.orderStatus
        ).toUpperCase() !== "CANCELLED"
    );


    // =================================================
    // 1. GROSS SALES
    // =================================================

    const grossSales =
      validOrders.reduce(
        (total, order) =>
          total +
          Number(
            order.totalAmount || 0
          ),
        0
      );


    // =================================================
    // 2. TOTAL ORDERS
    // =================================================

    const totalOrders =
      orders.length;


    // =================================================
    // 3. ACTIVE PRODUCTS
    // =================================================

    const activeProducts =
      await Product.countDocuments();


    // =================================================
    // 4. AVERAGE ORDER VALUE
    // =================================================

    const averageOrderValue =
      validOrders.length > 0
        ? Math.round(
          grossSales /
          validOrders.length
        )
        : 0;


    // =================================================
    // 5. SALES TREND - LAST 7 DAYS
    // =================================================

    const salesAggregation =
      await Order.aggregate([
        {
          $match: {
            createdAt: {
              $gte: sevenDaysAgo,
              $lte: now,
            },

            $expr: {
              $ne: [
                {
                  $toUpper:
                    "$orderStatus",
                },
                "CANCELLED",
              ],
            },
          },
        },

        {
          $group: {
            _id: {
              $dateToString: {
                format:
                  "%Y-%m-%d",

                date: "$createdAt",

                timezone:
                  "Asia/Kolkata",
              },
            },

            revenue: {
              $sum:
                "$totalAmount",
            },

            orders: {
              $sum: 1,
            },
          },
        },

        {
          $sort: {
            _id: 1,
          },
        },
      ]);


    // =================================================
    // CREATE ALL 7 DAYS
    // =================================================

    const salesMap = {};

    salesAggregation.forEach(
      (item) => {
        salesMap[item._id] = {
          revenue:
            item.revenue,

          orders:
            item.orders,
        };
      }
    );


    const salesTrend = [];

    for (
      let i = 0;
      i < 7;
      i++
    ) {
      const date =
        new Date(
          sevenDaysAgo
        );

      date.setDate(
        sevenDaysAgo.getDate() +
        i
      );

      const dateString =
        date.toLocaleDateString(
          "en-CA",
          {
            timeZone:
              "Asia/Kolkata",
          }
        );

      salesTrend.push({
        date:
          dateString,

        revenue:
          salesMap[
            dateString
          ]?.revenue || 0,

        orders:
          salesMap[
            dateString
          ]?.orders || 0,
      });
    }


    // =================================================
    // 6. WEEKLY ORDERS
    // =================================================

    const weeklyOrders =
      salesTrend.reduce(
        (total, day) =>
          total + day.orders,
        0
      );


    // =================================================
    // 7. PEAK DAY
    // =================================================

    let peakDay = null;

    if (
      salesTrend.length > 0
    ) {
      const peak =
        salesTrend.reduce(
          (max, current) =>
            current.revenue >
              max.revenue
              ? current
              : max
        );

      peakDay = {
        date:
          peak.date,

        revenue:
          peak.revenue,

        orders:
          peak.orders,
      };
    }


    // =================================================
    // 8. PAYMENT SPLIT
    // =================================================

    const codOrders =
      validOrders.filter(
        (order) =>
          order.paymentMethod ===
          "COD"
      ).length;


    const prepaidOrders =
      validOrders.filter(
        (order) =>
          order.paymentMethod ===
          "ONLINE"
      ).length;


    const paymentOrders =
      codOrders +
      prepaidOrders;


    const codPercentage =
      paymentOrders > 0
        ? Math.round(
          (codOrders /
            paymentOrders) *
          100
        )
        : 0;


    const prepaidPercentage =
      paymentOrders > 0
        ? Math.round(
          (prepaidOrders /
            paymentOrders) *
          100
        )
        : 0;


    // =================================================
    // 9. ORDER STATUS BREAKDOWN
    // =================================================

    const statusBreakdown = {
      pending: 0,
      confirmed: 0,
      processing: 0,
      shipped: 0,
      delivered: 0,
      cancelled: 0,
    };


    orders.forEach(
      (order) => {
        const status =
          order.orderStatus?.toLowerCase();

        if (
          Object.prototype.hasOwnProperty.call(
            statusBreakdown,
            status
          )
        ) {
          statusBreakdown[
            status
          ]++;
        }
      }
    );


    // =================================================
    // 10. TOP PRODUCTS
    // =================================================

    const topProducts =
      await Order.aggregate([
        {
          $match: {
            $expr: {
              $ne: [
                {
                  $toUpper:
                    "$orderStatus",
                },
                "CANCELLED",
              ],
            },
          },
        },

        {
          $unwind:
            "$items",
        },

        {
          $group: {
            _id:
              "$items.product",

            productName: {
              $first:
                "$items.name",
            },

            quantitySold: {
              $sum:
                "$items.quantity",
            },

            revenue: {
              $sum:
                "$items.total",
            },
          },
        },

        {
          $sort: {
            quantitySold: -1,
          },
        },

        {
          $limit: 5,
        },
      ]);


    // =================================================
    // 11. RECENT ORDERS
    // =================================================

    const recentOrders =
      orders
        .slice(0, 5)
        .map(
          (order) => ({
            _id:
              order._id,

            orderId:
              order.orderId,

            customer: {
              name:
                order.user?.name ||
                order.shippingAddress
                  ?.name ||
                "Unknown",

              email:
                order.user?.email ||
                order.shippingAddress
                  ?.email ||
                "",

              phone:
                order.user?.phone ||
                order.shippingAddress
                  ?.phone ||
                "",

              city:
                order.shippingAddress
                  ?.city ||
                "",
            },

            items:
              order.items,

            total:
              order.totalAmount,

            payment:
              order.paymentMethod,

            paymentStatus:
              order.paymentStatus,

            status:
              order.orderStatus,

            createdAt:
              order.createdAt,
          })
        );


    // =================================================
    // 12. RESPONSE
    // =================================================

    return res.status(200).json({
      success: true,

      dashboard: {
        summary: {
          grossSales,
          totalOrders,
          activeProducts,
          averageOrderValue,
        },

        salesTrend,

        weeklyStats: {
          weeklyOrders,
          peakDay,
        },

        paymentSplit: {
          cod: codOrders,
          prepaid: prepaidOrders,
          total: paymentOrders,
          codPercentage,
          prepaidPercentage,
        },

        orderStatus:
          statusBreakdown,

        topProducts,

        recentOrders,
      },
    });

  } catch (error) {
    console.error(
      "Admin Dashboard Error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to fetch admin dashboard",
    });
  }
};



// ========================================
// GET ALL ORDERS FOR ADMIN
// PAGINATION + GLOBAL SEARCH + FILTER
// ========================================

const getAllOrders = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      status,
      paymentMethod,
      search,
    } = req.query;

    // =================================================
    // PAGINATION
    // =================================================

    const pageNumber = Math.max(
      parseInt(page) || 1,
      1
    );

    const limitNumber = Math.min(
      Math.max(parseInt(limit) || 20, 1),
      100
    );

    const skip =
      (pageNumber - 1) * limitNumber;

    // =================================================
    // BASE FILTER
    // =================================================

    const filter = {};

    // =================================================
    // STATUS FILTER
    // =================================================

    if (status && status.trim()) {
      filter.orderStatus = status
        .trim()
        .toUpperCase();
    }

    // =================================================
    // PAYMENT METHOD FILTER
    // =================================================

    if (
      paymentMethod &&
      paymentMethod.trim()
    ) {
      filter.paymentMethod =
        paymentMethod
          .trim()
          .toUpperCase();
    }

    // =================================================
    // GLOBAL SEARCH
    // =================================================

    if (search && search.trim()) {
      const searchValue =
        search.trim();

      // Escape regex special characters
      const escapedSearch =
        searchValue.replace(
          /[.*+?^${}()|[\]\\]/g,
          "\\$&"
        );

      const regex = new RegExp(
        escapedSearch,
        "i"
      );

      // =================================================
      // SEARCH USERS
      // =================================================

      const matchingUsers =
        await User.find({
          $or: [
            {
              name: regex,
            },
            {
              email: regex,
            },
            {
              phone: regex,
            },
          ],
        }).select("_id");

      const userIds =
        matchingUsers.map(
          (user) => user._id
        );

      // =================================================
      // SEARCH PRODUCTS
      // =================================================

      const matchingProducts =
        await Product.find({
          $or: [
            {
              name: regex,
            },
            {
              slug: regex,
            },
            {
              sku: regex,
            },
            {
              shiprocketId:
                !isNaN(Number(searchValue))
                  ? Number(searchValue)
                  : -1,
            },
          ],
        }).select("_id");

      const productIds =
        matchingProducts.map(
          (product) => product._id
        );

      // =================================================
      // NUMERIC SEARCH
      // =================================================

      const numericValue =
        Number(searchValue);

      const isNumeric =
        !Number.isNaN(numericValue);

      // =================================================
      // GLOBAL SEARCH CONDITIONS
      // =================================================

      const searchConditions = [

        // ---------------------------------------------
        // ORDER ID
        // ---------------------------------------------

        {
          orderId: regex,
        },

        // ---------------------------------------------
        // CUSTOMER / USER
        // ---------------------------------------------

        ...(userIds.length > 0
          ? [
              {
                user: {
                  $in: userIds,
                },
              },
            ]
          : []),

        // ---------------------------------------------
        // SHIPPING NAME
        // ---------------------------------------------

        {
          "shippingAddress.name":
            regex,
        },

        // ---------------------------------------------
        // SHIPPING PHONE
        // ---------------------------------------------

        {
          "shippingAddress.phone":
            regex,
        },

        // ---------------------------------------------
        // SHIPPING EMAIL
        // ---------------------------------------------

        {
          "shippingAddress.email":
            regex,
        },

        // ---------------------------------------------
        // ADDRESS
        // ---------------------------------------------

        {
          "shippingAddress.address":
            regex,
        },

        // ---------------------------------------------
        // CITY
        // ---------------------------------------------

        {
          "shippingAddress.city":
            regex,
        },

        // ---------------------------------------------
        // STATE
        // ---------------------------------------------

        {
          "shippingAddress.state":
            regex,
        },

        // ---------------------------------------------
        // PINCODE
        // ---------------------------------------------

        {
          "shippingAddress.pincode":
            regex,
        },

        // ---------------------------------------------
        // COUNTRY
        // ---------------------------------------------

        {
          "shippingAddress.country":
            regex,
        },

        // ---------------------------------------------
        // PRODUCT NAME
        // ---------------------------------------------

        {
          "items.name":
            regex,
        },

        // ---------------------------------------------
        // PRODUCT SKU
        // ---------------------------------------------

        {
          "items.sku":
            regex,
        },

        // ---------------------------------------------
        // PRODUCT ID
        // ---------------------------------------------

        ...(productIds.length > 0
          ? [
              {
                "items.product": {
                  $in: productIds,
                },
              },
            ]
          : []),

        // ---------------------------------------------
        // PAYMENT METHOD
        // ---------------------------------------------

        {
          paymentMethod:
            regex,
        },

        // ---------------------------------------------
        // PAYMENT STATUS
        // ---------------------------------------------

        {
          paymentStatus:
            regex,
        },

        // ---------------------------------------------
        // ORDER STATUS
        // ---------------------------------------------

        {
          orderStatus:
            regex,
        },

        // ---------------------------------------------
        // ORDER AMOUNT
        // ---------------------------------------------

        ...(isNumeric
          ? [
              {
                totalAmount:
                  numericValue,
              },
            ]
          : []),
      ];

      filter.$or =
        searchConditions;
    }

    // =================================================
    // TOTAL ORDERS
    // =================================================

    const totalOrders =
      await Order.countDocuments(
        filter
      );

    // =================================================
    // FETCH ORDERS
    // =================================================

    const orders =
      await Order.find(filter)
        .populate(
          "user",
          "name email phone"
        )
        .populate(
          "items.product",
          "name salePrice mrp images slug"
        )
        .populate(
          "paymentId"
        )
        .sort({
          createdAt: -1,
        })
        .skip(skip)
        .limit(limitNumber);

    // =================================================
    // TOTAL PAGES
    // =================================================

    const totalPages =
      Math.ceil(
        totalOrders /
          limitNumber
      );

    // =================================================
    // AUTO-SYNC & AUTO-FIX:
    // 1) Sync paid FastRR orders / missing Shiprocket orders
    // 2) Only fail ONLINE orders if explicitly failed or stale (>30 mins)
    // Background mein silently run karo — response delay mat karo
    // =================================================
    try {
      const {
        syncFastrrOrder,
        markOrderAndPaymentFailed,
        isPaymentSuccessful,
        isPaymentFailed,
        isStalePendingPayment,
      } = require("./paymentController");
      const { fetchFastRROrderDetails } = require("../services/fastrrService");

      const stuckOrders = orders.filter(
        (o) =>
          (o.paymentMethod === "ONLINE" &&
            (o.paymentStatus === "PROCESSING" || o.paymentStatus === "PENDING") &&
            (o.orderStatus === "PENDING" || o.orderStatus === "PROCESSING")) ||
          ((o.orderStatus === "CONFIRMED" || o.paymentStatus === "PAID") &&
            (!o.shiprocket?.orderId || !o.fastrrSyncedAt))
      );

      if (stuckOrders.length > 0) {
        // Fire-and-forget — response block nahi karta
        (async () => {
          for (const o of stuckOrders) {
            try {
              const freshOrder = await Order.findById(o._id).populate("items.product");
              const freshPayment = await Payment.findOne({ order: o._id });
              if (!freshOrder || !freshPayment) continue;

              // Retry Shiprocket creation if already paid/confirmed
              if (
                (freshOrder.orderStatus === "CONFIRMED" ||
                  freshOrder.paymentStatus === "PAID") &&
                !freshOrder.shiprocket?.orderId
              ) {
                let checkoutDetails = null;
                if (freshPayment.gatewayOrderId) {
                  try {
                    checkoutDetails = await fetchFastRROrderDetails(
                      String(freshPayment.gatewayOrderId)
                    );
                  } catch (_) {}
                }
                await syncFastrrOrder(freshOrder, freshPayment, checkoutDetails, null);
                continue;
              }

              if (freshPayment.gatewayOrderId) {
                let checkoutDetails = null;
                let fetchedOk = false;
                try {
                  checkoutDetails = await fetchFastRROrderDetails(
                    String(freshPayment.gatewayOrderId)
                  );
                  fetchedOk = true;
                } catch (fetchErr) {
                  console.warn(
                    `[AdminOrders] FastRR fetch failed for ${o.orderId}:`,
                    fetchErr.message
                  );
                }

                if (fetchedOk && isPaymentSuccessful(null, checkoutDetails, null)) {
                  await syncFastrrOrder(freshOrder, freshPayment, checkoutDetails, null);
                  console.log(
                    `[AdminOrders] Synced paid FastRR order: ${o.orderId} → CONFIRMED/PAID`
                  );
                  continue;
                }

                if (fetchedOk && isPaymentFailed(null, checkoutDetails, null)) {
                  await markOrderAndPaymentFailed(
                    freshOrder,
                    freshPayment,
                    checkoutDetails?.result?.error ||
                      checkoutDetails?.message ||
                      "Payment cancelled / failed in FastRR",
                    checkoutDetails
                  );
                  console.log(
                    `[AdminOrders] Marked explicitly failed order: ${o.orderId} → FAILED/CANCELLED`
                  );
                  continue;
                }

                if (
                  fetchedOk &&
                  (freshOrder.paymentStatus === "PROCESSING" ||
                    freshOrder.paymentStatus === "PENDING") &&
                  isStalePendingPayment(freshOrder, freshPayment)
                ) {
                  await markOrderAndPaymentFailed(
                    freshOrder,
                    freshPayment,
                    "Payment not completed / session expired",
                    checkoutDetails
                  );
                  console.log(
                    `[AdminOrders] Auto-fixed stale order: ${o.orderId} → FAILED/CANCELLED`
                  );
                }
              } else if (
                (freshOrder.paymentStatus === "PROCESSING" ||
                  freshOrder.paymentStatus === "PENDING") &&
                isStalePendingPayment(freshOrder, freshPayment)
              ) {
                await markOrderAndPaymentFailed(
                  freshOrder,
                  freshPayment,
                  "Checkout abandoned before payment gateway initialization",
                  null
                );
                console.log(
                  `[AdminOrders] Auto-fixed abandoned order (no gatewayOrderId): ${o.orderId} → FAILED/CANCELLED`
                );
              }
            } catch (fixErr) {
              console.warn(`[AdminOrders] Could not fix order ${o.orderId}:`, fixErr.message);
            }
          }
        })();
      }
    } catch (autoFixErr) {
      console.warn("[AdminOrders] Auto-fix error:", autoFixErr.message);
    }

    // =================================================
    // RESPONSE
    // =================================================

    return res.status(200).json({
      success: true,

      pagination: {
        currentPage:
          pageNumber,

        limit:
          limitNumber,

        totalOrders,

        totalPages,

        hasNextPage:
          pageNumber <
          totalPages,

        hasPreviousPage:
          pageNumber > 1,
      },

      orders,
    });

  } catch (error) {
    console.error(
      "Get Admin Orders Error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to fetch orders",
      error: error.message,
    });
  }
};



// ========================================
// GET SINGLE ORDER FOR ADMIN
// SUPPORTS MONGO ID + ORDER ID
// ========================================

const getAdminOrderById =
  async (req, res) => {
    try {

      const { id } =
        req.params;


      let order = null;


      // =================================================
      // SEARCH BY MONGO _ID
      // =================================================

      if (
        mongoose.isValidObjectId(
          id
        )
      ) {
        order =
          await Order.findById(
            id
          );
      }


      // =================================================
      // SEARCH BY WEBSITE ORDER ID
      // =================================================

      if (!order) {
        order =
          await Order.findOne({
            orderId: id,
          });
      }


      // =================================================
      // NOT FOUND
      // =================================================

      if (!order) {
        return res.status(404).json({
          success: false,
          message:
            "Order not found",
        });
      }


      // =================================================
      // POPULATE
      // =================================================

      order =
        await Order.findById(
          order._id
        )
          .populate(
            "user",
            "name email phone"
          )
          .populate(
            "items.product",
            "name price images sku"
          )
          .populate(
            "paymentId"
          );


      return res.status(200).json({
        success: true,
        order,
      });

    } catch (error) {

      console.error(
        "Get Admin Order Error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to fetch order",
      });
    }
  };



// ========================================
// UPDATE ORDER STATUS - ADMIN
// ========================================

const updateAdminOrderStatus =
  async (req, res) => {
    try {

      const { id } =
        req.params;

      const { status } =
        req.body;


      // =================================================
      // ALLOWED STATUS
      // =================================================

      const allowedStatuses = [
        "PENDING",
        "CONFIRMED",
        "PROCESSING",
        "SHIPPED",
        "DELIVERED",
        "CANCELLED",
      ];


      // =================================================
      // VALIDATE STATUS
      // =================================================

      if (!status) {
        return res.status(400).json({
          success: false,
          message:
            "Order status is required",
        });
      }


      const newStatus =
        String(status)
          .trim()
          .toUpperCase();


      if (
        !allowedStatuses.includes(
          newStatus
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid order status",

          allowedStatuses,
        });
      }


      // =================================================
      // FIND ORDER
      // =================================================

      let order = null;


      if (
        mongoose.isValidObjectId(
          id
        )
      ) {
        order =
          await Order.findById(
            id
          );
      }


      if (!order) {
        order =
          await Order.findOne({
            orderId: id,
          });
      }


      if (!order) {
        return res.status(404).json({
          success: false,
          message:
            "Order not found",
        });
      }


      // =================================================
      // CANCELLED ORDER CANNOT BE REOPENED
      // =================================================

      if (
        String(
          order.orderStatus
        ).toUpperCase() ===
        "CANCELLED" &&
        newStatus !==
        "CANCELLED"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Cancelled order cannot be reopened",
        });
      }


      // =================================================
      // DELIVERED ORDER
      // =================================================

      if (
        String(
          order.orderStatus
        ).toUpperCase() ===
        "DELIVERED" &&
        newStatus !==
        "DELIVERED" &&
        newStatus !==
        "CANCELLED"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Delivered order status cannot be changed",
        });
      }


      // =================================================
      // UPDATE
      // =================================================

      order.orderStatus =
        newStatus;


      await order.save();

      // Trigger WhatsApp Status Notification
      whatsappService
        .sendOrderStatusNotification(order, newStatus)
        .catch((waErr) =>
          console.error("WhatsApp status notification error:", waErr.message)
        );

      // =================================================
      // RESPONSE
      // =================================================

      return res.status(200).json({
        success: true,

        message:
          "Order status updated successfully",

        order,
      });

    } catch (error) {

      console.error(
        "Update Admin Order Status Error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to update order status",
      });
    }
  };



// ========================================
// CANCEL ORDER - ADMIN
// ========================================

const cancelAdminOrder =
  async (req, res) => {
    try {

      const { id } =
        req.params;


      // =================================================
      // FIND ORDER
      // =================================================

      let order = null;


      if (
        mongoose.isValidObjectId(
          id
        )
      ) {
        order =
          await Order.findById(
            id
          );
      }


      if (!order) {
        order =
          await Order.findOne({
            orderId: id,
          });
      }


      // =================================================
      // NOT FOUND
      // =================================================

      if (!order) {
        return res.status(404).json({
          success: false,
          message:
            "Order not found",
        });
      }


      // =================================================
      // ALREADY CANCELLED
      // =================================================

      if (
        String(
          order.orderStatus
        ).toUpperCase() ===
        "CANCELLED"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Order is already cancelled",
        });
      }


      // =================================================
      // DELIVERED ORDER
      // =================================================

      if (
        String(
          order.orderStatus
        ).toUpperCase() ===
        "DELIVERED"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Delivered order cannot be cancelled",
        });
      }


      // =================================================
      // CANCEL
      // =================================================

      order.orderStatus =
        "CANCELLED";


      await order.save();


      // =================================================
      // RESPONSE
      // =================================================

      return res.status(200).json({
        success: true,

        message:
          "Order cancelled successfully",

        order,
      });

    } catch (error) {

      console.error(
        "Cancel Admin Order Error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to cancel order",
      });
    }
  };



// ========================================
// GET ALL CUSTOMERS
// ========================================

const getAllCustomers =
  async (req, res) => {
    try {

      const customers =
        await User.find({
          role: "user",
        }).select("_id name email phone role createdAt updatedAt")
          .sort({ createdAt: -1 });

      res.status(200).json({
        success: true,
        count:
          customers.length,
        customers,
      });

    } catch (error) {

      console.error(
        "Get customers error:",
        error
      );

      res.status(500).json({
        success: false,
        message:
          "Failed to get customers",
        error:
          error.message,
      });
    }
  };

//=========================================== 
//get cod prepaid cancel order summary  
//===========================================

const getCodPrepaidCancelReport = async (req, res) => {
  try {
    const { range = "30d", startDate, endDate } = req.query;

    // ==========================================
    // DATE RANGE
    // ==========================================

    let start;
    let end = new Date();

    if (range === "7d") {
      start = new Date();
      start.setDate(start.getDate() - 7);
    } else if (range === "15d") {
      start = new Date();
      start.setDate(start.getDate() - 15);
    } else if (range === "30d") {
      start = new Date();
      start.setDate(start.getDate() - 30);
    } else if (range === "custom" && startDate && endDate) {
      start = new Date(startDate);
      end = new Date(endDate);

      end.setHours(23, 59, 59, 999);
    } else {
      start = new Date();
      start.setDate(start.getDate() - 30);
    }

    // ==========================================
    // FETCH ORDERS
    // ==========================================

    const orders = await Order.find({
      createdAt: {
        $gte: start,
        $lte: end,
      },
    }).lean();

    // ==========================================
    // BASIC COUNTS
    // ==========================================

    let codOrders = 0;
    let codAmount = 0;

    let prepaidOrders = 0;
    let prepaidAmount = 0;

    let cancelledOrders = 0;
    let cancelledAmount = 0;

    let rtoOrders = 0;

    // ==========================================
    // CANCELLATION REASONS
    // ==========================================

    const cancellationReasons = {};

    // ==========================================
    // MONTHLY DATA
    // ==========================================

    const monthlyData = {};

    // ==========================================
    // LOOP ORDERS
    // ==========================================

    orders.forEach((order) => {
      const amount = Number(order.totalAmount || 0);

      const paymentMethod =
        String(order.paymentMethod || "").toUpperCase();

      const orderStatus =
        String(order.orderStatus || "").toUpperCase();

      const rtoStatus =
        String(order.shiprocket?.rtoStatus || "").toUpperCase();

      const shiprocketStatus =
        String(order.shiprocket?.status || "").toUpperCase();

      // ========================================
      // COD
      // ========================================

      if (paymentMethod === "COD") {
        codOrders++;
        codAmount += amount;
      }

      // ========================================
      // PREPAID / ONLINE
      // ========================================

      if (
        paymentMethod === "ONLINE" ||
        paymentMethod === "PREPAID"
      ) {
        prepaidOrders++;
        prepaidAmount += amount;
      }

      // ========================================
      // CANCELLED
      // ========================================

      if (orderStatus === "CANCELLED") {
        cancelledOrders++;
        cancelledAmount += amount;

        const reason =
          order.cancellationReason ||
          "Other";

        cancellationReasons[reason] =
          (cancellationReasons[reason] || 0) + 1;
      }

      // ========================================
      // RTO
      // ========================================

      const isRTO =
        rtoStatus === "RTO" ||
        rtoStatus === "RTO_INITIATED" ||
        rtoStatus === "RTO_DELIVERED" ||
        shiprocketStatus === "RTO" ||
        shiprocketStatus === "RTO_INITIATED" ||
        shiprocketStatus === "RTO_DELIVERED";

      if (isRTO) {
        rtoOrders++;
      }

      // ========================================
      // MONTHLY TREND
      // ========================================

      const date = new Date(order.createdAt);

      const monthKey =
        date.toLocaleString("en-IN", {
          month: "short",
          year: "numeric",
          timeZone: "Asia/Kolkata",
        });

      if (!monthlyData[monthKey]) {
        monthlyData[monthKey] = {
          month: monthKey,
          codOrders: 0,
          codAmount: 0,
          prepaidOrders: 0,
          prepaidAmount: 0,
          cancelledOrders: 0,
          cancelledAmount: 0,
          rtoOrders: 0,
        };
      }

      if (paymentMethod === "COD") {
        monthlyData[monthKey].codOrders++;
        monthlyData[monthKey].codAmount += amount;
      }

      if (
        paymentMethod === "ONLINE" ||
        paymentMethod === "PREPAID"
      ) {
        monthlyData[monthKey].prepaidOrders++;
        monthlyData[monthKey].prepaidAmount += amount;
      }

      if (orderStatus === "CANCELLED") {
        monthlyData[monthKey].cancelledOrders++;
        monthlyData[monthKey].cancelledAmount += amount;
      }

      if (isRTO) {
        monthlyData[monthKey].rtoOrders++;
      }
    });

    // ==========================================
    // TOTAL ORDERS
    // ==========================================

    const totalPaymentOrders =
      codOrders + prepaidOrders;

    // ==========================================
    // PAYMENT SHARES
    // ==========================================

    const codShare =
      totalPaymentOrders > 0
        ? Number(
            ((codOrders / totalPaymentOrders) * 100).toFixed(2)
          )
        : 0;

    const prepaidShare =
      totalPaymentOrders > 0
        ? Number(
            ((prepaidOrders / totalPaymentOrders) * 100).toFixed(2)
          )
        : 0;

    // ==========================================
    // RTO RATE
    // ==========================================

    const rtoRate =
      totalPaymentOrders > 0
        ? Number(
            ((rtoOrders / totalPaymentOrders) * 100).toFixed(2)
          )
        : 0;

    // ==========================================
    // SUCCESS RATE
    // ==========================================

    const getSuccessRate = (method) => {
      const methodOrders = orders.filter((order) => {
        const paymentMethod =
          String(order.paymentMethod || "").toUpperCase();

        return method === "COD"
          ? paymentMethod === "COD"
          : paymentMethod === "ONLINE" ||
              paymentMethod === "PREPAID";
      });

      if (!methodOrders.length) {
        return 0;
      }

      const successful = methodOrders.filter((order) => {
        const status =
          String(order.orderStatus || "").toUpperCase();

        return status === "DELIVERED";
      }).length;

      return Number(
        ((successful / methodOrders.length) * 100).toFixed(2)
      );
    };

    const codSuccessRate =
      getSuccessRate("COD");

    const prepaidSuccessRate =
      getSuccessRate("PREPAID");

    // ==========================================
    // CANCELLATION REASON FORMAT
    // ==========================================

    const cancellationReasonReport =
      Object.entries(cancellationReasons)
        .map(([reason, count]) => ({
          reason,
          orders: count,
          percentage:
            cancelledOrders > 0
              ? Number(
                  ((count / cancelledOrders) * 100).toFixed(1)
                )
              : 0,
        }))
        .sort((a, b) => b.orders - a.orders);

    // ==========================================
    // MONTHLY SORT
    // ==========================================

    const monthlyTrends =
      Object.values(monthlyData);

    // ==========================================
    // FINAL RESPONSE
    // ==========================================

    return res.status(200).json({
      success: true,

      filters: {
        range,
        startDate: start,
        endDate: end,
      },

      summary: {
        cod: {
          orders: codOrders,
          amount: Number(codAmount.toFixed(2)),
          share: codShare,
          successRate: codSuccessRate,
          rtoRate: rtoRate,
        },

        prepaid: {
          orders: prepaidOrders,
          amount: Number(prepaidAmount.toFixed(2)),
          share: prepaidShare,
          successRate: prepaidSuccessRate,
          rtoRate: rtoRate,
        },

        cancelled: {
          orders: cancelledOrders,
          lostValue: Number(
            cancelledAmount.toFixed(2)
          ),
          percentage:
            totalPaymentOrders > 0
              ? Number(
                  (
                    (cancelledOrders /
                      totalPaymentOrders) *
                    100
                  ).toFixed(2)
                )
              : 0,
        },

        rto: {
          shipments: rtoOrders,
          rate: rtoRate,
        },
      },

      paymentComparison: {
        prepaid: {
          orders: prepaidOrders,
          amount: Number(
            prepaidAmount.toFixed(2)
          ),
          successRate: prepaidSuccessRate,
          rtoRate: rtoRate,
        },

        cod: {
          orders: codOrders,
          amount: Number(
            codAmount.toFixed(2)
          ),
          successRate: codSuccessRate,
          rtoRate: rtoRate,
        },
      },

      cancellationReasons:
        cancellationReasonReport,

      monthlyTrends,
    });
  } catch (error) {
    console.error(
      "COD Prepaid Cancel Report Error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to generate COD / Prepaid / Cancel report",
      error: error.message,
    });
  }
};


// ========================================
// GET SALES ANALYTICS
// ========================================

const getSalesAnalytics = async (req, res) => {
  try {
    const sales = await Order.aggregate([
      {
        $group: {
          _id: null,

          // Total orders
          totalOrders: {
            $sum: 1,
          },

          // Gross sales = everything except cancelled
          grossSales: {
            $sum: {
              $cond: [
                {
                  $ne: ["$orderStatus", "CANCELLED"],
                },
                "$totalAmount",
                0,
              ],
            },
          },

          // Cancelled sales
          cancelledSales: {
            $sum: {
              $cond: [
                {
                  $eq: ["$orderStatus", "CANCELLED"],
                },
                "$totalAmount",
                0,
              ],
            },
          },

          // Realized sales
          // Delivered + PAID
          realizedSales: {
            $sum: {
              $cond: [
                {
                  $and: [
                    {
                      $eq: ["$orderStatus", "DELIVERED"],
                    },
                    {
                      $eq: ["$paymentStatus", "PAID"],
                    },
                  ],
                },
                "$totalAmount",
                0,
              ],
            },
          },

          // Refunded sales
          refundedSales: {
            $sum: {
              $cond: [
                {
                  $eq: ["$paymentStatus", "REFUNDED"],
                },
                "$totalAmount",
                0,
              ],
            },
          },

          // Pending / active orders
          pendingSales: {
            $sum: {
              $cond: [
                {
                  $and: [
                    {
                      $ne: ["$orderStatus", "CANCELLED"],
                    },
                    {
                      $ne: ["$orderStatus", "DELIVERED"],
                    },
                    {
                      $ne: ["$paymentStatus", "REFUNDED"],
                    },
                  ],
                },
                "$totalAmount",
                0,
              ],
            },
          },
        },
      },
    ]);

    const result = sales[0] || {
      totalOrders: 0,
      grossSales: 0,
      realizedSales: 0,
      pendingSales: 0,
      cancelledSales: 0,
      refundedSales: 0,
    };

    delete result._id;

    res.status(200).json({
      success: true,
      sales: result,
    });
  } catch (error) {
    console.error("Sales analytics error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to get sales analytics",
      error: error.message,
    });
  }
};



// ========================================
// GET TOP PRODUCTS
// ========================================

const getTopProducts = async (req, res) => {
  try {
    const topProducts = await Order.aggregate([
      // Cancelled orders ko exclude karo
      {
        $match: {
          orderStatus: {
            $ne: "CANCELLED",
          },
        },
      },

      // Order ke items ko separate documents banao
      {
        $unwind: "$items",
      },

      // Product-wise quantity aur revenue calculate karo
      {
        $group: {
          _id: "$items.product",

          quantitySold: {
            $sum: "$items.quantity",
          },

          revenue: {
            $sum: {
              $multiply: [
                "$items.quantity",
                "$items.price",
              ],
            },
          },
        },
      },

      // Sabse zyada quantity sold pehle
      {
        $sort: {
          quantitySold: -1,
        },
      },

      // Top 10
      {
        $limit: 10,
      },

      // Product details fetch karo
      {
        $lookup: {
          from: "products",

          localField: "_id",

          foreignField: "_id",

          as: "product",
        },
      },

      {
        $unwind: "$product",
      },

      // Clean response
      {
        $project: {
          _id: 1,

          productName: "$product.name",

          quantitySold: 1,

          revenue: 1,

          images: "$product.images",

          sku: "$product.sku",
        },
      },
    ]);

    res.status(200).json({
      success: true,
      products: topProducts,
    });
  } catch (error) {
    console.error("Top products error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to get top products",
      error: error.message,
    });
  }
};



// ========================================
// CREATE SUB-ADMIN
// ONLY MAIN ADMIN CAN CREATE
// ========================================

const createSubAdmin =
  async (req, res) => {
    try {

      if (
        req.user.role !==
        "admin"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Only admin can create subadmins",
        });
      }


      const {
        name,
        email,
        phone,
        password,
      } = req.body;


      if (
        !name ||
        !email ||
        !phone ||
        !password
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Name, email, phone and password are required",
        });
      }


      const existingEmail =
        await User.findOne({
          email:
            email.toLowerCase(),
        });


      if (existingEmail) {
        return res.status(400).json({
          success: false,
          message:
            "Email already exists",
        });
      }


      const existingPhone =
        await User.findOne({
          phone,
        });


      if (existingPhone) {
        return res.status(400).json({
          success: false,
          message:
            "Phone number already exists",
        });
      }


      const hashedPassword =
        await bcrypt.hash(
          password,
          10
        );


      const subAdmin =
        await User.create({
          name,
          email:
            email.toLowerCase(),
          phone,
          password:
            hashedPassword,
          role: "subadmin",
        });


      const subAdminResponse =
        subAdmin.toObject();


      delete subAdminResponse.password;
      delete subAdminResponse.resetPasswordToken;
      delete subAdminResponse.resetPasswordExpire;


      res.status(201).json({
        success: true,
        message:
          "Subadmin created successfully",
        subAdmin:
          subAdminResponse,
      });

    } catch (error) {

      console.error(
        "Create subadmin error:",
        error
      );

      res.status(500).json({
        success: false,
        message:
          "Failed to create subadmin",
        error:
          error.message,
      });
    }
  };



// ========================================
// GET ALL SUB-ADMINS
// ========================================

const getAllSubAdmins =
  async (req, res) => {
    try {

      const subAdmins =
        await User.find({
          role: "subadmin",
        })
          .select("_id name email phone role createdAt updatedAt")
          .sort({ createdAt: -1 });


      res.status(200).json({
        success: true,

        count:
          subAdmins.length,

        subAdmins,
      });

    } catch (error) {

      console.error(
        "Get subadmins error:",
        error
      );

      res.status(500).json({
        success: false,
        message:
          "Failed to get subadmins",
        error:
          error.message,
      });
    }
  };



// ========================================
// UPDATE SUB-ADMIN
// ========================================

const updateSubAdmin =
  async (req, res) => {
    try {

      if (
        req.user.role !==
        "admin"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Only admin can update subadmins",
        });
      }


      const { id } =
        req.params;


      const {
        name,
        email,
        phone,
        password,
      } = req.body;


      const subAdmin =
        await User.findOne({
          _id: id,
          role: "subadmin",
        });


      if (!subAdmin) {
        return res.status(404).json({
          success: false,
          message:
            "Subadmin not found",
        });
      }


      if (
        name !== undefined
      ) {
        subAdmin.name =
          name;
      }


      if (
        email !== undefined
      ) {

        const normalizedEmail =
          email.toLowerCase();


        const emailExists =
          await User.findOne({
            email:
              normalizedEmail,

            _id: {
              $ne: id,
            },
          });


        if (emailExists) {
          return res.status(400).json({
            success: false,
            message:
              "Email already exists",
          });
        }


        subAdmin.email =
          normalizedEmail;
      }


      if (
        phone !== undefined
      ) {

        const phoneExists =
          await User.findOne({
            phone,

            _id: {
              $ne: id,
            },
          });


        if (phoneExists) {
          return res.status(400).json({
            success: false,
            message:
              "Phone number already exists",
          });
        }


        subAdmin.phone =
          phone;
      }


      if (password) {
        subAdmin.password =
          await bcrypt.hash(
            password,
            10
          );
      }


      await subAdmin.save();


      const subAdminResponse =
        subAdmin.toObject();


      delete subAdminResponse.password;
      delete subAdminResponse.resetPasswordToken;
      delete subAdminResponse.resetPasswordExpire;


      res.status(200).json({
        success: true,
        message:
          "Subadmin updated successfully",
        subAdmin:
          subAdminResponse,
      });

    } catch (error) {

      console.error(
        "Update subadmin error:",
        error
      );

      res.status(500).json({
        success: false,
        message:
          "Failed to update subadmin",
        error:
          error.message,
      });
    }
  };



// ========================================
// DELETE SUB-ADMIN
// ========================================

const deleteSubAdmin =
  async (req, res) => {
    try {

      if (
        req.user.role !==
        "admin"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Only admin can delete subadmins",
        });
      }


      const { id } =
        req.params;


      const subAdmin =
        await User.findOneAndDelete({
          _id: id,
          role: "subadmin",
        });


      if (!subAdmin) {
        return res.status(404).json({
          success: false,
          message:
            "Subadmin not found",
        });
      }


      res.status(200).json({
        success: true,
        message:
          "Subadmin deleted successfully",
      });

    } catch (error) {

      console.error(
        "Delete subadmin error:",
        error
      );

      res.status(500).json({
        success: false,
        message:
          "Failed to delete subadmin",
        error:
          error.message,
      });
    }
  };

//========================================
// GET PAYMENT SUMMARY
//========================================
  const getPaymentSummary = async (req, res) => {
  try {
    const summary = await Order.aggregate([
      {
        $group: {
          _id: null,

          totalOrders: {
            $sum: 1,
          },

          totalAmount: {
            $sum: "$totalAmount",
          },

          // Payment status
          paidOrders: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "PAID"] },
                1,
                0,
              ],
            },
          },

          paidAmount: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "PAID"] },
                "$totalAmount",
                0,
              ],
            },
          },

          pendingOrders: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "PENDING"] },
                1,
                0,
              ],
            },
          },

          pendingAmount: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "PENDING"] },
                "$totalAmount",
                0,
              ],
            },
          },

          processingOrders: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "PROCESSING"] },
                1,
                0,
              ],
            },
          },

          processingAmount: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "PROCESSING"] },
                "$totalAmount",
                0,
              ],
            },
          },

          failedOrders: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "FAILED"] },
                1,
                0,
              ],
            },
          },

          failedAmount: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "FAILED"] },
                "$totalAmount",
                0,
              ],
            },
          },

          refundedOrders: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "REFUNDED"] },
                1,
                0,
              ],
            },
          },

          refundedAmount: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "REFUNDED"] },
                "$totalAmount",
                0,
              ],
            },
          },

          // Payment method
          codOrders: {
            $sum: {
              $cond: [
                { $eq: ["$paymentMethod", "COD"] },
                1,
                0,
              ],
            },
          },

          codAmount: {
            $sum: {
              $cond: [
                { $eq: ["$paymentMethod", "COD"] },
                "$totalAmount",
                0,
              ],
            },
          },

          onlineOrders: {
            $sum: {
              $cond: [
                { $eq: ["$paymentMethod", "ONLINE"] },
                1,
                0,
              ],
            },
          },

          onlineAmount: {
            $sum: {
              $cond: [
                { $eq: ["$paymentMethod", "ONLINE"] },
                "$totalAmount",
                0,
              ],
            },
          },
        },
      },
    ]);

    const result = summary[0] || {
      totalOrders: 0,
      totalAmount: 0,

      paidOrders: 0,
      paidAmount: 0,

      pendingOrders: 0,
      pendingAmount: 0,

      processingOrders: 0,
      processingAmount: 0,

      failedOrders: 0,
      failedAmount: 0,

      refundedOrders: 0,
      refundedAmount: 0,

      codOrders: 0,
      codAmount: 0,

      onlineOrders: 0,
      onlineAmount: 0,
    };

    delete result._id;

    res.status(200).json({
      success: true,
      summary: result,
    });
  } catch (error) {
    console.error("Payment summary error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to get payment summary",
      error: error.message,
    });
  }
};
// ======================================== 
// GET SALES REPORT
// ========================================

const getSalesReport = async (req, res) => {
  try {
    const { range, startDate, endDate } = req.query;

    const now = new Date();

    let start;
    let end = new Date(now);

    // =========================
    // DATE RANGE
    // =========================

    if (startDate && endDate) {
      start = new Date(startDate);
      end = new Date(endDate);

      end.setHours(23, 59, 59, 999);
    } else {
      let days = 7;

      if (range === "15d") {
        days = 15;
      }

      if (range === "30d") {
        days = 30;
      }

      start = new Date(now);
      start.setDate(start.getDate() - (days - 1));
      start.setHours(0, 0, 0, 0);
    }

    // =========================
    // FETCH ORDERS
    // =========================

    const orders = await Order.find({
      createdAt: {
        $gte: start,
        $lte: end,
      },
    })
      .populate("items.product", "name images")
      .sort({ createdAt: 1 });

    // =========================
    // BASIC METRICS
    // =========================

    const totalOrders = orders.length;

    const validOrders = orders.filter(
      (order) =>
        String(order.orderStatus).toUpperCase() !==
        "CANCELLED"
    );

    const grossSales = validOrders.reduce(
      (sum, order) =>
        sum + Number(order.totalAmount || 0),
      0
    );

    const cancelledOrders = orders.filter(
      (order) =>
        String(order.orderStatus).toUpperCase() ===
        "CANCELLED"
    );

    const cancelledAmount = cancelledOrders.reduce(
      (sum, order) =>
        sum + Number(order.totalAmount || 0),
      0
    );

    const refundedAmount = orders
      .filter(
        (order) =>
          String(order.paymentStatus).toUpperCase() ===
          "REFUNDED"
      )
      .reduce(
        (sum, order) =>
          sum + Number(order.totalAmount || 0),
        0
      );

    // Net revenue
    const netRevenue =
      grossSales - refundedAmount;

    const averageOrderValue =
      validOrders.length > 0
        ? Math.round(
            grossSales / validOrders.length
          )
        : 0;

    // =========================
    // DAILY REVENUE TRAJECTORY
    // =========================

    const dailyMap = {};

    const cursor = new Date(start);

    while (cursor <= end) {
      const dateKey = cursor
        .toISOString()
        .split("T")[0];

      dailyMap[dateKey] = {
        date: dateKey,
        gross: 0,
        net: 0,
        orders: 0,
      };

      cursor.setDate(cursor.getDate() + 1);
    }

    validOrders.forEach((order) => {
      const dateKey = new Date(order.createdAt)
        .toISOString()
        .split("T")[0];

      if (!dailyMap[dateKey]) {
        dailyMap[dateKey] = {
          date: dateKey,
          gross: 0,
          net: 0,
          orders: 0,
        };
      }

      const amount = Number(
        order.totalAmount || 0
      );

      dailyMap[dateKey].gross += amount;

      if (
        String(order.paymentStatus).toUpperCase() !==
        "REFUNDED"
      ) {
        dailyMap[dateKey].net += amount;
      }

      dailyMap[dateKey].orders += 1;
    });

    const revenueTrajectory =
      Object.values(dailyMap).sort(
        (a, b) =>
          new Date(a.date) -
          new Date(b.date)
      );

    // =========================
    // TOP SELLING PRODUCTS
    // =========================

    const productMap = {};

    validOrders.forEach((order) => {
      order.items.forEach((item) => {
        const productId = item.product
          ? String(item.product._id || item.product)
          : "unknown";

        if (!productMap[productId]) {
          productMap[productId] = {
            productId,
            productName:
              item.product?.name ||
              item.name,

            quantitySold: 0,
            revenue: 0,
            images:
              item.product?.images || [],
          };
        }

        productMap[productId].quantitySold +=
          Number(item.quantity || 0);

        productMap[productId].revenue +=
          Number(item.total || 0);
      });
    });

    const topSellingItems = Object.values(
      productMap
    )
      .sort(
        (a, b) =>
          b.revenue - a.revenue
      )
      .slice(0, 10);

    // =========================
    // RESPONSE
    // =========================

    res.status(200).json({
      success: true,

      report: {
        timeframe: {
          startDate: start,
          endDate: end,
        },

        summary: {
          grossSales,
          netRevenue,
          totalOrders,
          averageOrderValue,

          cancelledOrders:
            cancelledOrders.length,

          cancelledAmount,

          refundedAmount,
        },

        revenueTrajectory,

        topSellingItems,

        discounts: {
          totalDiscount: 0,
          couponDiscount: 0,
        },
      },
    });
  } catch (error) {
    console.error(
      "Sales report error:",
      error
    );

    res.status(500).json({
      success: false,
      message:
        "Failed to get sales report",
      error: error.message,
    });
  }
};



// ========================================
// EXPORTS
// ========================================

module.exports = {

  // Dashboard
  getAdminDashboard,

  // Orders
  getAllOrders,
  getAdminOrderById,
  updateAdminOrderStatus,
  cancelAdminOrder,

  // Customers
  getAllCustomers,

  // Analytics
  getSalesAnalytics,
  getTopProducts,

  // Sub Admin
  createSubAdmin,
  getAllSubAdmins,
  updateSubAdmin,
  deleteSubAdmin,

    getPaymentSummary,
    getSalesReport,
    getCodPrepaidCancelReport,
};