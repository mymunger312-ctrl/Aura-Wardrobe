const express = require("express");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const cors = require("cors");

const app = express();

app.set("trust proxy", 1);

const allowedOrigins = [
  "https://aurawardrobe.blogspot.com",
  "https://aurawardrobe.in",
  "https://www.aurawardrobe.in"
];

app.use(cors({
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("CORS blocked: " + origin));
  },
  credentials: true
}));

app.use(express.json({ limit: "16mb" }));

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WEBHOOK_TIMEOUT_MS = 25000;

function getRazorpay() {
  if (!process.env.KEY_ID || !process.env.KEY_SECRET) {
    const error = new Error("Razorpay is not configured. Check KEY_ID and KEY_SECRET on Render.");
    error.statusCode = 503;
    throw error;
  }

  return new Razorpay({
    key_id: process.env.KEY_ID,
    key_secret: process.env.KEY_SECRET
  });
}

function jsonError(res, status, message) {
  return res.status(status).json({ success: false, error: message });
}

// Treat missing values and the literal strings "undefined"/"null" as empty.
// This prevents bad checkoutData values from being written into Google Sheets.
function cleanText(value, fallback = "") {
  if (value === undefined || value === null) return fallback;
  const text = String(value).trim();
  if (!text || /^(undefined|undefine|null)$/i.test(text)) return fallback;
  return text;
}

function cleanNumber(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

// Store only the 10-digit Indian mobile number. Never add +91 in Google Sheets.
function normalizeIndianPhone(value) {
  let digits = cleanText(value).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
}

async function postToAppsScript(webhookUrl, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);

  try {
    return await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

function getOrderDetails(body, orderReference, paymentMethod, paymentStatus) {
  const amount = cleanNumber(body.amount, 0);
  const quantity = Math.max(1, Math.floor(cleanNumber(body.quantity, 1)));

  // Keep the order itself savable even when an individual optional/customer field
  // is missing or malformed. The sheet writer handles each column independently.
  if (!Number.isFinite(amount) || amount <= 0) {
    const error = new Error("The order amount is missing or invalid.");
    error.statusCode = 400;
    throw error;
  }

  const unitPrice = cleanNumber(body.perPiecePrice, cleanNumber(body.price, 0));
  const basePrice = cleanNumber(body.basePrice, cleanNumber(body.price, unitPrice));
  const requestedTotal = cleanNumber(body.totalPrice, amount);

  return {
    orderReference: cleanText(orderReference),
    name: cleanText(body.name) || cleanText(body.Name),
    email: cleanText(body.email) || cleanText(body["Email ID"]),
    // Accept the common checkout field variants while storing a normalized 10-digit number.
    phone: normalizeIndianPhone(body.phone) || normalizeIndianPhone(body.Phone) || normalizeIndianPhone(body.mobile) || normalizeIndianPhone(body.mobileNumber),
    pin: cleanText(body.pin) || cleanText(body.pincode) || cleanText(body["Pin Code"]),
    landmark: cleanText(body.landmark) || cleanText(body.Landmark),
    house: cleanText(body.house) || cleanText(body["House No /Apartment No / Street No"]) || cleanText(body["House No /Apartment No /Street No"]),
    address: cleanText(body.address) || cleanText(body.Address),
    product: cleanText(body.product) || cleanText(body.productName) || cleanText(body.productTitle) || cleanText(body.title) || cleanText(body["Product Title"]) || "Aura Wardrobe Product",
    price: cleanNumber(body.price, unitPrice),
    basePrice,
    perPiecePrice: unitPrice,
    totalPrice: requestedTotal,
    amount,
    selectedSize: cleanText(body.selectedSize) || cleanText(body.size) || cleanText(body.Size),
    quantity,
    image: cleanText(body.image) || cleanText(body.productImage) || cleanText(body["Product Image"]),
    productURL: cleanText(body.productURL) || cleanText(body.productUrl) || cleanText(body.url) || cleanText(body["Product URL"]),
    orderStatus: "Pending",
    paymentStatus,
    paymentMethod,
    razorpay_order_id: cleanText(body.razorpay_order_id),
    razorpay_payment_id: cleanText(body.razorpay_payment_id)
  };
}

async function saveOrderToGoogleSheet(order) {
  const webhookUrl = process.env.ORDER_WEBHOOK_URL;
  const webhookSecret = process.env.ORDER_WEBHOOK_SECRET;

  if (!webhookUrl || !webhookSecret) {
    throw new Error("Order storage is not configured. Check ORDER_WEBHOOK_URL and ORDER_WEBHOOK_SECRET on Render.");
  }

  const response = await postToAppsScript(webhookUrl, {
    action: "order",
    secret: webhookSecret,
    ...order
  });

  const responseText = await response.text();
  let result;

  try {
    result = JSON.parse(responseText);
  } catch (error) {
    // Supports the old Apps Script response text "Success" as well.
    if (responseText.trim().toLowerCase() === "success") {
      result = { status: "success" };
    } else {
      throw new Error("Google Sheets returned an unexpected response: " + responseText.slice(0, 250));
    }
  }

  if (!response.ok || !result || !["success", "duplicate"].includes(result.status)) {
    const detail = result && result.message ? result.message : responseText.slice(0, 250);
    throw new Error("Google Sheets could not save the order: " + detail);
  }

  return result;
}

// Simple Render health check. Open /health in a browser to confirm the server is running.
app.get("/health", (req, res) => {
  res.json({ success: true, service: "Aura Wardrobe backend" });
});

// =====================================
// REVIEW SUBMISSION: secure proxy to Google Apps Script
// The Drive folder ID stays in Apps Script and is never sent to the browser.
// =====================================
app.post("/submit-review", async (req, res) => {
  try {
    const webhookUrl = process.env.ORDER_WEBHOOK_URL;
    const webhookSecret = process.env.ORDER_WEBHOOK_SECRET;
    if (!webhookUrl || !webhookSecret) {
      return jsonError(res, 503, "Review storage is not configured on Render.");
    }

    const body = req.body || {};
    const imageData = cleanText(body.image || body.Image || body.imageData || body.imageDataUrl);
    const reviewPayload = {
      action: "review",
      secret: webhookSecret,
      "Order ID": cleanText(body.orderId || body["Order ID"]),
      "Product URL": cleanText(body.productURL || body["Product URL"]),
      "Rating": cleanText(body.rating || body.Rating),
      "Review": cleanText(body.review || body.Review),
      "Image": imageData
    };

    if (!reviewPayload["Order ID"]) {
      return jsonError(res, 400, "Order ID is required to submit a review.");
    }

    const scriptResponse = await postToAppsScript(webhookUrl, reviewPayload);
    const responseText = await scriptResponse.text();
    let result;
    try {
      result = JSON.parse(responseText);
    } catch (parseError) {
      throw new Error("Google Apps Script returned an unexpected review response: " + responseText.slice(0, 200));
    }

    if (!scriptResponse.ok || !result || !["success", "duplicate"].includes(result.status)) {
      throw new Error(result && result.message ? result.message : "Google Apps Script could not save the review.");
    }

    return res.json({
      success: result.status === "success",
      duplicate: result.status === "duplicate",
      imageUrl: cleanText(result.imageUrl)
    });
  } catch (err) {
    console.error("Review Submission Error:", err);
    return jsonError(res, 502, err.message || "Review could not be submitted. Please try again.");
  }
});

// =====================================
// COD ORDER: SAVE DIRECTLY TO GOOGLE SHEETS
// =====================================
app.post("/create-cod-order", async (req, res) => {
  try {
    const orderReference = "AW-" + Date.now().toString(36).toUpperCase() + "-" +
      crypto.randomBytes(3).toString("hex").toUpperCase();

    const order = getOrderDetails(
      req.body || {},
      orderReference,
      "Cash on Delivery",
      "Pending"
    );

    const sheetResult = await saveOrderToGoogleSheet(order);

    return res.json({
      success: true,
      orderReference: orderReference,
      partialSave: Boolean(sheetResult && sheetResult.partial),
      failedColumns: sheetResult && Array.isArray(sheetResult.failedColumns) ? sheetResult.failedColumns : []
    });
  } catch (err) {
    console.error("COD Order Error:", err);
    return jsonError(
      res,
      err.statusCode || 502,
      err.statusCode === 400
        ? err.message
        : "COD order could not be saved. Check the Render logs and Google Apps Script deployment/settings."
    );
  }
});

// =====================================
// RAZORPAY CREATE ORDER
// =====================================
app.post("/create-order", async (req, res) => {
  try {
    const body = req.body || {};
    const amountInRupees = Number(body.amount);

    if (!Number.isFinite(amountInRupees) || amountInRupees <= 0) {
      return jsonError(res, 400, "Invalid payment amount.");
    }

    const razorpay = getRazorpay();
    const requestedReceipt = String(body.receipt || ("aw_" + Date.now()));
    const receipt = requestedReceipt.slice(0, 40);

    const order = await razorpay.orders.create({
      amount: Math.round(amountInRupees * 100),
      currency: "INR",
      receipt: receipt,
      notes: {
        product: String(body.product || "Aura Wardrobe Product").slice(0, 250),
        size: String(body.selectedSize || "").slice(0, 250),
        quantity: String(body.quantity || 1).slice(0, 20)
      }
    });

    // This is the response format expected by the checkout page.
    return res.json({
      success: true,
      orderId: order.id,
      amountInPaise: order.amount,
      currency: order.currency,
      keyId: process.env.KEY_ID
    });
  } catch (err) {
    console.error("Razorpay Create Order Error:", err);
    return jsonError(
      res,
      err.statusCode || 500,
      err.statusCode === 503
        ? err.message
        : "Unable to create the Razorpay payment order. Check the Razorpay keys and Render logs."
    );
  }
});

// =====================================
// RAZORPAY PAYMENT VERIFICATION + SAVE ORDER
// =====================================
app.post("/verify-payment", async (req, res) => {
  try {
    const body = req.body || {};
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    } = body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return jsonError(res, 400, "Razorpay payment details are incomplete.");
    }

    const razorpay = getRazorpay();
    const generatedSignature = crypto
      .createHmac("sha256", process.env.KEY_SECRET)
      .update(razorpay_order_id + "|" + razorpay_payment_id)
      .digest("hex");

    const expected = Buffer.from(generatedSignature, "hex");
    const received = Buffer.from(String(razorpay_signature), "hex");

    const isValid = expected.length === received.length &&
      expected.length > 0 && crypto.timingSafeEqual(expected, received);

    if (!isValid) {
      return jsonError(res, 400, "Payment signature verification failed.");
    }

    // Confirm the amount against Razorpay's record, not only the browser value.
    const razorpayOrder = await razorpay.orders.fetch(razorpay_order_id);
    const expectedAmountInPaise = Math.round(Number(body.amount) * 100);

    if (
      !Number.isFinite(expectedAmountInPaise) ||
      expectedAmountInPaise <= 0 ||
      Number(razorpayOrder.amount) !== expectedAmountInPaise ||
      razorpayOrder.currency !== "INR"
    ) {
      return jsonError(res, 400, "The payment amount does not match the Razorpay order.");
    }

    const order = getOrderDetails(
      body,
      body.orderReference || razorpay_order_id,
      "UPI/Online Payment",
      "Paid"
    );
    order.razorpay_order_id = razorpay_order_id;
    order.razorpay_payment_id = razorpay_payment_id;

    try {
      const sheetResult = await saveOrderToGoogleSheet(order);
      return res.json({
        success: true,
        orderSaved: true,
        orderReference: order.orderReference,
        partialSave: Boolean(sheetResult && sheetResult.partial),
        failedColumns: sheetResult && Array.isArray(sheetResult.failedColumns) ? sheetResult.failedColumns : []
      });
    } catch (saveError) {
      // Payment is verified even if the spreadsheet temporarily fails.
      // Do not tell the customer to pay again.
      console.error("Verified payment, but Google Sheets save failed:", saveError);
      return res.json({
        success: true,
        orderSaved: false,
        orderReference: order.orderReference,
        error: "Payment verified, but order registration could not be confirmed. Contact support with your payment ID."
      });
    }
  } catch (err) {
    console.error("Payment Verification Error:", err);
    return jsonError(
      res,
      err.statusCode || 500,
      err.statusCode === 503
        ? err.message
        : "Payment verification could not be completed. Please contact support before trying another payment."
    );
  }
});

// =====================================
// WEBHOOK VERIFICATION
// =====================================
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && VERIFY_TOKEN && token === VERIFY_TOKEN) {
    console.log("Webhook verified successfully");
    return res.status(200).send(challenge);
  }

  return res.sendStatus(403);
});

// =====================================
// WEBHOOK RECEIVE MESSAGES
// =====================================
app.post("/webhook", (req, res) => {
  console.log("Message received:", req.body);
  res.sendStatus(200);
});

// =====================================
// START SERVER
// =====================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
