'use strict';

// Always-active background proxy pool trainer for BingeBang (modeled after miruro-pool-daemon.js).
// Scans quality-tiered SOCKS5 & HTTP CONNECT lists -> fast TLS handshake to bingebang.sx ->
// full BingeBang session (play ticket + sources + resolve + m3u8) + search tag -> atomic save.

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');

const bbPool = require('./bb-pool');

const PID_FILE = path.join(__dirname, '.bb_daemon.pid');
const OUT_FILE = process.env.BB_POOL_FILE || path.join(__dirname, 'bb_px_verified.json');
const MIRURO_FILE = process.env.MIRURO_POOL_FILE || path.join(__dirname, 'miruro_px_verified.json');

(function singletonGuard() {
  try {
    const pid = Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim());
    if (pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        process.exit(0);
      } catch { /* stale pid */ }
    }
  } catch { /* no pid file */ }
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch { /* ignore */ }
  const cleanup = () => {
    try {
      if (Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim()) === process.pid) {
        fs.unlinkSync(PID_FILE);
      }
    } catch { /* ignore */ }
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    try { process.on(sig, () => { cleanup(); process.exit(0); }); } catch { /* ignore */ }
  }
})();

const DAEMON_CAP_MB = Number(process.env.BB_DCAP || 220);
setInterval(() => {
  try {
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    if (rss > DAEMON_CAP_MB) process.exit(0);
  } catch { /* ignore */ }
}, 30000).unref();

const STAGE1_WORKERS = Math.max(24, Number(process.env.BB_S1W || 288));
const STAGE2_WORKERS = Math.max(8, Number(process.env.BB_S2W || 72));
const PER_CYCLE = Math.max(400, Number(process.env.BB_DN || 15000));
const CYCLE_MS = Math.max(30000, Number(process.env.BB_DMS || 180000));
const MS_MAX = Math.max(3500, Number(process.env.BB_MSMAX || 6800));
const KEEP_MS = Math.max(300000, Number(process.env.BB_FKEEP || 2700000)); // 45 min
const MAX_VERIFIED = Number(process.env.BB_MAX || 450);
const UA = bbPool.UA;

const T1_SOCKS5_LISTS = [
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

const T1_HTTP_LISTS = [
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

const T2_SOCKS5_LISTS = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
  'https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt',
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt',
];

const T2_HTTP_LISTS = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
  'https://free-proxy-list.net/ssl-proxy.html',
];

const RX_PAIR = /((?:\d{1,3}\.){3}\d{1,3})\s*<\/td>\s*<td[^>]*>\s*(\d{2,5})\b/g;
const RX_IPPORT = /\b(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\b/g;

function extractProxies(text, scheme) {
  const out = [];
  if (!text) return out;
  let m;
  RX_IPPORT.lastIndex = 0;
  while ((m = RX_IPPORT.exec(text)) !== null) {
    out.push(scheme === 'socks5' ? `socks5://${m[1]}` : m[1]);
  }
  if (text.includes('<td')) {
    RX_PAIR.lastIndex = 0;
    while ((m = RX_PAIR.exec(text)) !== null) {
      const p = Number(m[2]);
      if (p >= 20 && p <= 65535) {
        out.push(scheme === 'socks5' ? `socks5://${m[1]}:${p}` : `${m[1]}:${p}`);
      }
    }
  }
  return out;
}

function fetchListText(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 4500, rejectUnauthorized: false, headers: { 'User-Agent': UA } }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 400) {
        res.resume();
        return resolve('');
      }
      const chunks = [];
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes < 2 * 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } resolve(''); });
  });
}

function parseSpec(px) {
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

function tlsPreCheck(px, timeoutMs = 1400) {
  return new Promise((resolve, reject) => {
    const sp = parseSpec(px);
    if (!sp.host || !sp.port) return reject(new Error('bad-proxy'));
    const sock = net.connect({ host: sp.host, port: sp.port });
    let done = false;
    const bail = (err) => {
      if (!done) {
        done = true;
        try { sock.destroy(); } catch { /* ignore */ }
        reject(err);
      }
    };
    const timer = setTimeout(() => bail(new Error('tls-to')), timeoutMs);
    sock.once('error', bail);

    const doTls = () => {
      const ts = tls.connect({ socket: sock, servername: 'bingebang.sx', rejectUnauthorized: false }, () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          try { ts.destroy(); } catch { /* ignore */ }
          try { sock.destroy(); } catch { /* ignore */ }
          resolve(px);
        }
      });
      ts.once('error', bail);
    };

    if (sp.type === 'socks5') {
      let step = 0;
      let buf = Buffer.alloc(0);
      sock.once('connect', () => sock.write(Buffer.from([5, 1, 0])));
      sock.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        if (step === 0 && buf.length >= 2) {
          if (buf[0] !== 5 || buf[1] !== 0) return bail(new Error('auth'));
          buf = buf.subarray(2);
          step = 1;
          const hb = Buffer.from('bingebang.sx');
          const req = Buffer.alloc(7 + hb.length);
          req[0] = 5; req[1] = 1; req[2] = 0; req[3] = 3; req[4] = hb.length;
          hb.copy(req, 5);
          req.writeUInt16BE(443, 5 + hb.length);
          sock.write(req);
        } else if (step === 1 && buf.length >= 4) {
          if (buf[1] !== 0) return bail(new Error('rep'));
          const atyp = buf[3];
          const need = atyp === 1 ? 10 : atyp === 4 ? 22 : (5 + (buf[4] || 0) + 2);
          if (buf.length < need) return;
          sock.removeAllListeners('data');
          doTls();
        }
      });
    } else {
      let buf = '';
      sock.once('connect', () => sock.write('CONNECT bingebang.sx:443 HTTP/1.1\r\nHost: bingebang.sx:443\r\n\r\n'));
      sock.on('data', (c) => {
        buf += c.toString('latin1');
        if (buf.length > 4096) return bail(new Error('oversize'));
        if (buf.includes('\r\n\r\n')) {
          if (!/^HTTP\/1\.[01] 200\b/.test(buf)) return bail(new Error('refused'));
          sock.removeAllListeners('data');
          doTls();
        }
      });
    }
  });
}

function readVerified() {
  try {
    const raw = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    if (!raw) return {};
    if (Array.isArray(raw)) {
      const out = {};
      for (const item of raw) {
        const px = item && bbPool.canonPx(item.px);
        if (px) {
          out[px] = { ms: Number(item.ms) || 4000, ts: Number(item.okAt || item.ts) || 0, ok: 1 };
        }
      }
      return out;
    }
    if (typeof raw !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const px = bbPool.canonPx(k);
      if (px && (!out[px] || ((v && (v.ts || v.okAt)) || 0) > ((out[px].ts || out[px].okAt) || 0))) {
        out[px] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveVerified(found) {
  const merged = Object.assign({}, readVerified());
  for (const [k, v] of Object.entries(found || {})) {
    const px = bbPool.canonPx(k);
    if (px) merged[px] = v;
  }
  const now = Date.now();
  const entries = [];
  for (const [k, v] of Object.entries(merged)) {
    const ts = v && (v.ts || v.okAt);
    if (!v || !ts || now - ts > KEEP_MS) continue;
    if ((v.ms || 9999) > MS_MAX) continue;
    entries.push([k, v]);
  }
  entries.sort((a, b) => (a[1].ms || 9999) - (b[1].ms || 9999));
  const out = Object.fromEntries(entries.slice(0, MAX_VERIFIED));
  const tmp = `${OUT_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out));
  fs.renameSync(tmp, OUT_FILE);
  return Object.keys(out).length;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
}

async function probeFull(px) {
  const r = await bbPool.testProxyForBingeBang(px);
  if (!r || !r.ok || r.ms > MS_MAX) return null;
  let searchOk = false;
  try {
    const sr = await bbPool.fetchFollow(px, 'https://bingebang.sx/api/search/multi?query=Inception', {
      headers: { Referer: 'https://bingebang.sx/', Accept: 'application/json' },
      timeoutMs: 3400,
    }, 1);
    searchOk = Boolean(sr && sr.status === 200 && sr.body && sr.body.toString('utf8').includes('results'));
  } catch { /* searchOk stays false */ }
  return { px, ms: r.ms, searchOk };
}

async function runDaemonLoop() {
  const seen = new Map();
  let cycle = 0;
  for (;;) {
    const t0 = Date.now();
    cycle++;
    try {
      const found = {};
      // Phase 0: verify SEED_PROXIES + existing verified nodes + fresh Miruro nodes
      const existing = readVerified();
      const seedBatch = [];
      for (const px of bbPool.SEED_PROXIES) seedBatch.push(px);
      for (const px of Object.keys(existing)) {
        if (!seedBatch.includes(px)) seedBatch.push(px);
      }
      try {
        const mr = JSON.parse(fs.readFileSync(MIRURO_FILE, 'utf8'));
        if (mr && typeof mr === 'object') {
          const nowMr = Date.now();
          for (const rawPx of Object.keys(mr).slice(0, 120)) {
            const px = bbPool.canonPx(rawPx);
            const ex = existing[px];
            if (px && !seedBatch.includes(px) && (!ex || !ex.ts || nowMr - ex.ts > 15 * 60 * 1000)) {
              seedBatch.push(px);
            }
          }
        }
      } catch { /* ignore */ }
      if (seedBatch.length) {
        let sIdx = 0;
        await Promise.all(Array.from({ length: Math.min(60, seedBatch.length) }, async () => {
          while (sIdx < seedBatch.length) {
            const px = seedBatch[sIdx++];
            const res = await probeFull(px);
            if (res) {
              const prev = existing[px];
              found[px] = {
                ms: res.ms,
                ts: Date.now(),
                ok: ((prev && prev.ok) || 0) + 1,
                searchOk: res.searchOk,
              };
            }
          }
        }));
        if (Object.keys(found).length) saveVerified(found);
      }

      const [t1S5, t1Http, t2S5, t2Http] = await Promise.all([
        Promise.all(T1_SOCKS5_LISTS.map(fetchListText)),
        Promise.all(T1_HTTP_LISTS.map(fetchListText)),
        Promise.all(T2_SOCKS5_LISTS.map(fetchListText)),
        Promise.all(T2_HTTP_LISTS.map(fetchListText)),
      ]);

      const t1 = new Set();
      for (const txt of t1S5) for (const px of extractProxies(txt, 'socks5')) t1.add(px);
      for (const txt of t1Http) for (const px of extractProxies(txt, 'http')) t1.add(px);

      const t2 = new Set();
      for (const txt of t2S5) for (const px of extractProxies(txt, 'socks5')) if (!t1.has(px)) t2.add(px);
      for (const txt of t2Http) for (const px of extractProxies(txt, 'http')) if (!t1.has(px)) t2.add(px);

      const t1Arr = [...t1];
      const t2Arr = [...t2];
      shuffle(t1Arr);
      shuffle(t2Arr);
      const ordered = t1Arr.concat(t2Arr);

      const now = Date.now();
      for (const [k, ts] of seen) {
        if (now - ts > 30 * 60 * 1000) seen.delete(k);
      }
      const curVerified = readVerified();
      const fresh = ordered.filter((px) => {
        if (seen.has(px)) return false;
        const v = curVerified[px];
        return !(v && v.ts && now - v.ts < 15 * 60 * 1000);
      }).slice(0, PER_CYCLE);
      for (const px of fresh) seen.set(px, now);

      // Pipelined Stage 1 (fast 1400ms TLS check) -> Stage 2 (full BingeBang session verify)
      const queue = [];
      let s1Done = false;
      const waiters = [];
      const wake = () => {
        while (waiters.length) {
          const fn = waiters.shift();
          if (fn) fn();
        }
      };

      let idx = 0;
      const seenVerified = new Set([...Object.keys(curVerified), ...Object.keys(found)]);
      let unsaved = 0;

      const stage1 = Promise.all(Array.from({ length: STAGE1_WORKERS }, async () => {
        while (idx < fresh.length && seenVerified.size < MAX_VERIFIED) {
          const px = fresh[idx++];
          try {
            await tlsPreCheck(px, 1400);
            queue.push(px);
            wake();
          } catch { /* ignore */ }
        }
      })).finally(() => {
        s1Done = true;
        wake();
      });

      const stage2 = Promise.all(Array.from({ length: STAGE2_WORKERS }, async () => {
        while (seenVerified.size < MAX_VERIFIED) {
          const px = queue.shift();
          if (px) {
            const res = await probeFull(px);
            if (res) {
              const prev = curVerified[px];
              found[px] = {
                ms: res.ms,
                ts: Date.now(),
                ok: ((prev && prev.ok) || 0) + 1,
                searchOk: res.searchOk,
              };
              seenVerified.add(px);
              unsaved++;
              if (unsaved >= 2) {
                unsaved = 0;
                saveVerified(found);
              }
            }
            continue;
          }
          if (s1Done) break;
          await new Promise((r) => waiters.push(r));
        }
      }));

      await Promise.all([stage1, stage2]);
      const savedTotal = saveVerified(found);
      const elapsed = Date.now() - t0;
      const baseWait = savedTotal === 0
        ? Math.min(CYCLE_MS, Number(process.env.BB_ZERO_WAIT || 30000))
        : (savedTotal < 80 ? 25000 : CYCLE_MS);
      const waitMs = Math.max(5000, baseWait - elapsed);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    } catch { /* keep daemon alive */ }

    const elapsed = Date.now() - t0;
    const waitMs = Math.max(5000, CYCLE_MS - elapsed);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

if (require.main === module) {
  runDaemonLoop().catch(() => process.exit(1));
}

module.exports = { probeFull, saveVerified };
