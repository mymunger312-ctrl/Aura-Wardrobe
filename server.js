'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const cheerio = require('cheerio');
const { createClient } = require('@supabase/supabase-js');

/* ========================================================================
   AURA WARDROBE - SINGLE RENDER BACKEND

   Product source: public Blogger product posts (NOT the old product Sheet).
   Orders + Reviews: one protected Apps Script deployment attached to the
   order spreadsheet. Sheet1 = orders; Reviews = review records.

   The Apps Script URL is intentionally kept here, on the server. Never copy
   it or APPS_SCRIPT_API_SECRET into Blogger pages.
   ======================================================================== */

const PORT = Number(process.env.PORT || 3000);
const BLOGGER_HOME = 'https://aurawardrobe.blogspot.com';
const BLOGGER_FEED_URL = BLOGGER_HOME + '/feeds/posts/default';
const ORDER_REVIEW_APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbx5ObJYnKZ0-CZMj8s65NMM5plyl4Zb151IH9kpz97YpigWh3mXSzCKtwS4KiFsFXkM/exec';
const GOOGLE_SHEETS = Object.freeze({
  orderTabName: 'Sheet1',
  reviewTabName: 'Reviews',
  webAppUrl: ORDER_REVIEW_APPS_SCRIPT_URL
});
const ALLOWED_BLOGGER_HOSTS = new Set([
  'aurawardrobe.blogspot.com',
  'aurawardrobe.in',
  'www.aurawardrobe.in'
]);
const BLOGGER_PAGE_SIZE = 100;
const BLOGGER_MAX_POSTS = 2000;
const PRODUCT_CACHE_MS = 60 * 1000;
const COD_FEE_INR = money(process.env.COD_FEE_INR || '100');

const KEY_ID = process.env.KEY_ID || '';
const KEY_SECRET = process.env.KEY_SECRET || '';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SECRET = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const APPS_SCRIPT_API_SECRET = process.env.APPS_SCRIPT_API_SECRET || '';
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || '';
const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';
const WHATSAPP_APP_SECRET = process.env.WHATSAPP_APP_SECRET || '';

const requiredEnv = {
  KEY_ID,
  KEY_SECRET,
  SUPABASE_URL,
  SUPABASE_SECRET_KEY: SUPABASE_SECRET,
  APPS_SCRIPT_API_SECRET,
  FIREBASE_WEB_API_KEY
};
const missingEnv = Object.entries(requiredEnv)
  .filter(([, value]) => !String(value || '').trim())
  .map(([key]) => key);

if (!Number.isFinite(PORT) || PORT <= 0) {
  console.error('PORT must be a valid positive number.');
  process.exit(1);
}
if (!Number.isFinite(COD_FEE_INR) || COD_FEE_INR < 0) {
  console.error('COD_FEE_INR must be a valid non-negative number.');
  process.exit(1);
}
if (missingEnv.length) {
  console.error('Missing required Render environment variables:', missingEnv.join(', '));
  process.exit(1);
}

function normalizeOrigin(value) {
  try { return new URL(String(value).trim()).origin; }
  catch (_) { return ''; }
}

const allowedOrigins = String(process.env.ALLOWED_ORIGINS || 'https://aurawardrobe.blogspot.com')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

if (!allowedOrigins.length) {
  console.error('ALLOWED_ORIGINS must contain at least one valid https:// website origin.');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render runs behind a proxy.

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

const corsOptions = {
  origin(origin, callback) {
    // Requests without Origin are server-to-server health checks.
    if (!origin || allowedOrigins.includes(normalizeOrigin(origin))) return callback(null, true);
    return callback(httpError(403, 'Origin not allowed. Add the exact website origin to ALLOWED_ORIGINS.'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  maxAge: 600,
  optionsSuccessStatus: 204
};

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({
  limit: '16mb',
  verify(req, _res, buffer) {
    if (req.path === '/webhook') req.rawBody = Buffer.from(buffer);
  }
}));

const publicLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 90,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please try again shortly.' }
});
const orderLimiter = rateLimit({
  windowMs: 15 *  60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many order attempts. Please try again later.' }
});
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 50,
  standardHeaders: true,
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
    .replace(/&(?:amp;)*#x0*20b9;/gi, '')
    .replace(/₹|INR/gi, '')
    .replace(/,/g, '')
    .trim();
  const match = cleaned.match(/-?\d+(?:\.\d{1,2})?/);
  return match ? money(match[0]) : NaN;
}

function cleanText(value, maxLength = 500) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeProductPath(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (!ALLOWED_BLOGGER_HOSTS.has(url.hostname.toLowerCase())) return '';
    const path = url.pathname.replace(/\/+$/, '') || '/';
    return path.toLowerCase();
  } catch (_) {
    return '';
  }
}

function requireFields(body, fields) {
  const missing = fields.filter(field => !cleanText(body[field], 1000));
  if (missing.length) throw httpError(400, `Missing required field(s): ${missing.join(', ')}.`);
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
    throw httpError(400, 'Checkout request key is missing. Refresh checkout and try again.');
  }
  return key;
}

async function fetchJson(url, label, timeoutMs = 15000) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { 'Accept': 'application/json', 'User-Agent': 'AuraWardrobeServer/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${label} request failed (${response.status}). ${text.slice(0, 240)}`);
  try { return JSON.parse(text); }
  catch (_) { throw new Error(`${label} returned invalid JSON. Check that the Blogger feed or Apps Script deployment is public and active.`); }
}

function bloggerPostLink(entry) {
  const links = Array.isArray(entry.link) ? entry.link : [];
  const alternate = links.find(link => link && link.rel === 'alternate' && link.href);
  return alternate ? String(alternate.href) : '';
}

function parseSizeButton($, element, fallbackPrice, fallbackBasePrice) {
  const button = $(element);
  const size = cleanText(button.text(), 60);
  if (!size) return null;

  const dataPrice = parseMoney(button.attr('data-price'));
  const dataBasePrice = parseMoney(button.attr('data-base-price'));
  const clickCode = String(button.attr('onclick') || '');
  const clickMatch = clickCode.match(/selectSize\s*\(\s*this\s*,\s*(['"]?)([\d.]+)\1\s*(?:,\s*(['"]?)([\d.]+)\3)?/i);
  const clickPrice = clickMatch ? parseMoney(clickMatch[2]) : NaN;
  const clickBase = clickMatch && clickMatch[4] ? parseMoney(clickMatch[4]) : NaN;
  const price = Number.isFinite(dataPrice) && dataPrice > 0
    ? dataPrice
    : (Number.isFinite(clickPrice) && clickPrice > 0 ? clickPrice : fallbackPrice);
  const basePrice = Number.isFinite(dataBasePrice) && dataBasePrice > 0
    ? dataBasePrice
    : (Number.isFinite(clickBase) && clickBase > 0 ? clickBase : fallbackBasePrice);

  if (!Number.isFinite(price) || price <= 0) return null;
  return { size, price, basePrice: Number.isFinite(basePrice) && basePrice > 0 ? basePrice : price };
}

function parseBloggerProduct(entry) {
  const html = entry && entry.content && entry.content.$t
    ? String(entry.content.$t)
    : (entry && entry.summary && entry.summary.$t ? String(entry.summary.$t) : '');
  if (!html) return null;

  const $ = cheerio.load(html);
  const priceNode = $('#price').first();
  const hasProductMarkup = $('.aw-pdp-container').length > 0 || priceNode.length > 0 || $('.product-title').length > 0;
  if (!hasProductMarkup) return null;

  const title = cleanText($('.product-title').first().text() || (entry.title && entry.title.$t) || '', 200);
  const price = parseMoney(priceNode.text());
  if (!title || !Number.isFinite(price) || price <= 0) return null;

  const baseFromMarkup = parseMoney($('#oldPrice').first().text() || $('.old-price').first().text());
  const basePrice = Number.isFinite(baseFromMarkup) && baseFromMarkup > 0 ? baseFromMarkup : price;
  const sizeOptions = [];
  $('.size-options .size-btn, .size-btn').each((_index, element) => {
    const option = parseSizeButton($, element, price, basePrice);
    if (option && !sizeOptions.some(item => item.size.toLowerCase() === option.size.toLowerCase())) sizeOptions.push(option);
  });

  const imageCandidates = [];
  $('.aw-pdp-gallery .slide img, .slide img').each((_index, element) => {
    const image = $(element);
    const src = image.attr('src') || image.attr('data-src') || image.attr('data-lazy-src') || '';
    if (src && /^https:\/\//i.test(src) && !imageCandidates.includes(src)) imageCandidates.push(src);
  });
  if (!imageCandidates.length) {
    $('img').each((_index, element) => {
      const src = $(element).attr('src') || $(element).attr('data-src') || '';
      if (src && /^https:\/\//i.test(src) && !imageCandidates.includes(src)) imageCandidates.push(src);
    });
  }

  const entryCategories = Array.isArray(entry.category)
    ? entry.category.map(item => cleanText(item && item.term, 80)).filter(Boolean)
    : [];
  const postLabels = [];
  $('.post-labels a, .post-labels [rel="tag"], a[rel="tag"]').each((_index, element) => {
    const value = cleanText($(element).text(), 80);
    if (value) postLabels.push(value);
  });
  const tags = Array.from(new Set(entryCategories.concat(postLabels)));
  const discount = parseMoney($('.discount').first().text());
  const color = cleanText(
    $('[data-product-color]').first().attr('data-product-color') ||
    $('.product-color').first().text() ||
    $('meta[name="product:color"]').attr('content') || '', 100
  );
  const description = cleanText($('.product-description').first().text() || '', 3000);
  const link = bloggerPostLink(entry);
  if (!normalizeProductPath(link)) return null;

  return {
    Name: title,
    Price: price,
    Image: imageCandidates[0] || '',
    Images: imageCandidates,
    Link: link,
    Category: tags.join(', '),
    Color: color,
    Size: sizeOptions.map(item => item.size).join(', '),
    SizeOptions: sizeOptions,
    Description: description,
    Tags: tags.join(', '),
    Discount: Number.isFinite(discount) ? discount : 0,
    'Base Price': basePrice,
    Published: entry.published && entry.published.$t ? entry.published.$t : ''
  };
}

async function getBloggerProducts(forceRefresh = false) {
  if (!forceRefresh && Array.isArray(productCache.products) && productCache.expiresAt > Date.now()) {
    return productCache.products;
  }

  const allEntries = [];
  let startIndex = 1;
  let reportedTotal = Infinity;

  while (allEntries.length < BLOGGER_MAX_POSTS && startIndex <= BLOGGER_MAX_POSTS) {
    const feedUrl = new URL(BLOGGER_FEED_URL);
    feedUrl.searchParams.set('alt', 'json');
    feedUrl.searchParams.set('max-results', String(BLOGGER_PAGE_SIZE));
    feedUrl.searchParams.set('start-index', String(startIndex));
    const payload = await fetchJson(feedUrl.toString(), 'Blogger posts feed', 20000);
    const feed = payload && payload.feed;
    const entries = feed && Array.isArray(feed.entry) ? feed.entry : [];
    if (feed && feed['openSearch$totalResults'] && feed['openSearch$totalResults'].$t) {
      const total = Number(feed['openSearch$totalResults'].$t);
      if (Number.isFinite(total)) reportedTotal = total;
    }
    if (!entries.length) break;
    allEntries.push(...entries);
    startIndex += entries.length;
    if (entries.length < BLOGGER_PAGE_SIZE || startIndex > reportedTotal) break;
  }

  const products = allEntries.map(parseBloggerProduct).filter(Boolean);
  // A product is uniquely identified by its Blogger post path (host aliases are normalized).
  const unique = new Map();
  products.forEach(product => unique.set(normalizeProductPath(product.Link), product));
  const result = Array.from(unique.values());
  productCache = { products: result, expiresAt: Date.now() + PRODUCT_CACHE_MS };
  return result;
}

async function findProduct(productURL) {
  const path = normalizeProductPath(productURL);
  if (!path) throw httpError(400, 'This is not a valid Aura Wardrobe product URL.');
  let products = await getBloggerProducts();
  let product = products.find(item => normalizeProductPath(item.Link) === path);
  if (!product) {
    products = await getBloggerProducts(true);
    product = products.find(item => normalizeProductPath(item.Link) === path);
  }
  if (!product) {
    throw httpError(404, 'This product could not be found in the published Blogger product posts. Check that the product post is published and contains the product details markup.');
  }
  return product;
}

function parseQuantityPrice(product, selectedSize) {
  const requested = String(selectedSize || '').trim().toLowerCase();
  if (!requested) throw httpError(400, 'Please select a size.');
  const options = Array.isArray(product.SizeOptions) ? product.SizeOptions : [];
  if (options.length) {
    const selected = options.find(item => String(item.size).trim().toLowerCase() === requested);
    if (!selected) throw httpError(400, 'The selected size is not available for this product.');
    return selected;
  }
  // Some posts may have a single universal size and no size buttons.
  if (String(product.Size || '').trim() && String(product.Size).trim().toLowerCase() !== requested) {
    const available = String(product.Size).split(/[,;|/]+/).map(item => item.trim().toLowerCase());
    if (!available.includes(requested)) throw httpError(400, 'The selected size is not available for this product.');
  }
  return { size: selectedSize, price: parseMoney(product.Price), basePrice: parseMoney(product['Base Price']) };
}

function priceQuote(product, selectedSize, quantity) {
  const selected = parseQuantityPrice(product, selectedSize);
  const unitPrice = parseMoney(selected.price);
  const basePrice = parseMoney(selected.basePrice);
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw httpError(409, 'This product post does not contain a valid current price. Update the product post price and try again.');
  const effectiveBasePrice = Number.isFinite(basePrice) && basePrice > 0 ? basePrice : unitPrice;
  const discountPercent = quantity === 2 ? 5 : quantity === 3 ? 7 : 0;
  const productTotal = money(Math.round(unitPrice * quantity * (1 - discountPercent / 100) * 100) / 100);
  const perPiecePrice = money(Math.round((productTotal / quantity) * 100) / 100);
  const roundedTotal = money(perPiecePrice * quantity);
  const codTotal = money(roundedTotal + COD_FEE_INR);

  return {
    product: {
      name: product.Name,
      image: product.Image,
      images: product.Images || [],
      url: product.Link,
      color: product.Color || '',
      description: product.Description || ''
    },
    selectedSize: selected.size,
    unitPrice,
    basePrice: effectiveBasePrice,
    perPiecePrice,
    quantity,
    quantityDiscountPercent: discountPercent,
    onlineTotal: roundedTotal,
    codFee: COD_FEE_INR,
    codTotal
  };
}

function buildQuoteRequest(body) {
  const productURL = cleanText(body.productURL || body.link || body.url, 2000);
  const selectedSize = cleanText(body.selectedSize || body.size, 80);
  const quantity = parseQuantity(body.quantity);
  if (!productURL || !selectedSize) throw httpError(400, 'Product URL and selected size are required.');
  return { productURL, selectedSize, quantity };
}

async function appsScriptGet(params = {}) {
  const url = new URL(GOOGLE_SHEETS.webAppUrl);
  url.searchParams.set('token', APPS_SCRIPT_API_SECRET);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const result = await fetchJson(url.toString(), 'Google Order/Review Apps Script', 20000);
  if (result && result.success === false) throw new Error(result.error || 'Google Apps Script rejected the request.');
  return result;
}

async function appsScriptPost(payload) {
  const response = await fetch(GOOGLE_SHEETS.webAppUrl, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ ...payload, token: APPS_SCRIPT_API_SECRET }),
    signal: AbortSignal.timeout(25000)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Google Order/Review Apps Script POST failed (${response.status}). ${text.slice(0, 240)}`);
  let result;
  try { result = JSON.parse(text); }
  catch (_) { throw new Error('Google Apps Script returned an unexpected response. Check its web app deployment.'); }
  if (result && result.status === 'error') throw httpError(400, result.message || 'Google Apps Script rejected this request.');
  return result;
}

function makeOrderId() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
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
    size: quote.selectedSize,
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
  const { error } = await supabase.from('orders')
    .update({ sync_status: 'synced', updated_at: new Date().toISOString() })
    .eq('order_id', orderId);
  if (error) throw new Error(`Order saved, but Supabase sync status could not be updated: ${error.message}`);
}

async function writeOrderToSheet(record) {
  const result = await appsScriptPost({ action: 'save_order', order: dbOrderToSheetOrder(record) });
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

async function verifyFirebaseIdToken(token) {
  // Firebase validates the ID token and returns the account for that token.
  // This uses the public Firebase Web API key and does not require a service account.
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ idToken: token }),
      signal: AbortSignal.timeout(12000)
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
  if (!account || !account.localId || !account.email || !claims || claims.sub !== account.localId || !Number.isFinite(Number(claims.auth_time))) {
    throw httpError(401, 'Your login session is invalid. Please sign in again.');
  }
  if (account.disabled === true) throw httpError(401, 'This account is disabled. Please contact support.');
  return { uid: String(account.localId), email: String(account.email).toLowerCase() };
}

async function requireFirebaseUser(req, res, next) {
  try {
    const token = safeRequestToken(req);
    if (!token) return res.status(401).json({ success: false, error: 'Please sign in again.' });
    req.authUser = await verifyFirebaseIdToken(token);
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
  const first = Buffer.from(expected, 'hex');
  const second = Buffer.from(received, 'hex');
  return first.length === second.length && crypto.timingSafeEqual(first, second);
}

function generateRazorpaySignature(orderId, paymentId) {
  return crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
}

function checkoutMatchesExistingOrder(record, customer, request, method) {
  return Boolean(record &&
    record.email === customer.email &&
    record.customer_name === customer.name &&
    record.phone === customer.phone &&
    record.pin_code === customer.pin &&
    (record.landmark || '') === customer.landmark &&
    (record.house || '') === customer.house &&
    record.address === customer.address &&
    record.payment_method === method &&
    normalizeProductPath(record.product_url) === normalizeProductPath(request.productURL) &&
    String(record.size || '').toLowerCase() === request.selectedSize.toLowerCase() &&
    Number(record.quantity) === request.quantity);
}

app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, status: 'ok', productSource: 'Blogger posts', orderStorage: 'Supabase + Google Sheets' });
});

// Public catalog: server fetches published Blogger posts and extracts the product markup.
app.get('/products', publicLimiter, async (_req, res, next) => {
  try {
    const products = await getBloggerProducts();
    res.set('Cache-Control', 'public, max-age=30');
    res.json(products);
  } catch (error) { next(error); }
});

// Public reviews: the server reads Reviews tab through the protected Apps Script URL.
app.get('/reviews', publicLimiter, async (req, res, next) => {
  try {
    const reviews = await appsScriptGet({ type: 'reviews' });
    if (!Array.isArray(reviews)) throw new Error('The Reviews tab did not return a review list.');
    const requestedPath = req.query.productURL ? normalizeProductPath(req.query.productURL) : '';
    const filtered = requestedPath
      ? reviews.filter(review => normalizeProductPath(review['Product URL']) === requestedPath)
      : reviews;
    const publicReviews = filtered.map(review => ({
      'Product URL': cleanText(review['Product URL'], 2000),
      'Rating': Number(review.Rating) || 0,
      'Review': cleanText(review.Review, 2000),
      'username': cleanText(review.username, 80),
      'Image URL': cleanText(review['Image URL'], 2000)
    }));
    res.set('Cache-Control', 'public, max-age=20');
    res.json(publicReviews);
  } catch (error) { next(error); }
});

// Price preview only. This endpoint never creates a Razorpay order.
app.post('/quote', publicLimiter, async (req, res, next) => {
  try {
    const request = buildQuoteRequest(req.body || {});
    const product = await findProduct(request.productURL);
    const quote = priceQuote(product, request.selectedSize, request.quantity);
    res.json({ success: true, ...quote });
  } catch (error) { next(error); }
});

// Create Razorpay order only after the customer chooses UPI/Online Payment and submits checkout.
app.post('/create-order', orderLimiter, async (req, res, next) => {
  try {
    const request = buildQuoteRequest(req.body || {});
    const customer = validateCustomer(req.body || {});
    const idempotencyKey = getIdempotencyKey(req);
    const product = await findProduct(request.productURL);
    const quote = priceQuote(product, request.selectedSize, request.quantity);

    const existing = await getOrderByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (!checkoutMatchesExistingOrder(existing, customer, request, 'UPI/Online Payment')) {
        throw httpError(409, 'This checkout request key belongs to a different order. Refresh checkout and try again.');
      }
      if (existing.payment_status === 'Paid') throw httpError(409, 'This order has already been paid. Check My Orders.');
      if (existing.razorpay_order_id) {
        return res.json({
          success: true,
          orderId: existing.order_id,
          razorpayOrderId: existing.razorpay_order_id,
          amountInPaise: Math.round(Number(existing.total_price) * 100),
          currency: 'INR',
          keyId: KEY_ID
        });
      }
      throw httpError(409, 'This order is already being initialized. Refresh checkout and try again.');
    }

    const orderRecord = makeOrderRecord(customer, quote, 'UPI/Online Payment', idempotencyKey);
    const razorpayOrder = await razorpay.orders.create({
      amount: Math.round(quote.onlineTotal * 100),
      currency: 'INR',
      receipt: orderRecord.order_id,
      payment_capture: true,
      notes: {
        aura_order_id: orderRecord.order_id,
        product_url: request.productURL.slice(0, 255),
        quantity: String(request.quantity)
      }
    });
    orderRecord.razorpay_order_id = razorpayOrder.id;
    orderRecord.total_price = quote.onlineTotal;
    orderRecord.payment_status = 'Payment Pending';
    orderRecord.sync_status = 'payment_pending';
    await saveOrderToSupabase(orderRecord);

    res.json({
      success: true,
      orderId: orderRecord.order_id,
      razorpayOrderId: razorpayOrder.id,
      amountInPaise: Math.round(quote.onlineTotal * 100),
      currency: 'INR',
      keyId: KEY_ID
    });
  } catch (error) { next(error); }
});

// COD: validate product/customer and save to Supabase + Sheet1. No Razorpay/payment verification.
app.post('/create-cod-order', orderLimiter, async (req, res, next) => {
  try {
    const request = buildQuoteRequest(req.body || {});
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
    record = makeOrderRecord(customer, quote, 'Cash on Delivery', idempotencyKey);
    await saveOrderToSupabase(record);

    try {
      await writeOrderToSheet(record);
      await markSheetSynced(record.order_id);
      record.sync_status = 'synced';
    } catch (sheetError) {
      console.error('COD order is in Supabase but Google Sheet sync failed:', sheetError.message);
      return res.status(503).json({
        success: false,
        partial: true,
        orderId: record.order_id,
        error: 'Your order was saved in the private order database, but the Google Sheet could not be updated. Do not place the order again. Contact Aura Wardrobe with this Order ID.'
      });
    }

    res.json({ success: true, order: dbOrderToSheetOrder(record), message: 'COD order confirmed.' });
  } catch (error) { next(error); }
});

// Validate Razorpay signature AND independently confirm the payment at Razorpay.
app.post('/verify-payment', orderLimiter, async (req, res, next) => {
  try {
    const {
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: signature
    } = req.body || {};
    if (!razorpayOrderId || !razorpayPaymentId || !signature) throw httpError(400, 'Payment verification details are incomplete.');

    const record = await getOrderByRazorpayId(String(razorpayOrderId));
    if (!record) throw httpError(404, 'This payment order was not created by Aura Wardrobe.');
    const expectedSignature = generateRazorpaySignature(String(razorpayOrderId), String(razorpayPaymentId));
    if (!safeCompareHex(expectedSignature, String(signature))) throw httpError(400, 'Invalid payment signature.');

    if (record.payment_status === 'Paid' && record.razorpay_payment_id === String(razorpayPaymentId)) {
      if (record.sync_status !== 'synced') {
        try {
          await writeOrderToSheet(record);
          await markSheetSynced(record.order_id);
          record.sync_status = 'synced';
        } catch (sheetError) {
          console.error('Previously verified payment still needs Google Sheet sync:', sheetError.message);
        }
      }
      return res.json({ success: true, orderId: record.order_id, syncPending: record.sync_status !== 'synced', order: dbOrderToSheetOrder(record) });
    }

    const payment = await razorpay.payments.fetch(String(razorpayPaymentId));
    const expectedAmount = Math.round(Number(record.total_price) * 100);
    if (payment.order_id !== razorpayOrderId || Number(payment.amount) !== expectedAmount || payment.currency !== 'INR') {
      throw httpError(400, 'The payment does not match the saved order amount.');
    }
    if (payment.status !== 'captured') throw httpError(409, 'Payment is not captured yet. Please contact support before trying again.');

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
    }

    res.json({
      success: true,
      orderId: updatedRecord.order_id,
      syncPending: updatedRecord.sync_status !== 'synced',
      order: dbOrderToSheetOrder(updatedRecord)
    });
  } catch (error) { next(error); }
});

// The verified Firebase account email, never an email supplied in the query string, determines ownership.
app.get('/my-orders', authLimiter, requireFirebaseUser, async (req, res, next) => {
  try {
    const email = req.authUser.email;
    const [dbResult, sheetResult] = await Promise.allSettled([
      supabase.from('orders').select('*').eq('email', email).neq('payment_status', 'Payment Pending').order('order_date', { ascending: false }),
      appsScriptGet({ type: 'orders', email })
    ]);

    let dbOrders = [];
    let sheetOrders = [];
    let dbAvailable = false;
    let sheetAvailable = false;

    if (dbResult.status === 'fulfilled' && !dbResult.value.error) {
      dbOrders = (dbResult.value.data || []).map(sheetOrderToClient);
      dbAvailable = true;
    } else {
      console.error('Supabase /my-orders read failed:', dbResult.status === 'fulfilled' ? dbResult.value.error.message : dbResult.reason.message);
    }

    if (sheetResult.status === 'fulfilled' && Array.isArray(sheetResult.value)) {
      sheetOrders = sheetResult.value.map(sheetOrderToClient);
      sheetAvailable = true;
    } else {
      console.error('Order Sheet /my-orders read failed:', sheetResult.status === 'fulfilled' ? 'Unexpected response' : sheetResult.reason.message);
    }

    if (!dbAvailable && !sheetAvailable) throw httpError(503, 'Orders are temporarily unavailable. Please try again shortly.');

    const merged = new Map();
    sheetOrders.forEach(order => merged.set(String(order['Order ID']), order));
    dbOrders.forEach(dbOrder => {
      const id = String(dbOrder['Order ID']);
      const sheetOrder = merged.get(id);
      if (!sheetOrder) { merged.set(id, dbOrder); return; }
      const mergedOrder = { ...dbOrder };
      if (dbOrder.Status !== 'Cancelled') mergedOrder.Status = sheetOrder.Status || dbOrder.Status;
      mergedOrder.Tracking = sheetOrder.Tracking || dbOrder.Tracking || '';
      mergedOrder['Cancel Request'] = sheetOrder['Cancel Request'] || dbOrder['Cancel Request'] || '';
      mergedOrder['Custom Status Message'] = sheetOrder['Custom Status Message'] || dbOrder['Custom Status Message'] || '';
      merged.set(id, mergedOrder);
    });

    const result = Array.from(merged.values()).sort((a, b) => new Date(b.Date).getTime() - new Date(a.Date).getTime());
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (error) { next(error); }
});

app.post('/cancel-order', authLimiter, requireFirebaseUser, async (req, res, next) => {
  try {
    const orderId = cleanText(req.body && req.body.orderId, 80);
    if (!orderId) throw httpError(400, 'Order ID is required.');
    const { data: order, error } = await supabase.from('orders').select('*')
      .eq('order_id', orderId).eq('email', req.authUser.email).maybeSingle();
    if (error) throw new Error(`Supabase order lookup failed: ${error.message}`);
    if (order) {
      if (order.status !== 'Processing') throw httpError(409, 'This order can no longer be cancelled.');
      const age = Date.now() - new Date(order.order_date).getTime();
      if (!Number.isFinite(age) || age > 8 * 60 * 60 * 1000) throw httpError(409, 'The 8-hour cancellation period has ended.');
    }

    const sheetResult = await appsScriptPost({ action: 'cancel', orderId, userEmail: req.authUser.email });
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
    const orderId = cleanText(req.body && req.body.orderId, 80);
    const productURL = cleanText(req.body && req.body.productURL, 2000);
    const rating = Number(req.body && req.body.rating);
    const review = cleanText(req.body && req.body.review, 2000);
    const imageBase64 = typeof (req.body && req.body.imageBase64) === 'string' ? req.body.imageBase64 : '';
    if (!orderId || !productURL) throw httpError(400, 'Order and product details are required.');
    if (!normalizeProductPath(productURL)) throw httpError(400, 'Invalid product URL.');
    if (!Number.isFinite(rating) || rating < 0.5 || rating > 5) throw httpError(400, 'Rating must be between 0.5 and 5.');
    if (imageBase64.length > 14 * 1024 * 1024) throw httpError(413, 'Review image is too large. Choose an image under 10 MB.');

    const result = await appsScriptPost({
      action: 'review', orderId, productURL, rating, review,
      userEmail: req.authUser.email,
      imageBase64
    });
    if (result.status === 'duplicate') return res.json({ success: true, status: 'duplicate', message: 'You already reviewed this order.' });
    if (result.status !== 'success') throw httpError(400, result.message || 'Review could not be submitted.');
    res.json({ success: true, status: 'success' });
  } catch (error) { next(error); }
});

// Keep the former Meta/WhatsApp webhook in this Render service if it is still being used.
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (WHATSAPP_VERIFY_TOKEN && mode === 'subscribe' && token === WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(String(challenge || ''));
  }
  return res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  if (!WHATSAPP_APP_SECRET || !req.rawBody) return res.sendStatus(503);
  const provided = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', WHATSAPP_APP_SECRET).update(req.rawBody).digest('hex');
  const first = Buffer.from(expected);
  const second = Buffer.from(provided);
  if (first.length !== second.length || !crypto.timingSafeEqual(first, second)) return res.sendStatus(401);
  console.log('Verified Meta webhook event:', cleanText((req.body && req.body.object) || 'unknown', 60));
  return res.sendStatus(200);
});

app.use((req, res) => res.status(404).json({ success: false, error: 'Endpoint not found.' }));
app.use((error, _req, res, _next) => {
  const status = Number(error.status) || 500;
  if (status >= 500) console.error(error.stack || error.message);
  res.status(status).json({
    success: false,
    error: status >= 500 ? 'Server error. Check Render Logs for the detailed cause, then try again.' : error.message
  });
});

app.listen(PORT, () => {
  console.log(`Aura Wardrobe backend listening on port ${PORT}`);
  console.log(`Blogger product source: ${BLOGGER_FEED_URL}`);
  console.log(`Google order tab: ${GOOGLE_SHEETS.orderTabName}; review tab: ${GOOGLE_SHEETS.reviewTabName}`);
  console.log(`Allowed website origins: ${allowedOrigins.join(', ')}`);
});
