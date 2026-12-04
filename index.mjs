// veyra-postgres — self-contained PostgreSQL bootstrapper for generic
// Node.js 22 hosts (e.g. Altare). Installs Postgres if missing, generates
// SSL certs, writes hardened config, supervises the server, logs everything.
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from './lib/config.mjs';
import { createLogger } from './lib/logger.mjs';
import { ensurePostgres } from './lib/install.mjs';
import { prepareDatabase } from './lib/setup.mjs';
import { PostgresSupervisor } from './lib/postgres.mjs';
import { prepareNativeLibs } from './lib/nativeLibs.mjs';
import { startHealthServer } from './lib/health.mjs';
import { resolveBucketSecrets, ensureBucketStore, startBucketServer, readPersistedSecret, writeCredentialsFile } from './lib/buckets.mjs';
import { startTunnelSidecar } from './lib/tunnel.mjs';
import { startRealtimeServer } from './lib/realtime.mjs';
import { startEdgeProxy } from './lib/edgeproxy.mjs';

const cfg = loadConfig();
const log = createLogger({ level: process.env.LOG_LEVEL || 'info', logDir: path.join(cfg.root, 'logs') });

function banner() {
  log.info('boot', '════════════════════════════════════════════════════════════');
  log.info('boot', '  veyra-postgres — self-contained PostgreSQL supervisor');
  log.info('boot', '════════════════════════════════════════════════════════════');
  log.info('config', `port=${cfg.port} user=${cfg.superuser} db(s)=${cfg.databases.join(',')}`);
  log.info('config', `listen=${cfg.listen} ssl=${cfg.ssl} allowed=${cfg.allowedCidrs.join(',')}`);
  log.info('config', `data=${cfg.dataDir} shared_buffers=${cfg.sharedBuffers} work_mem=${cfg.workMem} max_connections=${cfg.maxConnections}`);
  log.info('config', `logging: queries=${cfg.queryLog} slow>${cfg.slowQueryMs}ms conns=${cfg.logConnections} level=${cfg.pgLogLevel} stat_statements=${cfg.statStatements}`);
  log.info('config', `health_port=${cfg.healthPort || 'disabled'}`);
}

/** Credential entries for .pg-credentials — rewritten every boot. */
function credentialEntries(password, bucketSecrets, replPassword) {
  const entries = [
    ['PG_SUPERUSER', cfg.superuser],
    ['PG_PASSWORD', password],
    ['PG_PORT', String(cfg.port)],
    ['PG_DATABASE', cfg.databases.join(',')],
  ];
  if (bucketSecrets) {
    entries.push(
      ['BUCKET_PORT', String(cfg.bucketPort)],
      ['BUCKET_TOKEN', bucketSecrets.token],
      ['BUCKET_DB_USER', cfg.bucketDbUser],
      ['BUCKET_DB_PASSWORD', bucketSecrets.dbPassword],
      ['BUCKET_DATABASE', cfg.bucketDatabase],
    );
  }
  if (cfg.replication && replPassword) {
    entries.push(
      ['PG_REPLICATION_USER', cfg.replication.user],
      ['PG_REPLICATION_PASSWORD', replPassword],
      ['PG_REPLICATION_SLOTS', cfg.replication.slots.join(',')],
    );
  }
  return entries;
}

/** Ensure a password exists; reuse the persisted one, else generate. */
function resolvePassword() {
  if (cfg.password) return { password: cfg.password, generated: false };
  // Reuse the password persisted on a previous boot — the database was
  // initialized with it, so generating a fresh one breaks admin auth.
  const persisted = readPersistedSecret(cfg, 'PG_PASSWORD');
  if (persisted) return { password: persisted, generated: false, reused: true };
  return { password: crypto.randomBytes(24).toString('base64url'), generated: true };
}

async function main() {
  banner();

  const { password, generated } = resolvePassword();
  // Replication password: env wins, then persisted, else generate once.
  let replPassword = null;
  if (cfg.replication) {
    if (cfg.replication.password) {
      replPassword = cfg.replication.password;
    } else {
      replPassword = readPersistedSecret(cfg, 'PG_REPLICATION_PASSWORD')
        || crypto.randomBytes(24).toString('base64url');
      log.warn('auth', `PG_REPLICATION_PASSWORD was empty — using ${readPersistedSecret(cfg, 'PG_REPLICATION_PASSWORD') ? 'persisted' : 'generated'} value (set it in .env to choose your own)`);
    }
  }
  const credFile = path.join(cfg.root, '.pg-credentials');
  // Persist PG credentials immediately so a crash during initdb can't lose
  // a generated password; rewritten again below once bucket secrets resolve.
  writeCredentialsFile(cfg, credentialEntries(password, null, replPassword));
  if (generated) {
    log.warn('auth', 'PG_PASSWORD was empty — generated a random superuser password:');
    log.warn('auth', `  password: ${password}`);
    log.warn('auth', `  saved to: ${credFile}  — set PG_PASSWORD in .env to choose your own`);
  }

  const pg = await ensurePostgres(cfg, log);
  pg.libDir = prepareNativeLibs(pg.binDir, log);
  await prepareDatabase(cfg, pg, password, log);

  const supervisor = new PostgresSupervisor(cfg, pg, log);
  const health = startHealthServer(cfg, pg, supervisor, log);

  // Bucket API secrets are resolved up-front so generated values land in
  // .pg-credentials even if Postgres fails to boot on this run.
  const bucketSecrets = cfg.bucketPort ? resolveBucketSecrets(cfg, log) : null;
  // Full rewrite: .pg-credentials always reflects the effective config.
  writeCredentialsFile(cfg, credentialEntries(password, bucketSecrets, replPassword));
  let bucketServer = null;
  const tunnel = startTunnelSidecar(cfg, log);
  const realtime = startRealtimeServer(cfg, log);
  const edgeProxy = startEdgeProxy(cfg, log);

  supervisor.launch();
  const ready = await supervisor.waitReady();
  if (ready) {
    if (!cfg.replica) {
      await supervisor.ensureDatabases(password, log);
      await supervisor.ensureReplication(password, replPassword, log);
      if (bucketSecrets) {
        try {
          const store = await ensureBucketStore(cfg, pg, password, bucketSecrets, log);
          bucketServer = startBucketServer(cfg, store, bucketSecrets.token, log);
        } catch (err) {
          log.error('buckets', `bucket store setup failed: ${err.message}`);
        }
      }
    } else {
      log.info('boot', 'replica mode — skipping database bootstrap (read-only standby)');
    }
    log.info('boot', `PostgreSQL is up — postgresql://${cfg.superuser}:***@<host>:${cfg.port}/`);
    if (cfg.ssl === 'on') log.info('boot', 'TLS enabled (self-signed cert — use sslmode=require or provide your own CA)');
  } else {
    log.error('boot', 'PostgreSQL did not become ready; supervisor will keep retrying. Check logs above.');
  }

  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('boot', `received ${sig} — shutting down`);
    health?.close();
    bucketServer?.close();
    tunnel?.stop();
    realtime?.close().catch(() => {});
    edgeProxy?.close();
    await supervisor.stop();
    log.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    log.error('fatal', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    log.error('fatal', err instanceof Error ? err : new Error(String(err)));
  });
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
