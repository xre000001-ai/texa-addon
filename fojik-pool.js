'use strict';

const fs = require('node:fs');
const path = require('node:path');
const miruroPool = require('./miruro-pool');

const STORE_FILE = path.join(__dirname, 'fojik_px_verified.json');
const PROBE_URL = 'https://fojik.site/?s=Deadpool';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const LIST_URLS = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=3500',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=3500',
];

const _nodes = new Map();
const _badUntil = new Map();
let _refreshPromise = null;
let _lastRefreshAt = 0;

function loadSeed() {
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const arr = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      const px = typeof item === 'string' ? item : (item && item.px);
      if (!px) continue;
      _nodes.set(px, {
        px,
        ms: Number(item && item.ms) || 1800,
        ok: 1,
        fail: 0,
        at: Number(item && item.at) || Date.now(),
      });
    }
  } catch {}
}

function persistNodes() {
  try {
    const sorted = [..._nodes.values()]
      .sort((a, b) => (a.fail - b.fail) || (a.ms - b.ms))
      .slice(0, 60)
      .map(({ px, ms, at }) => ({ px, ms, at }));
    fs.writeFileSync(STORE_FILE, JSON.stringify(sorted, null, 2));
  } catch {}
}

function isFojikHtmlValid(html) {
  const s = String(html || '');
  if (s.length < 25000) return false;
  const head = s.slice(0, 1200);
  if (/Just a moment|cf-browser-verification|Attention Required!\s*\|\s*Cloudflare|cf-chl/i.test(head)) return false;
  return /<article|<body|<main/i.test(s);
}

function getFastNodes(limit = 6) {
  const now = Date.now();
  const list = [..._nodes.values()]
    .filter((n) => (_badUntil.get(n.px) || 0) <= now)
    .sort((a, b) => (b.ok - a.ok) || (a.fail - b.fail) || (a.ms - b.ms));
  if (list.length >= limit) return list.slice(0, limit).map((n) => n.px);
  const out = list.map((n) => n.px);
  const seen = new Set(out);
  for (const mpx of miruroPool.getFastNodes(limit * 2)) {
    if (!seen.has(mpx) && (_badUntil.get(mpx) || 0) <= now) {
      seen.add(mpx);
      out.push(mpx);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function markGood(px, ms) {
  _badUntil.delete(px);
  const cur = _nodes.get(px) || { px, ms: ms || 1500, ok: 0, fail: 0, at: Date.now() };
  cur.ok++;
  cur.fail = Math.max(0, cur.fail - 1);
  cur.ms = cur.ms ? Math.round(cur.ms * 0.6 + ms * 0.4) : ms;
  cur.at = Date.now();
  _nodes.set(px, cur);
}

function markBad(px) {
  const cur = _nodes.get(px);
  const active = [..._nodes.values()].filter((n) => (_badUntil.get(n.px) || 0) <= Date.now()).length;
  if (active <= 4) return; // never starve the last few live nodes
  if (cur) {
    cur.fail++;
    _badUntil.set(px, Date.now() + Math.min(30000, 5000 * cur.fail));
  } else {
    _badUntil.set(px, Date.now() + 15000);
  }
}

async function fetchOneProxy(px, url, referer, timeoutMs) {
  const t0 = Date.now();
  const r = await miruroPool.fetchViaProxy(px, url, {
    timeoutMs: Math.max(1200, Math.min(timeoutMs, 4800)),
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'bn,en-US;q=0.9,en;q=0.8',
      Referer: referer || 'https://fojik.site/',
    },
  });
  const html = r && r.body ? r.body.toString('utf8') : '';
  if (!r || r.status < 200 || r.status >= 400 || !isFojikHtmlValid(html)) {
    markBad(px);
    throw new Error(`fj-px-${r ? r.status : 0}`);
  }
  markGood(px, Date.now() - t0);
  return { html, url: r.finalUrl || url, px };
}

async function raceFojikHtml(url, referer = 'https://fojik.site/', timeoutMs = 6000) {
  const t0 = Date.now();
  const nodes = getFastNodes(12);
  if (!nodes.length) {
    refreshPool(false).catch(() => {});
    return null;
  }
  const wave1 = nodes.slice(0, 6);
  const wave2 = nodes.slice(6, 12);
  const w1Tmo = Math.max(1200, Math.min(timeoutMs, 2800));
  try {
    return await Promise.any(wave1.map((px) => fetchOneProxy(px, url, referer, w1Tmo)));
  } catch {
    const rem = timeoutMs - (Date.now() - t0);
    if (wave2.length && rem >= 1100) {
      try {
        return await Promise.any(wave2.map((px) => fetchOneProxy(px, url, referer, rem)));
      } catch {}
    }
    if (_nodes.size < 10) refreshPool(false).catch(() => {});
    return null;
  }
}

async function fetchOneRequestProxy(px, url, opts, timeoutMs) {
  const t0 = Date.now();
  const r = await miruroPool.fetchViaProxy(px, url, {
    method: opts.method || 'GET',
    timeoutMs: Math.max(1200, Math.min(timeoutMs, 3400)),
    headers: {
      'User-Agent': UA,
      Accept: '*/*',
      'Accept-Language': 'bn,en-US;q=0.9,en;q=0.8',
      ...(opts.headers || {}),
    },
    body: opts.body,
  });
  const text = r && r.body ? r.body.toString('utf8') : '';
  if (
    !r || r.status < 200 || r.status >= 400 || !text ||
    /Just a moment|cf-browser-verification|cf-chl|REMOTE_ADDR\s*=|REQUEST_URI\s*=/i.test(text.slice(0, 1200)) ||
    (text.length < 800 && !/^https?:\/\//i.test(text.trim()))
  ) {
    markBad(px);
    throw new Error(`fj-req-${r ? r.status : 0}`);
  }
  markGood(px, Date.now() - t0);
  return { text, url: r.finalUrl || url, status: r.status, px };
}

async function raceFojikRequest(url, opts = {}, timeoutMs = 5500, preferPx = '') {
  const t0 = Date.now();
  const rawNodes = getFastNodes(14);
  const nodes = preferPx && !rawNodes.slice(0, 4).includes(preferPx)
    ? [preferPx, ...rawNodes.filter((n) => n !== preferPx)]
    : rawNodes;
  if (!nodes.length) return null;
  const wave1 = nodes.slice(0, 6);
  const wave2 = nodes.slice(6, 12);
  const w1Tmo = Math.max(1200, Math.min(timeoutMs, 2600));
  try {
    return await Promise.any(wave1.map((px) => fetchOneRequestProxy(px, url, opts, w1Tmo)));
  } catch {
    const rem = timeoutMs - (Date.now() - t0);
    if (wave2.length && rem >= 1100) {
      try {
        return await Promise.any(wave2.map((px) => fetchOneRequestProxy(px, url, opts, rem)));
      } catch {}
    }
    return null;
  }
}

async function fetchListLines(url, proto) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return [];
    const txt = await res.text();
    const out = [];
    for (const raw of txt.split(/\r?\n/)) {
      const s = raw.trim();
      if (!/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) continue;
      out.push(proto === 'socks5' ? `socks5://${s}` : s);
      if (out.length >= 60) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function refreshPool(force = false) {
  if (_refreshPromise) return _refreshPromise;
  if (!force && Date.now() - _lastRefreshAt < 180000 && _nodes.size >= 15) return _nodes.size;
  _refreshPromise = (async () => {
    _lastRefreshAt = Date.now();
    const candidates = new Set([...miruroPool.getFastNodes(35), ...[..._nodes.keys()].slice(0, 20)]);
    const lists = await Promise.all([
      fetchListLines(LIST_URLS[0], 'socks5'),
      fetchListLines(LIST_URLS[1], 'socks5'),
      fetchListLines(LIST_URLS[2], 'http'),
      fetchListLines(LIST_URLS[4], 'socks5'),
    ]);
    for (const arr of lists) for (const p of arr.slice(0, 20)) candidates.add(p);
    const probeList = [...candidates].slice(0, 60);
    let idx = 0;
    const workers = Array.from({ length: Math.min(18, probeList.length) }, async () => {
      while (idx < probeList.length) {
        const px = probeList[idx++];
        try { await fetchOneProxy(px, PROBE_URL, 'https://fojik.site/', 4500); } catch {}
      }
    });
    await Promise.all(workers);
    persistNodes();
    return _nodes.size;
  })().finally(() => { _refreshPromise = null; });
  return _refreshPromise;
}

function stats() {
  const now = Date.now();
  const ready = [..._nodes.values()].filter((n) => (_badUntil.get(n.px) || 0) <= now).length;
  return { total: _nodes.size, ready };
}

loadSeed();

module.exports = {
  getFastNodes,
  raceFojikHtml,
  raceFojikRequest,
  refreshPool,
  isFojikHtmlValid,
  stats,
};
