'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';
const POOL_CACHE_FILE = process.env.BB_POOL_FILE || path.join(__dirname, 'bb_px_verified.json');
const DAEMON_PID_FILE = path.join(__dirname, '.bb_daemon.pid');

const BB_SEED = (() => {
  const k = [199, 71, 13, 231, 255, 68, 237];
  const v = [254, 34, 63, 133, 200, 39, 217, 246, 38, 61, 129, 201, 32, 213, 242, 37, 62, 132, 206, 33, 218, 166, 126, 57, 129, 205, 113, 137, 247, 37, 53, 209];
  let s = '';
  for (let i = 0; i < v.length; i++) s += String.fromCharCode(v[i] ^ k[i % k.length]);
  return s;
})();

function extractTicketFromPlayHtml(html) {
  if (!html || /Quick check/i.test(html)) return '';
  const km = /k\s*=\s*\[([0-9,\s]+)\]/.exec(html);
  const dm = /d\s*=\s*\[([0-9,\s]+)\]/.exec(html);
  if (!km || !dm) return '';
  const key = km[1].split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => !Number.isNaN(x));
  const data = dm[1].split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => !Number.isNaN(x));
  if (!key.length || !data.length) return '';
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = (data[i] ^ key[i % key.length]) & 255;
  const tm = /ticket:\s*"([^"]+)"/.exec(out.toString('utf8'));
  return tm && tm[1] ? tm[1] : '';
}

function decryptBbPayloadQuick(body, ticket) {
  const m = /"enc":"([^"]+)"/.exec(String(body || ''));
  if (!m) return body;
  let raw;
  try {
    raw = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  } catch {
    return body;
  }
  if (raw.length <= 48) return body;
  const payload = raw.subarray(16);
  const block = Buffer.alloc(52);
  crypto.createHash('sha256').update(BB_SEED + ticket).digest().copy(block, 0);
  raw.subarray(0, 16).copy(block, 32);
  const out = Buffer.alloc(payload.length);
  for (let pos = 0, counter = 0; pos < payload.length; pos += 32, counter++) {
    block.writeUInt32BE(counter >>> 0, 48);
    const stream = crypto.createHash('sha256').update(block).digest();
    const n = Math.min(32, payload.length - pos);
    for (let i = 0; i < n; i++) out[pos + i] = payload[pos + i] ^ stream[i];
  }
  return out.toString('utf8');
}

function canonPx(px) {
  const s = String(px || '').trim();
  if (!s || s === 'direct' || s.startsWith('socks5://')) return s;
  return s.replace(/^https?:\/\//i, '');
}

const SEED_PROXIES = [
  '185.166.24.221:1981',
  '70.61.188.34:3128',
  '185.238.236.226:58080',
  '185.238.238.21:58080',
  '185.238.238.165:58080',
  '185.238.238.49:58080',
  '50.238.106.26:3128',
  '216.125.18.67:3128',
  '113.11.179.69:8080',
  '103.158.28.130:8080',
  '49.156.44.117:8080',
  'socks5://171.25.158.95:1080',
  'socks5://45.74.31.47:5692',
  'socks5://45.74.31.47:5856',
  'socks5://216.105.143.146:4145',
  'socks5://171.253.91.148:1100',
  'socks5://183.106.215.208:1080',
  'socks5://121.169.46.116:1090',
  'socks5://216.105.130.131:4145',
  'socks5://199.66.183.226:4145',
  'socks5://199.66.183.251:4145',
  'socks5://199.66.182.232:4145',
  'socks5://216.68.128.121:4145',
  'socks5://72.207.109.5:4145',
  'socks5://184.181.217.201:4145',
  'socks5://72.194.42.156:4145',
  'socks5://98.188.47.132:4145',
  'socks5://72.207.113.97:4145',
  'socks5://68.1.210.163:4145',
  'socks5://70.166.167.55:57745',
  'socks5://216.105.128.144:4145',
  'socks5://184.178.172.18:15280',
  'socks5://98.170.57.241:4145',
  'socks5://184.178.172.14:4145',
  'socks5://174.75.211.193:4145',
  'socks5://184.181.217.206:4145',
  '90.156.160.234:3128',
];

function sortGoodPool() {
  _good.sort((a, b) => {
    const fd = (a.fails || 0) - (b.fails || 0);
    if (fd !== 0) return fd;
    const sa = a.searchOk === false ? 1 : 0;
    const sb = b.searchOk === false ? 1 : 0;
    if (sa !== sb) return sa - sb;
    return a.ms - b.ms;
  });
}

const MAX_GOOD = 450;
const KEEP_MS = 6 * 60 * 60 * 1000;
const _good = []; // { px, ms, okAt, fails, searchOk }
const _cooldown = new Map(); // px -> untilTs
let _directState = { checkedAt: 0, ok: false };
let _refreshing = null;
let _lastRefresh = 0;
let _rr = 0;
let _rrSearch = 0;
let _daemonChild = null;
let _mergeTimer = null;

function mergeVerifiedFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(POOL_CACHE_FILE, 'utf8'));
    const now = Date.now();
    let entries = [];
    if (Array.isArray(raw)) {
      entries = raw.filter((x) => x && x.px).map((x) => [x.px, { ms: x.ms, ts: x.okAt || x.ts || now, searchOk: x.searchOk }]);
    } else if (raw && typeof raw === 'object') {
      entries = Object.entries(raw);
    }
    let added = 0;
    for (const [rawPx, item] of entries) {
      const px = canonPx(rawPx);
      if (!px || !item) continue;
      const okAt = Number(item.ts || item.okAt || 0);
      const ms = Number(item.ms) || 4000;
      if (!okAt || now - okAt > KEEP_MS || ms > 6800) continue;
      if (isCooledDown(px)) continue;
      const cur = _good.find((x) => x.px === px);
      if (!cur) {
        _good.push({
          px,
          ms,
          okAt,
          fails: 0,
          searchOk: typeof item.searchOk === 'boolean' ? item.searchOk : undefined,
        });
        added++;
      } else if (okAt > cur.okAt) {
        cur.ms = Math.round(cur.ms * 0.4 + ms * 0.6);
        cur.okAt = okAt;
        if (typeof item.searchOk === 'boolean') cur.searchOk = item.searchOk;
      }
    }
    sortGoodPool();
    if (_good.length > MAX_GOOD) _good.length = MAX_GOOD;
    return added;
  } catch {
    return 0;
  }
}

function saveCachedPool() {
  try {
    let disk = {};
    try {
      const prev = JSON.parse(fs.readFileSync(POOL_CACHE_FILE, 'utf8'));
      if (prev && typeof prev === 'object' && !Array.isArray(prev)) disk = prev;
    } catch { /* ignore */ }
    const now = Date.now();
    for (const x of _good.slice(0, MAX_GOOD)) {
      const prev = disk[x.px];
      if (!prev || x.okAt >= (prev.ts || prev.okAt || 0)) {
        disk[x.px] = {
          ms: x.ms,
          ts: x.okAt,
          ok: ((prev && prev.ok) || 0) + 1,
          ...(typeof x.searchOk === 'boolean' ? { searchOk: x.searchOk } : (prev && typeof prev.searchOk === 'boolean' ? { searchOk: prev.searchOk } : {})),
        };
      }
    }
    const kept = Object.entries(disk)
      .filter(([, v]) => v && (v.ts || v.okAt) && now - (v.ts || v.okAt) <= KEEP_MS && (v.ms || 9999) <= 6800)
      .sort((a, b) => (a[1].ms || 9999) - (b[1].ms || 9999))
      .slice(0, MAX_GOOD);
    fs.writeFileSync(`${POOL_CACHE_FILE}.tmp`, JSON.stringify(Object.fromEntries(kept)));
    fs.renameSync(`${POOL_CACHE_FILE}.tmp`, POOL_CACHE_FILE);
  } catch { /* ignore */ }
}

mergeVerifiedFile();

function isCooledDown(rawPx) {
  const px = canonPx(rawPx);
  const until = _cooldown.get(px);
  if (!until) return false;
  if (Date.now() >= until) { _cooldown.delete(px); return false; }
  return true;
}

function decodeChunked(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i);
    if (nl < 0) break;
    const lenHex = buf.slice(i, nl).toString('utf8').split(';')[0].trim();
    const len = parseInt(lenHex, 16);
    if (!Number.isFinite(len) || len <= 0) break;
    const start = nl + 2;
    const end = Math.min(start + len, buf.length);
    out.push(buf.slice(start, end));
    i = end + 2;
  }
  return Buffer.concat(out);
}

function parseHeaders(rawHead) {
  const lines = rawHead.split('\r\n');
  const statusLine = lines[0] || '';
  const m = /HTTP\/\S+\s+(\d+)/.exec(statusLine);
  const status = m ? parseInt(m[1], 10) : 0;
  const headers = Object.create(null);
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':');
    if (idx <= 0) continue;
    const k = lines[i].slice(0, idx).trim().toLowerCase();
    const v = lines[i].slice(idx + 1).trim();
    if (!(k in headers)) headers[k] = v;
  }
  return { status, headers };
}

function decompressBody(buf, encoding) {
  if (!encoding) return buf;
  const enc = encoding.toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  } catch {
    return buf;
  }
  return buf;
}

function normalizeOpts(opts) {
  if (!opts || typeof opts !== 'object') return { headers: {} };
  if ('headers' in opts || 'method' in opts || 'timeoutMs' in opts) {
    return { method: opts.method, timeoutMs: opts.timeoutMs, headers: opts.headers || {} };
  }
  return { headers: opts };
}

function requestOnceDirect(targetUrl, rawOpts = {}) {
  const opts = normalizeOpts(rawOpts);
  const method = opts.method || 'GET';
  const hdrs = {
    'User-Agent': UA,
    'Accept-Encoding': 'identity',
    ...(opts.headers || {}),
  };
  return fetch(targetUrl, {
    method,
    headers: hdrs,
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs || 10000),
  }).then(async (res) => {
    const headers = Object.create(null);
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const ab = await res.arrayBuffer();
    return { status: res.status, headers, body: Buffer.from(ab), url: targetUrl };
  });
}

function parseProxySpec(px) {
  const s = String(px || '').trim();
  if (s.startsWith('socks5://')) {
    const [host, portStr] = s.slice(9).split(':');
    return { type: 'socks5', host, port: parseInt(portStr, 10) };
  }
  const [host, portStr] = s.replace(/^https?:\/\//i, '').split(':');
  return { type: 'http', host, port: parseInt(portStr, 10) };
}

function openTunnelSocket(px, hostname, port = 443, timeoutMs = 3500) {
  const spec = parseProxySpec(px);
  if (!spec.host || !spec.port) return Promise.reject(new Error('bad proxy'));

  if (spec.type === 'socks5') {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.connect({ host: spec.host, port: spec.port });
      const done = (err, s) => {
        if (settled) return;
        settled = true;
        if (err) {
          try { sock.destroy(); } catch { /* ignore */ }
          reject(err);
        } else {
          sock.setTimeout(0);
          resolve(s);
        }
      };
      let stage = 0;
      let buf = Buffer.alloc(0);
      const onErr = (e) => done(e);
      const onClose = () => done(new Error('socks5 closed'));
      const onEnd = () => done(new Error('socks5 eof'));
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 5 || buf[1] !== 0) return done(new Error('socks5 auth'));
          buf = buf.slice(2);
          stage = 1;
          const hb = Buffer.from(hostname, 'ascii');
          const req = Buffer.alloc(7 + hb.length);
          req[0] = 5; req[1] = 1; req[2] = 0; req[3] = 3; req[4] = hb.length;
          hb.copy(req, 5);
          req.writeUInt16BE(port, 5 + hb.length);
          sock.write(req);
        } else if (stage === 1) {
          if (buf.length < 4) return;
          if (buf[1] !== 0) return done(new Error(`socks5 rep ${buf[1]}`));
          const atyp = buf[3];
          const need = atyp === 1 ? 10 : atyp === 4 ? 22 : atyp === 3 ? (buf.length >= 5 ? 7 + buf[4] : 999) : 999;
          if (buf.length < need) return;
          sock.off('data', onData);
          sock.off('error', onErr);
          sock.off('close', onClose);
          sock.off('end', onEnd);
          done(null, sock);
        }
      };
      sock.setTimeout(timeoutMs, () => done(new Error('connect timeout')));
      sock.on('error', onErr);
      sock.once('close', onClose);
      sock.once('end', onEnd);
      sock.on('connect', () => sock.write(Buffer.from([5, 1, 0])));
      sock.on('data', onData);
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(sock);
    };
    const req = http.request({
      host: spec.host,
      port: spec.port,
      method: 'CONNECT',
      path: `${hostname}:${port}`,
      timeout: timeoutMs,
    });
    req.on('connect', (res, sock) => {
      req.setTimeout(0);
      sock.setTimeout(0);
      if (res.statusCode !== 200) {
        sock.destroy();
        return done(new Error(`CONNECT ${res.statusCode}`));
      }
      done(null, sock);
    });
    req.on('timeout', () => { req.destroy(); done(new Error('connect timeout')); });
    req.on('error', (e) => done(e));
    req.once('close', () => done(new Error('connect closed')));
    req.end();
  });
}

function connectProxyTls(px, hostname, port = 443, timeoutMs = 3500) {
  return openTunnelSocket(px, hostname, port, timeoutMs).then((sock) => new Promise((resolve, reject) => {
    let settled = false;
    let tlsSock = null;
    const onErr = (e) => done(e);
    const onSockClose = () => done(new Error('tunnel closed'));
    const onTlsClose = () => done(new Error('tls closed'));
    const done = (err, ts) => {
      if (settled) return;
      settled = true;
      sock.off('error', onErr);
      sock.off('close', onSockClose);
      if (tlsSock) {
        tlsSock.off('error', onErr);
        tlsSock.off('close', onTlsClose);
      }
      if (err) reject(err);
      else resolve(ts);
    };
    sock.on('error', onErr);
    sock.once('close', onSockClose);
    tlsSock = tls.connect({ socket: sock, servername: hostname, rejectUnauthorized: false }, () => {
      tlsSock.setTimeout(0);
      done(null, tlsSock);
    });
    tlsSock.on('error', onErr);
    tlsSock.once('close', onTlsClose);
    tlsSock.setTimeout(timeoutMs, () => { tlsSock.destroy(); done(new Error('tls handshake timeout')); });
  }));
}

function http1RequestOnSocket(sock, method, u, headers, timeoutMs = 4500, connectionHdr = 'keep-alive') {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    let hdrEnd = -1;
    let status = 0;
    let respHdrs = Object.create(null);
    let chunked = false;
    let contentLen = -1;
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('end', onEnd);
      sock.off('close', onClose);
    };
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(val);
    };

    const finish = (rawBody, forceClose = false) => {
      const body = decompressBody(rawBody, respHdrs['content-encoding']);
      const closeConn = forceClose || (respHdrs.connection || '').toLowerCase().includes('close');
      done(null, { status, headers: respHdrs, body, url: u.href, closeConn });
    };

    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (hdrEnd < 0) {
        hdrEnd = buf.indexOf('\r\n\r\n');
        if (hdrEnd < 0) return;
        const parsed = parseHeaders(buf.slice(0, hdrEnd).toString('utf8'));
        status = parsed.status;
        respHdrs = parsed.headers;
        chunked = (respHdrs['transfer-encoding'] || '').toLowerCase().includes('chunked');
        if (!chunked && respHdrs['content-length'] !== undefined) {
          const n = parseInt(respHdrs['content-length'], 10);
          if (Number.isFinite(n) && n >= 0) contentLen = n;
        }
      }
      const rawBody = buf.slice(hdrEnd + 4);
      if (chunked) {
        let pos = 0;
        const out = [];
        while (true) {
          const nl = rawBody.indexOf('\r\n', pos);
          if (nl < 0) return;
          const len = parseInt(rawBody.slice(pos, nl).toString('utf8').split(';')[0].trim(), 16);
          if (!Number.isFinite(len) || len < 0) return done(new Error('bad chunk'));
          if (len === 0) {
            if (rawBody.length < nl + 4) return;
            return finish(Buffer.concat(out));
          }
          if (rawBody.length < nl + 2 + len + 2) return;
          out.push(rawBody.slice(nl + 2, nl + 2 + len));
          pos = nl + 2 + len + 2;
        }
      } else if (contentLen >= 0) {
        if (rawBody.length >= contentLen) {
          return finish(rawBody.slice(0, contentLen));
        }
      } else if (status === 204 || status === 304 || method === 'HEAD') {
        return finish(Buffer.alloc(0));
      }
    };

    const onErr = (e) => done(e);
    const onEnd = () => {
      if (hdrEnd >= 0 && !chunked && contentLen < 0) {
        return finish(buf.slice(hdrEnd + 4), true);
      }
      done(new Error('socket eof'));
    };
    const onClose = () => onEnd();

    sock.on('data', onData);
    sock.on('error', onErr);
    sock.on('end', onEnd);
    sock.on('close', onClose);
    timer = setTimeout(() => done(new Error('keepalive request timeout')), timeoutMs);

    const hdrs = {
      Host: u.host,
      'User-Agent': UA,
      'Accept-Encoding': 'identity',
      Connection: connectionHdr,
      ...(headers || {}),
    };
    let raw = `${method} ${u.pathname}${u.search} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(hdrs)) {
      if (v !== undefined && v !== null) raw += `${k}: ${v}\r\n`;
    }
    sock.write(raw + '\r\n');
  });
}

function requestOnceViaProxy(px, targetUrl, rawOpts = {}) {
  const opts = normalizeOpts(rawOpts);
  let u;
  try { u = new URL(targetUrl); } catch { return Promise.reject(new Error('bad url')); }
  const isHttps = u.protocol === 'https:';
  const targetPort = u.port ? parseInt(u.port, 10) : (isHttps ? 443 : 80);
  const timeoutMs = opts.timeoutMs || 8000;
  const method = opts.method || 'GET';

  if (!isHttps) {
    if (String(px).startsWith('socks5://')) {
      return openTunnelSocket(px, u.hostname, targetPort, Math.min(timeoutMs, 4500)).then(async (sock) => {
        try {
          return await http1RequestOnSocket(sock, method, u, opts.headers || {}, timeoutMs, 'close');
        } finally {
          try { if (!sock.destroyed) sock.destroy(); } catch { /* ignore */ }
        }
      });
    }
    return new Promise((resolve, reject) => {
      const [host, portStr] = String(px).split(':');
      const port = parseInt(portStr, 10);
      if (!host || !port) return reject(new Error('bad proxy'));
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(val);
      };
      const req = http.request({
        host,
        port,
        method,
        path: targetUrl,
        headers: {
          Host: u.host,
          'User-Agent': UA,
          'Accept-Encoding': 'identity',
          Connection: 'close',
          ...(opts.headers || {}),
        },
        timeout: timeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const headers = Object.create(null);
          for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
          done(null, { status: res.statusCode || 0, headers, body: decompressBody(Buffer.concat(chunks), headers['content-encoding']), url: targetUrl });
        });
        res.on('error', (e) => done(e));
      });
      req.on('timeout', () => { req.destroy(); done(new Error('proxy http timeout')); });
      req.on('error', (e) => done(e));
      req.end();
    });
  }

  return connectProxyTls(px, u.hostname, targetPort, Math.min(timeoutMs, 4500)).then(async (tlsSock) => {
    try {
      const res = await http1RequestOnSocket(tlsSock, method, u, opts.headers || {}, timeoutMs, 'close');
      return res;
    } finally {
      try { if (!tlsSock.destroyed) tlsSock.destroy(); } catch { /* ignore */ }
    }
  });
}

// Persistent max-N-socket HTTP/1.1 keep-alive tunnel client per (px, origin)
function createKeepAliveSession(px, originUrl, maxSockets = 4) {
  const origin = new URL(originUrl);
  const hostname = origin.hostname;
  const port = origin.port ? parseInt(origin.port, 10) : (origin.protocol === 'https:' ? 443 : 80);
  const slots = [];
  const waiters = [];
  let closed = false;

  const destroySlot = (slot) => {
    const idx = slots.indexOf(slot);
    if (idx >= 0) slots.splice(idx, 1);
    try { if (slot.sock && !slot.sock.destroyed) slot.sock.destroy(); } catch { /* ignore */ }
    const next = waiters.shift();
    if (next) next();
  };

  const acquireSlot = async (timeoutMs) => {
    while (!closed) {
      for (const s of slots) {
        if (!s.busy && s.sock && !s.sock.destroyed && s.sock.writable) {
          s.busy = true;
          try { if (s.sock.ref) s.sock.ref(); } catch { /* ignore */ }
          return s;
        }
      }
      if (slots.length < maxSockets) {
        const slot = { sock: null, busy: true, lastUsed: Date.now() };
        slots.push(slot);
        try {
          slot.sock = await connectProxyTls(px, hostname, port, Math.min(timeoutMs, 3600));
          slot.sock.setTimeout(0);
          slot.sock.once('close', () => destroySlot(slot));
          slot.sock.once('error', () => destroySlot(slot));
          return slot;
        } catch (e) {
          destroySlot(slot);
          throw e;
        }
      }
      await new Promise((res) => waiters.push(res));
    }
    throw new Error('session closed');
  };

  const releaseSlot = (slot, kill = false) => {
    slot.busy = false;
    slot.lastUsed = Date.now();
    if (kill) destroySlot(slot);
    else {
      try { if (slot.sock && slot.sock.unref) slot.sock.unref(); } catch { /* ignore */ }
    }
    const next = waiters.shift();
    if (next) next();
  };

  async function request(targetUrl, rawOpts = {}, maxRedirects = 3) {
    if (px === 'direct') return fetchFollow('direct', targetUrl, rawOpts, maxRedirects);
    const opts = normalizeOpts(rawOpts);
    const timeoutMs = opts.timeoutMs || 4500;
    const reqDeadline = Date.now() + timeoutMs;
    let cur = targetUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const remHop = reqDeadline - Date.now();
      if (remHop < 150) throw new Error('keepalive request timeout');
      const u = new URL(cur);
      if (u.hostname !== hostname) {
        return fetchFollowPooled(px, cur, { ...rawOpts, timeoutMs: remHop }, maxRedirects - hop);
      }
      let res = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const remTry = reqDeadline - Date.now();
        if (attempt > 0 && remTry < 400) break;
        let slot;
        try {
          slot = await acquireSlot(remTry);
        } catch (e) {
          lastErr = e;
          break;
        }
        const remHttp = reqDeadline - Date.now();
        if (remHttp < 150) {
          releaseSlot(slot, true);
          lastErr = new Error('keepalive request timeout');
          break;
        }
        try {
          res = await http1RequestOnSocket(slot.sock, opts.method || 'GET', u, opts.headers || {}, remHttp, 'keep-alive');
          releaseSlot(slot, res.closeConn);
          break;
        } catch (e) {
          releaseSlot(slot, true);
          lastErr = e;
        }
      }
      if (!res) throw (lastErr || new Error('keepalive request failed'));
      if (hop < maxRedirects && res.status >= 300 && res.status < 400 && res.headers.location) {
        cur = new URL(res.headers.location.trim(), cur).href;
        continue;
      }
      res.finalUrl = cur;
      return res;
    }
    throw new Error('too many redirects');
  }

  function close() {
    closed = true;
    while (waiters.length) {
      const w = waiters.shift();
      if (w) w();
    }
    for (const s of [...slots]) destroySlot(s);
  }

  return { px, request, close };
}

// Shared keep-alive session cache for playback / CDN hosts (reuses TLS tunnels across master->child)
const _sharedSessions = new Map(); // key: px|origin -> { sess, at }
function getSharedSession(px, targetUrl) {
  const origin = new URL(targetUrl).origin;
  const key = `${px}|${origin}`;
  let entry = _sharedSessions.get(key);
  if (entry) {
    entry.at = Date.now();
    return entry.sess;
  }
  const sess = createKeepAliveSession(px, origin, 4);
  entry = { sess, at: Date.now() };
  _sharedSessions.set(key, entry);
  if (_sharedSessions.size > 240) {
    const oldestKey = _sharedSessions.keys().next().value;
    const old = _sharedSessions.get(oldestKey);
    _sharedSessions.delete(oldestKey);
    if (old && old.sess) old.sess.close();
  }
  return sess;
}

setInterval(() => {
  const cut = Date.now() - 45 * 1000;
  for (const [k, v] of _sharedSessions.entries()) {
    if (v.at < cut) {
      _sharedSessions.delete(k);
      try { v.sess.close(); } catch { /* ignore */ }
    }
  }
}, 20000).unref();

async function fetchFollowPooled(px, targetUrl, opts = {}, maxRedirects = 5) {
  if (px === 'direct') return fetchFollow('direct', targetUrl, opts, maxRedirects);
  let cur = targetUrl;
  for (let i = 0; i <= maxRedirects; i++) {
    const u = new URL(cur);
    if (u.protocol !== 'https:') {
      const res = await requestOnceViaProxy(px, cur, opts);
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        cur = new URL(res.headers.location.trim(), cur).href;
        continue;
      }
      res.finalUrl = cur;
      return res;
    }
    const sess = getSharedSession(px, cur);
    const res = await sess.request(cur, opts, 0);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      cur = new URL(res.headers.location.trim(), cur).href;
      continue;
    }
    res.finalUrl = cur;
    return res;
  }
  throw new Error('too many redirects');
}

async function fetchFollow(px, targetUrl, opts = {}, maxRedirects = 5) {
  let cur = targetUrl;
  for (let i = 0; i <= maxRedirects; i++) {
    const res = px === 'direct'
      ? await requestOnceDirect(cur, opts)
      : await requestOnceViaProxy(px, cur, opts);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      cur = new URL(res.headers.location.trim(), cur).href;
      continue;
    }
    res.finalUrl = cur;
    return res;
  }
  throw new Error('too many redirects');
}

// Stream proxy for large binary responses (e.g. MP4 Range requests or TS segments)
async function pipeFollow(px, targetUrl, clientReqHeaders, clientRes, maxRedirects = 5) {
  let cur = targetUrl;
  const method = (clientReqHeaders && clientReqHeaders._method === 'HEAD') ? 'HEAD' : 'GET';
  const reqHeaders = {
    'User-Agent': UA,
    Referer: 'https://bingebang.sx/',
    Origin: 'https://bingebang.sx',
  };
  if (clientReqHeaders && clientReqHeaders.range) reqHeaders.Range = clientReqHeaders.range;

  if (px === 'direct') {
    const ac = new AbortController();
    const hdrTimer = setTimeout(() => ac.abort(), 12000);
    let up;
    try {
      up = await fetch(cur, { method, headers: reqHeaders, redirect: 'follow', signal: ac.signal });
    } finally {
      clearTimeout(hdrTimer);
    }
    if (up.status >= 400) {
      try { if (up.body && up.body.cancel) await up.body.cancel(); } catch { /* ignore */ }
      throw new Error(`upstream ${up.status}`);
    }
    const outHdrs = {};
    for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = up.headers.get(k);
      if (v) outHdrs[k] = v;
    }
    outHdrs['access-control-allow-origin'] = '*';
    clientRes.writeHead(up.status, outHdrs);
    if (method === 'HEAD' || !up.body) {
      try { if (up.body && up.body.cancel) await up.body.cancel(); } catch { /* ignore */ }
      clientRes.end();
      return;
    }
    const onClose = () => {
      ac.abort();
      try { if (up.body && up.body.cancel) up.body.cancel(); } catch { /* ignore */ }
    };
    clientRes.once('close', onClose);
    const reader = up.body.getReader();
    try {
      while (true) {
        if (clientRes.destroyed || clientRes.writableEnded) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (!clientRes.writableEnded && value && value.length) {
          if (!clientRes.write(Buffer.from(value))) {
            await new Promise((r) => {
              if (clientRes.destroyed || clientRes.writableEnded) return r();
              const finishWait = () => {
                clientRes.off('drain', finishWait);
                clientRes.off('close', finishWait);
                r();
              };
              clientRes.once('drain', finishWait);
              clientRes.once('close', finishWait);
            });
          }
        }
      }
    } finally {
      clientRes.off('close', onClose);
    }
    if (!clientRes.writableEnded) clientRes.end();
    return;
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let u;
    try { u = new URL(cur); } catch (e) { throw e; }
    const isHttps = u.protocol === 'https:';
    const targetPort = u.port ? parseInt(u.port, 10) : (isHttps ? 443 : 80);

    const result = await new Promise((resHop, rejHop) => {
      let settled = false;
      const doneHop = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) rejHop(err);
        else resHop(val);
      };

      const onConnected = (sock) => {
        let raw = `${method} ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUser-Agent: ${UA}\r\nReferer: https://bingebang.sx/\r\nOrigin: https://bingebang.sx\r\nAccept-Encoding: identity\r\nConnection: close\r\n`;
        if (reqHeaders.Range) raw += `Range: ${reqHeaders.Range}\r\n`;
        sock.write(raw + '\r\n');

        let headerBuf = Buffer.alloc(0);
        let headersParsed = false;
        let redirectTo = null;
        let chunked = false;
        let chunkPending = Buffer.alloc(0);
        let expectedLen = -1;
        let receivedBody = 0;

        // Fail fast (5.5s) if upstream headers do not arrive; once headers arrive, allow 16s idle
        sock.setTimeout(5500, () => { sock.destroy(); doneHop(new Error('header timeout')); });

        const finishStream = () => {
          if (!clientRes.writableEnded) clientRes.end();
          sock.destroy();
          doneHop(null, { done: true });
        };

        sock.on('data', (chunk) => {
          if (!headersParsed) {
            headerBuf = Buffer.concat([headerBuf, chunk]);
            const sep = headerBuf.indexOf('\r\n\r\n');
            if (sep < 0) return;
            headersParsed = true;
            sock.setTimeout(16000, () => { sock.destroy(); doneHop(new Error('stream timeout')); });
            const { status, headers } = parseHeaders(headerBuf.slice(0, sep).toString('utf8'));
            const rest = headerBuf.slice(sep + 4);
            if (status >= 300 && status < 400 && headers.location) {
              redirectTo = new URL(headers.location.trim(), cur).href;
              sock.destroy();
              return doneHop(null, { redirectTo });
            }
            if (status >= 400) {
              sock.destroy();
              return doneHop(new Error(`upstream ${status}`));
            }
            chunked = (headers['transfer-encoding'] || '').toLowerCase().includes('chunked');
            if (!chunked && headers['content-length'] !== undefined) {
              const n = parseInt(headers['content-length'], 10);
              if (Number.isFinite(n) && n >= 0) expectedLen = n;
            }
            const outHdrs = {};
            for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
              if (headers[k]) outHdrs[k] = headers[k];
            }
            outHdrs['access-control-allow-origin'] = '*';
            if (!clientRes.headersSent) clientRes.writeHead(status || 200, outHdrs);
            if (method === 'HEAD') return finishStream();
            const writeBackpressure = (buf) => {
              if (clientRes.writableEnded || !buf || !buf.length) return;
              if (!clientRes.write(buf) && !sock.destroyed) {
                sock.pause();
                clientRes.once('drain', () => {
                  if (!sock.destroyed) sock.resume();
                });
              }
            };
            if (rest.length) {
              if (!chunked) {
                writeBackpressure(rest);
                receivedBody += rest.length;
              } else {
                chunkPending = Buffer.concat([chunkPending, rest]);
              }
            }
            if (expectedLen >= 0 && receivedBody >= expectedLen) return finishStream();
          } else {
            if (!chunked) {
              if (!clientRes.writableEnded && !clientRes.write(chunk) && !sock.destroyed) {
                sock.pause();
                clientRes.once('drain', () => {
                  if (!sock.destroyed) sock.resume();
                });
              }
              receivedBody += chunk.length;
              if (expectedLen >= 0 && receivedBody >= expectedLen) return finishStream();
            } else {
              chunkPending = Buffer.concat([chunkPending, chunk]);
              while (true) {
                const nl = chunkPending.indexOf('\r\n');
                if (nl < 0) break;
                const len = parseInt(chunkPending.slice(0, nl).toString('utf8').split(';')[0].trim(), 16);
                if (!Number.isFinite(len)) { chunkPending = Buffer.alloc(0); break; }
                if (len === 0) return finishStream();
                if (chunkPending.length < nl + 2 + len + 2) break;
                if (!clientRes.writableEnded && !clientRes.write(chunkPending.slice(nl + 2, nl + 2 + len)) && !sock.destroyed) {
                  sock.pause();
                  clientRes.once('drain', () => {
                    if (!sock.destroyed) sock.resume();
                  });
                }
                chunkPending = chunkPending.slice(nl + 2 + len + 2);
              }
            }
          }
        });
        clientRes.once('close', () => { try { sock.destroy(); } catch {} doneHop(null, { done: true }); });
        sock.on('end', () => {
          if (redirectTo) return;
          if (!headersParsed) return doneHop(new Error('empty response'));
          if (!clientRes.writableEnded) clientRes.end();
          doneHop(null, { done: true });
        });
        sock.on('error', (e) => {
          if (redirectTo) return;
          doneHop(e);
        });
      };

      (isHttps ? connectProxyTls(px, u.hostname, targetPort, 4500) : openTunnelSocket(px, u.hostname, targetPort, 4500))
        .then((sock) => onConnected(sock))
        .catch((e) => doneHop(e));
    });

    if (result.redirectTo) {
      cur = result.redirectTo;
      continue;
    }
    return;
  }
  throw new Error('too many redirects');
}

async function testProxyForBingeBang(px, testUrl = 'https://bingebang.sx/movie/play/inception-2010-uyknsn') {
  const t0 = Date.now();
  const sess = createKeepAliveSession(px, testUrl, 2);
  try {
    const res = await sess.request(testUrl, { headers: { Referer: 'https://bingebang.sx/' }, timeoutMs: 3200 }, 3);
    const html = res.body.toString('utf8');
    const ticket = res.status === 200 ? extractTicketFromPlayHtml(html) : '';
    if (!ticket) {
      return { px, ms: Date.now() - t0, ok: false, reason: `play=${res.status}` };
    }
    const hdrs = {
      Accept: 'application/json, text/plain, */*',
      Referer: testUrl,
      Origin: 'https://bingebang.sx',
      'X-BB-Player': '1',
      'X-BB-Ticket': ticket,
    };
    const srcRes = await sess.request('https://bingebang.sx/api/player/sources', {
      headers: hdrs,
      timeoutMs: 3200,
    }, 2);
    if (srcRes.status === 429) {
      return { px, ms: Date.now() - t0, ok: false, reason: 'sources=429', cooldownMs: 15 * 60 * 1000 };
    }
    if (srcRes.status !== 200) {
      return { px, ms: Date.now() - t0, ok: false, reason: `sources=${srcRes.status}` };
    }
    const payload = JSON.parse(decryptBbPayloadQuick(srcRes.body.toString('utf8'), ticket));
    if (payload && payload.error === 'rate_limited') {
      return { px, ms: Date.now() - t0, ok: false, reason: 'rate_limited', cooldownMs: 15 * 60 * 1000 };
    }
    const servers = Array.isArray(payload && payload.servers) ? payload.servers : [];
    if (!servers.length) {
      return { px, ms: Date.now() - t0, ok: false, reason: 'empty' };
    }

    // Verify multi-connection + CDN static-egress reliability by resolving 1 HLS server
    // and fetching its master.m3u8 over an independent pooled connection.
    const hlsPick = servers.find((s) => s && s.source_url && /sirius|nashira|yildun|markab|vega|mira/i.test(String(s.label || '')))
      || servers.find((s) => s && s.source_url);
    if (hlsPick) {
      const rRes = await sess.request(`https://bingebang.sx/api/player/resolve?src=${encodeURIComponent(hlsPick.source_url)}`, {
        headers: hdrs,
        timeoutMs: 2800,
      }, 2).catch(() => null);
      if (rRes && rRes.status === 200) {
        const rData = JSON.parse(decryptBbPayloadQuick(rRes.body.toString('utf8'), ticket));
        const rawU = rData && rData.url;
        if (rawU && rData.type === 'hls') {
          const mRes = await fetchFollowPooled(px, rawU, {
            headers: { Referer: 'https://bingebang.sx/', Origin: 'https://bingebang.sx' },
            timeoutMs: 3600,
          }, 3).catch(() => null);
          const mBody = mRes && mRes.body ? mRes.body.toString('utf8') : '';
          if (!mRes || mRes.status !== 200 || !mBody.includes('#EXTM3U')) {
            return { px, ms: Date.now() - t0, ok: false, reason: `m3u8=${mRes ? mRes.status : 'err'}` };
          }
        }
      }
    }

    const ms = Date.now() - t0;
    if (ms > 6500) {
      return { px, ms, ok: false, reason: 'slow' };
    }
    return { px, ms, ok: true };
  } catch (e) {
    return { px, ms: Date.now() - t0, ok: false, reason: e.message };
  } finally {
    sess.close();
  }
}

function recordGoodProxy(rawPx, ms) {
  const px = canonPx(rawPx);
  if (!px || isCooledDown(px)) return;
  if (Number(ms) > 6800) return;
  const idx = _good.findIndex((x) => x.px === px);
  const prev = idx >= 0 ? _good[idx] : null;
  const entry = {
    px,
    ms: ms || 500,
    okAt: Date.now(),
    fails: 0,
    searchOk: prev ? prev.searchOk : undefined,
  };
  if (idx >= 0) _good[idx] = entry;
  else _good.push(entry);
  sortGoodPool();
  if (_good.length > MAX_GOOD) _good.length = MAX_GOOD;
}

function recordSearchOk(rawPx, ok) {
  const px = canonPx(rawPx);
  const cur = _good.find((x) => x.px === px);
  if (!cur) return;
  if (ok) {
    cur.searchOk = true;
    cur.searchFails = 0;
  } else {
    cur.searchFails = (cur.searchFails || 0) + 1;
    if (cur.searchOk !== true || cur.searchFails >= 2) {
      cur.searchOk = false;
    }
  }
}

function isVerifiedGood(rawPx) {
  const px = canonPx(rawPx);
  return _good.some((x) => x.px === px);
}

function markBadProxy(rawPx, cooldownMs = 3 * 60 * 1000) {
  const px = canonPx(rawPx);
  const idx = _good.findIndex((x) => x.px === px);
  if (idx >= 0) {
    if (cooldownMs < 5 * 60 * 1000 && (_good[idx].fails || 0) < 1) {
      _good[idx].fails = (_good[idx].fails || 0) + 1;
      sortGoodPool();
      return;
    }
    _good.splice(idx, 1);
  }
  if (px && px !== 'direct' && cooldownMs > 0) {
    _cooldown.set(px, Date.now() + cooldownMs);
  }
}

async function fetchPublicProxyCandidates() {
  const t1Socks5Urls = [
    'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/socks5.txt',
    'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/socks5.txt',
    'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=4000&country=all',
    'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks5&proxy_format=ipport&format=text&timeout=5000',
    'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
    'https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt',
    'https://raw.githubusercontent.com/zloi-user/hideip.me/main/socks5.txt',
    'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt',
    'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt',
    'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks5.txt',
    'https://raw.githubusercontent.com/Zaeem20/FREE_PROXIES_LIST/master/socks5.txt',
  ];
  const t1HttpUrls = [
    'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/http.txt',
    'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&timeout=5000',
    'https://free-proxy-list.net/ssl-proxy.html',
    'https://free-proxy-list.net/',
    'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
    'https://raw.githubusercontent.com/prxchk/proxy-list/main/http.txt',
    'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt',
    'https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt',
    'https://raw.githubusercontent.com/Zaeem20/FREE_PROXIES_LIST/master/http.txt',
    'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt',
    'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/http.txt',
    'https://raw.githubusercontent.com/Thordata/awesome-free-proxy-list/main/proxies/http.txt',
    'https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt',
  ];
  const t2Socks5Urls = [
    'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
    'https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt',
    'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt',
    'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt',
  ];
  const t2HttpUrls = [
    'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
    'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
    'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt',
  ];
  const seen = new Set(SEED_PROXIES);
  const t1Socks = [];
  const t1Http = [];
  const t2Socks = [];
  const t2Http = [];
  const rxIpPort = /\b(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\b/g;
  const rxTdPair = /((?:\d{1,3}\.){3}\d{1,3})\s*<\/td>\s*<td[^>]*>\s*(\d{2,5})\b/g;
  const fetchList = async (u, prefix, dest) => {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(3500) });
      if (!r.ok) return;
      const txt = await r.text();
      const addVal = (hp) => {
        const val = `${prefix}${hp}`;
        if (!seen.has(val)) {
          seen.add(val);
          dest.push(val);
        }
      };
      let m;
      rxIpPort.lastIndex = 0;
      while ((m = rxIpPort.exec(txt)) !== null) addVal(m[1]);
      if (txt.includes('<td')) {
        rxTdPair.lastIndex = 0;
        while ((m = rxTdPair.exec(txt)) !== null) {
          const p = Number(m[2]);
          if (p >= 20 && p <= 65535) addVal(`${m[1]}:${p}`);
        }
      }
    } catch { /* ignore */ }
  };
  await Promise.all([
    ...t1Socks5Urls.map((u) => fetchList(u, 'socks5://', t1Socks)),
    ...t1HttpUrls.map((u) => fetchList(u, '', t1Http)),
    ...t2Socks5Urls.map((u) => fetchList(u, 'socks5://', t2Socks)),
    ...t2HttpUrls.map((u) => fetchList(u, '', t2Http)),
  ]);
  const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  };
  shuffle(t1Socks);
  shuffle(t1Http);
  shuffle(t2Socks);
  shuffle(t2Http);
  // Curated T1 lists first (highest pass rate), then bulk T2 lists
  return [...t1Socks, ...t1Http, ...t2Socks, ...t2Http];
}

const _poolWaiters = [];
function notifyPoolWaiters() {
  while (_poolWaiters.length) {
    const fn = _poolWaiters.shift();
    if (fn) fn();
  }
}

async function refreshPool(force = false) {
  mergeVerifiedFile();
  if (_refreshing) return _refreshing;
  const freshLoaded = _good.filter((g) => Date.now() - (g.okAt || 0) < 5 * 60 * 1000).length;
  if (!force && ((Date.now() - _lastRefresh < 5 * 60 * 1000 && _good.length >= 45) || freshLoaded >= 45)) {
    return _good;
  }

  const probeAndRecord = async (p, defaultCooldownMs = 0) => {
    const r = await testProxyForBingeBang(p);
    if (r.ok) {
      recordGoodProxy(r.px, r.ms);
      notifyPoolWaiters();
    } else if (r.cooldownMs || defaultCooldownMs) {
      markBadProxy(r.px, r.cooldownMs || defaultCooldownMs);
    }
    return r;
  };

  _refreshing = (async () => {
    _lastRefresh = Date.now();
    const directJob = testProxyForBingeBang('direct').then((dir) => {
      _directState = { checkedAt: Date.now(), ok: dir.ok };
      if (dir.ok) notifyPoolWaiters();
      return dir;
    });
    const recheckJob = Promise.all(
      _good.slice(0, 24).map((g) => probeAndRecord(g.px, 2 * 60 * 1000))
    );
    let extraSeeds = [];
    try {
      const mrPool = require('./miruro-pool');
      extraSeeds = mrPool.getFastNodes(40).map((px) => canonPx(px));
    } catch { /* ignore */ }
    try {
      const mrDisk = JSON.parse(fs.readFileSync(path.join(__dirname, 'miruro_px_verified.json'), 'utf8'));
      if (mrDisk && typeof mrDisk === 'object') {
        for (const px of Object.keys(mrDisk).slice(0, 60)) extraSeeds.push(canonPx(px));
      }
    } catch { /* ignore */ }
    const allSeeds = [...new Set([...SEED_PROXIES, ...extraSeeds])].filter((p) => p && !isCooledDown(p));
    const seedJob = Promise.all(
      allSeeds.map((p) => probeAndRecord(p, 0))
    );
    const pubJob = (async () => {
      const candidates = await fetchPublicProxyCandidates();
      if (_directState.ok || _good.length >= 100 || !candidates.length) return;
      // Pipeline Stage 1 (fast 1300ms TLS pre-filter) directly into Stage 2 (BingeBang + CDN check)
      const queue = [];
      let scanDone = false;
      const qWaiters = [];
      const wakeQ = () => {
        while (qWaiters.length) {
          const fn = qWaiters.shift();
          if (fn) fn();
        }
      };
      const limit = Math.min(candidates.length, 4500);
      let idx = 0;
      let stage2Probed = 0;
      let earlyStop = false;
      const stage1 = Promise.all(Array.from({ length: 48 }, async () => {
        while (idx < limit && !earlyStop && !_directState.ok && _good.length < 100) {
          const px = candidates[idx++];
          if (isCooledDown(px)) continue;
          try {
            const s = await connectProxyTls(px, 'bingebang.sx', 443, 1300);
            try { s.destroy(); } catch { /* ignore */ }
            queue.push(px);
            wakeQ();
          } catch { /* ignore */ }
        }
      })).finally(() => {
        scanDone = true;
        wakeQ();
      });
      const stage2 = Promise.all(Array.from({ length: 18 }, async () => {
        while (!earlyStop && !_directState.ok && _good.length < 100) {
          const px = queue.shift();
          if (px) {
            await probeAndRecord(px, 0);
            stage2Probed++;
            if (stage2Probed >= 160 && _good.length === 0) {
              earlyStop = true;
              scanDone = true;
              wakeQ();
              break;
            }
            continue;
          }
          if (scanDone) break;
          await new Promise((res) => qWaiters.push(res));
        }
      }));
      await Promise.all([stage1, stage2]);
    })();
    await Promise.all([directJob, recheckJob, seedJob, pubJob]);
    saveCachedPool();
    notifyPoolWaiters();
    return _good;
  })().finally(() => {
    _refreshing = null;
    notifyPoolWaiters();
  });

  return _refreshing;
}

async function getWorkingCandidates() {
  mergeVerifiedFile();
  const out = [];
  if (_good.length === 0 && !_directState.ok) {
    const recentlyScanned = _lastRefresh && (Date.now() - _lastRefresh < 45000);
    if (!recentlyScanned) refreshPool(true).catch(() => {});
    const waitBudget = recentlyScanned ? 0 : 2600;
    const waitStart = Date.now();
    while (_good.length < 2 && !_directState.ok && _refreshing && Date.now() - waitStart < waitBudget) {
      await new Promise((res) => {
        let timer;
        const wake = () => { clearTimeout(timer); res(); };
        timer = setTimeout(() => {
          const i = _poolWaiters.indexOf(wake);
          if (i >= 0) _poolWaiters.splice(i, 1);
          res();
        }, Math.max(50, waitBudget - (Date.now() - waitStart)));
        _poolWaiters.push(wake);
      });
    }
  } else if (_good.length < 45) {
    refreshPool(false).catch(() => {});
  }
  if (_directState.ok) out.push('direct');
  // Tier active proxies: always anchor top-fastest 0-fail proxies in batch 1 (light rotation among top 18),
  // then round-robin the remaining fast proxies so batch 1 never lacks a <2s egress.
  const activeGood = _good.filter((g) => !isCooledDown(g.px));
  const fastGood = activeGood.filter((g) => (g.fails || 0) === 0 && g.ms <= 3600);
  const medGood = activeGood.filter((g) => (g.fails || 0) === 0 && g.ms > 3600 && g.ms <= 5400);
  const slowGood = activeGood.filter((g) => (g.fails || 0) > 0 || g.ms > 5400);
  if (fastGood.length) {
    const topBand = Math.min(fastGood.length, 18);
    const topStart = _rr % topBand;
    for (let i = 0; i < Math.min(6, topBand); i++) {
      const px = fastGood[(topStart + i) % topBand].px;
      if (!out.includes(px)) out.push(px);
    }
    const start = (_rr++) % fastGood.length;
    for (let i = 0; i < fastGood.length; i++) {
      const px = fastGood[(start + i) % fastGood.length].px;
      if (!out.includes(px)) out.push(px);
    }
  }
  for (const g of medGood) {
    if (!out.includes(g.px)) out.push(g.px);
  }
  for (const g of slowGood) {
    if (!out.includes(g.px)) out.push(g.px);
  }
  for (const s of SEED_PROXIES) {
    if (!isCooledDown(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

function getSearchCandidates(limit = 18) {
  mergeVerifiedFile();
  const active = _good.filter((g) => !isCooledDown(g.px));
  const verifiedSearch = active.filter((g) => g.searchOk === true);
  const nonSocks4145 = active.filter((g) => g.searchOk !== false && !/:4145$/.test(g.px) && !verifiedSearch.includes(g));
  const unknownSearch = active.filter((g) => g.searchOk === undefined && !verifiedSearch.includes(g) && !nonSocks4145.includes(g));
  const out = [];
  if (verifiedSearch.length) {
    const start = (_rrSearch++) % verifiedSearch.length;
    for (let i = 0; i < verifiedSearch.length && out.length < limit; i++) {
      out.push(verifiedSearch[(start + i) % verifiedSearch.length].px);
    }
  }
  for (const g of [...nonSocks4145, ...unknownSearch]) {
    if (out.length >= limit) break;
    if (!out.includes(g.px)) out.push(g.px);
  }
  for (const s of SEED_PROXIES) {
    if (out.length >= limit) break;
    if (!/:4145$/.test(s) && !isCooledDown(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

function startDaemon() {
  if (process.env.BB_DAEMON === '0' || _daemonChild) return;
  try {
    const pid = Number(String(fs.readFileSync(DAEMON_PID_FILE, 'utf8')).trim());
    if (pid > 1 && pid !== process.pid) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const killOwn = () => {
    try { if (_daemonChild && _daemonChild.pid) _daemonChild.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.unlinkSync(DAEMON_PID_FILE); } catch { /* ignore */ }
  };
  process.on('exit', killOwn);

  const spawnIt = () => {
    if (process.env.BB_DAEMON === '0') return;
    try {
      const ch = cp.spawn(process.execPath, [path.join(__dirname, 'bb-pool-daemon.js')], {
        cwd: __dirname,
        stdio: 'ignore',
        detached: false,
        env: Object.assign({}, process.env, {
          BB_S1W: process.env.BB_S1W || '128',
          BB_S2W: process.env.BB_S2W || '32',
          BB_DN: process.env.BB_DN || '3500',
          BB_DMS: process.env.BB_DMS || '180000',
          BB_MAX: process.env.BB_MAX || '300',
        }),
      });
      _daemonChild = ch;
      try { fs.writeFileSync(DAEMON_PID_FILE, String(ch.pid)); } catch { /* ignore */ }
      ch.on('exit', () => {
        if (_daemonChild === ch) _daemonChild = null;
        const t = setTimeout(spawnIt, 60000);
        if (t.unref) t.unref();
      });
      ch.on('error', () => { /* ignore */ });
    } catch { /* ignore */ }
  };

  const bootTimer = setTimeout(spawnIt, 500);
  if (bootTimer.unref) bootTimer.unref();

  if (!_mergeTimer) {
    _mergeTimer = setInterval(mergeVerifiedFile, 30000);
    if (_mergeTimer.unref) _mergeTimer.unref();
  }
}

function poolStatus() {
  mergeVerifiedFile();
  return {
    directOk: _directState.ok,
    directCheckedAt: _directState.checkedAt,
    totalGood: _good.length,
    searchCapable: _good.filter((g) => g.searchOk === true).length,
    daemonPid: _daemonChild ? _daemonChild.pid : null,
    goodProxies: _good.slice(0, 60),
  };
}

module.exports = {
  UA,
  SEED_PROXIES,
  canonPx,
  fetchFollow,
  fetchFollowPooled,
  getSharedSession,
  pipeFollow,
  createKeepAliveSession,
  testProxyForBingeBang,
  refreshPool,
  mergeVerifiedFile,
  startDaemon,
  getWorkingCandidates,
  getSearchCandidates,
  recordGoodProxy,
  recordSearchOk,
  isVerifiedGood,
  markBadProxy,
  poolStatus,
};
