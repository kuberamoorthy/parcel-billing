const fs = require('fs');

/**
 * Resolves TLS/SSL options for mysql2 (e.g. DigitalOcean Managed MySQL with custom port).
 * @param {URL|null} parsedUrl
 * @returns {Record<string, unknown>|undefined}
 */
function resolveSslConfig(parsedUrl) {
  const urlMode = parsedUrl
    ? String(parsedUrl.searchParams.get('ssl-mode') || parsedUrl.searchParams.get('sslmode') || parsedUrl.searchParams.get('ssl') || '').trim().toLowerCase()
    : '';
  const raw = String(process.env.DB_SSL ?? urlMode ?? '').trim().toLowerCase();
  if (!raw || ['0', 'false', 'off', 'no', 'disable', 'disabled'].includes(raw)) return undefined;

  const caRaw = String(process.env.DB_SSL_CA || '').trim();
  let ca;
  if (caRaw) {
    ca = caRaw.includes('-----BEGIN') ? caRaw.replace(/\\n/g, '\n') : (fs.existsSync(caRaw) ? fs.readFileSync(caRaw, 'utf8') : undefined);
  }

  const strictMode = ['strict', 'verify', 'verify-ca', 'verify-full', 'verify_ca', 'verify_identity'].includes(raw);
  const rejectUnauthorized = strictMode
    ? true
    : (ca ? process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' : process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true');

  return ca ? { ca, rejectUnauthorized } : { rejectUnauthorized };
}

/**
 * Builds a mysql2 connection configuration from DB_* or Railway / DigitalOcean variables.
 * @param {{ includeDatabase?: boolean }} [options]
 * @returns {Record<string, unknown>}
 */
function getDbConfig({ includeDatabase = true } = {}) {
  const urlStr = !process.env.DB_HOST && !process.env.MYSQLHOST
    ? (process.env.MYSQL_PUBLIC_URL || process.env.MYSQL_URL || process.env.DATABASE_URL)
    : '';

  let parsed = null;
  let base;
  if (urlStr) {
    parsed = new URL(urlStr);
    base = {
      host: parsed.hostname,
      port: Number(parsed.port || 3306),
      user: decodeURIComponent(parsed.username || 'root'),
      password: decodeURIComponent(parsed.password || ''),
      database: parsed.pathname.replace(/^\//, '') || 'railway',
    };
  } else {
    base = {
      host: process.env.DB_HOST || process.env.MYSQLHOST || 'localhost',
      port: Number(process.env.DB_PORT || process.env.MYSQLPORT || 3306),
      user: process.env.DB_USER || process.env.MYSQLUSER || 'root',
      password: process.env.DB_PASSWORD ?? process.env.MYSQLPASSWORD ?? '',
      database: process.env.DB_NAME || process.env.MYSQLDATABASE || 'parcel_billing',
    };
  }

  const ssl = resolveSslConfig(parsed);
  if (ssl) base.ssl = ssl;

  if (!includeDatabase) {
    const { database, ...connConfig } = base;
    return { ...connConfig, targetDatabase: database };
  }
  return base;
}

module.exports = { getDbConfig };
