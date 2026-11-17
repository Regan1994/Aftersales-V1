#!/usr/bin/env node
'use strict';

// Temporary loopback-only gateway for a LINE webhook test. It deliberately
// exposes no Service Desk paths other than POST /line/webhook.
const http = require('http');
const net = require('net');

const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = Number(process.env.SERVICE_DESK_LINE_GATEWAY_PORT || 8787);
const upstreamText = String(process.env.SERVICE_DESK_LINE_GATEWAY_UPSTREAM || 'http://127.0.0.1:8080').trim();
let upstream;
try { upstream = new URL(upstreamText); } catch { throw new Error('SERVICE_DESK_LINE_GATEWAY_UPSTREAM must be an absolute HTTP URL.'); }
if (upstream.protocol !== 'http:' || !isInternalHost(upstream.hostname)) throw new Error('Webhook gateway upstream must use an internal HTTP address.');
if (!Number.isInteger(LISTEN_PORT) || LISTEN_PORT < 1024 || LISTEN_PORT > 65535) throw new Error('SERVICE_DESK_LINE_GATEWAY_PORT must be between 1024 and 65535.');

function isInternalHost(host) {
  const normalized = host.toLowerCase();
  if (normalized === 'localhost' || normalized.endsWith('.local')) return true;
  const family = net.isIP(normalized);
  if (family === 4) {
    const [a,b] = normalized.split('.').map(Number);
    return a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 127;
  }
  return false;
}

http.createServer((request, response) => {
  const pathname = new URL(request.url, 'http://gateway.local').pathname;
  if (request.method !== 'POST' || pathname !== '/line/webhook') {
    response.writeHead(404, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
    response.end('{"error":"Not found"}');
    return;
  }
  const forwarded = http.request({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port || 80,
    method: 'POST',
    path: '/line/webhook',
    headers: {
      'content-type': request.headers['content-type'] || 'application/json',
      'content-length': request.headers['content-length'] || '0',
      'x-line-signature': request.headers['x-line-signature'] || ''
    },
    timeout: 15000
  }, upstreamResponse => {
    response.writeHead(upstreamResponse.statusCode || 502, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
    upstreamResponse.pipe(response);
  });
  forwarded.on('timeout', () => forwarded.destroy(new Error('Upstream timed out.')));
  forwarded.on('error', () => {
    if (!response.headersSent) response.writeHead(502, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
    response.end('{"error":"Webhook unavailable"}');
  });
  request.pipe(forwarded);
}).listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`LINE webhook gateway listening at http://${LISTEN_HOST}:${LISTEN_PORT}`);
});
