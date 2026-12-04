// Altare Tunnel sidecar: exposes a local TCP port at a stable public
// https://…go.altare.global address via `altr tunnel <port>`.
// The altr binary is downloaded once into ./bin/ (untracked) and reused.
// Quick tunnels keep the same address across runs; the child is respawned
// with backoff if it exits.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ALTR_VERSION = '0.8.1';
const ALTR_BIN_URL = `https://altare.gg/downloads/altr/${ALTR_VERSION}/altr-linux-amd64`;
const ALTR_BIN_SHA256 = '0e49491a01d6d9295ddb545b0396b02ae513f99174a65d536a64558b681818b4';

async function ensureAltrBinary(cfg, log) {
  const dest = path.join(cfg.root, 'bin', 'altr');
  if (fs.existsSync(dest)) {
    try { fs.accessSync(dest, fs.constants.X_OK); return dest; } catch { /* re-download */ }
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  log.info('tunnel', `downloading altr ${ALTR_VERSION} (${ALTR_BIN_URL})`);
  const res = await fetch(ALTR_BIN_URL);
  if (!res.ok) throw new Error(`altr download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== ALTR_BIN_SHA256) throw new Error(`altr checksum mismatch: ${sha}`);
  fs.writeFileSync(dest, buf, { mode: 0o755 });
  log.info('tunnel', `altr binary installed at ${dest}`);
  return dest;
}

export function startTunnelSidecar(cfg, log) {
  if (!cfg.altareTunnelToken || !cfg.altareTunnelPort) return null;
  let child = null;
  let stopped = false;
  let backoffMs = 5000;

  const launch = async () => {
    if (stopped) return;
    try {
      const bin = await ensureAltrBinary(cfg, log);
      child = spawn(bin, ['tunnel', String(cfg.altareTunnelPort), '-q'], {
        env: { ...process.env, ALTARE_TOKEN: cfg.altareTunnelToken },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (d) => {
        for (const line of String(d).split('\n')) {
          const t = line.trim();
          if (t) log.info('tunnel', t);
        }
      });
      child.stderr.on('data', (d) => {
        for (const line of String(d).split('\n')) {
          const t = line.trim();
          if (t) log.warn('tunnel', t);
        }
      });
      child.on('error', (err) => log.error('tunnel', `spawn failed: ${err.message}`));
      child.on('exit', (code) => {
        child = null;
        if (stopped) return;
        log.warn('tunnel', `exited (code=${code}) — restarting in ${backoffMs}ms`);
        const t = setTimeout(() => { launch(); }, backoffMs);
        t.unref?.();
        backoffMs = Math.min(backoffMs * 2, 60000);
      });
    } catch (err) {
      log.error('tunnel', err.message);
      const t = setTimeout(() => { launch(); }, backoffMs);
      t.unref?.();
      backoffMs = Math.min(backoffMs * 2, 60000);
    }
  };

  launch();
  log.info('tunnel', `sidecar started — localhost:${cfg.altareTunnelPort} will be exposed via Altare Tunnel`);
  return {
    stop() {
      stopped = true;
      child?.kill('SIGTERM');
    },
  };
}
