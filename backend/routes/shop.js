/**
 * Shop Routes — M-Pesa STK Push, Card, Cash on Delivery & Payment Integrity
 *
 * Public / Checkout:
 *   GET  /api/shop/products                 — list active products
 *   GET  /api/shop/config                   — storefront payment config
 *   POST /api/shop/orders                   — create order with canonical server pricing
 *   POST /api/shop/mpesa/stk-push           — trigger Safaricom Daraja STK Push
 *   POST /api/shop/mpesa/callback           — Safaricom STK callback webhook
 *   POST /api/shop/mpesa/query              — query Safaricom STK Push status
 *   POST /api/shop/mpesa/c2b-validation     — C2B validation webhook
 *   POST /api/shop/mpesa/c2b-confirmation   — C2B confirmation webhook
 *   POST /api/shop/mpesa/manual-verify      — submit manual M-Pesa code for verification
 *   POST /api/shop/card/initiate            — initiate Flutterwave checkout
 *   POST /api/shop/card/webhook             — Flutterwave payment webhook
 *   GET  /api/shop/orders/by-email          — signed-in client order history
 *   GET  /api/shop/orders/:ref              — poll order & integrity status
 *
 * Admin (requireAdmin):
 *   GET    /api/shop/admin/orders
 *   PUT    /api/shop/admin/orders/:id/status
 *   POST   /api/shop/admin/orders/:id/confirm-payment
 *   POST   /api/shop/admin/orders/:id/reject-payment
 *   POST   /api/shop/admin/orders/:id/resend-receipt
 *   GET    /api/shop/admin/integrity-audit
 *   GET    /api/shop/admin/payment-ledger
 *   DELETE /api/shop/admin/orders/:id
 *   GET/POST/PUT/DELETE /api/shop/admin/products...
 */
const express = require('express');
const https = require('node:https');
const crypto = require('node:crypto');
const { db } = require('../config/database');
const { requireAdmin, requireUser } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');
const { fail, stringField, validEmail } = require('../utils/validation');
const { sendOrderConfirmationEmail, sendAdminOrderNotification } = require('../utils/mailer');
const {
  computeOrderHmac,
  verifyOrderHmac,
  computeOrderAccessToken,
  verifyOrderAccessToken,
  sanitizeClientIp,
  ensureShopPaymentSchema,
  recordPaymentTransaction,
  computeCanonicalOrder,
  findDuplicateExternalReceipt,
  validateMpesaCodeFormat,
  fulfillOrderAtomic,
  runPaymentIntegrityAudit
} = require('../utils/paymentIntegrity');

const router = express.Router();

// Daraja Sandbox defaults when not in live M-Pesa production mode
// (Deploy workflow generates .env without MPESA_* keys; real Daraja Sandbox API pushes actual prompts without local SIM auto-pay)
if (process.env.MPESA_ENVIRONMENT !== 'production') {
  if (!process.env.MPESA_CONSUMER_KEY) {
    process.env.MPESA_CONSUMER_KEY = 'pjaDOP4JrpaRO8t1fLzGw92fPVwmJ9CiEIuKu74Zo5YsiGgw';
  }
  if (!process.env.MPESA_CONSUMER_SECRET) {
    process.env.MPESA_CONSUMER_SECRET = 'TIzydzTGbuT3TLTDZkDOLhrqOiVNXxUPTAVjGuFrAM2RgHFjGqNmewXOw6niaRLA';
  }
  if (!process.env.MPESA_SHORTCODE) {
    process.env.MPESA_SHORTCODE = '174379';
  }
  if (!process.env.MPESA_PASSKEY) {
    process.env.MPESA_PASSKEY = 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919';
  }
}
if (!process.env.MPESA_TRANSACTION_TYPE) process.env.MPESA_TRANSACTION_TYPE = 'CustomerPayBillOnline';
if (!process.env.MPESA_RECEIVER_PHONE) process.env.MPESA_RECEIVER_PHONE = '254702588886';

// ── Schema initialization & payment integrity migration ─────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS shop_products (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL DEFAULT 'General',
    price       INTEGER NOT NULL,
    stock       INTEGER NOT NULL DEFAULT 0,
    sku         TEXT UNIQUE,
    image_url   TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'active'
      CHECK(status IN ('active','archived')),
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS shop_orders (
    id          INTEGER PRIMARY KEY,
    ref         TEXT NOT NULL UNIQUE,
    customer_name  TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    county      TEXT NOT NULL,
    city        TEXT NOT NULL,
    address     TEXT NOT NULL,
    items_json  TEXT NOT NULL,
    subtotal    INTEGER NOT NULL,
    delivery    INTEGER NOT NULL DEFAULT 0,
    total       INTEGER NOT NULL,
    payment_method TEXT NOT NULL DEFAULT 'mpesa',
    payment_status TEXT NOT NULL DEFAULT 'pending'
      CHECK(payment_status IN ('pending','processing','paid','failed','cancelled')),
    mpesa_checkout_id TEXT,
    mpesa_receipt    TEXT,
    status      TEXT NOT NULL DEFAULT 'Processing'
      CHECK(status IN ('Processing','Confirmed','Shipped','Delivered','Cancelled')),
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_shop_orders_ref   ON shop_orders(ref);
  CREATE INDEX IF NOT EXISTS idx_shop_orders_email ON shop_orders(customer_email);
  CREATE INDEX IF NOT EXISTS idx_shop_orders_mpesa ON shop_orders(mpesa_checkout_id);
`);

try {
  ensureShopPaymentSchema(db);
} catch (err) {
  console.error('Shop payment integrity schema migration warning:', err);
}

// ── Default Store Products (Website Synchronization) ────────────────
const INITIAL_PRODUCTS = [
  {
    name: "Dell XPS 15", category: "Laptop", price: 185000, stock: 5, sku: "LT-XPS-15",
    image_url: "https://images.unsplash.com/photo-1593642632559-0c6d3fc62b89?w=600&q=80",
    description: "A powerhouse laptop crafted for creators and professionals. Stunning InfinityEdge display, long battery life, and VR-ready graphics."
  },
  {
    name: "MacBook Air M3", category: "Laptop", price: 145000, stock: 8, sku: "LT-MBA-M3",
    image_url: "https://images.unsplash.com/photo-1517336714731-489689fd1ca8?w=600&q=80",
    description: "The world's most capable 13-inch laptop. All-day battery life, fanless design, and breakthrough Apple M3 performance."
  },
  {
    name: "HP Pavilion 15", category: "Laptop", price: 65000, stock: 12, sku: "LT-HP-PAV15",
    image_url: "https://images.unsplash.com/photo-1496181133206-80ce9b88a853?w=600&q=80",
    description: "Reliable everyday laptop for students and home users. Great value with solid performance and vivid display."
  },
  {
    name: "Lenovo ThinkPad X1 Carbon", category: "Laptop", price: 210000, stock: 3, sku: "LT-TP-X1C",
    image_url: "https://images.unsplash.com/photo-1541807084-5c52b6b3adef?w=600&q=80",
    description: "The ultimate business laptop. MIL-SPEC durability, legendary keyboard, and exceptional security features."
  },
  {
    name: "HP ProDesk 600 G6 MT", category: "Desktop", price: 95000, stock: 6, sku: "LT-HP-PD600",
    image_url: "https://images.unsplash.com/photo-1587202372775-e229f172b9d7?w=600&q=80",
    description: "Enterprise-grade mini tower desktop built for business productivity. Expandable, manageable, and secure."
  },
  {
    name: "iMac 24\" M3", category: "Desktop", price: 220000, stock: 4, sku: "LT-IMAC-24M3",
    image_url: "https://images.unsplash.com/photo-1527443224154-c4a3942d3acf?w=600&q=80",
    description: "The most colourful, most powerful 24-inch iMac ever. Stunning 4.5K Retina display in an impossibly thin design."
  },
  {
    name: "iPhone 16 Pro Max", category: "Phone", price: 180000, stock: 10, sku: "LT-IPH-16PM",
    image_url: "https://images.unsplash.com/photo-1706355284897-9059ba2a3c3b?w=600&q=80",
    description: "Apple's most powerful iPhone ever. Titanium design, A18 Pro chip, and a pro camera system that redefines photography."
  },
  {
    name: "Samsung Galaxy S25 Ultra", category: "Phone", price: 155000, stock: 7, sku: "LT-SAM-S25U",
    image_url: "https://images.unsplash.com/photo-1610945415295-d9bbf067e59c?w=600&q=80",
    description: "Galaxy AI meets S Pen precision. The pinnacle of Android innovation with a stunning 200MP camera."
  },
  {
    name: "Google Pixel 9 Pro", category: "Phone", price: 110000, stock: 9, sku: "LT-PIX-9PRO",
    image_url: "https://images.unsplash.com/photo-1598327105666-5b89351aff97?w=600&q=80",
    description: "Google's smartest phone. Powered by Gemini AI and a Tensor G4 chip for the best of Google, all in one place."
  },
  {
    name: "OnePlus 13", category: "Phone", price: 85000, stock: 15, sku: "LT-OP-13",
    image_url: "https://images.unsplash.com/photo-1565849904461-04a58ad377e0?w=600&q=80",
    description: "Flagship speed, legendary charging. The OnePlus 13 brings elite performance at a compelling price point."
  },
  {
    name: "Logitech MX Master 3S", category: "Accessory", price: 12500, stock: 20, sku: "LT-LOGI-MX3S",
    image_url: "https://images.unsplash.com/photo-1527864550417-7fd91fc51a46?w=600&q=80",
    description: "The master of mice. 8K DPI tracking on any surface, ultra-fast MagSpeed scroll wheel, and all-day ergonomic comfort."
  },
  {
    name: "Samsung T7 Shield 1TB SSD", category: "Accessory", price: 14500, stock: 18, sku: "LT-SAM-T7S1TB",
    image_url: "https://images.unsplash.com/photo-1597733336794-12d05021d510?w=600&q=80",
    description: "Rugged portable SSD with IP65 dust & water resistance. Blazing-fast transfers and military-grade drop protection."
  }
];

function seedInitialProducts() {
  const countRow = db.prepare('SELECT COUNT(*) AS count FROM shop_products').get();
  if (countRow && countRow.count === 0) {
    const insertStmt = db.prepare(`
      INSERT INTO shop_products (name, category, price, stock, sku, image_url, description, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
    `);
    const seedTx = db.transaction((items) => {
      for (const item of items) {
        insertStmt.run(
          item.name, item.category, item.price, item.stock, item.sku, item.image_url, item.description
        );
      }
    });
    seedTx(INITIAL_PRODUCTS);
  }
}
try {
  seedInitialProducts();
} catch (err) {
  console.warn('Initial product seed skipped:', err.message);
}

// ── Helpers ─────────────────────────────────────────────────────────

/** Generate unpredictable order reference: LT-SHOP-2026-XXXXXXXX */
function generateRef() {
  const year = new Date().getFullYear();
  const randHex = crypto.randomBytes(2).toString('hex').toUpperCase();
  const ts = Date.now().toString(36).toUpperCase().slice(-4);
  return `LT-SHOP-${year}-${randHex}${ts}`;
}

/** Sanitise a Kenyan phone number to 254XXXXXXXXX */
function normaliseMpesaPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^0[7-9]\d{8}$/.test(digits)) return '254' + digits.slice(1);
  if (/^254[7-9]\d{8}$/.test(digits)) return digits;
  throw fail(400, 'Enter a valid Safaricom number (07XX or 254XX format).');
}

function shouldAllowSimulation() {
  return process.env.ALLOW_PAYMENT_SIMULATION === 'true' || process.env.NODE_ENV !== 'production';
}

function syncOrderHmac(orderId) {
  const fresh = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(orderId);
  if (!fresh) return null;
  const hash = computeOrderHmac(fresh);
  db.prepare('UPDATE shop_orders SET receipt_hash = ? WHERE id = ?').run(hash, orderId);
  return { ...fresh, receipt_hash: hash };
}

function dispatchFulfillmentEmails(order) {
  if (!order) return;
  sendOrderConfirmationEmail(order).catch(e => console.error('Customer email notification error:', e));
  sendAdminOrderNotification(order).catch(e => console.error('Admin email notification error:', e));
}

function assertValidOptionalToken(req, order, contextLabel) {
  const token = req.body?.access_token || req.query?.token || req.query?.access_token;
  if (token !== undefined && token !== null && String(token).trim() !== '') {
    if (!verifyOrderAccessToken(order.ref, String(token))) {
      recordPaymentTransaction(db, {
        orderId: order.id,
        orderRef: order.ref,
        eventType: 'integrity_alert',
        channel: contextLabel,
        expectedAmount: order.total,
        status: 'rejected',
        actor: req.user?.email || 'guest',
        ipAddress: sanitizeClientIp(req),
        integrityOk: false,
        integrityNote: `Invalid access_token presented on ${contextLabel}`
      });
      throw fail(403, 'Order access token is invalid or expired.');
    }
    return true;
  }
  return false;
}

function isOrderAuthorized(req, order) {
  const token = req.query?.token || req.query?.access_token || req.body?.access_token;
  if (token && verifyOrderAccessToken(order.ref, String(token))) return true;
  if (req.user) {
    if (req.user.role === 'admin') return true;
    if (String(req.user.email || '').toLowerCase() === String(order.customer_email || '').toLowerCase()) {
      return true;
    }
  }
  return false;
}

function maskEmail(email) {
  const s = String(email || '');
  const idx = s.indexOf('@');
  if (idx <= 1) return '***';
  return `${s[0]}***${s.slice(idx)}`;
}

function formatOrderResponse(order, authorized) {
  const integrity = verifyOrderHmac(order);
  const base = {
    ref: order.ref,
    status: order.status,
    payment_status: order.payment_status,
    payment_method: order.payment_method,
    payment_channel: order.payment_channel || '',
    mpesa_receipt: order.mpesa_receipt,
    submitted_receipt: order.submitted_receipt || null,
    manual_verification_status: order.manual_verification_status || null,
    subtotal: order.subtotal,
    delivery: order.delivery,
    total: order.total,
    paid_amount: order.paid_amount,
    items_json: order.items_json,
    customer_name: order.customer_name,
    city: order.city,
    county: order.county,
    created_at: order.created_at,
    verified_at: order.verified_at || null,
    integrity
  };
  if (authorized) {
    base.id = order.id;
    base.customer_email = order.customer_email;
    base.customer_phone = order.customer_phone;
    base.address = order.address;
    base.verified_by = order.verified_by || null;
    base.access_token = computeOrderAccessToken(order.ref);
  } else {
    base.customer_email = maskEmail(order.customer_email);
  }
  return base;
}

/**
 * Get a Safaricom Daraja OAuth2 access token.
 */
function getDarajaToken() {
  return new Promise((resolve, reject) => {
    const key = process.env.MPESA_CONSUMER_KEY;
    const secret = process.env.MPESA_CONSUMER_SECRET;
    if (!key || !secret) {
      return reject(fail(503,
        'M-Pesa credentials are not configured yet. Please add MPESA_CONSUMER_KEY and MPESA_CONSUMER_SECRET to .env.'
      ));
    }

    const credentials = Buffer.from(`${key}:${secret}`).toString('base64');
    const isSandbox = process.env.MPESA_ENVIRONMENT !== 'production';
    const host = isSandbox ? 'sandbox.safaricom.co.ke' : 'api.safaricom.co.ke';

    const options = {
      hostname: host,
      path: '/oauth/v1/generate?grant_type=client_credentials',
      method: 'GET',
      headers: { Authorization: `Basic ${credentials}` }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (!json.access_token) {
            return reject(fail(502, 'Failed to get M-Pesa access token.'));
          }
          resolve(json.access_token);
        } catch (_e) {
          reject(fail(502, 'Invalid response from M-Pesa auth.'));
        }
      });
    });
    req.on('error', (e) => reject(fail(502, `M-Pesa auth error: ${e.message}`)));
    req.end();
  });
}

/**
 * Send an M-Pesa Express (STK Push) request.
 */
function sendSTKPush({ token, phone, amount, ref }) {
  return new Promise((resolve, reject) => {
    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;
    const callbackUrl = process.env.MPESA_CALLBACK_URL ||
      `${process.env.PUBLIC_URL || 'https://logictech.co.ke'}/api/shop/mpesa/callback`;

    if (!shortcode || !passkey) {
      return reject(fail(503, 'M-Pesa shortcode/passkey not configured.'));
    }

    const timestamp = new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14);
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
    const isSandbox = process.env.MPESA_ENVIRONMENT !== 'production';
    const host = isSandbox ? 'sandbox.safaricom.co.ke' : 'api.safaricom.co.ke';

    const payload = JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: process.env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline',
      Amount: Math.ceil(amount),
      PartyA: phone,
      PartyB: shortcode,
      PhoneNumber: phone,
      CallBackURL: callbackUrl,
      AccountReference: ref,
      TransactionDesc: `Logic Tech Shop Order ${ref}`
    });

    const options = {
      hostname: host,
      path: '/mpesa/stkpush/v1/processrequest',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (_e) {
          reject(fail(502, 'Invalid response from M-Pesa STK Push.'));
        }
      });
    });
    req.on('error', (e) => reject(fail(502, `M-Pesa request error: ${e.message}`)));
    req.write(payload);
    req.end();
  });
}

/**
 * Query Daraja STK Push transaction status.
 */
function querySTKPush({ token, checkoutRequestId }) {
  return new Promise((resolve, reject) => {
    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;

    if (!shortcode || !passkey) {
      return reject(fail(503, 'M-Pesa shortcode/passkey not configured.'));
    }

    const timestamp = new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14);
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
    const isSandbox = process.env.MPESA_ENVIRONMENT !== 'production';
    const host = isSandbox ? 'sandbox.safaricom.co.ke' : 'api.safaricom.co.ke';

    const payload = JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId
    });

    const options = {
      hostname: host,
      path: '/mpesa/stkpushquery/v1/query',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (_e) {
          reject(fail(502, 'Invalid response from M-Pesa query.'));
        }
      });
    });
    req.on('error', (e) => reject(fail(502, `M-Pesa query request error: ${e.message}`)));
    req.write(payload);
    req.end();
  });
}

/**
 * Independently verify a Flutterwave transaction server-side.
 */
function verifyFlutterwaveTransaction(flwKey, transactionId) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.flutterwave.com',
      path: `/v3/transactions/${encodeURIComponent(String(transactionId))}/verify`,
      method: 'GET',
      headers: { Authorization: `Bearer ${flwKey}` }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (_e) {
          reject(new Error('Invalid Flutterwave verification response'));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// ── Validation helpers ──────────────────────────────────────────────

const KENYA_COUNTIES = new Set([
  'Nairobi','Mombasa','Kisumu','Nakuru','Eldoret / Uasin Gishu','Kiambu',
  'Machakos','Kajiado','Muranga','Nyeri','Meru','Embu','Kirinyaga',
  'Nyandarua','Laikipia','Samburu','Trans Nzoia','West Pokot',
  'Elgeyo-Marakwet','Nandi','Baringo','Bomet','Kericho','Narok',
  'Kisii','Nyamira','Migori','Homa Bay','Siaya','Vihiga','Kakamega',
  'Bungoma','Busia','Marsabit','Isiolo','Tharaka-Nithi','Kitui',
  'Makueni','Kilifi','Kwale','Taita-Taveta','Tana River','Lamu',
  'Garissa','Wajir','Mandera','Turkana'
]);

function validateOrderCustomer(body) {
  const name = stringField(body.customer_name, 'Customer name', 120);
  const email = validEmail(body.customer_email);
  const phone = stringField(body.customer_phone, 'Phone number', 30);
  const county = stringField(body.county, 'County', 60);
  if (!KENYA_COUNTIES.has(county)) throw fail(400, 'Select a valid Kenya county.');
  const city = stringField(body.city, 'City', 80);
  const address = stringField(body.address, 'Address', 200);
  const paymentMethod = ['card', 'cash'].includes(body.payment_method) ? body.payment_method : 'mpesa';
  return { name, email, phone, county, city, address, paymentMethod };
}

// ── Public & Checkout Routes ────────────────────────────────────────

/**
 * GET /api/shop/products
 */
router.get('/products', (_req, res, next) => {
  try {
    const products = db.prepare(`
      SELECT id, name, description, category, price, stock, sku, image_url, status
      FROM shop_products
      WHERE status = 'active'
      ORDER BY id ASC
    `).all();
    res.json({ ok: true, products });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/shop/config
 */
router.get('/config', (_req, res) => {
  res.json({
    ok: true,
    receiver_phone: process.env.MPESA_RECEIVER_PHONE || '0702588886',
    receiver_name: 'Logic Tech Store',
    till_number: process.env.MPESA_SHORTCODE || '174379',
    mpesa_environment: process.env.MPESA_ENVIRONMENT === 'production' ? 'production' : 'sandbox',
    has_live_daraja: Boolean(process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_SECRET),
    has_live_card: Boolean(process.env.FLW_SECRET_KEY),
    allow_simulation: shouldAllowSimulation()
  });
});

/**
 * POST /api/shop/orders
 * Create order using server-authoritative pricing, stock checks, and audit logging.
 */
router.post('/orders',
  rateLimit('shop_order', 10, 60_000),
  async (req, res, next) => {
    try {
      const cust = validateOrderCustomer(req.body);
      const canonical = computeCanonicalOrder(db, { ...req.body, county: cust.county });
      const ref = generateRef();
      const channel = cust.paymentMethod === 'cash'
        ? 'cash_on_delivery'
        : (cust.paymentMethod === 'card' ? 'card' : 'mpesa');
      const clientIp = sanitizeClientIp(req);
      const actor = req.user?.email || cust.email;

      const createTx = db.transaction(() => {
        const info = db.prepare(`
          INSERT INTO shop_orders
            (ref, customer_name, customer_email, customer_phone,
             county, city, address, items_json,
             subtotal, delivery, total, payment_method, payment_channel)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          ref, cust.name, cust.email, cust.phone,
          cust.county, cust.city, cust.address, JSON.stringify(canonical.items),
          canonical.subtotal, canonical.delivery, canonical.total, cust.paymentMethod, channel
        );

        const orderId = Number(info.lastInsertRowid);
        syncOrderHmac(orderId);

        if (canonical.tamperingDetected) {
          recordPaymentTransaction(db, {
            orderId,
            orderRef: ref,
            eventType: 'integrity_alert',
            channel,
            expectedAmount: canonical.total,
            receivedAmount: req.body.total !== undefined ? Number(req.body.total) : null,
            status: 'anomaly',
            actor,
            ipAddress: clientIp,
            integrityOk: false,
            integrityNote: canonical.tamperingNote,
            rawPayload: {
              submittedSubtotal: req.body.subtotal,
              submittedDelivery: req.body.delivery,
              submittedTotal: req.body.total
            }
          });
        }

        recordPaymentTransaction(db, {
          orderId,
          orderRef: ref,
          eventType: cust.paymentMethod === 'cash' ? 'cod_order_placed' : 'order_created',
          channel,
          expectedAmount: canonical.total,
          status: 'pending',
          actor,
          ipAddress: clientIp,
          integrityOk: !canonical.tamperingDetected,
          integrityNote: canonical.tamperingDetected
            ? 'Canonical server prices applied after client total mismatch'
            : null
        });
      });

      createTx();

      res.json({
        ok: true,
        ref,
        access_token: computeOrderAccessToken(ref),
        subtotal: canonical.subtotal,
        delivery: canonical.delivery,
        total: canonical.total,
        payment_method: cust.paymentMethod,
        price_adjusted: canonical.tamperingDetected
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/shop/mpesa/stk-push
 * Trigger a Safaricom Daraja STK Push for an unpaid order.
 */
router.post('/mpesa/stk-push',
  rateLimit('mpesa_stk', 5, 60_000),
  async (req, res, next) => {
    try {
      const ref = stringField(req.body.order_ref, 'Order reference', 40);
      const phone = normaliseMpesaPhone(req.body.phone);
      const clientIp = sanitizeClientIp(req);
      const actor = req.user?.email || `mpesa:${phone}`;

      const order = db.prepare('SELECT * FROM shop_orders WHERE ref = ?').get(ref);
      if (!order) throw fail(404, 'Order not found. Please restart checkout.');

      assertValidOptionalToken(req, order, 'mpesa_stk');

      if (order.payment_status === 'paid') throw fail(409, 'Order is already paid.');
      if (order.manual_verification_status === 'pending_review') {
        throw fail(409, 'A manual M-Pesa receipt has already been submitted for verification.');
      }
      if (order.payment_status === 'processing') {
        const updatedMs = order.updated_at ? Date.parse(order.updated_at.replace(' ', 'T') + 'Z') : 0;
        if (!updatedMs || (Date.now() - updatedMs) < 90_000) {
          throw fail(409, 'An STK Push is already in progress. Check your phone.');
        }
      }

      const hasDaraja = Boolean(process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_SECRET);
      if (!hasDaraja && !shouldAllowSimulation()) {
        recordPaymentTransaction(db, {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'stk_unavailable',
          channel: 'mpesa_stk',
          expectedAmount: order.total,
          status: 'rejected',
          actor,
          ipAddress: clientIp,
          integrityOk: true,
          integrityNote: 'Live Daraja STK credentials not configured in production; simulation blocked.'
        });
        throw fail(503, 'Instant STK Push is undergoing live activation. Please pay directly to 0702588886 via M-Pesa (Option 2) or choose Cash on Delivery.');
      }

      const darajaChannel = process.env.MPESA_ENVIRONMENT === 'production' ? 'mpesa_stk' : 'mpesa_daraja_sandbox';

      db.prepare(`
        UPDATE shop_orders
        SET customer_phone = ?,
            payment_method = 'mpesa',
            payment_channel = ?,
            payment_status = 'processing',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(phone, darajaChannel, order.id);
      syncOrderHmac(order.id);

      if (!hasDaraja) {
        const mockCheckoutId = 'SIM_' + Date.now();
        db.prepare(`
          UPDATE shop_orders
          SET payment_channel = 'mpesa_simulated',
              mpesa_checkout_id = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(mockCheckoutId, order.id);

        recordPaymentTransaction(db, {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'stk_initiated',
          channel: 'mpesa_simulated',
          externalRef: mockCheckoutId,
          expectedAmount: order.total,
          status: 'processing',
          actor,
          ipAddress: clientIp,
          integrityNote: 'Non-production STK simulation initiated'
        });

        setTimeout(() => {
          try {
            const mockReceipt = 'SIM' + crypto.randomBytes(4).toString('hex').toUpperCase();
            const currOrder = db.prepare('SELECT * FROM shop_orders WHERE mpesa_checkout_id = ?').get(mockCheckoutId);
            if (currOrder && currOrder.payment_status === 'processing') {
              const result = fulfillOrderAtomic(db, {
                orderId: currOrder.id,
                receipt: mockReceipt,
                channel: 'mpesa_simulated',
                paymentMethod: 'mpesa',
                paidAmount: currOrder.total,
                verifiedBy: 'sandbox_simulator',
                actor: 'sandbox_simulator',
                note: 'Non-production sandbox STK completion'
              });
              if (!result.alreadyPaid) dispatchFulfillmentEmails(result.order);
            }
          } catch (e) {
            console.error('Simulation payment error:', e);
          }
        }, 3500);

        return res.json({
          ok: true,
          checkoutRequestId: mockCheckoutId,
          simulated: true,
          message: 'STK Push sent to ' + phone + ' (Sandbox simulation). Enter PIN on your phone.'
        });
      }

      const token = await getDarajaToken();
      const result = await sendSTKPush({
        token,
        phone,
        amount: order.total,
        ref
      });

      if (result.ResponseCode === '0') {
        db.prepare(`
          UPDATE shop_orders
          SET mpesa_checkout_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(result.CheckoutRequestID, order.id);

        recordPaymentTransaction(db, {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'stk_initiated',
          channel: darajaChannel,
          externalRef: result.CheckoutRequestID,
          expectedAmount: order.total,
          status: 'processing',
          actor,
          ipAddress: clientIp
        });

        return res.json({
          ok: true,
          checkoutRequestId: result.CheckoutRequestID,
          message: 'STK Push sent! Enter your M-Pesa PIN on your phone.'
        });
      }

      db.prepare(`
        UPDATE shop_orders SET payment_status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(order.id);
      syncOrderHmac(order.id);

      recordPaymentTransaction(db, {
        orderId: order.id,
        orderRef: order.ref,
        eventType: 'stk_failed',
        channel: 'mpesa_stk',
        expectedAmount: order.total,
        status: 'failed',
        actor,
        ipAddress: clientIp,
        integrityNote: result.CustomerMessage || result.ResponseDescription || 'Daraja rejected STK Push',
        rawPayload: result
      });

      throw fail(502, result.CustomerMessage || result.ResponseDescription || result.errorMessage || 'STK Push failed. Try again.');
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/shop/mpesa/callback
 * Safaricom Daraja STK Push callback webhook.
 */
router.post('/mpesa/callback', (req, res) => {
  try {
    const body = req.body;
    const stk = body?.Body?.stkCallback;
    if (!stk) return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

    const checkoutId = String(stk.CheckoutRequestID || '');
    const resultCode = Number(stk.ResultCode);
    const clientIp = sanitizeClientIp(req);
    const order = checkoutId
      ? db.prepare('SELECT * FROM shop_orders WHERE mpesa_checkout_id = ?').get(checkoutId)
      : null;

    if (!order) {
      recordPaymentTransaction(db, {
        orderRef: 'UNMATCHED',
        eventType: 'stk_callback_unmatched',
        channel: 'mpesa_stk',
        externalRef: checkoutId || null,
        status: 'anomaly',
        actor: 'safaricom_daraja',
        ipAddress: clientIp,
        integrityOk: false,
        integrityNote: `STK callback received for unknown CheckoutRequestID (${checkoutId})`,
        rawPayload: body
      });
      return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }

    if (resultCode === 0) {
      const meta = stk.CallbackMetadata?.Item || [];
      const getMeta = (name) => meta.find(i => i.Name === name)?.Value;
      const receipt = getMeta('MpesaReceiptNumber') || checkoutId;
      const amountVal = getMeta('Amount');
      const payerPhone = getMeta('PhoneNumber');

      const result = fulfillOrderAtomic(db, {
        orderId: order.id,
        receipt,
        channel: order.payment_channel || (process.env.MPESA_ENVIRONMENT === 'production' ? 'mpesa_stk' : 'mpesa_daraja_sandbox'),
        paymentMethod: 'mpesa',
        paidAmount: amountVal !== undefined && amountVal !== null ? Number(amountVal) : order.total,
        verifiedBy: 'daraja_callback',
        actor: payerPhone ? `mpesa:${payerPhone}` : 'safaricom_daraja',
        ipAddress: clientIp,
        rawPayload: body
      });

      if (!result.alreadyPaid) {
        dispatchFulfillmentEmails(result.order);
      }
    } else {
      if (order.payment_status !== 'paid') {
        db.prepare(`
          UPDATE shop_orders SET payment_status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = ?
        `).run(order.id);
        syncOrderHmac(order.id);
      }
      recordPaymentTransaction(db, {
        orderId: order.id,
        orderRef: order.ref,
        eventType: 'stk_callback_failed',
        channel: 'mpesa_stk',
        externalRef: checkoutId,
        expectedAmount: order.total,
        status: 'failed',
        actor: 'safaricom_daraja',
        ipAddress: clientIp,
        integrityNote: `Daraja ResultCode ${resultCode}: ${stk.ResultDesc || 'Cancelled or failed'}`,
        rawPayload: body
      });
    }
  } catch (err) {
    console.error('M-Pesa callback processing error:', err.message);
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

/**
 * POST /api/shop/mpesa/query
 * Actively query Safaricom Daraja STK Push status.
 */
router.post('/mpesa/query',
  rateLimit('mpesa_query', 30, 60_000),
  async (req, res, next) => {
    try {
      const ref = req.body.order_ref ? String(req.body.order_ref).trim() : null;
      const checkoutId = req.body.checkout_request_id ? String(req.body.checkout_request_id).trim() : null;

      let order = null;
      if (ref) {
        order = db.prepare('SELECT * FROM shop_orders WHERE ref = ?').get(ref);
      } else if (checkoutId) {
        order = db.prepare('SELECT * FROM shop_orders WHERE mpesa_checkout_id = ?').get(checkoutId);
      }

      if (!order) throw fail(404, 'Order not found.');
      const authorized = isOrderAuthorized(req, order);
      assertValidOptionalToken(req, order, 'mpesa_query');

      if (order.payment_status === 'paid') {
        return res.json({
          ok: true,
          paid: true,
          status: 'paid',
          receipt: order.mpesa_receipt,
          order: formatOrderResponse(order, authorized)
        });
      }

      const targetCheckoutId = checkoutId || order.mpesa_checkout_id;
      if (!targetCheckoutId) {
        return res.json({ ok: true, paid: false, status: order.payment_status, message: 'No active STK Push found.' });
      }

      const hasDaraja = Boolean(process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_SECRET);
      if (targetCheckoutId.startsWith('SIM_') || !hasDaraja) {
        return res.json({ ok: true, paid: order.payment_status === 'paid', status: order.payment_status });
      }

      const token = await getDarajaToken();
      const result = await querySTKPush({ token, checkoutRequestId: targetCheckoutId });

      if (result.ResultCode === '0' || result.ResultCode === 0) {
        const receipt = result.MpesaReceiptNumber || order.mpesa_receipt || targetCheckoutId;
        const fulfilled = fulfillOrderAtomic(db, {
          orderId: order.id,
          receipt,
          channel: order.payment_channel || (process.env.MPESA_ENVIRONMENT === 'production' ? 'mpesa_stk' : 'mpesa_daraja_sandbox'),
          paymentMethod: 'mpesa',
          paidAmount: order.total,
          verifiedBy: 'daraja_query',
          actor: 'safaricom_daraja_query',
          ipAddress: sanitizeClientIp(req),
          rawPayload: result
        });
        if (!fulfilled.alreadyPaid) dispatchFulfillmentEmails(fulfilled.order);
        return res.json({
          ok: true,
          paid: true,
          status: 'paid',
          receipt: fulfilled.order.mpesa_receipt,
          order: formatOrderResponse(fulfilled.order, authorized)
        });
      }

      if (result.ResultCode === '1032' || result.ResultCode === 1032) {
        db.prepare(`UPDATE shop_orders SET payment_status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(order.id);
        syncOrderHmac(order.id);
        recordPaymentTransaction(db, {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'stk_cancelled',
          channel: 'mpesa_stk',
          externalRef: targetCheckoutId,
          expectedAmount: order.total,
          status: 'failed',
          actor: 'safaricom_daraja_query',
          ipAddress: sanitizeClientIp(req),
          integrityNote: 'STK transaction cancelled by user (ResultCode 1032)',
          rawPayload: result
        });
        return res.json({ ok: true, paid: false, status: 'failed', message: 'Transaction cancelled by user.' });
      }

      res.json({ ok: true, paid: false, status: order.payment_status });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * C2B Webhooks: Lipa na M-Pesa Buy Goods (Till) & Paybill
 */
router.post('/mpesa/c2b-validation', (req, res) => {
  try {
    recordPaymentTransaction(db, {
      orderRef: String(req.body?.BillRefNumber || 'C2B_VALIDATION').trim().slice(0, 60),
      eventType: 'c2b_validation',
      channel: 'mpesa_c2b',
      externalRef: req.body?.TransID || null,
      receivedAmount: req.body?.TransAmount !== undefined ? Number(req.body.TransAmount) : null,
      status: 'received',
      actor: 'safaricom_c2b',
      ipAddress: sanitizeClientIp(req),
      rawPayload: req.body
    });
  } catch (_e) {}
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

router.post('/mpesa/c2b-confirmation', (req, res) => {
  try {
    const { TransID, TransAmount, BillRefNumber, MSISDN } = req.body || {};
    const ref = BillRefNumber ? String(BillRefNumber).trim() : '';
    const clientIp = sanitizeClientIp(req);
    let phone = '';
    try { if (MSISDN) phone = normaliseMpesaPhone(MSISDN); } catch (_e) {}

    let order = null;
    if (ref) {
      order = db.prepare('SELECT * FROM shop_orders WHERE ref = ?').get(ref);
    }
    if (!order && phone) {
      order = db.prepare(`
        SELECT * FROM shop_orders
        WHERE (customer_phone = ? OR customer_phone LIKE ?)
          AND payment_status IN ('pending', 'processing')
        ORDER BY created_at DESC LIMIT 1
      `).get(phone, `%${phone.slice(-9)}`);
    }

    if (order && TransID) {
      const result = fulfillOrderAtomic(db, {
        orderId: order.id,
        receipt: TransID,
        channel: 'mpesa_c2b',
        paymentMethod: 'mpesa',
        paidAmount: TransAmount !== undefined && TransAmount !== null ? Number(TransAmount) : order.total,
        verifiedBy: 'daraja_c2b',
        actor: phone ? `safaricom_c2b:${phone}` : 'safaricom_c2b',
        ipAddress: clientIp,
        rawPayload: req.body
      });
      if (!result.alreadyPaid) dispatchFulfillmentEmails(result.order);
    } else if (TransID) {
      recordPaymentTransaction(db, {
        orderRef: ref || 'UNMATCHED_C2B',
        eventType: 'c2b_unmatched',
        channel: 'mpesa_c2b',
        externalRef: String(TransID).trim().toUpperCase(),
        receivedAmount: TransAmount !== undefined && TransAmount !== null ? Number(TransAmount) : null,
        status: 'anomaly',
        actor: phone ? `safaricom_c2b:${phone}` : 'safaricom_c2b',
        ipAddress: clientIp,
        integrityOk: false,
        integrityNote: `Unmatched C2B payment ${TransID} (KES ${TransAmount || '?'})`,
        rawPayload: req.body
      });
    }
  } catch (err) {
    console.error('C2B confirmation error:', err.message);
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

/**
 * POST /api/shop/mpesa/manual-verify
 * Customer submits M-Pesa transaction code after sending payment to 0702588886.
 * Rejects duplicates/dummy codes; matches pre-received C2B webhooks automatically or
 * queues in pending_review for Finance verification (never auto-marks unverified codes paid).
 */
router.post('/mpesa/manual-verify',
  rateLimit('mpesa_manual', 10, 60_000),
  (req, res, next) => {
    try {
      const ref = stringField(req.body.order_ref, 'Order reference', 40);
      const code = validateMpesaCodeFormat(req.body.mpesa_code);
      const clientIp = sanitizeClientIp(req);

      const order = db.prepare('SELECT * FROM shop_orders WHERE ref = ?').get(ref);
      if (!order) throw fail(404, 'Order not found.');
      const authorized = isOrderAuthorized(req, order);
      assertValidOptionalToken(req, order, 'mpesa_manual');

      if (order.payment_status === 'paid') {
        return res.json({
          ok: true,
          paid: true,
          message: 'Order is already verified as paid.',
          receipt: order.mpesa_receipt,
          order: formatOrderResponse(order, authorized)
        });
      }

      const dup = findDuplicateExternalReceipt(db, code, order.id);
      if (dup) {
        recordPaymentTransaction(db, {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'integrity_alert',
          channel: 'mpesa_manual',
          externalRef: code,
          expectedAmount: order.total,
          status: 'rejected',
          actor: req.user?.email || order.customer_email,
          ipAddress: clientIp,
          integrityOk: false,
          integrityNote: `Duplicate manual code attempt (${code} already bound to ${dup.order.ref})`
        });
        throw fail(409, `Transaction code ${code} has already been submitted on order ${dup.order.ref}.`);
      }

      // Check if Safaricom C2B webhook already delivered a verified unmatched transaction matching this code
      const verifiedC2b = db.prepare(`
        SELECT id, received_amount, actor
        FROM payment_transactions
        WHERE UPPER(external_ref) = ? AND event_type = 'c2b_unmatched' AND actor LIKE 'safaricom_c2b%'
        ORDER BY id DESC LIMIT 1
      `).get(code);

      if (verifiedC2b && Number(verifiedC2b.received_amount || 0) >= Number(order.total)) {
        const fulfilled = fulfillOrderAtomic(db, {
          orderId: order.id,
          receipt: code,
          channel: 'mpesa_c2b',
          paymentMethod: 'mpesa',
          paidAmount: Number(verifiedC2b.received_amount),
          verifiedBy: 'c2b_reconciled',
          actor: req.user?.email || order.customer_email,
          ipAddress: clientIp,
          note: `Reconciled against C2B webhook tx #${verifiedC2b.id}`
        });
        if (!fulfilled.alreadyPaid) dispatchFulfillmentEmails(fulfilled.order);
        return res.json({
          ok: true,
          paid: true,
          pending_review: false,
          message: 'Payment reconciled & verified via M-Pesa! Your order is confirmed.',
          receipt: code,
          order: formatOrderResponse(fulfilled.order, authorized)
        });
      }

      const submitTx = db.transaction(() => {
        db.prepare(`
          UPDATE shop_orders
          SET payment_method = 'mpesa',
              payment_channel = 'mpesa_manual',
              payment_status = 'processing',
              submitted_receipt = ?,
              manual_verification_status = 'pending_review',
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND payment_status != 'paid'
        `).run(code, order.id);

        const fresh = syncOrderHmac(order.id);

        recordPaymentTransaction(db, {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'manual_code_submitted',
          channel: 'mpesa_manual',
          externalRef: code,
          expectedAmount: order.total,
          status: 'pending_review',
          actor: req.user?.email || order.customer_email,
          ipAddress: clientIp,
          integrityOk: true,
          integrityNote: `Manual M-Pesa code ${code} queued for finance confirmation`
        });

        return fresh;
      });

      const updated = submitTx();

      res.json({
        ok: true,
        paid: false,
        pending_review: true,
        message: 'M-Pesa code submitted! Finance is verifying your transfer to 0702588886.',
        receipt: code,
        order: formatOrderResponse(updated, authorized)
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/shop/card/initiate
 * Card payment initiation via Flutterwave (never simulates free paid orders in production).
 */
router.post('/card/initiate',
  rateLimit('card_init', 10, 60_000),
  (req, res, next) => {
    try {
      const ref = stringField(req.body.order_ref, 'Order reference', 40);
      const clientIp = sanitizeClientIp(req);
      const actor = req.user?.email || 'guest';

      const order = db.prepare('SELECT * FROM shop_orders WHERE ref = ?').get(ref);
      if (!order) throw fail(404, 'Order not found.');
      const authorized = isOrderAuthorized(req, order);
      assertValidOptionalToken(req, order, 'card_initiate');

      if (order.payment_status === 'paid') {
        return res.json({
          ok: true,
          receipt: order.mpesa_receipt,
          order: formatOrderResponse(order, authorized),
          message: 'Order is already paid.'
        });
      }

      const flwKey = process.env.FLW_SECRET_KEY;
      if (!flwKey) {
        if (!shouldAllowSimulation()) {
          recordPaymentTransaction(db, {
            orderId: order.id,
            orderRef: order.ref,
            eventType: 'card_unavailable',
            channel: 'card_flutterwave',
            expectedAmount: order.total,
            status: 'rejected',
            actor,
            ipAddress: clientIp,
            integrityNote: 'FLW_SECRET_KEY not configured in production; card simulation blocked.'
          });
          throw fail(503, 'Card checkout is undergoing live gateway activation. Please pay via Direct M-Pesa (0702588886) or Cash on Delivery.');
        }

        const mockReceipt = 'FLW-SIM-' + crypto.randomBytes(4).toString('hex').toUpperCase();
        const fulfilled = fulfillOrderAtomic(db, {
          orderId: order.id,
          receipt: mockReceipt,
          channel: 'card_simulated',
          paymentMethod: 'card',
          paidAmount: order.total,
          verifiedBy: 'sandbox_simulator',
          actor,
          ipAddress: clientIp,
          note: 'Non-production sandbox card payment'
        });
        if (!fulfilled.alreadyPaid) dispatchFulfillmentEmails(fulfilled.order);
        return res.json({
          ok: true,
          simulated: true,
          receipt: mockReceipt,
          order: formatOrderResponse(fulfilled.order, authorized),
          message: 'Card payment processed (sandbox simulation).'
        });
      }

      db.prepare(`
        UPDATE shop_orders
        SET payment_method = 'card',
            payment_channel = 'card_flutterwave',
            payment_status = 'processing',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(order.id);
      syncOrderHmac(order.id);

      const accessToken = computeOrderAccessToken(order.ref);
      const flwPayload = JSON.stringify({
        tx_ref: order.ref,
        amount: order.total,
        currency: 'KES',
        redirect_url: `${process.env.PUBLIC_URL || 'https://logictech.co.ke'}/shop.html?payment=complete&ref=${encodeURIComponent(order.ref)}&token=${encodeURIComponent(accessToken)}`,
        customer: {
          email: order.customer_email,
          phonenumber: order.customer_phone,
          name: order.customer_name
        },
        customizations: {
          title: 'Logic Tech Store Checkout',
          description: `Payment for order ${order.ref}`,
          logo: `${process.env.PUBLIC_URL || 'https://logictech.co.ke'}/assets/logo.png`
        }
      });

      const options = {
        hostname: 'api.flutterwave.com',
        path: '/v3/payments',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${flwKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(flwPayload)
        }
      };

      const flwReq = https.request(options, (flwRes) => {
        let data = '';
        flwRes.on('data', chunk => { data += chunk; });
        flwRes.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (json.status === 'success' && json.data?.link) {
              recordPaymentTransaction(db, {
                orderId: order.id,
                orderRef: order.ref,
                eventType: 'card_initiated',
                channel: 'card_flutterwave',
                expectedAmount: order.total,
                status: 'processing',
                actor,
                ipAddress: clientIp
              });
              return res.json({ ok: true, payment_url: json.data.link });
            }
            next(fail(502, json.message || 'Failed to initiate card gateway.'));
          } catch (e) {
            next(fail(502, `Card gateway error: ${e.message}`));
          }
        });
      });
      flwReq.on('error', (e) => next(fail(502, `Card gateway connection error: ${e.message}`)));
      flwReq.write(flwPayload);
      flwReq.end();
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/shop/card/webhook
 * Flutterwave webhook — enforces mandatory webhook hash verification & server-side tx verification.
 */
router.post('/card/webhook', async (req, res) => {
  const clientIp = sanitizeClientIp(req);
  try {
    const signature = req.headers['verif-hash'];
    const expectedHash = process.env.FLW_WEBHOOK_HASH;
    if (!expectedHash || signature !== expectedHash) {
      recordPaymentTransaction(db, {
        orderRef: req.body?.data?.txRef || req.body?.data?.tx_ref || 'UNKNOWN',
        eventType: 'integrity_alert',
        channel: 'card_flutterwave',
        status: 'rejected',
        actor: 'flutterwave_webhook',
        ipAddress: clientIp,
        integrityOk: false,
        integrityNote: 'Card webhook rejected: missing FLW_WEBHOOK_HASH or invalid verif-hash header'
      });
      return res.status(401).end();
    }

    const data = req.body?.data || {};
    const txRef = data.txRef || data.tx_ref;
    const status = String(data.status || '').toLowerCase();
    const txId = data.id;

    if (status === 'successful' && txRef) {
      const order = db.prepare('SELECT * FROM shop_orders WHERE ref = ?').get(String(txRef));
      if (!order) {
        recordPaymentTransaction(db, {
          orderRef: String(txRef),
          eventType: 'card_webhook_unmatched',
          channel: 'card_flutterwave',
          externalRef: txId ? `FLW-${txId}` : null,
          status: 'anomaly',
          actor: 'flutterwave_webhook',
          ipAddress: clientIp,
          integrityOk: false,
          integrityNote: 'Flutterwave webhook matched no order reference',
          rawPayload: req.body
        });
        return res.status(200).end();
      }

      let verifiedAmount = Number(data.charged_amount ?? data.amount ?? order.total);
      let verifiedCurrency = String(data.currency || 'KES').toUpperCase();

      const flwKey = process.env.FLW_SECRET_KEY;
      if (flwKey && txId) {
        const verification = await verifyFlutterwaveTransaction(flwKey, txId);
        const vData = verification?.data;
        if (
          verification?.status !== 'success' ||
          String(vData?.status || '').toLowerCase() !== 'successful' ||
          String(vData?.tx_ref || '') !== order.ref
        ) {
          recordPaymentTransaction(db, {
            orderId: order.id,
            orderRef: order.ref,
            eventType: 'integrity_alert',
            channel: 'card_flutterwave',
            externalRef: `FLW-${txId}`,
            expectedAmount: order.total,
            status: 'rejected',
            actor: 'flutterwave_webhook',
            ipAddress: clientIp,
            integrityOk: false,
            integrityNote: 'Flutterwave /verify check mismatched transaction reference or status',
            rawPayload: verification
          });
          return res.status(200).end();
        }
        verifiedAmount = Number(vData.charged_amount ?? vData.amount ?? verifiedAmount);
        verifiedCurrency = String(vData.currency || verifiedCurrency).toUpperCase();
      }

      if (verifiedCurrency !== 'KES') {
        recordPaymentTransaction(db, {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'integrity_alert',
          channel: 'card_flutterwave',
          externalRef: txId ? `FLW-${txId}` : String(txRef),
          expectedAmount: order.total,
          receivedAmount: verifiedAmount,
          currency: verifiedCurrency,
          status: 'anomaly',
          actor: 'flutterwave_webhook',
          ipAddress: clientIp,
          integrityOk: false,
          integrityNote: `Unexpected payment currency ${verifiedCurrency} (expected KES)`
        });
        return res.status(200).end();
      }

      const result = fulfillOrderAtomic(db, {
        orderId: order.id,
        receipt: `FLW-${txId || txRef}`,
        channel: 'card_flutterwave',
        paymentMethod: 'card',
        paidAmount: verifiedAmount,
        verifiedBy: 'flutterwave_webhook',
        actor: 'flutterwave_webhook',
        ipAddress: clientIp,
        rawPayload: req.body
      });
      if (!result.alreadyPaid) dispatchFulfillmentEmails(result.order);
    }
  } catch (err) {
    console.error('Card webhook error:', err.message);
  }
  res.status(200).end();
});

/**
 * GET /api/shop/orders/by-email?email=...
 * Authenticated client portal: requires signed-in user matching the email (or admin).
 */
router.get('/orders/by-email',
  requireUser,
  rateLimit('shop_by_email', 20, 60_000),
  (req, res, next) => {
    try {
      const requestedEmail = req.query.email
        ? validEmail(req.query.email)
        : validEmail(req.user.email);

      if (req.user.role !== 'admin' && req.user.email.toLowerCase() !== requestedEmail) {
        throw fail(403, 'You may only view your own order history.');
      }

      const rows = db.prepare(`
        SELECT id, ref, status, payment_status, payment_method, payment_channel,
               mpesa_receipt, submitted_receipt, manual_verification_status,
               subtotal, delivery, total, paid_amount, items_json,
               customer_name, customer_email, customer_phone, address,
               city, county, receipt_hash, verified_at, verified_by, created_at
        FROM shop_orders
        WHERE LOWER(customer_email) = LOWER(?)
        ORDER BY created_at DESC
        LIMIT 50
      `).all(requestedEmail);

      const orders = rows.map(o => formatOrderResponse(o, true));
      res.json({ ok: true, orders });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/shop/orders/:ref
 * Poll order status & integrity metadata (with token/owner authorization for PII).
 */
router.get('/orders/:ref',
  rateLimit('shop_poll', 60, 60_000),
  (req, res, next) => {
    try {
      const ref = stringField(req.params.ref, 'Order reference', 40);
      const row = db.prepare('SELECT * FROM shop_orders WHERE ref = ?').get(ref);
      if (!row) throw fail(404, 'Order not found.');

      const token = req.query?.token || req.query?.access_token;
      if (token && !verifyOrderAccessToken(ref, String(token))) {
        throw fail(403, 'Invalid receipt access token.');
      }

      const authorized = isOrderAuthorized(req, row);
      const order = formatOrderResponse(row, authorized);
      res.json({ ok: true, order, authorized, integrity: order.integrity });
    } catch (err) {
      next(err);
    }
  }
);

// ── Admin routes ────────────────────────────────────────────────────

/**
 * GET /api/shop/admin/orders
 */
router.get('/admin/orders', requireAdmin, (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    const rows = db.prepare(`
      SELECT id, ref, customer_name, customer_email, customer_phone,
             county, city, address, items_json, subtotal, delivery, total,
             payment_method, payment_channel, payment_status, mpesa_receipt,
             submitted_receipt, manual_verification_status, paid_amount,
             verified_at, verified_by, receipt_hash, status, created_at, updated_at
      FROM shop_orders
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset);

    const orders = rows.map(o => ({
      ...o,
      integrity: verifyOrderHmac(o),
      access_token: computeOrderAccessToken(o.ref)
    }));

    const { count } = db.prepare('SELECT COUNT(*) AS count FROM shop_orders').get();
    res.json({ ok: true, orders, total: count, page, limit });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/shop/admin/orders/:id/status
 */
const ORDER_STATUSES = new Set(['Processing', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled']);

router.put('/admin/orders/:id/status', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const status = stringField(req.body.status, 'Status', 20);
    if (!ORDER_STATUSES.has(status)) throw fail(400, 'Invalid order status.');
    const info = db.prepare(`
      UPDATE shop_orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(status, id);
    if (!info.changes) throw fail(404, 'Order not found.');
    res.json({ ok: true, status });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/shop/admin/orders/:id/confirm-payment
 * Atomically confirm/verify an order payment with duplicate guard, HMAC seal & audit trail.
 */
router.post('/admin/orders/:id/confirm-payment', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const order = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(id);
    if (!order) throw fail(404, 'Order not found.');

    const rawReceipt = req.body.receipt
      ? String(req.body.receipt).trim().toUpperCase()
      : (order.submitted_receipt || (order.payment_method === 'cash' ? `CASH-${order.ref}` : `ADM-${Date.now().toString(36).toUpperCase()}`));

    const paidAmount = req.body.paid_amount !== undefined && req.body.paid_amount !== ''
      ? Number(req.body.paid_amount)
      : order.total;

    const result = fulfillOrderAtomic(db, {
      orderId: order.id,
      receipt: rawReceipt,
      channel: order.payment_channel || (order.payment_method === 'cash' ? 'cash_on_delivery' : 'admin_manual'),
      paymentMethod: order.payment_method || 'mpesa',
      paidAmount,
      verifiedBy: `admin:${req.user.email}`,
      actor: `admin:${req.user.email}`,
      ipAddress: sanitizeClientIp(req),
      note: req.body.note ? String(req.body.note).slice(0, 300) : null,
      allowPartialOverride: Boolean(req.body.allow_partial)
    });

    if (!result.alreadyPaid) {
      dispatchFulfillmentEmails(result.order);
    }

    res.json({
      ok: true,
      alreadyPaid: result.alreadyPaid,
      message: result.alreadyPaid
        ? 'Order was already marked as paid.'
        : 'Payment verified atomically, HMAC sealed & inventory updated.',
      order: {
        ...result.order,
        integrity: verifyOrderHmac(result.order),
        access_token: computeOrderAccessToken(result.order.ref)
      }
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/shop/admin/orders/:id/reject-payment
 * Reject a pending manual M-Pesa submission and log audit trail.
 */
router.post('/admin/orders/:id/reject-payment', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const reason = stringField(req.body.reason || 'Submitted transaction code could not be verified on M-Pesa statement.', 'Reason', 300);
    const order = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(id);
    if (!order) throw fail(404, 'Order not found.');
    if (order.payment_status === 'paid') {
      throw fail(409, 'Cannot reject an order that is already confirmed as paid.');
    }

    const rejectTx = db.transaction(() => {
      db.prepare(`
        UPDATE shop_orders
        SET payment_status = 'failed',
            manual_verification_status = 'rejected',
            verified_by = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(`admin:${req.user.email}`, order.id);

      const updated = syncOrderHmac(order.id);

      recordPaymentTransaction(db, {
        orderId: order.id,
        orderRef: order.ref,
        eventType: 'manual_code_rejected',
        channel: order.payment_channel || 'mpesa_manual',
        externalRef: order.submitted_receipt || null,
        expectedAmount: order.total,
        status: 'rejected',
        actor: `admin:${req.user.email}`,
        ipAddress: sanitizeClientIp(req),
        integrityOk: false,
        integrityNote: reason
      });

      return updated;
    });

    const updated = rejectTx();
    res.json({
      ok: true,
      message: 'Payment verification rejected and recorded in audit ledger.',
      order: {
        ...updated,
        integrity: verifyOrderHmac(updated),
        access_token: computeOrderAccessToken(updated.ref)
      }
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/shop/admin/orders/:id/resend-receipt
 */
router.post('/admin/orders/:id/resend-receipt', requireAdmin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const order = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(id);
    if (!order) throw fail(404, 'Order not found.');

    const mailRes = await sendOrderConfirmationEmail(order);
    res.json({
      ok: true,
      message: mailRes ? 'Receipt email resent successfully.' : 'Email transport skipped or not configured.'
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/shop/admin/integrity-audit
 * Real-time financial integrity scan across shop_orders & payment_transactions.
 */
router.get('/admin/integrity-audit', requireAdmin, (_req, res, next) => {
  try {
    const audit = runPaymentIntegrityAudit(db);
    res.json({ ok: true, ...audit });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/shop/admin/payment-ledger
 * Paginated immutable transaction audit ledger.
 */
router.get('/admin/payment-ledger', requireAdmin, (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const alertsOnly = req.query.alerts_only === '1' || req.query.alerts_only === 'true';
    const orderRef = req.query.order_ref ? String(req.query.order_ref).trim() : '';

    const clauses = [];
    const params = [];
    if (alertsOnly) clauses.push("(integrity_ok = 0 OR status IN ('anomaly', 'rejected'))");
    if (orderRef) {
      clauses.push('order_ref = ?');
      params.push(orderRef);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const entries = db.prepare(`
      SELECT id, order_id, order_ref, event_type, channel, external_ref,
             expected_amount, received_amount, currency, status, actor,
             ip_address, integrity_ok, integrity_note, created_at
      FROM payment_transactions
      ${whereSql}
      ORDER BY id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    const { count } = db.prepare(`SELECT COUNT(*) AS count FROM payment_transactions ${whereSql}`).get(...params);
    res.json({ ok: true, entries, total: count, page, limit });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/shop/admin/orders/:id
 */
router.delete('/admin/orders/:id', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const order = db.prepare('SELECT id, ref, total, payment_status FROM shop_orders WHERE id = ?').get(id);
    if (!order) throw fail(404, 'Order not found.');

    const delTx = db.transaction(() => {
      recordPaymentTransaction(db, {
        orderId: null,
        orderRef: order.ref,
        eventType: 'order_deleted',
        expectedAmount: order.total,
        status: order.payment_status,
        actor: `admin:${req.user.email}`,
        ipAddress: sanitizeClientIp(req),
        integrityNote: `Admin deleted order #${order.id} (${order.ref})`
      });
      db.prepare('DELETE FROM shop_orders WHERE id = ?').run(id);
    });
    delTx();

    res.json({ ok: true, id });
  } catch (err) {
    next(err);
  }
});

// ── Admin: Product / Inventory Management ───────────────────────────

router.get('/admin/products', requireAdmin, (_req, res, next) => {
  try {
    const products = db.prepare(`
      SELECT id, name, description, category, price, stock, sku, image_url, status, created_at, updated_at
      FROM shop_products ORDER BY created_at DESC
    `).all();
    const totalActive = products.filter(p => p.status === 'active').length;
    const outOfStock = products.filter(p => p.stock === 0 && p.status === 'active').length;
    const lowStock = products.filter(p => p.stock > 0 && p.stock <= 5 && p.status === 'active').length;
    res.json({ ok: true, products, stats: { total: products.length, totalActive, outOfStock, lowStock } });
  } catch (err) { next(err); }
});

router.post('/admin/products', requireAdmin, (req, res, next) => {
  try {
    const name = stringField(req.body.name, 'Name', 200);
    const description = (req.body.description || '').slice(0, 2000);
    const category = (req.body.category || 'General').slice(0, 100);
    const price = Number(req.body.price);
    const stock = Number(req.body.stock ?? 0);
    const sku = (req.body.sku || '').slice(0, 100) || null;
    const image_url = (req.body.image_url || '').slice(0, 500);

    if (!name || name.length < 2) throw fail(400, 'Product name must be at least 2 characters.');
    if (!Number.isInteger(price) || price < 0) throw fail(400, 'Price must be a non-negative integer (KES).');
    if (!Number.isInteger(stock) || stock < 0) throw fail(400, 'Stock must be a non-negative integer.');

    const info = db.prepare(`
      INSERT INTO shop_products (name, description, category, price, stock, sku, image_url)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(name, description, category, price, stock, sku, image_url);

    const product = db.prepare('SELECT * FROM shop_products WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json({ ok: true, product });
  } catch (err) { next(err); }
});

router.put('/admin/products/:id', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM shop_products WHERE id = ?').get(id);
    if (!existing) throw fail(404, 'Product not found.');

    const name = req.body.name !== undefined ? stringField(req.body.name, 'Name', 200) : existing.name;
    const description = req.body.description !== undefined ? String(req.body.description).slice(0, 2000) : existing.description;
    const category = req.body.category !== undefined ? String(req.body.category).slice(0, 100) : existing.category;
    const price = req.body.price !== undefined ? Number(req.body.price) : existing.price;
    const stock = req.body.stock !== undefined ? Number(req.body.stock) : existing.stock;
    const sku = req.body.sku !== undefined ? (String(req.body.sku).slice(0, 100) || null) : existing.sku;
    const image_url = req.body.image_url !== undefined ? String(req.body.image_url).slice(0, 500) : existing.image_url;
    const status = req.body.status !== undefined ? String(req.body.status) : existing.status;

    if (!Number.isInteger(price) || price < 0) throw fail(400, 'Price must be a non-negative integer (KES).');
    if (!Number.isInteger(stock) || stock < 0) throw fail(400, 'Stock must be a non-negative integer.');
    if (!['active', 'archived'].includes(status)) throw fail(400, 'Invalid status.');

    db.prepare(`
      UPDATE shop_products SET name=?, description=?, category=?, price=?, stock=?, sku=?, image_url=?, status=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(name, description, category, price, stock, sku, image_url, status, id);

    const product = db.prepare('SELECT * FROM shop_products WHERE id = ?').get(id);
    res.json({ ok: true, product });
  } catch (err) { next(err); }
});

router.delete('/admin/products/:id', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const info = db.prepare('DELETE FROM shop_products WHERE id = ?').run(id);
    if (!info.changes) throw fail(404, 'Product not found.');
    res.json({ ok: true, id });
  } catch (err) { next(err); }
});

router.post('/admin/products/sync-defaults', requireAdmin, (_req, res, next) => {
  try {
    const insertStmt = db.prepare(`
      INSERT INTO shop_products (name, category, price, stock, sku, image_url, description, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
      ON CONFLICT(sku) DO UPDATE SET
        name = excluded.name,
        category = excluded.category,
        price = excluded.price,
        stock = excluded.stock,
        image_url = excluded.image_url,
        description = excluded.description,
        status = 'active',
        updated_at = CURRENT_TIMESTAMP
    `);
    const syncTx = db.transaction((items) => {
      for (const item of items) {
        insertStmt.run(
          item.name, item.category, item.price, item.stock, item.sku, item.image_url, item.description
        );
      }
    });
    syncTx(INITIAL_PRODUCTS);
    res.json({ ok: true, message: `Synced ${INITIAL_PRODUCTS.length} store catalogue items.` });
  } catch (err) { next(err); }
});

module.exports = router;
