/**
 * Operational routes: Trips, Daily/Range Ledger, and Monthly Reports.
 */
const {
  num, r2, BOOKING_LEDGER_CATS, DELIVERY_LEDGER_CATS,
  sumCats, rowsToMap, isAdmin, isHubOrAdmin, auth, wrap,
  logActivity, insertBranchLedger, ensureExtendedTables,
  getAppSettings, buildUpiPaymentInfo, readRange,
} = require('./helpers');

function registerOpsRoutes(app, { pool, q, getBranches, resolveBranch, resolveScope, readDateFilter, TRIP_SELECT, sqlMonthExpr, sendXlsx, money }) {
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
      rows: trips.map(t => ({
        no: t.trip_no, v: t.vehicle_no, dn: t.driver_name || '', dm: t.driver_mobile || '', f: t.from_name, t: t.to_name,
        d: t.dispatched_at || '', a: t.arrived_at || '', s: t.status === 'DISPATCHED' ? 'In Progress' : 'Completed',
        c: Number(t.cnt || 0), tp: Number(t.topay || 0),
      })),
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
      to ? q("SELECT id, lr_no, receiver_name, payment_type, freight, net_amount FROM parcels WHERE from_branch_id=? AND to_branch_id=? AND status='BOOKED' ORDER BY id", [fromBranch, to]) : Promise.resolve([]),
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
      const [ok] = await conn.query("SELECT id FROM parcels WHERE id IN (?) AND from_branch_id=? AND to_branch_id=? AND status='BOOKED' FOR UPDATE", [ids, fromBranch, to]);
      if (!ok.length) { await conn.rollback(); return tripForm(req, res, 'Those parcels are no longer available to load.', 400); }
      const [ins] = await conn.query(
        'INSERT INTO trips (trip_no, vehicle_no, driver_name, driver_mobile, from_branch_id, to_branch_id, created_by, dispatched_at) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())',
        ['TMP' + Date.now(), vehicle, String(req.body.driver_name || '').slice(0, 100), String(req.body.driver_mobile || '').slice(0, 20), fromBranch, to, u.id]
      );
      const tripNo = `T${String(new Date().getFullYear()).slice(2)}-${String(ins.insertId).padStart(5, '0')}`;
      await conn.query('UPDATE trips SET trip_no=? WHERE id=?', [tripNo, ins.insertId]);
      await conn.query("UPDATE parcels SET status='IN_TRANSIT', trip_id=? WHERE id IN (?)", [ins.insertId, ok.map(r => r.id)]);
      await logActivity(conn, { userId: u.id, branchId: fromBranch, action: 'CREATE_TRIP', entityType: 'TRIP', entityId: ins.insertId, details: `${tripNo} (${vehicle}) -> ${dest.name} (${ok.length} parcels)`, ip: req.ip });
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
      const sql = isHubOrAdmin(u) ? 'SELECT * FROM trips WHERE id=? FOR UPDATE' : 'SELECT * FROM trips WHERE id=? AND to_branch_id=? FOR UPDATE';
      const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id];
      const [[t]] = await conn.query(sql, params);
      if (t && t.status === 'DISPATCHED') {
        await conn.query("UPDATE parcels SET status='RECEIVED' WHERE trip_id=? AND status IN ('BOOKED','IN_TRANSIT')", [t.id]);
        await conn.query("UPDATE trips SET status='ARRIVED', arrived_at=NOW() WHERE id=?", [t.id]);
        await logActivity(conn, { userId: u.id, branchId: u.branch_id || t.to_branch_id, action: 'ARRIVE_TRIP', entityType: 'TRIP', entityId: t.id, details: `${t.trip_no} arrived`, ip: req.ip });
      }
      await conn.commit();
      res.redirect('/trips/' + req.params.id);
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }));

  app.get('/ledger', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const branches = await getBranches();
    const b = resolveBranch(req, branches);
    const currentBranch = branches.find(x => x.id === b) || { id: b, name: u.branch_name };
    const df = readRange(req.query, { defaultToday: true });
    await ensureExtendedTables(pool);
    const appSettings = res.locals.appSettings || await getAppSettings(pool);

    const [[todayRow]] = await pool.query('SELECT CURDATE() d');
    const dateFrom = df.mode === 'range' ? df.from : (df.mode === 'today' ? todayRow.d : '');
    const dateTo = df.mode === 'range' ? df.to : (df.mode === 'today' ? todayRow.d : '');
    const ledDateCond = (dateFrom && dateTo) ? 'DATE(l.entry_date) BETWEEN ? AND ?' : '1=1';
    const rawDateCond = (dateFrom && dateTo) ? 'DATE(entry_date) BETWEEN ? AND ?' : '1=1';
    const clDateCond = (dateFrom && dateTo) ? 'DATE(cl.entry_date) BETWEEN ? AND ?' : '1=1';
    const dateP = (dateFrom && dateTo) ? [dateFrom, dateTo] : [];

    const [[{ o }], [{ curBal }], rows, entries, parcelEntries, compRows, companyEntries, branchPayments] = await Promise.all([
      dateFrom ? q('SELECT COALESCE(SUM(amount),0) o FROM ledger_entries WHERE branch_id=? AND DATE(entry_date)<?', [b, dateFrom]) : Promise.resolve([{ o: 0 }]),
      q('SELECT COALESCE(SUM(amount),0) curBal FROM ledger_entries WHERE branch_id=?', [b]),
      q(`SELECT category, SUM(amount) amt FROM ledger_entries WHERE branch_id=? AND ${rawDateCond} GROUP BY category`, [b, ...dateP]),
      q(`SELECT * FROM ledger_entries WHERE branch_id=? AND ${rawDateCond} AND category IN ('HEAD_OFFICE','EXPENSE','TDS','DELIVERY_DEMURRAGE') ORDER BY id DESC`, [b, ...dateP]),
      q(
        `SELECT l.*, p.lr_no, p.payment_type, fb.name from_name, tb.name to_name, u.full_name user_name
         FROM ledger_entries l JOIN parcels p ON p.id=l.parcel_id JOIN branches fb ON fb.id=p.from_branch_id
         JOIN branches tb ON tb.id=p.to_branch_id LEFT JOIN users u ON u.id=l.user_id
         WHERE l.branch_id=? AND ${ledDateCond} AND l.parcel_id IS NOT NULL ORDER BY l.id DESC LIMIT 200`,
        [b, ...dateP]
      ),
      q(`SELECT category, SUM(amount) amt FROM company_ledger WHERE from_branch_id=? AND ${rawDateCond} GROUP BY category`, [b, ...dateP]),
      q(
        `SELECT cl.*, p.lr_no, fb.name from_name, tb.name to_name
         FROM company_ledger cl JOIN parcels p ON p.id=cl.parcel_id JOIN branches fb ON fb.id=cl.from_branch_id
         JOIN branches tb ON tb.id=cl.to_branch_id WHERE cl.from_branch_id=? AND ${clDateCond} ORDER BY cl.id DESC LIMIT 200`,
        [b, ...dateP]
      ),
      q(
        `SELECT hp.id, hp.amount, hp.upi_txn_id, hp.note, hp.status, hp.submitted_at, hp.verified_at, hp.verify_note,
           su.full_name submitted_by_name, vu.full_name verified_by_name
         FROM head_office_payments hp JOIN users su ON su.id=hp.submitted_by LEFT JOIN users vu ON vu.id=hp.verified_by
         WHERE hp.branch_id=? ORDER BY hp.id DESC LIMIT 15`,
        [b]
      ),
    ]);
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
      date: dateTo || todayRow.d, dateFrom, dateTo, dateMode: df.mode,
      branches, selectedBranch: currentBranch,
      canSwitchBranch: isHubOrAdmin(u), canDirectHeadOffice: isHubOrAdmin(u),
      opening: Number(o), curBal: Number(curBal), m, day, closing: r2(Number(o) + day),
      bookingTotal: r2(sumCats(m, BOOKING_LEDGER_CATS)), deliveryTotal: r2(sumCats(m, DELIVERY_LEDGER_CATS)),
      entries, parcelEntries, companyM, companyTotal, companyEntries, branchPayments, upiPayment,
      ok: req.query.msg || null, error: req.query.err || null, active: 'accounts',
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
      return res.redirect(backUrl + (backUrl.includes('?') ? '&' : '?') + 'err=' + encodeURIComponent('Admin payments must be submitted with UPI transaction ID and screenshot for Pondicherry HUB verification.'));
    }
    if (b && ['HEAD_OFFICE', 'EXPENSE', 'TDS', 'DELIVERY_DEMURRAGE'].includes(cat) && amt > 0) {
      const signedAmt = cat === 'DELIVERY_DEMURRAGE' ? r2(amt) : -r2(amt);
      await insertBranchLedger(pool, { branchId: b, userId: u.id, category: cat, amount: signedAmt, note });
      await logActivity(pool, { userId: u.id, branchId: b, action: 'LEDGER_ENTRY', entityType: 'LEDGER', details: `${cat} ₹${r2(amt)} (${note || 'no note'})`, ip: req.ip });
    }
    res.redirect(backUrl);
  }));

  app.get('/reports', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const branches = await getBranches();
    const b = resolveBranch(req, branches);
    const currentBranch = branches.find(x => x.id === b) || { id: b, name: u.branch_name };
    const mSpec = sqlMonthExpr(req.query.month);
    const [mRows, byPay, byDest, [deliv], led, [{ o }], compRows] = await Promise.all([
      mSpec.val ? Promise.resolve([{ m: mSpec.val }]) : q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"),
      q(`SELECT payment_type, COUNT(*) c, SUM(freight) f, SUM(net_amount) n FROM parcels WHERE from_branch_id=? AND DATE_FORMAT(booking_date,'%Y-%m')=${mSpec.expr} GROUP BY payment_type`, [b, ...mSpec.p]),
      q(`SELECT tb.name, COUNT(*) c, SUM(p.net_amount) n FROM parcels p JOIN branches tb ON tb.id=p.to_branch_id WHERE p.from_branch_id=? AND DATE_FORMAT(p.booking_date,'%Y-%m')=${mSpec.expr} GROUP BY tb.id ORDER BY n DESC`, [b, ...mSpec.p]),
      q(`SELECT COUNT(*) c, COALESCE(SUM(net_amount),0) n FROM parcels WHERE to_branch_id=? AND status='DELIVERED' AND DATE_FORMAT(delivered_at,'%Y-%m')=${mSpec.expr}`, [b, ...mSpec.p]),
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
      month, branches, selectedBranch: currentBranch, canSwitchBranch: isHubOrAdmin(u),
      byPay, byDest, deliv, m, opening: Number(o),
      bookingTotal: r2(sumCats(m, BOOKING_LEDGER_CATS)), deliveryTotal: r2(sumCats(m, DELIVERY_LEDGER_CATS)),
      closing: r2(Number(o) + total), companyM, companyTotal, active: 'reports',
    });
  }));
}

module.exports = { registerOpsRoutes };
