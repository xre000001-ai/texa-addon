'use strict';

// Always-active multi-node proxy pool for Miruro (modeled after vidy-addon).
// Supports HTTP CONNECT + SOCKS5 + optional direct (when unblocked), EWMA scoring,
// per-node quarantine/ban, daemon file merging, and N-way parallel racing across Miruro mirrors.

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const cp = require('node:child_process');

const VERIFIED_FILE = process.env.MIRURO_POOL_FILE || path.join(__dirname, 'miruro_px_verified.json');
const DAEMON_PID_FILE = path.join(__dirname, '.miruro_daemon.pid');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const MIRURO_HOSTS = ['miruro.tv', 'miruro.to', 'miruro.bz'];

const SEED_PROXIES = [
  'http://103.237.102.191:11111',
  'http://176.111.37.5:39811',
  'http://81.27.101.176:443',
  'http://213.165.43.9:3128',
  'http://178.173.249.134:3128',
  'http://80.211.24.177:3128',
  'socks5://91.107.179.68:10809',
  'http://185.191.239.248:3128',
  'http://70.61.188.34:3128',
  'http://50.238.106.26:3128',
  'http://52.128.238.98:18080',
  'http://216.125.18.67:3128',
  'socks5://216.105.128.144:4145',
  'socks5://184.178.172.18:15280',
  'socks5://98.170.57.241:4145',
  'socks5://184.178.172.14:4145',
  'http://128.199.116.219:9090',
  'http://152.42.170.187:9090',
  'http://146.190.80.158:9090',
  'socks5://184.181.217.201:4145',
];

const _nodes = new Map(); // px -> { px, ms, ts, ok, fail, streakFail, banUntil }
const _dropped = new Set();
let _directState = { checkedAt: 0, ok: false };
let _rrMirror = 0;
let _rrNode = 0;
let _refreshing = null;
let _lastRefresh = 0;
let _daemonChild = null;
let _mergeTimer = null;

function ensureNode(px, initMs = 2400) {
  let n = _nodes.get(px);
  if (!n) {
    n = { px, ms: initMs, ts: 0, ok: 0, fail: 0, streakFail: 0, banUntil: 0 };
    _nodes.set(px, n);
  }
  return n;
}

for (const px of SEED_PROXIES) ensureNode(px, 2200);

function mergeVerifiedFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(VERIFIED_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return 0;
    const now = Date.now();
    const maxMs = Number(process.env.MPOOL_MSMAX || 2600);
    const maxAge = _nodes.size <= SEED_PROXIES.length ? 30 * 24 * 3600 * 1000 : 4 * 3600 * 1000;
    let added = 0;
    for (const [px, info] of Object.entries(raw)) {
      if (_dropped.has(px) || !info) continue;
      const ms = Number(info.ms) || 2500;
      const ts = Number(info.ts) || 0;
      if (ms > maxMs || (ts && now - ts > maxAge)) continue;
      const cur = _nodes.get(px);
      if (!cur) {
        _nodes.set(px, {
          px,
          ms,
          ts,
          ok: Number(info.ok) || 1,
          fail: 0,
          streakFail: 0,
          banUntil: 0,
        });
        added++;
      } else if (ts > cur.ts && cur.banUntil <= now) {
        cur.ms = Math.round(cur.ms * 0.4 + ms * 0.6);
        cur.ts = ts;
      }
    }
    return added;
  } catch {
    return 0;
  }
}

mergeVerifiedFile();

function recordSuccess(px, ms) {
  if (px === 'direct') {
    _directState = { checkedAt: Date.now(), ok: true };
    return;
  }
  const n = ensureNode(px, ms);
  n.ms = n.ok > 0 ? Math.round(n.ms * 0.6 + ms * 0.4) : ms;
  n.ts = Date.now();
  n.ok++;
  n.streakFail = 0;
  n.banUntil = 0;
}

function recordFailure(px, cooldownMs = 90000) {
  if (px === 'direct') {
    _directState = { checkedAt: Date.now(), ok: false };
    return;
  }
  const n = ensureNode(px);
  n.fail++;
  n.streakFail++;
  if (n.streakFail >= 6 && n.ok === 0 && !SEED_PROXIES.includes(px)) {
    _dropped.add(px);
    _nodes.delete(px);
    return;
  }
  if (n.streakFail >= 2 || cooldownMs >= 120000) {
    n.banUntil = Date.now() + cooldownMs;
  }
}

function nodeScore(n) {
  const failPenalty = n.streakFail * 1500 + (n.ok === 0 ? 900 : 0);
  const agePenalty = n.ts ? Math.min(800, Math.floor((Date.now() - n.ts) / 60000) * 15) : 700;
  return n.ms + failPenalty + agePenalty;
}

function parseProxySpec(px) {
  const s = String(px || '').trim();
  if (s.startsWith('socks5://')) {
    const rest = s.slice(9);
    const i = rest.lastIndexOf(':');
    return { type: 'socks5', host: rest.slice(0, i), port: parseInt(rest.slice(i + 1), 10) || 1080 };
  }
  const rest = s.replace(/^https?:\/\//i, '');
  const i = rest.lastIndexOf(':');
  return { type: 'http', host: rest.slice(0, i), port: parseInt(rest.slice(i + 1), 10) || 8080 };
}

function openTunnel(px, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const spec = parseProxySpec(px);
    if (!spec.host || !spec.port) return reject(new Error('bad-proxy'));
    const sock = net.connect({ host: spec.host, port: spec.port });
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { sock.destroy(); } catch { /* ignore */ }
        reject(new Error('tunnel-timeout'));
      }
    }, timeoutMs);
    const bail = (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* ignore */ }
        reject(err);
      }
    };
    sock.once('error', bail);

    if (spec.type === 'http') {
      let buf = Buffer.alloc(0);
      sock.once('connect', () => {
        sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
      });
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (buf.length > 4096) bail(new Error('connect-oversize'));
          return;
        }
        sock.removeListener('data', onData);
        const head = buf.subarray(0, idx).toString('latin1');
        if (!/^HTTP\/1\.[01] 200\b/.test(head)) return bail(new Error('connect-refused'));
        done = true;
        clearTimeout(timer);
        sock.removeListener('error', bail);
        const leftover = buf.subarray(idx + 4);
        if (leftover.length) sock.unshift(leftover);
        resolve(sock);
      };
      sock.on('data', onData);
    } else {
      let step = 0;
      let buf = Buffer.alloc(0);
      sock.once('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (step === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05 || buf[1] !== 0x00) return bail(new Error('socks-auth'));
          buf = buf.subarray(2);
          step = 1;
          const hBuf = Buffer.from(targetHost, 'utf8');
          const req = Buffer.alloc(7 + hBuf.length);
          req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03; req[4] = hBuf.length;
          hBuf.copy(req, 5);
          req.writeUInt16BE(targetPort, 5 + hBuf.length);
          sock.write(req);
        } else if (step === 1) {
          if (buf.length < 4) return;
          if (buf[1] !== 0x00) return bail(new Error(`socks-err-${buf[1]}`));
          const atyp = buf[3];
          const need = atyp === 1 ? 10 : atyp === 4 ? 22 : (5 + (buf[4] || 0) + 2);
          if (buf.length < need) return;
          sock.removeListener('data', onData);
          done = true;
          clearTimeout(timer);
          sock.removeListener('error', bail);
          const leftover = buf.subarray(need);
          if (leftover.length) sock.unshift(leftover);
          resolve(sock);
        }
      };
      sock.on('data', onData);
    }
  });
}

function decodeChunked(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i);
    if (nl < 0) break;
    const sz = parseInt(buf.subarray(i, nl).toString('ascii').split(';')[0], 16);
    if (!Number.isFinite(sz) || sz <= 0) break;
    const start = nl + 2;
    const end = Math.min(start + sz, buf.length);
    out.push(buf.subarray(start, end));
    i = end + 2;
  }
  return Buffer.concat(out);
}

function parseHttpHeaders(headStr) {
  const lines = headStr.split('\r\n');
  const m = /HTTP\/1\.[01]\s+(\d+)/.exec(lines[0] || '');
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

function decompress(buf, enc) {
  if (!enc) return buf;
  const e = enc.toLowerCase();
  try {
    if (e.includes('gzip')) return zlib.gunzipSync(buf);
    if (e.includes('deflate')) return zlib.inflateSync(buf);
    if (e.includes('br')) return zlib.brotliDecompressSync(buf);
  } catch { /* ignore */ }
  return buf;
}

async function fetchViaProxy(px, urlStr, opts = {}) {
  const timeoutMs = opts.timeoutMs || 5000;
  const method = String(opts.method || 'GET').toUpperCase();
  const reqBody = opts.body !== undefined && opts.body !== null ? String(opts.body) : '';
  if (px === 'direct') {
    const res = await fetch(urlStr, {
      method,
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(opts.headers || {}),
      },
      ...(reqBody && method !== 'GET' && method !== 'HEAD' ? { body: reqBody } : {}),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = Buffer.from(await res.arrayBuffer());
    const headers = Object.create(null);
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    return { status: res.status, headers, body, finalUrl: res.url || urlStr };
  }

  const u = new URL(urlStr);
  const port = parseInt(u.port, 10) || (u.protocol === 'https:' ? 443 : 80);
  const t0 = Date.now();
  const sock = await openTunnel(px, u.hostname, port, Math.min(2400, timeoutMs));

  return new Promise((resolve, reject) => {
    let done = false;
    let streamSock = sock;
    const cleanup = () => {
      try { streamSock.destroy(); } catch { /* ignore */ }
      try { sock.destroy(); } catch { /* ignore */ }
    };
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        cleanup();
        reject(new Error('http-timeout'));
      }
    }, Math.max(800, timeoutMs - (Date.now() - t0)));

    if (opts.signal) {
      if (opts.signal.aborted) {
        done = true;
        clearTimeout(timer);
        cleanup();
        return reject(new Error('aborted'));
      }
      opts.signal.addEventListener('abort', () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          cleanup();
          reject(new Error('aborted'));
        }
      }, { once: true });
    }

    const bail = (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        cleanup();
        reject(err);
      }
    };

    const sendReq = (s) => {
      const hdrs = {
        Host: u.host,
        'User-Agent': UA,
        Accept: 'application/json, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip',
        Connection: 'close',
        ...(opts.headers || {}),
      };
      if (reqBody && method !== 'GET' && method !== 'HEAD' && !hdrs['Content-Length'] && !hdrs['content-length']) {
        hdrs['Content-Length'] = String(Buffer.byteLength(reqBody, 'utf8'));
      }
      const reqRaw = `${method} ${u.pathname}${u.search} HTTP/1.1\r\n` +
        Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n' +
        (reqBody && method !== 'GET' && method !== 'HEAD' ? reqBody : '');
      s.write(reqRaw);
      const chunks = [];
      s.on('data', (c) => chunks.push(c));
      s.on('end', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const full = Buffer.concat(chunks);
        const sep = full.indexOf('\r\n\r\n');
        if (sep < 0) return reject(new Error('socket-eof'));
        const { status, headers } = parseHttpHeaders(full.subarray(0, sep).toString('latin1'));
        let body = full.subarray(sep + 4);
        if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
          body = decodeChunked(body);
        }
        body = decompress(body, headers['content-encoding']);
        resolve({ status, headers, body, finalUrl: urlStr });
      });
      s.on('error', bail);
    };

    if (u.protocol === 'https:') {
      const ts = tls.connect({ socket: sock, servername: u.hostname, rejectUnauthorized: false }, () => {
        sendReq(ts);
      });
      streamSock = ts;
      ts.once('error', bail);
    } else {
      sendReq(sock);
    }
  });
}

function selectRaceNodes(n = 6, exclude = null) {
  const now = Date.now();
  const verified = [..._nodes.values()].filter((x) => x.ok > 0 && x.banUntil <= now && (!exclude || !exclude.has(x.px)));
  const avail = verified.length >= n
    ? verified
    : [..._nodes.values()].filter((x) => x.banUntil <= now && (!exclude || !exclude.has(x.px)));
  avail.sort((a, b) => nodeScore(a) - nodeScore(b));
  let list = avail;
  if (list.length < n) {
    const extra = [..._nodes.values()]
      .filter((x) => x.banUntil > now && x.ok > 0 && (!exclude || !exclude.has(x.px)) && !avail.includes(x))
      .sort((a, b) => nodeScore(a) - nodeScore(b));
    list = [...avail, ...extra];
  }
  if (!list.length) list = [..._nodes.values()].filter((x) => !exclude || !exclude.has(x.px));
  if (!list.length) return [];

  // Pick across top healthy band + diversify with SOCKS5/lower-band nodes so dead HTTP batches never stall Wave 1
  const picked = [];
  const start = (_rrNode++) % Math.min(list.length, 3);
  const socks = list.filter((x) => x.px.startsWith('socks5://'));
  const httpList = list.filter((x) => !x.px.startsWith('socks5://'));
  const sWant = Math.min(socks.length, Math.max(2, Math.ceil(n / 3)));
  for (let i = 0; i < socks.length && picked.length < sWant; i++) {
    const cand = socks[(start + i) % socks.length];
    if (cand && !picked.includes(cand.px)) picked.push(cand.px);
  }
  for (let i = 0; i < httpList.length && picked.length < n; i++) {
    const cand = httpList[(start + i) % httpList.length];
    if (cand && !picked.includes(cand.px)) picked.push(cand.px);
  }
  for (let i = 0; i < list.length && picked.length < n; i++) {
    const cand = list[(start + i) % list.length];
    if (cand && !picked.includes(cand.px)) picked.push(cand.px);
  }
  const directValid = (_directState.ok || _directState.checkedAt === 0) && (!exclude || !exclude.has('direct'));
  if (directValid && picked.length) {
    picked.unshift('direct');
  } else if (directValid) {
    picked.push('direct');
  }
  return picked;
}

function raceWave(candidates, buildPathOrUrl, opts, startMirror, waveTimeoutMs) {
  const acceptFn = opts.accept || ((r) => r && r.status === 200 && r.body && r.body.length > 20);
  const ac = new AbortController();
  return new Promise((resolve, reject) => {
    let settled = false;
    let pending = candidates.length;
    let lastErr = new Error('miruro-all-failed');

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ac.abort();
        reject(lastErr);
      }
    }, waveTimeoutMs);

    candidates.forEach((px, idx) => {
      const host = MIRURO_HOSTS[(startMirror + idx) % MIRURO_HOSTS.length];
      const url = typeof buildPathOrUrl === 'function'
        ? buildPathOrUrl(host)
        : `https://${host}${buildPathOrUrl.startsWith('/') ? '' : '/'}${buildPathOrUrl}`;
      const t0 = Date.now();

      fetchViaProxy(px, url, {
        headers: opts.headers,
        timeoutMs: Math.max(500, waveTimeoutMs - 60),
        signal: ac.signal,
      }).then((res) => {
        const ms = Date.now() - t0;
        const rawTxt = res && res.body ? res.body.slice(0, 200).toString('utf8') : '';
        if (!/REMOTE_ADDR\s*=/i.test(rawTxt) && acceptFn(res)) {
          recordSuccess(px, ms);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            ac.abort();
            resolve({ ...res, px, mirror: host, ms });
          }
          return;
        }
        const isCf = res && (res.status === 403 || res.status === 429);
        recordFailure(px, isCf ? 5 * 60 * 1000 : 90 * 1000);
        lastErr = new Error(`http-${res ? res.status : 0}`);
      }).catch((err) => {
        if (!settled && err && err.message !== 'aborted') {
          recordFailure(px, 90 * 1000);
          lastErr = err;
        }
      }).finally(() => {
        pending--;
        if (!settled && pending <= 0) {
          settled = true;
          clearTimeout(timer);
          reject(lastErr);
        }
      });
    });
  });
}

async function raceMiruro(buildPathOrUrl, opts = {}) {
  mergeVerifiedFile();
  const count = opts.count || 6;
  const timeoutMs = opts.timeoutMs || 4400;
  const wave1 = selectRaceNodes(count);
  if (!wave1.length) throw new Error('miruro-pool-empty');

  const deadline = Date.now() + timeoutMs;
  const startMirror = (_rrMirror++) % MIRURO_HOSTS.length;
  const w1Timeout = timeoutMs >= 2600 ? Math.min(3800, Math.floor(timeoutMs * 0.8)) : timeoutMs;

  try {
    return await raceWave(wave1, buildPathOrUrl, opts, startMirror, w1Timeout);
  } catch (err) {
    const rem2 = deadline - Date.now();
    if (rem2 < 650) throw err;
    const tried = new Set(wave1);
    const wave2 = selectRaceNodes(count, tried);
    if (!wave2.length) throw err;
    const w2Timeout = rem2 >= 1800 ? Math.min(2000, rem2 - 750) : rem2;
    try {
      return await raceWave(wave2, buildPathOrUrl, opts, (startMirror + 1) % MIRURO_HOSTS.length, w2Timeout);
    } catch (err2) {
      const rem3 = deadline - Date.now();
      if (rem3 < 600) throw err2;
      for (const x of wave2) tried.add(x);
      const wave3 = selectRaceNodes(Math.max(count, 8), tried);
      if (!wave3.length) throw err2;
      return raceWave(wave3, buildPathOrUrl, opts, (startMirror + 2) % MIRURO_HOSTS.length, rem3);
    }
  }
}

async function probeNode(px, timeoutMs = 4200) {
  const host = MIRURO_HOSTS[(_rrMirror++) % MIRURO_HOSTS.length];
  const t0 = Date.now();
  try {
    const r = await fetchViaProxy(px, `https://${host}/search/__data.json?q=Solo`, { timeoutMs });
    const ms = Date.now() - t0;
    const txt = r.body ? r.body.toString('utf8') : '';
    const ok = r.status === 200 && txt.includes('"type":"data"') && txt.includes('"nodes"') && !txt.includes('Attention Required!') && !/REMOTE_ADDR\s*=/i.test(txt);
    if (ok) recordSuccess(px, ms);
    else recordFailure(px, r.status === 403 ? 5 * 60 * 1000 : 120 * 1000);
    return { px, ok, ms, status: r.status };
  } catch (e) {
    recordFailure(px, 120 * 1000);
    return { px, ok: false, ms: Date.now() - t0, err: e.message };
  }
}

function saveVerifiedFile() {
  try {
    const now = Date.now();
    let out = {};
    try { out = JSON.parse(fs.readFileSync(VERIFIED_FILE, 'utf8')) || {}; } catch { out = {}; }
    for (const px of _dropped) delete out[px];
    for (const n of _nodes.values()) {
      if (n.ok > 0 && n.banUntil <= now) {
        out[n.px] = { ms: n.ms, ts: n.ts || now, ok: n.ok };
      }
    }
    const entries = Object.entries(out)
      .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
      .slice(0, Number(process.env.MPOOL_MAX || 450));
    if (entries.length >= 10) {
      fs.writeFileSync(VERIFIED_FILE + '.tmp', JSON.stringify(Object.fromEntries(entries), null, 2));
      fs.renameSync(VERIFIED_FILE + '.tmp', VERIFIED_FILE);
    }
  } catch { /* ignore */ }
}

async function refreshPool(force = false) {
  mergeVerifiedFile();
  if (_refreshing) return _refreshing;
  const now = Date.now();
  const activeCount = [..._nodes.values()].filter((n) => n.banUntil <= now && n.ok > 0).length;
  if (!force && _lastRefresh > 0 && now - _lastRefresh < 3 * 60 * 1000 && activeCount >= 15) return activeCount;

  _refreshing = (async () => {
    _lastRefresh = Date.now();
    const extra = [..._nodes.keys()].filter((px) => !SEED_PROXIES.includes(px)).slice(0, 160);
    try {
      const bbDisk = JSON.parse(fs.readFileSync(path.join(__dirname, 'bb_px_verified.json'), 'utf8'));
      if (bbDisk && typeof bbDisk === 'object') {
        for (const k of Object.keys(bbDisk).slice(0, 60)) {
          const px = k.startsWith('socks5://') || k.startsWith('http://') ? k : `http://${k}`;
          if (!extra.includes(px)) extra.push(px);
        }
      }
    } catch { /* ignore */ }
    const toProbe = [...new Set([...SEED_PROXIES, ...extra])];
    await probeNode('direct', 2500);
    for (let i = 0; i < toProbe.length; i += 48) {
      await Promise.all(toProbe.slice(i, i + 48).map((px) => probeNode(px, 3400)));
    }
    saveVerifiedFile();
    return [..._nodes.values()].filter((n) => n.banUntil <= Date.now() && n.ok > 0).length;
  })().finally(() => {
    _refreshing = null;
  });
  return _refreshing;
}

function startDaemon() {
  if (process.env.MPOOL_DAEMON === '0' || _daemonChild) return;
  const killStale = () => {
    try {
      const pid = Number(String(fs.readFileSync(DAEMON_PID_FILE, 'utf8')).trim());
      if (pid > 1 && pid !== process.pid) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  };
  killStale();

  const killOwn = () => {
    try { if (_daemonChild && _daemonChild.pid) _daemonChild.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.unlinkSync(DAEMON_PID_FILE); } catch { /* ignore */ }
  };
  process.on('exit', killOwn);

  const spawnIt = () => {
    if (process.env.MPOOL_DAEMON === '0') return;
    try {
      const ch = cp.spawn(process.execPath, [path.join(__dirname, 'miruro-pool-daemon.js')], {
        cwd: __dirname,
        stdio: 'ignore',
        detached: false,
        env: Object.assign({}, process.env, {
          MPOOL_DW: process.env.MPOOL_DW || '72',
          MPOOL_DN: process.env.MPOOL_DN || '7500',
          MPOOL_DMS: process.env.MPOOL_DMS || '180000',
          MPOOL_MAX: process.env.MPOOL_MAX || '450',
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
    _mergeTimer = setInterval(mergeVerifiedFile, 45000);
    if (_mergeTimer.unref) _mergeTimer.unref();
  }
}

function poolStatus() {
  const now = Date.now();
  const list = [..._nodes.values()]
    .filter((n) => n.banUntil <= now)
    .sort((a, b) => nodeScore(a) - nodeScore(b));
  return {
    directOk: _directState.ok,
    totalNodes: _nodes.size,
    healthyNodes: list.length,
    verifiedNodes: list.filter((n) => n.ok > 0).length,
    daemonPid: _daemonChild ? _daemonChild.pid : null,
    topNodes: list.slice(0, 30).map((n) => ({ px: n.px, ms: n.ms, ok: n.ok, fail: n.fail })),
  };
}

function getFastNodes(n = 24) {
  mergeVerifiedFile();
  const now = Date.now();
  const verified = [..._nodes.values()]
    .filter((x) => x.ok > 0 && x.banUntil <= now)
    .sort((a, b) => nodeScore(a) - nodeScore(b));
  if (verified.length) {
    const start = (_rrNode++) % Math.min(verified.length, 18);
    const out = [];
    for (let i = 0; i < verified.length && out.length < n; i++) {
      out.push(verified[(start + i) % verified.length].px);
    }
    return out;
  }
  return selectRaceNodes(n).filter((px) => px !== 'direct');
}

module.exports = {
  MIRURO_HOSTS,
  SEED_PROXIES,
  fetchViaProxy,
  raceMiruro,
  refreshPool,
  mergeVerifiedFile,
  startDaemon,
  getFastNodes,
  poolStatus,
  recordSuccess,
  recordFailure,
};
