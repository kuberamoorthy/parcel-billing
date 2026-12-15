/**
 * System Admin routes: Dashboard overview, Branch/Company/User CRUD,
 * consolidated Hub bill-commission verification, and Admin UPI QR configuration.
 */
const bcrypt = require('bcryptjs');
const {
  num, r2, BILL_FEE_RS, ALL_EARN_CATS, rowsToMap,
  isAdmin, auth, requireAdmin, wrap, logActivity,
  ensureExtendedTables, getAppSettings, getBranchHubGroupIds,
  getHubCommissionOverview, parseImageDataUrl,
  appendQueryParam, buildAdminQrInfo, listHoPayments, listCommissionPayments, readRange,
} = require('./helpers');

function registerAdminRoutes(app, { pool, q, getBranches, invalidateBranches, invalidateSettingsCache, sqlDateExpr, sqlMonthExpr }) {
  const earnListSql = ALL_EARN_CATS.map(c => `'${c}'`).join(',');

  app.get('/admin', auth, requireAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const df = readRange(req.query, { defaultToday: true });
    const dSpec = sqlDateExpr(req.query.date);
    const mSpec = sqlMonthExpr(req.query.month);
    const filterBranch = Number(req.query.branch || 0) || '';
    const filterUser = Number(req.query.user || 0) || '';
    const filterAction = String(req.query.action || '').trim().slice(0, 50);

    await ensureExtendedTables(pool);
    const [[dtRow]] = await pool.query("SELECT CURDATE() today, DATE_FORMAT(CURDATE(),'%Y-%m') curMonth");
    const dateFrom = df.mode === 'range' ? df.from : (df.mode === 'today' ? dtRow.today : '');
    const dateTo = df.mode === 'range' ? df.to : (df.mode === 'today' ? dtRow.today : '');
    const parcelRangeSql = (dateFrom && dateTo) ? 'DATE(booking_date) BETWEEN ? AND ?' : '1=1';
    const parcelRangeP = (dateFrom && dateTo) ? [dateFrom, dateTo] : [];
    const branchParcelRangeSql = (dateFrom && dateTo) ? 'DATE(p.booking_date) BETWEEN ? AND ?' : '1=1';
    const branchParcelRangeP = (dateFrom && dateTo) ? [dateFrom, dateTo] : [];
    const compRangeSql = (dateFrom && dateTo) ? 'DATE(entry_date) BETWEEN ? AND ?' : '1=1';

    const actConds = [];
    const actParams = [];
    if (filterBranch) { actConds.push('a.branch_id=?'); actParams.push(filterBranch); }
    if (filterUser) { actConds.push('a.user_id=?'); actParams.push(filterUser); }
    if (filterAction) { actConds.push('a.action=?'); actParams.push(filterAction); }
    if (dateFrom && dateTo) { actConds.push('DATE(a.created_at) BETWEEN ? AND ?'); actParams.push(dateFrom, dateTo); }
    const actWhere = actConds.length ? actConds.join(' AND ') : '1=1';

    const appSettings = res.locals.appSettings || await getAppSettings(pool);
    const [
      [dailySummary], [monthlySummary], [overallSummary], [tripStats],
      compDayRows, compMonthRows, branchReports, branchCommissions, commissionPayments,
      monthPaidRows, companies, companyHubStats, dailyReport, monthlyReport,
      users, branchUsage, activities, actionTypes, paymentSubmissions,
    ] = await Promise.all([
      q(
        `SELECT COUNT(*) bills, COALESCE(SUM(net_amount),0) billed, COALESCE(SUM(freight),0) freight,
           COALESCE(SUM(payment_type='PAID'),0) paid_cnt, COALESCE(SUM(payment_type='TO_PAY'),0) topay_cnt,
           COALESCE(SUM(payment_type='CREDIT'),0) credit_cnt, COALESCE(SUM(payment_type='FREE'),0) free_cnt
         FROM parcels WHERE ${parcelRangeSql} AND status<>'CANCELLED'`,
        parcelRangeP
      ),
      q(
        `SELECT COUNT(*) bills, COALESCE(SUM(net_amount),0) billed, COALESCE(SUM(freight),0) freight,
           COALESCE(SUM(status='DELIVERED'),0) delivered_cnt
         FROM parcels WHERE DATE_FORMAT(booking_date,'%Y-%m')=${mSpec.expr} AND status<>'CANCELLED'`,
        mSpec.p
      ),
      q(
        `SELECT COUNT(*) total_parcels, COALESCE(SUM(CASE WHEN status<>'CANCELLED' THEN net_amount ELSE 0 END),0) total_billed,
           COALESCE(SUM(status='BOOKED'),0) booked, COALESCE(SUM(status='IN_TRANSIT'),0) in_transit,
           COALESCE(SUM(status='RECEIVED'),0) received, COALESCE(SUM(status='HUB_TRANSFER'),0) hub_transfer,
           COALESCE(SUM(status='DELIVERED'),0) delivered, COALESCE(SUM(status='CANCELLED'),0) cancelled
         FROM parcels`
      ),
      q(
        `SELECT COUNT(*) AS total_trips, COALESCE(SUM(status='DISPATCHED'),0) AS dispatched,
           COALESCE(SUM(status='ARRIVED'),0) AS arrived, (SELECT COUNT(*) FROM parcels WHERE trip_id IS NOT NULL) AS loaded_parcels
         FROM trips`
      ),
      q(`SELECT category, COALESCE(SUM(amount),0) amt FROM company_ledger WHERE ${compRangeSql} GROUP BY category`, parcelRangeP),
      q(`SELECT category, COALESCE(SUM(amount),0) amt FROM company_ledger WHERE DATE_FORMAT(entry_date,'%Y-%m')=${mSpec.expr} GROUP BY category`, mSpec.p),
      q(
        `SELECT b.*, hb.name AS parent_hub_name, hb.code AS parent_hub_code,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND ${branchParcelRangeSql} AND p.status<>'CANCELLED') AS day_bills,
           (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.from_branch_id=b.id AND ${branchParcelRangeSql} AND p.status<>'CANCELLED') AS day_billed,
           (SELECT COUNT(*) FROM parcels p WHERE p.from_branch_id=b.id AND DATE_FORMAT(p.booking_date,'%Y-%m')=${mSpec.expr} AND p.status<>'CANCELLED') AS month_bills,
           (SELECT COALESCE(SUM(p.net_amount),0) FROM parcels p WHERE p.from_branch_id=b.id AND DATE_FORMAT(p.booking_date,'%Y-%m')=${mSpec.expr} AND p.status<>'CANCELLED') AS month_billed,
           (SELECT COUNT(*) FROM parcels p WHERE p.to_branch_id=b.id AND p.status='DELIVERED' AND DATE_FORMAT(p.delivered_at,'%Y-%m')=${mSpec.expr}) AS month_delivered,
           (SELECT COUNT(*) FROM parcels p WHERE (p.from_branch_id=b.id OR p.to_branch_id=b.id) AND p.status='HUB_TRANSFER') AS active_transfers,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE_FORMAT(l.entry_date,'%Y-%m')=${mSpec.expr} AND l.category IN ('BOOKING_PAID','BOOKING_PAID_CANCEL')) AS month_paid_col,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE_FORMAT(l.entry_date,'%Y-%m')=${mSpec.expr} AND l.category IN ('DELIVERY_TOPAY','DELIVERY_TOPAY_CANCEL')) AS month_topay_col,
           (SELECT COALESCE(-SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id AND DATE_FORMAT(l.entry_date,'%Y-%m')=${mSpec.expr} AND l.category IN (${earnListSql})) AS month_earn,
           (SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l WHERE l.branch_id=b.id) AS closing_balance
         FROM branches b LEFT JOIN branches hb ON hb.id = b.hub_branch_id ORDER BY b.is_hub DESC, b.name`,
        [...branchParcelRangeP, ...branchParcelRangeP, ...mSpec.p, ...mSpec.p, ...mSpec.p, ...mSpec.p, ...mSpec.p, ...mSpec.p]
      ),
      getHubCommissionOverview(pool, { month: mSpec.val }),
      listCommissionPayments(pool, { from: dateFrom, to: dateTo, limit: 80 }),
      q("SELECT bill_month, COALESCE(SUM(amount),0) paid_amt FROM hub_commission_payments WHERE status='VERIFIED' GROUP BY bill_month"),
      q('SELECT c.*, b.name branch_name, b.code branch_code FROM companies c LEFT JOIN branches b ON b.id = c.branch_id ORDER BY c.is_active DESC, c.id DESC'),
      q(
        `SELECT b.id, b.name, b.code, b.is_hub,
           COUNT(c.id) AS total_companies, COALESCE(SUM(c.is_active=1),0) AS active_companies, COALESCE(SUM(c.is_active=0),0) AS inactive_companies
         FROM branches b LEFT JOIN companies c ON c.branch_id = b.id GROUP BY b.id ORDER BY b.is_hub DESC, b.name`
      ),
      q(
        `SELECT DATE_FORMAT(booking_date,'%Y-%m-%d') day_date, COUNT(*) bills,
           COALESCE(SUM(freight),0) freight, COALESCE(SUM(net_amount),0) billed,
           COALESCE(SUM(payment_type='PAID'),0) paid_cnt, COALESCE(SUM(payment_type='TO_PAY'),0) topay_cnt,
           COALESCE(SUM(document),0) doc_charges
         FROM parcels WHERE booking_date >= DATE_SUB(${dSpec.expr}, INTERVAL 13 DAY) AND DATE(booking_date) <= ${dSpec.expr} AND status<>'CANCELLED'
         GROUP BY DATE_FORMAT(booking_date,'%Y-%m-%d') ORDER BY day_date DESC`,
        [...dSpec.p, ...dSpec.p]
      ),
      q(
        `SELECT DATE_FORMAT(booking_date,'%Y-%m') mon, COUNT(*) bills,
           COALESCE(SUM(freight),0) freight, COALESCE(SUM(net_amount),0) billed,
           COALESCE(SUM(status='DELIVERED'),0) delivered_cnt, COALESCE(SUM(document),0) doc_charges
         FROM parcels WHERE status<>'CANCELLED' GROUP BY DATE_FORMAT(booking_date,'%Y-%m') ORDER BY mon DESC LIMIT 12`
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
         FROM users u LEFT JOIN branches b ON b.id = u.branch_id ORDER BY FIELD(u.role,'admin','hub','manager','staff'), u.id`
      ),
      q(
        `SELECT b.id, b.name, b.code, b.is_hub, COUNT(a.id) AS total_actions,
           COALESCE(SUM(a.action='BOOK_PARCEL'),0) AS bookings, COALESCE(SUM(a.action='DELIVER_PARCEL'),0) AS deliveries,
           COALESCE(SUM(a.action='CREATE_TRIP'),0) AS trips, COALESCE(SUM(a.action='TRANSFER_TO_HUB'),0) AS transfers,
           COALESCE(SUM(a.action='LEDGER_ENTRY'),0) AS ledger_entries, COALESCE(SUM(a.action IN ('ADD_VEHICLE','ADD_CONTACT')),0) AS master_adds
         FROM branches b LEFT JOIN activity_logs a ON a.branch_id = b.id GROUP BY b.id ORDER BY b.is_hub DESC, b.name`
      ),
      q(
        `SELECT a.*, u.full_name user_name, u.username, b.name branch_name
         FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN branches b ON b.id = a.branch_id
         WHERE ${actWhere} ORDER BY a.id DESC LIMIT 120`,
        actParams
      ),
      q('SELECT DISTINCT action FROM activity_logs ORDER BY action'),
      listHoPayments(pool, { from: dateFrom, to: dateTo, limit: 40 }),
    ]);

    const date = dateTo || dSpec.val || dtRow.today;
    const month = mSpec.val || dtRow.curMonth;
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
      return { mon: r.mon, bills, fee_rate: BILL_FEE_RS, payable, paid_amt: paidAmt, outstanding, status: outstanding <= 0 ? 'PAID' : 'UNPAID' };
    });

    const commissionTotals = branchCommissions.reduce((acc, b) => {
      acc.month_bills += b.month_bills; acc.month_billed = r2(acc.month_billed + (b.month_billed || 0));
      acc.month_payable = r2(acc.month_payable + b.month_payable); acc.month_paid = r2(acc.month_paid + b.month_paid);
      acc.month_outstanding = r2(acc.month_outstanding + b.month_outstanding);
      acc.total_bills += b.total_bills; acc.total_billed = r2(acc.total_billed + (b.total_billed || 0));
      acc.total_payable = r2(acc.total_payable + b.total_payable); acc.total_paid = r2(acc.total_paid + b.total_paid);
      acc.total_outstanding = r2(acc.total_outstanding + b.total_outstanding);
      return acc;
    }, { month_bills: 0, month_billed: 0, month_payable: 0, month_paid: 0, month_outstanding: 0, total_bills: 0, total_billed: 0, total_payable: 0, total_paid: 0, total_outstanding: 0 });

    const adminQrInfo = await buildAdminQrInfo(appSettings, commissionTotals.total_outstanding, 'Admin Consolidated Commission');
    const hubBranches = branchReports.filter(b => Number(b.is_hub) === 1);
    const companyStats = {
      total: companies.length,
      active: companies.filter(c => Number(c.is_active) === 1).length,
      inactive: companies.filter(c => Number(c.is_active) !== 1).length,
    };

    res.render('admin', {
      date, dateFrom, dateTo, dateMode: df.mode, month,
      dailySummary, monthlySummary, overallSummary, tripStats,
      companyDay, companyDayTotal, companyMonth, companyMonthTotal,
      branchReports, hubBranches, branchCommissions, commissionTotals,
      commissionPayments, pendingCommissionCount: commissionPayments.filter(x => x.status === 'PENDING').length,
      monthlyBillingHistory, adminQrInfo, companies, companyHubStats, companyStats,
      dailyReport, monthlyReport, users, branchUsage, activities,
      actionTypes: actionTypes.map(a => a.action),
      paymentSubmissions, pendingPaymentCount: paymentSubmissions.filter(x => x.status === 'PENDING').length,
      isSystemAdmin: isAdmin(u),
      filters: { branch: filterBranch, user: filterUser, action: filterAction },
      ok: req.query.msg || null, error: req.query.err || null, active: 'admin',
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
    const hubBranchId = isHub ? null : (hubs.some(x => Number(x.id) === reqHubId) ? reqHubId : (hubs[0] ? hubs[0].id : null));
    try {
      const [ins] = await pool.query(
        'INSERT INTO branches (code, name, is_hub, hub_branch_id, booking_commission_pct, delivery_commission_pct) VALUES (?, ?, ?, ?, ?, ?)',
        [code, name, isHub, hubBranchId, r2(bkPct), r2(dlPct)]
      );
      invalidateBranches();
      await logActivity(pool, { userId: u.id, branchId: null, action: 'ADMIN_ADD_BRANCH', entityType: 'BRANCH', entityId: ins.insertId, details: `${name} (${code})`, ip: req.ip });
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
    const isHub = br.code === 'PDY' ? 1 : 0;
    const allBr = await getBranches();
    const hubs = allBr.filter(x => Number(x.is_hub) === 1);
    const reqHubId = Number(req.body.hub_branch_id || 0);
    const hubBranchId = isHub ? null : (hubs.some(x => Number(x.id) === reqHubId) ? reqHubId : (hubs[0] ? hubs[0].id : null));
    await pool.query(
      'UPDATE branches SET booking_commission_pct=?, delivery_commission_pct=?, is_hub=?, hub_branch_id=? WHERE id=?',
      [r2(bkPct), r2(dlPct), isHub, hubBranchId, br.id]
    );
    invalidateBranches();
    await logActivity(pool, { userId: u.id, branchId: br.id, action: 'ADMIN_UPDATE_BRANCH', entityType: 'BRANCH', entityId: br.id, details: `${br.name}: booking ${bkPct}%, delivery ${dlPct}%`, ip: req.ip });
    res.redirect('/admin?msg=' + encodeURIComponent(`Updated ${br.name} settings.`));
  }));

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
      'INSERT INTO companies (company_name, gstin, contact_person, phone, email, address, branch_id, is_active, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [companyName, gstin, contactPerson, phone, email, address, branchId, isActive, u.id]
    );
    await logActivity(pool, { userId: u.id, branchId: branchId || u.branch_id, action: 'ADMIN_ADD_COMPANY', entityType: 'COMPANY', entityId: ins.insertId, details: companyName, ip: req.ip });
    res.redirect('/admin?msg=' + encodeURIComponent(`Company ${companyName} registered.`));
  }));

  app.post('/admin/companies/:id/toggle', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[c]] = await pool.query('SELECT * FROM companies WHERE id=?', [req.params.id]);
    if (!c) return res.redirect('/admin?err=' + encodeURIComponent('Company not found.'));
    const nextState = c.is_active ? 0 : 1;
    await pool.query('UPDATE companies SET is_active=? WHERE id=?', [nextState, c.id]);
    await logActivity(pool, { userId: u.id, branchId: c.branch_id || u.branch_id, action: 'ADMIN_TOGGLE_COMPANY', entityType: 'COMPANY', entityId: c.id, details: `${c.company_name} -> ${nextState ? 'Active' : 'Inactive'}`, ip: req.ip });
    res.redirect('/admin?msg=' + encodeURIComponent(`Company ${c.company_name} marked ${nextState ? 'Active' : 'Inactive'}.`));
  }));

  app.post('/admin/companies/:id/delete', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const [[c]] = await pool.query('SELECT * FROM companies WHERE id=?', [req.params.id]);
    if (!c) return res.redirect('/admin?err=' + encodeURIComponent('Company not found.'));
    await pool.query('DELETE FROM companies WHERE id=?', [c.id]);
    await logActivity(pool, { userId: u.id, branchId: c.branch_id || u.branch_id, action: 'ADMIN_DELETE_COMPANY', entityType: 'COMPANY', entityId: c.id, details: c.company_name, ip: req.ip });
    res.redirect('/admin?msg=' + encodeURIComponent(`Company ${c.company_name} removed.`));
  }));

  app.post('/admin/users', auth, requireAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const username = String(req.body.username || '').trim().toLowerCase().slice(0, 50);
    const password = String(req.body.password || '');
    const fullName = String(req.body.full_name || '').trim().slice(0, 100);
    const role = ['admin', 'hub', 'manager', 'staff'].includes(req.body.role) ? req.body.role : 'staff';
    const branchId = role === 'admin' ? null : (Number(req.body.branch_id) || null);
    if (!username || password.length < 4 || !fullName) return res.redirect('/admin?err=' + encodeURIComponent('Username, full name, and password (min 4 chars) are required.'));
    if (role !== 'admin' && !branchId) return res.redirect('/admin?err=' + encodeURIComponent('Select a branch for non-admin users.'));
    try {
      const hash = await bcrypt.hash(password, 10);
      const [ins] = await pool.query('INSERT INTO users (username, password_hash, full_name, branch_id, role) VALUES (?, ?, ?, ?, ?)', [username, hash, fullName, branchId, role]);
      await logActivity(pool, { userId: u.id, branchId, action: 'ADMIN_ADD_USER', entityType: 'USER', entityId: ins.insertId, details: `${username} (${role})`, ip: req.ip });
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
    await logActivity(pool, { userId: u.id, branchId: target.branch_id, action: 'ADMIN_TOGGLE_USER', entityType: 'USER', entityId: target.id, details: `${target.username} -> ${nextState ? 'active' : 'disabled'}`, ip: req.ip });
    res.redirect('/admin?msg=' + encodeURIComponent(`User ${target.username} ${nextState ? 'enabled' : 'disabled'}.`));
  }));

  app.post('/admin/users/:id/password', auth, requireAdmin, wrap(async (req, res) => {
    const u = req.session.user;
    const [[target]] = await pool.query('SELECT * FROM users WHERE id=?', [req.params.id]);
    const password = String(req.body.password || '');
    if (!target || password.length < 4) return res.redirect('/admin?err=' + encodeURIComponent('Valid user and password (min 4 chars) required.'));
    const hash = await bcrypt.hash(password, 10);
    await pool.query('UPDATE users SET password_hash=? WHERE id=?', [hash, target.id]);
    await logActivity(pool, { userId: u.id, branchId: target.branch_id, action: 'ADMIN_RESET_PASSWORD', entityType: 'USER', entityId: target.id, details: `Reset password for ${target.username}`, ip: req.ip });
    res.redirect('/admin?msg=' + encodeURIComponent(`Password updated for ${target.username}.`));
  }));

  async function processCommissionAction(req, res, targetStatus) {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.get('Referrer') || '/admin#commission-payments');
    const note = String(req.body.verify_note || (targetStatus === 'REJECTED' ? 'Rejected by Admin' : '')).trim().slice(0, 255);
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
        return res.status(403).render('error', { message: 'Only System Admin can verify or reject the Main Branch commission payment.' });
      }
      await conn.query(
        'UPDATE hub_commission_payments SET status=?, verified_by=?, verified_at=NOW(), verify_note=? WHERE id=?',
        [targetStatus, u.id, note, sub.id]
      );
      await logActivity(conn, {
        userId: u.id, branchId: sub.branch_id,
        action: targetStatus === 'VERIFIED' ? 'VERIFY_BILL_COMMISSION' : 'REJECT_BILL_COMMISSION',
        entityType: 'COMMISSION_PAYMENT', entityId: sub.id,
        details: `${targetStatus} ${sub.bill_month} UPI ${sub.upi_txn_id} ₹${Number(sub.amount).toFixed(2)}`, ip: req.ip,
      });
      await conn.commit();
      res.redirect(appendQueryParam(returnTo, 'msg', targetStatus === 'VERIFIED' ? `Commission ₹${Number(sub.amount).toFixed(2)} (${sub.bill_month}) verified as Paid.` : `Commission payment ${sub.upi_txn_id} rejected.`));
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
  app.post('/commission-payments/:id/verify', auth, requireAdmin, wrap((req, res) => processCommissionAction(req, res, 'VERIFIED')));
  app.post('/commission-payments/:id/reject', auth, requireAdmin, wrap((req, res) => processCommissionAction(req, res, 'REJECTED')));

  app.post('/admin/commission-payments/mark-paid', auth, requireAdmin, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const branchId = Number(req.body.branch_id);
    const billMonth = /^\d{4}-\d{2}$/.test(req.body.bill_month || '') ? req.body.bill_month : '';
    const amount = r2(num(req.body.amount));
    const note = String(req.body.note || 'Marked Paid by Admin').trim().slice(0, 255);
    if (!branchId || !billMonth || amount <= 0) return res.redirect('/admin?err=' + encodeURIComponent('Valid branch, month, and positive amount required.'));
    const group = await getBranchHubGroupIds(pool, branchId);
    if (!group.isHub) return res.redirect('/admin?err=' + encodeURIComponent('Select a Hub branch.'));
    const [[billStat]] = await pool.query(
      "SELECT COUNT(*) bills FROM parcels WHERE from_branch_id IN (?) AND DATE_FORMAT(booking_date,'%Y-%m')=? AND status<>'CANCELLED'",
      [group.ids, billMonth]
    );
    const ref = `DIRECT-${billMonth.replace('-', '')}-${Date.now().toString().slice(-6)}`;
    const [ins] = await pool.query(
      `INSERT INTO hub_commission_payments
         (branch_id, bill_month, bills_count, rate_per_bill, amount, payment_mode, upi_txn_id, note, status, submitted_by, submitted_at, verified_by, verified_at, verify_note)
       VALUES (?, ?, ?, ?, ?, 'DIRECT', ?, ?, 'VERIFIED', ?, NOW(), ?, NOW(), ?)`,
      [branchId, billMonth, Number(billStat.bills || 0), BILL_FEE_RS, amount, ref, note, u.id, u.id, note]
    );
    await logActivity(pool, { userId: u.id, branchId, action: 'MARK_COMMISSION_PAID', entityType: 'COMMISSION_PAYMENT', entityId: ins.insertId, details: `${billMonth} ₹${amount.toFixed(2)}`, ip: req.ip });
    res.redirect(`/admin?month=${encodeURIComponent(billMonth)}&msg=` + encodeURIComponent(`Marked ₹${amount.toFixed(2)} Paid for ${billMonth}.`));
  }));

  const upsertSetting = (skey, svalue, userId) => pool.query(
    'INSERT INTO settings (skey, svalue, updated_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE svalue=VALUES(svalue), updated_by=VALUES(updated_by)',
    [skey, svalue, userId]
  );

  const handleUpiSettings = wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    const returnTo = String(req.body.return_to || req.get('Referrer') || '/admin').startsWith('/') ? String(req.body.return_to || req.get('Referrer') || '/admin') : '/admin';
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
      if (!img) return res.redirect(appendQueryParam(returnTo, 'err', 'Uploaded Admin QR must be a valid PNG, JPG, or WEBP under 2.5 MB.'));
      await upsertSetting('admin_qr_dataurl', `data:${img.mime};base64,${img.buffer.toString('base64')}`, u.id);
      await upsertSetting('admin_qr_ver', String(Date.now()), u.id);
    }
    invalidateSettingsCache();
    await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'UPDATE_ADMIN_PAYMENT_QR', entityType: 'SETTINGS', details: `UPI=${upiId || '(none)'}`, ip: req.ip });
    res.redirect(appendQueryParam(returnTo, 'msg', 'Admin receiving payment QR & details updated.'));
  });
  app.post('/settings/company', auth, requireAdmin, handleUpiSettings);
  app.post('/settings/upi', auth, requireAdmin, handleUpiSettings);
}

module.exports = { registerAdminRoutes };
