const express = require("express");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const cors = require("cors");

const app = express();
app.use(express.json());
app.use(cors());

const BLOGGER_FEED_URL =
  "https://aurawardrobe.blogspot.com/feeds/posts/default?alt=json&max-results=500";

const productCache = new Map();
const PRODUCT_CACHE_MS = 2 * 60 * 1000;

// 🔐 USE ENV VARIABLES (IMPORTANT)
const razorpay = new Razorpay({
  key_id: process.env.KEY_ID,
  key_secret: process.env.KEY_SECRET
});

function normalizePostPath(value) {
  try {
    const url = new URL(value);
    return decodeURIComponent(url.pathname).replace(/\/+$/, "").toLowerCase();
  } catch (err) {
    throw new Error("Invalid product URL");
  }
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#8377;/gi, "₹")
    .replace(/&#x0*20b9;/gi, "₹");
}

function stripHtml(value) {
  return decodeHtml(String(value || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

// Extract the text inside an element identified by an exact id or a class name.
function extractElementText(html, attribute, value) {
  const source = String(html || "");
  const escapedValue = String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const attributePattern = attribute === "class"
    ? `\\bclass=["'][^"']*\\b${escapedValue}\\b[^"']*["']`
    : `\\b${attribute}=["']${escapedValue}["']`;

  const pattern = new RegExp(
    `<([a-z][a-z0-9]*)\\b(?=[^>]*${attributePattern})[^>]*>([\\s\\S]*?)<\\/\\1>`,
    "i"
  );

  const match = source.match(pattern);
  return match ? stripHtml(match[2]) : "";
}

function parseMoney(value) {
  const text = decodeHtml(value).replace(/,/g, "");
  const match = text.match(/(?:₹|Rs\.?|INR)\s*([0-9]+(?:\.[0-9]{1,2})?)/i) ||
    text.match(/([0-9]+(?:\.[0-9]{1,2})?)/);

  if (!match || !match[1]) return 0;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function extractPrice(html) {
  const source = String(html || "");

  // Match the exact price field used in your Blogger product-post code first.
  // Your post uses: <span class="current-price" id="price">₹...</span>
  const productPriceText =
    extractElementText(source, "id", "price") ||
    extractElementText(source, "class", "current-price");

  const productPrice = parseMoney(productPriceText);
  if (productPrice > 0) return productPrice;

  // Fallback support for other Blogger post price formats.
  const patterns = [
    /<meta\b(?=[^>]*(?:itemprop|property)=["'](?:price|product:price:amount)["'])(?=[^>]*content=["']([\d,.]+)["'])[^>]*>/i,
    /(?:selling\s*price|sale\s*price|offer\s*price)\s*[:\-]?\s*(?:₹|Rs\.?|INR)?\s*([\d,]+(?:\.\d{1,2})?)/i,
    /(?:^|[\s>])price\s*[:\-]?\s*(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)/i,
    /(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)/i
  ];

  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (match && match[1]) {
      const value = Number(match[1].replace(/,/g, ""));
      if (Number.isFinite(value) && value > 0) return value;
    }
  }

  // Also support Product/Offer JSON-LD embedded in Blogger post HTML.
  const jsonLdBlocks = source.match(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const block of jsonLdBlocks) {
    const match = block.match(/["']price["']\s*:\s*["']?([\d,.]+)/i);
    if (match && match[1]) {
      const value = Number(match[1].replace(/,/g, ""));
      if (Number.isFinite(value) && value > 0) return value;
    }
  }

  return 0;
}

function extractImage(entry, html) {
  // Prefer the first image in the product gallery (.slide) from your post HTML.
  const firstSlide = String(html || "").match(
    /<(?:div|figure)\b(?=[^>]*\bclass=["'][^"']*\bslide\b[^"']*["'])[^>]*>([\s\S]*?)<\/(?:div|figure)>/i
  );

  if (firstSlide) {
    const slideImage = firstSlide[1].match(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/i);
    if (slideImage && slideImage[1]) return decodeHtml(slideImage[1]);
  }

  // Blogger's first-post-image thumbnail is the next fallback.
  if (entry["media$thumbnail"] && entry["media$thumbnail"].url) {
    return entry["media$thumbnail"].url.replace(/\/s\d+(-c)?\//, "/s1600/");
  }

  const imageMatch = String(html || "").match(/<(?:img|source)\b[^>]*(?:src|data-src)=["']([^"']+)["']/i);
  return imageMatch ? decodeHtml(imageMatch[1]) : "";
}

async function getBloggerProduct(productURL) {
  if (!productURL) throw new Error("Product URL is required");

  const targetPath = normalizePostPath(productURL);
  const cached = productCache.get(targetPath);
  if (cached && Date.now() - cached.time < PRODUCT_CACHE_MS) {
    return cached.product;
  }

  const response = await fetch(BLOGGER_FEED_URL, {
    headers: { "Accept": "application/json" }
  });

  if (!response.ok) {
    throw new Error("Unable to fetch Blogger posts");
  }

  const feed = await response.json();
  const entries = (feed.feed && feed.feed.entry) || [];
  let matchedEntry = null;
  let matchedUrl = "";

  for (const entry of entries) {
    const alternate = (entry.link || []).find(link => link.rel === "alternate");
    if (!alternate || !alternate.href) continue;

    try {
      if (normalizePostPath(alternate.href) === targetPath) {
        matchedEntry = entry;
        matchedUrl = alternate.href;
        break;
      }
    } catch (err) {
      // Ignore malformed links in the Blogger feed.
    }
  }

  if (!matchedEntry) {
    throw new Error("Product post was not found in the Blogger feed");
  }

  const html =
    (matchedEntry.content && matchedEntry.content.$t) ||
    (matchedEntry.summary && matchedEntry.summary.$t) ||
    "";

  // Read the same fields used in your supplied Blogger post template.
  // Fall back to Blogger's post title if .product-title is not present.
  const bodyTitle = extractElementText(html, "class", "product-title");
  const bloggerTitle = stripHtml(matchedEntry.title && matchedEntry.title.$t || "");

  const product = {
    title: bodyTitle || bloggerTitle,
    image: extractImage(matchedEntry, html),
    price: extractPrice(html),
    url: matchedUrl,
    description: stripHtml(html)
  };

  productCache.set(targetPath, { time: Date.now(), product });
  return product;
}

async function calculateAmount(productURL, quantity) {
  const product = await getBloggerProduct(productURL);
  const pricePerItem = Number(product.price);

  if (!Number.isFinite(pricePerItem) || pricePerItem <= 0) {
    throw new Error("A valid product price could not be found in the Blogger post");
  }

  return pricePerItem * quantity;
}

// ✅ FETCH PRODUCT DETAILS DIRECTLY FROM THE MATCHING BLOGGER POST
app.get("/product-details", async (req, res) => {
  try {
    const product = await getBloggerProduct(req.query.productURL);
    res.json({ success: true, product });
  } catch (err) {
    console.log(err.message);
    res.status(404).json({ success: false, error: err.message });
  }
});

// ✅ CREATE ORDER
app.post("/create-order", async (req, res) => {
  try {
    const { productURL, quantity, receipt } = req.body;

    if (!productURL || !quantity || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) {
      return res.status(400).json({ error: "Invalid request" });
    }

    // 🔐 PRICE IS FETCHED FROM THE MATCHING BLOGGER POST
    const amount = await calculateAmount(productURL, Number(quantity));

    const order = await razorpay.orders.create({
      amount: Math.round(amount * 100),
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

    if (!productURL || !quantity || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) {
      return res.status(400).json({ success: false, error: "Invalid request" });
    }

    const amount = await calculateAmount(productURL, Number(quantity));

    // ONLY STORE ORDER (NO PAYMENT)
    res.json({
      success: true,
      amount
    });
  } catch (err) {
    console.log(err);
    res.status(500).json({ success: false });
  }
});

// ✅ START SERVER (REQUIRED FOR RENDER)
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
