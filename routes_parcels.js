/**
 * Parcel Overview, Delivery Verification, and Status Transition routes.
 */
const {
  num, r2, isHubOrAdmin, auth, wrap, logActivity,
  markParcelDelivered, cancelParcelLedger, rupeesInWords,
  ensureExtendedTables, getChargeConfig, readRange,
} = require('./helpers');

function registerParcelRoutes(app, { pool, q, getBranches, backTo }) {
  app.get('/delivery/verify', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    if (!isHubOrAdmin(u)) return res.status(403).render('error', { message: 'Only the main hub can verify deliveries.' });
    const branches = await getBranches();
    const asked = Number(req.query.branch || 0);
    const filterBranch = branches.some(x => Number(x.id) === asked) ? asked : '';
    const df = readRange(req.query, { defaultToday: false });
    const scope = filterBranch ? ' AND (p.from_branch_id=? OR p.to_branch_id=?)' : '';
    const dScope = df.mode === 'range' ? ' AND DATE(p.delivered_at) BETWEEN ? AND ?' : '';
    const sp = [...(filterBranch ? [filterBranch, filterBranch] : []), ...(df.mode === 'range' ? [df.from, df.to] : [])];
    const sel = `SELECT p.*, fb.name from_name, tb.name to_name, du.full_name delivered_by_name
       FROM parcels p JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id
       LEFT JOIN users du ON du.id=p.delivered_by`;
    const [pending, verified] = await Promise.all([
      q(`${sel} WHERE p.status='DELIVERED' AND p.delivery_verified=0 AND p.delivery_phone IS NOT NULL${scope}${dScope} ORDER BY p.delivered_at DESC LIMIT 200`, sp),
      q(`${sel} WHERE p.status='DELIVERED' AND p.delivery_verified=1${scope}${dScope} ORDER BY p.delivery_verified_at DESC LIMIT 40`, sp),
    ]);
    res.render('verify_delivery', {
      pending, verified, branches, filterBranch, dateFrom: df.from, dateTo: df.to,
      ok: req.query.msg || null, error: req.query.err || null, active: 'verify_delivery',
    });
  }));

  app.post('/parcel/:id/verify-delivery', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const u = req.session.user;
    if (!isHubOrAdmin(u)) return res.status(403).render('error', { message: 'Only the main hub can verify deliveries.' });
    const [r] = await pool.query(
      "UPDATE parcels SET delivery_verified=1, delivery_verified_by=?, delivery_verified_at=NOW() WHERE id=? AND status='DELIVERED' AND delivery_verified=0",
      [u.id, req.params.id]
    );
    if (r.affectedRows) {
      await logActivity(pool, { userId: u.id, branchId: u.branch_id, action: 'VERIFY_DELIVERY', entityType: 'PARCEL', entityId: Number(req.params.id), details: 'Delivery verified by hub', ip: req.ip });
    }
    res.redirect(backTo(req, r.affectedRows ? 'msg' : 'err', r.affectedRows ? 'Delivery verified. It now shows as Full Delivery.' : 'Nothing to verify.'));
  }));

  async function getParcel(id, user) {
    await ensureExtendedTables(pool);
    const scopeSql = isHubOrAdmin(user) ? '' : ' AND (p.from_branch_id=? OR p.to_branch_id=?)';
    const params = isHubOrAdmin(user) ? [id] : [id, user.branch_id, user.branch_id];
    const [p] = await q(
      `SELECT p.*, fb.name from_name, fb.code from_code, fb.phone from_phone, fb.address from_address,
         tb.name to_name, tb.code to_code, tb.phone to_phone, tb.address to_address,
         u.full_name booked_by, u.username booked_by_username,
         du.full_name delivered_by_name, tu.full_name transferred_by_name,
         ru.full_name received_by_name, vu.full_name verified_by_name, cu.full_name cancelled_by_name,
         tr.trip_no, tr.vehicle_no, tr.dispatched_at AS trip_dispatched_at, tr.arrived_at AS trip_arrived_at
       FROM parcels p
       JOIN branches fb ON fb.id=p.from_branch_id JOIN branches tb ON tb.id=p.to_branch_id
       JOIN users u ON u.id=p.created_by LEFT JOIN users du ON du.id=p.delivered_by
       LEFT JOIN users tu ON tu.id=p.transferred_by LEFT JOIN users ru ON ru.id=p.received_by
       LEFT JOIN users vu ON vu.id=p.delivery_verified_by LEFT JOIN users cu ON cu.id=p.cancelled_by
       LEFT JOIN trips tr ON tr.id=p.trip_id WHERE p.id=?${scopeSql}`,
      params
    );
    return p;
  }

  app.get('/parcel/:id', auth, wrap(async (req, res) => {
    await ensureExtendedTables(pool);
    const [p, items, attachments, notes, cfg] = await Promise.all([
      getParcel(req.params.id, req.session.user),
      q('SELECT * FROM parcel_items WHERE parcel_id=?', [req.params.id]),
      q('SELECT id, file_name, mime, size_bytes, uploaded_at FROM parcel_attachments WHERE parcel_id=? ORDER BY id', [req.params.id]),
      q('SELECT n.*, u.full_name author_name, u.username author_username FROM parcel_notes n LEFT JOIN users u ON u.id=n.user_id WHERE n.parcel_id=? ORDER BY n.id DESC', [req.params.id]),
      getChargeConfig(pool),
    ]);
    if (!p) return res.status(404).render('error', { message: 'Parcel not found for your branch.' });

    const history = [];
    if (p.booking_date) history.push({ stage: 'Booked', at: p.booking_date, title: `Parcel booked at ${p.from_name}`, detail: `Booked by ${p.booked_by}`, cls: 'BOOKED' });
    if (p.trip_id && p.trip_no) history.push({ stage: 'Loaded', at: p.trip_dispatched_at || p.booking_date, title: `Loaded into ${p.vehicle_no} (${p.trip_no})`, detail: `${p.from_name} → ${p.to_name}`, cls: 'IN_TRANSIT' });
    if (p.received_at) history.push({ stage: 'Received', at: p.received_at, title: `Received at ${p.to_name}`, detail: `${p.receive_vehicle_no ? 'Vehicle ' + p.receive_vehicle_no + ' · ' : ''}${p.received_by_name || ''}`.trim(), cls: 'RECEIVED' });
    if (p.transferred_at) history.push({ stage: 'Transferred to HUB', at: p.transferred_at, title: 'Escalated to Pondicherry HUB', detail: p.hub_transfer_reason || p.transferred_by_name || '', cls: 'HUB_TRANSFER' });
    if (p.delivered_at) history.push({ stage: 'Delivered', at: p.delivered_at, title: `Delivered at ${p.to_name}`, detail: `${p.delivered_by_name || ''}${p.delivery_phone ? ' · Phone ' + p.delivery_phone : ''}`.trim(), cls: 'DELIVERED' });
    if (Number(p.delivery_verified) === 1 && p.delivery_verified_at) history.push({ stage: 'Full Delivery Verified', at: p.delivery_verified_at, title: 'Verified by Pondicherry HUB', detail: p.verified_by_name || 'Main HUB', cls: 'VERIFIED' });
    if (p.status === 'CANCELLED' && p.cancelled_at) history.push({ stage: 'Cancelled', at: p.cancelled_at, title: 'Consignment cancelled', detail: p.cancel_reason || p.cancelled_by_name || '', cls: 'CANCELLED' });
    history.sort((a, b) => String(b.at).localeCompare(String(a.at)));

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
      distribution = { rows, bookPct, deliverPct, deliverName: tb ? tb.name : p.to_name, total: { freight: sum('freight'), book: sum('book'), deliver: sum('deliver'), company: sum('company') } };
    }
    res.render('bill', {
      p, items, attachments, notes, history, cfg, distribution, netInWords: rupeesInWords(p.net_amount),
      isNew: !!req.query.new, ok: req.query.msg || null, error: req.query.err || null, active: 'parcels',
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
      const sql = isHubOrAdmin(u) ? 'SELECT * FROM parcels WHERE id=? FOR UPDATE' : `SELECT * FROM parcels WHERE id=? AND ${col}=? FOR UPDATE`;
      const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id];
      const [[p]] = await conn.query(sql, params);
      const allowedFrom = isHubOrAdmin(u) && to === 'DELIVERED' ? ['BOOKED', 'IN_TRANSIT', 'RECEIVED', 'HUB_TRANSFER']
        : isHubOrAdmin(u) && to === 'RECEIVED' ? ['BOOKED', 'IN_TRANSIT', 'HUB_TRANSFER'] : from;
      if (!p || !allowedFrom.includes(p.status)) { await conn.rollback(); return res.redirect(backTo(req, 'err', 'That parcel cannot be updated now.')); }
      if (to === 'DELIVERED') await markParcelDelivered(conn, p, u, { demurrage: num(req.body.demurrage) });
      else await conn.query('UPDATE parcels SET status=? WHERE id=?', [to, p.id]);
      if (ledger) await ledger(conn, p, u);
      if (after) await after(conn, p, u);
      await logActivity(conn, { userId: u.id, branchId: u.branch_id || p.to_branch_id, action: actionName, entityType: 'PARCEL', entityId: p.id, details: `${p.lr_no}: ${p.status} -> ${to}`, ip: req.ip });
      await conn.commit();
      const done = typeof okMsg === 'function' ? okMsg(u) : okMsg;
      res.redirect(backTo(req, done ? 'msg' : null, done));
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }

  const toDbTime = v => String(v).replace('T', ' ') + ':00';
  const validateReceive = req => {
    if (!/^[A-Za-z0-9 -]{4,20}$/.test(String(req.body.vehicle_no || '').trim())) return 'Enter the vehicle number to receive the parcel.';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(req.body.received_at || ''))) return 'Enter the receiving date and time.';
    if (!req.body.confirm_checked) return 'Tick the check box after checking the material.';
    return null;
  };
  const validateDeliver = req => {
    if (!/^[0-9+ -]{8,15}$/.test(String(req.body.delivery_phone || '').trim())) return 'Enter the customer phone number to deliver.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(req.body.delivery_date || ''))) return 'Enter the delivery date.';
    return null;
  };

  app.post('/parcel/:id/load', auth, wrap((req, res) => changeStatus(req, res, { side: 'from', from: ['BOOKED'], to: 'IN_TRANSIT', actionName: 'LOAD_PARCEL' })));
  app.post('/parcel/:id/receive', auth, wrap((req, res) => changeStatus(req, res, {
    side: 'to', from: ['BOOKED', 'IN_TRANSIT'], to: 'RECEIVED', actionName: 'RECEIVE_PARCEL', validate: validateReceive, okMsg: 'Parcel received.',
    after: (conn, p, u) => conn.query('UPDATE parcels SET receive_vehicle_no=?, received_at=?, received_by=? WHERE id=?', [String(req.body.vehicle_no).trim().toUpperCase(), toDbTime(req.body.received_at), u.id, p.id]),
  })));
  app.post('/parcel/:id/deliver', auth, wrap((req, res) => changeStatus(req, res, {
    side: 'to', from: ['RECEIVED'], to: 'DELIVERED', actionName: 'DELIVER_PARCEL', validate: validateDeliver,
    okMsg: u => (isHubOrAdmin(u) ? 'Parcel delivered.' : 'Parcel delivered. Waiting for hub verification.'),
    after: (conn, p, u) => {
      const hubDelivers = isHubOrAdmin(u);
      return conn.query(`UPDATE parcels SET delivery_phone=?, delivery_date=?, delivery_verified=?, delivery_verified_by=?, delivery_verified_at=${hubDelivers ? 'NOW()' : 'NULL'} WHERE id=?`,
        [String(req.body.delivery_phone).trim(), req.body.delivery_date, hubDelivers ? 1 : 0, hubDelivers ? u.id : null, p.id]);
    },
  })));

  app.post('/parcel/:id/transfer-hub', auth, wrap(async (req, res) => {
    const u = req.session.user;
    const reason = String(req.body.reason || 'Undeliverable at branch — transferred to Pondicherry HUB').trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const sql = isHubOrAdmin(u) ? 'SELECT * FROM parcels WHERE id=? FOR UPDATE' : 'SELECT * FROM parcels WHERE id=? AND (from_branch_id=? OR to_branch_id=?) FOR UPDATE';
      const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id, u.branch_id];
      const [[p]] = await conn.query(sql, params);
      if (!p || p.status === 'DELIVERED' || p.status === 'CANCELLED') { await conn.rollback(); return res.redirect(req.get('Referrer') || '/parcels'); }
      await conn.query("UPDATE parcels SET status='HUB_TRANSFER', transferred_to_hub=1, hub_transfer_reason=?, transferred_at=NOW(), transferred_by=? WHERE id=?", [reason, u.id, p.id]);
      await logActivity(conn, { userId: u.id, branchId: u.branch_id || p.to_branch_id, action: 'TRANSFER_TO_HUB', entityType: 'PARCEL', entityId: p.id, details: `${p.lr_no} transferred to HUB: ${reason}`, ip: req.ip });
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
      const sql = isHubOrAdmin(u) ? 'SELECT * FROM parcels WHERE id=? FOR UPDATE' : 'SELECT * FROM parcels WHERE id=? AND from_branch_id=? FOR UPDATE';
      const params = isHubOrAdmin(u) ? [req.params.id] : [req.params.id, u.branch_id];
      const [[p]] = await conn.query(sql, params);
      if (!p || p.status === 'CANCELLED' || (p.status === 'DELIVERED' && !isHubOrAdmin(u))) { await conn.rollback(); return res.redirect(req.get('Referrer') || '/parcels'); }
      await cancelParcelLedger(conn, p, u, reason);
      await logActivity(conn, { userId: u.id, branchId: u.branch_id || p.from_branch_id, action: 'CANCEL_PARCEL', entityType: 'PARCEL', entityId: p.id, details: `${p.lr_no} cancelled: ${reason}`, ip: req.ip });
      await conn.commit();
      res.redirect(req.get('Referrer') || '/parcels');
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }));
}

module.exports = { registerParcelRoutes };
