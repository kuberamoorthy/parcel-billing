const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const fs = require('fs');
const { getDbConfig } = require('./db');
const {
  num, r2, BILL_FEE_RS,
  BOOKING_EARN_CATS, DELIVERY_EARN_CATS,
  BOOKING_LEDGER_CATS, DELIVERY_LEDGER_CATS,
  sumCats, rowsToMap,
  isAdmin, isMainBranch, isSuperAdmin, isHubOrAdmin, auth, wrap,
  logActivity, insertBranchLedger, recordBookingLedger, markParcelDelivered, cancelParcelLedger,
  normalizeItems, calcBill, rupeesInWords,
  ensureExtendedTables, getAppSettings, buildUpiPaymentInfo,
  getChargeConfig, parseAttachmentDataUrl, getHubCommissionOverview,
} = require('./helpers');
const { sendXlsx, money } = require('./export');
const { registerExtraRoutes } = require('./routes_extra');
const { registerManagementRoutes } = require('./routes_manage');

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
  const rows = await q('SELECT id, code, name, is_hub FROM branches ORDER BY is_hub DESC, name');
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
  res.locals.appSettings = {
    upi_id: '',
    upi_name: 'System Admin',
    admin_pay_note: '',
    has_admin_qr: false,
    admin_qr_ver: '1',
    hub_upi_id: '',
    hub_upi_name: 'Pondicherry Main HUB',
  };
  if (req.path === '/api/health' || req.path === '/style.css' || req.path === '/booking.js') {
    return next();
  }
  try {
    const s = await getAppSettings(pool);
    res.locals.appSettings = s;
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
     FROM users u
     LEFT JOIN branches b ON b.id = u.branch_id
     WHERE u.username = ? AND u.is_active = 1`,
    [String(req.body.username || '').trim()]
  );
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.password_hash))) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.status(401).render('login', { error: 'Wrong username or password.' });
  }
  const mainBranch = u.branch_code === 'PDY' || Number(u.is_hub) === 1;
  req.session.user = {
    id: u.id,
    name: u.full_name,
    username: u.username,
    role: u.role,
    branch_id: u.branch_id,
    branch_name: u.branch_name || 'Admin',
    branch_code: u.branch_code || 'ADM',
    is_hub: mainBranch,
    is_main_branch: mainBranch && u.role !== 'staff',
    is_admin: u.role === 'admin',
    is_super_admin: u.role === 'admin',
  };
  await Promise.all([
    q('UPDATE users SET last_login_at = NOW() WHERE id = ?', [u.id]),
    logActivity(pool, {
      userId: u.id,
      branchId: u.branch_id,
      action: 'LOGIN',
      entityType: 'USER',
      entityId: u.id,
      details: `${u.username} (${u.role}) signed in`,
      ip: req.ip,
    }),
  ]);
  res.redirect(u.role === 'admin' ? '/admin' : '/');
}));
app.get('/logout', wrap(async (req, res) => {
  const u = req.session.user;
  if (u) {
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'LOGOUT',
      entityType: 'USER', entityId: u.id, details: `${u.username} signed out`, ip: req.ip,
    });
  }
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
  const [
    [sr],
    upcomingTrips,
    [tripStatsRow],
    hubNetRows,
    pendingTransfers,
  ] = await Promise.all([
    q(
      `SELECT
         COALESCE(SUM(from_branch_id=? AND status<>'CANCELLED'),0) AS total_bookings_c,
         COALESCE(SUM(from_branch_id=? AND DATE(booking_date)=CURDATE() AND status<>'CANCELLED'),0) AS today_c,
         COALESCE(SUM(from_branch_id=? AND status='BOOKED'),0) AS to_load_c,
         COALESCE(SUM(from_branch_id=? AND status='IN_TRANSIT'),0) AS loaded_c,
         COALESCE(SUM(to_branch_id=? AND status IN ('BOOKED','IN_TRANSIT')),0) AS incoming_c,
         COALESCE(SUM(to_branch_id=? AND status='RECEIVED'),0) AS stock_c,
         COALESCE(SUM(to_branch_id=? AND status='DELIVERED' AND DATE(delivered_at)=CURDATE()),0) AS delivered_today_c,
         COALESCE(SUM(status='HUB_TRANSFER'),0) AS hub_transfers_c,
         COALESCE(SUM(status='CANCELLED'),0) AS cancelled_c
       FROM parcels WHERE from_branch_id=? OR to_branch_id=?`,
      [b, b, b, b, b, b, b, b, b]
    ),
    superScope
      ? q(`${TRIP_SELECT} WHERE t.status='DISPATCHED' ORDER BY t.dispatched_at DESC, t.id DESC LIMIT 20`)
      : q(`${TRIP_SELECT} WHERE t.status='DISPATCHED' AND (t.to_branch_id=? OR t.from_branch_id=?) ORDER BY (t.to_branch_id=?) DESC, t.dispatched_at DESC, t.id DESC LIMIT 20`, [b, b, b]),
    superScope
      ? q(
          `SELECT COUNT(*) AS total_trips,
             COALESCE(SUM(t.status='DISPATCHED'),0) AS dispatched,
             COALESCE(SUM(t.status='ARRIVED'),0) AS arrived,
             COALESCE(SUM(t.status='DISPATCHED' AND t.to_branch_id=?),0) AS incoming_active,
             COALESCE(SUM(t.status='DISPATCHED' AND t.from_branch_id=?),0) AS outgoing_active,
             (SELECT COUNT(*) FROM parcels p WHERE p.trip_id IS NOT NULL) AS loaded_parcels
           FROM trips t`,
          [b, b]
        )
      : q(
          `SELECT COUNT(*) AS total_trips,
             COALESCE(SUM(t.status='DISPATCHED'),0) AS dispatched,
             COALESCE(SUM(t.status='ARRIVED'),0) AS arrived,
             COALESCE(SUM(t.status='DISPATCHED' AND t.to_branch_id=?),0) AS incoming_active,
             COALESCE(SUM(t.status='DISPATCHED' AND t.from_branch_id=?),0) AS outgoing_active,
             (SELECT COUNT(*) FROM parcels p JOIN trips t2 ON t2.id=p.trip_id WHERE t2.from_branch_id=? OR t2.to_branch_id=?) AS loaded_parcels
           FROM trips t WHERE t.from_branch_id=? OR t.to_branch_id=?`,
          [b, b, b, b, b, b]
        ),
    superScope
      ? q(
          `SELECT COUNT(*) total_parcels,
             SUM(status='HUB_TRANSFER') pending_transfers,
             SUM(status='IN_TRANSIT') in_transit
           FROM parcels`
        )
      : Promise.resolve([]),
    superScope
      ? q(
          `SELECT p.*, fb.name from_name, tb.name to_name
           FROM parcels p
           JOIN branches fb ON fb.id=p.from_branch_id
           JOIN branches tb ON tb.id=p.to_branch_id
           WHERE p.status='HUB_TRANSFER'
           ORDER BY p.transferred_at DESC, p.id DESC LIMIT 10`
        )
      : Promise.resolve([]),
  ]);

  const stats = {};
  for (const k of ['total_bookings', 'today', 'to_load', 'loaded', 'incoming', 'stock', 'delivered_today', 'hub_transfers', 'cancelled']) {
    stats[k] = { c: Number(sr[k + '_c'] || 0) };
  }
  const tripOverview = {
    total_trips: Number(tripStatsRow.total_trips || 0),
    dispatched: Number(tripStatsRow.dispatched || 0),
    arrived: Number(tripStatsRow.arrived || 0),
    incoming_active: Number(tripStatsRow.incoming_active || 0),
    outgoing_active: Number(tripStatsRow.outgoing_active || 0),
    loaded_parcels: Number(tripStatsRow.loaded_parcels || 0),
  };
  const hubSummary = superScope ? { net: hubNetRows[0], pendingTransfers } : null;

  // Cards with parcel count, number of items and amount (same look as the reference dashboard)
  const cardKeys = ['today', 'to_load', 'loaded', 'incoming', 'stock', 'delivered_today'];
  const cardRows = await Promise.all(cardKeys.map(k => {
    let w = VIEWS[k].w;
    if (k === 'today') w += ' AND DATE(p.booking_date)=CURDATE()';
    if (k === 'delivered_today') w += ' AND DATE(p.delivered_at)=CURDATE()';
    return q(
      `SELECT COUNT(*) c, COALESCE(SUM(p.net_amount),0) amt,
         COALESCE(SUM((SELECT COALESCE(SUM(pi.qty),0) FROM parcel_items pi WHERE pi.parcel_id=p.id)),0) items
       FROM parcels p WHERE ${w}`, bind(w, b));
  }));
  const cards = {};
  cardKeys.forEach((k, i) => { cards[k] = { c: Number(cardRows[i][0].c), amt: Number(cardRows[i][0].amt), items: Number(cardRows[i][0].items) }; });

  // The two money figures that matter: what we collect / earn, and what we owe the company.
  const [collectRows, earnRows, balRows] = await Promise.all([
    q(`SELECT COALESCE(SUM(net_amount),0) toCollect FROM parcels
       WHERE to_branch_id=? AND payment_type='TO_PAY' AND status IN ('BOOKED','IN_TRANSIT','RECEIVED','HUB_TRANSFER')`, [b]),
    q(`SELECT COALESCE(-SUM(amount),0) earnToday FROM ledger_entries
       WHERE branch_id=? AND DATE(entry_date)=CURDATE() AND category IN ('BOOKING_COMMISSION','DELIVERY_COMMISSION')`, [b]),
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
    } catch (_) { /* keep ledger balance */ }
  }
  const upiPayment = await buildUpiPaymentInfo({ upiId: payeeUpi, upiName: payeeUpiName, amount: payable, branchName: u.branch_name });
  const money2 = {
    toCollect: r2(toCollect), earnToday: r2(earnToday), payable: r2(payable),
    payeeName, upiPayment, adminQr: isHubUser && !upiPayment.configured && settings.has_admin_qr,
  };

  res.render('dashboard', {
    cards, money2,
    stats,
    upcomingTrips,
    tripOverview,
    hubSummary,
    ok: req.query.msg || null,
    error: req.query.err || null,
    active: 'dashboard',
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

  // Supporting files (photos / PDF) attached with the booking. Checked before anything is saved.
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
        c.sub_total, c.gst, c.round_off, c.net_amount, [b.remarks, b.extra_info].map(x => String(x || '').trim()).filter(Boolean).join(' | ').slice(0, 255), u.id, unloadingAtDelivery ? 1 : 0]
    );
    for (const i of items) {
      await conn.query(
        `INSERT INTO parcel_items (parcel_id, price_based, article, description, item_value, weight, qty, unit_price, freight_amount)
         VALUES (?,?,?,?,?,?,?,?,?)`,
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
      parcelId: ins.insertId,
      lr,
      fromBranchId: fromBranch,
      toBranchId: toBranch,
      userId: u.id,
      paymentType: b.payment_type,
      c,
      bookingCommPct: br.booking_commission_pct,
      unloadingAtDelivery,
    });
    await logActivity(conn, {
      userId: u.id,
      branchId: fromBranch,
      action: 'BOOK_PARCEL',
      entityType: 'PARCEL',
      entityId: ins.insertId,
      details: `${lr}: ${br.name} -> ${toBr ? toBr.name : toBranch} (${b.payment_type}, ${deliveryMode}, ₹${c.net_amount})`,
      ip: req.ip,
    });
    await conn.commit();
    res.redirect('/parcel/' + ins.insertId + '?new=1');
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}));

// ---------- parcel list / detail / status ----------
const networkWhere = w => w
  .replace(/ AND \(p\.from_branch_id=\? OR p\.to_branch_id=\?\)/, '')
  .replace(/\(p\.from_branch_id=\? OR p\.to_branch_id=\?\)/, '1=1')
  .replace(/p\.(from|to)_branch_id=\? AND /, '')
  .replace(/ AND p\.(from|to)_branch_id=\?/, '');

const PAGE_PATH = {
  incoming: '/delivery/receive',
  stock: '/delivery/deliver',
  delivered_today: '/delivery/done',
  hub_transfers: '/delivery/hub-transfers',
  today: '/booking?view=today',
  to_load: '/booking?view=to_load',
  loaded: '/booking?view=loaded',
  cancelled: '/booking?view=cancelled',
  all: '/parcels?view=all',
};

// Pondicherry hub sees its own branch by default and one chosen branch at a time.
// Admin sees the whole network unless a branch is chosen.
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

// Safe "go back" address (same site only) with an optional message.
function backTo(req, kind, msg) {
  try {
    const url = new URL(req.get('Referrer') || '/parcels', 'http://local.invalid');
    url.searchParams.delete('msg');
    url.searchParams.delete('err');
    if (kind && msg) url.searchParams.set(kind, msg);
    return url.pathname + url.search;
  } catch (_) {
    return '/parcels';
  }
}

const DATE_COL = {
  today: 'p.booking_date',
  all: 'p.booking_date',
  delivered_today: 'p.delivered_at',
  cancelled: 'COALESCE(p.cancelled_at, p.booking_date)',
};
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

// Reads the date filter from the address. Default = today only. History appears only when asked for.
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
    if (viewKey === 'hub_transfers' && hubScope && (hubOwn || !filterBranch)) {
      where = "p.status='HUB_TRANSFER'";            // the hub handles every transfer sent to it
    } else if (filterBranch) {
      where = v.w; params = bind(v.w, filterBranch);
    } else {
      where = networkWhere(v.w);
    }
  } else if (filterBranch) {
    title = hubScope ? 'Branch Parcels' : 'All Parcels';
    where = '(p.from_branch_id=? OR p.to_branch_id=?)'; params = [filterBranch, filterBranch];
  } else {
    title = 'All Network Parcels';
    where = '1=1';
  }
  if (search) {
    const like = '%' + search + '%';
    where = `(${where}) AND (p.lr_no LIKE ? OR p.sender_name LIKE ? OR p.receiver_name LIKE ? OR p.sender_mobile LIKE ? OR p.receiver_mobile LIKE ?)`;
    params = params.concat([like, like, like, like, like]);
    title = 'Search results: ' + title;
  }

  // Date filter: today by default, the chosen range when selected. A bill search looks through all dates.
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

const PARCEL_LIST_SQL = where => `SELECT p.*, fb.name from_name, tb.name to_name FROM parcels p
     JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id
     WHERE ${where} ORDER BY p.id DESC`;

async function renderParcelsPage(req, res, forcedView = null) {
  const f = await buildParcelFilter(req, forcedView);
  const rows = await q(PARCEL_LIST_SQL(f.where) + ' LIMIT 200', f.params);
  if (f.search && rows.length === 1) return res.redirect('/parcel/' + rows[0].id);

  const view = f.viewKey || (f.search ? '' : 'all');
  const section = ['today', 'to_load', 'loaded', 'cancelled'].includes(view)
    ? 'booking'
    : ['incoming', 'stock', 'delivered_today', 'hub_transfers'].includes(view)
      ? 'delivery'
      : '';
  const listSummary = {
    count: rows.length,
    amount: r2(rows.reduce((s, p) => s + Number(p.net_amount || 0), 0)),
    freight: r2(rows.reduce((s, p) => s + Number(p.freight || 0), 0)),
    paidAmt: r2(rows.filter(p => p.payment_type === 'PAID').reduce((s, p) => s + Number(p.net_amount || 0), 0)),
    topayAmt: r2(rows.filter(p => p.payment_type === 'TO_PAY').reduce((s, p) => s + Number(p.net_amount || 0), 0)),
  };
  const pagePath = PAGE_PATH[view] || '/parcels';
  const basePath = pagePath.split('?')[0];
  const needsViewParam = !!view && pagePath.includes('?');
  res.render('parcels', {
    rows, title: f.title, view, section, branches: f.branches, filterBranch: f.filterBranch, hubScope: f.hubScope, listSummary,
    q: f.search, basePath, needsViewParam,
    dateMode: f.dateMode, dateFrom: f.dateFrom, dateTo: f.dateTo,
    ok: req.query.msg || null,
    error: req.query.err || null,
    active: section || 'parcels',
  });
}

app.get('/export/parcels.xlsx', auth, wrap(async (req, res) => {
  const f = await buildParcelFilter(req);
  const rows = await q(PARCEL_LIST_SQL(f.where) + ' LIMIT 20000', f.params);
  const n = v => Number(v || 0);
  await sendXlsx(res, `parcels-${new Date().toISOString().slice(0, 10)}.xlsx`, [{
    name: 'Parcels',
    columns: [
      { header: 'LR No', key: 'lr', width: 15 }, { header: 'Booking Date', key: 'bd', width: 18 },
      { header: 'From', key: 'from', width: 16 }, { header: 'To', key: 'to', width: 16 },
      { header: 'Sender', key: 'sn', width: 20 }, { header: 'Sender Mobile', key: 'sm', width: 14 },
      { header: 'Receiver', key: 'rn', width: 20 }, { header: 'Receiver Mobile', key: 'rm', width: 14 },
      { header: 'Payment', key: 'pay', width: 10 }, { header: 'Delivery Mode', key: 'dm', width: 12 }, { header: 'Status', key: 'st', width: 14 },
      { header: 'Freight', key: 'fr', ...money }, { header: 'Loading', key: 'ld', ...money }, { header: 'Unloading', key: 'ul', ...money },
      { header: 'Handling', key: 'hd', ...money }, { header: 'Document', key: 'dc', ...money }, { header: 'Risk', key: 'rk', ...money },
      { header: 'ODA', key: 'oda', ...money }, { header: 'Door Pickup', key: 'dp', ...money }, { header: 'Door Delivery', key: 'dd', ...money },
      { header: 'Sub Total', key: 'sub', ...money }, { header: 'GST', key: 'gst', ...money }, { header: 'Round Off', key: 'ro', ...money },
      { header: 'Net Amount', key: 'net', ...money },
      { header: 'Received Vehicle', key: 'rv', width: 16 }, { header: 'Received At', key: 'ra', width: 18 },
      { header: 'Delivery Phone', key: 'dph', width: 14 }, { header: 'Delivery Date', key: 'ddt', width: 12 }, { header: 'Full Delivery (Verified)', key: 'ver', width: 14 },
    ],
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

// Hub / admin: verify deliveries made by branches. "Full Delivery" shows only after this.
app.get('/delivery/verify', auth, wrap(async (req, res) => {
  await ensureExtendedTables(pool);
  const u = req.session.user;
  if (!isHubOrAdmin(u)) return res.status(403).render('error', { message: 'Only the main hub can verify deliveries.' });
  const branches = await getBranches();
  const asked = Number(req.query.branch || 0);
  const filterBranch = branches.some(x => Number(x.id) === asked) ? asked : '';
  const scope = filterBranch ? ' AND (p.from_branch_id=? OR p.to_branch_id=?)' : '';
  const sp = filterBranch ? [filterBranch, filterBranch] : [];
  const sel = `SELECT p.*, fb.name from_name, tb.name to_name, du.full_name delivered_by_name
     FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id
     LEFT JOIN users du ON du.id=p.delivered_by`;
  const [pending, verified] = await Promise.all([
    q(`${sel} WHERE p.status='DELIVERED' AND p.delivery_verified=0 AND p.delivery_phone IS NOT NULL${scope} ORDER BY p.delivered_at DESC LIMIT 200`, sp),
    q(`${sel} WHERE p.status='DELIVERED' AND p.delivery_verified=1${scope} ORDER BY p.delivery_verified_at DESC LIMIT 30`, sp),
  ]);
  res.render('verify_delivery', {
    pending, verified, branches, filterBranch,
    ok: req.query.msg || null, error: req.query.err || null,
    active: 'verify_delivery',
  });
}));

app.post('/parcel/:id/verify-delivery', auth, wrap(async (req, res) => {
  await ensureExtendedTables(pool);
  const u = req.session.user;
  if (!isHubOrAdmin(u)) return res.status(403).render('error', { message: 'Only the main hub can verify deliveries.' });
  const [r] = await pool.query(
    `UPDATE parcels SET delivery_verified=1, delivery_verified_by=?, delivery_verified_at=NOW()
     WHERE id=? AND status='DELIVERED' AND delivery_verified=0`, [u.id, req.params.id]);
  if (r.affectedRows) {
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'VERIFY_DELIVERY', entityType: 'PARCEL',
      entityId: Number(req.params.id), details: 'Delivery verified by hub', ip: req.ip,
    });
  }
  res.redirect(backTo(req, r.affectedRows ? 'msg' : 'err', r.affectedRows ? 'Delivery verified. It now shows as Full Delivery.' : 'Nothing to verify.'));
}));

async function getParcel(id, user) {
  await ensureExtendedTables(pool);
  const scopeSql = isHubOrAdmin(user) ? '' : ' AND (p.from_branch_id=? OR p.to_branch_id=?)';
  const params = isHubOrAdmin(user) ? [id] : [id, user.branch_id, user.branch_id];
  const [p] = await q(
    `SELECT p.*, fb.name from_name, fb.code from_code, tb.name to_name, tb.code to_code,
       u.full_name booked_by, du.full_name delivered_by_name, tu.full_name transferred_by_name,
       tr.trip_no, tr.vehicle_no
     FROM parcels p
     JOIN branches fb ON fb.id=p.from_branch_id
     JOIN branches tb ON tb.id=p.to_branch_id
     JOIN users u ON u.id=p.created_by
     LEFT JOIN users du ON du.id=p.delivered_by
     LEFT JOIN users tu ON tu.id=p.transferred_by
     LEFT JOIN trips tr ON tr.id=p.trip_id
     WHERE p.id=?${scopeSql}`,
    params
  );
  return p;
}

app.get('/parcel/:id', auth, wrap(async (req, res) => {
  await ensureExtendedTables(pool);
  const [p, items, attachments] = await Promise.all([
    getParcel(req.params.id, req.session.user),
    q('SELECT * FROM parcel_items WHERE parcel_id=?', [req.params.id]),
    q('SELECT id, file_name, mime, size_bytes, uploaded_at FROM parcel_attachments WHERE parcel_id=? ORDER BY id', [req.params.id]),
  ]);
  if (!p) return res.status(404).render('error', { message: 'Parcel not found for your branch.' });
  let distribution = null;
  if (p.payment_type !== 'FREE') {
    const [[fb]] = [await q('SELECT booking_commission_pct pct FROM branches WHERE id=?', [p.from_branch_id])];
    const [[tb]] = [await q('SELECT delivery_commission_pct pct, name FROM branches WHERE id=?', [p.to_branch_id])];
    const bookPct = Number((fb && fb.pct) || 0);
    const deliverPct = Number((tb && tb.pct) || 0);
    const rows = items.map(i => {
      const freight = Number(i.freight_amount || 0);
      const book = r2(freight * bookPct / 100);
      const deliver = r2(freight * deliverPct / 100);
      return { article: i.article, freight, book, deliver, company: r2(freight - book - deliver) };
    });
    const sum = k => r2(rows.reduce((t, r) => t + r[k], 0));
    distribution = {
      rows, bookPct, deliverPct, deliverName: tb ? tb.name : p.to_name,
      total: { freight: sum('freight'), book: sum('book'), deliver: sum('deliver'), company: sum('company') },
    };
  }
  res.render('bill', {
    p,
    items,
    attachments,
    distribution,
    netInWords: rupeesInWords(p.net_amount),
    isNew: !!req.query.new,
    ok: req.query.msg || null,
    error: req.query.err || null,
    active: 'parcels',
  });
}));

async function changeStatus(req, res, { side, from, to, actionName, ledger, validate, after, okMsg }) {
  await ensureExtendedTables(pool);
  const u = req.session.user;
  if (validate) {
    const bad = validate(req);
    if (bad) return res.redirect(backTo(req, 'err', bad));
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const col = side === 'from' ? 'from_branch_id' : 'to_branch_id';
    const sql = isHubOrAdmin(u)
      ? 'SELECT * FROM parcels WHERE id=? FOR UPDATE'
      : `SELECT * FROM parcels WHERE id=? AND ${col}=? FOR UPDATE`;
    const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id];
    const [[p]] = await conn.query(sql, params);
    const allowedFrom = isHubOrAdmin(u) && to === 'DELIVERED'
      ? ['BOOKED', 'IN_TRANSIT', 'RECEIVED', 'HUB_TRANSFER']
      : isHubOrAdmin(u) && to === 'RECEIVED'
        ? ['BOOKED', 'IN_TRANSIT', 'HUB_TRANSFER']
        : from;
    if (!p || !allowedFrom.includes(p.status)) {
      await conn.rollback();
      return res.redirect(backTo(req, 'err', 'That parcel cannot be updated now.'));
    }
    if (to === 'DELIVERED') {
      await markParcelDelivered(conn, p, u, { demurrage: num(req.body.demurrage) });
    } else {
      await conn.query('UPDATE parcels SET status=? WHERE id=?', [to, p.id]);
    }
    if (ledger) await ledger(conn, p, u);
    if (after) await after(conn, p, u);
    await logActivity(conn, {
      userId: u.id,
      branchId: u.branch_id || p.to_branch_id,
      action: actionName,
      entityType: 'PARCEL',
      entityId: p.id,
      details: `${p.lr_no}: ${p.status} -> ${to}`,
      ip: req.ip,
    });
    await conn.commit();
    const done = typeof okMsg === 'function' ? okMsg(u) : okMsg;
    res.redirect(backTo(req, done ? 'msg' : null, done));
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

app.post('/parcel/:id/load', auth, wrap((req, res) => changeStatus(req, res, { side: 'from', from: ['BOOKED'], to: 'IN_TRANSIT', actionName: 'LOAD_PARCEL' })));
const toDbTime = v => String(v).replace('T', ' ') + ':00';
const validateReceive = req => {
  const vehicle = String(req.body.vehicle_no || '').trim();
  if (!/^[A-Za-z0-9 -]{4,20}$/.test(vehicle)) return 'Enter the vehicle number to receive the parcel.';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(req.body.received_at || ''))) return 'Enter the receiving date and time.';
  if (!req.body.confirm_checked) return 'Tick the check box after checking the material.';
  return null;
};
const validateDeliver = req => {
  if (!/^[0-9+ -]{8,15}$/.test(String(req.body.delivery_phone || '').trim())) return 'Enter the customer phone number to deliver.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(req.body.delivery_date || ''))) return 'Enter the delivery date.';
  return null;
};
app.post('/parcel/:id/receive', auth, wrap((req, res) => changeStatus(req, res, {
  side: 'to', from: ['BOOKED', 'IN_TRANSIT'], to: 'RECEIVED', actionName: 'RECEIVE_PARCEL',
  validate: validateReceive,
  okMsg: 'Parcel received.',
  after: (conn, p, u) => conn.query(
    'UPDATE parcels SET receive_vehicle_no=?, received_at=?, received_by=? WHERE id=?',
    [String(req.body.vehicle_no).trim().toUpperCase(), toDbTime(req.body.received_at), u.id, p.id]),
})));
app.post('/parcel/:id/deliver', auth, wrap((req, res) => changeStatus(req, res, {
  side: 'to', from: ['RECEIVED'], to: 'DELIVERED', actionName: 'DELIVER_PARCEL',
  validate: validateDeliver,
  okMsg: u => (isHubOrAdmin(u) ? 'Parcel delivered.' : 'Parcel delivered. Waiting for hub verification.'),
  after: (conn, p, u) => {
    const hubDelivers = isHubOrAdmin(u);   // the hub does not need to verify its own delivery
    return conn.query(
      `UPDATE parcels SET delivery_phone=?, delivery_date=?, delivery_verified=?,
         delivery_verified_by=?, delivery_verified_at=${hubDelivers ? 'NOW()' : 'NULL'} WHERE id=?`,
      [String(req.body.delivery_phone).trim(), req.body.delivery_date, hubDelivers ? 1 : 0, hubDelivers ? u.id : null, p.id]);
  },
})));

app.post('/parcel/:id/transfer-hub', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const reason = String(req.body.reason || 'Undeliverable at branch — transferred to Pondicherry HUB').trim().slice(0, 255);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const sql = isHubOrAdmin(u)
      ? 'SELECT * FROM parcels WHERE id=? FOR UPDATE'
      : 'SELECT * FROM parcels WHERE id=? AND (from_branch_id=? OR to_branch_id=?) FOR UPDATE';
    const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id, u.branch_id];
    const [[p]] = await conn.query(sql, params);
    if (!p || p.status === 'DELIVERED' || p.status === 'CANCELLED') {
      await conn.rollback();
      return res.redirect(req.get('Referrer') || '/parcels');
    }
    await conn.query(
      `UPDATE parcels SET status='HUB_TRANSFER', transferred_to_hub=1, hub_transfer_reason=?, transferred_at=NOW(), transferred_by=? WHERE id=?`,
      [reason, u.id, p.id]
    );
    await logActivity(conn, {
      userId: u.id,
      branchId: u.branch_id,
      action: 'TRANSFER_TO_HUB',
      entityType: 'PARCEL',
      entityId: p.id,
      details: `${p.lr_no} transferred to HUB: ${reason}`,
      ip: req.ip,
    });
    await conn.commit();
    res.redirect(req.get('Referrer') || '/parcels');
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

app.post('/parcel/:id/cancel', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const reason = String(req.body.reason || 'Cancelled by branch/admin').trim().slice(0, 255);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const sql = isHubOrAdmin(u)
      ? 'SELECT * FROM parcels WHERE id=? FOR UPDATE'
      : 'SELECT * FROM parcels WHERE id=? AND from_branch_id=? FOR UPDATE';
    const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id];
    const [[p]] = await conn.query(sql, params);
    if (!p || p.status === 'CANCELLED' || (p.status === 'DELIVERED' && !isHubOrAdmin(u))) {
      await conn.rollback();
      return res.redirect(req.get('Referrer') || '/parcels');
    }
    await cancelParcelLedger(conn, p, u, reason);
    await logActivity(conn, {
      userId: u.id,
      branchId: u.branch_id || p.from_branch_id,
      action: 'CANCEL_PARCEL',
      entityType: 'PARCEL',
      entityId: p.id,
      details: `${p.lr_no} cancelled: ${reason}`,
      ip: req.ip,
    });
    await conn.commit();
    res.redirect(req.get('Referrer') || '/parcels');
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

// ---------- trips ----------

// Trips list: search + route + status + date filters. Default = today's trips only.
async function buildTripFilter(req) {
  const { u, hubScope, branches, filterBranch } = await resolveScope(req);
  const search = String(req.query.q || '').trim().slice(0, 60);
  const status = ['DISPATCHED', 'ARRIVED'].includes(req.query.status) ? req.query.status : '';
  const route = /^(\d+)-(\d+)$/.exec(String(req.query.route || ''));
  const conds = [];
  let params = [];
  if (filterBranch) { conds.push('(t.from_branch_id=? OR t.to_branch_id=?)'); params.push(filterBranch, filterBranch); }
  if (status) { conds.push('t.status=?'); params.push(status); }
  if (route) { conds.push('t.from_branch_id=? AND t.to_branch_id=?'); params.push(Number(route[1]), Number(route[2])); }
  if (search) {
    const like = '%' + search + '%';
    conds.push('(t.trip_no LIKE ? OR t.vehicle_no LIKE ? OR t.driver_name LIKE ? OR fb.name LIKE ? OR tb.name LIKE ?)');
    params.push(like, like, like, like, like);
  }
  const df = readDateFilter(req);
  if (df.mode === 'range') { conds.push('DATE(t.dispatched_at) BETWEEN ? AND ?'); params.push(df.from, df.to); }
  else if (df.mode === 'today' && !search) { conds.push('DATE(t.dispatched_at)=CURDATE()'); }
  return {
    u, hubScope, branches, filterBranch, search, status, route: route ? route[0] : '',
    where: conds.length ? conds.join(' AND ') : '1=1', params,
    dateMode: df.mode, dateFrom: df.from, dateTo: df.to,
  };
}

app.get('/trips', auth, wrap(async (req, res) => {
  const f = await buildTripFilter(req);
  const trips = await q(`${TRIP_SELECT} WHERE ${f.where} ORDER BY t.id DESC LIMIT 300`, f.params);
  const routes = await q(
    `SELECT DISTINCT t.from_branch_id fid, t.to_branch_id tid, fb.name fname, tb.name tname
     FROM trips t JOIN branches fb ON fb.id=t.from_branch_id JOIN branches tb ON tb.id=t.to_branch_id
     ${f.filterBranch ? 'WHERE t.from_branch_id=? OR t.to_branch_id=?' : ''} ORDER BY fb.name, tb.name`,
    f.filterBranch ? [f.filterBranch, f.filterBranch] : []
  );
  const tripSummary = {
    total: trips.length,
    active: trips.filter(t => t.status === 'DISPATCHED').length,
    done: trips.filter(t => t.status === 'ARRIVED').length,
    parcels: trips.reduce((s, t) => s + Number(t.cnt || 0), 0),
    topay: r2(trips.reduce((s, t) => s + Number(t.topay || 0), 0)),
  };
  res.render('trips', {
    trips, routes, tripSummary,
    hubScope: f.hubScope, branches: f.branches, filterBranch: f.filterBranch,
    q: f.search, status: f.status, route: f.route,
    dateMode: f.dateMode, dateFrom: f.dateFrom, dateTo: f.dateTo,
    ok: req.query.msg || null, error: req.query.err || null,
    active: 'trips',
  });
}));

app.get('/export/trips.xlsx', auth, wrap(async (req, res) => {
  const f = await buildTripFilter(req);
  const trips = await q(`${TRIP_SELECT} WHERE ${f.where} ORDER BY t.id DESC LIMIT 20000`, f.params);
  await sendXlsx(res, `trips-${new Date().toISOString().slice(0, 10)}.xlsx`, [{
    name: 'Trips',
    columns: [
      { header: 'Trip No', key: 'no', width: 16 }, { header: 'Vehicle', key: 'v', width: 14 }, { header: 'Driver', key: 'dn', width: 18 },
      { header: 'Driver Mobile', key: 'dm', width: 14 }, { header: 'From', key: 'f', width: 16 }, { header: 'To', key: 't', width: 16 },
      { header: 'Dispatched', key: 'd', width: 18 }, { header: 'Arrived', key: 'a', width: 18 }, { header: 'Status', key: 's', width: 12 },
      { header: 'Parcels', key: 'c', width: 9 }, { header: 'To Pay Amount', key: 'tp', ...money },
    ],
    rows: trips.map(t => ({ no: t.trip_no, v: t.vehicle_no, dn: t.driver_name || '', dm: t.driver_mobile || '', f: t.from_name, t: t.to_name, d: t.dispatched_at || '', a: t.arrived_at || '', s: t.status === 'DISPATCHED' ? 'In Progress' : 'Completed', c: Number(t.cnt || 0), tp: Number(t.topay || 0) })),
  }]);
}));

async function tripForm(req, res, error = null, status = 200) {
  const u = req.session.user;
  const allBranches = await getBranches();
  const fromBranch = isAdmin(u)
    ? (Number(req.query.from || req.body.from_branch_id || 0) || (allBranches[0] ? allBranches[0].id : 0))
    : u.branch_id;
  const branches = allBranches.filter(b => b.id !== fromBranch);
  const to = Number(req.query.to || req.body.to_branch_id || 0) || '';
  const [parcels, vehicles] = await Promise.all([
    to
      ? q(`SELECT id, lr_no, receiver_name, payment_type, freight, net_amount FROM parcels
           WHERE from_branch_id=? AND to_branch_id=? AND status='BOOKED' ORDER BY id`, [fromBranch, to])
      : Promise.resolve([]),
    isHubOrAdmin(u)
      ? q('SELECT id, vehicle_no, vehicle_type, driver_name, driver_mobile FROM vehicles WHERE is_active=1 ORDER BY vehicle_no')
      : q('SELECT id, vehicle_no, vehicle_type, driver_name, driver_mobile FROM vehicles WHERE is_active=1 AND (branch_id=? OR branch_id IS NULL) ORDER BY vehicle_no', [u.branch_id]),
  ]);
  const draft = {
    vehicle_no: String(req.query.vn || req.body.vehicle_no || ''),
    driver_name: String(req.query.dn || req.body.driver_name || ''),
    driver_mobile: String(req.query.dm || req.body.driver_mobile || ''),
  };
  res.status(status).render('trip_new', { allBranches, fromBranch, branches, to, parcels, vehicles, draft, error, active: 'trips' });
}
app.get('/trips/new', auth, wrap((req, res) => tripForm(req, res)));

app.post('/trips', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const fromBranch = isAdmin(u) ? Number(req.body.from_branch_id) : u.branch_id;
  const to = Number(req.body.to_branch_id);
  const vehicle = String(req.body.vehicle_no || '').trim().toUpperCase().slice(0, 20);
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  if (!vehicle) return tripForm(req, res, 'Enter the vehicle number.', 400);
  if (!ids.length) return tripForm(req, res, 'Select at least one parcel.', 400);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[dest]] = await conn.query('SELECT id, name FROM branches WHERE id=? AND id<>?', [to, fromBranch]);
    if (!dest) { await conn.rollback(); return tripForm(req, res, 'Select a valid destination.', 400); }
    const [ok] = await conn.query(
      `SELECT id FROM parcels WHERE id IN (?) AND from_branch_id=? AND to_branch_id=? AND status='BOOKED' FOR UPDATE`,
      [ids, fromBranch, to]
    );
    if (!ok.length) { await conn.rollback(); return tripForm(req, res, 'Those parcels are no longer available to load.', 400); }
    const [ins] = await conn.query(
      `INSERT INTO trips (trip_no, vehicle_no, driver_name, driver_mobile, from_branch_id, to_branch_id, created_by, dispatched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      ['TMP' + Date.now(), vehicle, String(req.body.driver_name || '').slice(0, 100), String(req.body.driver_mobile || '').slice(0, 20), fromBranch, to, u.id]
    );
    const tripNo = `T${String(new Date().getFullYear()).slice(2)}-${String(ins.insertId).padStart(5, '0')}`;
    await conn.query('UPDATE trips SET trip_no=? WHERE id=?', [tripNo, ins.insertId]);
    await conn.query(`UPDATE parcels SET status='IN_TRANSIT', trip_id=? WHERE id IN (?)`, [ins.insertId, ok.map(r => r.id)]);
    await logActivity(conn, {
      userId: u.id, branchId: fromBranch, action: 'CREATE_TRIP',
      entityType: 'TRIP', entityId: ins.insertId, details: `${tripNo} (${vehicle}) -> ${dest.name} (${ok.length} parcels)`, ip: req.ip,
    });
    await conn.commit();
    res.redirect('/trips/' + ins.insertId + '?new=1');
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

app.get('/trips/:id', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const scopeSql = isHubOrAdmin(u) ? '' : ' AND (t.from_branch_id=? OR t.to_branch_id=?)';
  const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id, u.branch_id];
  const [[t], parcels] = await Promise.all([
    q(`${TRIP_SELECT} WHERE t.id=?${scopeSql}`, params),
    q('SELECT * FROM parcels WHERE trip_id=? ORDER BY id', [req.params.id]),
  ]);
  if (!t) return res.status(404).render('error', { message: 'Trip not found for your branch.' });
  const tot = {
    freight: r2(parcels.reduce((s, p) => s + Number(p.freight), 0)),
    topay: r2(parcels.filter(p => p.payment_type === 'TO_PAY').reduce((s, p) => s + Number(p.net_amount), 0)),
    paid: r2(parcels.filter(p => p.payment_type === 'PAID').reduce((s, p) => s + Number(p.net_amount), 0)),
  };
  res.render('trip', { t, parcels, tot, isNew: !!req.query.new, active: 'trips' });
}));

app.post('/trips/:id/arrive', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const sql = isHubOrAdmin(u)
      ? 'SELECT * FROM trips WHERE id=? FOR UPDATE'
      : 'SELECT * FROM trips WHERE id=? AND to_branch_id=? FOR UPDATE';
    const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id];
    const [[t]] = await conn.query(sql, params);
    if (t && t.status === 'DISPATCHED') {
      await conn.query(`UPDATE parcels SET status='RECEIVED' WHERE trip_id=? AND status IN ('BOOKED','IN_TRANSIT')`, [t.id]);
      await conn.query(`UPDATE trips SET status='ARRIVED', arrived_at=NOW() WHERE id=?`, [t.id]);
      await logActivity(conn, {
        userId: u.id, branchId: u.branch_id || t.to_branch_id, action: 'ARRIVE_TRIP',
        entityType: 'TRIP', entityId: t.id, details: `${t.trip_no} arrived`, ip: req.ip,
      });
    }
    await conn.commit();
    res.redirect('/trips/' + req.params.id);
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

// ---------- ledger ----------
app.get('/ledger', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const branches = await getBranches();
  const b = resolveBranch(req, branches);
  const currentBranch = branches.find(x => x.id === b) || { id: b, name: u.branch_name };
  const dSpec = sqlDateExpr(req.query.date);
  await ensureExtendedTables(pool);
  const appSettings = res.locals.appSettings || await getAppSettings(pool);

  const [todayRows, [{ o }], [{ curBal }], rows, entries, parcelEntries, compRows, companyEntries, branchPayments] = await Promise.all([
    dSpec.val ? Promise.resolve([{ d: dSpec.val }]) : q('SELECT CURDATE() d'),
    q(`SELECT COALESCE(SUM(amount),0) o FROM ledger_entries WHERE branch_id=? AND DATE(entry_date)<${dSpec.expr}`, [b, ...dSpec.p]),
    q('SELECT COALESCE(SUM(amount),0) curBal FROM ledger_entries WHERE branch_id=?', [b]),
    q(`SELECT category, SUM(amount) amt FROM ledger_entries WHERE branch_id=? AND DATE(entry_date)=${dSpec.expr} GROUP BY category`, [b, ...dSpec.p]),
    q(`SELECT * FROM ledger_entries WHERE branch_id=? AND DATE(entry_date)=${dSpec.expr} AND category IN ('HEAD_OFFICE','EXPENSE','TDS','DELIVERY_DEMURRAGE') ORDER BY id DESC`, [b, ...dSpec.p]),
    q(
      `SELECT l.*, p.lr_no, p.payment_type, fb.name from_name, tb.name to_name, u.full_name user_name
       FROM ledger_entries l
       JOIN parcels p ON p.id = l.parcel_id
       JOIN branches fb ON fb.id = p.from_branch_id
       JOIN branches tb ON tb.id = p.to_branch_id
       LEFT JOIN users u ON u.id = l.user_id
       WHERE l.branch_id=? AND DATE(l.entry_date)=${dSpec.expr} AND l.parcel_id IS NOT NULL
       ORDER BY l.id DESC LIMIT 200`,
      [b, ...dSpec.p]
    ),
    q(`SELECT category, SUM(amount) amt FROM company_ledger WHERE from_branch_id=? AND DATE(entry_date)=${dSpec.expr} GROUP BY category`, [b, ...dSpec.p]),
    q(
      `SELECT cl.*, p.lr_no, fb.name from_name, tb.name to_name
       FROM company_ledger cl
       JOIN parcels p ON p.id = cl.parcel_id
       JOIN branches fb ON fb.id = cl.from_branch_id
       JOIN branches tb ON tb.id = cl.to_branch_id
       WHERE cl.from_branch_id=? AND DATE(cl.entry_date)=${dSpec.expr}
       ORDER BY cl.id DESC LIMIT 200`,
      [b, ...dSpec.p]
    ),
    q(
      `SELECT hp.id, hp.amount, hp.upi_txn_id, hp.note, hp.status, hp.submitted_at, hp.verified_at, hp.verify_note,
         su.full_name submitted_by_name, vu.full_name verified_by_name
       FROM head_office_payments hp
       JOIN users su ON su.id=hp.submitted_by
       LEFT JOIN users vu ON vu.id=hp.verified_by
       WHERE hp.branch_id=?
       ORDER BY hp.id DESC LIMIT 15`,
      [b]
    ),
  ]);
  const date = todayRows[0].d;
  const m = rowsToMap(rows);
  const day = r2(Object.values(m).reduce((s, v) => s + v, 0));
  const companyM = rowsToMap(compRows);
  const companyTotal = r2(Object.values(companyM).reduce((s, v) => s + v, 0));
  const upiPayment = await buildUpiPaymentInfo({
    upiId: appSettings.hub_upi_id,
    upiName: appSettings.hub_upi_name,
    amount: Math.max(0, Number(curBal)),
    branchName: currentBranch.name,
  });
  res.render('ledger', {
    date,
    branches,
    selectedBranch: currentBranch,
    canSwitchBranch: isHubOrAdmin(u),
    canDirectHeadOffice: isHubOrAdmin(u),
    opening: Number(o),
    curBal: Number(curBal),
    m,
    day,
    closing: r2(Number(o) + day),
    bookingTotal: r2(sumCats(m, BOOKING_LEDGER_CATS)),
    deliveryTotal: r2(sumCats(m, DELIVERY_LEDGER_CATS)),
    entries,
    parcelEntries,
    companyM,
    companyTotal,
    companyEntries,
    branchPayments,
    upiPayment,
    ok: req.query.msg || null,
    error: req.query.err || null,
    active: 'accounts',
  });
}));

app.post('/ledger/entry', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const branches = await getBranches();
  const b = resolveBranch(req, branches);
  const cat = req.body.category;
  const amt = num(req.body.amount);
  const note = String(req.body.note || '').slice(0, 255);
  const backUrl = '/ledger' + (isHubOrAdmin(u) && b ? '?branch=' + b : '');
  if (cat === 'HEAD_OFFICE' && !isHubOrAdmin(u)) {
    return res.redirect(
      backUrl + (backUrl.includes('?') ? '&' : '?') +
      'err=' + encodeURIComponent('Admin payments must be submitted with UPI transaction ID and screenshot for Pondicherry HUB verification.')
    );
  }
  if (b && ['HEAD_OFFICE', 'EXPENSE', 'TDS', 'DELIVERY_DEMURRAGE'].includes(cat) && amt > 0) {
    const signedAmt = cat === 'DELIVERY_DEMURRAGE' ? r2(amt) : -r2(amt);
    await insertBranchLedger(pool, {
      branchId: b,
      userId: u.id,
      category: cat,
      amount: signedAmt,
      note,
    });
    await logActivity(pool, {
      userId: u.id, branchId: b, action: 'LEDGER_ENTRY',
      entityType: 'LEDGER', details: `${cat} ₹${r2(amt)} (${note || 'no note'})`, ip: req.ip,
    });
  }
  res.redirect(backUrl);
}));

// ---------- monthly report ----------
app.get('/reports', auth, wrap(async (req, res) => {
  const u = req.session.user;
  const branches = await getBranches();
  const b = resolveBranch(req, branches);
  const currentBranch = branches.find(x => x.id === b) || { id: b, name: u.branch_name };
  const mSpec = sqlMonthExpr(req.query.month);

  const [mRows, byPay, byDest, [deliv], led, [{ o }], compRows] = await Promise.all([
    mSpec.val ? Promise.resolve([{ m: mSpec.val }]) : q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"),
    q(`SELECT payment_type, COUNT(*) c, SUM(freight) f, SUM(net_amount) n FROM parcels
       WHERE from_branch_id=? AND DATE_FORMAT(booking_date,'%Y-%m')=${mSpec.expr} GROUP BY payment_type`, [b, ...mSpec.p]),
    q(`SELECT tb.name, COUNT(*) c, SUM(p.net_amount) n FROM parcels p JOIN branches tb ON tb.id=p.to_branch_id
       WHERE p.from_branch_id=? AND DATE_FORMAT(p.booking_date,'%Y-%m')=${mSpec.expr} GROUP BY tb.id ORDER BY n DESC`, [b, ...mSpec.p]),
    q(`SELECT COUNT(*) c, COALESCE(SUM(net_amount),0) n FROM parcels
       WHERE to_branch_id=? AND status='DELIVERED' AND DATE_FORMAT(delivered_at,'%Y-%m')=${mSpec.expr}`, [b, ...mSpec.p]),
    q(`SELECT category, SUM(amount) amt FROM ledger_entries WHERE branch_id=? AND DATE_FORMAT(entry_date,'%Y-%m')=${mSpec.expr} GROUP BY category`, [b, ...mSpec.p]),
    q(`SELECT COALESCE(SUM(amount),0) o FROM ledger_entries WHERE branch_id=? AND DATE_FORMAT(entry_date,'%Y-%m')<${mSpec.expr}`, [b, ...mSpec.p]),
    q(`SELECT category, SUM(amount) amt FROM company_ledger WHERE from_branch_id=? AND DATE_FORMAT(entry_date,'%Y-%m')=${mSpec.expr} GROUP BY category`, [b, ...mSpec.p]),
  ]);
  const month = mRows[0].m;
  const m = rowsToMap(led);
  const total = r2(Object.values(m).reduce((s, v) => s + v, 0));
  const companyM = rowsToMap(compRows);
  const companyTotal = r2(Object.values(companyM).reduce((s, v) => s + v, 0));
  res.render('reports', {
    month,
    branches,
    selectedBranch: currentBranch,
    canSwitchBranch: isHubOrAdmin(u),
    byPay,
    byDest,
    deliv,
    m,
    opening: Number(o),
    bookingTotal: r2(sumCats(m, BOOKING_LEDGER_CATS)),
    deliveryTotal: r2(sumCats(m, DELIVERY_LEDGER_CATS)),
    closing: r2(Number(o) + total),
    companyM,
    companyTotal,
    active: 'reports',
  });
}));

// ---------- vehicles, contacts, HUB control, Admin ----------
registerManagementRoutes(app, { pool, q, getBranches, invalidateBranches, resolveBranch, sqlDateExpr, sqlMonthExpr });
registerExtraRoutes(app, { pool, q, getBranches, resolveBranch, resolveScope, backTo, cleanFileName, sendXlsx, money, readDateFilter, isDay });

app.get('/api/health', (req, res) => {
  res.json({ message: 'Node.js running on Vercel', status: 'ok' });
});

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
