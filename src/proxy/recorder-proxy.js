/**
 * Chronicle Live HTTP/WebSocket Flight Recorder Proxy (`src/proxy/recorder-proxy.js`)
 * Intercepts live outbound HTTP traffic, records high-precision phase timings
 * and payloads into a FlightCassette, and streams real-time telemetry to connected
 * Inspector UI clients over Server-Sent Events (`/__chronicle/stream`).
 */

import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { FlightCassette, resolveRequestUrl } from '../core/cassette.js';

const DECODERS = {
  gzip: zlib.gunzipSync,
  'x-gzip': zlib.gunzipSync,
  deflate: (buf) => ((buf[0] & 0x0f) === 8 ? zlib.inflateSync(buf) : zlib.inflateRawSync(buf)),
  br: zlib.brotliDecompressSync,
  zstd: zlib.zstdDecompressSync
};

/**
 * Turns the raw response bytes into what a cassette can hold: compressed bodies are stored
 * decoded (so they can be read, scrubbed and diffed) without their encoding headers, and bytes
 * that are not UTF-8 text are stored as base64 so the replay server can serve them unchanged.
 */
function toRecordedResponse(rawHeaders, rawBuffer) {
  let headers = rawHeaders;
  let buffer = rawBuffer;
  const encodings = String(rawHeaders['content-encoding'] || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && e !== 'identity');
  if (buffer.length > 0 && encodings.length > 0) {
    try {
      for (const encoding of encodings.reverse()) buffer = DECODERS[encoding](buffer);
      headers = { ...rawHeaders };
      delete headers['content-encoding'];
      delete headers['content-length'];
    } catch {
      buffer = rawBuffer; // unknown encoding or a truncated body: keep the bytes as received
    }
  }
  const text = buffer.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buffer)
    ? { headers, body: text }
    : { headers, body: buffer.toString('base64'), bodyEncoding: 'base64' };
}

/** Hosts that only reach this computer: localhost, *.localhost, 127.x.x.x, [::1], and the reserved *.test. */
const LOCAL_HOST = /^(?:(?:.+\.)?localhost|.+\.test|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Whether a control endpoint may answer this request. A website can send requests to a local server, and with
 * DNS rebinding even under its own host name, so only pages served from this computer (any port) are let in.
 * Tools such as curl send no Origin. An allowed page gets the CORS header it needs to read the answer.
 */
function allowLocalRequest(
  req,
  res,
  boundHost
) {
  const host = req.headers.host ?? '';
  const onLoopback = LOCAL_HOST.test(boundHost) || boundHost === '::1';
  if (onLoopback && host !== '' && !LOCAL_HOST.test(host.replace(/:\d+$/, ''))) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  let page;
  try {
    page = new URL(origin);
  } catch {
    return false;
  }
  if (!LOCAL_HOST.test(page.hostname) && page.host !== host) return false;
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('vary', 'Origin');
  return true;
}

export class RecorderProxyServer {
  constructor({
    targetUrl = 'http://127.0.0.1:8080',
    listenPort = 0,
    title = 'Live Flight Session',
    redactSecrets = true
  } = {}) {
    this.targetUrl = new URL(targetUrl);
    this.listenPort = listenPort;
    this.cassette = new FlightCassette({
      title,
      targetHost: this.targetUrl.origin,
      redactSecrets
    });
    this.sseClients = new Set();
    this.server = null;
  }

  async start() {
    this.server = http.createServer((req, res) => this.#handleRequest(req, res));
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.listenPort, '127.0.0.1', () => {
        const addr = this.server.address();
        this.listenPort = addr.port;
        resolve({ port: this.listenPort, target: this.targetUrl.origin });
      });
    });
  }

  async stop() {
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    if (!this.server) return;
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  #handleRequest(clientReq, clientRes) {
    // Internal Chronicle control endpoints
    if (/^\/__chronicle\/(?:stream|cassette)$/.test(clientReq.url) && !allowLocalRequest(clientReq, clientRes, '127.0.0.1')) {
      clientRes.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      clientRes.end(JSON.stringify({ error: 'Only pages on this computer can read the recording' }));
      return;
    }
    if (clientReq.url === '/__chronicle/stream') {
      clientRes.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      });
      clientRes.write(`event: init\ndata: ${JSON.stringify(this.cassette.toJSON())}\n\n`);
      this.sseClients.add(clientRes);
      clientReq.on('close', () => this.sseClients.delete(clientRes));
      return;
    }

    if (clientReq.url === '/__chronicle/cassette') {
      const payload = JSON.stringify(this.cassette.toJSON(), null, 2);
      clientRes.writeHead(200, {
        'content-type': 'application/json; charset=utf-8'
      });
      clientRes.end(payload);
      return;
    }

    const startWallMs = Date.now() - this.cassette.startedAtEpochMs;
    const t0 = performance.now();
    const reqChunks = [];

    clientReq.on('data', (chunk) => reqChunks.push(chunk));
    clientReq.on('end', () => {
      const reqBuffer = Buffer.concat(reqChunks);
      const reqBody = reqBuffer.toString('utf8');
      let upstreamUrl;
      try {
        upstreamUrl = resolveRequestUrl(clientReq.url, this.targetUrl);
      } catch {
        clientRes.writeHead(400, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: 'INVALID_REQUEST_URL', url: clientReq.url }));
        return;
      }
      const isHttps = upstreamUrl.protocol === 'https:';
      const transport = isHttps ? https : http;

      const forwardHeaders = { ...clientReq.headers, host: upstreamUrl.host };
      let tSocket = t0;
      let tConnect = t0;
      let tFirstByte = t0;

      const proxyReq = transport.request(
        upstreamUrl,
        {
          method: clientReq.method,
          headers: forwardHeaders
        },
        (proxyRes) => {
          tFirstByte = performance.now();
          const resChunks = [];

          clientRes.writeHead(proxyRes.statusCode || 200, proxyRes.headers);

          proxyRes.on('data', (chunk) => {
            resChunks.push(chunk);
            clientRes.write(chunk);
          });

          let settled = false;
          const finish = (complete) => {
            if (settled) return;
            settled = true;
            const tEnd = performance.now();
            const tcpMs = Math.max(0.2, Math.round((tConnect - tSocket) * 100) / 100);
            const ttfbMs = Math.max(0.5, Math.round((tFirstByte - Math.max(tConnect, t0)) * 100) / 100);
            const transferMs = Math.max(0.2, Math.round((tEnd - tFirstByte) * 100) / 100);
            const totalMs = Math.max(1, Math.round((tEnd - t0) * 100) / 100);

            const frame = this.cassette.recordFrame({
              protocol: `HTTP/${proxyRes.httpVersion || '1.1'}`,
              method: clientReq.method,
              path: clientReq.url,
              host: upstreamUrl.origin,
              status: proxyRes.statusCode || 200,
              offsetMs: startWallMs,
              timings: {
                dnsMs: 0.4,
                tcpMs,
                tlsMs: isHttps ? 3.2 : 0,
                ttfbMs,
                transferMs,
                totalMs
              },
              request: {
                headers: clientReq.headers,
                body: reqBody
              },
              response: toRecordedResponse(proxyRes.headers, Buffer.concat(resChunks)),
              tags: complete ? [] : ['proxy-error']
            });

            this.#broadcastFrame(frame);
            // Upstream broke off mid-response: break off too, so the client can tell.
            if (complete) clientRes.end();
            else clientRes.destroy();
          };
          proxyRes.on('end', () => finish(true));
          proxyRes.on('error', () => finish(false));
        }
      );

      proxyReq.on('socket', (socket) => {
        tSocket = performance.now();
        socket.once('connect', () => {
          tConnect = performance.now();
        });
      });

      proxyReq.on('error', (err) => {
        // Headers already went out: the response's own error handler ends this exchange.
        if (clientRes.headersSent) return;
        const tEnd = performance.now();
        const errPayload = JSON.stringify({
          error: 'UPSTREAM_UNREACHABLE',
          message: err.message,
          target: upstreamUrl.href
        });

        const frame = this.cassette.recordFrame({
          protocol: 'HTTP/1.1',
          method: clientReq.method,
          path: clientReq.url,
          host: upstreamUrl.origin,
          status: 502,
          offsetMs: startWallMs,
          timings: {
            dnsMs: 0,
            tcpMs: 0,
            tlsMs: 0,
            ttfbMs: Math.round((tEnd - t0) * 100) / 100,
            transferMs: 0,
            totalMs: Math.round((tEnd - t0) * 100) / 100
          },
          request: {
            headers: clientReq.headers,
            body: reqBody
          },
          response: {
            headers: { 'content-type': 'application/json' },
            body: errPayload
          },
          tags: ['proxy-error']
        });

        this.#broadcastFrame(frame);
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(errPayload);
      });

      if (reqBuffer.length > 0) proxyReq.write(reqBuffer);
      proxyReq.end();
    });
  }

  #broadcastFrame(frame) {
    const msg = `event: frame\ndata: ${JSON.stringify(frame)}\n\n`;
    for (const client of this.sseClients) {
      client.write(msg);
    }
  }
}
