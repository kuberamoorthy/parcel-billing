/**
 * Shared money, ledger, authorization, settings, UPI QR, and activity helpers.
 */
const QRCode = require('qrcode');

const num = v => Math.max(0, Number(v) || 0);
const r2 = x => Math.round(x * 100) / 100;
const BILL_FEE_RS = Number(process.env.BILL_FEE_RS || 7);

const BOOKING_EARN_CATS = [
  'BOOKING_COMMISSION', 'BOOKING_COMMISSION_CANCEL',
  'BOOKING_PICKUP', 'BOOKING_PICKUP_CANCEL',
  'BOOKING_LOADING', 'BOOKING_LOADING_CANCEL',
];
const DELIVERY_EARN_CATS = [
  'DELIVERY_COMMISSION', 'DELIVERY_COMMISSION_CANCEL',
  'DELIVERY_UNLOADING', 'DELIVERY_UNLOADING_CANCEL',
  'DELIVERY_ODA', 'DELIVERY_ODA_CANCEL',
  'DELIVERY_CHARGE', 'DELIVERY_CHARGE_CANCEL',
];
const ALL_EARN_CATS = [...BOOKING_EARN_CATS, ...DELIVERY_EARN_CATS];

const BOOKING_LEDGER_CATS = [
  'BOOKING_PAID', 'BOOKING_PAID_CANCEL',
  'BOOKING_PAID_UNLOADING_OUT', 'BOOKING_PAID_UNLOADING_CANCEL',
  ...BOOKING_EARN_CATS,
];
const DELIVERY_LEDGER_CATS = [
  'DELIVERY_TOPAY', 'DELIVERY_TOPAY_CANCEL',
  'DELIVERY_PAID_UNLOADING_IN', 'DELIVERY_PAID_UNLOADING_CANCEL',
  'DELIVERY_DEMURRAGE',
  ...DELIVERY_EARN_CATS,
];

const CANCEL_MAP = {
  BOOKING_PAID: 'BOOKING_PAID_CANCEL',
  BOOKING_PAID_UNLOADING_OUT: 'BOOKING_PAID_UNLOADING_CANCEL',
  BOOKING_COMMISSION: 'BOOKING_COMMISSION_CANCEL',
  BOOKING_LOADING: 'BOOKING_LOADING_CANCEL',
  BOOKING_PICKUP: 'BOOKING_PICKUP_CANCEL',
  DELIVERY_TOPAY: 'DELIVERY_TOPAY_CANCEL',
  DELIVERY_PAID_UNLOADING_IN: 'DELIVERY_PAID_UNLOADING_CANCEL',
  DELIVERY_COMMISSION: 'DELIVERY_COMMISSION_CANCEL',
  DELIVERY_UNLOADING: 'DELIVERY_UNLOADING_CANCEL',
  DELIVERY_ODA: 'DELIVERY_ODA_CANCEL',
  DELIVERY_CHARGE: 'DELIVERY_CHARGE_CANCEL',
};

const sumCats = (m, cats) => r2(cats.reduce((s, c) => s + Number(m[c] || 0), 0));

function rowsToMap(rows) {
  const m = {};
  rows.forEach(r => { m[r.category] = Number(r.amt); });
  return m;
}

const isAdmin = u => Boolean(u && u.is_admin);
const isMainBranch = u => Boolean(u && u.role !== 'staff' && (u.is_main_branch || u.branch_code === 'PDY' || u.is_hub));
const isSuperAdmin = isAdmin;
const isHubOrAdmin = u => Boolean(isAdmin(u) || isMainBranch(u));

const auth = (req, res, next) => (req.session.user ? next() : res.redirect('/login'));
const requireAdmin = (req, res, next) => (
  isAdmin(req.session.user) ? next() : res.status(403).render('error', { message: 'Admin access required.' })
);
const requireHubOrAdmin = (req, res, next) => (
  isHubOrAdmin(req.session.user) ? next() : res.status(403).render('error', { message: 'Pondicherry Main HUB or Admin access required.' })
);
const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);

/**
 * Records an entry in activity_logs without failing the main request on error.
 */
async function logActivity(db, { userId = null, branchId = null, action, entityType = null, entityId = null, details = '', ip = '' }) {
  try {
    await db.query(
      `INSERT INTO activity_logs (user_id, branch_id, action, entity_type, entity_id, details, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [userId, branchId, String(action || '').slice(0, 50), entityType, entityId, String(details || '').slice(0, 255), String(ip || '').slice(0, 64)]
    );
  } catch (err) {
    console.error('Activity log error:', err.message);
  }
}

async function insertBranchLedger(conn, { branchId, userId = null, category, amount, parcelId = null, note = '' }) {
  if (!branchId || !Number(amount)) return;
  await conn.query(
    `INSERT INTO ledger_entries (branch_id, user_id, entry_date, category, amount, parcel_id, note)
     VALUES (?, ?, NOW(), ?, ?, ?, ?)`,
    [branchId, userId, category, r2(amount), parcelId, note]
  );
}

async function recordBookingLedger(conn, { parcelId, lr, fromBranchId, toBranchId, userId, paymentType, c, bookingCommPct, unloadingAtDelivery = false }) {
  if (paymentType === 'PAID' && c.net_amount > 0) {
    await insertBranchLedger(conn, {
      branchId: fromBranchId, userId, category: 'BOOKING_PAID', amount: c.net_amount, parcelId, note: lr,
    });
    if (unloadingAtDelivery && c.unloading > 0) {
      await insertBranchLedger(conn, {
        branchId: fromBranchId, userId, category: 'BOOKING_PAID_UNLOADING_OUT', amount: -c.unloading, parcelId, note: lr,
      });
    }
  }
  if (paymentType === 'FREE') return;

  const branchCredits = [
    ['BOOKING_PICKUP', c.door_pickup, fromBranchId, userId],
    ['BOOKING_LOADING', c.loading, fromBranchId, userId],
    ['DELIVERY_UNLOADING', c.unloading, toBranchId, null],
    ['DELIVERY_ODA', c.oda, toBranchId, null],
    ['DELIVERY_CHARGE', c.door_delivery, toBranchId, null],
  ];
  for (const [category, amt, branchId, uid] of branchCredits) {
    if (amt > 0) {
      await insertBranchLedger(conn, { branchId, userId: uid, category, amount: -amt, parcelId, note: lr });
    }
  }
  if (Number(bookingCommPct) > 0 && c.freight > 0) {
    await insertBranchLedger(conn, {
      branchId: fromBranchId,
      userId,
      category: 'BOOKING_COMMISSION',
      amount: -r2(c.freight * bookingCommPct / 100),
      parcelId,
      note: lr,
    });
  }

  const companyCredits = [
    ['DOCUMENT', c.document],
    ['FREIGHT', c.freight],
    ['HANDLING', c.handling],
    ['RISK', c.risk],
    ['GST', c.gst],
    ['ROUND_OFF', c.round_off],
  ];
  for (const [category, amt] of companyCredits) {
    if (Number(amt) !== 0) {
      await conn.query(
        `INSERT INTO company_ledger (entry_date, category, amount, parcel_id, from_branch_id, to_branch_id, note)
         VALUES (NOW(), ?, ?, ?, ?, ?, ?)`,
        [category, r2(amt), parcelId, fromBranchId, toBranchId, lr]
      );
    }
  }
}

/**
 * Completes delivery status transition and records TO_PAY, paid unloading, demurrage, and commission.
 */
async function markParcelDelivered(conn, p, u, { demurrage = 0 } = {}) {
  const dem = r2(num(demurrage));
  await conn.query(
    'UPDATE parcels SET status=?, delivered_at=NOW(), delivered_by=?, demurrage=demurrage+? WHERE id=?',
    ['DELIVERED', Number(u.id), dem, p.id]
  );
  const [[hub]] = await conn.query('SELECT id FROM branches WHERE is_hub=1 ORDER BY id LIMIT 1');
  const collectingBranchId = u.branch_id || (p.transferred_to_hub && hub ? hub.id : p.to_branch_id);

  await conn.query(
    `UPDATE ledger_entries SET user_id=?
     WHERE parcel_id=? AND branch_id=? AND category IN ('DELIVERY_UNLOADING','DELIVERY_ODA','DELIVERY_CHARGE') AND user_id IS NULL`,
    [u.id, p.id, p.to_branch_id]
  );

  const [[br]] = await conn.query('SELECT delivery_commission_pct d FROM branches WHERE id=?', [collectingBranchId]);
  if (p.payment_type === 'TO_PAY' && Number(p.net_amount) > 0) {
    await insertBranchLedger(conn, {
      branchId: collectingBranchId,
      userId: u.id,
      category: 'DELIVERY_TOPAY',
      amount: p.net_amount,
      parcelId: p.id,
      note: p.lr_no,
    });
  }
  if (p.payment_type === 'PAID' && Number(p.unloading_at_delivery) === 1 && Number(p.unloading) > 0) {
    await insertBranchLedger(conn, {
      branchId: collectingBranchId,
      userId: u.id,
      category: 'DELIVERY_PAID_UNLOADING_IN',
      amount: p.unloading,
      parcelId: p.id,
      note: p.lr_no,
    });
  }
  if (dem > 0) {
    await insertBranchLedger(conn, {
      branchId: collectingBranchId,
      userId: u.id,
      category: 'DELIVERY_DEMURRAGE',
      amount: dem,
      parcelId: p.id,
      note: p.lr_no,
    });
  }
  if (p.payment_type !== 'FREE' && br && Number(br.d) > 0 && Number(p.freight) > 0) {
    await insertBranchLedger(conn, {
      branchId: collectingBranchId,
      userId: u.id,
      category: 'DELIVERY_COMMISSION',
      amount: -r2(p.freight * br.d / 100),
      parcelId: p.id,
      note: p.lr_no,
    });
  }
}

/**
 * Cancels a parcel and posts exact reversing branch and company ledger entries.
 */
async function cancelParcelLedger(conn, p, u, reason) {
  await conn.query(
    'UPDATE parcels SET status=?, cancelled_at=NOW(), cancelled_by=?, cancel_reason=? WHERE id=?',
    ['CANCELLED', Number(u.id), String(reason || 'Cancelled').slice(0, 255), p.id]
  );
  const [rows] = await conn.query('SELECT branch_id, category, amount FROM ledger_entries WHERE parcel_id=?', [p.id]);
  for (const row of rows) {
    const revCat = CANCEL_MAP[row.category];
    if (revCat && Number(row.amount) !== 0) {
      await insertBranchLedger(conn, {
        branchId: row.branch_id,
        userId: u.id,
        category: revCat,
        amount: -Number(row.amount),
        parcelId: p.id,
        note: p.lr_no + ' (Cancelled)',
      });
    }
  }
  const [compRows] = await conn.query(
    'SELECT category, amount, from_branch_id, to_branch_id FROM company_ledger WHERE parcel_id=?',
    [p.id]
  );
  for (const cr of compRows) {
    if (Number(cr.amount) !== 0) {
      await conn.query(
        `INSERT INTO company_ledger (entry_date, category, amount, parcel_id, from_branch_id, to_branch_id, note)
         VALUES (NOW(), ?, ?, ?, ?, ?, ?)`,
        [cr.category, -r2(Number(cr.amount)), p.id, cr.from_branch_id, cr.to_branch_id, p.lr_no + ' (Cancelled)']
      );
    }
  }
}

function normalizeItems(raw) {
  return Object.values(raw || {}).map(i => {
    const priceBased = i.price_based === 'Weight' ? 'Weight' : 'Quantity';
    const qty = Math.max(1, parseInt(i.qty, 10) || 1);
    const weight = num(i.weight);
    const unit = num(i.unit_price);
    return {
      price_based: priceBased,
      article: String(i.article || '').slice(0, 100),
      description: String(i.description || '').slice(0, 255),
      item_value: num(i.item_value),
      weight, qty, unit_price: unit,
      freight_amount: r2((priceBased === 'Weight' ? weight : qty) * unit),
    };
  }).filter(i => i.article || i.freight_amount > 0);
}

const CHARGE_DEFAULTS = {
  loading_on: 1, loading_pct: 7,
  unloading_on: 1, unloading_pct: 5,
  handling_on: 0, handling_pct: 20,
  document_on: 1, document_amount: 50,
  risk_on: 1, risk_pct: Number(process.env.RISK_PERCENT || 0.05),
  oda_on: 1, oda_pct: 0,
  door_pickup_on: 1,
  door_delivery_on: 1, door_delivery_pct: 0,
  gst_pct: Number(process.env.GST_PERCENT || 0),
};

let chargeCache = null;
let chargeCacheAt = 0;
function invalidateChargeCache() { chargeCache = null; chargeCacheAt = 0; }

/** Charge ON/OFF switches and rates. Only the Main Hub (or admin) can change them. */
async function getChargeConfig(db) {
  if (chargeCache && Date.now() - chargeCacheAt < 10000) return chargeCache;
  await ensureExtendedTables(db);
  const [rows] = await db.query("SELECT skey, svalue FROM settings WHERE skey LIKE 'chg\\_%'");
  const cfg = { ...CHARGE_DEFAULTS };
  rows.forEach(r => {
    const k = String(r.skey).slice(4);
    if (k in CHARGE_DEFAULTS && r.svalue !== null && r.svalue !== '' && Number.isFinite(Number(r.svalue))) cfg[k] = Number(r.svalue);
  });
  chargeCache = cfg;
  chargeCacheAt = Date.now();
  return cfg;
}

async function saveChargeConfig(db, body, userId) {
  await ensureExtendedTables(db);
  const clampPct = v => Math.min(100, Math.max(0, r2(num(v))));
  const next = {
    loading_on: body.loading_on ? 1 : 0, loading_pct: clampPct(body.loading_pct),
    unloading_on: body.unloading_on ? 1 : 0, unloading_pct: clampPct(body.unloading_pct),
    handling_on: body.handling_on ? 1 : 0, handling_pct: clampPct(body.handling_pct),
    document_on: body.document_on ? 1 : 0, document_amount: Math.min(100000, r2(num(body.document_amount))),
    risk_on: body.risk_on ? 1 : 0, risk_pct: Math.min(100, Math.round(num(body.risk_pct) * 1000) / 1000),
    oda_on: body.oda_on ? 1 : 0, oda_pct: clampPct(body.oda_pct),
    door_pickup_on: body.door_pickup_on ? 1 : 0,
    door_delivery_on: body.door_delivery_on ? 1 : 0, door_delivery_pct: clampPct(body.door_delivery_pct),
    gst_pct: clampPct(body.gst_pct),
  };
  for (const [k, v] of Object.entries(next)) {
    await db.query(
      'INSERT INTO settings (skey, svalue, updated_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE svalue = VALUES(svalue), updated_by = VALUES(updated_by)',
      ['chg_' + k, String(v), userId]
    );
  }
  invalidateChargeCache();
  return next;
}

/**
 * Bill calculation. Loading, unloading and handling are a percentage of freight
 * (freight = quantity x unit price of every item). Document is a fixed amount.
 * A charge that the Main Hub switched OFF is never added.
 */
function calcBill(b, items, { gstPct = 0, cfg = CHARGE_DEFAULTS } = {}) {
  const freight = r2(items.reduce((s, i) => s + i.freight_amount, 0));
  const itemValue = items.reduce((s, i) => s + i.item_value, 0);
  const on = k => Number(cfg[k]) === 1;
  const effGst = cfg.gst_pct !== undefined ? num(cfg.gst_pct) : num(gstPct);
  const deliveryMode = b.delivery_mode === 'DOOR' ? 'DOOR' : 'GODOWN';
  const hasItems = freight > 0 || items.length > 0;
  const ddManual = b.door_delivery !== undefined && b.door_delivery !== '' ? num(b.door_delivery) : null;
  const odaManual = b.oda !== undefined && b.oda !== '' ? num(b.oda) : null;
  const c = {
    freight,
    loading: on('loading_on') ? r2(freight * num(cfg.loading_pct) / 100) : 0,
    unloading: on('unloading_on') ? r2(freight * num(cfg.unloading_pct) / 100) : 0,
    handling: on('handling_on') ? r2(freight * num(cfg.handling_pct) / 100) : 0,
    oda: on('oda_on') ? (num(cfg.oda_pct) > 0 && odaManual === null ? r2(freight * num(cfg.oda_pct) / 100) : r2(odaManual || 0)) : 0,
    document: on('document_on') && hasItems ? r2(num(cfg.document_amount)) : 0,
    risk: on('risk_on') && b.risk_cover ? r2(itemValue * num(cfg.risk_pct) / 100) : 0,
    door_pickup: on('door_pickup_on') ? r2(num(b.door_pickup)) : 0,
    door_delivery: on('door_delivery_on') && deliveryMode === 'DOOR'
      ? (num(cfg.door_delivery_pct) > 0 && ddManual === null ? r2(freight * num(cfg.door_delivery_pct) / 100) : r2(ddManual || 0))
      : 0,
  };
  const sub = r2(Object.values(c).reduce((s, v) => s + v, 0));
  const gst = r2(sub * effGst / 100);
  const net = Math.round(sub + gst);
  c.sub_total = sub; c.gst = gst; c.net_amount = net; c.round_off = r2(net - (sub + gst));
  if (b.payment_type === 'FREE') Object.keys(c).forEach(k => { c[k] = 0; });
  return c;
}

/** Reads one uploaded supporting file sent as a data URL. Returns null if it is not safe. */
function parseAttachmentDataUrl(raw, maxBytes = 1572864) {
  const m = /^data:(image\/png|image\/jpeg|image\/webp|application\/pdf);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(String(raw || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > maxBytes) return null;
  const head = buf.subarray(0, 12);
  const ok = (m[1] === 'image/png' && head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])))
    || (m[1] === 'image/jpeg' && head[0] === 0xff && head[1] === 0xd8)
    || (m[1] === 'image/webp' && head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP')
    || (m[1] === 'application/pdf' && head.subarray(0, 4).toString() === '%PDF');
  return ok ? { mime: m[1], buffer: buf } : null;
}

/**
 * Converts a non-negative integer rupee amount into Indian English words for invoices.
 */
function rupeesInWords(amount) {
  const n = Math.round(Math.max(0, Number(amount) || 0));
  if (n === 0) return 'Zero Rupees Only';
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
    'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = x => (x < 20 ? ones[x] : `${tens[Math.floor(x / 10)]}${x % 10 ? ' ' + ones[x % 10] : ''}`);
  const parts = [];
  const crore = Math.floor(n / 10000000);
  const lakh = Math.floor((n % 10000000) / 100000);
  const thousand = Math.floor((n % 100000) / 1000);
  const hundred = Math.floor((n % 1000) / 100);
  const rem = n % 100;
  if (crore) parts.push(`${two(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (hundred) parts.push(`${ones[hundred]} Hundred`);
  if (rem) parts.push((parts.length ? 'and ' : '') + two(rem));
  return `${parts.join(' ')} Rupees Only`;
}

let extTablesPromise = null;
/**
 * Idempotently ensures settings and head_office_payments tables exist on cold start.
 */
async function ensureExtendedTables(db) {
  if (!extTablesPromise) {
    extTablesPromise = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS settings (
          skey VARCHAR(64) PRIMARY KEY,
          svalue TEXT NULL,
          updated_by INT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS head_office_payments (
          id INT AUTO_INCREMENT PRIMARY KEY,
          branch_id INT NOT NULL,
          submitted_by INT NOT NULL,
          amount DECIMAL(12,2) NOT NULL,
          upi_txn_id VARCHAR(100) NOT NULL,
          note VARCHAR(255) NULL,
          screenshot_mime VARCHAR(64) NOT NULL,
          screenshot_data MEDIUMBLOB NOT NULL,
          screenshot_name VARCHAR(150) NULL,
          status ENUM('PENDING','VERIFIED','REJECTED') NOT NULL DEFAULT 'PENDING',
          submitted_at DATETIME NOT NULL,
          verified_by INT NULL,
          verified_at DATETIME NULL,
          verify_note VARCHAR(255) NULL,
          ledger_entry_id INT NULL,
          INDEX idx_ho_pay_branch (branch_id, status, submitted_at),
          INDEX idx_ho_pay_status (status, submitted_at)
        )
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS companies (
          id INT AUTO_INCREMENT PRIMARY KEY,
          company_name VARCHAR(120) NOT NULL,
          gstin VARCHAR(25) NULL,
          contact_person VARCHAR(100) NULL,
          phone VARCHAR(25) NULL,
          email VARCHAR(120) NULL,
          address VARCHAR(255) NULL,
          branch_id INT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_company_branch (branch_id, is_active)
        )
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS hub_commission_payments (
          id INT AUTO_INCREMENT PRIMARY KEY,
          branch_id INT NOT NULL,
          bill_month CHAR(7) NOT NULL,
          bills_count INT NOT NULL DEFAULT 0,
          rate_per_bill DECIMAL(10,2) NOT NULL DEFAULT 7.00,
          amount DECIMAL(12,2) NOT NULL,
          payment_mode ENUM('UPI','DIRECT') NOT NULL DEFAULT 'UPI',
          upi_txn_id VARCHAR(100) NOT NULL,
          note VARCHAR(255) NULL,
          screenshot_mime VARCHAR(64) NULL,
          screenshot_data MEDIUMBLOB NULL,
          screenshot_name VARCHAR(150) NULL,
          status ENUM('PENDING','VERIFIED','REJECTED') NOT NULL DEFAULT 'PENDING',
          submitted_by INT NOT NULL,
          submitted_at DATETIME NOT NULL,
          verified_by INT NULL,
          verified_at DATETIME NULL,
          verify_note VARCHAR(255) NULL,
          INDEX idx_comm_branch_month (branch_id, bill_month, status),
          INDEX idx_comm_status (status, submitted_at)
        )
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS parcel_attachments (
          id INT AUTO_INCREMENT PRIMARY KEY,
          parcel_id INT NOT NULL,
          file_name VARCHAR(150) NOT NULL,
          mime VARCHAR(80) NOT NULL,
          size_bytes INT NOT NULL,
          data MEDIUMBLOB NOT NULL,
          uploaded_by INT NULL,
          uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_att_parcel (parcel_id)
        )
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS parcel_notes (
          id INT AUTO_INCREMENT PRIMARY KEY,
          parcel_id INT NOT NULL,
          user_id INT NULL,
          note_text VARCHAR(255) NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_parcel_note (parcel_id, created_at)
        )
      `);
      const [brCols] = await db.query(
        `SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'branches'`
      );
      const brSet = new Set(brCols.map(r => r.c));
      if (!brSet.has('phone')) await db.query('ALTER TABLE branches ADD COLUMN phone VARCHAR(25) NULL AFTER hub_branch_id');
      if (!brSet.has('address')) await db.query('ALTER TABLE branches ADD COLUMN address VARCHAR(255) NULL AFTER phone');
      const [[hubCol]] = await db.query(
        `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'branches' AND COLUMN_NAME = 'hub_branch_id'`
      );
      if (Number(hubCol.cnt || 0) === 0) {
        await db.query('ALTER TABLE branches ADD COLUMN hub_branch_id INT NULL AFTER is_hub');
      }
      // Receiving and delivery verification columns (safe to run many times)
      const [haveCols] = await db.query(
        `SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'parcels'`
      );
      const haveSet = new Set(haveCols.map(r => r.c));
      const newCols = {
        receive_vehicle_no: 'VARCHAR(30) NULL',
        received_at: 'DATETIME NULL',
        received_by: 'INT NULL',
        delivery_phone: 'VARCHAR(20) NULL',
        delivery_date: 'DATE NULL',
        delivery_verified: 'TINYINT(1) NOT NULL DEFAULT 0',
        delivery_verified_by: 'INT NULL',
        delivery_verified_at: 'DATETIME NULL',
      };
      for (const [name, def] of Object.entries(newCols)) {
        if (!haveSet.has(name)) await db.query(`ALTER TABLE parcels ADD COLUMN ${name} ${def}`);
      }
      const [[mainHub]] = await db.query(
        "SELECT id FROM branches WHERE is_hub = 1 ORDER BY (code = 'PDY') DESC, id LIMIT 1"
      );
      if (mainHub) {
        await db.query('UPDATE branches SET hub_branch_id = ? WHERE is_hub = 0 AND hub_branch_id IS NULL', [mainHub.id]);
        await db.query('UPDATE branches SET hub_branch_id = NULL WHERE is_hub = 1');
      }
    })().catch(err => {
      extTablesPromise = null;
      throw err;
    });
  }
  return extTablesPromise;
}

let settingsCache = null;
let settingsCacheAt = 0;
function invalidateSettingsCache() {
  settingsCache = null;
  settingsCacheAt = 0;
}

async function getAppSettings(db) {
  if (settingsCache && Date.now() - settingsCacheAt < 15000) return settingsCache;
  await ensureExtendedTables(db);
  const [rows] = await db.query("SELECT skey, svalue FROM settings WHERE skey <> 'admin_qr_dataurl'");
  const [[qrMeta]] = await db.query("SELECT LENGTH(svalue) AS qr_len FROM settings WHERE skey = 'admin_qr_dataurl' LIMIT 1");
  const map = {};
  rows.forEach(r => { map[r.skey] = r.svalue || ''; });
  settingsCache = {
    upi_id: (map.upi_id !== undefined ? map.upi_id : (process.env.UPI_ID || '')).trim(),
    upi_name: (map.upi_name !== undefined && map.upi_name.trim()
      ? map.upi_name
      : (process.env.UPI_NAME || 'System Admin')).trim(),
    admin_pay_note: (map.admin_pay_note || '').trim(),
    has_admin_qr: Boolean(qrMeta && Number(qrMeta.qr_len || 0) > 20),
    admin_qr_ver: (map.admin_qr_ver || '1').trim(),
    hub_upi_id: (map.hub_upi_id || '').trim(),
    hub_upi_name: (map.hub_upi_name && map.hub_upi_name.trim() ? map.hub_upi_name : 'Pondicherry Main HUB').trim(),
  };
  settingsCacheAt = Date.now();
  return settingsCache;
}

async function getAdminQrImage(db) {
  await ensureExtendedTables(db);
  const [[row]] = await db.query("SELECT svalue FROM settings WHERE skey = 'admin_qr_dataurl' LIMIT 1");
  if (!row || !row.svalue) return null;
  return parseImageDataUrl(row.svalue);
}

/**
 * Resolves Hubs and which associated non-hub branches consolidate under each Hub.
 */
async function getHubGrouping(db) {
  await ensureExtendedTables(db);
  const [branches] = await db.query(
    "SELECT id, code, name, is_hub, hub_branch_id FROM branches ORDER BY is_hub DESC, (code = 'PDY') DESC, name"
  );
  let hubs = branches.filter(b => Number(b.is_hub) === 1);
  if (!hubs.length && branches.length) {
    hubs = [branches.find(b => b.code === 'PDY') || branches[0]];
  }
  const mainHub = hubs.find(h => h.code === 'PDY') || hubs[0] || null;
  const hubIds = new Set(hubs.map(h => Number(h.id)));
  const childrenByHub = new Map(hubs.map(h => [Number(h.id), []]));
  const hubByBranchId = new Map();
  hubs.forEach(h => hubByBranchId.set(Number(h.id), Number(h.id)));

  for (const br of branches) {
    const id = Number(br.id);
    if (hubIds.has(id)) continue;
    const assignedHub = br.hub_branch_id && hubIds.has(Number(br.hub_branch_id))
      ? Number(br.hub_branch_id)
      : (mainHub ? Number(mainHub.id) : null);
    if (assignedHub) {
      childrenByHub.get(assignedHub).push(br);
      hubByBranchId.set(id, assignedHub);
    }
  }
  return { branches, hubs, mainHub, childrenByHub, hubByBranchId, hubIds };
}

async function getBranchHubGroupIds(db, hubBranchId) {
  const { hubs, childrenByHub, hubIds } = await getHubGrouping(db);
  const id = Number(hubBranchId);
  const isHubRow = hubIds.has(id);
  if (!isHubRow) return { isHub: false, hub: null, ids: [] };
  const hub = hubs.find(h => Number(h.id) === id);
  const children = childrenByHub.get(id) || [];
  return {
    isHub: true,
    hub,
    ids: [id, ...children.map(c => Number(c.id))],
  };
}

/**
 * Computes consolidated Hub billing (Hub own bills + associated Branches' bills) and ₹7/bill commission.
 * Individual branches do not pay Admin separately; each Hub carries its group total.
 */
async function getHubCommissionOverview(db, { branchId = null, month = null, feeRate = BILL_FEE_RS } = {}) {
  const { hubs, childrenByHub, hubByBranchId } = await getHubGrouping(db);
  const mExpr = month && /^\d{4}-\d{2}$/.test(month) ? '?' : "DATE_FORMAT(CURDATE(),'%Y-%m')";
  const mParam = month && /^\d{4}-\d{2}$/.test(month) ? [month] : [];

  const [[parcelRows], [payRows]] = await Promise.all([
    db.query(
      `SELECT p.from_branch_id AS branch_id,
         SUM(DATE_FORMAT(p.booking_date,'%Y-%m')=${mExpr}) AS month_bills,
         COALESCE(SUM(CASE WHEN DATE_FORMAT(p.booking_date,'%Y-%m')=${mExpr} THEN p.net_amount ELSE 0 END),0) AS month_billed,
         COUNT(*) AS total_bills,
         COALESCE(SUM(p.net_amount),0) AS total_billed
       FROM parcels p
       WHERE p.status<>'CANCELLED'
       GROUP BY p.from_branch_id`,
      [...mParam, ...mParam]
    ),
    db.query(
      `SELECT cp.branch_id,
         COALESCE(SUM(CASE WHEN cp.bill_month=${mExpr} AND cp.status='VERIFIED' THEN cp.amount ELSE 0 END),0) AS month_paid,
         COALESCE(SUM(CASE WHEN cp.bill_month=${mExpr} AND cp.status='PENDING' THEN cp.amount ELSE 0 END),0) AS month_pending,
         COALESCE(SUM(CASE WHEN cp.status='VERIFIED' THEN cp.amount ELSE 0 END),0) AS total_paid,
         COALESCE(SUM(CASE WHEN cp.status='PENDING' THEN cp.amount ELSE 0 END),0) AS total_pending
       FROM hub_commission_payments cp
       GROUP BY cp.branch_id`,
      [...mParam, ...mParam]
    ),
  ]);

  const pMap = new Map(parcelRows.map(r => [Number(r.branch_id), r]));
  const payMap = new Map(payRows.map(r => [Number(r.branch_id), r]));

  const statFor = id => {
    const p = pMap.get(Number(id)) || {};
    return {
      month_bills: Number(p.month_bills || 0),
      month_billed: r2(Number(p.month_billed || 0)),
      total_bills: Number(p.total_bills || 0),
      total_billed: r2(Number(p.total_billed || 0)),
    };
  };

  let targetHubs = hubs;
  if (branchId) {
    const resolvedHubId = hubByBranchId.get(Number(branchId));
    targetHubs = resolvedHubId ? hubs.filter(h => Number(h.id) === resolvedHubId) : [];
  }

  return targetHubs.map(h => {
    const hubId = Number(h.id);
    const childBranches = childrenByHub.get(hubId) || [];
    const groupBranches = [h, ...childBranches];
    const hubStat = statFor(hubId);

    let branchesMonthBills = 0;
    let branchesMonthBilled = 0;
    let branchesTotalBills = 0;
    let branchesTotalBilled = 0;

    const branchBreakdown = groupBranches.map(br => {
      const s = statFor(br.id);
      const isHubRow = Number(br.id) === hubId;
      if (!isHubRow) {
        branchesMonthBills += s.month_bills;
        branchesMonthBilled = r2(branchesMonthBilled + s.month_billed);
        branchesTotalBills += s.total_bills;
        branchesTotalBilled = r2(branchesTotalBilled + s.total_billed);
      }
      return {
        id: br.id,
        code: br.code,
        name: br.name,
        is_hub: isHubRow,
        month_bills: s.month_bills,
        month_billed: s.month_billed,
        total_bills: s.total_bills,
        total_billed: s.total_billed,
      };
    });

    const monthBills = hubStat.month_bills + branchesMonthBills;
    const monthBilled = r2(hubStat.month_billed + branchesMonthBilled);
    const totalBills = hubStat.total_bills + branchesTotalBills;
    const totalBilled = r2(hubStat.total_billed + branchesTotalBilled);

    let monthPaid = 0;
    let monthPending = 0;
    let totalPaid = 0;
    let totalPending = 0;
    for (const br of groupBranches) {
      const pm = payMap.get(Number(br.id));
      if (!pm) continue;
      monthPaid = r2(monthPaid + Number(pm.month_paid || 0));
      monthPending = r2(monthPending + Number(pm.month_pending || 0));
      totalPaid = r2(totalPaid + Number(pm.total_paid || 0));
      totalPending = r2(totalPending + Number(pm.total_pending || 0));
    }

    const monthPayable = r2(monthBills * feeRate);
    const monthOutstanding = r2(Math.max(0, monthPayable - monthPaid));
    const totalPayable = r2(totalBills * feeRate);
    const totalOutstanding = r2(Math.max(0, totalPayable - totalPaid));

    return {
      id: h.id,
      code: h.code,
      name: h.name,
      is_hub: true,
      fee_rate: feeRate,
      associated_branches: branchBreakdown.filter(x => !x.is_hub),
      branch_breakdown: branchBreakdown,
      hub_month_bills: hubStat.month_bills,
      hub_month_billed: hubStat.month_billed,
      branches_month_bills: branchesMonthBills,
      branches_month_billed: branchesMonthBilled,
      month_bills: monthBills,
      month_billed: monthBilled,
      month_payable: monthPayable,
      month_paid: monthPaid,
      month_pending: monthPending,
      month_outstanding: monthOutstanding,
      month_status: monthOutstanding <= 0 ? 'PAID' : 'UNPAID',
      hub_total_bills: hubStat.total_bills,
      hub_total_billed: hubStat.total_billed,
      branches_total_bills: branchesTotalBills,
      branches_total_billed: branchesTotalBilled,
      total_bills: totalBills,
      total_billed: totalBilled,
      total_payable: totalPayable,
      total_paid: totalPaid,
      total_pending: totalPending,
      total_outstanding: totalOutstanding,
      overall_status: totalOutstanding <= 0 ? 'PAID' : 'UNPAID',
    };
  });
}

/**
 * Generates an NPCI UPI deep link and inline SVG QR code, plus optional custom Admin QR image support.
 */
async function buildUpiPaymentInfo({ upiId, upiName, amount, branchName, customQrUrl = '', payNote = '' }) {
  const cleanId = String(upiId || '').trim();
  const cleanName = String(upiName || 'Admin').trim();
  const cleanQrUrl = String(customQrUrl || '').trim();
  const cleanNote = String(payNote || '').trim();
  const payAmt = r2(Math.max(0, Number(amount) || 0));
  if (!cleanId && !cleanQrUrl) {
    return {
      configured: false, hasUpiId: false, hasCustomQr: false,
      upiId: '', upiName: cleanName, customQrUrl: '', payNote: cleanNote,
      amount: payAmt, upiUri: '', qrSvg: '',
    };
  }
  let upiUri = '';
  let qrSvg = '';
  if (cleanId) {
    const params = [
      `pa=${encodeURIComponent(cleanId)}`,
      `pn=${encodeURIComponent(cleanName)}`,
      'cu=INR',
      `tn=${encodeURIComponent(`${branchName || 'Branch'} Settlement`)}`,
    ];
    if (payAmt > 0) params.push(`am=${payAmt.toFixed(2)}`);
    upiUri = `upi://pay?${params.join('&')}`;
    qrSvg = await QRCode.toString(upiUri, {
      type: 'svg',
      margin: 2,
      width: 190,
      color: { dark: '#0F172A', light: '#FFFFFF' },
    });
  }
  return {
    configured: true,
    hasUpiId: Boolean(cleanId),
    hasCustomQr: Boolean(cleanQrUrl),
    upiId: cleanId,
    upiName: cleanName,
    customQrUrl: cleanQrUrl,
    payNote: cleanNote,
    amount: payAmt,
    upiUri,
    qrSvg,
  };
}

/**
 * Validates and decodes an uploaded screenshot Data URL (PNG/JPEG/WEBP, <= 2.5 MB).
 */
function parseImageDataUrl(raw, maxBytes = 2621440) {
  const m = String(raw || '').trim().match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const buffer = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length || buffer.length > maxBytes) return null;
  return { mime, buffer };
}

/**
 * Appends a query parameter to a relative path safely (before any #hash).
 */
function appendQueryParam(url, key, value) {
  const base = String(url || '/').split('#')[0];
  return `${base}${base.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`;
}

async function buildAdminQrInfo(appSettings, amount, branchName) {
  return buildUpiPaymentInfo({
    upiId: appSettings.upi_id,
    upiName: appSettings.upi_name,
    amount,
    branchName,
    customQrUrl: appSettings.has_admin_qr
      ? `/settings/admin-qr?v=${encodeURIComponent(appSettings.admin_qr_ver || '1')}`
      : '',
    payNote: appSettings.admin_pay_note,
  });
}

async function listHoPayments(db, { branchId = null, from = '', to = '', limit = 40 } = {}) {
  const conds = [];
  const params = [];
  if (branchId) { conds.push('hp.branch_id=?'); params.push(branchId); }
  if (from && to) { conds.push('DATE(hp.submitted_at) BETWEEN ? AND ?'); params.push(from, to); }
  const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const orderSql = branchId
    ? 'ORDER BY hp.id DESC LIMIT ?'
    : "ORDER BY FIELD(hp.status,'PENDING','REJECTED','VERIFIED'), hp.id DESC LIMIT ?";
  params.push(limit);
  const [rows] = await db.query(
    `SELECT hp.id, hp.branch_id, hp.amount, hp.upi_txn_id, hp.note, hp.status,
       hp.submitted_at, hp.verified_at, hp.verify_note,
       br.name branch_name, br.code branch_code,
       su.full_name submitted_by_name, vu.full_name verified_by_name
     FROM head_office_payments hp
     JOIN branches br ON br.id = hp.branch_id
     JOIN users su ON su.id = hp.submitted_by
     LEFT JOIN users vu ON vu.id = hp.verified_by
     ${whereSql}
     ${orderSql}`,
    params
  );
  return rows;
}

async function listCommissionPayments(db, { branchId = null, branchIds = null, from = '', to = '', limit = 60 } = {}) {
  const conds = [];
  const params = [];
  if (Array.isArray(branchIds) && branchIds.length) {
    conds.push('cp.branch_id IN (?)'); params.push(branchIds);
  } else if (branchId) {
    conds.push('cp.branch_id=?'); params.push(branchId);
  }
  if (from && to) { conds.push('DATE(cp.submitted_at) BETWEEN ? AND ?'); params.push(from, to); }
  const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const orderSql = (branchId || (Array.isArray(branchIds) && branchIds.length))
    ? 'ORDER BY cp.id DESC LIMIT ?'
    : "ORDER BY FIELD(cp.status,'PENDING','REJECTED','VERIFIED'), cp.id DESC LIMIT ?";
  params.push(limit);
  const [rows] = await db.query(
    `SELECT cp.id, cp.branch_id, cp.bill_month, cp.bills_count, cp.rate_per_bill, cp.amount,
       cp.payment_mode, cp.upi_txn_id, cp.note, (cp.screenshot_data IS NOT NULL) AS has_screenshot,
       cp.status, cp.submitted_at, cp.verified_at, cp.verify_note,
       br.name branch_name, br.code branch_code,
       su.full_name submitted_by_name, vu.full_name verified_by_name
     FROM hub_commission_payments cp
     JOIN branches br ON br.id = cp.branch_id
     JOIN users su ON su.id = cp.submitted_by
     LEFT JOIN users vu ON vu.id = cp.verified_by
     ${whereSql}
     ${orderSql}`,
    params
  );
  return rows;
}

const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

function readRange(query = {}, { defaultToday = true } = {}) {
  let from = isYmd(query.from || query.date) ? String(query.from || query.date) : '';
  let to = isYmd(query.to || query.date) ? String(query.to || query.date) : '';
  if (from || to) {
    from = from || to;
    to = to || from;
    if (from > to) [from, to] = [to, from];
    return { mode: 'range', from, to };
  }
  if (String(query.range || '') === 'all' || !defaultToday) {
    return { mode: 'all', from: '', to: '' };
  }
  return { mode: 'today', from: '', to: '' };
}

module.exports = {
  num, r2, BILL_FEE_RS,
  BOOKING_EARN_CATS, DELIVERY_EARN_CATS, ALL_EARN_CATS,
  BOOKING_LEDGER_CATS, DELIVERY_LEDGER_CATS,
  sumCats, rowsToMap,
  isAdmin, isMainBranch, isSuperAdmin, isHubOrAdmin, auth, requireAdmin, requireHubOrAdmin, wrap,
  logActivity, insertBranchLedger, recordBookingLedger, markParcelDelivered, cancelParcelLedger,
  normalizeItems, calcBill, rupeesInWords,
  CHARGE_DEFAULTS, getChargeConfig, saveChargeConfig, parseAttachmentDataUrl,
  ensureExtendedTables, getAppSettings, getAdminQrImage, invalidateSettingsCache,
  getHubGrouping, getBranchHubGroupIds, getHubCommissionOverview, buildUpiPaymentInfo, parseImageDataUrl,
  appendQueryParam, buildAdminQrInfo, listHoPayments, listCommissionPayments, isYmd, readRange,
};
