/**
 * Payment Integrity & Financial Audit Utilities
 *
 * Provides:
 *  - Schema initialization & idempotent migrations for payment columns and ledger
 *  - Server-authoritative catalogue pricing, delivery fee & stock validation
 *  - HMAC-SHA256 receipt integrity seals & per-order access tokens
 *  - Atomic, idempotent order fulfillment & stock decrement (prevents double-spend/race)
 *  - Duplicate receipt guard & immutable append-only `payment_transactions` ledger
 *  - Real-time financial integrity audit scanner for Admin Dashboard
 */
const crypto = require('node:crypto');
const { fail } = require('./validation');

const SENSITIVE_KEY_RE = /(pass|secret|pin|cvv|pan|card_?num|token|auth)/i;
const DUMMY_RECEIPT_RE = /^(.)\1{4,}$/; // e.g. AAAAAAAA, 00000000

/**
 * Resolve the HMAC signing key for receipt seals and order access tokens.
 */
function getIntegritySecret() {
  const secret = process.env.PAYMENT_INTEGRITY_SECRET || process.env.SESSION_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.warn('⚠ PAYMENT_INTEGRITY_SECRET / SESSION_SECRET not set; using fallback key.');
    }
    return 'logic-tech-dev-payment-integrity-key';
  }
  return secret;
}

/**
 * Compute HMAC-SHA256 hex digest over canonical order financial fields.
 */
function computeOrderHmac(order) {
  const canonical = [
    String(order.ref || ''),
    Number(order.subtotal || 0),
    Number(order.delivery || 0),
    Number(order.total || 0),
    String(order.payment_method || ''),
    String(order.payment_status || ''),
    String(order.mpesa_receipt || ''),
    order.paid_amount === null || order.paid_amount === undefined ? '' : Number(order.paid_amount)
  ].join('|');

  return crypto
    .createHmac('sha256', getIntegritySecret())
    .update(canonical)
    .digest('hex');
}

/**
 * Verify an order's stored HMAC seal using timing-safe comparison.
 */
function verifyOrderHmac(order) {
  if (!order || !order.receipt_hash) {
    return { valid: false, reason: 'Missing HMAC signature' };
  }
  const expected = computeOrderHmac(order);
  const actualBuf = Buffer.from(String(order.receipt_hash), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'HMAC digest length mismatch' };
  }
  const matches = crypto.timingSafeEqual(actualBuf, expectedBuf);
  return matches
    ? { valid: true }
    : { valid: false, reason: 'Order financial fields modified outside verified flow' };
}

/**
 * Derive an unforgeable per-order access token for guest polling and receipt viewing.
 */
function computeOrderAccessToken(orderRef) {
  return crypto
    .createHmac('sha256', getIntegritySecret())
    .update(`order-access:${String(orderRef || '').trim()}`)
    .digest('base64url')
    .slice(0, 32);
}

/**
 * Constant-time verification of an order access token.
 */
function verifyOrderAccessToken(orderRef, token) {
  if (!orderRef || typeof token !== 'string' || !token) return false;
  const expected = computeOrderAccessToken(orderRef);
  const a = Buffer.from(token.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Extract normalized client IP address from request.
 */
function sanitizeClientIp(req) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return String(req?.socket?.remoteAddress || '').slice(0, 64) || null;
}

/**
 * Deeply scrub sensitive payment/auth fields before persisting raw gateway payloads.
 */
function redactPayload(value, depth = 0) {
  if (value === null || value === undefined || depth > 5) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map(v => redactPayload(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactPayload(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Ensure payment integrity columns, immutable ledger table, indexes, and backfills exist.
 */
function ensureShopPaymentSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_transactions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id        INTEGER REFERENCES shop_orders(id) ON DELETE SET NULL,
      order_ref       TEXT NOT NULL,
      event_type      TEXT NOT NULL,
      channel         TEXT NOT NULL DEFAULT '',
      external_ref    TEXT DEFAULT NULL,
      expected_amount INTEGER NOT NULL DEFAULT 0,
      received_amount INTEGER DEFAULT NULL,
      currency        TEXT NOT NULL DEFAULT 'KES',
      status          TEXT NOT NULL,
      actor           TEXT NOT NULL DEFAULT 'system',
      ip_address      TEXT DEFAULT NULL,
      integrity_ok    INTEGER NOT NULL DEFAULT 1,
      integrity_note  TEXT DEFAULT NULL,
      raw_payload     TEXT DEFAULT NULL,
      created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_pay_tx_order_ref ON payment_transactions(order_ref);
    CREATE INDEX IF NOT EXISTS idx_pay_tx_ext_ref   ON payment_transactions(external_ref);
    CREATE INDEX IF NOT EXISTS idx_pay_tx_status    ON payment_transactions(status, integrity_ok);
  `);

  const cols = db.prepare('PRAGMA table_info(shop_orders)').all().map(c => c.name);
  const migrations = [
    ['payment_channel', "TEXT NOT NULL DEFAULT ''"],
    ['paid_amount', 'INTEGER DEFAULT NULL'],
    ['verified_at', 'TEXT DEFAULT NULL'],
    ['verified_by', 'TEXT DEFAULT NULL'],
    ['receipt_hash', 'TEXT DEFAULT NULL'],
    ['submitted_receipt', 'TEXT DEFAULT NULL'],
    ['manual_verification_status', 'TEXT DEFAULT NULL']
  ];
  for (const [col, def] of migrations) {
    if (!cols.includes(col)) {
      db.exec(`ALTER TABLE shop_orders ADD COLUMN ${col} ${def}`);
    }
  }

  // Normalize historical payment_method mutations and backfill integrity metadata idempotently
  const normalizeTx = db.transaction(() => {
    const orders = db.prepare('SELECT * FROM shop_orders').all();
    const hasUpdatedAt = cols.includes('updated_at');
    const verifiedAtExpr = hasUpdatedAt
      ? 'COALESCE(verified_at, updated_at, created_at)'
      : 'COALESCE(verified_at, created_at)';

    const updateMethodStmt = db.prepare(`
      UPDATE shop_orders
      SET payment_method = ?,
          payment_channel = CASE WHEN payment_channel = '' THEN ? ELSE payment_channel END
      WHERE id = ?
    `);
    const backfillPaidStmt = db.prepare(`
      UPDATE shop_orders
      SET paid_amount = COALESCE(paid_amount, total),
          verified_at = ${verifiedAtExpr},
          verified_by = COALESCE(verified_by, 'legacy_migrated')
      WHERE id = ?
    `);
    const updateHashStmt = db.prepare('UPDATE shop_orders SET receipt_hash = ? WHERE id = ?');

    for (const o of orders) {
      let method = String(o.payment_method || 'mpesa').toLowerCase();
      let channel = String(o.payment_channel || '');
      const receiptStr = String(o.mpesa_receipt || '');

      if (method.startsWith('mpesa_')) {
        if (!channel) channel = method;
        method = 'mpesa';
        updateMethodStmt.run(method, channel, o.id);
      } else if (method.startsWith('card_') || method === 'flutterwave') {
        if (!channel) channel = method;
        method = 'card';
        updateMethodStmt.run(method, channel, o.id);
      } else if (method === 'admin_manual') {
        if (!channel) channel = 'admin_manual';
        method = receiptStr.startsWith('CASH') ? 'cash' : 'mpesa';
        updateMethodStmt.run(method, channel, o.id);
      }

      if (o.payment_status === 'paid' && (o.paid_amount === null || o.paid_amount === undefined || !o.verified_by)) {
        backfillPaidStmt.run(o.id);
      }

      const fresh = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(o.id);
      if (fresh && !fresh.receipt_hash) {
        updateHashStmt.run(computeOrderHmac(fresh), fresh.id);
      }
    }
  });
  normalizeTx();

  // Enforce uniqueness on external non-cash receipts on paid orders
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_orders_unique_ext_receipt
      ON shop_orders(mpesa_receipt)
      WHERE mpesa_receipt IS NOT NULL AND mpesa_receipt != '' AND payment_status = 'paid' AND payment_method != 'cash'
    `);
  } catch (err) {
    console.warn('Could not create unique paid receipt index (legacy duplicate may exist):', err.message);
  }
}

/**
 * Append an immutable event to the payment_transactions audit ledger.
 */
function recordPaymentTransaction(db, {
  orderId = null,
  orderRef,
  eventType,
  channel = '',
  externalRef = null,
  expectedAmount = 0,
  receivedAmount = null,
  currency = 'KES',
  status,
  actor = 'system',
  ipAddress = null,
  integrityOk = true,
  integrityNote = null,
  rawPayload = null
}) {
  const safePayload = rawPayload !== null && rawPayload !== undefined
    ? JSON.stringify(redactPayload(rawPayload)).slice(0, 8000)
    : null;

  db.prepare(`
    INSERT INTO payment_transactions (
      order_id, order_ref, event_type, channel, external_ref,
      expected_amount, received_amount, currency, status, actor,
      ip_address, integrity_ok, integrity_note, raw_payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    orderId,
    String(orderRef || 'UNASSIGNED'),
    String(eventType),
    String(channel || ''),
    externalRef ? String(externalRef).trim().slice(0, 120) : null,
    Number(expectedAmount || 0),
    receivedAmount === null || receivedAmount === undefined ? null : Number(receivedAmount),
    String(currency || 'KES').toUpperCase(),
    String(status),
    String(actor || 'system').slice(0, 120),
    ipAddress ? String(ipAddress).slice(0, 64) : null,
    integrityOk ? 1 : 0,
    integrityNote ? String(integrityNote).slice(0, 500) : null,
    safePayload
  );
}

/**
 * Compute authoritative catalogue prices, stock checks, delivery fee, and totals.
 * Never trusts client-supplied unit prices or totals.
 */
function computeCanonicalOrder(db, body) {
  const rawItems = body.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw fail(400, 'Cart is empty.');
  if (rawItems.length > 50) throw fail(400, 'Too many items in cart.');

  // Merge duplicate product IDs in cart so stock validation cannot be bypassed by splitting rows
  const qtyByProductId = new Map();
  const clientPrices = new Map();

  for (const rawItem of rawItems) {
    const id = Number(rawItem?.id);
    const qty = Number(rawItem?.qty);
    if (!Number.isInteger(id) || id < 1) throw fail(400, 'Invalid item ID.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) throw fail(400, 'Invalid item quantity.');
    qtyByProductId.set(id, (qtyByProductId.get(id) || 0) + qty);
    if (rawItem.price !== undefined) {
      clientPrices.set(id, Number(rawItem.price));
    }
  }

  const productStmt = db.prepare(
    'SELECT id, name, sku, price, stock, status FROM shop_products WHERE id = ?'
  );

  const canonicalItems = [];
  let canonicalSubtotal = 0;
  const tamperingReasons = [];

  for (const [id, qty] of qtyByProductId.entries()) {
    const product = productStmt.get(id);
    if (!product || product.status !== 'active') {
      throw fail(400, `Product #${id} is no longer available in the catalogue.`);
    }
    if (product.stock < qty) {
      throw fail(409, `Insufficient stock for ${product.name} (${product.stock} available, ${qty} requested).`);
    }
    if (!Number.isInteger(product.price) || product.price <= 0) {
      throw fail(500, `Invalid catalogue pricing configured for ${product.name}.`);
    }

    if (clientPrices.has(id) && clientPrices.get(id) !== product.price) {
      tamperingReasons.push(
        `Item #${id} (${product.name}) client price ${clientPrices.get(id)} != DB price ${product.price}`
      );
    }

    canonicalItems.push({
      id: product.id,
      sku: product.sku || `LT-ITM-${product.id}`,
      name: product.name,
      price: product.price,
      qty
    });
    canonicalSubtotal += product.price * qty;
  }

  // Canonical delivery rule: >= KES 10,000 unlocks free concierge delivery
  const zone = typeof body.delivery_zone === 'string' ? body.delivery_zone.trim().toLowerCase() : '';
  const requestedDelivery = body.delivery !== undefined ? Number(body.delivery) : undefined;
  const expectedStandardFee = body.county === 'Nairobi' ? 300 : 500;

  let canonicalDelivery;
  if (canonicalSubtotal >= 10000) {
    canonicalDelivery = (zone === 'nairobi') ? 300 : (zone === 'county' ? 500 : 0);
  } else {
    if (requestedDelivery === 0 || zone === 'free') {
      tamperingReasons.push(`Free delivery requested below KES 10,000 threshold (subtotal=${canonicalSubtotal})`);
    }
    if (requestedDelivery === 300 || requestedDelivery === 500) {
      if (body.county !== 'Nairobi' && requestedDelivery === 300) {
        tamperingReasons.push(`Nairobi delivery fee (300) submitted for county ${body.county}`);
        canonicalDelivery = 500;
      } else {
        canonicalDelivery = requestedDelivery;
      }
    } else {
      canonicalDelivery = expectedStandardFee;
    }
  }

  const canonicalTotal = canonicalSubtotal + canonicalDelivery;

  if (body.subtotal !== undefined && Number(body.subtotal) !== canonicalSubtotal) {
    tamperingReasons.push(`Client subtotal ${body.subtotal} != canonical ${canonicalSubtotal}`);
  }
  if (body.total !== undefined && Number(body.total) !== canonicalTotal) {
    tamperingReasons.push(`Client total ${body.total} != canonical ${canonicalTotal}`);
  }
  if (body.delivery !== undefined && Number(body.delivery) !== canonicalDelivery && canonicalSubtotal < 10000) {
    tamperingReasons.push(`Client delivery ${body.delivery} != canonical ${canonicalDelivery}`);
  }

  return {
    items: canonicalItems,
    subtotal: canonicalSubtotal,
    delivery: canonicalDelivery,
    total: canonicalTotal,
    tamperingDetected: tamperingReasons.length > 0,
    tamperingNote: tamperingReasons.join('; ')
  };
}

/**
 * Check whether an external transaction/receipt code has already been used on another order.
 */
function findDuplicateExternalReceipt(db, receiptCode, excludeOrderId = -1) {
  if (!receiptCode) return null;
  const code = String(receiptCode).trim().toUpperCase();
  if (!code) return null;

  const paidOrderConflict = db.prepare(`
    SELECT id, ref, payment_status, payment_method
    FROM shop_orders
    WHERE UPPER(mpesa_receipt) = ? AND id != ? AND payment_status = 'paid' AND payment_method != 'cash'
    LIMIT 1
  `).get(code, excludeOrderId);
  if (paidOrderConflict) return { source: 'paid_order', order: paidOrderConflict };

  const pendingReviewConflict = db.prepare(`
    SELECT id, ref, payment_status, payment_method
    FROM shop_orders
    WHERE UPPER(submitted_receipt) = ? AND id != ? AND manual_verification_status = 'pending_review'
    LIMIT 1
  `).get(code, excludeOrderId);
  if (pendingReviewConflict) return { source: 'pending_review', order: pendingReviewConflict };

  return null;
}

/**
 * Validate format and plausibility of a manual M-Pesa transaction code.
 */
function validateMpesaCodeFormat(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9]{8,15}$/.test(code) || DUMMY_RECEIPT_RE.test(code)) {
    throw fail(400, 'Enter a valid M-Pesa transaction code (e.g. QK84ND92KL).');
  }
  return code;
}

/**
 * Atomically fulfill order payment, decrement inventory stock once, compute HMAC seal,
 * and append verified transaction to the ledger. Runs completely synchronously inside SQLite TX.
 */
function fulfillOrderAtomic(db, {
  orderId,
  receipt = null,
  channel = 'mpesa_stk',
  paymentMethod = null,
  paidAmount = null,
  verifiedBy = 'system',
  ipAddress = null,
  actor = 'system',
  note = null,
  rawPayload = null,
  allowPartialOverride = false
}) {
  const tx = db.transaction(() => {
    const order = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(orderId);
    if (!order) throw fail(404, 'Order not found.');

    if (order.payment_status === 'paid') {
      return { alreadyPaid: true, order };
    }

    const effectivePaidAmount = (paidAmount !== null && paidAmount !== undefined)
      ? Math.round(Number(paidAmount))
      : Number(order.total);

    if (!Number.isFinite(effectivePaidAmount) || effectivePaidAmount < 1) {
      throw fail(400, 'Invalid verified payment amount.');
    }

    if (!allowPartialOverride && effectivePaidAmount < Number(order.total)) {
      return {
        blocked: true,
        errorStatus: 400,
        errorMessage: `Verified payment amount (KES ${effectivePaidAmount}) is less than order total (KES ${order.total}).`,
        alert: {
          orderId: order.id,
          orderRef: order.ref,
          eventType: 'integrity_alert',
          channel,
          externalRef: receipt,
          expectedAmount: order.total,
          receivedAmount: effectivePaidAmount,
          status: 'anomaly',
          actor,
          ipAddress,
          integrityOk: false,
          integrityNote: `Underpayment blocked: received KES ${effectivePaidAmount}, expected KES ${order.total}`,
          rawPayload
        }
      };
    }

    const effectiveMethod = paymentMethod || order.payment_method || 'mpesa';
    const cleanReceipt = receipt ? String(receipt).trim().toUpperCase() : null;
    if (cleanReceipt && effectiveMethod !== 'cash') {
      const dup = findDuplicateExternalReceipt(db, cleanReceipt, order.id);
      if (dup && dup.source === 'paid_order') {
        return {
          blocked: true,
          errorStatus: 409,
          errorMessage: `Transaction code ${cleanReceipt} is already used on order ${dup.order.ref}.`,
          alert: {
            orderId: order.id,
            orderRef: order.ref,
            eventType: 'integrity_alert',
            channel,
            externalRef: cleanReceipt,
            expectedAmount: order.total,
            receivedAmount: effectivePaidAmount,
            status: 'anomaly',
            actor,
            ipAddress,
            integrityOk: false,
            integrityNote: `Duplicate receipt reuse attempt (${cleanReceipt} already bound to ${dup.order.ref})`,
            rawPayload
          }
        };
      }
    }

    const finalReceipt = cleanReceipt || order.mpesa_receipt || (
      effectiveMethod === 'cash' ? `CASH-${order.ref}` : null
    );

    const candidateForHash = {
      ...order,
      payment_method: effectiveMethod,
      payment_status: 'paid',
      mpesa_receipt: finalReceipt,
      paid_amount: effectivePaidAmount
    };
    const receiptHash = computeOrderHmac(candidateForHash);

    const info = db.prepare(`
      UPDATE shop_orders
      SET payment_status = 'paid',
          payment_method = ?,
          mpesa_receipt = ?,
          payment_channel = CASE WHEN ? != '' THEN ? ELSE payment_channel END,
          paid_amount = ?,
          verified_at = CURRENT_TIMESTAMP,
          verified_by = ?,
          manual_verification_status = CASE
            WHEN manual_verification_status = 'pending_review' THEN 'approved'
            ELSE manual_verification_status
          END,
          receipt_hash = ?,
          status = CASE WHEN status = 'Processing' THEN 'Confirmed' ELSE status END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND payment_status != 'paid'
    `).run(
      effectiveMethod,
      finalReceipt,
      channel || '',
      channel || '',
      effectivePaidAmount,
      String(verifiedBy || 'system').slice(0, 120),
      receiptHash,
      order.id
    );

    if (info.changes === 0) {
      const current = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(order.id);
      return { alreadyPaid: true, order: current };
    }

    // Decrement stock once inside the atomic transaction
    const items = typeof order.items_json === 'string'
      ? JSON.parse(order.items_json || '[]')
      : (order.items || []);

    const updateStockStmt = db.prepare(`
      UPDATE shop_products
      SET stock = MAX(0, stock - ?),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);
    for (const item of items) {
      if (item.id && item.qty) {
        updateStockStmt.run(Number(item.qty), Number(item.id));
      }
    }

    recordPaymentTransaction(db, {
      orderId: order.id,
      orderRef: order.ref,
      eventType: channel === 'admin_manual' || String(verifiedBy).startsWith('admin:')
        ? 'admin_confirmed'
        : 'payment_verified',
      channel,
      externalRef: finalReceipt,
      expectedAmount: order.total,
      receivedAmount: effectivePaidAmount,
      status: 'verified',
      actor,
      ipAddress,
      integrityOk: effectivePaidAmount >= Number(order.total),
      integrityNote: note || (effectivePaidAmount < Number(order.total)
        ? `Admin partial override: KES ${effectivePaidAmount} of KES ${order.total}`
        : null),
      rawPayload
    });

    const updatedOrder = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(order.id);
    return { alreadyPaid: false, order: updatedOrder };
  });

  const outcome = tx();
  if (outcome && outcome.blocked) {
    recordPaymentTransaction(db, outcome.alert);
    throw fail(outcome.errorStatus, outcome.errorMessage);
  }
  return outcome;
}

/**
 * Execute a full financial integrity audit across shop_orders and payment_transactions.
 */
function runPaymentIntegrityAudit(db) {
  const orders = db.prepare('SELECT * FROM shop_orders ORDER BY created_at DESC').all();
  const issues = [];
  const receiptToRefs = new Map();
  let verifiedRevenueKes = 0;
  let paidOrders = 0;
  let pendingReviewCount = 0;
  let staleProcessingCount = 0;
  const nowMs = Date.now();

  for (const o of orders) {
    if (Number(o.subtotal) + Number(o.delivery) !== Number(o.total)) {
      issues.push({
        severity: 'critical',
        code: 'TOTAL_MATH_MISMATCH',
        orderRef: o.ref,
        detail: `Subtotal (${o.subtotal}) + delivery (${o.delivery}) != total (${o.total}).`
      });
    }

    try {
      const items = JSON.parse(o.items_json || '[]');
      const itemsSum = items.reduce((s, it) => s + (Number(it.price || 0) * Number(it.qty || 0)), 0);
      if (itemsSum !== Number(o.subtotal)) {
        issues.push({
          severity: 'critical',
          code: 'LINE_ITEMS_MISMATCH',
          orderRef: o.ref,
          detail: `Line items sum (${itemsSum}) != order subtotal (${o.subtotal}).`
        });
      }
    } catch (_e) {
      issues.push({
        severity: 'critical',
        code: 'CORRUPT_ITEMS_JSON',
        orderRef: o.ref,
        detail: 'Order items_json is not valid JSON.'
      });
    }

    if (o.payment_status === 'paid') {
      paidOrders++;
      verifiedRevenueKes += Number(o.paid_amount ?? o.total ?? 0);

      if (o.paid_amount === null || o.paid_amount === undefined || Number(o.paid_amount) < Number(o.total)) {
        issues.push({
          severity: 'critical',
          code: 'UNDERPAID_OR_UNVERIFIED_AMOUNT',
          orderRef: o.ref,
          detail: `Order marked paid with paid_amount=${o.paid_amount} vs expected total=${o.total}.`
        });
      }

      if (o.payment_method !== 'cash' && !o.mpesa_receipt) {
        issues.push({
          severity: 'warning',
          code: 'MISSING_RECEIPT_ON_PAID',
          orderRef: o.ref,
          detail: `Paid ${o.payment_method} order has no external transaction receipt.`
        });
      }

      if (o.mpesa_receipt && o.payment_method !== 'cash') {
        const key = String(o.mpesa_receipt).trim().toUpperCase();
        const refs = receiptToRefs.get(key) || [];
        refs.push(o.ref);
        receiptToRefs.set(key, refs);
      }

      const hmacCheck = verifyOrderHmac(o);
      if (!hmacCheck.valid) {
        issues.push({
          severity: 'critical',
          code: 'HMAC_INVALID',
          orderRef: o.ref,
          detail: hmacCheck.reason || 'HMAC receipt signature check failed.'
        });
      }
    }

    if (o.manual_verification_status === 'pending_review') {
      pendingReviewCount++;
      issues.push({
        severity: 'warning',
        code: 'MANUAL_REVIEW_PENDING',
        orderRef: o.ref,
        detail: `Submitted M-Pesa code ${o.submitted_receipt || '—'} awaiting finance verification.`
      });
    }

    if (o.payment_status === 'processing' && o.manual_verification_status !== 'pending_review') {
      const updatedMs = o.updated_at ? Date.parse(o.updated_at.replace(' ', 'T') + 'Z') : 0;
      if (updatedMs && (nowMs - updatedMs) > 15 * 60 * 1000) {
        staleProcessingCount++;
        issues.push({
          severity: 'warning',
          code: 'STALE_PROCESSING',
          orderRef: o.ref,
          detail: `Order stuck in 'processing' for >15 minutes without callback or confirmation.`
        });
      }
    }
  }

  for (const [code, refs] of receiptToRefs.entries()) {
    if (refs.length > 1) {
      issues.push({
        severity: 'critical',
        code: 'DUPLICATE_RECEIPT',
        orderRef: refs.join(', '),
        detail: `Transaction code ${code} appears on ${refs.length} paid orders.`
      });
    }
  }

  const recentAlerts = db.prepare(`
    SELECT id, order_ref, event_type, channel, external_ref, expected_amount, received_amount,
           status, actor, ip_address, integrity_ok, integrity_note, created_at
    FROM payment_transactions
    WHERE integrity_ok = 0 OR status IN ('anomaly', 'rejected')
    ORDER BY id DESC
    LIMIT 25
  `).all();

  const recentLedger = db.prepare(`
    SELECT id, order_ref, event_type, channel, external_ref, expected_amount, received_amount,
           currency, status, actor, ip_address, integrity_ok, integrity_note, created_at
    FROM payment_transactions
    ORDER BY id DESC
    LIMIT 60
  `).all();

  const criticalCount = issues.filter(i => i.severity === 'critical').length;
  const warningCount = issues.filter(i => i.severity === 'warning').length;
  const healthStatus = criticalCount > 0 ? 'critical' : (warningCount > 0 || recentAlerts.length > 0 ? 'warning' : 'healthy');

  return {
    summary: {
      status: healthStatus,
      totalOrders: orders.length,
      paidOrders,
      verifiedRevenueKes,
      pendingReviewCount,
      staleProcessingCount,
      criticalCount,
      warningCount,
      alertCount: recentAlerts.length
    },
    issues,
    recentAlerts,
    recentLedger
  };
}

module.exports = {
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
};
