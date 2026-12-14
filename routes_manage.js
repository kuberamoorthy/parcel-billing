const bcrypt = require('bcryptjs');
const {
  num,
  r2,
  BILL_FEE_RS,
  ALL_EARN_CATS,
  rowsToMap,
  isAdmin,
  isHubOrAdmin,
  auth,
  requireAdmin,
  requireHubOrAdmin,
  wrap,
  logActivity,
  insertBranchLedger,
  markParcelDelivered,
  cancelParcelLedger,
  ensureExtendedTables,
  getAppSettings,
  getAdminQrImage,
  invalidateSettingsCache,
  getBranchHubGroupIds,
  getHubCommissionOverview,
  buildUpiPaymentInfo,
  parseImageDataUrl,
} = require('./helpers');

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

/**
 * Registers Vehicles, Contacts, Centralized HUB Control, Pay Admin, and Admin routes.
 */
function registerManagementRoutes(app, { pool, q, getBranches, invalidateBranches, resolveBranch, sqlDateExpr, sqlMonthExpr }) {
  const earnListSql = ALL_EARN_CATS.map(c => `'${c}'`).join(',');

  async function listHoPayments({ branchId = null, limit = 40 } = {}) {
    const whereSql = branchId ? 'WHERE hp.branch_id=?' : '';
    const orderSql = branchId
      ? 'ORDER BY hp.id DESC LIMIT ?'
      : "ORDER BY FIELD(hp.status,'PENDING','REJECTED','VERIFIED'), hp.id DESC LIMIT ?";
    const params = branchId ? [branchId, limit] : [limit];
    return q(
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
  }

  async function listCommissionPayments({ branchId = null, branchIds = null, limit = 60 } = {}) {
    let whereSql = '';
    let params = [limit];
    if (Array.isArray(branchIds) && branchIds.length) {
      whereSql = 'WHERE cp.branch_id IN (?)';
      params = [branchIds, limit];
    } else if (branchId) {
      whereSql = 'WHERE cp.branch_id=?';
      params = [branchId, limit];
    }
    const orderSql = (branchId || (Array.isArray(branchIds) && branchIds.length))
      ? 'ORDER BY cp.id DESC LIMIT ?'
      : "ORDER BY FIELD(cp.status,'PENDING','REJECTED','VERIFIED'), cp.id DESC LIMIT ?";
    return q(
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
  }

  // ---------- vehicles ----------
  app.get('/vehicles', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const where = isHubOrAdmin(u) ? '1=1' : '(v.branch_id=? OR v.branch_id IS NULL)';
    const params = isHubOrAdmin(u) ? [] : [u.branch_id];
    const [branches, vehicles] = await Promise.all([
      getBranches(),
      q(
        `SELECT v.*, b.name branch_name, u.full_name added_by
         FROM vehicles v
         LEFT JOIN branches b ON b.id = v.branch_id
         LEFT JOIN users u ON u.id = v.created_by
         WHERE ${where}
         ORDER BY v.id DESC`,
        params
      ),
    ]);
    res.render('vehicles', {
      vehicles,
      branches,
      canPickBranch: isHubOrAdmin(u),
      error: req.query.err || null,
      ok: req.query.msg || null,
      active: 'vehicles',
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
        `INSERT INTO vehicles (vehicle_no, vehicle_type, driver_name, driver_mobile, branch_id, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [vehicleNo, vehicleType, driverName, driverMobile, branchId, notes, u.id]
      );
      await logActivity(pool, {
        userId: u.id, branchId: u.branch_id, action: 'ADD_VEHICLE',
        entityType: 'VEHICLE', entityId: ins.insertId, details: `${vehicleNo} (${vehicleType})`, ip: req.ip,
      });
      res.redirect('/vehicles?msg=' + encodeURIComponent(`Vehicle ${vehicleNo} added.`));
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.redirect('/vehicles?err=' + encodeURIComponent(`Vehicle ${vehicleNo} already exists.`));
      }
      throw err;
    }
  }));

  app.post('/vehicles/:id/delete', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const [[v]] = await pool.query('SELECT * FROM vehicles WHERE id=?', [req.params.id]);
    if (!v || (!isHubOrAdmin(u) && v.branch_id !== u.branch_id)) {
      return res.redirect('/vehicles?err=' + encodeURIComponent('Permission denied or vehicle not found.'));
    }
    await pool.query('DELETE FROM vehicles WHERE id=?', [v.id]);
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'DELETE_VEHICLE',
      entityType: 'VEHICLE', entityId: v.id, details: v.vehicle_no, ip: req.ip,
    });
    res.redirect('/vehicles?msg=' + encodeURIComponent(`Vehicle ${v.vehicle_no} removed.`));
  }));

  // ---------- contacts ----------
  app.get('/contacts', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const search = String(req.query.q || '').trim();
    const conds = [];
    const params = [];
    if (!isHubOrAdmin(u)) {
      conds.push('(c.branch_id=? OR c.branch_id IS NULL)');
      params.push(u.branch_id);
    }
    if (search) {
      const like = '%' + search + '%';
      conds.push('(c.name LIKE ? OR c.mobile LIKE ? OR c.gstin LIKE ? OR c.city LIKE ?)');
      params.push(like, like, like, like);
    }
    const where = conds.length ? conds.join(' AND ') : '1=1';
    const [branches, contacts] = await Promise.all([
      getBranches(),
      q(
        `SELECT c.*, b.name branch_name, u.full_name added_by
         FROM contacts c
         LEFT JOIN branches b ON b.id = c.branch_id
         LEFT JOIN users u ON u.id = c.created_by
         WHERE ${where}
         ORDER BY c.id DESC`,
        params
      ),
    ]);
    res.render('contacts', {
      contacts,
      branches,
      search,
      canPickBranch: isHubOrAdmin(u),
      error: req.query.err || null,
      ok: req.query.msg || null,
      active: 'contacts',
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
      `INSERT INTO contacts (name, mobile, gstin, contact_type, city, address, branch_id, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, mobile, gstin, contactType, city, address, branchId, notes, u.id]
    );
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'ADD_CONTACT',
      entityType: 'CONTACT', entityId: ins.insertId, details: `${name} (${contactType})`, ip: req.ip,
    });
    res.redirect('/contacts?msg=' + encodeURIComponent(`Contact ${name} added.`));
  }));

  app.post('/contacts/:id/delete', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const [[c]] = await pool.query('SELECT * FROM contacts WHERE id=?', [req.params.id]);
    if (!c || (!isHubOrAdmin(u) && c.branch_id !== u.branch_id)) {
      return res.redirect('/contacts?err=' + encodeURIComponent('Permission denied or contact not found.'));
    }
    await pool.query('DELETE FROM contacts WHERE id=?', [c.id]);
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'DELETE_CONTACT',
      entityType: 'CONTACT', entityId: c.id, details: c.name, ip: req.ip,
    });
    res.redirect('/contacts?msg=' + encodeURIComponent(`Contact ${c.name} deleted.`));
  }));

  // ---------- Centralized Pondicherry HUB Control ----------
  app.get('/hub', auth, requireHubOrAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const filterBranch = Number(req.query.branch || 0) || '';
    const filterStatus = ['BOOKED', 'IN_TRANSIT', 'RECEIVED', 'HUB_TRANSFER', 'DELIVERED', 'CANCELLED'].includes(req.query.status) ? req.query.status : '';
    const filterPay = ['PAID', 'TO_PAY', 'CREDIT', 'FREE'].includes(req.query.pay) ? req.query.pay : '';
    const search = String(req.query.q || '').trim();
    const mSpec = sqlMonthExpr(req.query.month);

    const conds = [];
    const params = [];
    if (filterBranch) {
      conds.push('(p.from_branch_id=? OR p.to_branch_id=?)');
      params.push(filterBranch, filterBranch);
    }
    if (filterStatus) {
      conds.push('p.status=?');
      params.push(filterStatus);
    }
    if (filterPay) {
      conds.push('p.payment_type=?');
      params.push(filterPay);
    }
    if (search) {
      const like = '%' + search + '%';
      conds.push('(p.lr_no LIKE ? OR p.sender_name LIKE ? OR p.receiver_name LIKE ? OR p.sender_mobile LIKE ? OR p.receiver_mobile LIKE ?)');
      params.push(like, like, like, like, like);
    }
    const where = conds.length ? conds.join(' AND ') : '1=1';

    await ensureExtendedTables(pool);
    const branches = await getBranches();
    const hubBranches = branches.filter(x => Number(x.is_hub) === 1);
    const mainHub = hubBranches.find(x => x.code === 'PDY') || hubBranches[0] || branches[0];
    const reqPayBranch = Number(req.query.pay_branch || 0);
    const payBranchId = (reqPayBranch && hubBranches.some(x => Number(x.id) === reqPayBranch))
      ? reqPayBranch
      : (u.branch_id && hubBranches.some(x => Number(x.id) === Number(u.branch_id))
        ? Number(u.branch_id)
        : (mainHub ? Number(mainHub.id) : null));
    const selectedHubBranch = hubBranches.find(x => Number(x.id) === Number(payBranchId))
      || mainHub
      || { id: payBranchId, name: u.branch_name || 'Pondicherry', code: u.branch_code || 'PDY' };
    const appSettings = res.locals.appSettings || await getAppSettings(pool);
    const hubGroup = payBranchId ? await getBranchHubGroupIds(pool, payBranchId) : { isHub: false, ids: [] };

    const [
      mRows,
      [netStats],
      [tripStats],
      transfers,
      allParcels,
      branchOverview,
      allBranchCommissions,
      commissionPayments,
      activities,
      paymentSubmissions,
    ] = await Promise.all([
      mSpec.val ? Promise.resolve([{ m: mSpec.val }]) : q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"),
      q(
        `SELECT
           COUNT(*) total_parcels,
           SUM(status='BOOKED') booked,
           SUM(status='IN_TRANSIT') in_transit,
           SUM(status='RECEIVED') received,
           SUM(status='HUB_TRANSFER') hub_transfer,
           SUM(status='DELIVERED' AND DATE(delivered_at)=CURDATE()) delivered_today,
           COALESCE(SUM(CASE WHEN DATE(booking_date)=CURDATE() THEN net_amount ELSE 0 END),0) billed_today
         FROM parcels`
      ),
      q(
        `SELECT COUNT(*) AS total_trips,
           COALESCE(SUM(status='DISPATCHED'),0) AS dispatched,
           COALESCE(SUM(status='ARRIVED'),0) AS arrived
         FROM trips`
      ),
      q(
        `SELECT p.*, fb.name from_name, tb.name to_name, tu.full_name transferred_by_name
         FROM parcels p
         JOIN branches fb ON fb.id = p.from_branch_id
         JOIN branches tb ON tb.id = p.to_branch_id
         LEFT JOIN users tu ON tu.id = p.transferred_by
         WHERE p.status = 'HUB_TRANSFER'
         ORDER BY p.transferred_at DESC, p.id DESC`
      ),
      q(
        `SELECT p.*, fb.name from_name, tb.name to_name, u.full_name booked_by
         FROM parcels p
         JOIN branches fb ON fb.id = p.from_branch_id
         JOIN branches tb ON tb.id = p.to_branch_id
         JOIN users u ON u.id = p.created_by
         WHERE ${where}
         ORDER BY p.id DESC LIMIT 200`,
        params
      ),
      q(
        `SELECT b.id, b.code, b.name, b.is_hub, b.hub_branch_id,
           COALESCE(hb.name, 'Pondicherry') AS parent_hub_name,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND p.status<>'CANCELLED') AS booked_total,
           (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.from_branch_id=b.id AND p.status<>'CANCELLED') AS billed_total,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND DATE(p.booking_date)=CURDATE() AND p.status<>'CANCELLED') AS booked_today,
           (SELECT COUNT(*) FROM parcels p WHERE p.to_branch_id=b.id AND p.status IN ('BOOKED','IN_TRANSIT')) AS incoming,
           (SELECT COUNT(*) FROM parcels p WHERE p.to_branch_id=b.id AND p.status='RECEIVED') AS stock,
           (SELECT COUNT(*) FROM parcels p WHERE (p.from_branch_id=b.id OR p.to_branch_id=b.id) AND p.status='HUB_TRANSFER') AS hub_transfers,
           (SELECT COALESCE(-SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE(l.entry_date)=CURDATE() AND l.category IN (${earnListSql})) AS earn_today,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id) AS balance
         FROM branches b
         LEFT JOIN branches hb ON hb.id = b.hub_branch_id
         ORDER BY b.is_hub DESC, b.name`
      ),
      getHubCommissionOverview(pool, { month: mSpec.val }),
      listCommissionPayments({ branchIds: hubGroup.ids.length ? hubGroup.ids : [payBranchId], limit: 25 }),
      q(
        `SELECT a.*, u.full_name user_name, u.username, b.name branch_name
         FROM activity_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN branches b ON b.id = a.branch_id
         ORDER BY a.id DESC LIMIT 50`
      ),
      listHoPayments({ limit: 40 }),
    ]);

    const curMonth = mSpec.val || mRows[0].m;
    const hubCommission = allBranchCommissions.find(x => Number(x.id) === Number(payBranchId)) || allBranchCommissions[0] || {
      id: payBranchId, name: selectedHubBranch.name, code: selectedHubBranch.code, is_hub: true,
      associated_branches: [], branch_breakdown: [],
      hub_month_bills: 0, hub_month_billed: 0, branches_month_bills: 0, branches_month_billed: 0,
      hub_total_bills: 0, hub_total_billed: 0, branches_total_bills: 0, branches_total_billed: 0,
      fee_rate: BILL_FEE_RS, month_bills: 0, month_billed: 0, month_payable: 0, month_paid: 0, month_pending: 0,
      month_outstanding: 0, month_status: 'PAID', total_bills: 0, total_billed: 0, total_payable: 0, total_paid: 0,
      total_pending: 0, total_outstanding: 0, overall_status: 'PAID',
    };
    const commissionUpi = await buildAdminQrInfo(
      appSettings,
      Math.max(0, hubCommission.total_outstanding),
      `${selectedHubBranch.name} Consolidated Commission`
    );

    res.render('hub', {
      branches,
      hubBranches,
      curMonth,
      selectedHubBranch,
      hubCommission,
      commissionUpi,
      commissionPayments,
      allBranchCommissions,
      netStats,
      tripStats,
      transfers,
      allParcels,
      branchOverview,
      activities,
      paymentSubmissions,
      pendingPaymentCount: paymentSubmissions.filter(x => x.status === 'PENDING').length,
      isSystemAdmin: isAdmin(u),
      filters: { branch: filterBranch, status: filterStatus, pay: filterPay, q: search },
      ok: req.query.msg || null,
      error: req.query.err || null,
      active: 'hub',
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
      if (!p) {
        await conn.rollback();
        return res.redirect('/hub?err=' + encodeURIComponent('Parcel not found.'));
      }
      if (p.status === 'CANCELLED' || (p.status === 'DELIVERED' && nextStatus !== 'CANCELLED')) {
        await conn.rollback();
        return res.redirect((req.get('Referrer') || '/hub') + (req.get('Referrer')?.includes('?') ? '&' : '?') + 'err=' + encodeURIComponent('This parcel status cannot be changed.'));
      }
      if (nextStatus === 'CANCELLED') {
        await cancelParcelLedger(conn, p, u, req.body.reason || 'Cancelled from HUB');
      } else if (nextStatus === 'DELIVERED') {
        await markParcelDelivered(conn, p, u);
      } else if (nextStatus === 'HUB_TRANSFER') {
        const reason = String(req.body.reason || 'Managed / transferred to HUB').trim().slice(0, 255);
        await conn.query(
          `UPDATE parcels SET status='HUB_TRANSFER', transferred_to_hub=1, hub_transfer_reason=?, transferred_at=NOW(), transferred_by=? WHERE id=?`,
          [reason, u.id, p.id]
        );
      } else {
        await conn.query('UPDATE parcels SET status=? WHERE id=?', [nextStatus, p.id]);
      }
      await logActivity(conn, {
        userId: u.id, branchId: u.branch_id, action: 'HUB_STATUS_UPDATE',
        entityType: 'PARCEL', entityId: p.id, details: `${p.lr_no}: ${p.status} → ${nextStatus}`, ip: req.ip,
      });
      await conn.commit();
      res.redirect(req.get('Referrer') || '/hub');
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }));

  // ---------- Admin Dashboard & Complete Control (Admin Only) ----------
  app.get('/admin', auth, requireAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const dSpec = sqlDateExpr(req.query.date);
    const mSpec = sqlMonthExpr(req.query.month);
    const filterBranch = Number(req.query.branch || 0) || '';
    const filterUser = Number(req.query.user || 0) || '';
    const filterAction = String(req.query.action || '').trim().slice(0, 50);

    const actConds = [];
    const actParams = [];
    if (filterBranch) { actConds.push('a.branch_id=?'); actParams.push(filterBranch); }
    if (filterUser) { actConds.push('a.user_id=?'); actParams.push(filterUser); }
    if (filterAction) { actConds.push('a.action=?'); actParams.push(filterAction); }
    const actWhere = actConds.length ? actConds.join(' AND ') : '1=1';

    await ensureExtendedTables(pool);
    const appSettings = res.locals.appSettings || await getAppSettings(pool);
    const [
      dtRows,
      [dailySummary],
      [monthlySummary],
      [overallSummary],
      [tripStats],
      compDayRows,
      compMonthRows,
      branchReports,
      branchCommissions,
      commissionPayments,
      monthPaidRows,
      companies,
      companyHubStats,
      dailyReport,
      monthlyReport,
      users,
      branchUsage,
      activities,
      actionTypes,
      paymentSubmissions,
    ] = await Promise.all([
      (dSpec.val && mSpec.val)
        ? Promise.resolve([{ today: dSpec.val, curMonth: mSpec.val }])
        : q("SELECT CURDATE() today, DATE_FORMAT(CURDATE(),'%Y-%m') curMonth"),
      q(
        `SELECT COUNT(*) bills, COALESCE(SUM(net_amount),0) billed, COALESCE(SUM(freight),0) freight,
           COALESCE(SUM(payment_type='PAID'),0) paid_cnt,
           COALESCE(SUM(payment_type='TO_PAY'),0) topay_cnt,
           COALESCE(SUM(payment_type='CREDIT'),0) credit_cnt,
           COALESCE(SUM(payment_type='FREE'),0) free_cnt
         FROM parcels WHERE DATE(booking_date)=${dSpec.expr} AND status<>'CANCELLED'`,
        dSpec.p
      ),
      q(
        `SELECT COUNT(*) bills, COALESCE(SUM(net_amount),0) billed, COALESCE(SUM(freight),0) freight,
           COALESCE(SUM(status='DELIVERED'),0) delivered_cnt
         FROM parcels WHERE DATE_FORMAT(booking_date,'%Y-%m')=${mSpec.expr} AND status<>'CANCELLED'`,
        mSpec.p
      ),
      q(
        `SELECT COUNT(*) total_parcels, COALESCE(SUM(CASE WHEN status<>'CANCELLED' THEN net_amount ELSE 0 END),0) total_billed,
           COALESCE(SUM(status='BOOKED'),0) booked,
           COALESCE(SUM(status='IN_TRANSIT'),0) in_transit,
           COALESCE(SUM(status='RECEIVED'),0) received,
           COALESCE(SUM(status='HUB_TRANSFER'),0) hub_transfer,
           COALESCE(SUM(status='DELIVERED'),0) delivered,
           COALESCE(SUM(status='CANCELLED'),0) cancelled
         FROM parcels`
      ),
      q(
        `SELECT COUNT(*) AS total_trips,
           COALESCE(SUM(status='DISPATCHED'),0) AS dispatched,
           COALESCE(SUM(status='ARRIVED'),0) AS arrived,
           (SELECT COUNT(*) FROM parcels WHERE trip_id IS NOT NULL) AS loaded_parcels
         FROM trips`
      ),
      q(`SELECT category, COALESCE(SUM(amount),0) amt FROM company_ledger WHERE DATE(entry_date)=${dSpec.expr} GROUP BY category`, dSpec.p),
      q(`SELECT category, COALESCE(SUM(amount),0) amt FROM company_ledger WHERE DATE_FORMAT(entry_date,'%Y-%m')=${mSpec.expr} GROUP BY category`, mSpec.p),
      q(
        `SELECT b.*, hb.name AS parent_hub_name, hb.code AS parent_hub_code,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND DATE(p.booking_date)=${dSpec.expr} AND p.status<>'CANCELLED') AS day_bills,
           (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.from_branch_id=b.id AND DATE(p.booking_date)=${dSpec.expr} AND p.status<>'CANCELLED') AS day_billed,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND DATE_FORMAT(p.booking_date,'%Y-%m')=${mSpec.expr} AND p.status<>'CANCELLED') AS month_bills,
           (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.from_branch_id=b.id AND DATE_FORMAT(p.booking_date,'%Y-%m')=${mSpec.expr} AND p.status<>'CANCELLED') AS month_billed,
           (SELECT COUNT(*) FROM parcels p WHERE p.to_branch_id=b.id AND p.status='DELIVERED' AND DATE_FORMAT(p.delivered_at,'%Y-%m')=${mSpec.expr}) AS month_delivered,
           (SELECT COUNT(*) FROM parcels p WHERE (p.from_branch_id=b.id OR p.to_branch_id=b.id) AND p.status='HUB_TRANSFER') AS active_transfers,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE_FORMAT(l.entry_date,'%Y-%m')=${mSpec.expr} AND l.category IN ('BOOKING_PAID','BOOKING_PAID_CANCEL')) AS month_paid_col,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE_FORMAT(l.entry_date,'%Y-%m')=${mSpec.expr} AND l.category IN ('DELIVERY_TOPAY','DELIVERY_TOPAY_CANCEL')) AS month_topay_col,
           (SELECT COALESCE(-SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE_FORMAT(l.entry_date,'%Y-%m')=${mSpec.expr} AND l.category IN (${earnListSql})) AS month_earn,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id) AS closing_balance
         FROM branches b
         LEFT JOIN branches hb ON hb.id = b.hub_branch_id
         ORDER BY b.is_hub DESC, b.name`,
        [...dSpec.p, ...dSpec.p, ...mSpec.p, ...mSpec.p, ...mSpec.p, ...mSpec.p, ...mSpec.p, ...mSpec.p]
      ),
      getHubCommissionOverview(pool, { month: mSpec.val }),
      listCommissionPayments({ limit: 80 }),
      q(`SELECT bill_month, COALESCE(SUM(amount),0) paid_amt FROM hub_commission_payments WHERE status='VERIFIED' GROUP BY bill_month`),
      q(
        `SELECT c.*, b.name branch_name, b.code branch_code
         FROM companies c
         LEFT JOIN branches b ON b.id = c.branch_id
         ORDER BY c.is_active DESC, c.id DESC`
      ),
      q(
        `SELECT b.id, b.name, b.code, b.is_hub,
           COUNT(c.id) AS total_companies,
           COALESCE(SUM(c.is_active=1),0) AS active_companies,
           COALESCE(SUM(c.is_active=0),0) AS inactive_companies
         FROM branches b
         LEFT JOIN companies c ON c.branch_id = b.id
         GROUP BY b.id
         ORDER BY b.is_hub DESC, b.name`
      ),
      q(
        `SELECT DATE_FORMAT(booking_date,'%Y-%m-%d') day_date,
           COUNT(*) bills,
           COALESCE(SUM(freight),0) freight,
           COALESCE(SUM(net_amount),0) billed,
           COALESCE(SUM(payment_type='PAID'),0) paid_cnt,
           COALESCE(SUM(payment_type='TO_PAY'),0) topay_cnt,
           COALESCE(SUM(document),0) doc_charges
         FROM parcels
         WHERE booking_date >= DATE_SUB(${dSpec.expr}, INTERVAL 13 DAY) AND DATE(booking_date) <= ${dSpec.expr} AND status<>'CANCELLED'
         GROUP BY DATE_FORMAT(booking_date,'%Y-%m-%d')
         ORDER BY day_date DESC`,
        [...dSpec.p, ...dSpec.p]
      ),
      q(
        `SELECT DATE_FORMAT(booking_date,'%Y-%m') mon,
           COUNT(*) bills,
           COALESCE(SUM(freight),0) freight,
           COALESCE(SUM(net_amount),0) billed,
           COALESCE(SUM(status='DELIVERED'),0) delivered_cnt,
           COALESCE(SUM(document),0) doc_charges
         FROM parcels
         WHERE status<>'CANCELLED'
         GROUP BY DATE_FORMAT(booking_date,'%Y-%m')
         ORDER BY mon DESC LIMIT 12`
      ),
      q(
        `SELECT u.id, u.username, u.full_name, u.role, u.branch_id, u.is_active, u.last_login_at, u.created_at,
           b.name branch_name, b.code branch_code,
           (SELECT COUNT(*) FROM parcels p WHERE p.created_by=u.id) AS booked_cnt,
           (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.created_by=u.id) AS booked_amt,
           (SELECT COUNT(*) FROM parcels p WHERE p.delivered_by=u.id) AS delivered_cnt,
           (SELECT COUNT(*) FROM trips t WHERE t.created_by=u.id) AS trips_cnt,
           (SELECT COUNT(*) FROM parcels p WHERE p.transferred_by=u.id) AS transfers_cnt,
           (SELECT COUNT(*) FROM activity_logs a WHERE a.user_id=u.id AND a.action='LOGIN') AS login_cnt,
           (SELECT COUNT(*) FROM activity_logs a WHERE a.user_id=u.id) AS total_actions,
           (SELECT MAX(a.created_at) FROM activity_logs a WHERE a.user_id=u.id) AS last_action_at
         FROM users u
         LEFT JOIN branches b ON b.id = u.branch_id
         ORDER BY FIELD(u.role,'admin','hub','manager','staff'), u.id`
      ),
      q(
        `SELECT b.id, b.name, b.code, b.is_hub,
           COUNT(a.id) AS total_actions,
           COALESCE(SUM(a.action='BOOK_PARCEL'),0) AS bookings,
           COALESCE(SUM(a.action='DELIVER_PARCEL'),0) AS deliveries,
           COALESCE(SUM(a.action='CREATE_TRIP'),0) AS trips,
           COALESCE(SUM(a.action='TRANSFER_TO_HUB'),0) AS transfers,
           COALESCE(SUM(a.action='LEDGER_ENTRY'),0) AS ledger_entries,
           COALESCE(SUM(a.action IN ('ADD_VEHICLE','ADD_CONTACT')),0) AS master_adds
         FROM branches b
         LEFT JOIN activity_logs a ON a.branch_id = b.id
         GROUP BY b.id
         ORDER BY b.is_hub DESC, b.name`
      ),
      q(
        `SELECT a.*, u.full_name user_name, u.username, b.name branch_name
         FROM activity_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN branches b ON b.id = a.branch_id
         WHERE ${actWhere}
         ORDER BY a.id DESC LIMIT 120`,
        actParams
      ),
      q('SELECT DISTINCT action FROM activity_logs ORDER BY action'),
      listHoPayments({ limit: 40 }),
    ]);
    const date = dSpec.val || dtRows[0].today;
    const month = mSpec.val || dtRows[0].curMonth;
    const companyDay = rowsToMap(compDayRows);
    const companyMonth = rowsToMap(compMonthRows);
    const companyDayTotal = r2(Object.values(companyDay).reduce((s, v) => s + v, 0));
    const companyMonthTotal = r2(Object.values(companyMonth).reduce((s, v) => s + v, 0));

    const monthPaidMap = {};
    monthPaidRows.forEach(r => { monthPaidMap[r.bill_month] = r2(Number(r.paid_amt || 0)); });
    const monthlyBillingHistory = monthlyReport.map(r => {
      const bills = Number(r.bills || 0);
      const payable = r2(bills * BILL_FEE_RS);
      const paidAmt = monthPaidMap[r.mon] || 0;
      const outstanding = r2(Math.max(0, payable - paidAmt));
      return {
        mon: r.mon,
        bills,
        fee_rate: BILL_FEE_RS,
        payable,
        paid_amt: paidAmt,
        outstanding,
        status: outstanding <= 0 ? 'PAID' : 'UNPAID',
      };
    });

    const commissionTotals = branchCommissions.reduce((acc, b) => {
      acc.month_bills += b.month_bills;
      acc.month_billed = r2(acc.month_billed + (b.month_billed || 0));
      acc.month_payable = r2(acc.month_payable + b.month_payable);
      acc.month_paid = r2(acc.month_paid + b.month_paid);
      acc.month_outstanding = r2(acc.month_outstanding + b.month_outstanding);
      acc.total_bills += b.total_bills;
      acc.total_billed = r2(acc.total_billed + (b.total_billed || 0));
      acc.total_payable = r2(acc.total_payable + b.total_payable);
      acc.total_paid = r2(acc.total_paid + b.total_paid);
      acc.total_outstanding = r2(acc.total_outstanding + b.total_outstanding);
      return acc;
    }, { month_bills: 0, month_billed: 0, month_payable: 0, month_paid: 0, month_outstanding: 0, total_bills: 0, total_billed: 0, total_payable: 0, total_paid: 0, total_outstanding: 0 });

    const adminQrInfo = await buildAdminQrInfo(
      appSettings,
      commissionTotals.total_outstanding,
      'Admin Consolidated Commission'
    );
    const hubBranches = branchReports.filter(b => Number(b.is_hub) === 1);

    const companyStats = {
      total: companies.length,
      active: companies.filter(c => Number(c.is_active) === 1).length,
      inactive: companies.filter(c => Number(c.is_active) !== 1).length,
    };

    res.render('admin', {
      date,
      month,
      dailySummary,
      monthlySummary,
      overallSummary,
      tripStats,
      companyDay,
      companyDayTotal,
      companyMonth,
      companyMonthTotal,
      branchReports,
      hubBranches,
      branchCommissions,
      commissionTotals,
      commissionPayments,
      pendingCommissionCount: commissionPayments.filter(x => x.status === 'PENDING').length,
      monthlyBillingHistory,
      adminQrInfo,
      companies,
      companyHubStats,
      companyStats,
      dailyReport,
      monthlyReport,
      users,
      branchUsage,
      activities,
      actionTypes: actionTypes.map(a => a.action),
      paymentSubmissions,
      pendingPaymentCount: paymentSubmissions.filter(x => x.status === 'PENDING').length,
      isSystemAdmin: isAdmin(u),
      filters: { branch: filterBranch, user: filterUser, action: filterAction },
      ok: req.query.msg || null,
      error: req.query.err || null,
      active: 'admin',
    });
  }));

  app.post('/admin/branches', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const code = String(req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    const name = String(req.body.name || '').trim().slice(0, 100);
    const isHub = code === 'PDY' ? 1 : 0;
    const bkPct = Math.min(100, Math.max(0, Number(req.body.booking_commission_pct) || 0));
    const dlPct = Math.min(100, Math.max(0, Number(req.body.delivery_commission_pct) || 0));
    if (!code || !name) return res.redirect('/admin?err=' + encodeURIComponent('Branch code and name are required.'));
    const allBr = await getBranches();
    const hubs = allBr.filter(x => Number(x.is_hub) === 1);
    const reqHubId = Number(req.body.hub_branch_id || 0);
    const hubBranchId = isHub
      ? null
      : (hubs.some(x => Number(x.id) === reqHubId) ? reqHubId : (hubs[0] ? hubs[0].id : null));
    try {
      const [ins] = await pool.query(
        'INSERT INTO branches (code, name, is_hub, hub_branch_id, booking_commission_pct, delivery_commission_pct) VALUES (?, ?, ?, ?, ?, ?)',
        [code, name, isHub, hubBranchId, r2(bkPct), r2(dlPct)]
      );
      invalidateBranches();
      await logActivity(pool, {
        userId: u.id, branchId: null, action: 'ADMIN_ADD_BRANCH',
        entityType: 'BRANCH', entityId: ins.insertId, details: `${name} (${code})`, ip: req.ip,
      });
      res.redirect('/admin?msg=' + encodeURIComponent(`Branch ${name} (${code}) created.`));
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') return res.redirect('/admin?err=' + encodeURIComponent(`Branch code ${code} already exists.`));
      throw err;
    }
  }));

  app.post('/admin/branches/:id', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[br]] = await pool.query('SELECT * FROM branches WHERE id=?', [req.params.id]);
    if (!br) return res.redirect('/admin?err=' + encodeURIComponent('Branch not found.'));
    const bkPct = Math.min(100, Math.max(0, Number(req.body.booking_commission_pct) || 0));
    const dlPct = Math.min(100, Math.max(0, Number(req.body.delivery_commission_pct) || 0));
    // Only Pondicherry (PDY) holds Main HUB status; non-hub branches consolidate under a Hub
    const isHub = br.code === 'PDY' ? 1 : 0;
    const allBr = await getBranches();
    const hubs = allBr.filter(x => Number(x.is_hub) === 1);
    const reqHubId = Number(req.body.hub_branch_id || 0);
    const hubBranchId = isHub
      ? null
      : (hubs.some(x => Number(x.id) === reqHubId) ? reqHubId : (hubs[0] ? hubs[0].id : null));
    await pool.query(
      'UPDATE branches SET booking_commission_pct=?, delivery_commission_pct=?, is_hub=?, hub_branch_id=? WHERE id=?',
      [r2(bkPct), r2(dlPct), isHub, hubBranchId, br.id]
    );
    invalidateBranches();
    await logActivity(pool, {
      userId: u.id, branchId: br.id, action: 'ADMIN_UPDATE_BRANCH',
      entityType: 'BRANCH', entityId: br.id, details: `${br.name}: booking ${bkPct}%, delivery ${dlPct}%, hub=${hubBranchId || 'SELF'}`, ip: req.ip,
    });
    res.redirect('/admin?msg=' + encodeURIComponent(`Updated ${br.name} settings.`));
  }));

  // ---------- Registered Companies Management ----------
  app.post('/admin/companies', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const companyName = String(req.body.company_name || '').trim().slice(0, 120);
    const gstin = String(req.body.gstin || '').trim().toUpperCase().slice(0, 25);
    const contactPerson = String(req.body.contact_person || '').trim().slice(0, 100);
    const phone = String(req.body.phone || '').trim().slice(0, 25);
    const email = String(req.body.email || '').trim().slice(0, 120);
    const address = String(req.body.address || '').trim().slice(0, 255);
    const branchId = Number(req.body.branch_id) || null;
    const isActive = req.body.is_active === '0' ? 0 : 1;

    if (!companyName) return res.redirect('/admin?err=' + encodeURIComponent('Company name is required.'));
    const [ins] = await pool.query(
      `INSERT INTO companies (company_name, gstin, contact_person, phone, email, address, branch_id, is_active, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [companyName, gstin, contactPerson, phone, email, address, branchId, isActive, u.id]
    );
    await logActivity(pool, {
      userId: u.id, branchId: branchId || u.branch_id, action: 'ADMIN_ADD_COMPANY',
      entityType: 'COMPANY', entityId: ins.insertId, details: `${companyName} (${isActive ? 'Active' : 'Inactive'})`, ip: req.ip,
    });
    res.redirect('/admin?msg=' + encodeURIComponent(`Company ${companyName} registered.`));
  }));

  app.post('/admin/companies/:id/toggle', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[c]] = await pool.query('SELECT * FROM companies WHERE id=?', [req.params.id]);
    if (!c) return res.redirect('/admin?err=' + encodeURIComponent('Company not found.'));
    const nextState = c.is_active ? 0 : 1;
    await pool.query('UPDATE companies SET is_active=? WHERE id=?', [nextState, c.id]);
    await logActivity(pool, {
      userId: u.id, branchId: c.branch_id || u.branch_id, action: 'ADMIN_TOGGLE_COMPANY',
      entityType: 'COMPANY', entityId: c.id, details: `${c.company_name} -> ${nextState ? 'Active' : 'Inactive'}`, ip: req.ip,
    });
    res.redirect('/admin?msg=' + encodeURIComponent(`Company ${c.company_name} marked ${nextState ? 'Active' : 'Inactive'}.`));
  }));

  app.post('/admin/companies/:id/delete', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[c]] = await pool.query('SELECT * FROM companies WHERE id=?', [req.params.id]);
    if (!c) return res.redirect('/admin?err=' + encodeURIComponent('Company not found.'));
    await pool.query('DELETE FROM companies WHERE id=?', [c.id]);
    await logActivity(pool, {
      userId: u.id, branchId: c.branch_id || u.branch_id, action: 'ADMIN_DELETE_COMPANY',
      entityType: 'COMPANY', entityId: c.id, details: c.company_name, ip: req.ip,
    });
    res.redirect('/admin?msg=' + encodeURIComponent(`Company ${c.company_name} removed.`));
  }));

  app.post('/admin/users', auth, requireAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const username = String(req.body.username || '').trim().toLowerCase().slice(0, 50);
    const password = String(req.body.password || '');
    const fullName = String(req.body.full_name || '').trim().slice(0, 100);
    const role = ['admin', 'hub', 'manager', 'staff'].includes(req.body.role) ? req.body.role : 'staff';
    const branchId = role === 'admin' ? null : (Number(req.body.branch_id) || null);
    if (!username || password.length < 4 || !fullName) {
      return res.redirect('/admin?err=' + encodeURIComponent('Username, full name, and password (min 4 chars) are required.'));
    }
    if (role !== 'admin' && !branchId) {
      return res.redirect('/admin?err=' + encodeURIComponent('Select a branch for non-admin users.'));
    }
    try {
      const hash = await bcrypt.hash(password, 10);
      const [ins] = await pool.query(
        'INSERT INTO users (username, password_hash, full_name, branch_id, role) VALUES (?, ?, ?, ?, ?)',
        [username, hash, fullName, branchId, role]
      );
      await logActivity(pool, {
        userId: u.id, branchId, action: 'ADMIN_ADD_USER',
        entityType: 'USER', entityId: ins.insertId, details: `${username} (${role})`, ip: req.ip,
      });
      res.redirect('/admin?msg=' + encodeURIComponent(`User ${username} created.`));
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') return res.redirect('/admin?err=' + encodeURIComponent(`Username ${username} already exists.`));
      throw err;
    }
  }));

  app.post('/admin/users/:id/toggle', auth, requireAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const [[target]] = await pool.query('SELECT * FROM users WHERE id=?', [req.params.id]);
    if (!target) return res.redirect('/admin?err=' + encodeURIComponent('User not found.'));
    if (target.id === u.id) return res.redirect('/admin?err=' + encodeURIComponent('Cannot disable your own active admin account.'));
    const nextState = target.is_active ? 0 : 1;
    await pool.query('UPDATE users SET is_active=? WHERE id=?', [nextState, target.id]);
    await logActivity(pool, {
      userId: u.id, branchId: target.branch_id, action: 'ADMIN_TOGGLE_USER',
      entityType: 'USER', entityId: target.id, details: `${target.username} -> ${nextState ? 'active' : 'disabled'}`, ip: req.ip,
    });
    res.redirect('/admin?msg=' + encodeURIComponent(`User ${target.username} ${nextState ? 'enabled' : 'disabled'}.`));
  }));

  app.post('/admin/users/:id/password', auth, requireAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const [[target]] = await pool.query('SELECT * FROM users WHERE id=?', [req.params.id]);
    const password = String(req.body.password || '');
    if (!target || password.length < 4) {
      return res.redirect('/admin?err=' + encodeURIComponent('Valid user and password (min 4 chars) required.'));
    }
    const hash = await bcrypt.hash(password, 10);
    await pool.query('UPDATE users SET password_hash=? WHERE id=?', [hash, target.id]);
    await logActivity(pool, {
      userId: u.id, branchId: target.branch_id, action: 'ADMIN_RESET_PASSWORD',
      entityType: 'USER', entityId: target.id, details: `Reset password for ${target.username}`, ip: req.ip,
    });
    res.redirect('/admin?msg=' + encodeURIComponent(`Password updated for ${target.username}.`));
  }));

  // ---------- Dedicated Accounts -> Pay to Admin (Hub -> Admin Consolidated Billing) ----------
  app.get('/pay-head-office', auth, wrap(async (req, res) => {
    const u = req.session.user;
    if (!isHubOrAdmin(u)) {
      return res.status(403).render('error', {
        message: 'Branches do not pay Admin directly. Use Accounts -> Pay to Hub to settle branch balances.',
      });
    }
    await ensureExtendedTables(pool);
    const branches = await getBranches();
    const hubBranches = branches.filter(x => Number(x.is_hub) === 1);
    const mainHub = hubBranches.find(x => x.code === 'PDY') || hubBranches[0] || branches[0];
    const reqHubId = Number(req.query.branch || req.query.hub || 0);
    const selectedHubId = (isAdmin(u) && reqHubId && hubBranches.some(x => Number(x.id) === reqHubId))
      ? reqHubId
      : (u.branch_id && hubBranches.some(x => Number(x.id) === Number(u.branch_id))
        ? Number(u.branch_id)
        : (mainHub ? Number(mainHub.id) : null));
    const appSettings = res.locals.appSettings || await getAppSettings(pool);
    const mSpec = sqlMonthExpr(req.query.month);

    const [mRows, allBranchCommissions] = await Promise.all([
      mSpec.val ? Promise.resolve([{ m: mSpec.val }]) : q("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m"),
      getHubCommissionOverview(pool, { month: mSpec.val }),
    ]);

    const curMonth = mSpec.val || mRows[0].m;
    const hubCommission = allBranchCommissions.find(x => Number(x.id) === Number(selectedHubId)) || allBranchCommissions[0] || {
      id: selectedHubId, name: (mainHub && mainHub.name) || 'Pondicherry', code: (mainHub && mainHub.code) || 'PDY', is_hub: true,
      associated_branches: [], branch_breakdown: [],
      hub_month_bills: 0, hub_month_billed: 0, branches_month_bills: 0, branches_month_billed: 0,
      hub_total_bills: 0, hub_total_billed: 0, branches_total_bills: 0, branches_total_billed: 0,
      fee_rate: BILL_FEE_RS, month_bills: 0, month_billed: 0, month_payable: 0, month_paid: 0, month_pending: 0,
      month_outstanding: 0, month_status: 'PAID', total_bills: 0, total_billed: 0, total_payable: 0, total_paid: 0,
      total_pending: 0, total_outstanding: 0, overall_status: 'PAID',
    };
    const groupIds = hubCommission.branch_breakdown && hubCommission.branch_breakdown.length
      ? hubCommission.branch_breakdown.map(x => Number(x.id))
      : [Number(hubCommission.id)];

    const [commissionPayments, commissionUpi] = await Promise.all([
      listCommissionPayments({ branchIds: isAdmin(u) ? null : groupIds, limit: 35 }),
      buildAdminQrInfo(
        appSettings,
        Math.max(0, hubCommission.total_outstanding),
        `${hubCommission.name} Consolidated Commission`
      ),
    ]);

    const returnTo = '/pay-head-office' + (isAdmin(u) && hubCommission.id ? '?branch=' + hubCommission.id : '');

    res.render('pay_ho', {
      branches: hubBranches,
      curMonth,
      selectedBranch: { id: hubCommission.id, name: hubCommission.name, code: hubCommission.code, is_hub: true },
      hubCommission,
      allBranchCommissions,
      commissionUpi,
      commissionPayments,
      pendingCommissionCount: commissionPayments.filter(x => x.status === 'PENDING').length,
      isSystemAdmin: isAdmin(u),
      canSwitchHub: isAdmin(u) && hubBranches.length > 1,
      returnTo,
      ok: req.query.msg || null,
      error: req.query.err || null,
      active: 'pay_ho',
    });
  }));

  // ---------- Dedicated Accounts -> Pay to Hub (Branch Ledger Settlement & HUB Verification) ----------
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

    const [[{ curBal }], [branchStats], branchPayments, paymentSubmissions] = await Promise.all([
      q('SELECT COALESCE(SUM(amount),0) curBal FROM ledger_entries WHERE branch_id=?', [b]),
      q(
        `SELECT
           COALESCE(SUM(status='PENDING'),0) pending_cnt,
           COALESCE(SUM(CASE WHEN status='PENDING' THEN amount ELSE 0 END),0) pending_amt,
           COALESCE(SUM(status='VERIFIED'),0) verified_cnt,
           COALESCE(SUM(CASE WHEN status='VERIFIED' THEN amount ELSE 0 END),0) verified_amt
         FROM head_office_payments WHERE branch_id=?`,
        [b]
      ),
      listHoPayments({ branchId: b, limit: 25 }),
      canVerifyPayments ? listHoPayments({ limit: 50 }) : Promise.resolve([]),
    ]);

    const upiPayment = await buildUpiPaymentInfo({
      upiId: appSettings.hub_upi_id,
      upiName: appSettings.hub_upi_name,
      amount: Math.max(0, Number(curBal)),
      branchName: selectedBranch.name,
    });
    const returnTo = '/pay-to-hub' + (canVerifyPayments && selectedBranch.id ? '?branch=' + selectedBranch.id : '');

    res.render('pay_to_hub', {
      branches,
      selectedBranch,
      parentHub,
      canSwitchBranch: canVerifyPayments,
      canVerifyPayments,
      curBal: Number(curBal),
      branchStats,
      branchPayments,
      paymentSubmissions,
      pendingPaymentCount: paymentSubmissions.filter(x => x.status === 'PENDING').length,
      upiPayment,
      returnTo,
      ok: req.query.msg || null,
      error: req.query.err || null,
      active: 'pay_hub',
    });
  }));

  // ---------- ₹7/Bill Consolidated Commission Payments (Hub ONLY -> Admin Verify) ----------
  app.post('/commission-payments/submit', auth, wrap(async (req, res) => {
    const u = req.session.user;
    if (!isHubOrAdmin(u)) {
      return res.status(403).render('error', {
        message: 'Only Hubs can submit consolidated billing commission payments to Admin. Branch bills consolidate under their assigned Hub.',
      });
    }
    await ensureExtendedTables(pool);
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/hub').startsWith('/')
      ? String(req.body.return_to || req.get('Referrer') || '/hub')
      : '/hub';
    const branchId = isAdmin(u) ? (Number(req.body.branch_id) || 0) : (Number(req.body.branch_id) || u.branch_id);
    const group = branchId ? await getBranchHubGroupIds(pool, branchId) : { isHub: false, ids: [] };
    if (!group.isHub) {
      return res.status(403).render('error', {
        message: 'Only Hub branches can submit consolidated billing payments to Admin.',
      });
    }

    const [[curMRow]] = await pool.query("SELECT DATE_FORMAT(CURDATE(),'%Y-%m') m");
    const billMonth = /^\d{4}-\d{2}$/.test(req.body.bill_month || '') ? req.body.bill_month : curMRow.m;
    const amount = r2(num(req.body.amount));
    const upiTxnId = String(req.body.upi_txn_id || '').trim().replace(/\s+/g, '').slice(0, 100);
    const note = String(req.body.note || '').trim().slice(0, 255);
    const screenshotName = req.body.screenshot_dataurl ? String(req.body.screenshot_name || 'commission-proof').trim().slice(0, 150) : null;
    const img = req.body.screenshot_dataurl ? parseImageDataUrl(req.body.screenshot_dataurl) : null;

    if (amount <= 0) return res.redirect(appendQueryParam(returnTo, 'err', 'Enter a valid commission amount greater than zero.'));
    if (upiTxnId.length < 4) return res.redirect(appendQueryParam(returnTo, 'err', 'Enter a valid UPI Transaction ID / Reference (min 4 chars).'));
    if (req.body.screenshot_dataurl && !img) {
      return res.redirect(appendQueryParam(returnTo, 'err', 'Screenshot must be a valid PNG, JPG, or WEBP under 2.5 MB.'));
    }

    const [[dup]] = await pool.query(
      `SELECT id FROM hub_commission_payments WHERE branch_id IN (?) AND upi_txn_id=? AND status<>'REJECTED' LIMIT 1`,
      [group.ids, upiTxnId]
    );
    if (dup) {
      return res.redirect(appendQueryParam(returnTo, 'err', `UPI Transaction ID ${upiTxnId} was already submitted.`));
    }

    const [[billStat]] = await pool.query(
      `SELECT COUNT(*) bills FROM parcels WHERE from_branch_id IN (?) AND DATE_FORMAT(booking_date,'%Y-%m')=? AND status<>'CANCELLED'`,
      [group.ids, billMonth]
    );

    const [ins] = await pool.query(
      `INSERT INTO hub_commission_payments
         (branch_id, bill_month, bills_count, rate_per_bill, amount, payment_mode, upi_txn_id, note,
          screenshot_mime, screenshot_data, screenshot_name, status, submitted_by, submitted_at)
       VALUES (?, ?, ?, ?, ?, 'UPI', ?, ?, ?, ?, ?, 'PENDING', ?, NOW())`,
      [
        branchId, billMonth, Number(billStat.bills || 0), BILL_FEE_RS, amount, upiTxnId, note,
        img ? img.mime : null, img ? img.buffer : null, screenshotName, u.id,
      ]
    );
    await logActivity(pool, {
      userId: u.id, branchId, action: 'SUBMIT_BILL_COMMISSION',
      entityType: 'COMMISSION_PAYMENT', entityId: ins.insertId,
      details: `${billMonth} Consolidated UPI ${upiTxnId} ₹${amount.toFixed(2)} (pending verification)`, ip: req.ip,
    });
    res.redirect(appendQueryParam(returnTo, 'msg', `Consolidated commission payment ₹${amount.toFixed(2)} for ${billMonth} (Ref: ${upiTxnId}) submitted for Admin verification.`));
  }));

  app.get('/commission-payments/:id/screenshot', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[row]] = await pool.query(
      'SELECT branch_id, screenshot_mime, screenshot_data FROM hub_commission_payments WHERE id=?',
      [req.params.id]
    );
    if (!row || !row.screenshot_data) return res.status(404).send('Screenshot not found');
    if (!isHubOrAdmin(u) && Number(row.branch_id) !== Number(u.branch_id)) {
      return res.status(403).send('Forbidden');
    }
    res.set('Cache-Control', 'private, max-age=300');
    res.type(row.screenshot_mime || 'image/png').send(row.screenshot_data);
  }));

  app.post('/commission-payments/:id/verify', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.get('Referrer') || '/admin#commission-payments');
    const verifyNote = String(req.body.verify_note || '').trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[sub]] = await conn.query('SELECT * FROM hub_commission_payments WHERE id=? FOR UPDATE', [req.params.id]);
      if (!sub || sub.status !== 'PENDING') {
        await conn.rollback();
        return res.redirect(appendQueryParam(returnTo, 'err', 'Commission payment not found or already processed.'));
      }
      if (!isAdmin(u) && u.branch_id && Number(sub.branch_id) === Number(u.branch_id)) {
        await conn.rollback();
        return res.status(403).render('error', { message: 'Only System Admin can verify the Main Branch (Pondicherry) commission payment.' });
      }
      await conn.query(
        `UPDATE hub_commission_payments SET status='VERIFIED', verified_by=?, verified_at=NOW(), verify_note=? WHERE id=?`,
        [u.id, verifyNote, sub.id]
      );
      await logActivity(conn, {
        userId: u.id, branchId: sub.branch_id, action: 'VERIFY_BILL_COMMISSION',
        entityType: 'COMMISSION_PAYMENT', entityId: sub.id,
        details: `Verified ${sub.bill_month} UPI ${sub.upi_txn_id} ₹${Number(sub.amount).toFixed(2)}`, ip: req.ip,
      });
      await conn.commit();
      res.redirect(appendQueryParam(returnTo, 'msg', `Commission ₹${Number(sub.amount).toFixed(2)} (${sub.bill_month}) verified as Paid.`));
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }));

  app.post('/commission-payments/:id/reject', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.get('Referrer') || '/admin#commission-payments');
    const reason = String(req.body.verify_note || 'Rejected by Admin').trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[sub]] = await conn.query('SELECT * FROM hub_commission_payments WHERE id=? FOR UPDATE', [req.params.id]);
      if (!sub || sub.status !== 'PENDING') {
        await conn.rollback();
        return res.redirect(appendQueryParam(returnTo, 'err', 'Commission payment not found or already processed.'));
      }
      if (!isAdmin(u) && u.branch_id && Number(sub.branch_id) === Number(u.branch_id)) {
        await conn.rollback();
        return res.status(403).render('error', { message: 'Only System Admin can verify or reject the Main Branch (Pondicherry) payment.' });
      }
      await conn.query(
        `UPDATE hub_commission_payments SET status='REJECTED', verified_by=?, verified_at=NOW(), verify_note=? WHERE id=?`,
        [u.id, reason, sub.id]
      );
      await logActivity(conn, {
        userId: u.id, branchId: sub.branch_id, action: 'REJECT_BILL_COMMISSION',
        entityType: 'COMMISSION_PAYMENT', entityId: sub.id,
        details: `Rejected ${sub.bill_month} UPI ${sub.upi_txn_id}: ${reason}`, ip: req.ip,
      });
      await conn.commit();
      res.redirect(appendQueryParam(returnTo, 'msg', `Commission payment ${sub.upi_txn_id} rejected.`));
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }));

  app.post('/admin/commission-payments/mark-paid', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const branchId = Number(req.body.branch_id);
    const billMonth = /^\d{4}-\d{2}$/.test(req.body.bill_month || '') ? req.body.bill_month : '';
    const amount = r2(num(req.body.amount));
    const note = String(req.body.note || 'Marked Paid by Admin').trim().slice(0, 255);
    if (!branchId || !billMonth || amount <= 0) {
      return res.redirect('/admin?err=' + encodeURIComponent('Valid branch, month, and positive amount required.'));
    }
    if (!isAdmin(u) && u.branch_id && branchId === Number(u.branch_id)) {
      return res.status(403).render('error', { message: 'Only System Admin can mark Pondicherry Main Branch commission Paid directly.' });
    }
    const group = await getBranchHubGroupIds(pool, branchId);
    if (!group.isHub) {
      return res.redirect('/admin?err=' + encodeURIComponent('Select a Hub branch. Non-hub branches consolidate automatically under their Hub.'));
    }
    const [[billStat]] = await pool.query(
      `SELECT COUNT(*) bills FROM parcels WHERE from_branch_id IN (?) AND DATE_FORMAT(booking_date,'%Y-%m')=? AND status<>'CANCELLED'`,
      [group.ids, billMonth]
    );
    const ref = `DIRECT-${billMonth.replace('-', '')}-${Date.now().toString().slice(-6)}`;
    const [ins] = await pool.query(
      `INSERT INTO hub_commission_payments
         (branch_id, bill_month, bills_count, rate_per_bill, amount, payment_mode, upi_txn_id, note, status, submitted_by, submitted_at, verified_by, verified_at, verify_note)
       VALUES (?, ?, ?, ?, ?, 'DIRECT', ?, ?, 'VERIFIED', ?, NOW(), ?, NOW(), ?)`,
      [branchId, billMonth, Number(billStat.bills || 0), BILL_FEE_RS, amount, ref, note, u.id, u.id, note]
    );
    await logActivity(pool, {
      userId: u.id, branchId, action: 'MARK_COMMISSION_PAID',
      entityType: 'COMMISSION_PAYMENT', entityId: ins.insertId,
      details: `${billMonth} marked Paid ₹${amount.toFixed(2)} (${note})`, ip: req.ip,
    });
    res.redirect(`/admin?month=${encodeURIComponent(billMonth)}&msg=` + encodeURIComponent(`Marked ₹${amount.toFixed(2)} Paid for ${billMonth}.`));
  }));

  // ---------- Admin UPI Payment Proof & HUB Verification ----------
  app.post('/payments/submit', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/ledger').startsWith('/')
      ? String(req.body.return_to || req.get('Referrer') || '/ledger')
      : '/ledger';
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

    const [[dup]] = await pool.query(
      `SELECT id FROM head_office_payments WHERE branch_id=? AND upi_txn_id=? AND status<>'REJECTED' LIMIT 1`,
      [branchId, upiTxnId]
    );
    if (dup) {
      return res.redirect(appendQueryParam(returnTo, 'err', `UPI Transaction ID ${upiTxnId} was already submitted.`));
    }

    const [ins] = await pool.query(
      `INSERT INTO head_office_payments
         (branch_id, submitted_by, amount, upi_txn_id, note, screenshot_mime, screenshot_data, screenshot_name, status, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NOW())`,
      [branchId, u.id, amount, upiTxnId, note, img.mime, img.buffer, screenshotName]
    );
    await logActivity(pool, {
      userId: u.id, branchId, action: 'SUBMIT_HO_PAYMENT',
      entityType: 'HO_PAYMENT', entityId: ins.insertId, details: `UPI ${upiTxnId} ₹${amount.toFixed(2)} (pending HUB verify)`, ip: req.ip,
    });
    res.redirect(appendQueryParam(returnTo, 'msg', `Payment proof ₹${amount.toFixed(2)} (UPI ${upiTxnId}) submitted for Pondicherry HUB verification.`));
  }));

  app.get('/payments/:id/screenshot', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[row]] = await pool.query(
      'SELECT branch_id, screenshot_mime, screenshot_data FROM head_office_payments WHERE id=?',
      [req.params.id]
    );
    if (!row) return res.status(404).send('Screenshot not found');
    if (!isHubOrAdmin(u) && Number(row.branch_id) !== Number(u.branch_id)) {
      return res.status(403).send('Forbidden');
    }
    res.set('Cache-Control', 'private, max-age=300');
    res.type(row.screenshot_mime || 'image/png').send(row.screenshot_data);
  }));

  app.post('/payments/:id/verify', auth, requireHubOrAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.get('Referrer') || '/hub');
    const verifyNote = String(req.body.verify_note || '').trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[sub]] = await conn.query('SELECT * FROM head_office_payments WHERE id=? FOR UPDATE', [req.params.id]);
      if (!sub || sub.status !== 'PENDING') {
        await conn.rollback();
        return res.redirect(appendQueryParam(returnTo, 'err', 'Payment submission not found or already processed.'));
      }
      const amt = r2(Number(sub.amount));
      const ledgerNote = `Verified UPI ${sub.upi_txn_id}${sub.note ? ' · ' + sub.note : ''}${verifyNote ? ' (' + verifyNote + ')' : ''}`.slice(0, 255);
      const [ledIns] = await conn.query(
        `INSERT INTO ledger_entries (branch_id, user_id, entry_date, category, amount, note)
         VALUES (?, ?, NOW(), 'HEAD_OFFICE', ?, ?)`,
        [sub.branch_id, u.id, -amt, ledgerNote]
      );
      await conn.query(
        `UPDATE head_office_payments SET status='VERIFIED', verified_by=?, verified_at=NOW(), verify_note=?, ledger_entry_id=? WHERE id=?`,
        [u.id, verifyNote, ledIns.insertId, sub.id]
      );
      await logActivity(conn, {
        userId: u.id, branchId: sub.branch_id, action: 'VERIFY_HO_PAYMENT',
        entityType: 'HO_PAYMENT', entityId: sub.id, details: `Verified UPI ${sub.upi_txn_id} ₹${amt.toFixed(2)} -> closed in ledger`, ip: req.ip,
      });
      await conn.commit();
      res.redirect(appendQueryParam(returnTo, 'msg', `Payment ₹${amt.toFixed(2)} (UPI ${sub.upi_txn_id}) verified and closed in ledger.`));
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }));

  app.post('/payments/:id/reject', auth, requireHubOrAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.get('Referrer') || '/hub');
    const reason = String(req.body.verify_note || 'Verification rejected by HUB').trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[sub]] = await conn.query('SELECT * FROM head_office_payments WHERE id=? FOR UPDATE', [req.params.id]);
      if (!sub || sub.status !== 'PENDING') {
        await conn.rollback();
        return res.redirect(appendQueryParam(returnTo, 'err', 'Payment submission not found or already processed.'));
      }
      await conn.query(
        `UPDATE head_office_payments SET status='REJECTED', verified_by=?, verified_at=NOW(), verify_note=? WHERE id=?`,
        [u.id, reason, sub.id]
      );
      await logActivity(conn, {
        userId: u.id, branchId: sub.branch_id, action: 'REJECT_HO_PAYMENT',
        entityType: 'HO_PAYMENT', entityId: sub.id, details: `Rejected UPI ${sub.upi_txn_id}: ${reason}`, ip: req.ip,
      });
      await conn.commit();
      res.redirect(appendQueryParam(returnTo, 'msg', `Payment UPI ${sub.upi_txn_id} rejected. Ledger balance unchanged.`));
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }));

  // ---------- Admin Payment QR Configuration (System Admin ONLY) & Hub Settlement UPI ----------
  app.get('/settings/admin-qr', auth, requireHubOrAdmin, wrap(async (req, res) => {
    const img = await getAdminQrImage(pool);
    if (!img) return res.status(404).send('Admin QR image not uploaded');
    res.set('Cache-Control', 'private, max-age=60');
    res.type(img.mime).send(img.buffer);
  }));

  const upsertSetting = async (skey, svalue, userId) => {
    await pool.query(
      `INSERT INTO settings (skey, svalue, updated_by) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE svalue=VALUES(svalue), updated_by=VALUES(updated_by)`,
      [skey, svalue, userId]
    );
  };

  const handleUpiSettings = wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/admin').startsWith('/')
      ? String(req.body.return_to || req.get('Referrer') || '/admin')
      : '/admin';
    const upiId = String(req.body.upi_id || '').trim().slice(0, 100);
    const upiName = String(req.body.upi_name || '').trim().slice(0, 100);
    const payNote = String(req.body.admin_pay_note || '').trim().slice(0, 255);
    const clearQr = String(req.body.clear_admin_qr || '') === '1';
    const rawQr = String(req.body.admin_qr_dataurl || '').trim();

    if (upiId && !/^[\w.\-]{2,}@[a-zA-Z0-9.\-]{2,}$/.test(upiId)) {
      return res.redirect(appendQueryParam(returnTo, 'err', 'Invalid UPI ID format (expected e.g. name@bank).'));
    }

    await upsertSetting('upi_id', upiId, u.id);
    await upsertSetting('upi_name', upiName, u.id);
    await upsertSetting('admin_pay_note', payNote, u.id);

    if (clearQr) {
      await pool.query("DELETE FROM settings WHERE skey IN ('admin_qr_dataurl', 'admin_qr_ver')");
    } else if (rawQr) {
      const img = parseImageDataUrl(rawQr);
      if (!img) {
        return res.redirect(appendQueryParam(returnTo, 'err', 'Uploaded Admin QR must be a valid PNG, JPG, or WEBP under 2.5 MB.'));
      }
      const cleanDataUrl = `data:${img.mime};base64,${img.buffer.toString('base64')}`;
      await upsertSetting('admin_qr_dataurl', cleanDataUrl, u.id);
      await upsertSetting('admin_qr_ver', String(Date.now()), u.id);
    }

    invalidateSettingsCache();
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'UPDATE_ADMIN_PAYMENT_QR',
      entityType: 'SETTINGS', details: `UPI=${upiId || '(none)'}${clearQr ? ' · QR cleared' : (rawQr ? ' · QR image updated' : '')}`, ip: req.ip,
    });
    res.redirect(appendQueryParam(returnTo, 'msg', 'Admin receiving payment QR & details updated.'));
  });

  app.post('/settings/company', auth, requireAdmin, handleUpiSettings);
  app.post('/settings/upi', auth, requireAdmin, handleUpiSettings);

  app.post('/settings/hub-upi', auth, requireHubOrAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/pay-to-hub').startsWith('/')
      ? String(req.body.return_to || req.get('Referrer') || '/pay-to-hub')
      : '/pay-to-hub';
    const hubUpiId = String(req.body.hub_upi_id || '').trim().slice(0, 100);
    const hubUpiName = String(req.body.hub_upi_name || '').trim().slice(0, 100);

    if (hubUpiId && !/^[\w.\-]{2,}@[a-zA-Z0-9.\-]{2,}$/.test(hubUpiId)) {
      return res.redirect(appendQueryParam(returnTo, 'err', 'Invalid Hub UPI ID format (expected e.g. hubname@bank).'));
    }

    await upsertSetting('hub_upi_id', hubUpiId, u.id);
    await upsertSetting('hub_upi_name', hubUpiName, u.id);
    invalidateSettingsCache();
    await logActivity(pool, {
      userId: u.id, branchId: u.branch_id, action: 'UPDATE_HUB_UPI',
      entityType: 'SETTINGS', details: `HubUPI=${hubUpiId || '(cleared)'}`, ip: req.ip,
    });
    res.redirect(appendQueryParam(returnTo, 'msg', 'Hub receiving UPI settings updated for Branch settlements.'));
  }));
}

module.exports = { registerManagementRoutes };

