// Central configuration loader. Reads .env (Node 22 loadEnvFile) then process.env.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function tryLoadDotEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    console.warn(`[config] could not parse .env: ${err.message}`);
  }
}

const str = (v, dflt = '') => {
  const s = String(v ?? '').trim();
  return s === '' ? dflt : s;
};

const int = (v, dflt, { min = 0, max = 65535 } = {}) => {
  const n = Number.parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(n, min), max);
};

const bool = (v, dflt = false) => {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(s);
};

// Postgres severity names, lowest → highest. Used for PG_LOG_LEVEL filtering.
export const PG_SEVERITIES = [
  'debug5', 'debug4', 'debug3', 'debug2', 'debug1',
  'log', 'notice', 'warning', 'error', 'fatal', 'panic',
];

// Postgres memory values: digits optionally followed by kB/MB/GB/TB (case-insensitive).
const MEM_RE = /^\d+(\.\d+)?\s*(kB|MB|GB|TB|B)?$/i;
function mem(v, dflt) {
  const s = str(v);
  if (s === '') return dflt;
  if (!MEM_RE.test(s)) {
    console.warn(`[config] invalid memory value "${s}", using default ${dflt}`);
    return dflt;
  }
  return s.replace(/\s+/g, '').toUpperCase();
}

const resolvePath = (v) => {
  const s = str(v);
  return s ? path.resolve(ROOT, s) : '';
};

export function loadConfig() {
  tryLoadDotEnv();

  const dataDir = path.resolve(ROOT, str(process.env.PG_DATA, './data'));
  const ssl = str(process.env.PG_SSL, 'off').toLowerCase();
  if (!['on', 'off'].includes(ssl)) {
    console.warn(`[config] PG_SSL must be "on" or "off" (got "${ssl}"); defaulting to off`);
  }

  return {
    root: ROOT,
    port: int(process.env.PG_PORT, 25204, { min: 1, max: 65535 }),
    superuser: str(process.env.PG_SUPERUSER, 'postgres'),
    password: str(process.env.PG_PASSWORD),
    databases: str(process.env.PG_DATABASE, 'postgres')
      .split(',').map((s) => s.trim()).filter(Boolean),
    listen: str(process.env.PG_LISTEN, '*'),
    allowedCidrs: str(process.env.PG_ALLOWED_CIDRS, '0.0.0.0/0,::/0')
      .split(',').map((s) => s.trim()).filter(Boolean),
    socketDir: str(process.env.PG_SOCKET_DIR, '/tmp'),
    ssl: ssl === 'on' ? 'on' : 'off',
    sslCn: str(process.env.PG_SSL_CN),
    sslDays: int(process.env.PG_SSL_DAYS, 825, { min: 1, max: 36500 }),
    sslMinVersion: str(process.env.PG_SSL_MIN_VERSION, 'TLSv1.2'),
    sslCertFile: resolvePath(process.env.PG_SSL_CERT_FILE),
    sslKeyFile: resolvePath(process.env.PG_SSL_KEY_FILE),
    sharedBuffers: mem(process.env.PG_SHARED_BUFFERS, '128MB'),
    effectiveCacheSize: mem(process.env.PG_EFFECTIVE_CACHE_SIZE, '512MB'),
    workMem: mem(process.env.PG_WORK_MEM, '4MB'),
    maintenanceWorkMem: mem(process.env.PG_MAINTENANCE_WORK_MEM, '64MB'),
    maxConnections: int(process.env.PG_MAX_CONNECTIONS, 100, { min: 1, max: 10000 }),
    maxWalSize: mem(process.env.PG_MAX_WAL_SIZE, '1GB'),
    dataDir,
    binDir: str(process.env.PG_BIN),
    versionPin: str(process.env.PG_VERSION),
    installMode: str(process.env.PG_INSTALL, 'auto').toLowerCase(),
    osUser: str(process.env.PG_OS_USER, process.getuid?.() === 0 ? 'postgres' : (process.env.USER || process.env.USERNAME || 'postgres')),
    healthPort: int(process.env.HEALTH_PORT, 0, { min: 0, max: 65535 }),
    sslmode: str(process.env.PG_SSLMODE, 'prefer'),

    // ── Bucket storage API ──────────────────────────────────────────────
    // S3-lite object store served by this same process, backed by the
    // BUCKET_DATABASE database. Disabled when BUCKET_PORT is 0/empty.
    bucketPort: int(process.env.BUCKET_PORT, 0, { min: 0, max: 65535 }),
    bucketToken: str(process.env.BUCKET_TOKEN),
    bucketDatabase: str(process.env.BUCKET_DATABASE, 'veyra'),
    bucketDbUser: str(process.env.BUCKET_DB_USER, 'veyra_buckets'),
    bucketDbPassword: str(process.env.BUCKET_DB_PASSWORD),
    bucketMaxBytes: int(process.env.BUCKET_MAX_BYTES, 25 * 1024 * 1024, { min: 1024, max: 1024 * 1024 * 1024 }),
    // Directory holding object files (<bucket>/<key>). Relative to the repo
    // root unless absolute. (default: ./storage)
    bucketDir: resolvePath(process.env.BUCKET_DIR || './storage'),

    // ── Altare Tunnel sidecar (optional) ─────────────────────────────────
    // When ALTR_TUNNEL_TOKEN is set, the process downloads the altr CLI
    // (once, into ./bin/) and runs `altr tunnel <port>` for each port in
    // ALTR_TUNNEL_PORT (comma-separated) so local services get stable
    // public https://…go.altare.global addresses. Quick tunnels keep their
    // address across runs and reconnect on drops.
    altareTunnelToken: str(process.env.ALTR_TUNNEL_TOKEN),
    altareTunnelPorts: str(process.env.ALTR_TUNNEL_PORT, '')
      .split(',').map((s) => int(s, 0, { min: 0, max: 65535 })).filter((p) => p > 0),

    // ── Realtime WebSocket relay (optional) ──────────────────────────────
    // Protocol-compatible with Veyra's ws-hub: fans db-change events out of
    // Redis (veyra:realtime:events) to subscribed WS clients on /ws.
    // Disabled when REALTIME_PORT is 0/empty.
    realtimePort: int(process.env.REALTIME_PORT, 0, { min: 0, max: 65535 }),
    realtimeSecret: str(process.env.REALTIME_SECRET),
    redisUrl: str(process.env.REDIS_URL),

    // ── Edge proxy (optional) ────────────────────────────────────────────
    // Single local port that routes /ws → realtime and everything else →
    // bucket API, so one Altare quick tunnel (one public hostname) can
    // front both services. 0/empty disables.
    edgePort: int(process.env.EDGE_PORT, 0, { min: 0, max: 65535 }),

    // ── Logging / observability ──────────────────────────────────────────
    // Minimum postgres severity shown on the console/file log.
    // 'log' (default) shows routine server events; 'warning' silences them.
    pgLogLevel: (() => {
      const s = str(process.env.PG_LOG_LEVEL, 'log').toLowerCase();
      if (!PG_SEVERITIES.includes(s)) {
        console.warn(`[config] PG_LOG_LEVEL must be one of ${PG_SEVERITIES.join('|')} (got "${s}"); using "log"`);
        return 'log';
      }
      return s;
    })(),
    // What to log about statements:
    //   off  — nothing
    //   slow — only statements slower than PG_SLOW_QUERY_MS (default)
    //   all  — every statement's duration (log_min_duration_statement=0)
    //   ddl  — only DDL (CREATE/ALTER/DROP) via log_statement
    //   mod  — DDL + INSERT/UPDATE/DELETE/MERGE
    queryLog: (() => {
      const s = str(process.env.PG_LOG_QUERIES, 'slow').toLowerCase();
      if (!['off', 'slow', 'all', 'ddl', 'mod'].includes(s)) {
        console.warn(`[config] PG_LOG_QUERIES must be off|slow|all|ddl|mod (got "${s}"); using "slow"`);
        return 'slow';
      }
      return s;
    })(),
    // Slow-statement threshold in milliseconds for PG_LOG_QUERIES=slow.
    // 0 disables duration logging entirely. (default: 500)
    slowQueryMs: int(process.env.PG_SLOW_QUERY_MS, 500, { min: 0, max: 86400000 }),
    logConnections: bool(process.env.PG_LOG_CONNECTIONS, true),
    // log_temp_files in kB — files at least this large get logged. (default: 10240 = 10MB)
    // 0 logs every temp file (noisy); -1 disables.
    logTempFiles: int(process.env.PG_LOG_TEMP_FILES, 10240, { min: -1, max: 1048576 }),
    // Load pg_stat_statements (sets shared_preload_libraries; CREATE EXTENSION
    // is applied automatically on first boot). (default: off)
    statStatements: bool(process.env.PG_STAT_STATEMENTS, false),

    isRoot: typeof process.getuid === 'function' && process.getuid() === 0,
    // ── Streaming replication (primary side) ─────────────────────────────
    // When PG_REPLICATION_USER is set, this node provisions a replication
    // role + physical replication slots and opens pg_hba replication
    // access, so standby nodes (PG_REPLICA_HOST on their side) can stream.
    replication: str(process.env.PG_REPLICATION_USER)
      ? {
          user: str(process.env.PG_REPLICATION_USER),
          password: str(process.env.PG_REPLICATION_PASSWORD),
          slots: str(process.env.PG_REPLICATION_SLOTS, '')
            .split(',').map((s) => s.trim()).filter(Boolean),
        }
      : null,

    // Replica mode: when PG_REPLICA_HOST is set, the data directory is seeded
    // with pg_basebackup from that primary instead of initdb, and the server
    // runs as a read-only streaming standby. Database/role bootstrap is skipped.
    replica: str(process.env.PG_REPLICA_HOST)
      ? {
          host: str(process.env.PG_REPLICA_HOST),
          port: int(process.env.PG_REPLICA_PORT, 5432, { min: 1, max: 65535 }),
          user: str(process.env.PG_REPLICA_USER, 'postgres'),
          password: str(process.env.PG_REPLICA_PASSWORD),
          slot: str(process.env.PG_REPLICA_SLOT, 'veyra_eu_slot'),
          database: str(process.env.PG_REPLICA_DB, 'postgres'),
        }
      : null,
  };
}
