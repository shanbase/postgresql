// Self-hosted realtime WebSocket relay — protocol-compatible with Veyra's
// ws-hub (server/realtime/ws-hub.mjs in the Veyra repo). The Veyra API
// publishes db-change events to the Redis stream `veyra:v1:realtime:events`
// (durable, consumer-group consumed) and the legacy pub/sub channel
// `veyra:realtime:events`; this process reads the stream so events survive
// restarts, and fans them out to subscribed clients by topic/recipients.
//
// Env (all required to enable — REALTIME_PORT=0 disables):
//   REALTIME_PORT    TCP port to listen on
//   REALTIME_SECRET  shared token; clients must pass ?token=<secret>
//   REDIS_URL        Redis the Veyra API publishes events to
//
// Client protocol (matches VeyraWebSocketClient):
//   connect  ws(s)://host:port/ws?token=<secret>&user_id=<id>
//   → {"type":"connected","clientId":...}
//   send     {"type":"subscribe","topic":"..."} / {"type":"unsubscribe",...} / {"type":"ping"}
//            {"type":"presence-join","channel":"...","state":{...}}
//            {"type":"presence-update","channel":"...","state":{...}}
//            {"type":"presence-leave","channel":"..."}
//            {"type":"broadcast","topic":"...","event":"...","payload":{...}}
//   ←        {"type":"db-change","topic":...,"payload":...,"timestamp":...}
//            {"type":"presence-sync","channel":...,"presences":[...]}
//            {"type":"broadcast","topic":...,"event":...,"payload":...}
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createClient } from 'redis';

const REALTIME_STREAM = 'veyra:v1:realtime:events';
// One consumer group per relay implementation so every relay type sees every
// event (groups distribute entries, they don't fan out).
const REALTIME_GROUP = 'veyra-pg-relay';
const REALTIME_CONSUMER = process.env.REALTIME_CONSUMER_NAME || 'pg-relay';
// Legacy pub/sub channel — still published by the API during rollout and kept
// as a redundant path (deduped below) so relays work regardless of which side
// deploys first, and so a failed XADD doesn't drop events.
const REDIS_CHANNEL = 'veyra:realtime:events';
const STREAM_BLOCK_MS = 5000;
const AUTOCLAIM_EVERY = 12; // ~once a minute inside the read loop
// The same logical event can arrive twice within milliseconds (stream +
// pub/sub) or again minutes later (stream redelivery after a crash). Deduplicate
// on content — excluding the per-transport timestamp — for a short window.
const REALTIME_DEDUPE_MS = 5_000;
const STALE_CLIENT_MS = 60_000;
const PRESENCE_STALE_MS = 90_000;
const REDIS_RETRY_MS = 30_000;

export function startRealtimeServer(cfg, log) {
  const port = cfg.realtimePort;
  if (!port) return null;
  const secret = String(cfg.realtimeSecret || '').trim();
  const redisUrl = String(cfg.redisUrl || '').trim();
  if (!secret) {
    log.warn('realtime', 'REALTIME_PORT set but REALTIME_SECRET empty — refusing to start an unauthenticated relay');
    return null;
  }
  if (!redisUrl) {
    log.warn('realtime', 'REALTIME_PORT set but REDIS_URL empty — no event source, not starting');
    return null;
  }

  const clients = new Map(); // clientId -> { ws, userId, topics, presenceChannels, lastSeen }
  const topicSubscribers = new Map(); // topic -> Set<clientId>
  const presenceChannels = new Map(); // channel -> Map<clientId, {userId, state, lastSeen}>
  let redisSubscriber = null;
  let redisStreamClient = null;
  let redisConnectPromise = null;
  let redisRetryTimer = null;
  let wss = null;

  const seenRealtimeEvents = new Map(); // dedupeKey -> expiresAt ms

  function realtimeDedupeKey(event) {
    const { topic, event: name, payload, recipients } = event || {};
    return `${topic}|${name}|${JSON.stringify(payload)}|${JSON.stringify(recipients)}`;
  }

  function handleRealtimeEvent(raw) {
    let event;
    try { event = JSON.parse(raw); } catch { return; }
    const { type, topic, payload, recipients } = event || {};
    if (type !== 'db-change') return;

    const now = Date.now();
    const dedupeKey = realtimeDedupeKey(event);
    if ((seenRealtimeEvents.get(dedupeKey) || 0) > now) return;
    seenRealtimeEvents.set(dedupeKey, now + REALTIME_DEDUPE_MS);
    if (seenRealtimeEvents.size > 20000) {
      for (const [key, until] of seenRealtimeEvents) if (until <= now) seenRealtimeEvents.delete(key);
      if (seenRealtimeEvents.size > 20000) seenRealtimeEvents.clear();
    }

    const targetClients = new Set();
    if (topic) {
      const subscribers = topicSubscribers.get(topic);
      if (subscribers) for (const clientId of subscribers) targetClients.add(clientId);
    }
    if (Array.isArray(recipients)) {
      for (const userId of recipients) {
        for (const [clientId, client] of clients) {
          if (client.userId === userId) targetClients.add(clientId);
        }
      }
    }
    if (!targetClients.size) return;

    const message = JSON.stringify({ type: 'db-change', topic, payload, timestamp: Date.now() });
    for (const clientId of targetClients) {
      const client = clients.get(clientId);
      if (client && client.ws.readyState === 1) client.ws.send(message);
    }
  }

  // Stream entries carry `batch` = JSON array of the same event objects
  // pub/sub delivers individually. Fan each out through the same handler.
  function handleStreamFields(fields) {
    const flat = Array.isArray(fields) ? fields : [];
    const batchIndex = flat.indexOf('batch');
    if (batchIndex === -1) return;
    let events;
    try {
      events = JSON.parse(flat[batchIndex + 1] || '[]');
    } catch {
      return;
    }
    if (!Array.isArray(events)) return;
    for (const event of events) {
      try {
        handleRealtimeEvent(JSON.stringify(event));
      } catch (error) {
        log.error('realtime', `stream event failed: ${error?.message || error}`);
      }
    }
  }

  async function processStreamEntries(subscriber, result) {
    if (!Array.isArray(result)) return;
    const acks = [];
    for (const [, entries] of result) {
      if (!Array.isArray(entries)) continue;
      for (const [id, fields] of entries) {
        try {
          handleStreamFields(fields);
        } catch (error) {
          log.error('realtime', `stream fan-out failed: ${error?.message || error}`);
        } finally {
          // Ack even on failure: a poison entry must not redeliver forever,
          // and WS sends are best-effort by design. Awaited so the next
          // pending ('0') read can't redeliver the same entry.
          acks.push(subscriber.xAck(REALTIME_STREAM, REALTIME_GROUP, id).catch(() => {}));
        }
      }
    }
    await Promise.all(acks);
  }

  // Reclaims entries left pending by a dead consumer name. No-op on Redis
  // builds without XAUTOCLAIM — the '0' pending drain still covers restarts
  // under the same consumer name.
  async function autoClaimPending(subscriber) {
    try {
      const result = await subscriber.sendCommand([
        'XAUTOCLAIM', REALTIME_STREAM, REALTIME_GROUP, REALTIME_CONSUMER,
        '60000', '0-0', 'COUNT', '100',
      ]);
      const entries = Array.isArray(result) ? result[1] : null;
      if (Array.isArray(entries)) {
        for (const [id, fields] of entries) {
          try {
            handleStreamFields(fields);
          } finally {
            await subscriber.xAck(REALTIME_STREAM, REALTIME_GROUP, id).catch(() => {});
          }
        }
      }
    } catch {
      // XAUTOCLAIM unavailable or transient — ignore.
    }
  }

  async function consumeRealtimeStream(subscriber) {
    try {
      await subscriber.sendCommand(['XGROUP', 'CREATE', REALTIME_STREAM, REALTIME_GROUP, '$', 'MKSTREAM']);
    } catch (error) {
      if (!/BUSYGROUP/i.test(String(error?.message || error))) throw error;
    }

    let iterations = 0;
    for (;;) {
      // Pending entries first (delivered to this consumer but unacked — e.g.
      // left behind by a previous process under the same consumer name).
      const pending = await subscriber.sendCommand([
        'XREADGROUP', 'GROUP', REALTIME_GROUP, REALTIME_CONSUMER,
        'COUNT', '200', 'STREAMS', REALTIME_STREAM, '0',
      ]);
      await processStreamEntries(subscriber, pending);

      const fresh = await subscriber.sendCommand([
        'XREADGROUP', 'GROUP', REALTIME_GROUP, REALTIME_CONSUMER,
        'COUNT', '100', 'BLOCK', String(STREAM_BLOCK_MS), 'STREAMS', REALTIME_STREAM, '>',
      ]);
      await processStreamEntries(subscriber, fresh);

      iterations += 1;
      if (iterations % AUTOCLAIM_EVERY === 0) await autoClaimPending(subscriber);
    }
  }

  async function connectRedis() {
    if (redisSubscriber || redisStreamClient) return;
    if (redisConnectPromise) return redisConnectPromise;
    redisConnectPromise = (async () => {
      const scheduleRetry = () => {
        if (!redisRetryTimer) {
          redisRetryTimer = setTimeout(() => { redisRetryTimer = null; void connectRedis(); }, REDIS_RETRY_MS);
          redisRetryTimer.unref?.();
        }
      };
      try {
        // Two connections: a subscribed client can only issue pub/sub commands,
        // so the durable-stream consumer (XREADGROUP/XACK) needs its own client.
        const streamClient = createClient({ url: redisUrl });
        streamClient.on('error', (error) => log.error('realtime', `redis stream error: ${error?.message || error}`));
        await streamClient.connect();
        redisStreamClient = streamClient;
        log.info('realtime', `consuming stream ${REALTIME_STREAM} (group ${REALTIME_GROUP})`);
        // The consume loop runs until the client dies; on failure we fall
        // through to the retry timer below.
        void consumeRealtimeStream(streamClient).catch(async (error) => {
          log.error('realtime', `stream consumer stopped: ${error?.message || error}`);
          if (redisStreamClient === streamClient) {
            redisStreamClient = null;
            await streamClient.quit().catch(() => {});
          }
          scheduleRetry();
        });

        try {
          const subscriber = createClient({ url: redisUrl });
          subscriber.on('error', (error) => log.error('realtime', `redis subscriber error: ${error?.message || error}`));
          await subscriber.connect();
          redisSubscriber = subscriber;
          await subscriber.subscribe(REDIS_CHANNEL, handleRealtimeEvent);
          log.info('realtime', `also subscribed to legacy channel ${REDIS_CHANNEL}`);
        } catch (error) {
          // Pub/sub is the redundant path — the stream still delivers.
          log.error('realtime', `pub/sub subscribe failed (stream still delivers): ${error?.message || error}`);
          if (redisSubscriber) { await redisSubscriber.quit().catch(() => {}); redisSubscriber = null; }
        }
      } catch (error) {
        log.error('realtime', `redis subscribe failed: ${error?.message || error}`);
        scheduleRetry();
      }
    })().finally(() => { redisConnectPromise = null; });
    return redisConnectPromise;
  }

  function subscribeToTopic(clientId, client, topic) {
    client.topics.add(topic);
    if (!topicSubscribers.has(topic)) topicSubscribers.set(topic, new Set());
    topicSubscribers.get(topic).add(clientId);
    if (client.ws.readyState === 1) {
      client.ws.send(JSON.stringify({ type: 'subscribed', topic, timestamp: Date.now() }));
    }
  }

  function unsubscribeFromTopic(clientId, client, topic) {
    client.topics.delete(topic);
    const subscribers = topicSubscribers.get(topic);
    if (subscribers) {
      subscribers.delete(clientId);
      if (!subscribers.size) topicSubscribers.delete(topic);
    }
    if (client.ws.readyState === 1) {
      client.ws.send(JSON.stringify({ type: 'unsubscribed', topic, timestamp: Date.now() }));
    }
  }

  // Presence: each channel maps clientId -> {userId, state, lastSeen}. Joining
  // a channel both publishes the client's own state and subscribes it to the
  // channel's sync broadcasts. Entries expire when the client goes silent
  // (mobile WebViews throttle timers hard, so don't trust the socket alone).
  function broadcastPresenceSync(channel) {
    const entries = presenceChannels.get(channel);
    if (!entries) return;
    const presences = [];
    for (const [cid, entry] of entries) {
      presences.push({ clientId: cid, user_id: entry.userId, ...entry.state });
    }
    const message = JSON.stringify({ type: 'presence-sync', channel, presences, timestamp: Date.now() });
    for (const cid of entries.keys()) {
      const client = clients.get(cid);
      if (client && client.ws.readyState === 1) client.ws.send(message);
    }
  }

  function presenceJoin(clientId, client, channel, state) {
    if (typeof channel !== 'string' || !channel || channel.length > 200) return;
    if (!presenceChannels.has(channel)) presenceChannels.set(channel, new Map());
    presenceChannels.get(channel).set(clientId, {
      userId: client.userId,
      state: state && typeof state === 'object' ? state : {},
      lastSeen: client.lastSeen,
    });
    broadcastPresenceSync(channel);
  }

  function presenceUpdate(clientId, client, channel, state) {
    const entries = presenceChannels.get(channel);
    const entry = entries?.get(clientId);
    if (!entry) { presenceJoin(clientId, client, channel, state); return; }
    entry.state = state && typeof state === 'object' ? state : entry.state;
    entry.lastSeen = client.lastSeen;
    broadcastPresenceSync(channel);
  }

  function presenceLeave(clientId, channel) {
    const entries = presenceChannels.get(channel);
    if (!entries) return;
    entries.delete(clientId);
    if (!entries.size) presenceChannels.delete(channel);
    else broadcastPresenceSync(channel);
  }

  function handleBroadcast(clientId, message) {
    const { topic, event, payload } = message || {};
    if (typeof topic !== 'string' || !topic || typeof event !== 'string' || !event) return;
    const subscribers = topicSubscribers.get(topic);
    if (!subscribers?.size) return;
    const out = JSON.stringify({ type: 'broadcast', topic, event, payload, timestamp: Date.now() });
    for (const cid of subscribers) {
      const client = clients.get(cid);
      if (client && client.ws.readyState === 1) client.ws.send(out);
    }
  }

  function handleClientDisconnect(clientId, client) {
    for (const topic of client.topics) {
      const subscribers = topicSubscribers.get(topic);
      if (subscribers) {
        subscribers.delete(clientId);
        if (!subscribers.size) topicSubscribers.delete(topic);
      }
    }
    const touchedChannels = new Set();
    for (const [channel, entries] of presenceChannels) {
      if (entries.delete(clientId)) touchedChannels.add(channel);
      if (!entries.size) presenceChannels.delete(channel);
    }
    clients.delete(clientId);
    for (const channel of touchedChannels) broadcastPresenceSync(channel);
  }

  function onConnection(ws, req) {
    const clientId = randomUUID();
    const url = new URL(req.url, `http://${req.headers.host}`);
    const client = {
      ws,
      userId: url.searchParams.get('user_id') || null,
      topics: new Set(),
      lastSeen: Date.now(),
    };
    clients.set(clientId, client);

    ws.on('message', (data) => {
      client.lastSeen = Date.now();
      try {
        const message = JSON.parse(data.toString());
        switch (message?.type) {
          case 'subscribe':
            if (typeof message.topic === 'string' && message.topic) subscribeToTopic(clientId, client, message.topic);
            break;
          case 'unsubscribe':
            if (typeof message.topic === 'string' && message.topic) unsubscribeFromTopic(clientId, client, message.topic);
            break;
          case 'ping':
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
            break;
          case 'presence-join':
            presenceJoin(clientId, client, message.channel, message.state);
            break;
          case 'presence-update':
            presenceUpdate(clientId, client, message.channel, message.state);
            break;
          case 'presence-leave':
            presenceLeave(clientId, message.channel);
            break;
          case 'broadcast':
            handleBroadcast(clientId, message);
            break;
          default:
            break;
        }
      } catch (error) {
        log.error('realtime', `client message parse error: ${error?.message || error}`);
      }
    });
    ws.on('close', () => handleClientDisconnect(clientId, client));
    ws.on('error', () => handleClientDisconnect(clientId, client));

    ws.send(JSON.stringify({ type: 'connected', clientId, timestamp: Date.now() }));
  }

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, connections: clients.size, topics: topicSubscribers.size, presenceChannels: presenceChannels.size, uptime: process.uptime() }));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  wss = new WebSocketServer({ noServer: true });
  wss.on('connection', onConnection);

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    if (url.searchParams.get('token') !== secret) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [clientId, client] of clients) {
      if (now - client.lastSeen > STALE_CLIENT_MS) {
        handleClientDisconnect(clientId, client);
        client.ws.terminate();
      }
    }
    // Expire silent presence entries (throttled timers on mobile WebViews
    // can stop pings while the socket stays open).
    const staleChannels = new Set();
    for (const [channel, entries] of presenceChannels) {
      for (const [cid, entry] of entries) {
        const client = clients.get(cid);
        if (!client || now - client.lastSeen > PRESENCE_STALE_MS) {
          entries.delete(cid);
          staleChannels.add(channel);
        }
      }
      if (!entries.size) presenceChannels.delete(channel);
    }
    for (const channel of staleChannels) broadcastPresenceSync(channel);
  }, 30_000);
  cleanupTimer.unref?.();

  server.listen(port, '0.0.0.0', () => {
    log.info('realtime', `WebSocket relay listening on 0.0.0.0:${port} (/ws, redis ${redisUrl.replace(/\/\/.*@/, '//***@')})`);
  });
  server.on('error', (err) => log.error('realtime', `server error: ${err.message}`));
  void connectRedis();

  return {
    server,
    close: async () => {
      clearInterval(cleanupTimer);
      if (redisRetryTimer) { clearTimeout(redisRetryTimer); redisRetryTimer = null; }
      if (redisSubscriber) { await redisSubscriber.quit().catch(() => {}); redisSubscriber = null; }
      if (redisStreamClient) { await redisStreamClient.quit().catch(() => {}); redisStreamClient = null; }
      if (wss) {
        for (const client of clients.values()) client.ws.close(1001, 'Server shutting down');
        clients.clear();
        topicSubscribers.clear();
        await new Promise((resolve) => wss.close(resolve));
        wss = null;
      }
      server.close();
    },
  };
}
