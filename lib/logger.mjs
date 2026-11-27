// Terminal + file logger. Everything the system does is visible in the
// terminal with timestamps, levels and component tags; a copy is appended
// to logs/veyra-postgres.log for post-mortems.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { PG_SEVERITIES } from './config.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const NO_COLOR = process.env.NO_COLOR !== undefined || !process.stdout.isTTY;
const C = {
  debug: NO_COLOR ? '' : '\x1b[90m',
  info: NO_COLOR ? '' : '\x1b[36m',
  warn: NO_COLOR ? '' : '\x1b[33m',
  error: NO_COLOR ? '' : '\x1b[31m',
  tag: NO_COLOR ? '' : '\x1b[35m',
  dim: NO_COLOR ? '' : '\x1b[2m',
  reset: NO_COLOR ? '' : '\x1b[0m',
};

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

// ── Postgres output handling ─────────────────────────────────────────────────
// postgres writes every log line to stderr as:
//   2026-11-28 07:00:00.123 UTC [1234] user@db 10.0.0.1(5555) LOG:  message
// We parse the severity token, map it to a logger level, drop anything below
// the configured floor (PG_LOG_LEVEL), and collapse consecutive duplicates so
// a flood of identical errors shows as one line with a ×N count.

const PG_SEV_RE = /\b(DEBUG5|DEBUG4|DEBUG3|DEBUG2|DEBUG1|LOG|NOTICE|WARNING|ERROR|FATAL|PANIC|DETAIL|HINT|CONTEXT|STATEMENT|EXECUTE)\s*:/;
const PG_SEV_RANK = Object.fromEntries(PG_SEVERITIES.map((s, i) => [s, i + 1]));

/** postgres severity → logger level. */
function pgLevel(line, severity) {
  switch (severity) {
    case 'panic':
    case 'fatal':
    case 'error':
      return 'error';
    case 'warning':
      return 'warn';
    case 'notice':
      return 'info';
    case 'statement':
    case 'execute':
      // The actual query text from log_min_duration_statement / log_statement —
      // this is the "what is being fetched" the operator wants to see.
      return 'info';
    case 'detail':
    case 'hint':
    case 'context':
      return 'debug';
    case 'log':
    default:
      // Routine server chatter (connection lifecycle, checkpoints, stats)
      // stays out of the way unless LOG_LEVEL=debug; real events
      // (autovacuum, durations, shutdowns) still surface at info.
      if (/connection (received|authorized|authenticated|closed)|disconnection|connection reset/i.test(line)) return 'debug';
      if (/checkpoint (starting|complete)|database system is ready/i.test(line)) return 'debug';
      return 'info';
  }
}

/** Synthetic severities (DETAIL/HINT/...) inherit a filter rank. */
function pgRank(severity) {
  return PG_SEV_RANK[severity] ?? PG_SEV_RANK.log;
}

export function createLogger({ level = 'info', logDir = null } = {}) {
  const threshold = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  let stream = null;
  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
    stream = fs.createWriteStream(path.join(logDir, 'veyra-postgres.log'), { flags: 'a' });
  }

  function write(levelName, tag, args) {
    if (LEVELS[levelName] < threshold) return;
    const message = args
      .map((a) => (a instanceof Error ? (a.stack || a.message) : typeof a === 'object' ? JSON.stringify(a) : String(a)))
      .join(' ');
    const line = `${stamp()} ${levelName.toUpperCase().padEnd(5)} ${C.tag}[${tag}]${C.reset} ${message}`;
    const plain = `${stamp()} ${levelName.toUpperCase().padEnd(5)} [${tag}] ${message}`;
    if (levelName === 'error' || levelName === 'warn') console.error(line);
    else console.log(line);
    if (stream) stream.write(plain + '\n');
  }

  const api = {
    debug: (tag, ...a) => write('debug', tag, a),
    info: (tag, ...a) => write('info', tag, a),
    warn: (tag, ...a) => write('warn', tag, a),
    error: (tag, ...a) => write('error', tag, a),
    /** Pipe a child process' stdout/stderr into the log, one entry per line. */
    pipe(tag, readable, lvl = 'info') {
      if (!readable) return;
      const rl = readline.createInterface({ input: readable, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (line.trim() === '') return;
        write(lvl, tag, [line]);
      });
    },
    /**
     * Pipe postgres stdout/stderr: parses the severity token, drops lines
     * below `minSeverity` (default 'log'), maps severities to log levels,
     * and collapses consecutive duplicate lines into "line  ×N".
     */
    pipePg(tag, readable, { minSeverity = 'log' } = {}) {
      if (!readable) return;
      const floor = PG_SEV_RANK[minSeverity] ?? PG_SEV_RANK.log;
      const rl = readline.createInterface({ input: readable, crlfDelay: Infinity });
      let pending = null; // { key, line, count, timer }

      const flush = () => {
        if (!pending) return;
        clearTimeout(pending.timer);
        const suffix = pending.count > 1 ? `  (×${pending.count})` : '';
        write(pending.level, tag, [`${pending.line}${suffix}`]);
        pending = null;
      };

      rl.on('line', (line) => {
        if (line.trim() === '') return;
        const m = line.match(PG_SEV_RE);
        const severity = m ? m[1].toLowerCase() : null;
        if (severity && pgRank(severity) < floor) return;
        const level = pgLevel(line, severity);
        // Errors bypass dedupe so they surface immediately.
        if (level === 'error') {
          flush();
          write('error', tag, [line]);
          return;
        }
        // Dedupe on severity + message body — the timestamp/pid prefix makes
        // every raw line unique, which would defeat collapsing repeats.
        const body = m ? line.slice(m.index + m[0].length).trim() : line;
        const key = `${level}|${severity ?? ''}|${body}`;
        if (pending && pending.key === key) {
          pending.count += 1;
          return;
        }
        flush();
        pending = {
          key, line, level, count: 1,
          timer: setTimeout(flush, 10000),
        };
        pending.timer.unref?.();
      });
      rl.on('close', flush);
    },
    close() {
      stream?.end();
    },
  };
  return api;
}
