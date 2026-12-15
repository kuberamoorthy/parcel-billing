/**
 * Extra routes: Hub-controlled Charge Settings, Booking Attachments & Notes, and Excel (.xlsx) Exports across all data.
 */
const {
  auth, wrap, isAdmin, isHubOrAdmin, logActivity, BILL_FEE_RS,
  getChargeConfig, saveChargeConfig, parseAttachmentDataUrl, ensureExtendedTables,
  getHubCommissionOverview, listHoPayments, listCommissionPayments, readRange,
} = require('./helpers');

function registerExtraRoutes(app, { pool, q, getBranches, resolveBranch, backTo, cleanFileName, sendXlsx, money }) {
  const needHub = (req, res) => {
    if (isHubOrAdmin(req.session.user)) return true;
    res.status(403).render('error', { message: 'Only the Main Hub can change charge settings.' });
    return false;
  };
  const n = v => Number(v || 0);

  // ---------- Charge & Risk Column Settings (Main Hub ONLY) ----------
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

  // ---------- Booking Attachments & Parcel Notes ----------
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

  app.post('/parcel/:id/notes', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const p = await parcelForUser(req);
    if (!p) return res.status(404).render('error', { message: 'Parcel not found.' });
    const noteText = String(req.body.note_text || '').trim().slice(0, 255);
    if (!noteText) return res.redirect('/parcel/' + p.id + '?err=' + encodeURIComponent('Enter a note first.'));
    await pool.query('INSERT INTO parcel_notes (parcel_id, user_id, note_text, created_at) VALUES (?, ?, ?, NOW())', [p.id, u.id, noteText]);
    await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'ADD_PARCEL_NOTE', entityType: 'PARCEL', entityId: p.id, details: `${p.lr_no}: ${noteText}`, ip: req.ip });
    res.redirect('/parcel/' + p.id + '?msg=' + encodeURIComponent('Note added to parcel overview.'));
  }));

  // ---------- Excel (.xlsx) Downloads Across All Data ----------
  app.get('/export/ledger.xlsx', auth, wrap(async (req, res) => {
    const branches = await getBranches();
    const b = resolveBranch(req, branches);
    const df = readRange(req.query, { defaultToday: true });
    let from = df.from, to = df.to;
    if (df.mode === 'today') {
      const [{ d }] = await q('SELECT CURDATE() d');
      from = to = d;
    }
    const whereSql = df.mode === 'all' ? 'l.branch_id=?' : 'l.branch_id=? AND DATE(l.entry_date) BETWEEN ? AND ?';
    const params = df.mode === 'all' ? [b] : [b, from, to];
    const rows = await q(
      `SELECT l.entry_date, l.category, l.amount, l.note, p.lr_no, u.full_name
       FROM ledger_entries l LEFT JOIN parcels p ON p.id=l.parcel_id LEFT JOIN users u ON u.id=l.user_id
       WHERE ${whereSql} ORDER BY l.id`, params
    );
    const br = branches.find(x => Number(x.id) === Number(b));
    await sendXlsx(res, `ledger-${(br && br.code) || 'branch'}-${from || 'all'}-to-${to || 'all'}.xlsx`, [{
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
    const [branches, cfg] = await Promise.all([getBranches(), getChargeConfig(pool)]);
    const b = resolveBranch(req, branches);
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : (await q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"))[0].m;
    const [bookings, deliveries, ledger] = await Promise.all([
      q(`SELECT p.lr_no, p.booking_date, tb.name to_name, p.payment_type, p.delivery_mode, p.status, p.freight, p.loading, p.unloading, p.handling, p.document, p.risk, p.net_amount
         FROM parcels p JOIN branches tb ON tb.id=p.to_branch_id
         WHERE p.from_branch_id=? AND DATE_FORMAT(p.booking_date,'%Y-%m')=? ORDER BY p.id`, [b, month]),
      q(`SELECT p.lr_no, p.delivered_at, fb.name from_name, p.payment_type, p.net_amount, p.delivery_phone
         FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id
         WHERE p.to_branch_id=? AND p.status='DELIVERED' AND DATE_FORMAT(p.delivered_at,'%Y-%m')=? ORDER BY p.id`, [b, month]),
      q("SELECT category, SUM(amount) amt, COUNT(*) cnt FROM ledger_entries WHERE branch_id=? AND DATE_FORMAT(entry_date,'%Y-%m')=? GROUP BY category ORDER BY category", [b, month]),
    ]);
    const showRisk = Number(cfg.risk_on) === 1 || bookings.some(r => n(r.risk) > 0);
    const showHandling = Number(cfg.handling_on) === 1 || bookings.some(r => n(r.handling) > 0);
    const bookingCols = [
      { header: 'LR No', key: 'lr', width: 15 }, { header: 'Booking Date', key: 'd', width: 18 }, { header: 'To', key: 't', width: 16 },
      { header: 'Payment', key: 'p', width: 10 }, { header: 'Delivery Mode', key: 'dm', width: 14 }, { header: 'Status', key: 's', width: 14 },
      { header: 'Freight', key: 'f', ...money }, { header: 'Loading', key: 'l', ...money }, { header: 'Unloading', key: 'u', ...money },
    ];
    if (showHandling) bookingCols.push({ header: 'Handling', key: 'h', ...money });
    bookingCols.push({ header: 'Document', key: 'dc', ...money });
    if (showRisk) bookingCols.push({ header: 'Risk', key: 'r', ...money });
    bookingCols.push({ header: 'Net Amount', key: 'n', ...money });

    const br = branches.find(x => Number(x.id) === Number(b));
    await sendXlsx(res, `monthly-report-${(br && br.code) || 'branch'}-${month}.xlsx`, [
      { name: 'Bookings', columns: bookingCols, rows: bookings.map(r => ({ lr: r.lr_no, d: r.booking_date, t: r.to_name, p: r.payment_type, dm: r.delivery_mode, s: r.status, f: n(r.freight), l: n(r.loading), u: n(r.unloading), h: n(r.handling), dc: n(r.document), r: n(r.risk), n: n(r.net_amount) })) },
      { name: 'Deliveries', columns: [{ header: 'LR No', key: 'lr', width: 15 }, { header: 'Delivered At', key: 'd', width: 18 }, { header: 'From', key: 'f', width: 16 }, { header: 'Payment', key: 'p', width: 10 }, { header: 'Net Amount', key: 'n', ...money }, { header: 'Customer Phone', key: 'ph', width: 16 }], rows: deliveries.map(r => ({ lr: r.lr_no, d: r.delivered_at, f: r.from_name, p: r.payment_type, n: n(r.net_amount), ph: r.delivery_phone || '' })) },
      { name: 'Ledger Summary', columns: [{ header: 'Entry Type', key: 'c', width: 30 }, { header: 'Entries', key: 'k', width: 10 }, { header: 'Amount', key: 'a', ...money }], rows: ledger.map(r => ({ c: r.category, k: n(r.cnt), a: n(r.amt) })) },
    ]);
  }));

  app.get('/export/contacts.xlsx', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const df = readRange(req.query, { defaultToday: false });
    const search = String(req.query.q || '').trim();
    const conds = [], params = [];
    if (!isHubOrAdmin(u)) { conds.push('(c.branch_id=? OR c.branch_id IS NULL)'); params.push(u.branch_id); }
    if (search) { const l = `%${search}%`; conds.push('(c.name LIKE ? OR c.mobile LIKE ? OR c.gstin LIKE ? OR c.city LIKE ?)'); params.push(l, l, l, l); }
    if (df.mode === 'range') { conds.push('DATE(c.created_at) BETWEEN ? AND ?'); params.push(df.from, df.to); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = await q(`SELECT c.name, c.mobile, c.gstin, c.contact_type, c.city, c.address, c.created_at, b.name branch_name FROM contacts c LEFT JOIN branches b ON b.id=c.branch_id ${where} ORDER BY c.name`, params);
    await sendXlsx(res, 'contacts.xlsx', [{
      name: 'Contacts',
      columns: [{ header: 'Name', key: 'n', width: 26 }, { header: 'Mobile', key: 'm', width: 16 }, { header: 'GSTIN', key: 'g', width: 20 }, { header: 'Type', key: 't', width: 10 }, { header: 'City', key: 'c', width: 16 }, { header: 'Address', key: 'a', width: 24 }, { header: 'Branch', key: 'b', width: 16 }, { header: 'Created', key: 'd', width: 18 }],
      rows: rows.map(r => ({ n: r.name, m: r.mobile || '', g: r.gstin || '', t: r.contact_type, c: r.city || '', a: r.address || '', b: r.branch_name || 'All', d: r.created_at || '' })),
    }]);
  }));

  app.get('/export/vehicles.xlsx', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const df = readRange(req.query, { defaultToday: false });
    const conds = [], params = [];
    if (!isHubOrAdmin(u)) { conds.push('(v.branch_id=? OR v.branch_id IS NULL)'); params.push(u.branch_id); }
    if (df.mode === 'range') { conds.push('DATE(v.created_at) BETWEEN ? AND ?'); params.push(df.from, df.to); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = await q(`SELECT v.vehicle_no, v.vehicle_type, v.driver_name, v.driver_mobile, v.is_active, v.notes, v.created_at, b.name branch_name FROM vehicles v LEFT JOIN branches b ON b.id=v.branch_id ${where} ORDER BY v.vehicle_no`, params);
    await sendXlsx(res, 'vehicles.xlsx', [{
      name: 'Vehicles',
      columns: [{ header: 'Vehicle No', key: 'v', width: 16 }, { header: 'Type', key: 't', width: 16 }, { header: 'Driver', key: 'd', width: 20 }, { header: 'Driver Mobile', key: 'm', width: 16 }, { header: 'Active', key: 'a', width: 8 }, { header: 'Branch', key: 'b', width: 16 }, { header: 'Notes', key: 'nt', width: 24 }],
      rows: rows.map(r => ({ v: r.vehicle_no, t: r.vehicle_type || '', d: r.driver_name || '', m: r.driver_mobile || '', a: Number(r.is_active) ? 'Yes' : 'No', b: r.branch_name || 'All', nt: r.notes || '' })),
    }]);
  }));

  app.get('/export/trip/:id.xlsx', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const scope = isHubOrAdmin(u) ? '' : ' AND (t.from_branch_id=? OR t.to_branch_id=?)';
    const [t] = await q(`SELECT t.*, fb.name from_name, tb.name to_name FROM trips t JOIN branches fb ON fb.id=t.from_branch_id JOIN branches tb ON tb.id=t.to_branch_id WHERE t.id=?${scope}`, isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id, u.branch_id]);
    if (!t) return res.status(404).render('error', { message: 'Trip not found.' });
    const parcels = await q('SELECT lr_no, sender_name, receiver_name, delivery_mode, payment_type, freight, net_amount, status FROM parcels WHERE trip_id=? ORDER BY id', [t.id]);
    await sendXlsx(res, `trip-${t.trip_no}.xlsx`, [{
      name: 'Trip Manifest',
      columns: [{ header: 'LR No', key: 'lr', width: 15 }, { header: 'Sender', key: 'sn', width: 20 }, { header: 'Receiver', key: 'rn', width: 20 }, { header: 'Mode', key: 'dm', width: 12 }, { header: 'Payment', key: 'pay', width: 10 }, { header: 'Freight', key: 'fr', ...money }, { header: 'Net Amount', key: 'net', ...money }, { header: 'Status', key: 'st', width: 14 }],
      rows: parcels.map(p => ({ lr: p.lr_no, sn: p.sender_name, rn: p.receiver_name, dm: p.delivery_mode, pay: p.payment_type, fr: n(p.freight), net: n(p.net_amount), st: p.status })),
    }]);
  }));

  app.get('/export/verify-delivery.xlsx', auth, wrap(async (req, res) => {
    if (!isHubOrAdmin(req.session.user)) return res.status(403).render('error', { message: 'Only Main Hub.' });
    const br = Number(req.query.branch || 0);
    const df = readRange(req.query, { defaultToday: false });
    const sc = br ? ' AND (p.from_branch_id=? OR p.to_branch_id=?)' : '';
    const dsc = df.mode === 'range' ? ' AND DATE(p.delivered_at) BETWEEN ? AND ?' : '';
    const sp = [...(br ? [br, br] : []), ...(df.mode === 'range' ? [df.from, df.to] : [])];
    const rows = await q(`SELECT p.lr_no, fb.name from_name, tb.name to_name, p.receiver_name, p.delivery_phone, p.delivery_date, p.net_amount, p.delivery_verified FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id WHERE p.status='DELIVERED'${sc}${dsc} ORDER BY p.delivered_at DESC LIMIT 5000`, sp);
    await sendXlsx(res, 'delivery-verifications.xlsx', [{
      name: 'Deliveries',
      columns: [{ header: 'LR No', key: 'lr', width: 15 }, { header: 'From', key: 'f', width: 16 }, { header: 'To', key: 't', width: 16 }, { header: 'Receiver', key: 'r', width: 20 }, { header: 'Customer Phone', key: 'ph', width: 16 }, { header: 'Delivery Date', key: 'dd', width: 14 }, { header: 'Amount', key: 'amt', ...money }, { header: 'Status', key: 'st', width: 14 }],
      rows: rows.map(r => ({ lr: r.lr_no, f: r.from_name, t: r.to_name, r: r.receiver_name, ph: r.delivery_phone || '', dd: r.delivery_date ? String(r.delivery_date).slice(0, 10) : '', amt: n(r.net_amount), st: Number(r.delivery_verified) ? 'Full Delivery' : 'Pending Verification' })),
    }]);
  }));

  app.get('/export/hub.xlsx', auth, wrap(async (req, res) => {
    if (!isHubOrAdmin(req.session.user)) return res.status(403).render('error', { message: 'Main Hub access required.' });
    const df = readRange(req.query, { defaultToday: true });
    const conds = [], params = [];
    const filterBranch = Number(req.query.branch || 0);
    if (filterBranch) { conds.push('(p.from_branch_id=? OR p.to_branch_id=?)'); params.push(filterBranch, filterBranch); }
    if (req.query.status) { conds.push('p.status=?'); params.push(req.query.status); }
    if (req.query.pay) { conds.push('p.payment_type=?'); params.push(req.query.pay); }
    if (df.mode === 'range') { conds.push('DATE(p.booking_date) BETWEEN ? AND ?'); params.push(df.from, df.to); }
    else if (df.mode === 'today') { conds.push('DATE(p.booking_date)=CURDATE()'); }
    const where = conds.length ? conds.join(' AND ') : '1=1';
    const [parcels, transfers] = await Promise.all([
      q(`SELECT p.lr_no, p.booking_date, fb.name from_name, tb.name to_name, p.sender_name, p.receiver_name, p.payment_type, p.status, p.net_amount FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id WHERE ${where} ORDER BY p.id DESC LIMIT 5000`, params),
      q("SELECT p.lr_no, fb.name from_name, tb.name to_name, p.receiver_name, p.hub_transfer_reason, p.transferred_at, p.net_amount FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id WHERE p.status='HUB_TRANSFER' ORDER BY p.id DESC"),
    ]);
    await sendXlsx(res, `hub-control-${new Date().toISOString().slice(0, 10)}.xlsx`, [
      { name: 'Network Parcels', columns: [{ header: 'LR No', key: 'lr', width: 15 }, { header: 'Booked', key: 'd', width: 18 }, { header: 'From', key: 'f', width: 16 }, { header: 'To', key: 't', width: 16 }, { header: 'Sender', key: 's', width: 20 }, { header: 'Receiver', key: 'r', width: 20 }, { header: 'Payment', key: 'p', width: 10 }, { header: 'Status', key: 'st', width: 14 }, { header: 'Amount', key: 'a', ...money }], rows: parcels.map(r => ({ lr: r.lr_no, d: r.booking_date, f: r.from_name, t: r.to_name, s: r.sender_name, r: r.receiver_name, p: r.payment_type, st: r.status, a: n(r.net_amount) })) },
      { name: 'HUB Transfers', columns: [{ header: 'LR No', key: 'lr', width: 15 }, { header: 'From', key: 'f', width: 16 }, { header: 'To', key: 't', width: 16 }, { header: 'Receiver', key: 'r', width: 20 }, { header: 'Reason', key: 'rs', width: 28 }, { header: 'Transferred', key: 'd', width: 18 }, { header: 'Amount', key: 'a', ...money }], rows: transfers.map(r => ({ lr: r.lr_no, f: r.from_name, t: r.to_name, r: r.receiver_name, rs: r.hub_transfer_reason || '', d: r.transferred_at || '', a: n(r.net_amount) })) },
    ]);
  }));

  app.get('/export/admin.xlsx', auth, wrap(async (req, res) => {
    if (!isAdmin(req.session.user)) return res.status(403).render('error', { message: 'Admin access required.' });
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : (await q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"))[0].m;
    const [comms, companies, monthly] = await Promise.all([
      getHubCommissionOverview(pool, { month }),
      q('SELECT c.company_name, c.gstin, c.contact_person, c.phone, c.email, c.is_active, b.name branch_name FROM companies c LEFT JOIN branches b ON b.id=c.branch_id ORDER BY c.id DESC'),
      q("SELECT DATE_FORMAT(booking_date,'%Y-%m') mon, COUNT(*) bills, COALESCE(SUM(freight),0) freight, COALESCE(SUM(net_amount),0) billed FROM parcels WHERE status<>'CANCELLED' GROUP BY mon ORDER BY mon DESC LIMIT 12"),
    ]);
    await sendXlsx(res, `admin-report-${month}.xlsx`, [
      { name: 'Hub Commissions', columns: [{ header: 'Hub', key: 'h', width: 20 }, { header: 'Month Bills', key: 'mb', width: 12 }, { header: 'Month Payable', key: 'mp', ...money }, { header: 'Month Paid', key: 'mpd', ...money }, { header: 'Status', key: 'st', width: 10 }, { header: 'All-Time Bills', key: 'tb', width: 14 }, { header: 'Total Outstanding', key: 'to', ...money }], rows: comms.map(c => ({ h: c.name, mb: c.month_bills, mp: n(c.month_payable), mpd: n(c.month_paid), st: c.month_status, tb: c.total_bills, to: n(c.total_outstanding) })) },
      { name: 'Companies', columns: [{ header: 'Company Name', key: 'n', width: 26 }, { header: 'GSTIN', key: 'g', width: 18 }, { header: 'Contact', key: 'c', width: 18 }, { header: 'Phone', key: 'p', width: 15 }, { header: 'Branch', key: 'b', width: 16 }, { header: 'Active', key: 'a', width: 8 }], rows: companies.map(c => ({ n: c.company_name, g: c.gstin || '', c: c.contact_person || '', p: c.phone || '', b: c.branch_name || 'All', a: Number(c.is_active) ? 'Yes' : 'No' })) },
      { name: 'Monthly Business', columns: [{ header: 'Month', key: 'm', width: 12 }, { header: 'Bills', key: 'b', width: 10 }, { header: 'Freight', key: 'f', ...money }, { header: 'Total Billed', key: 'tb', ...money }, { header: `Admin Fee (₹${BILL_FEE_RS})`, key: 'af', ...money }], rows: monthly.map(r => ({ m: r.mon, b: n(r.bills), f: n(r.freight), tb: n(r.billed), af: n(r.bills) * BILL_FEE_RS })) },
    ]);
  }));

  app.get('/export/payments.xlsx', auth, wrap(async (req, res) => {
    const branches = await getBranches();
    const b = resolveBranch(req, branches);
    const df = readRange(req.query, { defaultToday: false });
    const rows = await listHoPayments(pool, { branchId: isHubOrAdmin(req.session.user) && req.query.all ? null : b, from: df.from, to: df.to, limit: 2000 });
    await sendXlsx(res, `hub-settlements-${new Date().toISOString().slice(0, 10)}.xlsx`, [{
      name: 'Branch Payments',
      columns: [{ header: 'Branch', key: 'b', width: 18 }, { header: 'Submitted', key: 's', width: 18 }, { header: 'Amount', key: 'a', ...money }, { header: 'UPI Txn ID', key: 'u', width: 22 }, { header: 'Status', key: 'st', width: 12 }, { header: 'Verified By', key: 'v', width: 18 }, { header: 'Note', key: 'n', width: 28 }],
      rows: rows.map(r => ({ b: r.branch_name, s: r.submitted_at, a: n(r.amount), u: r.upi_txn_id, st: r.status, v: r.verified_by_name || '', n: r.verify_note || r.note || '' })),
    }]);
  }));

  app.get('/export/commissions.xlsx', auth, wrap(async (req, res) => {
    if (!isHubOrAdmin(req.session.user)) return res.status(403).render('error', { message: 'Main Hub access required.' });
    const df = readRange(req.query, { defaultToday: false });
    const rows = await listCommissionPayments(pool, { from: df.from, to: df.to, limit: 2000 });
    await sendXlsx(res, `admin-commissions-${new Date().toISOString().slice(0, 10)}.xlsx`, [{
      name: 'Commission Payments',
      columns: [{ header: 'Hub', key: 'h', width: 18 }, { header: 'Month', key: 'm', width: 10 }, { header: 'Bills', key: 'bc', width: 10 }, { header: 'Amount', key: 'a', ...money }, { header: 'Mode', key: 'pm', width: 10 }, { header: 'UPI Txn ID', key: 'u', width: 22 }, { header: 'Status', key: 'st', width: 12 }, { header: 'Verified By', key: 'v', width: 18 }],
      rows: rows.map(r => ({ h: r.branch_name, m: r.bill_month, bc: n(r.bills_count), a: n(r.amount), pm: r.payment_mode, u: r.upi_txn_id, st: r.status, v: r.verified_by_name || '' })),
    }]);
  }));
}

module.exports = { registerExtraRoutes };
