'use strict';

const http = require('node:http');
const { Readable } = require('node:stream');
const { resolveMetaFast } = require('./tmdb');
const { get4kHdHubStreams } = require('./4khdhub-source');
const { getBingeBangStreams, verifyPlayToken, rewriteM3u8 } = require('./bingebang-source');
const {
  getAnimeSaltStreams,
  fetchAsWithFallback,
  getCachedAsM3u8,
  verifyAsToken,
  attachMpCdnToken,
  rewriteAsMasterM3u8,
  rewriteAsChildM3u8,
  normalizeSrtToVtt,
} = require('./animesalt-source');
const {
  getMiruroStreams,
  getCachedMrM3u8,
  verifyMrToken,
  rewriteMiruroM3u8,
} = require('./miruro-source');
const pool = require('./bb-pool');
const miruroPool = require('./miruro-pool');

const PORT = parseInt(process.env.PORT || '7000', 10);
const AS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

const BASE_MANIFEST = {
  id: 'org.stremio.texa',
  version: '1.1.4',
  name: 'Texa',
  description: 'Fast Stremio addon combining BingeBang, 4kHdHub (no 10Gbps), AnimeSalt & Miruro (Parallel Anime Servers)',
  resources: ['stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt', 'tmdb'],
  catalogs: [],
  behaviorHints: {
    configurable: true,
    configurationRequired: false,
  },
};

function getPublicBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const safeProto = rawProto === 'https' || rawProto === 'http' ? rawProto : '';
  let host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`)
    .split(',')[0]
    .trim()
    .replace(/[^a-z0-9.\-:]/gi, '');
  if (!host) host = `127.0.0.1:${PORT}`;
  if (/^[a-f0-9]{12}-[a-z0-9-]+$/i.test(host)) {
    host = `${host}.baby-beamup.club`;
  }
  const scheme = host.includes('baby-beamup.club')
    ? 'https'
    : (safeProto || (req.socket && req.socket.encrypted ? 'https' : 'http'));
  return `${scheme}://${host}`;
}

function parseCfg(cfgStr) {
  const out = { bingebang: true, hub4k: true, animesalt: true, miruro: true };
  if (!cfgStr) return out;
  try {
    const obj = JSON.parse(Buffer.from(cfgStr, 'base64url').toString('utf8'));
    if (obj && typeof obj === 'object') {
      if (obj.bb === 0 || obj.bingebang === false) out.bingebang = false;
      if (obj.hd === 0 || obj.hub4k === false) out.hub4k = false;
      if (obj.as === 0 || obj.animesalt === false) out.animesalt = false;
      if (obj.mr === 0 || obj.miruro === false) out.miruro = false;
    }
  } catch { /* ignore */ }
  return out;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function renderConfigureHtml(baseUrl) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Texa · Stremio Addon</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, sans-serif; background: #0c0d14; color: #f1f5f9; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
  .card { max-width: 520px; width: 100%; background: #151824; border: 1px solid #262b3d; border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
  h1 { margin: 0 0 6px; font-size: 1.7rem; }
  p { margin: 0 0 20px; color: #94a3b8; line-height: 1.5; }
  label { display: flex; align-items: center; gap: 10px; padding: 12px 14px; background: #1c2030; border-radius: 10px; margin-bottom: 10px; cursor: pointer; }
  .btn { display: inline-block; background: #6366f1; color: #fff; text-decoration: none; font-weight: 600; padding: 12px 18px; border-radius: 10px; border: 0; cursor: pointer; font-size: 1rem; margin-right: 8px; }
  .btn-sec { background: #262b3d; }
  code { display: block; margin-top: 16px; padding: 10px; background: #0b0d14; border-radius: 8px; font-size: .82rem; word-break: break-all; color: #cbd5e1; }
</style>
</head>
<body>
<div class="card">
  <h1>Texa Addon</h1>
  <p>Streams from <strong>BingeBang</strong> (HLS + multi-quality MP4 + all subtitles), <strong>4kHdHub</strong> (Workers, FSL/R2, ZipDisk, PixelDrain — excluding 10Gbps), <strong>AnimeSalt</strong> &amp; <strong>Miruro</strong> (All servers parallelized, SSub/Sub/Dub HLS + subtitles).</p>
  <label><input type="checkbox" id="bb" checked /> Enable BingeBang</label>
  <label><input type="checkbox" id="hd" checked /> Enable 4kHdHub</label>
  <label><input type="checkbox" id="as" checked /> Enable AnimeSalt</label>
  <label><input type="checkbox" id="mr" checked /> Enable Miruro</label>
  <div style="margin-top:18px">
    <a class="btn" id="install" href="#">Install in Stremio</a>
    <button class="btn btn-sec" id="copy" type="button">Copy Manifest URL</button>
  </div>
  <code id="url"></code>
</div>
<script>
const base = ${JSON.stringify(baseUrl)};
function buildUrl() {
  const bb = document.getElementById('bb').checked;
  const hd = document.getElementById('hd').checked;
  const as = document.getElementById('as').checked;
  const mr = document.getElementById('mr').checked;
  if (bb && hd && as && mr) return base + '/manifest.json';
  const cfg = btoa(JSON.stringify({ bb: bb ? 1 : 0, hd: hd ? 1 : 0, as: as ? 1 : 0, mr: mr ? 1 : 0 })).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
  return base + '/cfg/' + cfg + '/manifest.json';
}
function sync() {
  const u = buildUrl();
  document.getElementById('url').textContent = u;
  document.getElementById('install').href = 'stremio://' + u.replace(/^https?:\\/\\//, '');
}
document.getElementById('bb').onchange = sync;
document.getElementById('hd').onchange = sync;
document.getElementById('as').onchange = sync;
document.getElementById('mr').onchange = sync;
document.getElementById('copy').onclick = () => navigator.clipboard && navigator.clipboard.writeText(buildUrl());
sync();
</script>
</body>
</html>`;
}

const INFLIGHT = new Map();
const _bbM3u8Cache = new Map();
const BB_M3U8_CACHE_TTL = 45 * 1000;

async function handleStream(req, res, type, rawId, cfg, tmoMs = 0) {
  const publicBaseUrl = getPublicBaseUrl(req);
  const effectiveTmo = tmoMs >= 2000 ? tmoMs : 10200;
  const key = `${publicBaseUrl}|${type}|${rawId}|${cfg.bingebang ? 1 : 0}|${cfg.hub4k ? 1 : 0}|${cfg.animesalt ? 1 : 0}|${cfg.miruro ? 1 : 0}|${effectiveTmo}`;

  let work = INFLIGHT.get(key);
  if (!work) {
    const deadline = Date.now() + effectiveTmo;
    work = (async () => {
      const metaP = resolveMetaFast(type, rawId);
      const metaBudget = Math.min(2300, Math.max(1200, effectiveTmo - 3500));
      const meta = await Promise.race([metaP, new Promise((r) => setTimeout(() => r(null), metaBudget))]);
      if (!meta) return { streams: [] };

      const srcDeadline = deadline - 450;
      const asDeadline = deadline - 300;
      let bbStreams = [];
      let hubStreams = [];
      let asStreams = [];
      let mrStreams = [];
      const tasks = [];
      if (cfg.bingebang) tasks.push(getBingeBangStreams(meta, publicBaseUrl, srcDeadline).then((r) => { bbStreams = r || []; }).catch(() => {}));
      if (cfg.hub4k) tasks.push(get4kHdHubStreams(meta, srcDeadline).then((r) => { hubStreams = r || []; }).catch(() => {}));
      if (cfg.animesalt) tasks.push(getAnimeSaltStreams(meta, publicBaseUrl, asDeadline).then((r) => { asStreams = r || []; }).catch(() => {}));
      if (cfg.miruro) tasks.push(getMiruroStreams(meta, publicBaseUrl, srcDeadline).then((r) => { mrStreams = r || []; }).catch(() => {}));

      const outerWait = Math.max(250, deadline - Date.now() - 180);
      await Promise.race([Promise.all(tasks), new Promise((r) => setTimeout(r, outerWait))]);
      if (meta.isSeries && !meta.epTitle && meta._enrichP) {
        const remE = Math.min(180, Math.max(0, deadline - Date.now() - 120));
        if (remE > 30) await Promise.race([meta._enrichP, new Promise((r) => setTimeout(r, remE))]);
      }
      const all = [...bbStreams, ...hubStreams, ...asStreams, ...mrStreams];
      if (meta.isSeries && meta.epTitle) {
        const tag = ` \u23e3 S${meta.season}E${meta.episode}\n`;
        const fullTag = ` \u23e3 S${meta.season}E${meta.episode} \u2022 ${meta.epTitle}\n`;
        for (const s of all) {
          if (s && s.title && s.title.includes(tag)) {
            s.title = s.title.replace(tag, fullTag);
            s.description = s.title;
          }
        }
      }
      return { streams: all };
    })().finally(() => {
      if (INFLIGHT.get(key) === work) INFLIGHT.delete(key);
    });
    INFLIGHT.set(key, work);
  }

  const payload = await work;
  return sendJson(res, 200, payload);
}

async function handleBbPlay(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyPlayToken(t);
  if (!data || !data.u || !data.px) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }

  const publicBaseUrl = getPublicBaseUrl(req);
  const targetUrl = data.u;
  const px = data.px;
  const ref = data.ref || 'https://bingebang.sx';

  const looksLikeM3u8 = Boolean(data.m) || /\.m3u8(?:$|[?#])/i.test(targetUrl);
  if (looksLikeM3u8) {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    const mKey = `${px}|${targetUrl}`;
    const mHit = _bbM3u8Cache.get(mKey);
    const directSegs = Boolean(data.d);
    if (mHit && Date.now() - mHit.at < BB_M3U8_CACHE_TTL) {
      const rewritten = rewriteM3u8(mHit.text, mHit.finalUrl, mHit.px || px, ref, publicBaseUrl, Number(data.q) || 0, directSegs);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(rewritten);
    }
    try {
      let up = null;
      let lastErr = null;
      let usedPx = px;
      const isWorkersTarget = /\.workers\.dev(?:$|[/?#])/i.test(targetUrl);
      const tries = px === 'direct'
        ? [{ px: 'direct', tmo: 5000 }]
        : (isWorkersTarget ? [{ px, tmo: 4800 }, { px, tmo: 4000 }] : [{ px, tmo: 4800 }, { px: 'direct', tmo: 3200 }]);
      for (const attempt of tries) {
        try {
          const r = await pool.fetchFollowPooled(attempt.px, targetUrl, {
            headers: { Referer: `${ref}/`, Origin: ref },
            timeoutMs: attempt.tmo,
          }, 5);
          up = r;
          usedPx = attempt.px;
          if (r && r.status >= 200 && r.status < 300) break;
          if (r && (r.status === 403 || r.status === 404)) {
            if (attempt.px !== 'direct' && !isWorkersTarget) continue;
            if (isWorkersTarget) continue;
            break;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      if (!up) {
        if (px !== 'direct') pool.markBadProxy(px);
        throw (lastErr || new Error('proxy error'));
      }
      const text = up.body.toString('utf8');
      if (up.status >= 200 && up.status < 300 && text.trimStart().startsWith('#EXTM3U')) {
        if (_bbM3u8Cache.size >= 200) _bbM3u8Cache.delete(_bbM3u8Cache.keys().next().value);
        _bbM3u8Cache.set(mKey, { at: Date.now(), text, finalUrl: up.finalUrl || targetUrl, px: usedPx });
        const rewritten = rewriteM3u8(text, up.finalUrl || targetUrl, usedPx, ref, publicBaseUrl, Number(data.q) || 0, directSegs);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        return res.end(rewritten);
      }
      res.writeHead(up.status || 502, {
        'Content-Type': up.headers['content-type'] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(up.body);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.message || 'proxy error');
    }
  }

  // Binary segment / progressive MP4 Range streaming (retry proxy once on transient drop; direct fallback only on non-workers.dev)
  const isWorkers = /\.workers\.dev(?:$|[/?#])/i.test(targetUrl);
  const pipeTries = px === 'direct' ? ['direct'] : (isWorkers ? [px, px] : [px, px, 'direct']);
  let pipeErr = null;
  const pipeHdrs = { ...req.headers, _method: req.method };
  for (const tryPx of pipeTries) {
    try {
      await pool.pipeFollow(tryPx, targetUrl, pipeHdrs, res, 5);
      return;
    } catch (e) {
      pipeErr = e;
      if (tryPx !== 'direct' && !res.headersSent) {
        pool.markBadProxy(tryPx, 2 * 60 * 1000);
      }
      if (res.headersSent) break;
    }
  }
  if (!res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
  }
  if (!res.writableEnded) res.end((pipeErr && pipeErr.message) || 'stream error');
}

async function handleAsPlay(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyAsToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const publicBaseUrl = getPublicBaseUrl(req);
  const targetUrl = data.mp && data.k !== 'seg' ? attachMpCdnToken(data.u) : data.u;
  const ref = data.ref || 'https://ravok.buzz/';
  const isPlaylist = data.k === 'master' || data.k === 'child';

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
      const cached = data.k === 'master' ? (getCachedAsM3u8(data.u) || getCachedAsM3u8(targetUrl)) : null;
      const r = cached
        ? { ok: true, status: 200, text: cached.text, url: cached.finalUrl }
        : await fetchAsWithFallback(targetUrl, { referer: ref, preferPx: data.px, timeoutMs: 6500 });
      const txt = r && r.text ? r.text : '';
      if (!r || !r.ok || !txt.includes('#EXTM3U')) {
        res.writeHead((r && r.status) || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('upstream playlist error');
      }
      const rewritten = data.k === 'master'
        ? rewriteAsMasterM3u8(txt, r.url || targetUrl, publicBaseUrl, Number(data.q) || 0, Boolean(data.mp), data.px || '')
        : rewriteAsChildM3u8(txt, r.url || targetUrl, publicBaseUrl, Boolean(data.mp));
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(rewritten);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.message || 'proxy error');
    }
  }

  const hdrAc = new AbortController();
  const hdrTimer = setTimeout(() => hdrAc.abort(), 10000);
  try {
    const hdrs = { 'User-Agent': AS_UA, Referer: ref };
    if (req.headers.range) hdrs.Range = req.headers.range;
    const up = await fetch(targetUrl, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: hdrs,
      redirect: 'follow',
      signal: hdrAc.signal,
    }).catch(() => null);
    clearTimeout(hdrTimer);

    if ((!up || !up.ok) && data.px && data.px !== 'direct') {
      const pr = await miruroPool.fetchViaProxy(data.px, targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: hdrs,
        timeoutMs: 8500,
      }).catch(() => null);
      if (pr && pr.status >= 200 && pr.status < 400) {
        const rawCtP = String((pr.headers && pr.headers['content-type']) || '').toLowerCase();
        const ctP = (!rawCtP || /javascript|css|font|woff|text\/plain/i.test(rawCtP)) ? 'video/mp2t' : rawCtP;
        const outP = { 'Content-Type': ctP, 'Access-Control-Allow-Origin': '*' };
        if (pr.headers && pr.headers['content-range']) outP['Content-Range'] = pr.headers['content-range'];
        if (pr.body && req.method !== 'HEAD') outP['Content-Length'] = pr.body.length;
        res.writeHead(pr.status, outP);
        return res.end(req.method === 'HEAD' ? undefined : pr.body);
      }
    }
    if (!up) throw new Error('upstream fetch failed');

    const rawCt = String(up.headers.get('content-type') || '').toLowerCase();
    const ct = (!rawCt || /javascript|css|font|woff|text\/plain/i.test(rawCt)) ? 'video/mp2t' : rawCt;
    const outHdrs = {
      'Content-Type': ct,
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': up.headers.get('accept-ranges') || 'bytes',
    };
    const cr = up.headers.get('content-range');
    const cl = up.headers.get('content-length');
    if (cr) outHdrs['Content-Range'] = cr;
    if (cl) outHdrs['Content-Length'] = cl;
    res.writeHead(up.status, outHdrs);
    if (req.method === 'HEAD' || !up.body) return res.end();
    const bodyStream = Readable.fromWeb(up.body);
    res.once('close', () => { try { bodyStream.destroy(); } catch { /* ignore */ } });
    bodyStream.on('error', () => { if (!res.writableEnded) res.end(); });
    bodyStream.pipe(res);
  } catch (e) {
    clearTimeout(hdrTimer);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    }
    if (!res.writableEnded) res.end(e.message || 'proxy error');
  }
}

async function handleAsSub(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyAsToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  try {
    const r = await fetchAsWithFallback(data.u, {
      referer: data.ref || 'https://ravok.buzz/',
      timeoutMs: 5500,
    });
    if (!r || !r.ok || !r.text || (/^\s*file not found\s*$/i.test(r.text)) || (!/-->/i.test(r.text) && !/^\s*WEBVTT/i.test(r.text))) {
      res.writeHead((r && r.status && r.status >= 400) ? r.status : 404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end('subtitle upstream error');
    }
    const vtt = normalizeSrtToVtt(r.text);
    res.writeHead(200, {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    });
    return res.end(vtt);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end(e.message || 'subtitle error');
  }
}

async function handleMrPlay(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyMrToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    return res.end();
  }
  const publicBaseUrl = getPublicBaseUrl(req);
  const hdrs = {};
  if (data.r) hdrs.Referer = data.r;
  if (data.o) hdrs.Origin = data.o;
  try {
    const cached = data.k === 'master' ? getCachedMrM3u8(data.u) : null;
    const r = cached
      ? { ok: true, status: 200, text: cached.text, url: cached.finalUrl }
      : await fetchAsWithFallback(data.u, { headers: hdrs, timeoutMs: 7500 });
    const txt = r && r.text ? r.text : '';
    if (!r || !r.ok || !txt.trimStart().startsWith('#EXTM3U')) {
      res.writeHead((r && r.status) || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end('upstream playlist error');
    }
    const rewritten = rewriteMiruroM3u8(txt, r.url || data.u, data, publicBaseUrl);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    return res.end(rewritten);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end(e.message || 'miruro playlist error');
  }
}

function createServer() {
  pool.refreshPool(false).catch(() => {});
  miruroPool.refreshPool(false).catch(() => {});
  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': '*',
      });
      return res.end();
    }

    const urlObj = new URL(req.url || '/', 'http://localhost');
    const path = urlObj.pathname;

    if (path === '/_health') {
      return sendJson(res, 200, {
        ok: 1,
        name: 'texa',
        version: BASE_MANIFEST.version,
        pool: pool.poolStatus(),
        miruroPool: miruroPool.poolStatus(),
      });
    }

    if (path === '/_diag') {
      await Promise.allSettled([pool.refreshPool(true), miruroPool.refreshPool(true)]);
      return sendJson(res, 200, {
        ok: 1,
        pool: pool.poolStatus(),
        miruroPool: miruroPool.poolStatus(),
      });
    }

    if (path === '/' || path === '/configure' || /^\/cfg\/[^/]+\/configure$/.test(path)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(renderConfigureHtml(getPublicBaseUrl(req)));
    }

    if (path === '/manifest.json' || /^\/cfg\/[^/]+\/manifest\.json$/.test(path)) {
      return sendJson(res, 200, BASE_MANIFEST);
    }

    if (path === '/bb-play' || /^\/bb-play\/[^/]+\.(?:m3u8|mp4|ts)$/i.test(path)) {
      return handleBbPlay(req, res, urlObj);
    }

    if (path === '/as-play' || /^\/as-play\/[^/]+\.(?:m3u8|ts)$/i.test(path)) {
      return handleAsPlay(req, res, urlObj);
    }

    if (path === '/as-sub') {
      return handleAsSub(req, res, urlObj);
    }

    if (path === '/mr-play' || /^\/mr-play\/[^/]+\.m3u8$/i.test(path)) {
      return handleMrPlay(req, res, urlObj);
    }

    const tmoParam = parseInt(urlObj.searchParams.get('tmo') || '0', 10);
    const tmoMs = Number.isFinite(tmoParam) ? Math.min(15000, Math.max(0, tmoParam)) : 0;

    let m = /^\/stream\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (m) {
      return handleStream(req, res, m[1], m[2], parseCfg(null), tmoMs);
    }

    m = /^\/cfg\/([^/]+)\/stream\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (m) {
      return handleStream(req, res, m[2], m[3], parseCfg(m[1]), tmoMs);
    }

    res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ err: 'not found' }));
  });
}

if (require.main === module) {
  const srv = createServer();
  srv.listen(PORT, '0.0.0.0', () => {
    console.log(`Texa addon listening on 0.0.0.0:${PORT}`);
    pool.startDaemon();
    pool.refreshPool(false).catch(() => {});
    miruroPool.startDaemon();
    miruroPool.refreshPool(false).catch(() => {});
    setInterval(() => pool.refreshPool(false).catch(() => {}), 2.5 * 60 * 1000).unref();
    setInterval(() => miruroPool.refreshPool(false).catch(() => {}), 2.5 * 60 * 1000).unref();
  });
}

module.exports = { createServer, BASE_MANIFEST, getPublicBaseUrl };
