'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const cheerio = require('cheerio');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const COD_FEE_RUPEES = 100;
const MAX_QUANTITY = 3;
const MAX_REVIEW_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_REVIEW_IMAGE_BASE64_CHARS = Math.ceil(MAX_REVIEW_IMAGE_BYTES * 4 / 3) + 256;
const APP_SCRIPT_TIMEOUT_MS = 20000;
const BLOGGER_TIMEOUT_MS = 15000;
const SUPABASE_TABLE = process.env.SUPABASE_TABLE || 'orders_backup';

// These are the only browser origins allowed to call this API.
// CORS is a browser control, not authentication; see README_BEGINNER.md.
const ALLOWED_ORIGINS = new Set([
  'https://aurawardrobe.blogspot.com',
  'https://www.aurawardrobe.in',
  'https://aurawardrobe.in'
]);

const REQUIRED_ENV = [
  'KEY_ID',
  'KEY_SECRET',
  'PRODUCTS_SCRIPT_URL',
  'ORDER_SCRIPT_URL',
  'APPS_SCRIPT_API_SECRET',
  'SUPABASE_URL'
];
for (const name of REQUIRED_ENV) {
  if (!process.env[name]) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
}

const supabaseSecret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseSecret) {
  throw new Error('Set SUPABASE_SECRET_KEY (preferred) or SUPABASE_SERVICE_ROLE_KEY in Render.');
}

const razorpay = new Razorpay({
  key_id: process.env.KEY_ID,
  key_secret: process.env.KEY_SECRET
});

// Server-only Supabase client. This server only INSERTS order backups; it never
// fetches order rows from Supabase. Do not add this key to Blogger or GitHub.
const supabase = createClient(process.env.SUPABASE_URL, supabaseSecret, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false
  }
});

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

app.disable('x-powered-by');
app.set('trust proxy', 1); // Render runs behind a proxy.
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

const corsOptions = {
  origin(origin, callback) {
    // No Origin is normal for server-to-server requests and health checks.
    if (!origin || ALLOWED_ORIGINS.has(origin)) return callback(null, true);
    return callback(new HttpError(403, 'This website origin is not allowed.'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
  maxAge: 86400,
  optionsSuccessStatus: 204
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({ limit: '15mb', strict: true }));
app.use(express.urlencoded({ extended: false, limit: '15mb' }));

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 150,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please try again shortly.' }
});
const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many checkout attempts. Please try again shortly.' }
});
const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 45,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many order lookups. Please try again shortly.' }
});
app.use(generalLimiter);

function asText(value, field, maxLength, required = true) {
  const result = String(value == null ? '' : value).trim();
  if (required && !result) throw new HttpError(400, `${field} is required.`);
  if (result.length > maxLength) throw new HttpError(400, `${field} is too long.`);
  return result;
}

function normalizeEmail(value) {
  const email = asText(value, 'Email ID', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Enter a valid email address.');
  }
  return email;
}

function normalizeProductUrl(value) {
  let url;
  try {
    url = new URL(asText(value, 'Product URL', 2048));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Invalid product URL.');
  }
  if (url.protocol !== 'https:') throw new HttpError(400, 'Product URL must use HTTPS.');
  const host = url.hostname.toLowerCase();
  if (!['aurawardrobe.blogspot.com', 'www.aurawardrobe.in', 'aurawardrobe.in'].includes(host)) {
    throw new HttpError(400, 'Only Aura Wardrobe product posts are accepted.');
  }
  if (url.username || url.password) throw new HttpError(400, 'Invalid product URL.');
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString().replace(/\/$/, url.pathname === '/' ? '/' : '');
}

function productPathKey(value) {
  try {
    const u = new URL(value);
    return u.pathname.replace(/\/+$/, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function parseMoney(value) {
  if (value == null || value === '') return 0;
  const clean = String(value)
    .replace(/&(?:amp;)*#8377;/gi, '')
    .replace(/&(?:amp;)*#x0*20b9;/gi, '')
    .replace(/,/g, '');
  const match = clean.match(/\d+(?:\.\d{1,2})?/);
  if (!match) return 0;
  const number = Number(match[0]);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function normalizeSizeList(value) {
  if (Array.isArray(value)) return value.map(x => String(x).trim()).filter(Boolean);
  const text = String(value == null ? '' : value).trim();
  if (!text) return [];
  return text.split(/[,;|/\n]+/).map(x => x.trim()).filter(Boolean);
}

function canonicalSize(selectedSize, allowedSizes) {
  const wanted = asText(selectedSize, 'Selected size', 40).toLowerCase();
  if (!allowedSizes.length) return wanted.toUpperCase();
  const found = allowedSizes.find(size => String(size).trim().toLowerCase() === wanted);
  if (!found) throw new HttpError(400, 'Selected size is not available for this product.');
  return String(found).trim();
}

async function fetchWithTimeout(url, options = {}, timeoutMs = APP_SCRIPT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error.name === 'AbortError') throw new HttpError(504, 'An upstream service timed out. Please try again.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function readJsonResponse(response, serviceName) {
  const text = await response.text();
  if (!response.ok) {
    throw new HttpError(502, `${serviceName} returned an error (${response.status}).`);
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new HttpError(502, `${serviceName} did not return JSON. Check its Apps Script deployment.`);
  }
}

async function getProductRowFromSheet(productURL) {
  // IMPORTANT: Read the complete public catalogue and match the Blogger URL here.
  // This deliberately supports BOTH Apps Script versions:
  //   1) the original doGet() that returns an array of products; and
  //   2) the newer doGet(e) that supports ?action=lookup.
  // Relying only on ?action=lookup caused a false "product not present" error
  // when Render was still pointing at an older Apps Script deployment.
  const api = new URL(process.env.PRODUCTS_SCRIPT_URL);
  ['action', 'link', 'url', 'productURL', 'type'].forEach((key) => api.searchParams.delete(key));

  const response = await fetchWithTimeout(api, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  });
  const payload = await readJsonResponse(response, 'Product Apps Script');

  let rows = [];
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (payload && Array.isArray(payload.products)) {
    rows = payload.products;
  } else if (payload && Array.isArray(payload.data)) {
    rows = payload.data;
  } else if (payload && (payload.Link || payload.link)) {
    // Also accept a direct single-product response from the lookup deployment.
    rows = [payload];
  }

  const wantedPath = productPathKey(productURL);
  const matched = rows.find((row) => {
    const rowLink = row && (row.Link || row.link || row.URL || row.url);
    return rowLink && productPathKey(String(rowLink).trim()) === wantedPath;
  });

  if (matched) return matched;

  if (!rows.length) {
    const message = payload && (payload.message || payload.error || payload.status);
    throw new HttpError(502, 'Product Apps Script did not return a product list. Check the deployed Web App URL and deployment access.', {
      requestedPath: wantedPath,
      responseMessage: message || 'Expected a JSON array of product rows.',
      responseType: Array.isArray(payload) ? 'array' : typeof payload
    });
  }

  // Product links are public catalogue data; include a short diagnostic so a
  // wrong Render environment URL or a URL mismatch can be identified quickly.
  const availablePaths = rows
    .map((row) => row && (row.Link || row.link || row.URL || row.url))
    .filter(Boolean)
    .slice(0, 20)
    .map((link) => productPathKey(String(link).trim()));

  throw new HttpError(404, 'Render received the product catalogue, but could not match this product URL. Check PRODUCTS_SCRIPT_URL and the Product Link cell.', {
    requestedPath: wantedPath,
    productsReturned: rows.length,
    availableProductPaths: availablePaths
  });
}

function isAllowedBloggerUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      ['aurawardrobe.blogspot.com', 'www.aurawardrobe.in', 'aurawardrobe.in'].includes(url.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

async function fetchBloggerHtml(productURL) {
  let currentURL = productURL;
  for (let redirectCount = 0; redirectCount <= 4; redirectCount += 1) {
    if (!isAllowedBloggerUrl(currentURL)) {
      throw new HttpError(400, 'The product page redirected to an unsupported domain.');
    }
    const response = await fetchWithTimeout(currentURL, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AuraWardrobeOrderVerifier/1.0)',
        Accept: 'text/html,application/xhtml+xml'
      }
    }, BLOGGER_TIMEOUT_MS);

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new HttpError(502, 'The Blogger product page returned an invalid redirect.');
      currentURL = new URL(location, currentURL).toString();
      continue;
    }
    if (!response.ok) throw new HttpError(502, `Could not read the Blogger product page (${response.status}).`);
    const html = await response.text();
    if (html.length > 5 * 1024 * 1024) throw new HttpError(502, 'The Blogger product page is unexpectedly large.');
    return { html, finalURL: response.url || currentURL };
  }
  throw new HttpError(502, 'The Blogger product page redirected too many times.');
}

function scrapeBloggerProduct(html) {
  const $ = cheerio.load(html);
  const title = $('.aw-pdp-info .product-title').first().text().trim() ||
    $('.product-title').first().text().trim() ||
    $('meta[property="og:title"]').attr('content') || '';
  const priceText = $('#price').first().text().trim() || $('.current-price').first().text().trim();
  const oldPriceText = $('#oldPrice').first().text().trim() || $('.old-price').first().text().trim();
  const firstImage = $('.aw-pdp-gallery .slide img').first();
  const image = firstImage.attr('src') || firstImage.attr('data-src') ||
    $('meta[property="og:image"]').attr('content') || '';
  const sizes = $('.aw-pdp-info .size-btn, .size-options .size-btn')
    .map((_, element) => $(element).text().trim())
    .get()
    .filter(Boolean);
  const description = $('.product-description').first().text().replace(/\s+/g, ' ').trim();
  return {
    title: String(title).trim(),
    price: parseMoney(priceText),
    oldPrice: parseMoney(oldPriceText),
    image: String(image).trim(),
    sizes,
    description
  };
}

async function getVerifiedProduct(productURL) {
  const normalizedURL = normalizeProductUrl(productURL);
  const sheetRow = await getProductRowFromSheet(normalizedURL);
  const sheetLink = String(sheetRow.Link || sheetRow.link || '').trim();
  if (!sheetLink || productPathKey(sheetLink) !== productPathKey(normalizedURL)) {
    throw new HttpError(404, 'The product URL does not match a product in the Google Sheet.');
  }

  let pageProduct = null;
  try {
    const page = await fetchBloggerHtml(normalizedURL);
    pageProduct = scrapeBloggerProduct(page.html);
  } catch (error) {
    // The product-sheet values are a server-side fallback if Blogger is briefly unavailable.
    console.warn('Blogger page read warning:', error.message);
  }

  const sheetPrice = parseMoney(sheetRow.Price);
  const pagePrice = pageProduct ? pageProduct.price : 0;
  if (sheetPrice <= 0 && pagePrice <= 0) {
    throw new HttpError(409, 'No valid product price was found. Check the Blogger post and product sheet.');
  }

  // The Blogger post price is preferred because it is the price shown on the product page.
  // The sheet is still required to contain the matching product URL and acts as a server-side catalogue check.
  const price = pagePrice > 0 ? pagePrice : sheetPrice;
  if (pagePrice > 0 && sheetPrice > 0 && Math.abs(pagePrice - sheetPrice) > 0.01) {
    console.warn(`Product price differs between Blogger (${pagePrice}) and Sheet (${sheetPrice}) for ${normalizedURL}. Blogger price is being used.`);
  }

  const sheetSizes = normalizeSizeList(sheetRow.Size);
  const pageSizes = pageProduct ? normalizeSizeList(pageProduct.sizes) : [];
  const allowedSizes = pageSizes.length ? pageSizes : sheetSizes;
  const title = (pageProduct && pageProduct.title) || String(sheetRow.Name || '').trim();
  const image = (pageProduct && pageProduct.image) || String(sheetRow.Image || '').trim();
  const basePrice = parseMoney(sheetRow['Base Price']) ||
    (pageProduct && pageProduct.oldPrice) || price;

  if (!title) throw new HttpError(409, 'Product title is missing from Blogger and the product sheet.');
  if (!image || !/^https:\/\//i.test(image)) {
    throw new HttpError(409, 'A valid HTTPS product image was not found.');
  }

  return {
    productURL: normalizedURL,
    title: String(title).slice(0, 200),
    image: image.slice(0, 2048),
    price,
    basePrice,
    allowedSizes,
    description: (pageProduct && pageProduct.description) || String(sheetRow.Description || '').slice(0, 2000)
  };
}

function validateProductRequest(body) {
  const productURL = normalizeProductUrl(body.productURL || body.url || body.link);
  const quantity = Number(body.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw new HttpError(400, `Quantity must be between 1 and ${MAX_QUANTITY}.`);
  }
  const selectedSize = asText(body.selectedSize || body.size, 'Selected size', 40);
  return { productURL, quantity, selectedSize };
}

function calculateTotals(product, quantity, paymentMethod) {
  const discountPercent = quantity === 2 ? 5 : quantity === 3 ? 7 : 0;
  const unitPricePaise = Math.round(product.price * 100);
  const subtotalPaise = Math.round(unitPricePaise * quantity * (100 - discountPercent) / 100);
  const codFeePaise = paymentMethod === 'Cash on Delivery' ? COD_FEE_RUPEES * 100 : 0;
  const totalPaise = subtotalPaise + codFeePaise;
  const perPiecePrice = Math.round(subtotalPaise / quantity) / 100;
  return {
    discountPercent,
    subtotalPaise,
    amountInPaise: subtotalPaise,
    totalPaise,
    perPiecePrice,
    subtotal: subtotalPaise / 100,
    total: totalPaise / 100,
    codFee: codFeePaise / 100
  };
}

function validateCustomer(body) {
  const name = asText(body.name, 'Full name', 100);
  const email = normalizeEmail(body.email);
  const phone = asText(body.phone, 'Mobile number', 25);
  if (!/^\+91 [6-9]\d{9}$/.test(phone)) {
    throw new HttpError(400, 'Enter a valid Indian mobile number in the format +91 9876543210.');
  }
  const pinCode = asText(body.pin || body.pincode, 'Pin Code', 6);
  if (!/^\d{6}$/.test(pinCode)) throw new HttpError(400, 'Enter a valid six-digit Pin Code.');
  const address = asText(body.address, 'Address', 1000);
  const landmark = asText(body.landmark, 'Landmark', 150, false);
  const house = asText(body.house, 'House / Street', 150, false);
  return { name, email, phone, pinCode, landmark, house, address };
}

function buildOrderRow({ orderId, customer, product, selectedSize, quantity, totals, paymentStatus, paymentMethod }) {
  return {
    'Order ID': orderId,
    'Name': customer.name,
    'Email ID': customer.email,
    'Phone': customer.phone,
    'Pin Code': customer.pinCode,
    'Landmark': customer.landmark,
    'House No /Apartment No /Street No': customer.house,
    'Address': customer.address,
    'Product Title': product.title,
    'Price': totals.perPiecePrice,
    'Base Price': product.basePrice,
    'Per Piece Price': totals.perPiecePrice,
    'Total Price': totals.total,
    'Size': selectedSize,
    'Status': 'Processing',
    'Tracking': '',
    'Date': new Date().toISOString(),
    'Product Image': product.image,
    'Product URL': product.productURL,
    'Quantity': quantity,
    'Cancel Request': '',
    'Custom Status Message': 'Your order has been received and is being processed.',
    'Payment Status': paymentStatus,
    'Payment Method': paymentMethod
  };
}

async function postToOrderAppsScript(payload) {
  const body = { ...payload, apiSecret: process.env.APPS_SCRIPT_API_SECRET };
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetchWithTimeout(process.env.ORDER_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body)
      });
      const result = await readJsonResponse(response, 'Order Apps Script');
      if (result && (result.status === 'success' || result.status === 'duplicate' || result.status === 'ok')) {
        return result;
      }
      throw new HttpError(502, (result && result.message) || 'Google Sheets did not confirm the order operation.');
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 500));
    }
  }
  throw lastError || new HttpError(502, 'Could not save to Google Sheets.');
}

async function getPrivateOrdersFromOrderAppsScript(email) {
  const response = await fetchWithTimeout(process.env.ORDER_SCRIPT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      action: 'getOrders',
      email,
      apiSecret: process.env.APPS_SCRIPT_API_SECRET
    })
  });
  const result = await readJsonResponse(response, 'Order Apps Script');
  if (!Array.isArray(result)) {
    throw new HttpError(502, (result && result.message) || 'Order Apps Script returned an invalid response.');
  }
  return result;
}

async function getPublicReviewsFromOrderAppsScript() {
  const url = new URL(process.env.ORDER_SCRIPT_URL);
  url.searchParams.set('type', 'reviews');
  const response = await fetchWithTimeout(url, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  });
  return readJsonResponse(response, 'Order Apps Script');
}

function toSupabaseOrder(row) {
  return {
    order_id: row['Order ID'],
    name: row['Name'],
    email_id: row['Email ID'],
    phone: row['Phone'],
    pin_code: row['Pin Code'],
    landmark: row['Landmark'],
    house_no: row['House No /Apartment No /Street No'],
    address: row['Address'],
    product_title: row['Product Title'],
    price: row['Price'],
    base_price: row['Base Price'],
    per_piece_price: row['Per Piece Price'],
    total_price: row['Total Price'],
    size: row['Size'],
    status: row['Status'],
    tracking: row['Tracking'],
    order_date: row['Date'],
    product_image: row['Product Image'],
    product_url: row['Product URL'],
    quantity: row['Quantity'],
    cancel_request: row['Cancel Request'],
    custom_status_message: row['Custom Status Message'],
    payment_status: row['Payment Status'],
    payment_method: row['Payment Method']
  };
}

async function saveSupabaseBackup(row) {
  const { error } = await supabase.from(SUPABASE_TABLE).insert(toSupabaseOrder(row));
  // A duplicate primary key means a previous retry already wrote the backup.
  if (error && error.code === '23505') return true;
  if (error) throw new Error(error.message || 'Supabase insert failed');
  return true;
}

async function saveOrderToBothSystems(row) {
  const sheetResult = await postToOrderAppsScript({ action: 'saveOrder', order: row });
  let backupSaved = false;
  try {
    backupSaved = await saveSupabaseBackup(row);
  } catch (error) {
    // Google Sheet is the main order record. Supabase is a backup only.
    // The confirmed order must not be hidden from a customer because a backup failed.
    console.error(`SUPABASE BACKUP FAILED for ${row['Order ID']}:`, error.message);
  }
  return { sheetResult, backupSaved };
}

function verifyRazorpaySignature(orderId, paymentId, signature) {
  const expected = crypto
    .createHmac('sha256', process.env.KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const supplied = String(signature || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(supplied)) return false;
  const expectedBuffer = Buffer.from(expected, 'hex');
  const suppliedBuffer = Buffer.from(supplied, 'hex');
  return expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

function makeCodOrderId() {
  const time = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const random = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `AW-COD-${time}-${random}`;
}

async function createQuote(body) {
  const request = validateProductRequest(body);
  const product = await getVerifiedProduct(request.productURL);
  const selectedSize = canonicalSize(request.selectedSize, product.allowedSizes);
  const totals = calculateTotals(product, request.quantity, 'UPI/Online Payment');
  if (totals.amountInPaise < 100) throw new HttpError(400, 'Order amount must be at least ₹1.');
  return { request, product, selectedSize, totals };
}

app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, service: 'aura-wardrobe-backend' });
});

// A no-payment quote endpoint. Use this for the checkout page's initial loadPrice() call
// to avoid creating an unused Razorpay order when a customer only opens Checkout.
app.post('/quote', orderLimiter, async (req, res, next) => {
  try {
    const quote = await createQuote(req.body || {});
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      amountInPaise: quote.totals.amountInPaise,
      amount: quote.totals.subtotal,
      perPiecePrice: quote.totals.perPiecePrice,
      quantity: quote.request.quantity,
      discountPercent: quote.totals.discountPercent,
      currency: 'INR'
    });
  } catch (error) { next(error); }
});

// Existing Checkout calls this once to display the server-calculated amount and again
// when the buyer chooses online payment. It preserves that current request contract.
app.post('/create-order', orderLimiter, async (req, res, next) => {
  try {
    const quote = await createQuote(req.body || {});
    const receipt = `aw_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 40);
    const order = await razorpay.orders.create({
      amount: quote.totals.amountInPaise,
      currency: 'INR',
      receipt,
      notes: {
        product_url_hash: crypto.createHash('sha256').update(quote.product.productURL).digest('hex'),
        selected_size: quote.selectedSize.slice(0, 50),
        quantity: String(quote.request.quantity)
      }
    });
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      orderId: order.id,
      amountInPaise: order.amount,
      currency: order.currency,
      keyId: process.env.KEY_ID,
      perPiecePrice: quote.totals.perPiecePrice,
      quantity: quote.request.quantity
    });
  } catch (error) { next(error); }
});

app.post('/verify-payment', orderLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};
    const orderId = asText(body.razorpay_order_id, 'Razorpay order ID', 100);
    const paymentId = asText(body.razorpay_payment_id, 'Razorpay payment ID', 100);
    const signature = asText(body.razorpay_signature, 'Razorpay signature', 128);
    if (!verifyRazorpaySignature(orderId, paymentId, signature)) {
      throw new HttpError(400, 'Razorpay payment signature is invalid.');
    }

    const request = validateProductRequest(body);
    const customer = validateCustomer(body);
    const product = await getVerifiedProduct(request.productURL);
    const selectedSize = canonicalSize(request.selectedSize, product.allowedSizes);
    const totals = calculateTotals(product, request.quantity, 'UPI/Online Payment');

    const [razorpayOrder, fetchedPayment] = await Promise.all([
      razorpay.orders.fetch(orderId),
      razorpay.payments.fetch(paymentId)
    ]);

    if (razorpayOrder.currency !== 'INR' || Number(razorpayOrder.amount) !== totals.amountInPaise) {
      throw new HttpError(400, 'The Razorpay order amount does not match the current product price.');
    }
    const razorpayNotes = razorpayOrder.notes || {};
    const expectedProductHash = crypto.createHash('sha256').update(product.productURL).digest('hex');
    if (String(razorpayNotes.product_url_hash || '') !== expectedProductHash ||
        String(razorpayNotes.selected_size || '') !== selectedSize ||
        Number(razorpayNotes.quantity) !== request.quantity) {
      throw new HttpError(400, 'The Razorpay order does not match this product, size and quantity. Please restart checkout.');
    }
    if (fetchedPayment.order_id !== orderId || fetchedPayment.currency !== 'INR' ||
        Number(fetchedPayment.amount) !== totals.amountInPaise) {
      throw new HttpError(400, 'The Razorpay payment details do not match this order.');
    }

    let payment = fetchedPayment;
    if (payment.status === 'authorized') {
      payment = await razorpay.payments.capture(paymentId, totals.amountInPaise, 'INR');
    }
    if (!payment || payment.status !== 'captured') {
      throw new HttpError(402, 'Payment has not been captured. Please contact Aura Wardrobe before trying again.');
    }

    const orderRow = buildOrderRow({
      orderId,
      customer,
      product,
      selectedSize,
      quantity: request.quantity,
      totals,
      paymentStatus: 'Paid',
      paymentMethod: 'UPI/Online Payment'
    });
    const saved = await saveOrderToBothSystems(orderRow);

    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      status: 'verified',
      orderId,
      orderSaved: true,
      backupSaved: saved.backupSaved,
      amount: totals.subtotal,
      totalPrice: totals.subtotal,
      perPiecePrice: totals.perPiecePrice,
      message: 'Payment verified and order saved.'
    });
  } catch (error) { next(error); }
});

// COD deliberately does not create or verify a Razorpay payment.
// Success is sent only after the Order Apps Script confirms the Google Sheet write.
app.post('/create-cod-order', orderLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};
    const request = validateProductRequest(body);
    const customer = validateCustomer(body);
    const product = await getVerifiedProduct(request.productURL);
    const selectedSize = canonicalSize(request.selectedSize, product.allowedSizes);
    const totals = calculateTotals(product, request.quantity, 'Cash on Delivery');
    const orderId = makeCodOrderId();

    const orderRow = buildOrderRow({
      orderId,
      customer,
      product,
      selectedSize,
      quantity: request.quantity,
      totals,
      paymentStatus: 'Pending - COD',
      paymentMethod: 'Cash on Delivery'
    });
    const saved = await saveOrderToBothSystems(orderRow);

    res.set('Cache-Control', 'no-store');
    res.status(201).json({
      success: true,
      orderSaved: true,
      backupSaved: saved.backupSaved,
      orderId,
      amount: totals.subtotal,
      totalPrice: totals.total,
      codFee: totals.codFee,
      perPiecePrice: totals.perPiecePrice,
      message: 'COD order saved successfully.'
    });
  } catch (error) { next(error); }
});

// Public order lookup is intentionally email-query based to match the requested page contract.
// It is NOT identity authentication. See the privacy warning in README_BEGINNER.md.
app.get('/api/orders', lookupLimiter, async (req, res, next) => {
  try {
    const email = normalizeEmail(req.query.email);
    const result = await getPrivateOrdersFromOrderAppsScript(email);
    res.set('Cache-Control', 'no-store, max-age=0');
    res.json(result);
  } catch (error) { next(error); }
});

app.post('/api/orders/cancel', lookupLimiter, async (req, res, next) => {
  try {
    const orderId = asText(req.body && req.body.orderId, 'Order ID', 100);
    const email = normalizeEmail(req.body && req.body.email);
    const result = await postToOrderAppsScript({ action: 'cancel', orderId, email });
    if (!result || result.status !== 'success') {
      throw new HttpError(400, (result && result.message) || 'This order could not be cancelled.');
    }
    res.json({ success: true, message: 'Order cancelled.' });
  } catch (error) { next(error); }
});

app.get('/api/reviews', async (_req, res, next) => {
  try {
    const result = await getPublicReviewsFromOrderAppsScript();
    if (!Array.isArray(result)) throw new HttpError(502, 'Reviews sheet returned an invalid response.');
    res.set('Cache-Control', 'public, max-age=60');
    res.json(result);
  } catch (error) { next(error); }
});

app.post('/api/reviews', lookupLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};
    const orderId = asText(body['Order ID'] || body.orderId, 'Order ID', 100);
    const productURL = normalizeProductUrl(body['Product URL'] || body.productURL);
    const email = normalizeEmail(body.Email || body.email);
    const rating = Number(body.Rating || body.rating);
    if (!Number.isFinite(rating) || rating < 0.5 || rating > 5 || Math.round(rating * 2) !== rating * 2) {
      throw new HttpError(400, 'Rating must be between 0.5 and 5 in half-star steps.');
    }
    const review = asText(body.Review || body.review, 'Review', 2000, false);
    const image = String(body.Image || body.image || '');
    if (image.length > MAX_REVIEW_IMAGE_BASE64_CHARS) {
      throw new HttpError(413, 'Review image must be 10 MB or smaller.');
    }
    if (image && !/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(image)) {
      throw new HttpError(400, 'Review image must be a JPEG, PNG or WebP image.');
    }
    const result = await postToOrderAppsScript({
      action: 'review',
      'Order ID': orderId,
      'Product URL': productURL,
      'Rating': rating,
      'Review': review,
      'Email': email,
      'Image': image
    });
    if (!result || !['success', 'duplicate'].includes(result.status)) {
      throw new HttpError(400, (result && result.message) || 'Review could not be saved.');
    }
    res.status(result.status === 'duplicate' ? 409 : 201).json(result);
  } catch (error) { next(error); }
});

app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'API endpoint not found.' });
});

app.use((error, _req, res, _next) => {
  const status = Number(error.status) || 500;
  if (status >= 500) console.error('API error:', error.message);
  res.status(status).json({
    success: false,
    error: status >= 500 ? 'The server could not complete this request. Please try again.' : error.message,
    ...(error.details ? { details: error.details } : {})
  });
});

app.listen(PORT, () => {
  console.log(`Aura Wardrobe backend listening on port ${PORT}`);
});
