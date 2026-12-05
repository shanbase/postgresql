// Edge proxy: a single local HTTP/WebSocket port that routes by path to the
// internal services, so ONE Altare quick tunnel (one public URL) can front
// both the bucket API and the realtime relay. Quick tunnels are named per
// session — two `altr tunnel` processes would collide on the same hostname.
//
//   /ws*            → realtime relay (REALTIME_PORT)
//   everything else → bucket API    (BUCKET_PORT)
//
// Env: EDGE_PORT (0/empty disables). Backends may start after the proxy —
// requests just get a 502 until they're up.
import http from 'node:http';
import net from 'node:net';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function pickBackend(pathname, cfg) {
  if (pathname === '/ws' || pathname.startsWith('/ws/')) return cfg.realtimePort;
  return cfg.bucketPort;
}

export function startEdgeProxy(cfg, log) {
  const port = cfg.edgePort;
  if (!port) return null;
  if (!cfg.realtimePort && !cfg.bucketPort) {
    log.warn('edge', 'EDGE_PORT set but neither REALTIME_PORT nor BUCKET_PORT is configured — nothing to route to');
    return null;
  }

  const server = http.createServer((req, res) => {
    const targetPort = pickBackend(req.url?.split('?')[0] || '/', cfg);
    if (!targetPort) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    const proxyReq = http.request(
      { host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`bad gateway: ${err.message}`);
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, socket, head) => {
    const targetPort = pickBackend(req.url?.split('?')[0] || '/', cfg);
    if (!targetPort) {
      socket.destroy();
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    const proxyReq = http.request({
      host: '127.0.0.1',
      port: targetPort,
      method: req.method,
      path: req.url,
      headers,
    });
    proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
      // A 101 response MUST keep Connection/Upgrade — they are hop-by-hop for
      // normal responses but end-to-end for the protocol switch. Stripping
      // them produced a malformed handshake that the tunnel answered with 502.
      const lines = [`HTTP/1.1 101 Switching Protocols`];
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        const key = k.toLowerCase();
        if (HOP_BY_HOP.has(key) && key !== 'connection' && key !== 'upgrade') continue;
        if (Array.isArray(v)) for (const item of v) lines.push(`${k}: ${item}`);
        else lines.push(`${k}: ${v}`);
      }
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (proxyHead?.length) socket.write(proxyHead);
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);
      socket.on('error', () => proxySocket.destroy());
      proxySocket.on('error', () => socket.destroy());
    });
    proxyReq.on('response', (proxyRes) => {
      proxyRes.resume();
      socket.write(`HTTP/1.1 ${proxyRes.statusCode || 502} ${proxyRes.statusMessage || ''}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    });
    proxyReq.on('error', () => socket.destroy());
    proxyReq.end();
  });

  server.on('error', (err) => log.error('edge', `proxy error: ${err.message}`));
  server.listen(port, '0.0.0.0', () => {
    log.info('edge', `edge proxy on 0.0.0.0:${port} — /ws → realtime:${cfg.realtimePort || '-'}, * → buckets:${cfg.bucketPort || '-'}`);
  });
  return { server, close: () => server.close() };
}
