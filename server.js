const express = require("express");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const cors = require("cors");
async function getPriceFromSheet(productURL) {
  // fetch from your Apps Script product API
}
const app = express();
app.use(express.json());
app.use(cors());

// 🔐 USE ENV VARIABLES (IMPORTANT)
const razorpay = new Razorpay({
  key_id: process.env.KEY_ID,
  key_secret: process.env.KEY_SECRET
});
async function calculateAmount(productURL, quantity) {
  const pricePerItem = await getPriceFromSheet(productURL);

  if (!pricePerItem || isNaN(pricePerItem)) {
    throw new Error("Invalid price from sheet");
  }

  return pricePerItem * quantity;
}
// ✅ CREATE ORDER
app.post("/create-order", async (req, res) => {
  try {
    const { productURL, quantity, receipt } = req.body;
if (!productURL || !quantity || quantity <= 0) {
  return res.status(400).json({ error: "Invalid request" });
}
    // 🔐 SERVER CONTROLS PRICE (NOT FRONTEND)
    const amount = await calculateAmount(productURL, quantity);

    const order = await razorpay.orders.create({
      amount: amount * 100,
      currency: "INR",
      receipt: receipt
    });

    res.json({
      orderId: order.id,
      amountInPaise: order.amount
    });

  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Order creation failed" });
  }
});

// ✅ VERIFY PAYMENT
app.post("/verify-payment", (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    } = req.body;

    const generated_signature = crypto
      .createHmac("sha256", process.env.KEY_SECRET)
      .update(razorpay_order_id + "|" + razorpay_payment_id)
      .digest("hex");

    if (generated_signature === razorpay_signature) {
      return res.json({
        status: "verified",
        message: "Payment valid"
      });
    } else {
      return res.status(400).json({
        status: "failed",
        message: "Invalid signature"
      });
    }

  } catch (err) {
    res.status(500).json({ error: "Verification failed" });
  }
});

app.post("/create-cod-order", async (req, res) => {
  try {
    const { productURL, quantity } = req.body;

    const amount = await calculateAmount(productURL, quantity);

    // ONLY STORE ORDER (NO PAYMENT)
    res.json({
      success: true,
      amount
    });

  } catch (err) {
    res.status(500).json({ success: false });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Aura Wardrobe Backend running on port ${PORT}`);
});
