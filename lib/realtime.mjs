// Self-hosted realtime WebSocket relay — protocol-compatible with Veyra's
// ws-hub (server/realtime/ws-hub.mjs in the Veyra repo). The Veyra API
// publishes db-change events to the Redis channel `veyra:realtime:events`;
// this process fans them out to subscribed clients by topic/recipients.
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
//   ←        {"type":"db-change","topic":...,"payload":...,"timestamp":...}
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createClient } from 'redis';

const REDIS_CHANNEL = 'veyra:realtime:events';
const STALE_CLIENT_MS = 60_000;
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

  const clients = new Map(); // clientId -> { ws, userId, topics, lastSeen }
  const topicSubscribers = new Map(); // topic -> Set<clientId>
  let redisSubscriber = null;
  let redisConnectPromise = null;
  let redisRetryTimer = null;
  let wss = null;

  function handleRealtimeEvent(raw) {
    let event;
    try { event = JSON.parse(raw); } catch { return; }
    const { type, topic, payload, recipients } = event || {};
    if (type !== 'db-change') return;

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

  async function connectRedis() {
    if (redisSubscriber) return;
    if (redisConnectPromise) return redisConnectPromise;
    redisConnectPromise = (async () => {
      try {
        const subscriber = createClient({ url: redisUrl });
        subscriber.on('error', (error) => log.error('realtime', `redis subscriber error: ${error?.message || error}`));
        await subscriber.connect();
        await subscriber.subscribe(REDIS_CHANNEL, handleRealtimeEvent);
        redisSubscriber = subscriber;
        log.info('realtime', `subscribed to Redis channel ${REDIS_CHANNEL}`);
      } catch (error) {
        log.error('realtime', `redis subscribe failed: ${error?.message || error}`);
        if (!redisRetryTimer) {
          redisRetryTimer = setTimeout(() => { redisRetryTimer = null; void connectRedis(); }, REDIS_RETRY_MS);
          redisRetryTimer.unref?.();
        }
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

  function handleClientDisconnect(clientId, client) {
    for (const topic of client.topics) {
      const subscribers = topicSubscribers.get(topic);
      if (subscribers) {
        subscribers.delete(clientId);
        if (!subscribers.size) topicSubscribers.delete(topic);
      }
    }
    clients.delete(clientId);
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
      res.end(JSON.stringify({ ok: true, connections: clients.size, topics: topicSubscribers.size, uptime: process.uptime() }));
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
