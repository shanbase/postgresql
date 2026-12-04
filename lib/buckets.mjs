// Lightweight bucket/object storage on top of the managed PostgreSQL
// instance. One Node process, one disk, one backup story (pg_dump covers
// blobs). Blobs live in the `objects.data` bytea column; bucket metadata in
// `buckets`. The HTTP API is deliberately tiny — it exists so non-Postgres
// clients (e.g. the Veyra API) can put/get/delete objects without holding
// database credentials.
//
// Security model:
//   - The API requires a bearer token (BUCKET_TOKEN) completely separate
//     from PG_PASSWORD. If unset, a random token is generated on first boot
//     and persisted to .pg-credentials.
//   - The store itself connects to Postgres as a dedicated least-privilege
//     role (BUCKET_DB_USER / BUCKET_DB_PASSWORD), not the superuser.
//   - Buckets are private by default; `public: true` allows unauthenticated
//     GET/list. Writes always require the token.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const MAX_KEY_LEN = 1024;

function sqlLiteral(s) {
  return `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

// ── Credential persistence ───────────────────────────────────────────────────
// .pg-credentials already holds PG_SUPERUSER/PG_PASSWORD. We merge bucket
// secrets into the same file (mode 0600) so generated values survive restarts.

function credFilePath(cfg) {
  return path.join(cfg.root, '.pg-credentials');
}

function persistSecret(cfg, key, value) {
  const file = credFilePath(cfg);
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch { /* first boot */ }
  const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
  const entry = `${key}=${value}`;
  if (idx >= 0) lines[idx] = entry;
  else lines.push(entry);
  try {
    fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  } catch (err) {
    // Non-fatal: the values still work for this process lifetime.
  }
  return file;
}

function readPersistedSecret(cfg, key) {
  try {
    const text = fs.readFileSync(credFilePath(cfg), 'utf8');
    const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

/**
 * Resolve API token + DB password. Generated values are written back to
 * .pg-credentials so restarts keep working. Returns { token, dbPassword }.
 */
export function resolveBucketSecrets(cfg, log) {
  let token = cfg.bucketToken;
  let dbPassword = cfg.bucketDbPassword;
  const generated = [];

  if (!token) {
    token = readPersistedSecret(cfg, 'BUCKET_TOKEN') || crypto.randomBytes(24).toString('base64url');
    persistSecret(cfg, 'BUCKET_TOKEN', token);
    generated.push('BUCKET_TOKEN');
  }
  if (!dbPassword) {
    dbPassword = readPersistedSecret(cfg, 'BUCKET_DB_PASSWORD') || crypto.randomBytes(24).toString('base64url');
    persistSecret(cfg, 'BUCKET_DB_PASSWORD', dbPassword);
    generated.push('BUCKET_DB_PASSWORD');
  }
  if (generated.length) {
    log.warn('buckets', `${generated.join(', ')} was empty — generated and saved to .pg-credentials`);
    log.warn('buckets', `  token: ${token}`);
  }
  return { token, dbPassword };
}

// ── Database bootstrap ───────────────────────────────────────────────────────

const SCHEMA = `
CREATE TABLE IF NOT EXISTS buckets (
  name       text PRIMARY KEY,
  public     boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS objects (
  bucket       text NOT NULL REFERENCES buckets(name) ON DELETE CASCADE,
  key          text NOT NULL,
  data         bytea NOT NULL,
  content_type text,
  size         bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, key)
);
CREATE INDEX IF NOT EXISTS objects_bucket_key_prefix
  ON objects (bucket, key text_pattern_ops);
`;

async function adminQuery(cfg, pg, superPassword, sql, database = 'postgres', params) {
  const { Client } = await import('pg');
  const client = new Client({
    host: '127.0.0.1',
    port: cfg.port,
    user: cfg.superuser,
    password: superPassword,
    database,
    ssl: cfg.ssl === 'on' ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 10000,
  });
  try {
    await client.connect();
    return await client.query(sql, params);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Create the dedicated role + database (idempotent) and the bucket schema.
 * Returns a connected pg Pool scoped to the bucket database.
 */
export async function ensureBucketStore(cfg, pg, superPassword, secrets, log) {
  const dbName = cfg.bucketDatabase;
  const dbUser = cfg.bucketDbUser;

  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(dbName)) {
    throw new Error(`BUCKET_DATABASE has unsafe characters: "${dbName}"`);
  }
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(dbUser)) {
    throw new Error(`BUCKET_DB_USER has unsafe characters: "${dbUser}"`);
  }

  // Names are regex-validated above, so double-quoting them as identifiers is safe.
  const roleId = `"${dbUser}"`;
  const dbId = `"${dbName}"`;

  // Role: create or sync password so env changes take effect on restart.
  const roleRow = await adminQuery(cfg, pg, superPassword,
    'SELECT 1 FROM pg_roles WHERE rolname = $1', 'postgres', [dbUser]);
  if (roleRow.rowCount === 0) {
    await adminQuery(cfg, pg, superPassword,
      `CREATE ROLE ${roleId} LOGIN PASSWORD ${sqlLiteral(secrets.dbPassword)}`);
    log.info('buckets', `created role "${dbUser}"`);
  } else {
    await adminQuery(cfg, pg, superPassword,
      `ALTER ROLE ${roleId} WITH LOGIN PASSWORD ${sqlLiteral(secrets.dbPassword)}`);
  }

  // Database owned by the bucket role.
  const dbRow = await adminQuery(cfg, pg, superPassword,
    'SELECT 1 FROM pg_database WHERE datname = $1', 'postgres', [dbName]);
  if (dbRow.rowCount === 0) {
    await adminQuery(cfg, pg, superPassword,
      `CREATE DATABASE ${dbId} OWNER ${roleId}`);
    log.info('buckets', `created database "${dbName}" owned by "${dbUser}"`);
  }

  // Schema inside the bucket database, connected as the bucket role itself
  // (proves the grants work and keeps superuser out of the data path).
  const { Pool } = await import('pg');
  const pool = new Pool({
    host: '127.0.0.1',
    port: cfg.port,
    user: dbUser,
    password: secrets.dbPassword,
    database: dbName,
    ssl: cfg.ssl === 'on' ? { rejectUnauthorized: false } : false,
    max: 10,
    connectionTimeoutMillis: 10000,
  });
  try {
    await pool.query(SCHEMA);
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
  log.info('buckets', `schema ready in "${dbName}" (role "${dbUser}")`);
  return pool;
}

// ── HTTP API ─────────────────────────────────────────────────────────────────

function sendJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function tokenFrom(req, url) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const header = req.headers['x-bucket-token'];
  if (header) return String(header).trim();
  return url.searchParams.get('token') || '';
}

function tokenOk(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function validBucketName(name) {
  return BUCKET_NAME_RE.test(name);
}

function validKey(key) {
  return key.length > 0 && key.length <= MAX_KEY_LEN && !/[\x00-\x1f]/.test(key);
}

/** Parse /b/:bucket/:key... — key may contain slashes. Returns [bucket, key]. */
function parseObjectPath(pathname) {
  if (!pathname.startsWith('/b/')) return null;
  const rest = pathname.slice(3);
  const slash = rest.indexOf('/');
  if (slash < 0) return [rest, ''];
  return [rest.slice(0, slash), rest.slice(slash + 1)];
}

function parseBucketPath(pathname) {
  if (!pathname.startsWith('/buckets/')) return null;
  const name = pathname.slice('/buckets/'.length);
  return name && !name.includes('/') ? name : null;
}

/**
 * Start the bucket HTTP server. `store` is the pg Pool from ensureBucketStore.
 * Returns { server, close } — close() shuts down HTTP and drains the pool.
 */
export function startBucketServer(cfg, store, token, log) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    const method = req.method || 'GET';

    try {
      if (pathname === '/healthz') {
        const r = await store.query('SELECT (SELECT count(*) FROM buckets) AS buckets, (SELECT count(*) FROM objects) AS objects');
        sendJson(res, 200, { status: 'ok', buckets: Number(r.rows[0].buckets), objects: Number(r.rows[0].objects) });
        return;
      }

      // ── Bucket admin (always token-gated) ──────────────────────────────
      if (pathname === '/buckets' && method === 'GET') {
        if (!tokenOk(tokenFrom(req, url), token)) return sendJson(res, 401, { error: 'unauthorized' });
        const r = await store.query('SELECT name, public, created_at FROM buckets ORDER BY name');
        return sendJson(res, 200, { buckets: r.rows });
      }
      if (pathname === '/buckets' && method === 'PUT') {
        if (!tokenOk(tokenFrom(req, url), token)) return sendJson(res, 401, { error: 'unauthorized' });
        const raw = await readBody(req, 64 * 1024).catch(() => Buffer.alloc(0));
        let body = {};
        try { body = JSON.parse(raw.toString('utf8') || '{}') || {}; } catch { /* empty body ok */ }
        const name = String(body.name || '');
        const isPublic = Boolean(body.public);
        if (!validBucketName(name)) return sendJson(res, 400, { error: 'invalid bucket name' });
        await store.query(
          `INSERT INTO buckets (name, public) VALUES ($1, $2)
           ON CONFLICT (name) DO UPDATE SET public = EXCLUDED.public`,
          [name, isPublic],
        );
        return sendJson(res, 200, { ok: true, bucket: name, public: isPublic });
      }
      const bucketName = parseBucketPath(pathname);
      if (bucketName !== null) {
        if (!validBucketName(bucketName)) return sendJson(res, 400, { error: 'invalid bucket name' });
        if (method === 'DELETE') {
          if (!tokenOk(tokenFrom(req, url), token)) return sendJson(res, 401, { error: 'unauthorized' });
          const r = await store.query('DELETE FROM buckets WHERE name = $1', [bucketName]);
          return sendJson(res, r.rowCount ? 200 : 404, r.rowCount ? { ok: true } : { error: 'not found' });
        }
      }

      // ── Object routes ─────────────────────────────────────────────────
      const parsed = parseObjectPath(pathname);
      if (parsed) {
        const [bucket, rawKey] = parsed;
        if (!validBucketName(bucket)) return sendJson(res, 400, { error: 'invalid bucket name' });

        // Resolve bucket + public flag once.
        const b = await store.query('SELECT name, public FROM buckets WHERE name = $1', [bucket]);
        if (b.rowCount === 0) return sendJson(res, 404, { error: 'bucket not found' });
        const isPublic = b.rows[0].public;
        const authed = tokenOk(tokenFrom(req, url), token);

        // List objects: GET /b/:bucket (empty key) — public buckets allow it.
        if (method === 'GET' && rawKey === '') {
          if (!isPublic && !authed) return sendJson(res, 401, { error: 'unauthorized' });
          const prefix = url.searchParams.get('prefix') || '';
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 1000, 1), 10000);
          const r = await store.query(
            `SELECT key, content_type, size, updated_at FROM objects
             WHERE bucket = $1 AND key LIKE $2 || '%' ORDER BY key LIMIT $3`,
            [bucket, prefix.replace(/[%_\\]/g, (c) => `\\${c}`), limit],
          );
          return sendJson(res, 200, { bucket, objects: r.rows });
        }

        if (!validKey(rawKey)) return sendJson(res, 400, { error: 'invalid key' });

        if (method === 'PUT') {
          if (!authed) return sendJson(res, 401, { error: 'unauthorized' });
          const data = await readBody(req, cfg.bucketMaxBytes);
          const contentType = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 255);
          await store.query(
            `INSERT INTO objects (bucket, key, data, content_type, size, updated_at)
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (bucket, key) DO UPDATE
               SET data = EXCLUDED.data, content_type = EXCLUDED.content_type,
                   size = EXCLUDED.size, updated_at = now()`,
            [bucket, rawKey, data, contentType, data.length],
          );
          return sendJson(res, 200, { ok: true, bucket, key: rawKey, size: data.length });
        }

        if (method === 'GET' || method === 'HEAD') {
          if (!isPublic && !authed) return sendJson(res, 401, { error: 'unauthorized' });
          const r = await store.query(
            'SELECT data, content_type, size FROM objects WHERE bucket = $1 AND key = $2',
            [bucket, rawKey],
          );
          if (r.rowCount === 0) return sendJson(res, 404, { error: 'not found' });
          const row = r.rows[0];
          const body = row.data instanceof Buffer ? row.data : Buffer.from(row.data);
          res.writeHead(200, {
            'content-type': row.content_type || 'application/octet-stream',
            'content-length': body.length,
            'cache-control': isPublic ? 'public, max-age=31536000, immutable' : 'private, no-store',
            'etag': `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 32)}"`,
          });
          if (method === 'HEAD') return res.end();
          return res.end(body);
        }

        if (method === 'DELETE') {
          if (!authed) return sendJson(res, 401, { error: 'unauthorized' });
          const r = await store.query('DELETE FROM objects WHERE bucket = $1 AND key = $2', [bucket, rawKey]);
          return sendJson(res, r.rowCount ? 200 : 404, r.rowCount ? { ok: true } : { error: 'not found' });
        }

        return sendJson(res, 405, { error: 'method not allowed' });
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) log.error('buckets', `${method} ${pathname}: ${err.message}`);
      sendJson(res, status, { error: status === 413 ? 'payload too large' : 'internal error' });
    }
  });

  server.listen(cfg.bucketPort, '0.0.0.0', () => {
    log.info('buckets', `object API listening on http://0.0.0.0:${cfg.bucketPort} (max object ${Math.round(cfg.bucketMaxBytes / 1048576)}MB)`);
  });
  server.on('error', (err) => log.error('buckets', `server error: ${err.message}`));
  return {
    server,
    close: () => {
      server.close();
      store.end().catch(() => {});
    },
  };
}
