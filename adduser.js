// Usage: node adduser.js <username> <password> "<Full Name>" <BranchCode>
// Example: node adduser.js ravi Ravi@123 "Ravi Kumar" KMB
require('dotenv').config();
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const { getDbConfig } = require('./db');

const [username, password, fullName, code] = process.argv.slice(2);
if (!username || !password || !fullName || !code) {
  console.log('Usage: node adduser.js <username> <password> "<Full Name>" <BranchCode>');
  process.exit(1);
}
(async () => {
  const conn = await mysql.createConnection(getDbConfig());
  const [[br]] = await conn.query('SELECT id FROM branches WHERE code = ?', [code.toUpperCase()]);
  if (!br) { console.log('Branch code not found: ' + code); process.exit(1); }
  await conn.query(
    'INSERT INTO users (username, password_hash, full_name, branch_id, role) VALUES (?, ?, ?, ?, ?)',
    [username, await bcrypt.hash(password, 10), fullName, br.id, 'staff']
  );
  console.log('User created: ' + username);
  await conn.end();
})().catch(e => { console.error(e.message); process.exit(1); });
