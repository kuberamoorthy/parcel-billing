/**
 * Management routes: Vehicles, Contacts, Centralized Pondicherry HUB Control,
 * Pay Head Office, Pay to Hub settlements, Verification & HUB UPI Settings.
 */
const {
  num, r2, BILL_FEE_RS, ALL_EARN_CATS,
  isAdmin, isHubOrAdmin, auth, requireHubOrAdmin, wrap, logActivity,
  markParcelDelivered, cancelParcelLedger, ensureExtendedTables, getAppSettings,
  getAdminQrImage, invalidateSettingsCache, getBranchHubGroupIds, getHubCommissionOverview,
  buildUpiPaymentInfo, parseImageDataUrl, appendQueryParam, buildAdminQrInfo,
  listHoPayments, listCommissionPayments, readRange,
} = require('./helpers');

function registerManagementRoutes(app, { pool, q, getBranches, invalidateBranches, resolveBranch, sqlDateExpr, sqlMonthExpr }) {
  const earnListSql = ALL_EARN_CATS.map(c => `'${c}'`).join(',');

  // ---------- Vehicles (with Search, Date filter & Excel support) ----------
  app.get('/vehicles', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const df = readRange(req.query, { defaultToday: false });
    const search = String(req.query.q || '').trim().slice(0, 60);
    const conds = [], params = [];
    if (!isHubOrAdmin(u)) { conds.push('(v.branch_id=? OR v.branch_id IS NULL)'); params.push(u.branch_id); }
    if (search) {
      const like = `%${search}%`;
      conds.push('(v.vehicle_no LIKE ? OR v.driver_name LIKE ? OR v.driver_mobile LIKE ? OR v.vehicle_type LIKE ?)');
      params.push(like, like, like, like);
    }
    if (df.mode === 'range') { conds.push('DATE(v.created_at) BETWEEN ? AND ?'); params.push(df.from, df.to); }
    const where = conds.length ? conds.join(' AND ') : '1=1';

    const [branches, vehicles] = await Promise.all([
      getBranches(),
      q(
        `SELECT v.*, b.name branch_name, u.full_name added_by
         FROM vehicles v LEFT JOIN branches b ON b.id = v.branch_id LEFT JOIN users u ON u.id = v.created_by
         WHERE ${where} ORDER BY v.id DESC`,
        params
      ),
    ]);
    res.render('vehicles', {
      vehicles, branches, search, dateFrom: df.from, dateTo: df.to, dateMode: df.mode,
      canPickBranch: isHubOrAdmin(u), error: req.query.err || null, ok: req.query.msg || null, active: 'vehicles',
    });
  }));

  app.post('/vehicles', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const vehicleNo = String(req.body.vehicle_no || '').trim().toUpperCase().replace(/\s+/g, ' ').slice(0, 25);
    if (!vehicleNo) return res.redirect('/vehicles?err=' + encodeURIComponent('Vehicle number is required.'));
    const vehicleType = String(req.body.vehicle_type || 'Cargo Van').trim().slice(0, 50) || 'Cargo Van';
    const driverName = String(req.body.driver_name || '').trim().slice(0, 100);
    const driverMobile = String(req.body.driver_mobile || '').trim().slice(0, 20);
    const notes = String(req.body.notes || '').trim().slice(0, 255);
    const branchId = isHubOrAdmin(u) ? (Number(req.body.branch_id) || null) : u.branch_id;
    try {
      const [ins] = await pool.query(
        'INSERT INTO vehicles (vehicle_no, vehicle_type, driver_name, driver_mobile, branch_id, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [vehicleNo, vehicleType, driverName, driverMobile, branchId, notes, u.id]
      );
      await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'ADD_VEHICLE', entityType: 'VEHICLE', entityId: ins.insertId, details: `${vehicleNo} (${vehicleType})`, ip: req.ip });
      res.redirect('/vehicles?msg=' + encodeURIComponent(`Vehicle ${vehicleNo} added.`));
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') return res.redirect('/vehicles?err=' + encodeURIComponent(`Vehicle ${vehicleNo} already exists.`));
      throw err;
    }
  }));

  app.post('/vehicles/:id/delete', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const [[v]] = await pool.query('SELECT * FROM vehicles WHERE id=?', [req.params.id]);
    if (!v || (!isHubOrAdmin(u) && v.branch_id !== u.branch_id)) return res.redirect('/vehicles?err=' + encodeURIComponent('Permission denied or vehicle not found.'));
    await pool.query('DELETE FROM vehicles WHERE id=?', [v.id]);
    await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'DELETE_VEHICLE', entityType: 'VEHICLE', entityId: v.id, details: v.vehicle_no, ip: req.ip });
    res.redirect('/vehicles?msg=' + encodeURIComponent(`Vehicle ${v.vehicle_no} removed.`));
  }));

  // ---------- Contacts (with Search, Date filter & Excel support) ----------
  app.get('/contacts', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const df = readRange(req.query, { defaultToday: false });
    const search = String(req.query.q || '').trim().slice(0, 60);
    const conds = [], params = [];
    if (!isHubOrAdmin(u)) { conds.push('(c.branch_id=? OR c.branch_id IS NULL)'); params.push(u.branch_id); }
    if (search) {
      const like = `%${search}%`;
      conds.push('(c.name LIKE ? OR c.mobile LIKE ? OR c.gstin LIKE ? OR c.city LIKE ?)');
      params.push(like, like, like, like);
    }
    if (df.mode === 'range') { conds.push('DATE(c.created_at) BETWEEN ? AND ?'); params.push(df.from, df.to); }
    const where = conds.length ? conds.join(' AND ') : '1=1';

    const [branches, contacts] = await Promise.all([
      getBranches(),
      q(
        `SELECT c.*, b.name branch_name, u.full_name added_by
         FROM contacts c LEFT JOIN branches b ON b.id = c.branch_id LEFT JOIN users u ON u.id = c.created_by
         WHERE ${where} ORDER BY c.id DESC`,
        params
      ),
    ]);
    res.render('contacts', {
      contacts, branches, search, dateFrom: df.from, dateTo: df.to, dateMode: df.mode,
      canPickBranch: isHubOrAdmin(u), error: req.query.err || null, ok: req.query.msg || null, active: 'contacts',
    });
  }));

  app.post('/contacts', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const name = String(req.body.name || '').trim().slice(0, 100);
    if (!name) return res.redirect('/contacts?err=' + encodeURIComponent('Contact name is required.'));
    const mobile = String(req.body.mobile || '').trim().slice(0, 20);
    const gstin = String(req.body.gstin || '').trim().toUpperCase().slice(0, 20);
    const contactType = ['SENDER', 'RECEIVER', 'BOTH'].includes(req.body.contact_type) ? req.body.contact_type : 'BOTH';
    const city = String(req.body.city || '').trim().slice(0, 80);
    const address = String(req.body.address || '').trim().slice(0, 255);
    const notes = String(req.body.notes || '').trim().slice(0, 255);
    const branchId = isHubOrAdmin(u) ? (Number(req.body.branch_id) || null) : u.branch_id;
    const [ins] = await pool.query(
      'INSERT INTO contacts (name, mobile, gstin, contact_type, city, address, branch_id, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [name, mobile, gstin, contactType, city, address, branchId, notes, u.id]
    );
    await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'ADD_CONTACT', entityType: 'CONTACT', entityId: ins.insertId, details: `${name} (${contactType})`, ip: req.ip });
    res.redirect('/contacts?msg=' + encodeURIComponent(`Contact ${name} added.`));
  }));

  app.post('/contacts/:id/delete', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const [[c]] = await pool.query('SELECT * FROM contacts WHERE id=?', [req.params.id]);
    if (!c || (!isHubOrAdmin(u) && c.branch_id !== u.branch_id)) return res.redirect('/contacts?err=' + encodeURIComponent('Permission denied or contact not found.'));
    await pool.query('DELETE FROM contacts WHERE id=?', [c.id]);
    await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'DELETE_CONTACT', entityType: 'CONTACT', entityId: c.id, details: c.name, ip: req.ip });
    res.redirect('/contacts?msg=' + encodeURIComponent(`Contact ${c.name} deleted.`));
  }));

  // ---------- Centralized Pondicherry HUB Control ----------
  app.get('/hub', auth, requireHubOrAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const filterBranch = Number(req.query.branch || 0) || '';
    const filterStatus = ['BOOKED', 'IN_TRANSIT', 'RECEIVED', 'HUB_TRANSFER', 'DELIVERED', 'CANCELLED'].includes(req.query.status) ? req.query.status : '';
    const filterPay = ['PAID', 'TO_PAY', 'CREDIT', 'FREE'].includes(req.query.pay) ? req.query.pay : '';
    const search = String(req.query.q || '').trim().slice(0, 60);
    const mSpec = sqlMonthExpr(req.query.month);
    const df = readRange(req.query, { defaultToday: true });

    const conds = [], params = [];
    if (filterBranch) { conds.push('(p.from_branch_id=? OR p.to_branch_id=?)'); params.push(filterBranch, filterBranch); }
    if (filterStatus) { conds.push('p.status=?'); params.push(filterStatus); }
    if (filterPay) { conds.push('p.payment_type=?'); params.push(filterPay); }
    if (search) {
      const like = `%${search}%`;
      conds.push('(p.lr_no LIKE ? OR p.sender_name LIKE ? OR p.receiver_name LIKE ? OR p.sender_mobile LIKE ? OR p.receiver_mobile LIKE ?)');
      params.push(like, like, like, like, like);
    }
    if (df.mode === 'range') { conds.push('DATE(p.booking_date) BETWEEN ? AND ?'); params.push(df.from, df.to); }
    else if (df.mode === 'today' && !search) { conds.push('DATE(p.booking_date)=CURDATE()'); }
    const where = conds.length ? conds.join(' AND ') : '1=1';

    await ensureExtendedTables(pool);
    const branches = await getBranches();
    const hubBranches = branches.filter(x => Number(x.is_hub) === 1);
    const mainHub = hubBranches.find(x => x.code === 'PDY') || hubBranches[0] || branches[0];
    const reqPayBranch = Number(req.query.pay_branch || 0);
    const payBranchId = (reqPayBranch && hubBranches.some(x => Number(x.id) === reqPayBranch))
      ? reqPayBranch
      : (u.branch_id && hubBranches.some(x => Number(x.id) === Number(u.branch_id)) ? Number(u.branch_id) : (mainHub ? Number(mainHub.id) : null));
    const selectedHubBranch = hubBranches.find(x => Number(x.id) === Number(payBranchId)) || mainHub || { id: payBranchId, name: u.branch_name || 'Pondicherry', code: u.branch_code || 'PDY' };
    const appSettings = res.locals.appSettings || await getAppSettings(pool);
    const hubGroup = payBranchId ? await getBranchHubGroupIds(pool, payBranchId) : { isHub: false, ids: [] };

    const actCond = df.mode === 'range' ? 'WHERE DATE(a.created_at) BETWEEN ? AND ?' : (df.mode === 'today' ? 'WHERE DATE(a.created_at)=CURDATE()' : '');
    const actP = df.mode === 'range' ? [df.from, df.to] : [];

    const [
      mRows, [netStats], [tripStats], transfers, allParcels, branchOverview,
      allBranchCommissions, commissionPayments, activities, paymentSubmissions,
    ] = await Promise.all([
      mSpec.val ? Promise.resolve([{ m: mSpec.val }]) : q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"),
      q(`SELECT COUNT(*) total_parcels, SUM(status='BOOKED') booked, SUM(status='IN_TRANSIT') in_transit,
           SUM(status='RECEIVED') received, SUM(status='HUB_TRANSFER') hub_transfer,
           SUM(status='DELIVERED' AND DATE(delivered_at)=CURDATE()) delivered_today,
           COALESCE(SUM(CASE WHEN DATE(booking_date)=CURDATE() THEN net_amount ELSE 0 END),0) billed_today FROM parcels`),
      q("SELECT COUNT(*) AS total_trips, COALESCE(SUM(status='DISPATCHED'),0) AS dispatched, COALESCE(SUM(status='ARRIVED'),0) AS arrived FROM trips"),
      q(`SELECT p.*, fb.name from_name, tb.name to_name, tu.full_name transferred_by_name
         FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id
         LEFT JOIN users tu ON tu.id=p.transferred_by WHERE p.status='HUB_TRANSFER' ORDER BY p.transferred_at DESC, p.id DESC`),
      q(`SELECT p.*, fb.name from_name, tb.name to_name, u.full_name booked_by
         FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id
         JOIN users u ON u.id=p.created_by WHERE ${where} ORDER BY p.id DESC LIMIT 200`, params),
      q(`SELECT b.id, b.code, b.name, b.is_hub, b.hub_branch_id, COALESCE(hb.name, 'Pondicherry') AS parent_hub_name,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND p.status<>'CANCELLED') AS booked_total,
           (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.from_branch_id=b.id AND p.status<>'CANCELLED') AS billed_total,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND DATE(p.booking_date)=CURDATE() AND p.status<>'CANCELLED') AS booked_today,
           (SELECT COUNT(*) FROM parcels p WHERE p.to_branch_id=b.id AND p.status IN ('BOOKED','IN_TRANSIT')) AS incoming,
           (SELECT COUNT(*) FROM parcels p WHERE p.to_branch_id=b.id AND p.status='RECEIVED') AS stock,
           (SELECT COUNT(*) FROM parcels p WHERE (p.from_branch_id=b.id OR p.to_branch_id=b.id) AND p.status='HUB_TRANSFER') AS hub_transfers,
           (SELECT COALESCE(-SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE(l.entry_date)=CURDATE() AND l.category IN (${earnListSql})) AS earn_today,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id) AS balance
         FROM branches b LEFT JOIN branches hb ON hb.id=b.hub_branch_id ORDER BY b.is_hub DESC, b.name`),
      getHubCommissionOverview(pool, { month: mSpec.val }),
      listCommissionPayments(pool, { branchIds: hubGroup.ids.length ? hubGroup.ids : [payBranchId], limit: 25 }),
      q(`SELECT a.*, u.full_name user_name, u.username, b.name branch_name
         FROM activity_logs a LEFT JOIN users u ON u.id=a.user_id LEFT JOIN branches b ON b.id=a.branch_id
         ${actCond} ORDER BY a.id DESC LIMIT 50`, actP),
      listHoPayments(pool, { limit: 40 }),
    ]);

    const curMonth = mSpec.val || mRows[0].m;
    const hubCommission = allBranchCommissions.find(x => Number(x.id) === Number(payBranchId)) || allBranchCommissions[0] || {
      id: payBranchId, name: selectedHubBranch.name, code: selectedHubBranch.code, is_hub: true,
      associated_branches: [], branch_breakdown: [], hub_month_bills: 0, hub_month_billed: 0,
      branches_month_bills: 0, branches_month_billed: 0, fee_rate: BILL_FEE_RS, month_bills: 0, month_billed: 0,
      month_payable: 0, month_paid: 0, month_pending: 0, month_outstanding: 0, month_status: 'PAID',
      total_bills: 0, total_billed: 0, total_payable: 0, total_paid: 0, total_pending: 0, total_outstanding: 0, overall_status: 'PAID',
    };
    const commissionUpi = await buildAdminQrInfo(appSettings, Math.max(0, hubCommission.total_outstanding), `${selectedHubBranch.name} Consolidated Commission`);

    res.render('hub', {
      branches, hubBranches, curMonth, selectedHubBranch, hubCommission, commissionUpi, commissionPayments,
      allBranchCommissions, netStats, tripStats, transfers, allParcels, branchOverview, activities, paymentSubmissions,
      pendingPaymentCount: paymentSubmissions.filter(x => x.status === 'PENDING').length,
      isSystemAdmin: isAdmin(u),
      dateMode: df.mode, dateFrom: df.from, dateTo: df.to,
      filters: { branch: filterBranch, status: filterStatus, pay: filterPay, q: search },
      ok: req.query.msg || null, error: req.query.err || null, active: 'hub',
    });
  }));

  app.post('/hub/parcel/:id/status', auth, requireHubOrAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const nextStatus = String(req.body.status || '').trim();
    if (!['BOOKED', 'IN_TRANSIT', 'RECEIVED', 'HUB_TRANSFER', 'DELIVERED', 'CANCELLED'].includes(nextStatus)) {
      return res.redirect(req.get('Referrer') || '/hub');
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[p]] = await conn.query('SELECT * FROM parcels WHERE id=? FOR UPDATE', [req.params.id]);
      if (!p) { await conn.rollback(); return res.redirect('/hub?err=' + encodeURIComponent('Parcel not found.')); }
      if (p.status === 'CANCELLED' || (p.status === 'DELIVERED' && nextStatus !== 'CANCELLED')) {
        await conn.rollback();
        return res.redirect(appendQueryParam(req.get('Referrer') || '/hub', 'err', 'This parcel status cannot be changed.'));
      }
      if (nextStatus === 'CANCELLED') await cancelParcelLedger(conn, p, u, req.body.reason || 'Cancelled from HUB');
      else if (nextStatus === 'DELIVERED') await markParcelDelivered(conn, p, u);
      else if (nextStatus === 'HUB_TRANSFER') {
        const reason = String(req.body.reason || 'Managed / transferred to HUB').trim().slice(0, 255);
        await conn.query("UPDATE parcels SET status='HUB_TRANSFER', transferred_to_hub=1, hub_transfer_reason=?, transferred_at=NOW(), transferred_by=? WHERE id=?", [reason, u.id, p.id]);
      } else await conn.query('UPDATE parcels SET status=? WHERE id=?', [nextStatus, p.id]);
      await logActivity(conn, { userId: u.id, branchId: u.branch_id, action: 'HUB_STATUS_UPDATE', entityType: 'PARCEL', entityId: p.id, details: `${p.lr_no}: ${p.status} -> ${nextStatus}`, ip: req.ip });
      await conn.commit();
      res.redirect(req.get('Referrer') || '/hub');
    } catch (err) { await conn.rollback(); throw err; } finally { conn.release(); }
  }));

  // ---------- Dedicated Accounts -> Pay to Admin (Hub -> Admin Consolidated Billing) ----------
  app.get('/pay-head-office', auth, wrap(async (req, res) => {
    const u = req.session.user;
    if (!isHubOrAdmin(u)) {
      return res.status(403).render('error', { message: 'Branches do not pay Admin directly. Use Accounts -> Pay to Hub to settle branch balances.' });
    }
    await ensureExtendedTables(pool);
    const branches = await getBranches();
    const hubBranches = branches.filter(x => Number(x.is_hub) === 1);
    const mainHub = hubBranches.find(x => x.code === 'PDY') || hubBranches[0] || branches[0];
    const reqHubId = Number(req.query.branch || req.query.hub || 0);
    const selectedHubId = (isAdmin(u) && reqHubId && hubBranches.some(x => Number(x.id) === reqHubId))
      ? reqHubId
      : (u.branch_id && hubBranches.some(x => Number(x.id) === Number(u.branch_id)) ? Number(u.branch_id) : (mainHub ? Number(mainHub.id) : null));
    const appSettings = res.locals.appSettings || await getAppSettings(pool);
    const mSpec = sqlMonthExpr(req.query.month);
    const df = readRange(req.query, { defaultToday: false });

    const [mRows, allBranchCommissions] = await Promise.all([
      mSpec.val ? Promise.resolve([{ m: mSpec.val }]) : q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"),
      getHubCommissionOverview(pool, { month: mSpec.val }),
    ]);
    const curMonth = mSpec.val || mRows[0].m;
    const hubCommission = allBranchCommissions.find(x => Number(x.id) === Number(selectedHubId)) || allBranchCommissions[0] || {
      id: selectedHubId, name: (mainHub && mainHub.name) || 'Pondicherry', code: (mainHub && mainHub.code) || 'PDY', is_hub: true,
      associated_branches: [], branch_breakdown: [], hub_month_bills: 0, hub_month_billed: 0,
      branches_month_bills: 0, branches_month_billed: 0, fee_rate: BILL_FEE_RS, month_bills: 0, month_billed: 0,
      month_payable: 0, month_paid: 0, month_pending: 0, month_outstanding: 0, month_status: 'PAID',
      total_bills: 0, total_billed: 0, total_payable: 0, total_paid: 0, total_pending: 0, total_outstanding: 0, overall_status: 'PAID',
    };
    const groupIds = hubCommission.branch_breakdown && hubCommission.branch_breakdown.length ? hubCommission.branch_breakdown.map(x => Number(x.id)) : [Number(hubCommission.id)];
    const [commissionPayments, commissionUpi] = await Promise.all([
      listCommissionPayments(pool, { branchIds: isAdmin(u) ? null : groupIds, from: df.from, to: df.to, limit: 35 }),
      buildAdminQrInfo(appSettings, Math.max(0, hubCommission.total_outstanding), `${hubCommission.name} Consolidated Commission`),
    ]);
    const returnTo = '/pay-head-office' + (isAdmin(u) && hubCommission.id ? '?branch=' + hubCommission.id : '');
    res.render('pay_ho', {
      branches: hubBranches, curMonth, dateFrom: df.from, dateTo: df.to,
      selectedBranch: { id: hubCommission.id, name: hubCommission.name, code: hubCommission.code, is_hub: true },
      hubCommission, allBranchCommissions, commissionUpi, commissionPayments,
      pendingCommissionCount: commissionPayments.filter(x => x.status === 'PENDING').length,
      isSystemAdmin: isAdmin(u), canSwitchHub: isAdmin(u) && hubBranches.length > 1, returnTo,
      ok: req.query.msg || null, error: req.query.err || null, active: 'pay_ho',
    });
  }));

  // ---------- Dedicated Accounts -> Pay to Hub ----------
  app.get('/pay-to-hub', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const branches = await getBranches();
    const canVerifyPayments = isHubOrAdmin(u);
    const b = resolveBranch(req, branches);
    const selectedBranch = branches.find(x => Number(x.id) === Number(b)) || { id: b, name: u.branch_name, code: u.branch_code };
    const appSettings = res.locals.appSettings || await getAppSettings(pool);
    const mainHub = branches.find(x => Number(x.is_hub) === 1) || { name: 'Pondicherry', code: 'PDY' };
    const parentHub = branches.find(x => Number(x.id) === Number(selectedBranch.hub_branch_id)) || mainHub;
    const df = readRange(req.query, { defaultToday: false });

    const [[{ curBal }], [branchStats], branchPayments, paymentSubmissions] = await Promise.all([
      q('SELECT COALESCE(SUM(amount),0) curBal FROM ledger_entries WHERE branch_id=?', [b]),
      q(`SELECT COALESCE(SUM(status='PENDING'),0) pending_cnt, COALESCE(SUM(CASE WHEN status='PENDING' THEN amount ELSE 0 END),0) pending_amt,
           COALESCE(SUM(status='VERIFIED'),0) verified_cnt, COALESCE(SUM(CASE WHEN status='VERIFIED' THEN amount ELSE 0 END),0) verified_amt
         FROM head_office_payments WHERE branch_id=?`, [b]),
      listHoPayments(pool, { branchId: b, from: df.from, to: df.to, limit: 25 }),
      canVerifyPayments ? listHoPayments(pool, { from: df.from, to: df.to, limit: 50 }) : Promise.resolve([]),
    ]);
    const upiPayment = await buildUpiPaymentInfo({ upiId: appSettings.hub_upi_id, upiName: appSettings.hub_upi_name, amount: Math.max(0, Number(curBal)), branchName: selectedBranch.name });
    const returnTo = '/pay-to-hub' + (canVerifyPayments && selectedBranch.id ? '?branch=' + selectedBranch.id : '');
    res.render('pay_to_hub', {
      branches, selectedBranch, parentHub, canSwitchBranch: canVerifyPayments, canVerifyPayments,
      curBal: Number(curBal), branchStats, branchPayments, paymentSubmissions,
      dateFrom: df.from, dateTo: df.to,
      pendingPaymentCount: paymentSubmissions.filter(x => x.status === 'PENDING').length,
      upiPayment, returnTo, ok: req.query.msg || null, error: req.query.err || null, active: 'pay_hub',
    });
  }));

  app.post('/commission-payments/submit', auth, wrap(async (req, res) => {
    const u = req.session.user;
    if (!isHubOrAdmin(u)) return res.status(403).render('error', { message: 'Only Hubs can submit consolidated billing commission payments to Admin.' });
    await ensureExtendedTables(pool);
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/hub').startsWith('/') ? String(req.body.return_to || req.get('Referrer') || '/hub') : '/hub';
    const branchId = isAdmin(u) ? (Number(req.body.branch_id) || 0) : (Number(req.body.branch_id) || u.branch_id);
    const group = branchId ? await getBranchHubGroupIds(pool, branchId) : { isHub: false, ids: [] };
    if (!group.isHub) return res.status(403).render('error', { message: 'Only Hub branches can submit consolidated billing payments to Admin.' });

    const [[curMRow]] = await pool.query("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m");
    const billMonth = /^\d{4}-\d{2}$/.test(req.body.bill_month || '') ? req.body.bill_month : curMRow.m;
    const amount = r2(num(req.body.amount));
    const upiTxnId = String(req.body.upi_txn_id || '').trim().replace(/\s+/g, '').slice(0, 100);
    const note = String(req.body.note || '').trim().slice(0, 255);
    const screenshotName = req.body.screenshot_dataurl ? String(req.body.screenshot_name || 'commission-proof').trim().slice(0, 150) : null;
    const img = req.body.screenshot_dataurl ? parseImageDataUrl(req.body.screenshot_dataurl) : null;
    if (amount <= 0) return res.redirect(appendQueryParam(returnTo, 'err', 'Enter a valid commission amount greater than zero.'));
    if (upiTxnId.length < 4) return res.redirect(appendQueryParam(returnTo, 'err', 'Enter a valid UPI Transaction ID / Reference (min 4 chars).'));
    if (req.body.screenshot_dataurl && !img) return res.redirect(appendQueryParam(returnTo, 'err', 'Screenshot must be a valid PNG, JPG, or WEBP under 2.5 MB.'));
    const [[dup]] = await pool.query("SELECT id FROM hub_commission_payments WHERE branch_id IN (?) AND upi_txn_id=? AND status<>'REJECTED' LIMIT 1", [group.ids, upiTxnId]);
    if (dup) return res.redirect(appendQueryParam(returnTo, 'err', `UPI Transaction ID ${upiTxnId} was already submitted.`));

    const [[billStat]] = await pool.query("SELECT COUNT(*) bills FROM parcels WHERE from_branch_id IN (?) AND DATE_FORMAT(booking_date,'%Y-%m')=? AND status<>'CANCELLED'", [group.ids, billMonth]);
    const [ins] = await pool.query(
      `INSERT INTO hub_commission_payments (branch_id, bill_month, bills_count, rate_per_bill, amount, payment_mode, upi_txn_id, note, screenshot_mime, screenshot_data, screenshot_name, status, submitted_by, submitted_at)
       VALUES (?, ?, ?, ?, ?, 'UPI', ?, ?, ?, ?, ?, 'PENDING', ?, NOW())`,
      [branchId, billMonth, Number(billStat.bills || 0), BILL_FEE_RS, amount, upiTxnId, note, img ? img.mime : null, img ? img.buffer : null, screenshotName, u.id]
    );
    await logActivity(pool, { userId: u.id, branchId, action: 'SUBMIT_BILL_COMMISSION', entityType: 'COMMISSION_PAYMENT', entityId: ins.insertId, details: `${billMonth} UPI ${upiTxnId} ₹${amount.toFixed(2)}`, ip: req.ip });
    res.redirect(appendQueryParam(returnTo, 'msg', `Consolidated commission payment ₹${amount.toFixed(2)} for ${billMonth} (Ref: ${upiTxnId}) submitted for Admin verification.`));
  }));

  app.get('/commission-payments/:id/screenshot', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[row]] = await pool.query('SELECT branch_id, screenshot_mime, screenshot_data FROM hub_commission_payments WHERE id=?', [req.params.id]);
    if (!row || !row.screenshot_data) return res.status(404).send('Screenshot not found');
    if (!isHubOrAdmin(u) && Number(row.branch_id) !== Number(u.branch_id)) return res.status(403).send('Forbidden');
    res.set('Cache-Control', 'private, max-age=300');
    res.type(row.screenshot_mime || 'image/png').send(row.screenshot_data);
  }));

  app.post('/payments/submit', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/ledger').startsWith('/') ? String(req.body.return_to || req.get('Referrer') || '/ledger') : '/ledger';
    const branchId = isHubOrAdmin(u) ? (Number(req.body.branch_id) || u.branch_id) : u.branch_id;
    const amount = r2(num(req.body.amount));
    const upiTxnId = String(req.body.upi_txn_id || '').trim().replace(/\s+/g, '').slice(0, 100);
    const note = String(req.body.note || '').trim().slice(0, 255);
    const screenshotName = String(req.body.screenshot_name || 'payment-proof').trim().slice(0, 150);
    const img = parseImageDataUrl(req.body.screenshot_dataurl);
    if (!branchId) return res.redirect(appendQueryParam(returnTo, 'err', 'Select a branch for this payment.'));
    if (amount <= 0) return res.redirect(appendQueryParam(returnTo, 'err', 'Enter a valid payment amount greater than zero.'));
    if (upiTxnId.length < 4) return res.redirect(appendQueryParam(returnTo, 'err', 'Enter a valid UPI Transaction ID / UTR.'));
    if (!img) return res.redirect(appendQueryParam(returnTo, 'err', 'Upload a valid payment screenshot image (PNG, JPG, or WEBP under 2.5 MB).'));
    const [[dup]] = await pool.query("SELECT id FROM head_office_payments WHERE branch_id=? AND upi_txn_id=? AND status<>'REJECTED' LIMIT 1", [branchId, upiTxnId]);
    if (dup) return res.redirect(appendQueryParam(returnTo, 'err', `UPI Transaction ID ${upiTxnId} was already submitted.`));

    const [ins] = await pool.query(
      `INSERT INTO head_office_payments (branch_id, submitted_by, amount, upi_txn_id, note, screenshot_mime, screenshot_data, screenshot_name, status, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NOW())`,
      [branchId, u.id, amount, upiTxnId, note, img.mime, img.buffer, screenshotName]
    );
    await logActivity(pool, { userId: u.id, branchId, action: 'SUBMIT_HO_PAYMENT', entityType: 'HO_PAYMENT', entityId: ins.insertId, details: `UPI ${upiTxnId} ₹${amount.toFixed(2)}`, ip: req.ip });
    res.redirect(appendQueryParam(returnTo, 'msg', `Payment proof ₹${amount.toFixed(2)} (UPI ${upiTxnId}) submitted for Pondicherry HUB verification.`));
  }));

  app.get('/payments/:id/screenshot', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[row]] = await pool.query('SELECT branch_id, screenshot_mime, screenshot_data FROM head_office_payments WHERE id=?', [req.params.id]);
    if (!row) return res.status(404).send('Screenshot not found');
    if (!isHubOrAdmin(u) && Number(row.branch_id) !== Number(u.branch_id)) return res.status(403).send('Forbidden');
    res.set('Cache-Control', 'private, max-age=300');
    res.type(row.screenshot_mime || 'image/png').send(row.screenshot_data);
  }));

  async function processHoPayment(req, res, status) {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.get('Referrer') || '/hub');
    const note = String(req.body.verify_note || (status === 'REJECTED' ? 'Verification rejected by HUB' : '')).trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[sub]] = await conn.query('SELECT * FROM head_office_payments WHERE id=? FOR UPDATE', [req.params.id]);
      if (!sub || sub.status !== 'PENDING') { await conn.rollback(); return res.redirect(appendQueryParam(returnTo, 'err', 'Payment submission not found or already processed.')); }
      if (status === 'VERIFIED') {
        const amt = r2(Number(sub.amount));
        const ledgerNote = `Verified UPI ${sub.upi_txn_id}${sub.note ? ' · ' + sub.note : ''}${note ? ' (' + note + ')' : ''}`.slice(0, 255);
        const [ledIns] = await conn.query("INSERT INTO ledger_entries (branch_id, user_id, entry_date, category, amount, note) VALUES (?, ?, NOW(), 'HEAD_OFFICE', ?, ?)", [sub.branch_id, u.id, -amt, ledgerNote]);
        await conn.query("UPDATE head_office_payments SET status='VERIFIED', verified_by=?, verified_at=NOW(), verify_note=?, ledger_entry_id=? WHERE id=?", [u.id, note, ledIns.insertId, sub.id]);
        await logActivity(conn, { userId: u.id, branchId: sub.branch_id, action: 'VERIFY_HO_PAYMENT', entityType: 'HO_PAYMENT', entityId: sub.id, details: `Verified UPI ${sub.upi_txn_id} ₹${amt.toFixed(2)}`, ip: req.ip });
        await conn.commit();
        return res.redirect(appendQueryParam(returnTo, 'msg', `Payment ₹${amt.toFixed(2)} (UPI ${sub.upi_txn_id}) verified and closed in ledger.`));
      }
      await conn.query("UPDATE head_office_payments SET status='REJECTED', verified_by=?, verified_at=NOW(), verify_note=? WHERE id=?", [u.id, note, sub.id]);
      await logActivity(conn, { userId: u.id, branchId: sub.branch_id, action: 'REJECT_HO_PAYMENT', entityType: 'HO_PAYMENT', entityId: sub.id, details: `Rejected UPI ${sub.upi_txn_id}: ${note}`, ip: req.ip });
      await conn.commit();
      res.redirect(appendQueryParam(returnTo, 'msg', `Payment UPI ${sub.upi_txn_id} rejected. Ledger balance unchanged.`));
    } catch (err) { await conn.rollback(); throw err; } finally { conn.release(); }
  }
  app.post('/payments/:id/verify', auth, requireHubOrAdmin, wrap((req, res) => processHoPayment(req, res, 'VERIFIED')));
  app.post('/payments/:id/reject', auth, requireHubOrAdmin, wrap((req, res) => processHoPayment(req, res, 'REJECTED')));

  app.get('/settings/admin-qr', auth, requireHubOrAdmin, wrap(async (req, res) => {
    const img = await getAdminQrImage(pool);
    if (!img) return res.status(404).send('Admin QR image not uploaded');
    res.set('Cache-Control', 'private, max-age=60');
    res.type(img.mime).send(img.buffer);
  }));

  app.post('/settings/hub-upi', auth, requireHubOrAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/pay-to-hub').startsWith('/') ? String(req.body.return_to || req.get('Referrer') || '/pay-to-hub') : '/pay-to-hub';
    const hubUpiId = String(req.body.hub_upi_id || '').trim().slice(0, 100);
    const hubUpiName = String(req.body.hub_upi_name || '').trim().slice(0, 100);
    if (hubUpiId && !/^[\w.\-]{2,}@[a-zA-Z0-9.\-]{2,}$/.test(hubUpiId)) return res.redirect(appendQueryParam(returnTo, 'err', 'Invalid Hub UPI ID format (expected e.g. hubname@bank).'));
    const upsert = (k, v) => pool.query('INSERT INTO settings (skey, svalue, updated_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE svalue=VALUES(svalue), updated_by=VALUES(updated_by)', [k, v, u.id]);
    await upsert('hub_upi_id', hubUpiId);
    await upsert('hub_upi_name', hubUpiName);
    invalidateSettingsCache();
    await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'UPDATE_HUB_UPI', entityType: 'SETTINGS', details: `HubUPI=${hubUpiId || '(cleared)'}`, ip: req.ip });
    res.redirect(appendQueryParam(returnTo, 'msg', 'Hub receiving UPI settings updated for Branch settlements.'));
  }));
}

module.exports = { registerManagementRoutes };
