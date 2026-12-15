const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const { getDbConfig } = require('./db');
const {
  num, r2, BILL_FEE_RS, ALL_EARN_CATS, CHARGE_DEFAULTS,
  isAdmin, isMainBranch, isSuperAdmin, isHubOrAdmin, auth, wrap,
  logActivity, recordBookingLedger, normalizeItems, calcBill,
  ensureExtendedTables, getAppSettings, invalidateSettingsCache, buildUpiPaymentInfo,
  getChargeConfig, parseAttachmentDataUrl, getHubCommissionOverview,
} = require('./helpers');
const { sendXlsx, money } = require('./export');
const { registerParcelRoutes } = require('./routes_parcels');
const { registerOpsRoutes } = require('./routes_ops');
const { registerExtraRoutes } = require('./routes_extra');
const { registerManagementRoutes } = require('./routes_manage');
const { registerAdminRoutes } = require('./routes_admin');

const GST = Number(process.env.GST_PERCENT || 0);
const RISK = Number(process.env.RISK_PERCENT || 0.05);
const COMPANY = process.env.COMPANY_NAME || 'Parcel Service';

const pool = mysql.createPool({
  ...getDbConfig(),
  waitForConnections: true,
  connectionLimit: 15,
  maxIdle: 15,
  idleTimeout: 60000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  dateStrings: true,
});
const q = (sql, p) => pool.query(sql, p).then(([r]) => r);

let branchCache = null;
let branchCacheAt = 0;
async function getBranches() {
  if (branchCache && Date.now() - branchCacheAt < 30000) return branchCache;
  const rows = await q('SELECT id, code, name, is_hub, hub_branch_id, phone, address FROM branches ORDER BY is_hub DESC, name');
  branchCache = rows;
  branchCacheAt = Date.now();
  return rows;
}
function invalidateBranches() {
  branchCache = null;
  branchCacheAt = 0;
}
function sqlDateExpr(raw) {
  return /^\d{4}-\d{2}-\d{2}$/.test(raw || '')
    ? { expr: '?', p: [raw], val: raw }
    : { expr: 'CURDATE()', p: [], val: null };
}
function sqlMonthExpr(raw) {
  return /^\d{4}-\d{2}$/.test(raw || '')
    ? { expr: '?', p: [raw], val: raw }
    : { expr: "DATE_FORMAT(CURDATE(),'%Y-%m')", p: [], val: null };
}

const app = express();
app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', __dirname);
app.use(express.urlencoded({ extended: true, limit: '4mb' }));
app.get('/style.css', (req, res) => res.sendFile(path.join(__dirname, 'style.css'), { maxAge: '30s' }));
app.get('/booking.js', (req, res) => res.sendFile(path.join(__dirname, 'booking.js'), { maxAge: '30s' }));

const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';
const SESSION_TTL = 8 * 3600 * 1000;

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function readSession(cookieHeader) {
  if (!cookieHeader) return null;
  const match = cookieHeader.split(';').map(s => s.trim()).find(s => s.startsWith('pb_sess='));
  if (!match) return null;
  const raw = decodeURIComponent(match.slice(8));
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const data = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest();
  const given = Buffer.from(sig, 'base64url');
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    return parsed && parsed.exp > Date.now() ? (parsed.user || null) : null;
  } catch (_) {
    return null;
  }
}

function cookieSession(req, res, next) {
  let currentUser = readSession(req.headers.cookie);
  const isSecure = Boolean(req.secure || req.get('x-forwarded-proto') === 'https');
  req.session = {
    get user() { return currentUser; },
    set user(val) {
      currentUser = val || null;
      if (currentUser) {
        res.cookie('pb_sess', signSession({ user: currentUser, exp: Date.now() + SESSION_TTL }), {
          httpOnly: true, sameSite: 'lax', maxAge: SESSION_TTL, path: '/', secure: isSecure,
        });
      } else {
        res.clearCookie('pb_sess', { path: '/' });
      }
    },
    destroy(cb) {
      currentUser = null;
      res.clearCookie('pb_sess', { path: '/' });
      if (cb) cb();
    },
  };
  next();
}

app.use(cookieSession);
app.use(async (req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.company = COMPANY;
  res.locals.gstPct = GST;
  res.locals.riskPct = RISK;
  res.locals.fmt = v => Number(v || 0).toFixed(2);
  res.locals.active = '';
  res.locals.billFee = BILL_FEE_RS;
  res.locals.isMainBranch = isMainBranch;
  res.locals.isSuperAdmin = isSuperAdmin;
  res.locals.cfg = CHARGE_DEFAULTS;
  res.locals.appSettings = {
    upi_id: '', upi_name: 'System Admin', admin_pay_note: '',
    has_admin_qr: false, admin_qr_ver: '1', hub_upi_id: '', hub_upi_name: 'Pondicherry Main HUB',
  };
  if (req.path === '/api/health' || req.path === '/style.css' || req.path === '/booking.js') {
    return next();
  }
  try {
    const [s, c] = await Promise.all([getAppSettings(pool), getChargeConfig(pool)]);
    res.locals.appSettings = s;
    res.locals.cfg = c;
  } catch (_) {}
  next();
});

// ---------- auth ----------
app.get('/login', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.render('login', { error: null });
});
app.post('/login', wrap(async (req, res) => {
  const [u] = await q(
    `SELECT u.*, b.name branch_name, b.code branch_code, COALESCE(b.is_hub,0) is_hub
     FROM users u LEFT JOIN branches b ON b.id = u.branch_id
     WHERE u.username = ? AND u.is_active = 1`,
    [String(req.body.username || '').trim()]
  );
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.password_hash))) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.status(401).render('login', { error: 'Wrong username or password.' });
  }
  const mainBranch = u.branch_code === 'PDY' || Number(u.is_hub) === 1;
  req.session.user = {
    id: u.id, name: u.full_name, username: u.username, role: u.role,
    branch_id: u.branch_id, branch_name: u.branch_name || 'Admin', branch_code: u.branch_code || 'ADM',
    is_hub: mainBranch, is_main_branch: mainBranch && u.role !== 'staff',
    is_admin: u.role === 'admin', is_super_admin: u.role === 'admin',
  };
  await Promise.all([
    q('UPDATE users SET last_login_at = NOW() WHERE id = ?', [u.id]),
    logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'LOGIN', entityType: 'USER', entityId: u.id, details: `${u.username} (${u.role}) signed in`, ip: req.ip }),
  ]);
  res.redirect(u.role === 'admin' ? '/admin' : '/');
}));
app.get('/logout', wrap(async (req, res) => {
  const u = req.session.user;
  if (u) await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'LOGOUT', entityType: 'USER', entityId: u.id, details: `${u.username} signed out`, ip: req.ip });
  req.session.destroy(() => res.redirect('/login'));
}));

// ---------- parcel list definitions ----------
const VIEWS = {
  today: { t: "Today's Booking", w: "p.from_branch_id=? AND p.status<>'CANCELLED'" },
  to_load: { t: 'To Be Loaded (Stock)', w: "p.from_branch_id=? AND p.status='BOOKED'" },
  loaded: { t: 'Loaded But Not Received', w: "p.from_branch_id=? AND p.status='IN_TRANSIT'" },
  incoming: { t: 'To Be Received (Incoming)', w: "p.to_branch_id=? AND p.status IN ('BOOKED','IN_TRANSIT')" },
  stock: { t: 'To Be Delivered (Stock)', w: "p.to_branch_id=? AND p.status='RECEIVED'" },
  delivered_today: { t: "Today's Delivery", w: "p.to_branch_id=? AND p.status='DELIVERED'" },
  hub_transfers: { t: 'Transferred to HUB', w: "p.status='HUB_TRANSFER' AND (p.from_branch_id=? OR p.to_branch_id=?)" },
  cancelled: { t: 'Cancelled Parcels', w: "p.status='CANCELLED' AND (p.from_branch_id=? OR p.to_branch_id=?)" },
  all: { t: 'All Parcels', w: '(p.from_branch_id=? OR p.to_branch_id=?)' },
};
const bind = (w, id) => Array(w.split('?').length - 1).fill(id);

function resolveBranch(req, branches) {
  const u = req.session.user;
  if (!isHubOrAdmin(u)) return u.branch_id;
  const reqId = Number(req.query.branch || req.body.branch_id || 0);
  if (reqId && branches.some(b => b.id === reqId)) return reqId;
  return u.branch_id || (branches[0] ? branches[0].id : null);
}

const TRIP_SELECT = `SELECT t.*, fb.name from_name, tb.name to_name,
    (SELECT COUNT(*) FROM parcels p WHERE p.trip_id=t.id) cnt,
    (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.trip_id=t.id AND p.payment_type='TO_PAY') topay
  FROM trips t JOIN branches fb ON fb.id=t.from_branch_id JOIN branches tb ON tb.id=t.to_branch_id`;

// ---------- dashboard ----------
app.get('/', auth, wrap(async (req, res) => {
  const u = req.session.user;
  if (isAdmin(u)) return res.redirect('/admin');
  const b = u.branch_id;
  await ensureExtendedTables(pool);
  const superScope = isHubOrAdmin(u);

  const [[sr], upcomingTrips, [tripStatsRow], hubNetRows, pendingTransfers] = await Promise.all([
    q(`SELECT
         COALESCE(SUM(from_branch_id=? AND status<>'CANCELLED'),0) AS total_bookings_c,
         COALESCE(SUM(from_branch_id=? AND DATE(booking_date)=CURDATE() AND status<>'CANCELLED'),0) AS today_c,
         COALESCE(SUM(from_branch_id=? AND status='BOOKED'),0) AS to_load_c,
         COALESCE(SUM(from_branch_id=? AND status='IN_TRANSIT'),0) AS loaded_c,
         COALESCE(SUM(to_branch_id=? AND status IN ('BOOKED','IN_TRANSIT')),0) AS incoming_c,
         COALESCE(SUM(to_branch_id=? AND status='RECEIVED'),0) AS stock_c,
         COALESCE(SUM(to_branch_id=? AND status='DELIVERED' AND DATE(delivered_at)=CURDATE()),0) AS delivered_today_c,
         COALESCE(SUM(status='HUB_TRANSFER'),0) AS hub_transfers_c,
         COALESCE(SUM(status='CANCELLED'),0) AS cancelled_c
       FROM parcels WHERE from_branch_id=? OR to_branch_id=?`, [b, b, b, b, b, b, b, b, b]),
    superScope
      ? q(`${TRIP_SELECT} WHERE t.status='DISPATCHED' ORDER BY t.dispatched_at DESC, t.id DESC LIMIT 20`)
      : q(`${TRIP_SELECT} WHERE t.status='DISPATCHED' AND (t.to_branch_id=? OR t.from_branch_id=?) ORDER BY (t.to_branch_id=?) DESC, t.dispatched_at DESC, t.id DESC LIMIT 20`, [b, b, b]),
    superScope
      ? q(`SELECT COUNT(*) AS total_trips, COALESCE(SUM(t.status='DISPATCHED'),0) AS dispatched, COALESCE(SUM(t.status='ARRIVED'),0) AS arrived,
             COALESCE(SUM(t.status='DISPATCHED' AND t.to_branch_id=?),0) AS incoming_active,
             COALESCE(SUM(t.status='DISPATCHED' AND t.from_branch_id=?),0) AS outgoing_active,
             (SELECT COUNT(*) FROM parcels p WHERE p.trip_id IS NOT NULL) AS loaded_parcels FROM trips t`, [b, b])
      : q(`SELECT COUNT(*) AS total_trips, COALESCE(SUM(t.status='DISPATCHED'),0) AS dispatched, COALESCE(SUM(t.status='ARRIVED'),0) AS arrived,
             COALESCE(SUM(t.status='DISPATCHED' AND t.to_branch_id=?),0) AS incoming_active,
             COALESCE(SUM(t.status='DISPATCHED' AND t.from_branch_id=?),0) AS outgoing_active,
             (SELECT COUNT(*) FROM parcels p JOIN trips t2 ON t2.id=p.trip_id WHERE t2.from_branch_id=? OR t2.to_branch_id=?) AS loaded_parcels
           FROM trips t WHERE t.from_branch_id=? OR t.to_branch_id=?`, [b, b, b, b, b, b]),
    superScope
      ? q("SELECT COUNT(*) total_parcels, SUM(status='HUB_TRANSFER') pending_transfers, SUM(status='IN_TRANSIT') in_transit FROM parcels")
      : Promise.resolve([]),
    superScope
      ? q("SELECT p.*, fb.name from_name, tb.name to_name FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id WHERE p.status='HUB_TRANSFER' ORDER BY p.transferred_at DESC, p.id DESC LIMIT 10")
      : Promise.resolve([]),
  ]);

  const stats = {};
  for (const k of ['total_bookings', 'today', 'to_load', 'loaded', 'incoming', 'stock', 'delivered_today', 'hub_transfers', 'cancelled']) {
    stats[k] = { c: Number(sr[k + '_c'] || 0) };
  }
  const tripOverview = {
    total_trips: Number(tripStatsRow.total_trips || 0), dispatched: Number(tripStatsRow.dispatched || 0),
    arrived: Number(tripStatsRow.arrived || 0), incoming_active: Number(tripStatsRow.incoming_active || 0),
    outgoing_active: Number(tripStatsRow.outgoing_active || 0), loaded_parcels: Number(tripStatsRow.loaded_parcels || 0),
  };
  const hubSummary = superScope ? { net: hubNetRows[0], pendingTransfers } : null;

  const cardKeys = ['today', 'to_load', 'loaded', 'incoming', 'stock', 'delivered_today'];
  const cardRows = await Promise.all(cardKeys.map(k => {
    let w = VIEWS[k].w;
    if (k === 'today') w += ' AND DATE(p.booking_date)=CURDATE()';
    if (k === 'delivered_today') w += ' AND DATE(p.delivered_at)=CURDATE()';
    return q(`SELECT COUNT(*) c, COALESCE(SUM(p.net_amount),0) amt, COALESCE(SUM((SELECT COALESCE(SUM(pi.qty),0) FROM parcel_items pi WHERE pi.parcel_id=p.id)),0) items FROM parcels p WHERE ${w}`, bind(w, b));
  }));
  const cards = {};
  cardKeys.forEach((k, i) => { cards[k] = { c: Number(cardRows[i][0].c), amt: Number(cardRows[i][0].amt), items: Number(cardRows[i][0].items) }; });

  const earnPh = ALL_EARN_CATS.map(() => '?').join(',');
  const [collectRows, earnRows, balRows] = await Promise.all([
    q("SELECT COALESCE(SUM(net_amount),0) toCollect FROM parcels WHERE to_branch_id=? AND payment_type='TO_PAY' AND status IN ('BOOKED','IN_TRANSIT','RECEIVED','HUB_TRANSFER')", [b]),
    q(`SELECT COALESCE(-SUM(amount),0) earnToday FROM ledger_entries WHERE branch_id=? AND DATE(entry_date)=CURDATE() AND category IN (${earnPh})`, [b, ...ALL_EARN_CATS]),
    q('SELECT COALESCE(SUM(amount),0) bal FROM ledger_entries WHERE branch_id=?', [b]),
  ]);
  const toCollect = collectRows[0].toCollect, earnToday = earnRows[0].earnToday, bal = balRows[0].bal;
  const settings = res.locals.appSettings || await getAppSettings(pool);
  const isHubUser = Boolean(u.is_hub || isMainBranch(u));
  let payable = Math.max(0, Number(bal));
  let payeeName = 'Pondicherry Main HUB';
  let payeeUpi = settings.hub_upi_id, payeeUpiName = settings.hub_upi_name;
  if (isHubUser) {
    payeeName = 'Admin (Company)';
    payeeUpi = settings.upi_id; payeeUpiName = settings.upi_name;
    try {
      const ov = await getHubCommissionOverview(pool, { branchId: b });
      payable = Math.max(0, Number(ov.total_outstanding || 0));
    } catch (_) {}
  }
  const upiPayment = await buildUpiPaymentInfo({ upiId: payeeUpi, upiName: payeeUpiName, amount: payable, branchName: u.branch_name });
  const money2 = {
    toCollect: r2(toCollect), earnToday: r2(earnToday), payable: r2(payable),
    payeeName, upiPayment, adminQr: isHubUser && !upiPayment.configured && settings.has_admin_qr,
  };

  res.render('dashboard', {
    cards, money2, stats, upcomingTrips, tripOverview, hubSummary,
    ok: req.query.msg || null, error: req.query.err || null, active: 'dashboard',
  });
}));

// ---------- booking ----------
async function getBookingLookups(u) {
  const [allBranches, contacts] = await Promise.all([
    getBranches(),
    isHubOrAdmin(u)
      ? q('SELECT id, name, mobile, gstin, contact_type, city FROM contacts ORDER BY name')
      : q('SELECT id, name, mobile, gstin, contact_type, city FROM contacts WHERE branch_id=? OR branch_id IS NULL ORDER BY name', [u.branch_id]),
  ]);
  const toBranches = isAdmin(u) ? allBranches : allBranches.filter(b => b.id !== u.branch_id);
  return { allBranches, toBranches, contacts };
}

app.get('/booking/new', auth, wrap(async (req, res) => {
  const [{ allBranches, toBranches, contacts }, cfg] = await Promise.all([getBookingLookups(req.session.user), getChargeConfig(pool)]);
  res.render('booking', { allBranches, branches: toBranches, contacts, cfg, error: null, active: 'booking' });
}));

app.post('/booking', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const b = req.body;
  const [{ allBranches, toBranches, contacts }, cfg] = await Promise.all([getBookingLookups(u), getChargeConfig(pool)]);
  const fail = msg => res.status(400).render('booking', { allBranches, branches: toBranches, contacts, cfg, error: msg, active: 'booking' });

  const fromBranch = isAdmin(u) ? Number(b.from_branch_id) : u.branch_id;
  const toBranch = Number(b.to_branch_id);
  if (!allBranches.some(x => x.id === fromBranch)) return fail('Select the origin (From Place).');
  if (!allBranches.some(x => x.id === toBranch) || toBranch === fromBranch) return fail('Select a valid destination (To Place) different from origin.');
  if (!String(b.sender_name || '').trim() || !String(b.receiver_name || '').trim()) return fail('Sender name and receiver name are required.');
  if (!['PAID', 'TO_PAY', 'CREDIT', 'FREE'].includes(b.payment_type)) return fail('Select Paid / To Pay / Credit / Free Service.');
  const items = normalizeItems(b.items);
  if (!items.length) return fail('Add at least one item.');
  const explicitMode = b.delivery_mode === 'DOOR' || b.delivery_mode === 'GODOWN' ? b.delivery_mode : null;
  const deliveryMode = explicitMode || (num(b.door_delivery) > 0 ? 'DOOR' : 'GODOWN');
  const billInput = deliveryMode === 'GODOWN' ? { ...b, door_delivery: 0 } : b;
  const c = calcBill(billInput, items, { gstPct: GST, cfg });

  const attachFiles = [].concat(b.attach_data || []).filter(Boolean).slice(0, 3);
  const attachNames = [].concat(b.attach_name || []);
  const attachments = [];
  for (let i = 0; i < attachFiles.length; i++) {
    const f = parseAttachmentDataUrl(attachFiles[i]);
    const nm = cleanFileName(attachNames[i], f && f.mime);
    if (!f) return fail(`The attachment "${nm}" must be a JPG, PNG, WEBP image or a PDF under 1.5 MB.`);
    attachments.push({ name: nm, mime: f.mime, buffer: f.buffer });
  }
  const unloadingAtDelivery = b.payment_type === 'PAID' && Boolean(b.unloading_at_delivery) && c.unloading > 0;
  const invoiceAmount = r2(num(b.invoice_amount));
  const invoiceDetails = String(b.invoice_details || '').trim().slice(0, 255);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[br]] = await conn.query('SELECT code, name, next_lr, booking_commission_pct FROM branches WHERE id=? FOR UPDATE', [fromBranch]);
    const [[toBr]] = await conn.query('SELECT name FROM branches WHERE id=?', [toBranch]);
    const lr = `${br.code}${String(new Date().getFullYear()).slice(2)}-${String(br.next_lr).padStart(5, '0')}`;
    await conn.query('UPDATE branches SET next_lr = next_lr + 1 WHERE id=?', [fromBranch]);

    const [ins] = await conn.query(
      `INSERT INTO parcels (lr_no, booking_date, from_branch_id, to_branch_id,
        sender_name, sender_mobile, sender_gstin, receiver_name, receiver_mobile, receiver_gstin,
        payment_type, delivery_mode, reference_no, eway_bill, invoice_no, invoice_amount, invoice_details,
        freight, loading, unloading, handling, oda, document, risk, door_pickup, door_delivery,
        sub_total, gst, round_off, net_amount, remarks, created_by, unloading_at_delivery)
       VALUES (?, NOW(), ?, ?, ?,?,?, ?,?,?, ?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?, ?,?,?,?, ?, ?, ?)`,
      [lr, fromBranch, toBranch,
        b.sender_name.trim(), b.sender_mobile || '', b.sender_gstin || '',
        b.receiver_name.trim(), b.receiver_mobile || '', b.receiver_gstin || '',
        b.payment_type, deliveryMode, b.reference_no || '', b.eway_bill || '', b.invoice_no || '',
        invoiceAmount, invoiceDetails,
        c.freight, c.loading, c.unloading, c.handling, c.oda, c.document, c.risk, c.door_pickup, c.door_delivery,
        c.sub_total, c.gst, c.round_off, c.net_amount,
        [b.remarks, b.extra_info].map(x => String(x || '').trim()).filter(Boolean).join(' | ').slice(0, 255),
        u.id, unloadingAtDelivery ? 1 : 0]
    );
    for (const i of items) {
      await conn.query(
        'INSERT INTO parcel_items (parcel_id, price_based, article, description, item_value, weight, qty, unit_price, freight_amount) VALUES (?,?,?,?,?,?,?,?,?)',
        [ins.insertId, i.price_based, i.article, i.description, i.item_value, i.weight, i.qty, i.unit_price, i.freight_amount]
      );
    }
    for (const a of attachments) {
      await conn.query(
        'INSERT INTO parcel_attachments (parcel_id, file_name, mime, size_bytes, data, uploaded_by) VALUES (?,?,?,?,?,?)',
        [ins.insertId, a.name, a.mime, a.buffer.length, a.buffer, u.id]
      );
    }
    await recordBookingLedger(conn, {
      parcelId: ins.insertId, lr, fromBranchId: fromBranch, toBranchId: toBranch,
      userId: u.id, paymentType: b.payment_type, c, bookingCommPct: br.booking_commission_pct, unloadingAtDelivery,
    });
    await logActivity(conn, {
      userId: u.id, branchId: fromBranch, action: 'BOOK_PARCEL', entityType: 'PARCEL',
      entityId: ins.insertId, details: `${lr}: ${br.name} -> ${toBr ? toBr.name : toBranch} (${b.payment_type}, ${deliveryMode}, ₹${c.net_amount})`, ip: req.ip,
    });
    await conn.commit();
    res.redirect('/parcel/' + ins.insertId + '?new=1');
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

// ---------- parcel list / filters ----------
const networkWhere = w => w
  .replace(/ AND \(p\.from_branch_id=\? OR p\.to_branch_id=\?\)/, '')
  .replace(/\(p\.from_branch_id=\? OR p\.to_branch_id=\?\)/, '1=1')
  .replace(/p\.(from|to)_branch_id=\? AND /, '')
  .replace(/ AND p\.(from|to)_branch_id=\?/, '');

const PAGE_PATH = {
  incoming: '/delivery/receive', stock: '/delivery/deliver', delivered_today: '/delivery/done',
  hub_transfers: '/delivery/hub-transfers', today: '/booking?view=today', to_load: '/booking?view=to_load',
  loaded: '/booking?view=loaded', cancelled: '/booking?view=cancelled', all: '/parcels?view=all',
};

async function resolveScope(req) {
  const u = req.session.user;
  const hubScope = isHubOrAdmin(u);
  const branches = hubScope ? await getBranches() : [];
  let filterBranch = u.branch_id;
  if (hubScope) {
    const asked = Number(req.query.branch || 0);
    filterBranch = branches.some(x => Number(x.id) === asked) ? asked : (isAdmin(u) ? '' : u.branch_id);
  }
  return { u, hubScope, branches, filterBranch };
}

function cleanFileName(name, mime) {
  const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'application/pdf': '.pdf' }[mime] || '';
  let n = String(name || 'attachment').replace(/[^\w.\- ]+/g, '_').trim().slice(0, 100) || 'attachment';
  if (ext && !/\.[A-Za-z0-9]{2,5}$/.test(n)) n += ext;
  return n;
}

function backTo(req, kind, msg) {
  try {
    const url = new URL(req.get('Referrer') || '/parcels', 'http://local.invalid');
    url.searchParams.delete('msg'); url.searchParams.delete('err');
    if (kind && msg) url.searchParams.set(kind, msg);
    return url.pathname + url.search;
  } catch (_) { return '/parcels'; }
}

const DATE_COL = { today: 'p.booking_date', all: 'p.booking_date', delivered_today: 'p.delivered_at', cancelled: 'COALESCE(p.cancelled_at, p.booking_date)' };
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

function readDateFilter(req) {
  let from = isDay(req.query.from) ? String(req.query.from) : '';
  let to = isDay(req.query.to) ? String(req.query.to) : '';
  if (from || to) {
    from = from || to; to = to || from;
    if (from > to) [from, to] = [to, from];
    return { mode: 'range', from, to };
  }
  return { mode: req.query.range === 'all' ? 'all' : 'today', from: '', to: '' };
}

async function buildParcelFilter(req, forcedView = null) {
  const { u, hubScope, branches, filterBranch } = await resolveScope(req);
  const search = String(req.query.q || '').trim().slice(0, 60);
  const requestedView = forcedView || req.query.view;
  const viewKey = VIEWS[requestedView] ? requestedView : null;

  let title, where, params = [];
  if (viewKey) {
    const v = VIEWS[viewKey];
    title = v.t;
    const hubOwn = hubScope && !isAdmin(u) && Number(filterBranch) === Number(u.branch_id);
    if (viewKey === 'hub_transfers' && hubScope && (hubOwn || !filterBranch)) where = "p.status='HUB_TRANSFER'";
    else if (filterBranch) { where = v.w; params = bind(v.w, filterBranch); }
    else where = networkWhere(v.w);
  } else if (filterBranch) {
    title = hubScope ? 'Branch Parcels' : 'All Parcels';
    where = '(p.from_branch_id=? OR p.to_branch_id=?)'; params = [filterBranch, filterBranch];
  } else {
    title = 'All Network Parcels'; where = '1=1';
  }
  if (search) {
    const like = '%' + search + '%';
    where = `(${where}) AND (p.lr_no LIKE ? OR p.sender_name LIKE ? OR p.receiver_name LIKE ? OR p.sender_mobile LIKE ? OR p.receiver_mobile LIKE ?)`;
    params = params.concat([like, like, like, like, like]);
    title = 'Search results: ' + title;
  }

  const dateView = viewKey || (search ? null : 'all');
  const df = readDateFilter(req);
  const col = DATE_COL[dateView] || 'p.booking_date';
  let dateMode = 'none';
  if (df.mode === 'range') {
    dateMode = 'range';
    where = `(${where}) AND DATE(${col}) BETWEEN ? AND ?`;
    params = params.concat([df.from, df.to]);
    if (viewKey === 'today') title = 'Bookings';
    if (viewKey === 'delivered_today') title = 'Deliveries';
  } else if (df.mode === 'all') {
    dateMode = 'all';
    if (viewKey === 'today') title = 'Bookings (All Dates)';
    if (viewKey === 'delivered_today') title = 'Deliveries (All Dates)';
  } else if (!search && DATE_COL[dateView]) {
    dateMode = 'today';
    where = `(${where}) AND DATE(${col})=CURDATE()`;
  }
  return { u, hubScope, branches, filterBranch, search, viewKey, title, where, params, dateMode, dateFrom: df.from, dateTo: df.to };
}

const PARCEL_LIST_SQL = where => `SELECT p.*, fb.name from_name, tb.name to_name FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id WHERE ${where} ORDER BY p.id DESC`;

async function renderParcelsPage(req, res, forcedView = null) {
  const f = await buildParcelFilter(req, forcedView);
  const rows = await q(PARCEL_LIST_SQL(f.where) + ' LIMIT 200', f.params);
  if (f.search && rows.length === 1) return res.redirect('/parcel/' + rows[0].id);
  const view = f.viewKey || (f.search ? '' : 'all');
  const section = ['today', 'to_load', 'loaded', 'cancelled'].includes(view) ? 'booking'
    : ['incoming', 'stock', 'delivered_today', 'hub_transfers'].includes(view) ? 'delivery' : '';
  const listSummary = {
    count: rows.length,
    amount: r2(rows.reduce((s, p) => s + Number(p.net_amount || 0), 0)),
    freight: r2(rows.reduce((s, p) => s + Number(p.freight || 0), 0)),
    paidAmt: r2(rows.filter(p => p.payment_type === 'PAID').reduce((s, p) => s + Number(p.net_amount || 0), 0)),
    topayAmt: r2(rows.filter(p => p.payment_type === 'TO_PAY').reduce((s, p) => s + Number(p.net_amount || 0), 0)),
  };
  const pagePath = PAGE_PATH[view] || '/parcels';
  res.render('parcels', {
    rows, title: f.title, view, section, branches: f.branches, filterBranch: f.filterBranch, hubScope: f.hubScope, listSummary,
    q: f.search, basePath: pagePath.split('?')[0], needsViewParam: !!view && pagePath.includes('?'),
    dateMode: f.dateMode, dateFrom: f.dateFrom, dateTo: f.dateTo,
    ok: req.query.msg || null, error: req.query.err || null, active: section || 'parcels',
  });
}

app.get('/export/parcels.xlsx', auth, wrap(async (req, res) => {
  const [f, cfg] = await Promise.all([buildParcelFilter(req), getChargeConfig(pool)]);
  const rows = await q(PARCEL_LIST_SQL(f.where) + ' LIMIT 20000', f.params);
  const n = v => Number(v || 0);
  const showHandling = Number(cfg.handling_on) === 1 || rows.some(r => n(r.handling) > 0);
  const showRisk = Number(cfg.risk_on) === 1 || rows.some(r => n(r.risk) > 0);
  const cols = [
    { header: 'LR No', key: 'lr', width: 15 }, { header: 'Booking Date', key: 'bd', width: 18 },
    { header: 'From', key: 'from', width: 16 }, { header: 'To', key: 'to', width: 16 },
    { header: 'Sender', key: 'sn', width: 20 }, { header: 'Sender Mobile', key: 'sm', width: 14 },
    { header: 'Receiver', key: 'rn', width: 20 }, { header: 'Receiver Mobile', key: 'rm', width: 14 },
    { header: 'Payment', key: 'pay', width: 10 }, { header: 'Delivery Mode', key: 'dm', width: 12 }, { header: 'Status', key: 'st', width: 14 },
    { header: 'Freight', key: 'fr', ...money }, { header: 'Loading', key: 'ld', ...money }, { header: 'Unloading', key: 'ul', ...money },
  ];
  if (showHandling) cols.push({ header: 'Handling', key: 'hd', ...money });
  cols.push({ header: 'Document', key: 'dc', ...money });
  if (showRisk) cols.push({ header: 'Risk', key: 'rk', ...money });
  cols.push(
    { header: 'ODA', key: 'oda', ...money }, { header: 'Door Pickup', key: 'dp', ...money }, { header: 'Door Delivery', key: 'dd', ...money },
    { header: 'Sub Total', key: 'sub', ...money }, { header: 'GST', key: 'gst', ...money }, { header: 'Round Off', key: 'ro', ...money },
    { header: 'Net Amount', key: 'net', ...money }, { header: 'Received Vehicle', key: 'rv', width: 16 },
    { header: 'Received At', key: 'ra', width: 18 }, { header: 'Delivery Phone', key: 'dph', width: 14 },
    { header: 'Delivery Date', key: 'ddt', width: 12 }, { header: 'Full Delivery (Verified)', key: 'ver', width: 14 }
  );
  await sendXlsx(res, `parcels-${new Date().toISOString().slice(0, 10)}.xlsx`, [{
    name: 'Parcels', columns: cols,
    rows: rows.map(p => ({
      lr: p.lr_no, bd: p.booking_date, from: p.from_name, to: p.to_name,
      sn: p.sender_name, sm: p.sender_mobile, rn: p.receiver_name, rm: p.receiver_mobile,
      pay: p.payment_type, dm: p.delivery_mode, st: p.status,
      fr: n(p.freight), ld: n(p.loading), ul: n(p.unloading), hd: n(p.handling), dc: n(p.document), rk: n(p.risk),
      oda: n(p.oda), dp: n(p.door_pickup), dd: n(p.door_delivery), sub: n(p.sub_total), gst: n(p.gst), ro: n(p.round_off), net: n(p.net_amount),
      rv: p.receive_vehicle_no || '', ra: p.received_at || '', dph: p.delivery_phone || '',
      ddt: p.delivery_date ? String(p.delivery_date).slice(0, 10) : '', ver: Number(p.delivery_verified) ? 'Yes' : '',
    })),
  }]);
}));

app.get('/booking', auth, wrap((req, res) => renderParcelsPage(req, res, ['today', 'to_load', 'loaded', 'cancelled'].includes(req.query.view) ? req.query.view : 'today')));
app.get('/delivery', auth, (req, res) => res.redirect('/delivery/receive'));
app.get('/delivery/receive', auth, wrap((req, res) => renderParcelsPage(req, res, 'incoming')));
app.get('/delivery/deliver', auth, wrap((req, res) => renderParcelsPage(req, res, 'stock')));
app.get('/delivery/done', auth, wrap((req, res) => renderParcelsPage(req, res, 'delivered_today')));
app.get('/delivery/hub-transfers', auth, wrap((req, res) => renderParcelsPage(req, res, 'hub_transfers')));
app.get('/parcels', auth, wrap((req, res) => renderParcelsPage(req, res)));

// ---------- modular route groups ----------
registerParcelRoutes(app, { pool, q, getBranches, backTo });
registerOpsRoutes(app, { pool, q, getBranches, resolveBranch, resolveScope, readDateFilter, TRIP_SELECT, sqlMonthExpr, sendXlsx, money });
registerAdminRoutes(app, { pool, q, getBranches, invalidateBranches, invalidateSettingsCache, sqlDateExpr, sqlMonthExpr });
registerManagementRoutes(app, { pool, q, getBranches, invalidateBranches, resolveBranch, sqlDateExpr, sqlMonthExpr });
registerExtraRoutes(app, { pool, q, getBranches, resolveBranch, resolveScope, backTo, cleanFileName, sendXlsx, money, readDateFilter, isDay });

app.get('/api/health', (req, res) => res.json({ message: 'Node.js running on Vercel', status: 'ok' }));
app.get('/soon/:name', auth, (req, res) => {
  if (req.params.name === 'contacts') return res.redirect('/contacts');
  if (req.params.name === 'vehicles') return res.redirect('/vehicles');
  res.render('soon', { title: 'This page', active: req.params.name });
});
app.use((req, res) => res.status(404).render('error', { message: 'Page not found.' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { message: 'Something went wrong. Please try again.' });
});

const port = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(port, () => console.log(`Running on http://localhost:${port}`));
  Promise.all([getBranches(), ...Array.from({ length: 6 }, () => pool.query('SELECT 1'))]).catch(() => {});
}
module.exports = { app, pool, getBranches };
