'use strict';

const express = require('express');
const Razorpay = require('razorpay');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const admin = require('firebase-admin');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render sits behind a proxy.

const PORT = Number(process.env.PORT || 10000);
const ORDER_SHEET_URL = process.env.ORDER_SCRIPT_URL || '';
const ORDER_SCRIPT_SECRET = process.env.ORDER_SCRIPT_SECRET || '';
const PRODUCT_SCRIPT_URL = process.env.PRODUCTS_SCRIPT_URL || '';
const COD_FEE_RUPEES = Number(process.env.COD_FEE_RUPEES || 100);

const requiredForCheckout = ['KEY_ID', 'KEY_SECRET'];
const missingCheckoutEnv = requiredForCheckout.filter((name) => !process.env[name]);
const razorpay = missingCheckoutEnv.length
  ? null
  : new Razorpay({ key_id: process.env.KEY_ID, key_secret: process.env.KEY_SECRET });

const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabase = (process.env.SUPABASE_URL && supabaseKey)
  ? createClient(process.env.SUPABASE_URL, supabaseKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
    })
  : null;
const SUPABASE_TABLE = process.env.SUPABASE_TABLE || 'aura_orders_private';

const allowedOrigins = (process.env.CORS_ORIGINS || 'https://aurawardrobe.blogspot.com')
  .split(',').map((value) => value.trim()).filter(Boolean);

app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(cors({
  origin(origin, callback) {
    // Non-browser callers (Render-to-Apps-Script) have no Origin header.
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    const error = new Error('Origin not allowed by CORS');
    error.status = 403;
    return callback(error);
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false,
  maxAge: 600
}));
app.use(express.json({
  limit: '15mb',
  verify(req, res, buffer) {
    // Needed for validating Meta's X-Hub-Signature-256 webhook signature.
    if (req.path === '/webhook') req.rawBody = Buffer.from(buffer);
  }
}));

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 180,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please try again later.' }
});
const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: 'Too many payment requests. Please try again later.' }
});
const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 45,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please try again later.' }
});
app.use(generalLimiter);

let firebaseReady = false;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
    const json = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8');
    const serviceAccount = JSON.parse(json);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    firebaseReady = true;
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    firebaseReady = true;
  }
} catch (error) {
  console.error('Firebase Admin initialization failed:', error.message);
}

let productCache = { expiresAt: 0, value: null };

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function asText(value, maxLength = 500) {
  return String(value == null ? '' : value).trim().slice(0, maxLength);
}

function normalizeUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:') return '';
    url.hash = '';
    url.search = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.toString().replace(/\/$/, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function parseRupees(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const cleaned = String(value == null ? '' : value).replace(/,/g, '').replace(/[^0-9.\-]/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '-') return NaN;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : NaN;
}

function jsonEqualSafe(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function requireRazorpay() {
  if (!razorpay) throw httpError(503, 'Payment service is not configured.');
}

function requireOrderScript() {
  if (!ORDER_SHEET_URL || !ORDER_SCRIPT_SECRET) {
    throw httpError(503, 'Order-sheet integration is not configured.');
  }
}

function requireSupabase() {
  if (!supabase) throw httpError(503, 'Private order storage is not configured.');
}

async function getProducts(forceRefresh = false) {
  if (!PRODUCT_SCRIPT_URL) throw httpError(503, 'Product-sheet integration is not configured.');
  if (!forceRefresh && productCache.value && productCache.expiresAt > Date.now()) {
    return productCache.value;
  }

  const response = await fetch(PRODUCT_SCRIPT_URL, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw httpError(502, 'Unable to read the product sheet.');
  const records = await response.json();
  if (!Array.isArray(records)) throw httpError(502, 'Product sheet returned an invalid format.');

  productCache = { value: records, expiresAt: Date.now() + 60 * 1000 };
  return records;
}

function sizeFromSheet(rawValue, requestedSize) {
  const raw = asText(rawValue, 200);
  const wanted = asText(requestedSize, 40).toLowerCase();
  if (!wanted) return '';
  if (!raw) return ''; // Size must be present in the product sheet to be considered valid.

  let candidates = raw.split(/[,;|/]+/).map((x) => x.trim()).filter(Boolean);
  if (candidates.length === 1 && !/^free\s*size$/i.test(candidates[0]) && /\s+/.test(candidates[0])) {
    candidates = candidates[0].split(/\s+/).filter(Boolean);
  }
  const match = candidates.find((candidate) => candidate.toLowerCase() === wanted);
  if (match) return match;
  if (raw.toLowerCase() === wanted) return raw;
  return '';
}

async function getProductAndQuote(productURL, selectedSize, quantity) {
  const normalizedUrl = normalizeUrl(productURL);
  if (!normalizedUrl) throw httpError(400, 'Invalid product URL.');

  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10) {
    throw httpError(400, 'Quantity must be a whole number between 1 and 10.');
  }

  const products = await getProducts();
  const product = products.find((item) => normalizeUrl(item.Link) === normalizedUrl);
  if (!product) throw httpError(404, 'Product was not found in the product sheet.');

  const canonicalSize = sizeFromSheet(product.Size, selectedSize);
  if (!canonicalSize) throw httpError(400, 'The selected size is not available for this product.');

  const unitPrice = parseRupees(product.Price);
  const basePriceParsed = parseRupees(product['Base Price']);
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    throw httpError(400, 'The product sheet contains an invalid selling price.');
  }
  const basePrice = Number.isFinite(basePriceParsed) && basePriceParsed > 0
    ? basePriceParsed
    : unitPrice;

  // Keep the bundle discounts already applied by Product Post's goToCheckout():
  // quantity 2 = 5% off; quantity 3 = 7% off; other quantities = no bundle discount.
  const quantityDiscountPercent = qty === 2 ? 5 : (qty === 3 ? 7 : 0);
  const rawSubtotal = unitPrice * qty;
  const discountedSubtotal = Math.round(rawSubtotal * (1 - quantityDiscountPercent / 100));
  const perPiecePrice = Math.round(discountedSubtotal / qty);

  return {
    product,
    productURL: asText(product.Link, 1000),
    normalizedUrl,
    selectedSize: canonicalSize,
    quantity: qty,
    unitPrice,
    basePrice,
    quantityDiscountPercent,
    discountedSubtotal,
    perPiecePrice,
    amountInPaise: Math.round(discountedSubtotal * 100)
  };
}

function notesForQuote(quote) {
  return {
    product_url_sha256: crypto.createHash('sha256').update(quote.normalizedUrl).digest('hex'),
    selected_size: quote.selectedSize.slice(0, 80),
    quantity: String(quote.quantity),
    catalog_unit_price: String(quote.unitPrice),
    base_price: String(quote.basePrice),
    quantity_discount_percent: String(quote.quantityDiscountPercent),
    discounted_subtotal: String(quote.discountedSubtotal),
    product_title: asText(quote.product.Name, 240)
  };
}

function quoteFromRazorpayOrder(order) {
  const notes = order && order.notes ? order.notes : {};
  const quantity = Number(notes.quantity);
  const unitPrice = Number(notes.catalog_unit_price);
  const basePrice = Number(notes.base_price);
  const discount = Number(notes.quantity_discount_percent);
  const subtotal = Number(notes.discounted_subtotal);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10 ||
      !Number.isFinite(unitPrice) || unitPrice <= 0 ||
      !Number.isFinite(basePrice) || basePrice <= 0 ||
      ![0, 5, 7].includes(discount) || !Number.isFinite(subtotal) || subtotal <= 0) {
    throw httpError(400, 'Razorpay order notes are incomplete. Please restart checkout.');
  }
  const expectedDiscount = quantity === 2 ? 5 : (quantity === 3 ? 7 : 0);
  const expectedSubtotal = Math.round(unitPrice * quantity * (1 - expectedDiscount / 100));
  if (discount !== expectedDiscount || subtotal !== expectedSubtotal ||
      Math.round(subtotal * 100) !== Number(order.amount)) {
    throw httpError(400, 'Razorpay order amount does not match the server-calculated amount.');
  }
  return {
    quantity,
    unitPrice,
    basePrice,
    quantityDiscountPercent: discount,
    discountedSubtotal: subtotal,
    perPiecePrice: Math.round(subtotal / quantity),
    amountInPaise: Math.round(subtotal * 100),
    selectedSize: asText(notes.selected_size, 80),
    productTitleFromOrder: asText(notes.product_title, 240),
    productUrlHash: asText(notes.product_url_sha256, 64)
  };
}

function validateCustomer(body) {
  const customer = {
    name: asText(body.name, 100),
    email: asText(body.email, 180).toLowerCase(),
    phone: asText(body.phone, 30),
    pin: asText(body.pin, 10),
    landmark: asText(body.landmark, 180),
    house: asText(body.house, 180),
    address: asText(body.address, 600)
  };
  if (!customer.name || !customer.email || !customer.phone || !customer.pin || !customer.address) {
    throw httpError(400, 'Name, email, phone, pin code and address are required.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) {
    throw httpError(400, 'Invalid email address.');
  }
  if (!/^\+91\s?[6-9]\d{9}$/.test(customer.phone)) {
    throw httpError(400, 'Invalid Indian mobile number.');
  }
  if (!/^\d{6}$/.test(customer.pin)) throw httpError(400, 'Invalid pin code.');
  return customer;
}

function buildOrderRecord({ quote, customer, paymentMethod, paymentStatus, razorpayOrderId, razorpayPaymentId }) {
  const codFee = paymentMethod === 'Cash on Delivery' ? COD_FEE_RUPEES : 0;
  const totalPrice = quote.discountedSubtotal + codFee;
  const now = new Date();
  const orderId = `AW-${now.getTime()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const product = quote.product || {};
  const productTitle = asText(product.Name || quote.productTitleFromOrder, 240) || 'Aura Wardrobe Product';
  const productImage = asText(product.Image, 1500);
  const productURL = asText(product.Link, 1000);
  const status = 'Processing';

  return {
    sheet: {
      'Order ID': orderId,
      'Name': customer.name,
      'Email ID': customer.email,
      'Phone': customer.phone,
      'Pin Code': customer.pin,
      'Landmark': customer.landmark,
      'House No /Apartment No /Street No': customer.house,
      'Address': customer.address,
      'Product Title': productTitle,
      'Price': quote.perPiecePrice,
      'Base Price': quote.basePrice,
      'Per Piece Price': quote.perPiecePrice,
      'Total Price': totalPrice,
      'Size': quote.selectedSize,
      'Status': status,
      'Tracking': '',
      'Date': now.toISOString(),
      'Product Image': productImage,
      'Product URL': productURL,
      'Quantity': quote.quantity,
      'Cancel Request': '',
      'Custom Status Message': '',
      'Payment Status': paymentStatus,
      'Payment Method': paymentMethod
    },
    supabase: {
      order_id: orderId,
      razorpay_order_id: razorpayOrderId || null,
      razorpay_payment_id: razorpayPaymentId || null,
      customer_name: customer.name,
      email: customer.email,
      phone: customer.phone,
      pin_code: customer.pin,
      landmark: customer.landmark,
      house_no: customer.house,
      address: customer.address,
      product_title: productTitle,
      price: quote.perPiecePrice,
      base_price: quote.basePrice,
      per_piece_price: quote.perPiecePrice,
      total_price: totalPrice,
      size: quote.selectedSize,
      status,
      tracking: '',
      ordered_at: now.toISOString(),
      product_image: productImage,
      product_url: productURL,
      quantity: quote.quantity,
      cancel_request: '',
      custom_status_message: '',
      payment_status: paymentStatus,
      payment_method: paymentMethod
    }
  };
}

async function callOrderSheet(payload) {
  requireOrderScript();
  const response = await fetch(ORDER_SHEET_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ ...payload, secret: ORDER_SCRIPT_SECRET }),
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) throw new Error(`Order Apps Script HTTP ${response.status}`);
  const result = await response.json();
  if (!result || result.success !== true) {
    const message = asText(result && (result.error || result.message), 250) || 'Order Apps Script rejected the request.';
    const status = payload.action === 'cancelOrder' ? 409 : (payload.action === 'saveReview' ? 400 : 502);
    throw httpError(status, message);
  }
  return result;
}

async function insertSupabaseOrder(record) {
  requireSupabase();
  const { error } = await supabase.from(SUPABASE_TABLE).insert(record);
  if (error && error.code === '23505') return { duplicate: true };
  if (error) throw new Error(`Supabase insert failed: ${error.message}`);
  return { inserted: true };
}

async function persistOrder(record) {
  // Payment has already been captured (or this is COD). Keep each destination independent:
  // a transient outage in one store must not cause a paid customer to be told payment failed.
  const results = await Promise.allSettled([
    callOrderSheet({ action: 'saveOrder', order: record.sheet }),
    insertSupabaseOrder(record.supabase)
  ]);
  const sheetOk = results[0].status === 'fulfilled';
  const supabaseOk = results[1].status === 'fulfilled';
  if (!sheetOk) console.error('Order sheet write failed for', record.sheet['Order ID'], results[0].reason && results[0].reason.message);
  if (!supabaseOk) console.error('Supabase write failed for', record.sheet['Order ID'], results[1].reason && results[1].reason.message);
  return { sheetOk, supabaseOk };
}

function requireFirebaseAuth(req, res, next) {
  (async () => {
    if (!firebaseReady) throw httpError(503, 'Firebase authentication is not configured on the backend.');
    const header = asText(req.headers.authorization, 3000);
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) throw httpError(401, 'Sign-in is required.');
    const decoded = await admin.auth().verifyIdToken(match[1]);
    if (!decoded.email) throw httpError(403, 'The signed-in account has no email address.');
    req.user = decoded;
    next();
  })().catch(next);
}

function authenticatedEmail(req) {
  const tokenEmail = asText(req.user && req.user.email, 180).toLowerCase();
  const requestedEmail = asText(req.query.email, 180).toLowerCase();
  if (requestedEmail && requestedEmail !== tokenEmail) {
    throw httpError(403, 'You can only access orders for your signed-in email address.');
  }
  return tokenEmail;
}

function generateOrderIdForSheet() {
  return `AW-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

app.get('/', (req, res) => res.json({ service: 'Aura Wardrobe API', status: 'ok' }));
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// Public product catalogue proxy. Product details are already public on the storefront.
app.get('/api/products', async (req, res, next) => {
  try {
    const products = await getProducts();
    res.set('Cache-Control', 'public, max-age=60');
    res.json(products);
  } catch (error) { next(error); }
});

// Public, read-only customer reviews. The Apps Script secret never leaves Render.
app.get('/api/reviews', async (req, res, next) => {
  try {
    requireOrderScript();
    const result = await callOrderSheet({ action: 'listReviews' });
    res.set('Cache-Control', 'public, max-age=60');
    res.json(Array.isArray(result.reviews) ? result.reviews : []);
  } catch (error) { next(error); }
});

// Compatibility with the currently uploaded Checkout page.
app.post('/create-order', paymentLimiter, async (req, res, next) => {
  try {
    requireRazorpay();
    const quote = await getProductAndQuote(req.body.productURL, req.body.selectedSize, req.body.quantity);
    const receipt = `aw${Date.now()}${crypto.randomBytes(4).toString('hex')}`.slice(0, 40);
    const order = await razorpay.orders.create({
      amount: quote.amountInPaise,
      currency: 'INR',
      receipt,
      notes: notesForQuote(quote)
    });
    res.json({ success: true, orderId: order.id, amountInPaise: order.amount });
  } catch (error) { next(error); }
});

app.post('/verify-payment', paymentLimiter, async (req, res, next) => {
  try {
    requireRazorpay();
    requireOrderScript();
    requireSupabase();

    const paymentId = asText(req.body.razorpay_payment_id, 100);
    const submittedOrderId = asText(req.body.razorpay_order_id, 100);
    const signature = asText(req.body.razorpay_signature, 256);
    if (!paymentId || !submittedOrderId || !signature) {
      throw httpError(400, 'Missing Razorpay payment verification fields.');
    }

    // Fetch payment from Razorpay first so the order_id used in the HMAC comes from Razorpay,
    // not solely from browser-supplied data.
    let payment = await razorpay.payments.fetch(paymentId);
    if (!payment || !payment.order_id || payment.order_id !== submittedOrderId) {
      throw httpError(400, 'Payment does not belong to the submitted Razorpay order.');
    }

    const generatedSignature = crypto.createHmac('sha256', process.env.KEY_SECRET)
      .update(`${payment.order_id}|${payment.id}`)
      .digest('hex');
    if (!jsonEqualSafe(generatedSignature, signature)) {
      throw httpError(400, 'Invalid Razorpay payment signature.');
    }

    const razorpayOrder = await razorpay.orders.fetch(payment.order_id);
    const quote = quoteFromRazorpayOrder(razorpayOrder);
    if (payment.currency !== 'INR' || Number(payment.amount) !== quote.amountInPaise) {
      throw httpError(400, 'Payment amount or currency does not match the order.');
    }

    const requestedUrl = normalizeUrl(req.body.productURL);
    const requestedUrlHash = requestedUrl
      ? crypto.createHash('sha256').update(requestedUrl).digest('hex')
      : '';
    if (!requestedUrlHash || requestedUrlHash !== quote.productUrlHash ||
        asText(req.body.selectedSize, 80).toLowerCase() !== quote.selectedSize.toLowerCase() ||
        Number(req.body.quantity) !== quote.quantity) {
      throw httpError(400, 'Checkout details do not match the server-created Razorpay order.');
    }

    // Support accounts configured for manual capture: only mark an order paid after capture.
    if (payment.status === 'authorized') {
      await razorpay.payments.capture(paymentId, payment.amount, payment.currency);
      payment = await razorpay.payments.fetch(paymentId);
    }
    if (payment.status !== 'captured' || payment.captured !== true) {
      throw httpError(402, 'The payment has not been captured by Razorpay.');
    }

    const products = await getProducts();
    const product = products.find((item) => normalizeUrl(item.Link) === requestedUrl);
    if (!product) throw httpError(409, 'Product details are no longer available. Contact support with your Razorpay payment ID.');
    quote.product = product;
    quote.productURL = asText(product.Link, 1000);

    const customer = validateCustomer(req.body);
    const record = buildOrderRecord({
      quote,
      customer,
      paymentMethod: 'UPI/Online Payment',
      paymentStatus: 'Paid',
      razorpayOrderId: payment.order_id,
      razorpayPaymentId: payment.id
    });
    const stored = await persistOrder(record);
    if (!stored.sheetOk && !stored.supabaseOk) {
      console.error('CRITICAL: Captured payment could not be written to either order store:', record.sheet['Order ID'], payment.id);
    }

    res.json({ success: true, message: 'Payment verified.', orderId: record.sheet['Order ID'] });
  } catch (error) { next(error); }
});

// COD deliberately does NOT create or verify a Razorpay payment.
app.post('/create-cod-order', paymentLimiter, async (req, res, next) => {
  try {
    requireOrderScript();
    requireSupabase();
    const quote = await getProductAndQuote(req.body.productURL, req.body.selectedSize, req.body.quantity);
    quote.productURL = asText(quote.product.Link, 1000);
    const customer = validateCustomer(req.body);
    const record = buildOrderRecord({
      quote,
      customer,
      paymentMethod: 'Cash on Delivery',
      paymentStatus: 'Pending',
      razorpayOrderId: null,
      razorpayPaymentId: null
    });
    const stored = await persistOrder(record);
    if (!stored.sheetOk && !stored.supabaseOk) {
      throw httpError(503, 'The COD order could not be saved. Please contact support before placing it again.');
    }
    res.json({ success: true, orderId: record.sheet['Order ID'], amount: record.sheet['Total Price'] });
  } catch (error) { next(error); }
});

// All customer order access is proxied through Render and protected by Firebase ID tokens.
app.get('/api/orders', orderLimiter, requireFirebaseAuth, async (req, res, next) => {
  try {
    const email = authenticatedEmail(req);
    const result = await callOrderSheet({ action: 'listOrders', email });
    res.set('Cache-Control', 'no-store');
    res.json(Array.isArray(result.orders) ? result.orders : []);
  } catch (error) { next(error); }
});

app.post('/api/orders/cancel', orderLimiter, requireFirebaseAuth, async (req, res, next) => {
  try {
    const email = authenticatedEmail(req);
    const orderId = asText(req.body.orderId, 100);
    if (!orderId) throw httpError(400, 'Order ID is required.');
    const result = await callOrderSheet({ action: 'cancelOrder', orderId, email });
    if (result.status !== 'cancelled' && result.status !== 'already_cancelled') {
      throw httpError(409, result.message || 'This order cannot be cancelled.');
    }
    res.json({ success: true, status: result.status });
  } catch (error) { next(error); }
});

app.post('/api/orders/review', orderLimiter, requireFirebaseAuth, async (req, res, next) => {
  try {
    const email = authenticatedEmail(req);
    const result = await callOrderSheet({
      action: 'saveReview',
      orderId: asText(req.body['Order ID'] || req.body.orderId, 100),
      productURL: asText(req.body['Product URL'] || req.body.productURL, 1000),
      rating: Number(req.body.Rating || req.body.rating),
      review: asText(req.body.Review || req.body.review, 3000),
      email,
      image: asText(req.body.Image || req.body.image, 14 * 1024 * 1024)
    });
    res.json({ status: result.status || 'success' });
  } catch (error) { next(error); }
});

// Retain the supplied Meta-style webhook verification route, but move its tokens to Render env vars.
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = process.env.WEBHOOK_VERIFY_TOKEN || '';
  if (mode === 'subscribe' && expected && jsonEqualSafe(token, expected) && challenge) {
    return res.status(200).send(String(challenge));
  }
  return res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  const appSecret = process.env.META_APP_SECRET || '';
  const received = asText(req.headers['x-hub-signature-256'], 200);
  if (!appSecret || !req.rawBody || !received.startsWith('sha256=')) {
    return res.sendStatus(401);
  }
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
  if (!jsonEqualSafe(received, expected)) return res.sendStatus(401);

  // Log only the webhook object type; avoid dumping customer message contents into Render logs.
  console.log('Authenticated webhook received. Object:', asText(req.body && req.body.object, 80));
  return res.sendStatus(200);
});

app.use((error, req, res, next) => {
  const status = Number(error.status) || 500;
  if (status >= 500) console.error('API error:', error.message);
  res.status(status).json({
    success: false,
    error: status >= 500 ? 'Server error. Please try again later.' : error.message
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Aura Wardrobe API listening on port ${PORT}`);
  if (missingCheckoutEnv.length) console.warn('Missing Razorpay env variables:', missingCheckoutEnv.join(', '));
  if (!PRODUCT_SCRIPT_URL) console.warn('Missing PRODUCTS_SCRIPT_URL');
  if (!ORDER_SHEET_URL || !ORDER_SCRIPT_SECRET) console.warn('Order Apps Script integration is not configured');
  if (!supabase) console.warn('Supabase private order storage is not configured');
  if (!firebaseReady) console.warn('Firebase Admin is not configured; /api/orders requires it');
});
