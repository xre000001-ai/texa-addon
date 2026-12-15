'use strict';

// Always-active background proxy pool trainer for Miruro (modeled after vidy-addon/pool_daemon.js).
// Scans quality-tiered HTTP CONNECT & SOCKS5 lists -> fast handshake -> real Miruro SSR JSON check -> atomic save.

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');
const zlib = require('node:zlib');

const PID_FILE = path.join(__dirname, '.miruro_daemon.pid');
const OUT_FILE = process.env.MIRURO_POOL_FILE || path.join(__dirname, 'miruro_px_verified.json');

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

const DAEMON_CAP_MB = Number(process.env.MPOOL_DCAP || 220);
setInterval(() => {
  try {
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    if (rss > DAEMON_CAP_MB) process.exit(0);
  } catch { /* ignore */ }
}, 30000).unref();

const WORKERS = Math.max(4, Number(process.env.MPOOL_DW || 72));
const PER_CYCLE = Math.max(100, Number(process.env.MPOOL_DN || 7500));
const CYCLE_MS = Math.max(30000, Number(process.env.MPOOL_DMS || 180000));
const MS_MAX = Math.max(1500, Number(process.env.MPOOL_MSMAX || 2400));
const KEEP_MS = Math.max(300000, Number(process.env.MPOOL_FKEEP || 2700000)); // 45 min
const MAX_VERIFIED = Number(process.env.MPOOL_MAX || 450);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const MIRURO_HOSTS = ['miruro.tv', 'miruro.to', 'miruro.bz'];

const T1_HTTP_LISTS = [
  'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/http.txt',
  'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&timeout=5000',
  'https://free-proxy-list.net/ssl-proxy.html',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/prxchk/proxy-list/main/http.txt',
  'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt',
  'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/http.txt',
  'https://raw.githubusercontent.com/Thordata/awesome-free-proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt',
];

const T1_SOCKS5_LISTS = [
  'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/socks5.txt',
  'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/socks5.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=3500&country=all',
  'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks5&proxy_format=ipport&format=text&timeout=5000',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
  'https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt',
  'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt',
  'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
];

const T2_HTTP_LISTS = [
  'https://free-proxy-list.net/',
  'https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt',
  'https://raw.githubusercontent.com/Zaeem20/FREE_PROXIES_LIST/master/http.txt',
  'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
];

const RX_PAIR = /((?:\d{1,3}\.){3}\d{1,3})\s*<\/td>\s*<td[^>]*>\s*(\d{2,5})\b/g;
const RX_IPPORT = /\b(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\b/g;

function extractProxies(text, scheme) {
  const out = [];
  if (!text) return out;
  let m;
  RX_IPPORT.lastIndex = 0;
  while ((m = RX_IPPORT.exec(text)) !== null) {
    out.push(`${scheme}://${m[1]}`);
  }
  if (text.includes('<td')) {
    RX_PAIR.lastIndex = 0;
    while ((m = RX_PAIR.exec(text)) !== null) {
      const p = Number(m[2]);
      if (p >= 20 && p <= 65535) out.push(`${scheme}://${m[1]}:${p}`);
    }
  }
  return out;
}

const SEED_NODES = [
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
  'socks5://184.178.172.18:15280',
  'socks5://216.105.128.144:4145',
];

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
        reject(new Error('timeout'));
      }
    }, timeoutMs);
    const fail = (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* ignore */ }
        reject(err);
      }
    };
    sock.once('error', fail);

    if (spec.type === 'http') {
      let buf = Buffer.alloc(0);
      sock.once('connect', () => {
        sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
      });
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (buf.length > 4096) fail(new Error('connect-oversize'));
          return;
        }
        sock.removeListener('data', onData);
        const head = buf.subarray(0, idx).toString('latin1');
        if (!/^HTTP\/1\.[01] 200\b/.test(head)) return fail(new Error('connect-refused'));
        done = true;
        clearTimeout(timer);
        sock.removeListener('error', fail);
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
          if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new Error('socks-auth'));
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
          if (buf[1] !== 0x00) return fail(new Error(`socks-err-${buf[1]}`));
          const atyp = buf[3];
          const need = atyp === 1 ? 10 : atyp === 4 ? 22 : (5 + (buf[4] || 0) + 2);
          if (buf.length < need) return;
          sock.removeListener('data', onData);
          done = true;
          clearTimeout(timer);
          sock.removeListener('error', fail);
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

async function probeMiruroHost(px, host, timeoutMs) {
  const t0 = Date.now();
  const sock = await openTunnel(px, host, 443, Math.min(2200, timeoutMs));
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { sock.destroy(); } catch { /* ignore */ }
        reject(new Error('tls-timeout'));
      }
    }, Math.max(1200, timeoutMs - (Date.now() - t0)));

    const ts = tls.connect({ socket: sock, servername: host, rejectUnauthorized: false }, () => {
      ts.write(
        `GET /search/__data.json?q=Solo HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        `User-Agent: ${UA}\r\n` +
        `Accept: application/json, */*\r\n` +
        `Accept-Encoding: gzip\r\n` +
        `Connection: close\r\n\r\n`
      );
    });
    const chunks = [];
    const bail = (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try { ts.destroy(); } catch { /* ignore */ }
        try { sock.destroy(); } catch { /* ignore */ }
        reject(err);
      }
    };
    ts.once('error', bail);
    ts.on('data', (d) => chunks.push(d));
    ts.on('end', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks);
      const sep = raw.indexOf('\r\n\r\n');
      if (sep < 0) return reject(new Error('empty-http'));
      const head = raw.subarray(0, sep).toString('latin1');
      const m = /HTTP\/1\.[01]\s+(\d+)/.exec(head);
      const st = m ? parseInt(m[1], 10) : 0;
      if (st !== 200) return reject(new Error(`http-${st}`));
      let body = raw.subarray(sep + 4);
      if (/transfer-encoding:\s*chunked/i.test(head)) body = decodeChunked(body);
      if (/content-encoding:\s*gzip/i.test(head)) {
        try { body = zlib.gunzipSync(body); } catch { /* ignore */ }
      }
      const txt = body.toString('utf8');
      if (!txt.includes('"type":"data"') || !txt.includes('"nodes"') || txt.includes('Attention Required!') || /REMOTE_ADDR\s*=/i.test(txt)) {
        return reject(new Error('bad-payload'));
      }
      resolve(Date.now() - t0);
    });
  });
}

function readVerified() {
  try {
    const j = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function saveVerified(found) {
  const merged = Object.assign({}, readVerified(), found);
  const now = Date.now();
  const entries = [];
  for (const [k, v] of Object.entries(merged)) {
    if (!v || !v.ts || now - v.ts > KEEP_MS) continue;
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

async function runDaemonLoop() {
  const seen = new Set(Object.keys(readVerified()));
  let cycle = 0;
  for (;;) {
    const t0 = Date.now();
    cycle++;
    try {
      // Phase 0: immediately verify SEED_NODES on cycle 1 so verified JSON exists in ~2s
      const found = {};
      const existingSnapshot = readVerified();
      if (cycle === 1) {
        await Promise.all(SEED_NODES.map(async (px, idx) => {
          try {
            const ms = await probeMiruroHost(px, MIRURO_HOSTS[idx % MIRURO_HOSTS.length], MS_MAX);
            if (ms <= MS_MAX) {
              const prev = existingSnapshot[px];
              found[px] = {
                ms,
                ts: Date.now(),
                ok: ((prev && prev.ok) || 0) + 1,
                att: ((prev && prev.att) || 0) + 1,
              };
            }
          } catch { /* ignore */ }
        }));
        if (Object.keys(found).length) saveVerified(found);
      }

      const [t1Http, t1Socks, t2Http] = await Promise.all([
        Promise.all(T1_HTTP_LISTS.map(fetchListText)),
        Promise.all(T1_SOCKS5_LISTS.map(fetchListText)),
        Promise.all(T2_HTTP_LISTS.map(fetchListText)),
      ]);
      const t1 = new Set();
      for (const txt of t1Http) for (const px of extractProxies(txt, 'http')) t1.add(px);
      for (const txt of t1Socks) for (const px of extractProxies(txt, 'socks5')) t1.add(px);
      const t2 = new Set();
      for (const txt of t2Http) for (const px of extractProxies(txt, 'http')) if (!t1.has(px)) t2.add(px);

      const t1Arr = [...t1];
      const t2Arr = [...t2];
      shuffle(t1Arr);
      shuffle(t2Arr);
      const ordered = t1Arr.concat(t2Arr);
      if (ordered.length && seen.size > ordered.length * 0.9) seen.clear();

      const fresh = ordered.filter((px) => !seen.has(px)).slice(0, PER_CYCLE);
      for (const px of fresh) seen.add(px);

      // Pipelined Stage 1 -> Stage 2: fast tunnel handshake -> immediate Miruro SSR check -> incremental save
      let qIdx = 0;
      let unsaved = 0;
      let verifiedTotal = Object.keys(found).length;
      const limit = Math.min(fresh.length, 4500);
      await Promise.all(Array.from({ length: WORKERS * 2 }, async () => {
        while (qIdx < limit && verifiedTotal < 180) {
          const i = qIdx++;
          const px = fresh[i];
          const host = MIRURO_HOSTS[i % MIRURO_HOSTS.length];
          try {
            const ms = await probeMiruroHost(px, host, Math.min(3400, MS_MAX));
            if (ms <= MS_MAX) {
              const prev = existingSnapshot[px];
              found[px] = {
                ms,
                ts: Date.now(),
                ok: ((prev && prev.ok) || 0) + 1,
                att: ((prev && prev.att) || 0) + 1,
              };
              verifiedTotal++;
              unsaved++;
              if (unsaved >= 3) {
                unsaved = 0;
                saveVerified(found);
              }
            }
          } catch { /* ignore */ }
        }
      }));

      saveVerified(found);
    } catch { /* keep daemon alive across cycles */ }

    const elapsed = Date.now() - t0;
    const waitMs = Math.max(5000, CYCLE_MS - elapsed);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

if (require.main === module) {
  runDaemonLoop().catch(() => process.exit(1));
}

module.exports = { probeMiruroHost, saveVerified };
