// Creates/migrates the database, tables, branches (Kumbakonam + Pondicherry Main HUB) and starting users (including Admin).
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const { getDbConfig } = require('./db');

const BRANCHES = [
  { code: 'KMB', name: 'Kumbakonam', is_hub: 0 },
  { code: 'PDY', name: 'Pondicherry', is_hub: 1 },
];

const USERS = [
  { username: 'kumbakonam', password: 'Kmb@2026', full_name: 'Kumbakonam Manager', branch: 'KMB', role: 'manager' },
  { username: 'pondicherry', password: 'Pdy@2026', full_name: 'Pondicherry Hub Manager', branch: 'PDY', role: 'hub' },
  { username: 'admin', password: 'Admin@2026', full_name: 'System Administrator', branch: null, role: 'admin' },
];

async function ensureColumn(conn, dbName, tableName, colName, alterSql) {
  const [[row]] = await conn.query(
    `SELECT COUNT(*) AS count FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [dbName, tableName, colName]
  );
  if (row.count === 0) {
    await conn.query(alterSql);
  }
}

(async () => {
  const { targetDatabase, ...connConfig } = getDbConfig({ includeDatabase: false });
  if (!/^[a-zA-Z0-9_-]+$/.test(targetDatabase)) {
    throw new Error('Invalid database name: ' + targetDatabase);
  }
  const conn = await mysql.createConnection({
    ...connConfig,
    multipleStatements: true,
  });
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${targetDatabase}\` CHARACTER SET utf8mb4`);
  } catch (err) {
    if (err.code !== 'ER_DBACCESS_DENIED_ERROR' && err.code !== 'ER_SPECIFIC_ACCESS_DENIED_ERROR') throw err;
  }
  await conn.query(`USE \`${targetDatabase}\``);
  await conn.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

  // Upgrade existing tables idempotently
  await ensureColumn(conn, targetDatabase, 'branches', 'is_hub', 'ALTER TABLE branches ADD COLUMN is_hub TINYINT(1) NOT NULL DEFAULT 0 AFTER name');
  await ensureColumn(conn, targetDatabase, 'branches', 'hub_branch_id', 'ALTER TABLE branches ADD COLUMN hub_branch_id INT NULL AFTER is_hub');
  await ensureColumn(conn, targetDatabase, 'branches', 'phone', 'ALTER TABLE branches ADD COLUMN phone VARCHAR(25) NULL AFTER hub_branch_id');
  await ensureColumn(conn, targetDatabase, 'branches', 'address', 'ALTER TABLE branches ADD COLUMN address VARCHAR(255) NULL AFTER phone');

  const defaultSettings = [
    ['chg_loading_on', '1'],
    ['chg_loading_pct', '7'],
    ['chg_unloading_on', '1'],
    ['chg_unloading_pct', '5'],
    ['chg_handling_on', '0'],
    ['chg_handling_pct', '20'],
    ['chg_document_on', '1'],
    ['chg_document_amount', '50'],
    ['chg_risk_on', '1'],
    ['chg_risk_pct', String(process.env.RISK_PERCENT || 0.05)],
    ['chg_oda_on', '1'],
    ['chg_oda_pct', '0'],
    ['chg_door_pickup_on', '1'],
    ['chg_door_delivery_on', '1'],
    ['chg_door_delivery_pct', '0'],
    ['chg_gst_pct', String(process.env.GST_PERCENT || 0)],
  ];
  for (const [k, v] of defaultSettings) {
    await conn.query('INSERT IGNORE INTO settings (skey, svalue) VALUES (?, ?)', [k, v]);
  }
  await conn.query('ALTER TABLE users MODIFY COLUMN branch_id INT NULL');
  await conn.query("ALTER TABLE users MODIFY COLUMN role ENUM('admin','hub','manager','staff') NOT NULL DEFAULT 'manager'");
  await ensureColumn(conn, targetDatabase, 'users', 'last_login_at', 'ALTER TABLE users ADD COLUMN last_login_at DATETIME NULL AFTER is_active');

  await conn.query("ALTER TABLE parcels MODIFY COLUMN status ENUM('BOOKED','IN_TRANSIT','RECEIVED','HUB_TRANSFER','DELIVERED','CANCELLED') NOT NULL DEFAULT 'BOOKED'");
  await ensureColumn(conn, targetDatabase, 'parcels', 'delivery_mode', "ALTER TABLE parcels ADD COLUMN delivery_mode ENUM('GODOWN','DOOR') NOT NULL DEFAULT 'GODOWN' AFTER payment_type");
  await ensureColumn(conn, targetDatabase, 'parcels', 'trip_id', 'ALTER TABLE parcels ADD COLUMN trip_id INT NULL, ADD INDEX idx_trip (trip_id)');
  await ensureColumn(conn, targetDatabase, 'parcels', 'transferred_to_hub', 'ALTER TABLE parcels ADD COLUMN transferred_to_hub TINYINT(1) NOT NULL DEFAULT 0');
  await ensureColumn(conn, targetDatabase, 'parcels', 'hub_transfer_reason', 'ALTER TABLE parcels ADD COLUMN hub_transfer_reason VARCHAR(255) NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'transferred_at', 'ALTER TABLE parcels ADD COLUMN transferred_at DATETIME NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'transferred_by', 'ALTER TABLE parcels ADD COLUMN transferred_by INT NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'unloading_at_delivery', 'ALTER TABLE parcels ADD COLUMN unloading_at_delivery TINYINT(1) NOT NULL DEFAULT 0');
  await ensureColumn(conn, targetDatabase, 'parcels', 'invoice_amount', 'ALTER TABLE parcels ADD COLUMN invoice_amount DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER invoice_no');
  await ensureColumn(conn, targetDatabase, 'parcels', 'invoice_details', 'ALTER TABLE parcels ADD COLUMN invoice_details VARCHAR(255) NULL AFTER invoice_amount');
  await ensureColumn(conn, targetDatabase, 'parcels', 'demurrage', 'ALTER TABLE parcels ADD COLUMN demurrage DECIMAL(10,2) NOT NULL DEFAULT 0');
  await ensureColumn(conn, targetDatabase, 'parcels', 'cancelled_at', 'ALTER TABLE parcels ADD COLUMN cancelled_at DATETIME NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'cancelled_by', 'ALTER TABLE parcels ADD COLUMN cancelled_by INT NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'cancel_reason', 'ALTER TABLE parcels ADD COLUMN cancel_reason VARCHAR(255) NULL');

  await ensureColumn(conn, targetDatabase, 'parcels', 'receive_vehicle_no', 'ALTER TABLE parcels ADD COLUMN receive_vehicle_no VARCHAR(30) NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'received_at', 'ALTER TABLE parcels ADD COLUMN received_at DATETIME NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'received_by', 'ALTER TABLE parcels ADD COLUMN received_by INT NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'delivery_phone', 'ALTER TABLE parcels ADD COLUMN delivery_phone VARCHAR(20) NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'delivery_date', 'ALTER TABLE parcels ADD COLUMN delivery_date DATE NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'delivery_verified', 'ALTER TABLE parcels ADD COLUMN delivery_verified TINYINT(1) NOT NULL DEFAULT 0');
  await ensureColumn(conn, targetDatabase, 'parcels', 'delivery_verified_by', 'ALTER TABLE parcels ADD COLUMN delivery_verified_by INT NULL');
  await ensureColumn(conn, targetDatabase, 'parcels', 'delivery_verified_at', 'ALTER TABLE parcels ADD COLUMN delivery_verified_at DATETIME NULL');

  await conn.query(
    `ALTER TABLE ledger_entries MODIFY COLUMN category ENUM(
      'BOOKING_PAID','BOOKING_PAID_CANCEL',
      'BOOKING_PAID_UNLOADING_OUT','BOOKING_PAID_UNLOADING_CANCEL',
      'BOOKING_COMMISSION','BOOKING_COMMISSION_CANCEL',
      'BOOKING_LOADING','BOOKING_LOADING_CANCEL',
      'BOOKING_PICKUP','BOOKING_PICKUP_CANCEL',
      'DELIVERY_TOPAY','DELIVERY_TOPAY_CANCEL',
      'DELIVERY_PAID_UNLOADING_IN','DELIVERY_PAID_UNLOADING_CANCEL',
      'DELIVERY_COMMISSION','DELIVERY_COMMISSION_CANCEL',
      'DELIVERY_UNLOADING','DELIVERY_UNLOADING_CANCEL',
      'DELIVERY_DEMURRAGE',
      'DELIVERY_ODA','DELIVERY_ODA_CANCEL',
      'DELIVERY_CHARGE','DELIVERY_CHARGE_CANCEL',
      'HEAD_OFFICE','EXPENSE','TDS'
    ) NOT NULL`
  );
  await ensureColumn(conn, targetDatabase, 'ledger_entries', 'user_id', 'ALTER TABLE ledger_entries ADD COLUMN user_id INT NULL AFTER branch_id');

  // Migrate legacy Thanjavur (TNJ) branch & user to Pondicherry (PDY) Main HUB if present
  const [[tnj]] = await conn.query("SELECT id FROM branches WHERE code = 'TNJ'");
  const [[pdyExisting]] = await conn.query("SELECT id FROM branches WHERE code = 'PDY'");
  if (tnj && !pdyExisting) {
    await conn.query("UPDATE branches SET code = 'PDY', name = 'Pondicherry', is_hub = 1 WHERE id = ?", [tnj.id]);
  }
  for (const b of BRANCHES) {
    await conn.query('INSERT IGNORE INTO branches (code, name, is_hub) VALUES (?, ?, ?)', [b.code, b.name, b.is_hub]);
  }
  await conn.query("UPDATE branches SET is_hub = IF(code = 'PDY', 1, 0)");

  const [[pdyBranch]] = await conn.query("SELECT id FROM branches WHERE code = 'PDY'");
  if (pdyBranch) {
    await conn.query('UPDATE branches SET hub_branch_id = ? WHERE is_hub = 0 AND hub_branch_id IS NULL', [pdyBranch.id]);
    await conn.query('UPDATE branches SET hub_branch_id = NULL WHERE is_hub = 1');
  }
  const [[legacyTnjUser]] = await conn.query("SELECT id FROM users WHERE username = 'thanjavur'");
  const [[pdyUser]] = await conn.query("SELECT id FROM users WHERE username = 'pondicherry'");
  if (legacyTnjUser && !pdyUser && pdyBranch) {
    const pdyHash = await bcrypt.hash('Pdy@2026', 10);
    await conn.query(
      "UPDATE users SET username = 'pondicherry', password_hash = ?, full_name = 'Pondicherry Hub Manager', branch_id = ?, role = 'hub' WHERE id = ?",
      [pdyHash, pdyBranch.id, legacyTnjUser.id]
    );
  }

  for (const u of USERS) {
    let branchId = null;
    if (u.branch) {
      const [[br]] = await conn.query('SELECT id FROM branches WHERE code = ?', [u.branch]);
      if (!br) continue;
      branchId = br.id;
    }
    const hash = await bcrypt.hash(u.password, 10);
    await conn.query(
      'INSERT IGNORE INTO users (username, password_hash, full_name, branch_id, role) VALUES (?, ?, ?, ?, ?)',
      [u.username, hash, u.full_name, branchId, u.role]
    );
  }

  console.log('Setup finished. Database: ' + targetDatabase);
  await conn.end();
})().catch(e => { console.error('Setup failed:', e.message); process.exit(1); });
