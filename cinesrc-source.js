'use strict';

const vm = require('node:vm');
const crypto = require('node:crypto');

const CINESRC_BASE = (process.env.CINESRC_BASE || 'https://cinesrc.st').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const TOKEN_SECRET = process.env.TEXA_TOKEN_SECRET || crypto.createHash('sha256').update('texa-cinesrc-secret-v1').digest();

const MOVIE_PROVIDERS = ['nebula', 'light', 'thunder', 'erebus', 'ember', 'comet', 'aurora', 'tempest', 'blizzard', 'paris'];
const SHOW_PROVIDERS = ['nebula', 'light', 'thunder', 'erebus', 'ember', 'comet', 'aurora', 'tempest', 'blizzard', 'mist', 'paris'];

const PROVIDER_LABELS = {
  nebula: 'Nebula',
  light: 'Light',
  thunder: 'Thunder',
  erebus: 'Erebus',
  ember: 'Ember',
  comet: 'Comet',
  aurora: 'Aurora',
  tempest: 'Tempest',
  blizzard: 'Blizzard',
  mist: 'Mist',
  paris: 'Paris',
};

const ASSET_TTL = 30 * 60 * 1000;
const STREAM_TTL = 10 * 60 * 1000;
const M3U8_TTL = 5 * 60 * 1000;

let _assetCache = null;
let _assetInflight = null;
const _streamCache = new Map();
const _m3u8Cache = new Map();

function trimMap(map, max = 120) {
  while (map.size >= max) map.delete(map.keys().next().value);
}

function signCsToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  return `${payload}.${sig}`;
}

function verifyCsToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function mapSubLang(raw) {
  const s = String(raw || '').trim().toLowerCase();
  const map = {
    en: 'eng', eng: 'eng', english: 'eng',
    es: 'spa', spa: 'spa', spanish: 'spa',
    fr: 'fre', fre: 'fre', french: 'fre',
    de: 'ger', ger: 'ger', german: 'ger',
    pt: 'por', por: 'por', portuguese: 'por',
    it: 'ita', ita: 'ita', italian: 'ita',
    ar: 'ara', ara: 'ara', arabic: 'ara',
    hi: 'hin', hin: 'hin', hindi: 'hin',
    bn: 'ben', ben: 'ben', bengali: 'ben', bangla: 'ben',
    ja: 'jpn', jpn: 'jpn', japanese: 'jpn',
    ko: 'kor', kor: 'kor', korean: 'kor',
    ru: 'rus', rus: 'rus', russian: 'rus',
    tr: 'tur', tur: 'tur', turkish: 'tur',
    id: 'ind', ind: 'ind', indonesian: 'ind',
    zh: 'chi', chi: 'chi', chinese: 'chi',
    vi: 'vie', vie: 'vie', vietnamese: 'vie',
    th: 'tha', tha: 'tha', thai: 'tha',
    pl: 'pol', pol: 'pol', polish: 'pol',
    nl: 'dut', dut: 'dut', dutch: 'dut',
  };
  if (map[s]) return map[s];
  for (const [k, v] of Object.entries(map)) {
    if (k.length > 3 && s.includes(k)) return v;
  }
  return s.length === 3 ? s : 'eng';
}

function parseQuality(srcObj, urlStr) {
  const hint = `${(srcObj && srcObj.source) || ''} ${urlStr || ''}`;
  const m = /\b(2160|1440|1080|720|480|360)p?\b/i.exec(hint);
  if (m) return Number(m[1]);
  if (/4k|uhd/i.test(hint)) return 2160;
  return 0;
}

async function loadAssets(force = false, timeoutMs = 4500) {
  if (!force && _assetCache && Date.now() - _assetCache.at < ASSET_TTL) return _assetCache;
  if (_assetInflight) return _assetInflight;

  _assetInflight = (async () => {
    const hdrs = { 'User-Agent': UA, Referer: `${CINESRC_BASE}/embed/movie/27205` };
    let acPath = '/ac-20261014-a.js';
    let pwPath = '/pow-worker-20261014-a.js';
    let wasmPath = '/pow-20261014-a.wasm';
    const dnPath = '/donut.js';

    if (force) {
      const embedHtml = await fetch(`${CINESRC_BASE}/embed/movie/27205`, {
        headers: hdrs,
        signal: AbortSignal.timeout(Math.min(3500, timeoutMs)),
      }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
      const acM = /\/ac-[a-z0-9-]+\.js/i.exec(embedHtml);
      if (acM) acPath = acM[0];
    }

    const sig = AbortSignal.timeout(Math.max(2000, timeoutMs));
    const [acRes, pwRes, dnRes, wasmRes] = await Promise.all([
      fetch(`${CINESRC_BASE}${acPath}`, { headers: hdrs, signal: sig }),
      fetch(`${CINESRC_BASE}${pwPath}`, { headers: hdrs, signal: sig }),
      fetch(`${CINESRC_BASE}${dnPath}`, { headers: hdrs, signal: sig }),
      fetch(`${CINESRC_BASE}${wasmPath}`, { headers: hdrs, signal: sig }),
    ]);
    if (!acRes.ok || !pwRes.ok || !dnRes.ok || !wasmRes.ok) {
      throw new Error(`cinesrc asset load failed (${acRes.status}/${pwRes.status}/${dnRes.status}/${wasmRes.status})`);
    }
    const [acCode, pwCode, dnCode, wasmBuf] = await Promise.all([
      acRes.text(),
      pwRes.text(),
      dnRes.text(),
      wasmRes.arrayBuffer(),
    ]);
    const bundle = { at: Date.now(), acCode, pwCode, dnCode, wasmBuf };
    _assetCache = bundle;
    return bundle;
  })().finally(() => {
    _assetInflight = null;
  });

  return _assetInflight;
}

async function createSession(assets, meta, timeoutMs = 4500) {
  const tmdbId = String(meta.tmdbId);
  const isSeries = Boolean(meta.isSeries);
  const s = isSeries ? String(Number(meta.season) || 1) : null;
  const e = isSeries ? String(Number(meta.episode) || 1) : null;
  const pathname = isSeries ? `/embed/tv/${tmdbId}` : `/embed/movie/${tmdbId}`;
  const search = isSeries ? `?s=${s}&e=${e}` : '';
  const referer = `${CINESRC_BASE}${pathname}${search}`;
  const qParam = Buffer.from(JSON.stringify(isSeries ? ['tv', tmdbId, s, e] : ['movie', tmdbId, null, null])).toString('base64url');

  const jar = new Map();
  const saveCookies = (res) => {
    const list = res.headers && typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const [nv] = c.split(';');
      const eq = nv.indexOf('=');
      if (eq > 0) jar.set(nv.slice(0, eq).trim(), nv.slice(eq + 1).trim());
    }
  };
  const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  const bRes = await fetch(`${CINESRC_BASE}/api/c/bootstrap`, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Referer: referer,
      Origin: CINESRC_BASE,
      'x-cs-q': qParam,
    },
    signal: AbortSignal.timeout(Math.max(1500, timeoutMs)),
  });
  if (!bRes.ok) throw new Error(`cinesrc bootstrap ${bRes.status}`);
  saveCookies(bRes);
  const boot = await bRes.json();
  if (!boot || !boot.r || !boot.p) throw new Error('cinesrc bootstrap invalid');

  const makeFetch = () => async (url, init = {}) => {
    const u = new URL(String(url), referer);
    const buildHeaders = () => {
      const h = new Headers(init.headers || {});
      h.set('User-Agent', UA);
      h.set('Referer', referer);
      h.set('Origin', CINESRC_BASE);
      if (u.pathname === '/api/c/issue' || u.pathname === '/api/c/stage2/issue') {
        h.set('x-cs-r', boot.r);
        h.set('x-cs-q', qParam);
        if (u.pathname === '/api/c/issue') h.set('x-cs-p', boot.p);
      }
      const ck = cookieHeader();
      if (ck) h.set('Cookie', ck);
      return h;
    };
    let resp = await fetch(u.toString(), {
      method: init.method || 'GET',
      headers: buildHeaders(),
      body: init.body,
      signal: init.signal || AbortSignal.timeout(Math.max(1500, timeoutMs)),
    });
    saveCookies(resp);
    if (resp.status === 429 && (u.pathname === '/api/c/issue' || u.pathname === '/api/c/stage2/issue')) {
      await new Promise((r) => setTimeout(r, 350));
      resp = await fetch(u.toString(), {
        method: init.method || 'GET',
        headers: buildHeaders(),
        body: init.body,
        signal: init.signal || AbortSignal.timeout(Math.max(1500, timeoutMs)),
      });
      saveCookies(resp);
    }
    return resp;
  };

  const sessionFetch = makeFetch();

  class FakeWorker {
    constructor() {
      this._listeners = { message: [], error: [] };
      const selfCtx = {
        WebAssembly,
        TextDecoder,
        TextEncoder,
        Uint8Array,
        Int32Array,
        Uint32Array,
        Array,
        Promise,
        Error,
        Math,
        Number,
        String,
        Date,
        JSON,
        crypto: crypto.webcrypto,
        fetch: async (u) => {
          if (new URL(String(u), referer).pathname.endsWith('.wasm')) {
            return { ok: true, status: 200, arrayBuffer: async () => assets.wasmBuf };
          }
          return sessionFetch(u);
        },
        postMessage: (msg) => {
          const ev = { data: msg };
          if (this.onmessage) this.onmessage(ev);
          for (const fn of this._listeners.message) fn(ev);
        },
        addEventListener: (t, fn) => {
          if (!this._listeners[t]) this._listeners[t] = [];
          this._listeners[t].push(fn);
        },
        removeEventListener: () => {},
      };
      selfCtx.self = selfCtx;
      selfCtx.globalThis = selfCtx;
      vm.runInNewContext(assets.pwCode, selfCtx);
      this._self = selfCtx;
    }
    postMessage(msg) {
      const ev = { data: msg };
      if (this._self.onmessage) this._self.onmessage(ev);
      for (const fn of this._self._listeners.message) fn(ev);
    }
    addEventListener(t, fn) {
      if (!this._listeners[t]) this._listeners[t] = [];
      this._listeners[t].push(fn);
    }
    removeEventListener() {}
    terminate() {}
  }

  const fakeCanvas = {
    width: 300,
    height: 150,
    getContext: (kind) => (kind === '2d'
      ? { textBaseline: '', fillStyle: '', font: '', fillRect: () => {}, fillText: () => {} }
      : {
          getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 1, UNMASKED_VENDOR_WEBGL: 2 }),
          getParameter: (p) => (p === 1 ? 'ANGLE (NVIDIA)' : 'Google Inc.'),
        }),
    toDataURL: () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  };

  let acApi = null;
  const noop = () => {};
  const win = {
    location: {
      pathname,
      search,
      href: referer,
      origin: CINESRC_BASE,
      protocol: 'https:',
      host: new URL(CINESRC_BASE).host,
      hostname: new URL(CINESRC_BASE).hostname,
    },
    navigator: {
      userAgent: UA,
      language: 'en-US',
      languages: ['en-US', 'en'],
      platform: 'Win32',
      cookieEnabled: true,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      webdriver: false,
      plugins: { length: 3 },
      mimeTypes: { length: 4 },
      permissions: { query: async () => ({ state: 'prompt' }) },
    },
    screen: { width: 1920, height: 1080, colorDepth: 24, availWidth: 1920, availHeight: 1040, pixelDepth: 24 },
    innerWidth: 1920,
    innerHeight: 1080,
    outerWidth: 1920,
    outerHeight: 1080,
    devicePixelRatio: 1,
    history: { length: 1, state: null, pushState: noop, replaceState: noop },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    document: {
      createElement: () => fakeCanvas,
      querySelectorAll: () => [],
      querySelector: () => null,
      cookie: '',
      title: '',
      documentElement: { getAttribute: () => null },
      head: {},
      body: {},
      addEventListener: noop,
      removeEventListener: noop,
      hidden: false,
      visibilityState: 'visible',
    },
    crypto: crypto.webcrypto,
    fetch: sessionFetch,
    Worker: FakeWorker,
    URL,
    URLSearchParams,
    Headers,
    Request,
    Response,
    TextEncoder,
    TextDecoder,
    Intl,
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init && init.detail;
      }
    },
    dispatchEvent: (ev) => {
      if (ev && ev.type === '_cs' && ev.detail && win[ev.detail]) acApi = win[ev.detail];
      return true;
    },
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    atob: (b) => Buffer.from(b, 'base64').toString('binary'),
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    performance,
    Math,
    Date,
    JSON,
    Array,
    Object,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    Promise,
    Error,
    RegExp,
    String,
    Number,
    Boolean,
    Symbol,
    Function,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    decodeURIComponent,
    encodeURIComponent,
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;

  vm.runInNewContext(assets.acCode, win);
  vm.runInNewContext(assets.dnCode, win);
  if (!acApi || typeof acApi.gc !== 'function' || typeof acApi.dr !== 'function') {
    throw new Error('cinesrc acApi init failed');
  }
  if (!win.__ss2_challenge || typeof win.__ss2_challenge.gc !== 'function') {
    throw new Error('cinesrc ss2 init failed');
  }

  return {
    referer,
    cookieHeader,
    async queryProviders(providers, deadlineMs) {
      const inflight = [];
      let rateLimited = false;
      for (let i = 0; i < providers.length; i++) {
        const srv = providers[i];
        if (rateLimited || Date.now() > deadlineMs - 550) break;
        if (i > 0) await new Promise((r) => setTimeout(r, 65));
        if (Date.now() > deadlineMs - 550) break;
        let pair;
        try {
          pair = await Promise.all([acApi.gc(), win.__ss2_challenge.gc()]);
        } catch (err) {
          if (/429/.test(String(err && err.message))) rateLimited = true;
          continue;
        }
        const [c1, c2] = pair;
        const challenge = `${c1}::c2::${c2}::c3::${boot.r}`;
        const bodyObj = isSeries
          ? { id: tmdbId, type: 'show', season: Number(meta.season) || 1, episode: Number(meta.episode) || 1, challenge, provider: srv }
          : { id: tmdbId, type: 'movie', challenge, provider: srv };
        const remMs = Math.max(1200, deadlineMs - Date.now() - 120);
        const p = sessionFetch(`${CINESRC_BASE}/api/q0sbvslkjwk6`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyObj),
          signal: AbortSignal.timeout(Math.min(4200, remMs)),
        })
          .then((r) => (r.ok ? r.text() : ''))
          .then(async (raw) => {
            if (!raw || !raw.startsWith('r')) return null;
            const dec = await acApi.dr(raw).catch(() => null);
            return dec && Array.isArray(dec.url) && dec.url.length ? { srv, dec } : null;
          })
          .catch(() => null);
        inflight.push(p);
      }
      const rows = await Promise.all(inflight);
      return rows.filter(Boolean);
    },
  };
}

function rewriteCsM3u8(text, baseUrl, publicBaseUrl, referer) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let nextIsVariant = false;
  const makeUrl = (rawUri, kind = 'seg') => {
    let abs = rawUri;
    try { abs = new URL(rawUri, baseUrl).href; } catch {}
    const tok = signCsToken({ u: abs, k: kind, r: referer || `${CINESRC_BASE}/` });
    const ext = kind === 'pl' ? 'playlist.m3u8' : 'seg.ts';
    return `${publicBaseUrl}/cs-play/${ext}?t=${encodeURIComponent(tok)}`;
  };
  for (const line of lines) {
    const t = line.trim();
    if (!t) { out.push(line); continue; }
    if (t.startsWith('#')) {
      if (t.startsWith('#EXT-X-STREAM-INF:')) nextIsVariant = true;
      out.push(line.replace(/URI="([^"]+)"/g, (_, uri) => {
        const isPl = /\.m3u8(?:$|[?#])/i.test(uri);
        return `URI="${makeUrl(uri, isPl ? 'pl' : 'seg')}"`;
      }));
      continue;
    }
    const isPl = nextIsVariant || /\.m3u8(?:$|[?#])/i.test(t);
    nextIsVariant = false;
    out.push(makeUrl(t, isPl ? 'pl' : 'seg'));
  }
  return out.join('\n');
}

async function getCineSrcStreams(meta, publicBaseUrl, deadlineMs) {
  if (!meta || !meta.tmdbId) return [];
  const cacheKey = `${publicBaseUrl}|${meta.isSeries ? 'tv' : 'mv'}|${meta.tmdbId}|${meta.season || 0}|${meta.episode || 0}`;
  const cached = _streamCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STREAM_TTL) return cached.streams;

  const rem = () => Math.max(1200, deadlineMs - Date.now() - 180);
  let assets;
  try {
    assets = await loadAssets(false, Math.min(3500, rem()));
  } catch {
    return [];
  }

  const providers = meta.isSeries ? SHOW_PROVIDERS : MOVIE_PROVIDERS;
  let results = [];
  try {
    const sess = await createSession(assets, meta, Math.min(3200, rem()));
    results = await sess.queryProviders(providers, deadlineMs);
  } catch {
    results = [];
  }
  if (!results.length) return [];

  const origLang = (meta && meta.originalLanguage) ? String(meta.originalLanguage).trim() : 'English';
  const headLine = `\u29c9 ${meta.title}${meta.year ? ` | ${meta.year} |` : ' |'}`;
  const epLine = meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';
  const bingeBase = `cs|${String(meta.tmdbId)}::${meta.isSeries ? `S${meta.season}E${meta.episode}` : 'm'}`;

  const seenUrls = new Set();
  const seenSrvQ = new Set();
  const out = [];

  for (const { srv, dec } of results) {
    const subsRaw = Array.isArray(dec.captions) ? dec.captions : [];
    const subtitles = [];
    for (let i = 0; i < subsRaw.length && subtitles.length < 15; i++) {
      const cap = subsRaw[i];
      if (!cap || !cap.url) continue;
      let subUrl = String(cap.url).trim();
      if (subUrl.startsWith('/')) subUrl = `${CINESRC_BASE}${subUrl}`;
      if (!/^https?:\/\//i.test(subUrl)) continue;
      const lang = mapSubLang(cap.lang || cap.language || cap.label);
      subtitles.push({
        id: `cs-${srv}-${lang}-${i}`,
        url: subUrl,
        lang,
        label: String(cap.label || cap.language || cap.lang || 'Subtitle'),
      });
    }
    const subTag = subtitles.length ? `${subtitles.length} Subtitles` : '';
    const srvLabel = PROVIDER_LABELS[srv] || (srv.charAt(0).toUpperCase() + srv.slice(1));

    for (const item of dec.url) {
      if (!item || !item.url) continue;
      let rawUrl = String(item.url).trim();
      const isRelApi = rawUrl.startsWith('/');
      if (isRelApi) rawUrl = `${CINESRC_BASE}${rawUrl}`;
      if (!/^https?:\/\//i.test(rawUrl) || seenUrls.has(rawUrl)) continue;
      seenUrls.add(rawUrl);

      const qNum = parseQuality(item, rawUrl);
      const qStr = qNum ? String(qNum) : 'Auto';
      const sqKey = `${srv}|${qStr}`;
      if (seenSrvQ.has(sqKey)) continue;
      seenSrvQ.add(sqKey);
      const srcLabel = item.source && !/^(?:HLS|auto)$/i.test(String(item.source).trim()) ? String(item.source).trim() : '';
      const metaBits = [origLang, 'HLS', srvLabel, srcLabel, subTag].filter(Boolean);
      const srcLine = ` \u2318 CineSrc \u2317 ${metaBits.join(' \u00b7 ')}`;
      const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');

      let playUrl = rawUrl;
      let behaviorHints = {
        notWebReady: false,
        isBingeable: true,
        bingeGroup: `${bingeBase}|${srv}`,
      };
      if (isRelApi || rawUrl.startsWith(CINESRC_BASE)) {
        const tok = signCsToken({ u: rawUrl, k: 'pl', r: `${CINESRC_BASE}/` });
        playUrl = `${publicBaseUrl}/cs-play/cinesrc-${srv}-${qStr}.m3u8?t=${encodeURIComponent(tok)}`;
      } else {
        behaviorHints.proxyHeaders = {
          request: {
            'User-Agent': UA,
            Referer: `${CINESRC_BASE}/`,
          },
        };
      }

      out.push({
        _src: 'CineSrc',
        _txSrc: 'cs',
        _srv: srvLabel,
        _lang: origLang,
        name: `\u25a5 ${qStr} \u25a5`,
        quality: qNum ? String(qNum) : '',
        title: cardText,
        description: cardText,
        url: playUrl,
        ...(subtitles.length ? { subtitles } : {}),
        behaviorHints,
      });
    }
  }

  out.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));
  if (out.length) {
    trimMap(_streamCache, 100);
    _streamCache.set(cacheKey, { at: Date.now(), streams: out });
  }
  return out;
}

async function handleCsPlay(req, res, urlObj, publicBaseUrl) {
  const t = urlObj.searchParams.get('t');
  const data = verifyCsToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const ref = data.r || `${CINESRC_BASE}/`;
  const isPlaylist = data.k === 'pl' || /\.m3u8(?:$|[?#])/i.test(data.u);
  if (isPlaylist) {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    try {
      const hit = _m3u8Cache.get(data.u);
      let txt = '';
      let baseUrl = data.u;
      if (hit && Date.now() - hit.at < M3U8_TTL) {
        txt = hit.text;
        baseUrl = hit.finalUrl || data.u;
      } else {
        const up = await fetch(data.u, {
          headers: { 'User-Agent': UA, Referer: ref, Origin: CINESRC_BASE },
          redirect: 'follow',
          signal: AbortSignal.timeout(7000),
        });
        if (!up.ok) {
          res.writeHead(up.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          return res.end('cinesrc playlist error');
        }
        txt = await up.text();
        baseUrl = up.url || data.u;
        trimMap(_m3u8Cache, 140);
        _m3u8Cache.set(data.u, { at: Date.now(), text: txt, finalUrl: baseUrl });
      }
      if (!txt.includes('#EXTM3U')) {
        res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('invalid m3u8');
      }
      const rewritten = rewriteCsM3u8(txt, baseUrl, publicBaseUrl, ref);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(rewritten);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.message || 'cinesrc playlist error');
    }
  }

  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), 12000);
  try {
    const hdrs = { 'User-Agent': UA, Referer: ref };
    if (req.headers.range) hdrs.Range = req.headers.range;
    const up = await fetch(data.u, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: hdrs,
      redirect: 'follow',
      signal: ac.signal,
    });
    clearTimeout(tm);
    const rawCt = String(up.headers.get('content-type') || '').toLowerCase();
    const ct = (!rawCt || /trolltech|text\/plain|javascript|octet-stream/i.test(rawCt)) ? 'video/mp2t' : rawCt;
    const outH = {
      'Content-Type': ct,
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': up.headers.get('accept-ranges') || 'bytes',
    };
    const cr = up.headers.get('content-range');
    const cl = up.headers.get('content-length');
    if (cr) outH['Content-Range'] = cr;
    if (cl) outH['Content-Length'] = cl;
    res.writeHead(up.status, outH);
    if (req.method === 'HEAD' || !up.body) return res.end();
    const { Readable } = require('node:stream');
    const bs = Readable.fromWeb(up.body);
    res.once('close', () => { try { bs.destroy(); } catch {} });
    bs.on('error', () => { if (!res.writableEnded) res.end(); });
    bs.pipe(res);
  } catch (e) {
    clearTimeout(tm);
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    if (!res.writableEnded) res.end(e.message || 'cinesrc seg error');
  }
}

module.exports = {
  getCineSrcStreams,
  handleCsPlay,
  signCsToken,
  verifyCsToken,
  rewriteCsM3u8,
  parseQuality,
  mapSubLang,
};
