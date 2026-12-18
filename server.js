'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy.

const PORT = Number(process.env.PORT || 3000);
const COD_FEE_INR = money(process.env.COD_FEE_INR || '100');
if (!Number.isFinite(COD_FEE_INR) || COD_FEE_INR < 0) {
  console.error('COD_FEE_INR must be a valid non-negative number.');
  process.exit(1);
}
const PRODUCT_SCRIPT_URL = process.env.PRODUCT_APPS_SCRIPT_URL;
const ORDER_SCRIPT_URL = process.env.ORDER_APPS_SCRIPT_URL;
const APPS_SCRIPT_API_SECRET = process.env.APPS_SCRIPT_API_SECRET;
const KEY_ID = process.env.KEY_ID;
const KEY_SECRET = process.env.KEY_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY;
const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';
const WHATSAPP_APP_SECRET = process.env.WHATSAPP_APP_SECRET || '';

const requiredEnv = {
  PRODUCT_APPS_SCRIPT_URL: PRODUCT_SCRIPT_URL,
  ORDER_APPS_SCRIPT_URL: ORDER_SCRIPT_URL,
  APPS_SCRIPT_API_SECRET,
  KEY_ID,
  KEY_SECRET,
  SUPABASE_URL,
  SUPABASE_SECRET_KEY: SUPABASE_SECRET,
  FIREBASE_WEB_API_KEY
};
const missingEnv = Object.entries(requiredEnv).filter(([, value]) => !value).map(([key]) => key);
if (missingEnv.length) {
  console.error('Missing required Render environment variables:', missingEnv.join(', '));
  process.exit(1);
}

const allowedOrigins = String(process.env.ALLOWED_ORIGINS || 'https://aurawardrobe.blogspot.com')
  .split(',').map(value => value.trim()).filter(Boolean);

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({
  origin(origin, callback) {
    // Requests without an Origin header are server-to-server/health checks.
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  maxAge: 600
}));
app.use(express.json({
  limit: '15mb',
  verify(req, _res, buffer) {
    if (req.path === '/webhook') req.rawBody = Buffer.from(buffer);
  }
}));

const publicLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 90,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please try again shortly.' }
});
const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: 'Too many order attempts. Please try again later.' }
});
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 50,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please try again shortly.' }
});

const razorpay = new Razorpay({ key_id: KEY_ID, key_secret: KEY_SECRET });
const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET, {
  auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
});

const ORDER_HEADERS = [
  'Order ID', 'Name', 'Email ID', 'Phone', 'Pin Code', 'Landmark',
  'House No /Apartment No /Street No', 'Address', 'Product Title', 'Price',
  'Base Price', 'Per Piece Price', 'Total Price', 'Size', 'Status', 'Tracking',
  'Date', 'Product Image', 'Product URL', 'Quantity', 'Cancel Request',
  'Custom Status Message', 'Payment Status', 'Payment Method'
];

let productCache = { expiresAt: 0, products: null };

function money(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : NaN;
}

function parseMoney(value) {
  if (typeof value === 'number') return money(value);
  const cleaned = String(value == null ? '' : value)
    .replace(/&(?:amp;)*#8377;/gi, '')
    .replace(/₹|INR/gi, '')
    .replace(/,/g, '')
    .trim();
  const match = cleaned.match(/-?\d+(?:\.\d{1,2})?/);
  return match ? money(match[0]) : NaN;
}

function normalizeProductUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.search = '';
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.toString().replace(/\/$/, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function cleanText(value, maxLength = 500) {
  return String(value == null ? '' : value).trim().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, maxLength);
}

function requireFields(body, fields) {
  const missing = fields.filter(field => !cleanText(body[field], 1000));
  if (missing.length) throw httpError(400, `Missing required field(s): ${missing.join(', ')}`);
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseQuantity(value) {
  const quantity = Number(value);
  if (!Number.isInteger(quantity) || ![1, 2, 3].includes(quantity)) {
    throw httpError(400, 'Quantity must be 1, 2, or 3.');
  }
  return quantity;
}

function validateCustomer(body) {
  requireFields(body, ['name', 'email', 'phone', 'pin', 'address']);
  const customer = {
    name: cleanText(body.name, 100),
    email: cleanText(body.email, 180).toLowerCase(),
    phone: cleanText(body.phone, 24),
    pin: cleanText(body.pin, 6),
    landmark: cleanText(body.landmark, 150),
    house: cleanText(body.house, 200),
    address: cleanText(body.address, 1000)
  };
  if (customer.name.length < 2) throw httpError(400, 'Please enter a valid full name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) throw httpError(400, 'Please enter a valid email address.');
  if (!/^\+91\s?[6-9]\d{9}$/.test(customer.phone)) throw httpError(400, 'Please enter a valid Indian mobile number.');
  if (!/^\d{6}$/.test(customer.pin)) throw httpError(400, 'Please enter a valid 6-digit PIN code.');
  if (customer.address.length < 8) throw httpError(400, 'Please enter a complete delivery address.');
  return customer;
}

function getIdempotencyKey(req) {
  const key = cleanText(req.get('Idempotency-Key') || (req.body && req.body.idempotencyKey), 80);
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(key)) {
    throw httpError(400, 'A valid checkout request key is required. Refresh checkout and try again.');
  }
  return key;
}

async function appsScriptGet(baseUrl, params = {}) {
  const url = new URL(baseUrl);
  url.searchParams.set('token', APPS_SCRIPT_API_SECRET);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const response = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`Apps Script GET failed (${response.status}): ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch (_) { throw new Error('Apps Script returned a non-JSON response. Check its deployment.'); }
}

async function appsScriptPost(baseUrl, payload) {
  const response = await fetch(baseUrl, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ ...payload, token: APPS_SCRIPT_API_SECRET }),
    signal: AbortSignal.timeout(20000)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Apps Script POST failed (${response.status}): ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch (_) { throw new Error(`Apps Script returned an unexpected response: ${text.slice(0, 200)}`); }
}

async function getProducts(forceRefresh = false) {
  if (!forceRefresh && productCache.products && productCache.expiresAt > Date.now()) return productCache.products;
  const products = await appsScriptGet(PRODUCT_SCRIPT_URL);
  if (!Array.isArray(products)) throw new Error('Product Apps Script did not return a product array.');
  productCache = { products, expiresAt: Date.now() + 45 * 1000 };
  return products;
}

async function findProduct(productURL) {
  const normalURL = normalizeProductUrl(productURL);
  if (!normalURL) throw httpError(400, 'Invalid product URL.');
  let products = await getProducts();
  let product = products.find(row => normalizeProductUrl(row.Link) === normalURL);
  if (!product) {
    products = await getProducts(true);
    product = products.find(row => normalizeProductUrl(row.Link) === normalURL);
  }
  if (!product) throw httpError(404, 'This product is not listed in the product Google Sheet. Check its Link column.');
  return product;
}

function priceQuote(product, selectedSize, quantity) {
  const unitPrice = parseMoney(product.Price);
  const basePrice = parseMoney(product['Base Price']);
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw httpError(409, 'This product has an invalid Price in the product sheet.');
  const sizeText = cleanText(product.Size, 300);
  if (sizeText) {
    const allowedSizes = sizeText.split(/[,;|/]+/).map(value => value.trim().toLowerCase()).filter(Boolean);
    if (allowedSizes.length && !allowedSizes.includes(selectedSize.toLowerCase())) {
      throw httpError(400, 'The selected size is not available for this product.');
    }
  }
  const quantityDiscountPercent = quantity === 2 ? 5 : quantity === 3 ? 7 : 0;
  const rawTotal = unitPrice * quantity * (1 - quantityDiscountPercent / 100);
  const perPiecePrice = money(Math.round((rawTotal / quantity) * 100) / 100);
  const productTotal = money(perPiecePrice * quantity);
  const codTotal = money(productTotal + COD_FEE_INR);
  return {
    product: {
      name: cleanText(product.Name, 200),
      image: cleanText(product.Image, 2000),
      url: cleanText(product.Link, 2000),
      sizeList: sizeText
    },
    unitPrice,
    basePrice: Number.isFinite(basePrice) && basePrice > 0 ? basePrice : unitPrice,
    perPiecePrice,
    quantity,
    quantityDiscountPercent,
    productTotal,
    onlineTotal: productTotal,
    codFee: COD_FEE_INR,
    codTotal
  };
}

function makeOrderId() {
  const date = new Date();
  const day = date.toISOString().slice(0, 10).replace(/-/g, '');
  return `AW${day}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function makeOrderRecord(customer, quote, paymentMethod, idempotencyKey) {
  const now = new Date().toISOString();
  const isCOD = paymentMethod === 'Cash on Delivery';
  return {
    order_id: makeOrderId(),
    idempotency_key: idempotencyKey,
    customer_name: customer.name,
    email: customer.email,
    phone: customer.phone,
    pin_code: customer.pin,
    landmark: customer.landmark,
    house: customer.house,
    address: customer.address,
    product_title: quote.product.name,
    price: quote.unitPrice,
    base_price: quote.basePrice,
    per_piece_price: quote.perPiecePrice,
    total_price: isCOD ? quote.codTotal : quote.onlineTotal,
    size: cleanText(quote.selectedSize || '', 80),
    status: 'Processing',
    tracking: '',
    order_date: now,
    product_image: quote.product.image,
    product_url: quote.product.url,
    quantity: quote.quantity,
    cancel_request: '',
    custom_status_message: 'Your Order is currently under review.',
    payment_status: isCOD ? 'Pending' : 'Payment Pending',
    payment_method: paymentMethod,
    discount_percent: quote.quantityDiscountPercent,
    cod_fee: isCOD ? quote.codFee : 0,
    razorpay_order_id: null,
    razorpay_payment_id: null,
    sync_status: isCOD ? 'pending' : 'payment_pending',
    created_at: now,
    updated_at: now
  };
}

function dbOrderToSheetOrder(row) {
  return {
    'Order ID': row.order_id,
    'Name': row.customer_name,
    'Email ID': row.email,
    'Phone': row.phone,
    'Pin Code': row.pin_code,
    'Landmark': row.landmark || '',
    'House No /Apartment No /Street No': row.house || '',
    'Address': row.address,
    'Product Title': row.product_title,
    'Price': row.price,
    'Base Price': row.base_price,
    'Per Piece Price': row.per_piece_price,
    'Total Price': row.total_price,
    'Size': row.size,
    'Status': row.status,
    'Tracking': row.tracking || '',
    'Date': row.order_date,
    'Product Image': row.product_image,
    'Product URL': row.product_url,
    'Quantity': row.quantity,
    'Cancel Request': row.cancel_request || '',
    'Custom Status Message': row.custom_status_message || '',
    'Payment Status': row.payment_status,
    'Payment Method': row.payment_method
  };
}

function sheetOrderToClient(row) {
  return {
    'Order ID': row.order_id || row['Order ID'] || '',
    'Name': row.customer_name || row.Name || '',
    'Email ID': row.email || row['Email ID'] || '',
    'Phone': row.phone || row.Phone || '',
    'Pin Code': row.pin_code || row['Pin Code'] || '',
    'Landmark': row.landmark || row.Landmark || '',
    'House No /Apartment No /Street No': row.house || row['House No /Apartment No /Street No'] || '',
    'Address': row.address || row.Address || '',
    'Product Title': row.product_title || row['Product Title'] || '',
    'Price': row.price ?? row.Price ?? 0,
    'Base Price': row.base_price ?? row['Base Price'] ?? 0,
    'Per Piece Price': row.per_piece_price ?? row['Per Piece Price'] ?? 0,
    'Total Price': row.total_price ?? row['Total Price'] ?? 0,
    'Size': row.size || row.Size || '',
    'Status': row.status || row.Status || 'Processing',
    'Tracking': row.tracking || row.Tracking || '',
    'Date': row.order_date || row.Date || '',
    'Product Image': row.product_image || row['Product Image'] || '',
    'Product URL': row.product_url || row['Product URL'] || '',
    'Quantity': row.quantity ?? row.Quantity ?? 1,
    'Cancel Request': row.cancel_request || row['Cancel Request'] || '',
    'Custom Status Message': row.custom_status_message || row['Custom Status Message'] || '',
    'Payment Status': row.payment_status || row['Payment Status'] || '',
    'Payment Method': row.payment_method || row['Payment Method'] || ''
  };
}

async function getOrderByIdempotencyKey(key) {
  const { data, error } = await supabase.from('orders').select('*').eq('idempotency_key', key).maybeSingle();
  if (error) throw new Error(`Supabase idempotency lookup failed: ${error.message}`);
  return data;
}

async function getOrderByRazorpayId(razorpayOrderId) {
  const { data, error } = await supabase.from('orders').select('*').eq('razorpay_order_id', razorpayOrderId).maybeSingle();
  if (error) throw new Error(`Supabase order lookup failed: ${error.message}`);
  return data;
}

async function saveOrderToSupabase(record) {
  const { data, error } = await supabase.from('orders').upsert(record, { onConflict: 'order_id' }).select('*').single();
  if (error) throw new Error(`Supabase order save failed: ${error.message}`);
  return data;
}

async function markSheetSynced(orderId) {
  const { error } = await supabase.from('orders').update({ sync_status: 'synced', updated_at: new Date().toISOString() }).eq('order_id', orderId);
  if (error) throw new Error(`Order saved, but Supabase sync status could not be updated: ${error.message}`);
}

async function writeOrderToSheet(record) {
  const result = await appsScriptPost(ORDER_SCRIPT_URL, {
    action: 'save_order',
    order: dbOrderToSheetOrder(record)
  });
  if (!result || !['success', 'duplicate'].includes(result.status)) {
    throw new Error(result && result.message ? result.message : 'Order Apps Script did not confirm saving the order.');
  }
  return result;
}

function safeRequestToken(req) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function readJwtPayload(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }
}

async function verifyFirebaseIdTokenWithFirebase(token) {
  // Firebase validates the ID token and returns its account record. No Admin private key is used.
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ idToken: token }),
      signal: AbortSignal.timeout(10000)
    }
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const firebaseCode = String(payload && payload.error && payload.error.message || '');
    if (/INVALID_ID_TOKEN|TOKEN_EXPIRED|USER_NOT_FOUND|USER_DISABLED/i.test(firebaseCode)) {
      throw httpError(401, 'Your login session expired. Please log in again.');
    }
    console.error('Firebase token lookup failed:', response.status, firebaseCode || 'Unknown Firebase error');
    throw httpError(503, 'Login verification is temporarily unavailable. Please try again.');
  }

  const account = Array.isArray(payload.users) ? payload.users[0] : null;
  const claims = readJwtPayload(token);
  if (!account || !account.localId || !account.email || !claims || !Number.isFinite(Number(claims.auth_time))) {
    throw httpError(401, 'Your login session is invalid. Please sign in again.');
  }
  if (account.disabled === true) {
    throw httpError(401, 'This account is disabled. Please contact support.');
  }

  // Reject tokens issued before Firebase's account token-revocation cutoff.
  const validSince = Number(account.validSince || 0);
  if (Number.isFinite(validSince) && Number(claims.auth_time) < validSince) {
    throw httpError(401, 'Your login session has expired. Please sign in again.');
  }

  return { uid: String(account.localId), email: String(account.email).toLowerCase() };
}

async function requireFirebaseUser(req, res, next) {
  try {
    const idToken = safeRequestToken(req);
    if (!idToken) return res.status(401).json({ success: false, error: 'Please sign in again.' });
    req.authUser = await verifyFirebaseIdTokenWithFirebase(idToken);
    return next();
  } catch (error) {
    const status = Number(error.status) || 401;
    if (status >= 500) console.error('Firebase authentication check failed:', error.message);
    return res.status(status).json({
      success: false,
      error: status === 503 ? 'Login verification is temporarily unavailable. Please try again.' : (error.message || 'Your login session expired. Please log in again.')
    });
  }
}

function safeCompareHex(expected, received) {
  if (typeof received !== 'string' || !/^[a-f0-9]{64}$/i.test(received)) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(received, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function generateRazorpaySignature(orderId, paymentId) {
  return crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
}

function buildQuoteFromBody(body) {
  const productURL = cleanText(body.productURL || body.link || body.url, 2000);
  const selectedSize = cleanText(body.selectedSize || body.size, 80);
  const quantity = parseQuantity(body.quantity);
  if (!selectedSize) throw httpError(400, 'Please select a size.');
  return { productURL, selectedSize, quantity };
}

function checkoutMatchesExistingOrder(record, customer, request, paymentMethod) {
  return Boolean(record &&
    record.email === customer.email &&
    record.customer_name === customer.name &&
    record.phone === customer.phone &&
    record.pin_code === customer.pin &&
    (record.landmark || '') === customer.landmark &&
    (record.house || '') === customer.house &&
    record.address === customer.address &&
    record.payment_method === paymentMethod &&
    normalizeProductUrl(record.product_url) === normalizeProductUrl(request.productURL) &&
    String(record.size || '').toLowerCase() === request.selectedSize.toLowerCase() &&
    Number(record.quantity) === request.quantity);
}

app.get('/health', (_req, res) => res.json({ success: true, status: 'ok' }));

// Public storefront catalog. Google Sheet/Apps Script URLs and the Apps Script secret stay on Render.
app.get('/products', publicLimiter, async (_req, res, next) => {
  try {
    const products = await getProducts();
    res.set('Cache-Control', 'public, max-age=45');
    res.json(products);
  } catch (error) { next(error); }
});

// Public review display. Review submission itself requires a verified Firebase ID token.
app.get('/reviews', publicLimiter, async (req, res, next) => {
  try {
    const reviews = await appsScriptGet(ORDER_SCRIPT_URL, { type: 'reviews' });
    if (!Array.isArray(reviews)) throw new Error('Review Apps Script did not return an array.');
    const requestedURL = normalizeProductUrl(req.query.productURL || '');
    const filtered = requestedURL
      ? reviews.filter(review => normalizeProductUrl(review['Product URL']) === requestedURL)
      : reviews;
    // Public product pages need only review content. Never return order IDs or customer emails.
    const publicReviews = filtered.map(review => ({
      'Product URL': cleanText(review['Product URL'], 2000),
      'Rating': Number(review.Rating) || 0,
      'Review': cleanText(review.Review, 2000),
      'username': cleanText(review.username, 80),
      'Image URL': cleanText(review['Image URL'], 2000)
    }));
    res.set('Cache-Control', 'public, max-age=30');
    res.json(publicReviews);
  } catch (error) { next(error); }
});

// A quote endpoint displays the trusted sheet price without creating a Razorpay order.
app.post('/quote', publicLimiter, async (req, res, next) => {
  try {
    const request = buildQuoteFromBody(req.body || {});
    const product = await findProduct(request.productURL);
    const quote = priceQuote(product, request.selectedSize, request.quantity);
    quote.selectedSize = request.selectedSize;
    res.json({ success: true, ...quote });
  } catch (error) { next(error); }
});

// Create a Razorpay order only after the customer clicks Place Order.
app.post('/create-order', orderLimiter, async (req, res, next) => {
  try {
    const request = buildQuoteFromBody(req.body || {});
    const customer = validateCustomer(req.body || {});
    const idempotencyKey = getIdempotencyKey(req);
    const existing = await getOrderByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (!checkoutMatchesExistingOrder(existing, customer, request, 'UPI/Online Payment')) {
        throw httpError(409, 'This checkout request key belongs to a different order. Refresh checkout and try again.');
      }
      if (existing.payment_status === 'Paid') {
        throw httpError(409, 'This order has already been paid. Check My Orders before trying again.');
      }
      if (existing.razorpay_order_id) {
        return res.json({ success: true, orderId: existing.order_id, razorpayOrderId: existing.razorpay_order_id, amountInPaise: Math.round(Number(existing.total_price) * 100), currency: 'INR', keyId: KEY_ID });
      }
      throw httpError(409, 'This order is already being initialized. Refresh checkout and try again.');
    }

    const product = await findProduct(request.productURL);
    const quote = priceQuote(product, request.selectedSize, request.quantity);
    quote.selectedSize = request.selectedSize;
    const orderId = makeOrderId();
    const amountInPaise = Math.round(quote.onlineTotal * 100);
    const razorpayOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: orderId,
      notes: { aura_order_id: orderId, product_url: normalizeProductUrl(request.productURL), quantity: String(request.quantity) }
    });

    const record = makeOrderRecord(customer, quote, 'UPI/Online Payment', idempotencyKey);
    record.order_id = orderId;
    record.razorpay_order_id = razorpayOrder.id;
    record.total_price = quote.onlineTotal;
    record.payment_status = 'Payment Pending';
    record.sync_status = 'payment_pending';
    await saveOrderToSupabase(record);

    res.json({ success: true, orderId, razorpayOrderId: razorpayOrder.id, amountInPaise, currency: 'INR', keyId: KEY_ID });
  } catch (error) { next(error); }
});

// COD orders never go through Razorpay/payment verification. Product/customer validation still happens server-side.
app.post('/create-cod-order', orderLimiter, async (req, res, next) => {
  try {
    const request = buildQuoteFromBody(req.body || {});
    const customer = validateCustomer(req.body || {});
    const idempotencyKey = getIdempotencyKey(req);
    let record = await getOrderByIdempotencyKey(idempotencyKey);
    if (record) {
      if (!checkoutMatchesExistingOrder(record, customer, request, 'Cash on Delivery')) {
        throw httpError(409, 'This checkout request key belongs to a different order. Refresh checkout and try again.');
      }
      if (record.sync_status !== 'synced') {
        await writeOrderToSheet(record);
        await markSheetSynced(record.order_id);
        record.sync_status = 'synced';
      }
      return res.json({ success: true, order: dbOrderToSheetOrder(record), message: 'COD order confirmed.' });
    }

    const product = await findProduct(request.productURL);
    const quote = priceQuote(product, request.selectedSize, request.quantity);
    quote.selectedSize = request.selectedSize;
    record = makeOrderRecord(customer, quote, 'Cash on Delivery', idempotencyKey);
    await saveOrderToSupabase(record);

    try {
      await writeOrderToSheet(record);
      await markSheetSynced(record.order_id);
      record.sync_status = 'synced';
    } catch (sheetError) {
      console.error('COD order stored in Supabase but not yet in Google Sheet:', sheetError.message);
      return res.status(503).json({ success: false, partial: true, orderId: record.order_id, error: 'Order was saved securely but Google Sheet sync failed. Please do not place it again; contact Aura Wardrobe with this Order ID.' });
    }

    res.json({ success: true, order: dbOrderToSheetOrder(record), message: 'COD order confirmed.' });
  } catch (error) { next(error); }
});

// Verify Razorpay's signature and fetch the payment from Razorpay before confirming an online order.
app.post('/verify-payment', orderLimiter, async (req, res, next) => {
  try {
    const { razorpay_order_id: razorpayOrderId, razorpay_payment_id: razorpayPaymentId, razorpay_signature: signature } = req.body || {};
    if (!razorpayOrderId || !razorpayPaymentId || !signature) throw httpError(400, 'Payment verification details are incomplete.');

    const record = await getOrderByRazorpayId(String(razorpayOrderId));
    if (!record) throw httpError(404, 'This payment order was not created by Aura Wardrobe.');
    const expectedSignature = generateRazorpaySignature(String(razorpayOrderId), String(razorpayPaymentId));
    if (!safeCompareHex(expectedSignature, String(signature))) throw httpError(400, 'Invalid payment signature.');

    if (record.payment_status === 'Paid' && record.razorpay_payment_id === razorpayPaymentId) {
      if (record.sync_status !== 'synced') {
        try {
          await writeOrderToSheet(record);
          await markSheetSynced(record.order_id);
          record.sync_status = 'synced';
        } catch (sheetError) {
          console.error('Previously verified payment still needs Google Sheet sync:', sheetError.message);
          return res.json({ success: true, orderId: record.order_id, syncPending: true, message: 'Payment already verified. Order Sheet sync is still pending.', order: dbOrderToSheetOrder(record) });
        }
      }
      return res.json({ success: true, orderId: record.order_id, message: 'Payment already verified.', order: dbOrderToSheetOrder(record) });
    }

    const payment = await razorpay.payments.fetch(String(razorpayPaymentId));
    const expectedAmount = Math.round(Number(record.total_price) * 100);
    if (payment.order_id !== razorpayOrderId || Number(payment.amount) !== expectedAmount || payment.currency !== 'INR') {
      throw httpError(400, 'The payment does not match the saved order amount.');
    }
    if (payment.status !== 'captured') {
      throw httpError(409, 'Payment is not captured yet. Please contact support before trying to pay again.');
    }

    const updatedRecord = {
      ...record,
      razorpay_payment_id: String(razorpayPaymentId),
      payment_status: 'Paid',
      sync_status: 'sheet_pending',
      updated_at: new Date().toISOString()
    };
    await saveOrderToSupabase(updatedRecord);

    try {
      await writeOrderToSheet(updatedRecord);
      await markSheetSynced(updatedRecord.order_id);
      updatedRecord.sync_status = 'synced';
    } catch (sheetError) {
      console.error('Payment verified and stored in Supabase, but Google Sheet sync failed:', sheetError.message);
      return res.json({ success: true, orderId: updatedRecord.order_id, syncPending: true, message: 'Payment verified. Your order is saved; the Google Sheet needs a sync check.', order: dbOrderToSheetOrder(updatedRecord) });
    }

    res.json({ success: true, orderId: updatedRecord.order_id, message: 'Payment verified and order confirmed.', order: dbOrderToSheetOrder(updatedRecord) });
  } catch (error) { next(error); }
});

// Authenticated customers can only retrieve orders matching the email in their verified Firebase ID token.
app.get('/my-orders', authLimiter, requireFirebaseUser, async (req, res, next) => {
  try {
    const email = req.authUser.email;
    const [dbResult, sheetResult] = await Promise.allSettled([
      supabase.from('orders').select('*').eq('email', email).neq('payment_status', 'Payment Pending').order('order_date', { ascending: false }),
      appsScriptGet(ORDER_SCRIPT_URL, { type: 'orders', email })
    ]);
    let dbOrders = [];
    let sheetOrders = [];
    let dbAvailable = false;
    let sheetAvailable = false;
    if (dbResult.status === 'fulfilled') {
      if (dbResult.value.error) console.error('Supabase order read failed:', dbResult.value.error.message);
      else { dbOrders = (dbResult.value.data || []).map(sheetOrderToClient); dbAvailable = true; }
    } else console.error('Supabase order read failed:', dbResult.reason && dbResult.reason.message);
    if (sheetResult.status === 'fulfilled' && Array.isArray(sheetResult.value)) { sheetOrders = sheetResult.value; sheetAvailable = true; }
    else console.error('Order Sheet read failed:', sheetResult.reason && sheetResult.reason.message);
    if (!dbAvailable && !sheetAvailable) throw new Error('Unable to read orders from Supabase or Google Sheets.');

    const merged = new Map();
    sheetOrders.forEach(order => merged.set(String(order['Order ID']), order));
    dbOrders.forEach(dbOrder => {
      const id = String(dbOrder['Order ID']);
      const sheetOrder = merged.get(id);
      if (!sheetOrder) {
        merged.set(id, dbOrder); // Keep a secure DB order visible if Sheet sync is pending.
        return;
      }
      // The owner manages fulfilment in the Google Sheet. Preserve its live status/tracking fields,
      // while retaining customer/order data from the private Supabase record.
      const mergedOrder = { ...dbOrder };
      if (dbOrder['Status'] !== 'Cancelled') {
        mergedOrder['Status'] = sheetOrder['Status'] || dbOrder['Status'];
      }
      mergedOrder['Tracking'] = sheetOrder['Tracking'] || dbOrder['Tracking'] || '';
      mergedOrder['Cancel Request'] = sheetOrder['Cancel Request'] || dbOrder['Cancel Request'] || '';
      mergedOrder['Custom Status Message'] = sheetOrder['Custom Status Message'] || dbOrder['Custom Status Message'] || '';
      merged.set(id, mergedOrder);
    });
    const result = Array.from(merged.values()).sort((a, b) => new Date(b.Date).getTime() - new Date(a.Date).getTime());
    res.json(result);
  } catch (error) { next(error); }
});

app.post('/cancel-order', authLimiter, requireFirebaseUser, async (req, res, next) => {
  try {
    const orderId = cleanText(req.body.orderId, 80);
    if (!orderId) throw httpError(400, 'Order ID is required.');
    const { data: order, error } = await supabase.from('orders').select('*').eq('order_id', orderId).eq('email', req.authUser.email).maybeSingle();
    if (error) throw new Error(`Supabase order lookup failed: ${error.message}`);
    if (order) {
      if (order.status !== 'Processing') throw httpError(409, 'This order can no longer be cancelled.');
      const age = Date.now() - new Date(order.order_date).getTime();
      if (!Number.isFinite(age) || age > 8 * 60 * 60 * 1000) throw httpError(409, 'The 8-hour cancellation period has ended.');
    }
    const sheetResult = await appsScriptPost(ORDER_SCRIPT_URL, {
      action: 'cancel', orderId, userEmail: req.authUser.email
    });
    if (!sheetResult || sheetResult.status !== 'success') {
      throw httpError(409, sheetResult && sheetResult.message ? sheetResult.message : 'This order could not be cancelled.');
    }
    if (order) {
      const { error: updateError } = await supabase.from('orders').update({
        status: 'Cancelled', cancel_request: 'Yes', updated_at: new Date().toISOString()
      }).eq('order_id', orderId).eq('email', req.authUser.email);
      if (updateError) console.error('Sheet cancellation succeeded but Supabase update failed:', updateError.message);
    }
    res.json({ success: true, status: 'Cancelled' });
  } catch (error) { next(error); }
});

app.post('/submit-review', authLimiter, requireFirebaseUser, async (req, res, next) => {
  try {
    const orderId = cleanText(req.body.orderId, 80);
    const productURL = cleanText(req.body.productURL, 2000);
    const rating = Number(req.body.rating);
    const review = cleanText(req.body.review, 2000);
    const imageBase64 = typeof req.body.imageBase64 === 'string' ? req.body.imageBase64 : '';
    if (!orderId || !productURL) throw httpError(400, 'Order and product details are required.');
    if (!Number.isFinite(rating) || rating < 0.5 || rating > 5) throw httpError(400, 'Rating must be between 0.5 and 5.');
    if (review.length > 2000) throw httpError(400, 'Review is too long.');
    if (imageBase64.length > 14 * 1024 * 1024) throw httpError(413, 'Review image is too large. Choose an image under 10 MB.');

    const result = await appsScriptPost(ORDER_SCRIPT_URL, {
      action: 'review', orderId, productURL, rating, review, userEmail: req.authUser.email, imageBase64
    });
    if (result.status === 'duplicate') return res.json({ success: true, status: 'duplicate', message: 'You already reviewed this order.' });
    if (result.status !== 'success') throw httpError(400, result.message || 'Review could not be submitted.');
    res.json({ success: true, status: 'success' });
  } catch (error) { next(error); }
});

// Optional Meta/WhatsApp webhook. Configure both environment variables before using it.
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (WHATSAPP_VERIFY_TOKEN && mode === 'subscribe' && token === WHATSAPP_VERIFY_TOKEN) return res.status(200).send(String(challenge || ''));
  return res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  if (!WHATSAPP_APP_SECRET || !req.rawBody) return res.sendStatus(503);
  const provided = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', WHATSAPP_APP_SECRET).update(req.rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
  console.log('Verified Meta webhook event:', cleanText((req.body && req.body.object) || 'unknown', 60));
  return res.sendStatus(200);
});

app.use((req, res) => res.status(404).json({ success: false, error: 'Endpoint not found.' }));
app.use((error, _req, res, _next) => {
  if (error.message === 'Origin not allowed') return res.status(403).json({ success: false, error: 'Origin not allowed.' });
  const status = Number(error.status) || 500;
  if (status >= 500) console.error(error.stack || error.message);
  res.status(status).json({ success: false, error: status >= 500 ? 'Server error. Please try again later.' : error.message });
});

app.listen(PORT, () => console.log(`Aura Wardrobe backend listening on port ${PORT}`));
