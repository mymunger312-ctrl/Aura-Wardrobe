const express = require("express");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const cors = require("cors");

const app = express();

app.set("trust proxy", 1);

app.use(cors({
    origin: function (origin, callback) {

        const allowedOrigins = [
            "https://aurawardrobe.blogspot.com",
            "https://aurawardrobe.in",
            "https://www.aurawardrobe.in"
        ];

        if (!origin || allowedOrigins.includes(origin)) {
            return callback(null, true);
        }

        return callback(new Error("CORS blocked: " + origin));
    },
    credentials: true
}));

app.use(express.json());

// Environment variables
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;

// =====================================
// RAZORPAY CREATE ORDER
// =====================================

app.post("/create-order", async (req, res) => {

    try {

        if (!process.env.KEY_ID || !process.env.KEY_SECRET) {
            return res.status(503).json({
                error: "Razorpay is not configured"
            });
        }

        const { amount, receipt } = req.body;

        const amountInRupees = Number(amount);

        if (!Number.isFinite(amountInRupees) || amountInRupees <= 0) {
            return res.status(400).json({
                error: "Invalid amount"
            });
        }

        const razorpay = new Razorpay({
            key_id: process.env.KEY_ID,
            key_secret: process.env.KEY_SECRET
        });

        const order = await razorpay.orders.create({
            amount: Math.round(amountInRupees * 100),
            currency: "INR",
            receipt: receipt
        });

        res.json(order);

    } catch (err) {

        console.error("Order Error:", err);

        res.status(500).json({
            error: "Order creation failed"
        });
    }
});


// =====================================
// RAZORPAY PAYMENT VERIFICATION
// =====================================

app.post("/verify-payment", (req, res) => {

    try {

        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature
        } = req.body;

        if (!process.env.KEY_SECRET) {
            return res.status(503).json({
                success: false,
                error: "Razorpay is not configured"
            });
        }

        if (
            !razorpay_order_id ||
            !razorpay_payment_id ||
            !razorpay_signature
        ) {
            return res.status(400).json({
                success: false
            });
        }

        const generated_signature = crypto
            .createHmac("sha256", process.env.KEY_SECRET)
            .update(razorpay_order_id + "|" + razorpay_payment_id)
            .digest("hex");

        const expected = Buffer.from(generated_signature);
        const received = Buffer.from(razorpay_signature);

        const isValid =
            expected.length === received.length &&
            crypto.timingSafeEqual(expected, received);

        if (isValid) {

            return res.json({
                success: true
            });

        } else {

            return res.status(400).json({
                success: false
            });
        }

    } catch (err) {

        console.error("Payment Verification Error:", err);

        return res.status(500).json({
            success: false
        });
    }
});


// =====================================
// WEBHOOK VERIFICATION
// =====================================

app.get("/webhook", (req, res) => {

    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    if (
        mode === "subscribe" &&
        VERIFY_TOKEN &&
        token === VERIFY_TOKEN
    ) {

        console.log("Webhook verified successfully");

        return res.status(200).send(challenge);

    } else {

        return res.sendStatus(403);
    }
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
