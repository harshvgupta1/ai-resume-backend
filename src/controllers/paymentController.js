import crypto from "crypto";
import { razorpayInstance, RAZORPAY_CONFIG } from "../config/razorpay.js";
import { pool } from "../config/db.js";
import { getTables, normalizeAppScope } from "../config/appTables.js";
import { getLiveUsdToInrRate } from "../services/currencyService.js";
import { computeUserQuota } from "../services/quotaService.js";

// Standard Statutory Tax Rate for SaaS Services in India: 18% GST
const GST_RATE = 0.18;

// Base Pricing Definition in USD per product
const PRODUCT_PLANS = {
  resumeai: {
    monthly: {
      baseAmountUsd: 9.0,
      amountUsdCents: 900,
      durationDays: 30,
      label: "ResumeAI Pro Monthly",
    },
    yearly: {
      baseAmountUsd: 59.0,
      amountUsdCents: 5900,
      durationDays: 365,
      label: "ResumeAI Pro Annual (Save ~45%)",
    },
  },
  prepvoice: {
    monthly: {
      baseAmountUsd: 19.0,
      amountUsdCents: 1900,
      durationDays: 30,
      label: "PrepVoice Pro Monthly",
    },
    yearly: {
      baseAmountUsd: 144.0,
      amountUsdCents: 14400,
      durationDays: 365,
      label: "PrepVoice Pro Annual (Save 37%)",
    },
  },
};

function getPlanConfig(product = "resumeai", plan = "monthly") {
  const normalizedProduct = product === "prepvoice" ? "prepvoice" : "resumeai";
  const productSet = PRODUCT_PLANS[normalizedProduct];
  return {
    product: normalizedProduct,
    config: productSet[plan] || productSet.monthly,
  };
}

/**
 * Industry-standard multi-currency billing calculator:
 * - "INR": Live USD->INR Forex + 18% GST in paise (unlocks Cards, Netbanking, Wallets, Pay Later, UPI in Razorpay)
 * - "USD": Native USD cents + 18% GST (global card checkout)
 */
export const calculatePricingWithGST = async (
  plan = "monthly",
  currency = "USD",
  _paymentMethod = "auto",
  product = "resumeai"
) => {
  const { product: resolvedProduct, config: planConfig } = getPlanConfig(product, plan);
  const targetCurrency = String(currency).toUpperCase() === "INR" ? "INR" : "USD";
  const liveRate = await getLiveUsdToInrRate();

  const usdSubtotalCents = planConfig.amountUsdCents;
  const usdGstCents = Math.round(usdSubtotalCents * GST_RATE);
  const usdTotalCents = usdSubtotalCents + usdGstCents;

  if (targetCurrency === "INR") {
    const inrSubtotalRupees = Math.round(planConfig.baseAmountUsd * liveRate);
    const inrGstRupees = Math.round(inrSubtotalRupees * GST_RATE);
    const inrTotalRupees = inrSubtotalRupees + inrGstRupees;

    return {
      product: resolvedProduct,
      currency: "INR",
      displayCurrency: "INR",
      displayAmount: String(inrTotalRupees),
      displayFormatted: `₹${inrTotalRupees.toLocaleString("en-IN")}`,
      displaySubtotalFormatted: `₹${inrSubtotalRupees.toLocaleString("en-IN")}`,
      displayGstFormatted: `₹${inrGstRupees.toLocaleString("en-IN")}`,
      baseAmountUsd: planConfig.baseAmountUsd,
      exchangeRate: liveRate,
      subtotal: inrSubtotalRupees * 100,
      subtotalFormatted: `₹${inrSubtotalRupees.toLocaleString("en-IN")}`,
      taxRate: 18.0,
      taxAmount: inrGstRupees * 100,
      taxAmountFormatted: `₹${inrGstRupees.toLocaleString("en-IN")}`,
      totalAmount: inrTotalRupees * 100,
      totalAmountFormatted: `₹${inrTotalRupees.toLocaleString("en-IN")}`,
      durationDays: planConfig.durationDays,
      label: planConfig.label,
      isUpiSupported: true,
    };
  }

  const usdTotalNum = usdTotalCents / 100;
  return {
    product: resolvedProduct,
    currency: "USD",
    displayCurrency: "USD",
    displayAmount: usdTotalNum.toFixed(2),
    displayFormatted: `$${usdTotalNum.toFixed(2)}`,
    displaySubtotalFormatted: `$${(usdSubtotalCents / 100).toFixed(2)}`,
    displayGstFormatted: `$${(usdGstCents / 100).toFixed(2)}`,
    baseAmountUsd: planConfig.baseAmountUsd,
    exchangeRate: liveRate,
    subtotal: usdSubtotalCents,
    subtotalFormatted: `$${(usdSubtotalCents / 100).toFixed(2)}`,
    taxRate: 18.0,
    taxAmount: usdGstCents,
    taxAmountFormatted: `$${(usdGstCents / 100).toFixed(2)}`,
    totalAmount: usdTotalCents,
    totalAmountFormatted: `$${usdTotalNum.toFixed(2)}`,
    durationDays: planConfig.durationDays,
    label: planConfig.label,
    isUpiSupported: false,
  };
};

/**
 * GET /api/payment/exchange-rate
 * Returns real-time market exchange rate and statutory GST info
 */
export const getExchangeRate = async (req, res) => {
  try {
    const rate = await getLiveUsdToInrRate();
    return res.status(200).json({
      success: true,
      base: "USD",
      target: "INR",
      rate,
      gstRate: 0.18,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch live exchange rate" });
  }
};

/**
 * POST /api/payment/create-order
 * 1. Dynamically checks live USD-to-INR market rate (no hardcoded rate)
 * 2. Computes base subtotal + 18% GST tax
 * 3. Creates Razorpay Order with total amount (Subtotal + 18% GST)
 * 4. Records new order in the `orders` database table with real-time exchange rate
 */
export const createOrder = async (req, res) => {
  try {
    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const userId = req.user.id;
    const {
      plan = "monthly",
      currency = "USD",
      paymentMethod = "auto",
      product = scope,
    } = req.body;

    const pricing = await calculatePricingWithGST(plan, currency, paymentMethod, product);

    const orderOptions = {
      amount: pricing.totalAmount, // Charge amount includes 18% GST
      currency: pricing.currency,
      receipt: `rcpt_${userId.slice(0, 8)}_${Date.now()}`,
      notes: {
        userId,
        product: pricing.product,
        plan,
        baseAmountUsd: String(pricing.baseAmountUsd),
        subtotal: pricing.subtotalFormatted,
        gstRate: "18%",
        gstAmount: pricing.taxAmountFormatted,
        totalPayable: pricing.totalAmountFormatted,
        exchangeRate: String(pricing.exchangeRate),
        targetCurrency: pricing.currency,
        paymentMethodPreference: paymentMethod,
        label: pricing.label,
      },
    };

    const order = await razorpayInstance.orders.create(orderOptions);

    // 1. Insert order record into app-isolated orders table
    const orderRecordId = crypto.randomUUID();
    const storedPlanKey = pricing.product === "prepvoice" ? `prepvoice_${plan}` : `pro_${plan}`;
    try {
      await pool.query(
        `INSERT INTO \`${tables.orders}\` (
           id, user_id, razorpay_order_id, plan, billing_cycle,
           base_currency, base_amount, exchange_rate, currency,
           subtotal, tax_rate, tax_amount, amount, amount_formatted,
           payment_method_preference, status
         ) VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created')`,
        [
          orderRecordId,
          userId,
          order.id,
          storedPlanKey,
          plan,
          pricing.baseAmountUsd,
          pricing.exchangeRate,
          pricing.currency,
          pricing.subtotal,
          pricing.taxRate,
          pricing.taxAmount,
          pricing.totalAmount,
          pricing.totalAmountFormatted,
          paymentMethod,
        ]
      );
    } catch (orderDbErr) {
      console.warn("[MySQL] Orders table insert warning:", orderDbErr.message);
    }

    // 2. Also keep app-isolated payments table in sync
    try {
      const paymentRecordId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO \`${tables.payments}\` (id, user_id, order_id, amount, currency, plan, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [paymentRecordId, userId, order.id, pricing.totalAmount, pricing.currency, plan, "created"]
      );
    } catch (dbErr) {
      console.warn("[MySQL] Payment record insert warning:", dbErr.message);
    }

    return res.status(200).json({
      success: true,
      orderId: order.id,
      internalOrderId: orderRecordId,
      amount: order.amount,
      currency: order.currency,
      displayCurrency: pricing.displayCurrency,
      displayAmount: pricing.displayAmount,
      subtotalFormatted: pricing.displaySubtotalFormatted,
      taxRate: "18% GST",
      taxAmountFormatted: pricing.displayGstFormatted,
      amountFormatted: pricing.displayFormatted,
      baseAmountUsd: pricing.baseAmountUsd,
      exchangeRate: pricing.exchangeRate,
      keyId: RAZORPAY_CONFIG.keyId,
      plan,
      label: pricing.label,
      isUpiSupported: pricing.isUpiSupported,
    });
  } catch (error) {
    console.error("Razorpay order creation error:", error);
    return res.status(500).json({
      error: "Failed to initialize Razorpay checkout order.",
      details: error.message,
    });
  }
};

/**
 * POST /api/payment/verify
 * 1. Cryptographically verifies Razorpay HMAC signature
 * 2. Marks order as `paid` in `orders` table
 * 3. Records successful transaction in `transactions` table with 18% GST breakdown
 * 4. Activates subscription in `subscriptions` table with exact expiration date
 * 5. Upgrades user plan to PRO in `users` table
 */
export const verifyPayment = async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      plan = "monthly",
      paymentMethod = "card",
      product: bodyProduct = "resumeai",
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: "Missing required payment verification fields." });
    }

    // Verify HMAC SHA-256 signature
    const body = razorpay_order_id + "|" + razorpay_payment_id;
    const expectedSignature = crypto
      .createHmac("sha256", RAZORPAY_CONFIG.keySecret)
      .update(body.toString())
      .digest("hex");

    const isAuthentic = expectedSignature === razorpay_signature;

    if (!isAuthentic) {
      console.error("[Razorpay] Signature verification failed! Tampered payload detected.");
      return res.status(400).json({ error: "Payment signature verification failed." });
    }

    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);

    // 1. Retrieve the matching order from app-isolated orders table
    let matchedOrder = null;
    try {
      const [orderRows] = await pool.query(
        `SELECT * FROM \`${tables.orders}\` WHERE razorpay_order_id = ? LIMIT 1`,
        [razorpay_order_id]
      );
      if (orderRows.length > 0) {
        matchedOrder = orderRows[0];
      }
    } catch (orderFetchErr) {
      console.warn("Could not fetch matched order from DB:", orderFetchErr.message);
    }

    const planKey = matchedOrder?.billing_cycle || plan;
    const inferredProduct = matchedOrder?.plan?.startsWith("prepvoice") ? "prepvoice" : (bodyProduct || scope);
    const { product: resolvedProduct, config: planConfig } = getPlanConfig(inferredProduct, planKey);
    const daysToAdd = planConfig.durationDays;
    const chargedAmount = matchedOrder?.amount || 1062;
    const chargedCurrency = matchedOrder?.currency || "USD";
    const amountFormatted = matchedOrder?.amount_formatted || `$${(chargedAmount / 100).toFixed(2)}`;
    const subtotal = matchedOrder?.subtotal || 900;
    const taxAmount = matchedOrder?.tax_amount || 162;
    const taxRate = matchedOrder?.tax_rate || 18.0;

    // 2. Mark order as PAID in app-isolated orders table
    try {
      await pool.query(
        `UPDATE \`${tables.orders}\`
         SET status = 'paid', updated_at = NOW() 
         WHERE razorpay_order_id = ?`,
        [razorpay_order_id]
      );
    } catch (orderUpdateErr) {
      console.warn("[MySQL] Warning updating orders table status:", orderUpdateErr.message);
    }

    // 3. Create successful payment transaction in app-isolated transactions table
    const transactionId = crypto.randomUUID();
    try {
      await pool.query(
        `INSERT INTO \`${tables.transactions}\` (
           id, order_id, user_id, razorpay_order_id, razorpay_payment_id,
           razorpay_signature, currency, subtotal, tax_rate, tax_amount,
           amount, amount_formatted, payment_method, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'success')`,
        [
          transactionId,
          matchedOrder?.id || razorpay_order_id,
          userId,
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature,
          chargedCurrency,
          subtotal,
          taxRate,
          taxAmount,
          chargedAmount,
          amountFormatted,
          paymentMethod || matchedOrder?.payment_method_preference || "card",
        ]
      );
      console.log(`[MySQL] Logged transaction ${transactionId} (${tables.transactions}) for payment ${razorpay_payment_id}`);
    } catch (txErr) {
      console.warn("[MySQL] Transactions table insert warning:", txErr.message);
    }

    // 4. Update app-isolated payments table
    try {
      await pool.query(
        `UPDATE \`${tables.payments}\`
         SET payment_id = ?, signature = ?, status = 'paid'
         WHERE order_id = ? AND user_id = ?`,
        [razorpay_payment_id, razorpay_signature, razorpay_order_id, userId]
      );
    } catch (dbErr) {
      console.warn("[MySQL] Warning updating payment record status:", dbErr.message);
    }

    // 5. Cancel any prior active subscriptions for this user
    try {
      await pool.query(
        `UPDATE \`${tables.subscriptions}\`
         SET status = 'cancelled', updated_at = NOW() 
         WHERE user_id = ? AND status = 'active'`,
        [userId]
      );
    } catch (subErr) {
      console.warn("[MySQL] Subscriptions status update warning:", subErr.message);
    }

    // 6. Insert new active subscription into app-isolated subscriptions table
    const subscriptionId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO \`${tables.subscriptions}\` (
         id, user_id, order_id, transaction_id, plan, billing_cycle,
         status, amount, currency, razorpay_order_id, razorpay_payment_id,
         current_period_start, current_period_end
       ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ? DAY))`,
      [
        subscriptionId,
        userId,
        matchedOrder?.id || null,
        transactionId,
        resolvedProduct === "prepvoice" ? `prepvoice_${planKey}` : `pro_${planKey}`,
        planKey,
        chargedAmount,
        chargedCurrency,
        razorpay_order_id,
        razorpay_payment_id,
        daysToAdd,
      ]
    );

    // 7. Upgrade user account to PRO in app-isolated users table
    await pool.query(
      `UPDATE \`${tables.users}\`
       SET plan = 'pro', pro_expires_at = DATE_ADD(NOW(), INTERVAL ? DAY)
       WHERE id = ?`,
      [daysToAdd, userId]
    );

    // 8. Fetch fresh user profile & newly created subscription
    const [userRows] = await pool.query(
      `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date FROM \`${tables.users}\` WHERE id = ?`,
      [userId]
    );
    const updatedUser = userRows[0] || {};
    const quota = computeUserQuota(updatedUser);

    const [subRows] = await pool.query(
      `SELECT * FROM \`${tables.subscriptions}\` WHERE id = ?`,
      [subscriptionId]
    );
    const activeSub = subRows[0] || null;

    const expiresAt = activeSub?.current_period_end || updatedUser.pro_expires_at;
    const daysRemaining = expiresAt
      ? Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
      : daysToAdd;

    const isInr = chargedCurrency === "INR";
    const computedSubtotal = isInr
      ? `₹${Math.round(subtotal / 100).toLocaleString("en-IN")}`
      : `$${(subtotal / 100).toFixed(2)}`;
    const computedGst = isInr
      ? `₹${Math.round(taxAmount / 100).toLocaleString("en-IN")}`
      : `$${(taxAmount / 100).toFixed(2)}`;
    const computedTotal = matchedOrder?.amount_formatted || amountFormatted;

    return res.status(200).json({
      success: true,
      message: `Payment verified! You are now upgraded to ${resolvedProduct === "prepvoice" ? "PrepVoice Pro" : "ResumeAI Pro"}.`,
      transactionId,
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      amountFormatted: computedTotal,
      currency: chargedCurrency,
      taxBreakdown: {
        subtotal: computedSubtotal,
        gstRate: "18%",
        gstAmount: computedGst,
        total: computedTotal,
      },
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        name: updatedUser.name,
        avatarUrl: updatedUser.avatar_url,
        plan: quota.plan,
        isPro: quota.isPro,
        scansUsed: quota.used,
        scansLimit: quota.limit,
        scansRemaining: quota.remaining,
        dailyScansUsed: quota.dailyScansUsed,
        dailyScansLimit: quota.dailyScansLimit,
        freeSessionsUsed: quota.freeMonthlyUsed,
        freeSessionsLimit: quota.isPro ? 999 : quota.freeMonthlyLimit,
        freeMonthlyRemaining: quota.isPro ? 999 : quota.freeMonthlyRemaining,
        proExpiresAt: updatedUser.pro_expires_at,
      },
      subscription: activeSub
        ? {
            id: activeSub.id,
            plan: activeSub.plan,
            billingCycle: activeSub.billing_cycle,
            status: activeSub.status,
            amount: activeSub.amount,
            currency: activeSub.currency,
            amountFormatted,
            currentPeriodStart: activeSub.current_period_start,
            currentPeriodEnd: activeSub.current_period_end,
            daysRemaining,
            isExpired: false,
          }
        : null,
    });
  } catch (error) {
    console.error("Payment verification server error:", error);
    return res.status(500).json({
      error: "Payment verification failed on server.",
      details: error.message,
    });
  }
};

/**
 * GET /api/payment/subscription
 * Retrieves the current user's active subscription and exact expiration details from `subscriptions` table
 */
export const getSubscription = async (req, res) => {
  try {
    const tables = getTables(req.appScope);
    const userId = req.user.id;

    // Fetch latest subscription record joined with original USD order display amount
    const [subRows] = await pool.query(
      `SELECT s.*, o.amount_formatted AS order_amount_formatted
       FROM \`${tables.subscriptions}\` s
       LEFT JOIN \`${tables.orders}\` o ON s.order_id = o.id
       WHERE s.user_id = ?
       ORDER BY s.created_at DESC LIMIT 1`,
      [userId]
    );

    if (subRows.length === 0) {
      return res.status(200).json({
        success: true,
        plan: "free",
        hasActiveSubscription: false,
        subscription: null,
      });
    }

    const sub = subRows[0];
    const now = new Date();
    const expiryDate = new Date(sub.current_period_end);
    const isExpired = expiryDate < now;
    const daysRemaining = Math.max(0, Math.ceil((expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));

    // Auto-sync status if expired
    if (isExpired && sub.status === "active") {
      try {
        await pool.query(`UPDATE \`${tables.subscriptions}\` SET status = 'expired' WHERE id = ?`, [sub.id]);
        await pool.query(`UPDATE \`${tables.users}\` SET plan = 'free' WHERE id = ?`, [userId]);
        sub.status = "expired";
      } catch (e) {
        console.warn("Could not update expired status in DB:", e.message);
      }
    }

    const amountFormatted =
      sub.order_amount_formatted ||
      (sub.currency === "INR"
        ? `₹${Math.round(sub.amount / 100).toLocaleString("en-IN")}`
        : `$${(sub.amount / 100).toFixed(2)}`);

    return res.status(200).json({
      success: true,
      hasActiveSubscription: !isExpired && sub.status === "active",
      plan: !isExpired && sub.status === "active" ? "pro" : "free",
      subscription: {
        id: sub.id,
        plan: sub.plan,
        billingCycle: sub.billing_cycle,
        status: sub.status,
        amount: sub.amount,
        amountFormatted,
        currency: sub.currency,
        razorpayPaymentId: sub.razorpay_payment_id,
        razorpayOrderId: sub.razorpay_order_id,
        currentPeriodStart: sub.current_period_start,
        currentPeriodEnd: sub.current_period_end,
        expiresAtFormatted: expiryDate.toLocaleDateString("en-US", {
          year: "numeric",
          month: "long",
          day: "numeric",
        }),
        daysRemaining,
        isExpired,
        cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      },
    });
  } catch (error) {
    console.error("Error retrieving user subscription:", error);
    return res.status(500).json({
      error: "Failed to retrieve subscription status.",
      details: error.message,
    });
  }
};

/**
 * GET /api/payment/orders
 * Returns order history for current authenticated user
 */
export const getUserOrders = async (req, res) => {
  try {
    const tables = getTables(req.appScope);
    const userId = req.user.id;
    const [rows] = await pool.query(
      `SELECT * FROM \`${tables.orders}\` WHERE user_id = ? ORDER BY created_at DESC`,
      [userId]
    );
    return res.status(200).json({ success: true, orders: rows });
  } catch (error) {
    return res.status(500).json({ error: "Failed to fetch orders", details: error.message });
  }
};

/**
 * Returns transaction records for current authenticated user
 */
export const getUserTransactions = async (req, res) => {
  try {
    const tables = getTables(req.appScope);
    const userId = req.user.id;
    const [rows] = await pool.query(
      `SELECT * FROM \`${tables.transactions}\` WHERE user_id = ? ORDER BY created_at DESC`,
      [userId]
    );
    return res.status(200).json({ success: true, transactions: rows });
  } catch (error) {
    return res.status(500).json({ error: "Failed to fetch transactions", details: error.message });
  }
};

/**
 * Cancel auto-renewal at period end
 */
export const cancelSubscription = async (req, res) => {
  try {
    const tables = getTables(req.appScope);
    const userId = req.user.id;
    await pool.query(
      `UPDATE \`${tables.subscriptions}\`
       SET cancel_at_period_end = 1, cancelled_at = NOW() 
       WHERE user_id = ? AND status = 'active'`,
      [userId]
    );

    return res.status(200).json({
      success: true,
      message: "Subscription auto-renewal has been cancelled. Your PRO access will remain active until the end of your current billing period.",
    });
  } catch (error) {
    console.error("Cancel subscription error:", error);
    return res.status(500).json({ error: "Failed to cancel subscription", details: error.message });
  }
};
