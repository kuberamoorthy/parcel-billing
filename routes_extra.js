// Extra routes: hub-controlled charge settings, booking attachments and Excel downloads.
const {
  auth, wrap, isHubOrAdmin, logActivity,
  getChargeConfig, saveChargeConfig, parseAttachmentDataUrl, ensureExtendedTables,
} = require('./helpers');

function registerExtraRoutes(app, { pool, q, getBranches, resolveBranch, backTo, cleanFileName, sendXlsx, money }) {
  const needHub = (req, res) => {
    if (isHubOrAdmin(req.session.user)) return true;
    res.status(403).render('error', { message: 'Only the Main Hub can change charge settings.' });
    return false;
  };
  const n = v => Number(v || 0);

  // ---------- charge settings (Main Hub only) ----------
  app.get('/settings/charges', auth, wrap(async (req, res) => {
    if (!needHub(req, res)) return;
    const cfg = await getChargeConfig(pool);
    res.render('charge_settings', { cfg, ok: req.query.msg || null, error: req.query.err || null, active: 'charge_settings' });
  }));

  app.post('/settings/charges', auth, wrap(async (req, res) => {
    if (!needHub(req, res)) return;
    const u = req.session.user;
    const saved = await saveChargeConfig(pool, req.body, u.id);
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'CHANGE_CHARGE_SETTINGS', entityType: 'SETTINGS',
      details: JSON.stringify(saved), ip: req.ip,
    });
    res.redirect('/settings/charges?msg=' + encodeURIComponent('Charge settings saved. New bookings use them immediately.'));
  }));

  // ---------- booking attachments ----------
  async function parcelForUser(req) {
    const u = req.session.user;
    const hub = isHubOrAdmin(u);
    const [p] = await q(
      `SELECT id, lr_no FROM parcels WHERE id=?${hub ? '' : ' AND (from_branch_id=? OR to_branch_id=?)'}`,
      hub ? [req.params.id] : [req.params.id, u.branch_id, u.branch_id]
    );
    return p;
  }

  app.get('/parcel/:id/attachment/:aid', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    if (!(await parcelForUser(req))) return res.status(404).render('error', { message: 'File not found.' });
    const [a] = await q('SELECT file_name, mime, data FROM parcel_attachments WHERE id=? AND parcel_id=?', [req.params.aid, req.params.id]);
    if (!a) return res.status(404).render('error', { message: 'File not found.' });
    res.setHeader('Content-Type', a.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Content-Disposition', `inline; filename="${a.file_name.replace(/[^\w.\- ]/g, '_')}"`);
    res.send(a.data);
  }));

  app.post('/parcel/:id/attachments', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const p = await parcelForUser(req);
    if (!p) return res.status(404).render('error', { message: 'Parcel not found.' });
    const back = msgKind => msg => res.redirect(backTo(req, msgKind, msg));
    const files = [].concat(req.body.attach_data || []).filter(Boolean).slice(0, 3);
    const names = [].concat(req.body.attach_name || []);
    if (!files.length) return back('err')('Choose a photo or PDF first.');
    const [[{ cnt }]] = await pool.query('SELECT COUNT(*) cnt FROM parcel_attachments WHERE parcel_id=?', [p.id]);
    if (Number(cnt) + files.length > 12) return back('err')('A booking can have at most 12 attachments.');
    const parsed = [];
    for (let i = 0; i < files.length; i++) {
      const f = parseAttachmentDataUrl(files[i]);
      const nm = cleanFileName(names[i], f && f.mime);
      if (!f) return back('err')(`The attachment "${nm}" must be a JPG, PNG, WEBP image or a PDF under 1.5 MB.`);
      parsed.push({ nm, f });
    }
    for (const { nm, f } of parsed) {
      await pool.query(
        'INSERT INTO parcel_attachments (parcel_id, file_name, mime, size_bytes, data, uploaded_by) VALUES (?,?,?,?,?,?)',
        [p.id, nm, f.mime, f.buffer.length, f.buffer, u.id]
      );
    }
    await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'ADD_ATTACHMENT', entityType: 'PARCEL', entityId: p.id, details: `${p.lr_no}: ${parsed.length} file(s)`, ip: req.ip });
    back('msg')(`${parsed.length} file(s) attached.`);
  }));

  // ---------- Excel downloads ----------
  app.get('/export/ledger.xlsx', auth, wrap(async (req, res) => {
    const branches = await getBranches();
    const b = resolveBranch(req, branches);
    const day = /^\d{4}-\d{2}-\d{2}$/;
    let from = day.test(req.query.from || '') ? req.query.from : (day.test(req.query.date || '') ? req.query.date : '');
    let to = day.test(req.query.to || '') ? req.query.to : from;
    if (!from) { const [{ d }] = await q('SELECT CURDATE() d'); from = to = d; }
    if (from > to) [from, to] = [to, from];
    const rows = await q(
      `SELECT l.entry_date, l.category, l.amount, l.note, p.lr_no, u.full_name
       FROM ledger_entries l LEFT JOIN parcels p ON p.id=l.parcel_id LEFT JOIN users u ON u.id=l.user_id
       WHERE l.branch_id=? AND DATE(l.entry_date) BETWEEN ? AND ? ORDER BY l.id`, [b, from, to]);
    const br = branches.find(x => Number(x.id) === Number(b));
    await sendXlsx(res, `ledger-${(br && br.code) || 'branch'}-${from}-to-${to}.xlsx`, [{
      name: 'Ledger',
      columns: [
        { header: 'Date and Time', key: 'd', width: 20 }, { header: 'Entry Type', key: 'c', width: 28 },
        { header: 'Amount', key: 'a', ...money }, { header: 'LR No', key: 'lr', width: 15 },
        { header: 'Note', key: 'n', width: 36 }, { header: 'Entered By', key: 'u', width: 20 },
      ],
      rows: rows.map(r => ({ d: r.entry_date, c: r.category, a: n(r.amount), lr: r.lr_no || '', n: r.note || '', u: r.full_name || '' })),
    }]);
  }));

  app.get('/export/report.xlsx', auth, wrap(async (req, res) => {
    const branches = await getBranches();
    const b = resolveBranch(req, branches);
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : (await q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"))[0].m;
    const [bookings, deliveries, ledger] = await Promise.all([
      q(`SELECT p.lr_no, p.booking_date, tb.name to_name, p.payment_type, p.status, p.freight, p.loading, p.unloading, p.handling, p.document, p.risk, p.net_amount
         FROM parcels p JOIN branches tb ON tb.id=p.to_branch_id
         WHERE p.from_branch_id=? AND DATE_FORMAT(p.booking_date,'%Y-%m')=? ORDER BY p.id`, [b, month]),
      q(`SELECT p.lr_no, p.delivered_at, fb.name from_name, p.payment_type, p.net_amount, p.delivery_phone
         FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id
         WHERE p.to_branch_id=? AND p.status='DELIVERED' AND DATE_FORMAT(p.delivered_at,'%Y-%m')=? ORDER BY p.id`, [b, month]),
      q(`SELECT category, SUM(amount) amt, COUNT(*) cnt FROM ledger_entries
         WHERE branch_id=? AND DATE_FORMAT(entry_date,'%Y-%m')=? GROUP BY category ORDER BY category`, [b, month]),
    ]);
    const br = branches.find(x => Number(x.id) === Number(b));
    await sendXlsx(res, `monthly-report-${(br && br.code) || 'branch'}-${month}.xlsx`, [
      {
        name: 'Bookings',
        columns: [
          { header: 'LR No', key: 'lr', width: 15 }, { header: 'Booking Date', key: 'd', width: 18 }, { header: 'To', key: 't', width: 16 },
          { header: 'Payment', key: 'p', width: 10 }, { header: 'Status', key: 's', width: 14 },
          { header: 'Freight', key: 'f', ...money }, { header: 'Loading', key: 'l', ...money }, { header: 'Unloading', key: 'u', ...money },
          { header: 'Handling', key: 'h', ...money }, { header: 'Document', key: 'dc', ...money }, { header: 'Risk', key: 'r', ...money },
          { header: 'Net Amount', key: 'n', ...money },
        ],
        rows: bookings.map(r => ({ lr: r.lr_no, d: r.booking_date, t: r.to_name, p: r.payment_type, s: r.status, f: n(r.freight), l: n(r.loading), u: n(r.unloading), h: n(r.handling), dc: n(r.document), r: n(r.risk), n: n(r.net_amount) })),
      },
      {
        name: 'Deliveries',
        columns: [
          { header: 'LR No', key: 'lr', width: 15 }, { header: 'Delivered At', key: 'd', width: 18 }, { header: 'From', key: 'f', width: 16 },
          { header: 'Payment', key: 'p', width: 10 }, { header: 'Net Amount', key: 'n', ...money }, { header: 'Customer Phone', key: 'ph', width: 16 },
        ],
        rows: deliveries.map(r => ({ lr: r.lr_no, d: r.delivered_at, f: r.from_name, p: r.payment_type, n: n(r.net_amount), ph: r.delivery_phone || '' })),
      },
      {
        name: 'Ledger Summary',
        columns: [{ header: 'Entry Type', key: 'c', width: 30 }, { header: 'Entries', key: 'k', width: 10 }, { header: 'Amount', key: 'a', ...money }],
        rows: ledger.map(r => ({ c: r.category, k: n(r.cnt), a: n(r.amt) })),
      },
    ]);
  }));

  app.get('/export/contacts.xlsx', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const hub = isHubOrAdmin(u);
    const rows = await q(
      `SELECT c.name, c.mobile, c.gstin, c.contact_type, c.city, b.name branch_name FROM contacts c
       LEFT JOIN branches b ON b.id=c.branch_id ${hub ? '' : 'WHERE c.branch_id=? OR c.branch_id IS NULL'} ORDER BY c.name`, hub ? [] : [u.branch_id]);
    await sendXlsx(res, 'contacts.xlsx', [{
      name: 'Contacts',
      columns: [{ header: 'Name', key: 'n', width: 26 }, { header: 'Mobile', key: 'm', width: 16 }, { header: 'GSTIN', key: 'g', width: 20 },
        { header: 'Type', key: 't', width: 10 }, { header: 'City', key: 'c', width: 16 }, { header: 'Branch', key: 'b', width: 16 }],
      rows: rows.map(r => ({ n: r.name, m: r.mobile || '', g: r.gstin || '', t: r.contact_type, c: r.city || '', b: r.branch_name || 'All' })),
    }]);
  }));

  app.get('/export/vehicles.xlsx', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const hub = isHubOrAdmin(u);
    const rows = await q(
      `SELECT v.vehicle_no, v.vehicle_type, v.driver_name, v.driver_mobile, v.is_active, b.name branch_name FROM vehicles v
       LEFT JOIN branches b ON b.id=v.branch_id ${hub ? '' : 'WHERE v.branch_id=? OR v.branch_id IS NULL'} ORDER BY v.vehicle_no`, hub ? [] : [u.branch_id]);
    await sendXlsx(res, 'vehicles.xlsx', [{
      name: 'Vehicles',
      columns: [{ header: 'Vehicle No', key: 'v', width: 16 }, { header: 'Type', key: 't', width: 16 }, { header: 'Driver', key: 'd', width: 20 },
        { header: 'Driver Mobile', key: 'm', width: 16 }, { header: 'Active', key: 'a', width: 8 }, { header: 'Branch', key: 'b', width: 16 }],
      rows: rows.map(r => ({ v: r.vehicle_no, t: r.vehicle_type || '', d: r.driver_name || '', m: r.driver_mobile || '', a: Number(r.is_active) ? 'Yes' : 'No', b: r.branch_name || 'All' })),
    }]);
  }));
}

module.exports = { registerExtraRoutes };
