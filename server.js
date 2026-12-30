'use strict';

const http = require('node:http');
const { Readable } = require('node:stream');
const { resolveMetaFast } = require('./tmdb');
const { get4kHdHubStreams } = require('./4khdhub-source');
const {
  getVidRockStreams,
  verifyVrToken,
  rewriteVrM3u8,
  VIDROCK_BASE,
} = require('./vidrock-source');
const { getCynevaStreams } = require('./cyneva-source');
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
const { getMovieDokanStreams } = require('./moviedokan-source');
const { getCineGoStreams, handleCgPlay } = require('./cinego-source');
const { getCineSrcStreams, handleCsPlay } = require('./cinesrc-source');
const uh = require('./uncensoredhentai-source');
const miruroPool = require('./miruro-pool');

const PORT = parseInt(process.env.PORT || '7000', 10);
const AS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

function buildManifest(cfg) {
  const showUh = !cfg || cfg.uncensoredhentai !== false;
  const uhGenres = uh.getGenres();
  const catalogs = [];
  if (showUh) {
    catalogs.push({
      type: 'series',
      id: 'uncensoredhentai',
      name: 'UncensoredHentai (18+)',
      extra: [
        { name: 'genre', isRequired: false, options: uhGenres.map((g) => g.name) },
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
    });
  }
  const resources = [];
  if (catalogs.length) resources.push('catalog');
  if (showUh) resources.push({ name: 'meta', types: ['series'], idPrefixes: ['uh'] });
  resources.push({ name: 'stream', types: ['movie', 'series'], idPrefixes: showUh ? ['tt', 'tmdb', 'uh'] : ['tt', 'tmdb'] });
  return {
    id: 'org.stremio.texa',
    version: require('./package.json').version || '1.8.0',
    name: 'Texa',
    description: 'Fast Stremio addon combining VidRock, Cyneva, 4kHdHub, AnimeSalt, Miruro, MovieDokan, CineGo, CineSrc & UncensoredHentai (no 10Gbps)',
    resources,
    types: ['movie', 'series'],
    idPrefixes: showUh ? ['tt', 'tmdb', 'uh'] : ['tt', 'tmdb'],
    catalogs,
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
  };
}

const BASE_MANIFEST = buildManifest(null);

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
  const out = {
    vidrock: true,
    cyneva: true,
    hub4k: true,
    animesalt: true,
    miruro: true,
    moviedokan: true,
    cinego: true,
    cinesrc: true,
    uncensoredhentai: true,
  };
  if (!cfgStr) return out;
  try {
    const b64 = String(cfgStr).replace(/-/g, '+').replace(/_/g, '/');
    const obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    if (obj && typeof obj === 'object') {
      if (obj.vr === 0 || obj.vidrock === false) out.vidrock = false;
      if (obj.cy === 0 || obj.cyneva === false) out.cyneva = false;
      if (obj.hd === 0 || obj.hub4k === false) out.hub4k = false;
      if (obj.as === 0 || obj.animesalt === false) out.animesalt = false;
      if (obj.mr === 0 || obj.miruro === false) out.miruro = false;
      if (obj.mdk === 0 || obj.moviedokan === false) out.moviedokan = false;
      if (obj.cg === 0 || obj.cinego === false) out.cinego = false;
      if (obj.cs === 0 || obj.cinesrc === false) out.cinesrc = false;
      if (obj.uh === 0 || obj.uncensoredhentai === false) out.uncensoredhentai = false;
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
  <p>Streams from <strong>VidRock</strong>, <strong>Cyneva</strong>, <strong>4kHdHub</strong>, <strong>AnimeSalt</strong>, <strong>Miruro</strong>, <strong>MovieDokan</strong>, <strong>CineGo</strong>, <strong>CineSrc</strong> &amp; <strong>UncensoredHentai (18+)</strong> (excluding 10Gbps).</p>
  <label><input type="checkbox" id="vr" checked /> Enable VidRock</label>
  <label><input type="checkbox" id="cy" checked /> Enable Cyneva</label>
  <label><input type="checkbox" id="hd" checked /> Enable 4kHdHub</label>
  <label><input type="checkbox" id="as" checked /> Enable AnimeSalt</label>
  <label><input type="checkbox" id="mr" checked /> Enable Miruro</label>
  <label><input type="checkbox" id="mdk" checked /> Enable MovieDokan</label>
  <label><input type="checkbox" id="cg" checked /> Enable CineGo</label>
  <label><input type="checkbox" id="cs" checked /> Enable CineSrc</label>
  <label><input type="checkbox" id="uh" checked /> Enable UncensoredHentai (18+)</label>
  <div style="margin-top:18px">
    <a class="btn" id="install" href="#">Install in Stremio</a>
    <button class="btn btn-sec" id="copy" type="button">Copy Manifest URL</button>
  </div>
  <code id="url"></code>
</div>
<script>
const base = ${JSON.stringify(baseUrl)};
const IDS = ['vr','cy','hd','as','mr','mdk','cg','cs','uh'];
function buildUrl() {
  const vals = {};
  let all = true;
  for (const id of IDS) {
    const on = document.getElementById(id).checked;
    vals[id] = on ? 1 : 0;
    if (!on) all = false;
  }
  if (all) return base + '/manifest.json';
  const cfg = btoa(JSON.stringify(vals)).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
  return base + '/cfg/' + cfg + '/manifest.json';
}
function sync() {
  const u = buildUrl();
  document.getElementById('url').textContent = u;
  document.getElementById('install').href = 'stremio://' + u.replace(/^https?:\\/\\//, '');
}
for (const id of IDS) document.getElementById(id).onchange = sync;
document.getElementById('copy').onclick = () => navigator.clipboard && navigator.clipboard.writeText(buildUrl());
sync();
</script>
</body>
</html>`;
}

const INFLIGHT = new Map();

async function runSourceWithRetry(fn, srcDeadline) {
  try {
    return (await fn()) || [];
  } catch {
    if (srcDeadline - Date.now() >= 2400) {
      try {
        return (await fn()) || [];
      } catch {
        return [];
      }
    }
    return [];
  }
}

async function handleStream(req, res, type, rawId, cfg, tmoMs = 0) {
  const publicBaseUrl = getPublicBaseUrl(req);
  const effectiveTmo = Math.min(7200, tmoMs >= 2000 ? tmoMs : 6400);
  const key = `${publicBaseUrl}|${type}|${rawId}|${cfg.vidrock ? 1 : 0}|${cfg.cyneva ? 1 : 0}|${cfg.hub4k ? 1 : 0}|${cfg.animesalt ? 1 : 0}|${cfg.miruro ? 1 : 0}|${cfg.moviedokan ? 1 : 0}|${cfg.cinego ? 1 : 0}|${cfg.cinesrc ? 1 : 0}|${cfg.uncensoredhentai ? 1 : 0}|${effectiveTmo}`;

  let work = INFLIGHT.get(key);
  if (!work) {
    const deadline = Date.now() + effectiveTmo;
    work = (async () => {
      const metaP = resolveMetaFast(type, rawId);
      const metaBudget = Math.min(1800, Math.max(1200, effectiveTmo - 4500));
      const meta = await Promise.race([metaP, new Promise((r) => setTimeout(() => r(null), metaBudget))]);
      if (!meta) return { streams: [] };

      const srcDeadline = deadline - 220;
      const asDeadline = deadline - 260;
      let vrStreams = [];
      let cyStreams = [];
      let hubStreams = [];
      let asStreams = [];
      let mrStreams = [];
      let mdkStreams = [];
      let cgStreams = [];
      let csStreams = [];
      let uhStreams = [];
      const tasks = [];
      if (cfg.vidrock) tasks.push(runSourceWithRetry(() => getVidRockStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { vrStreams = r; }));
      if (cfg.cyneva) tasks.push(runSourceWithRetry(() => getCynevaStreams(meta, srcDeadline), srcDeadline).then((r) => { cyStreams = r; }));
      if (cfg.hub4k) tasks.push(runSourceWithRetry(() => get4kHdHubStreams(meta, srcDeadline), srcDeadline).then((r) => { hubStreams = r; }));
      if (cfg.animesalt) tasks.push(runSourceWithRetry(() => getAnimeSaltStreams(meta, publicBaseUrl, asDeadline), asDeadline).then((r) => { asStreams = r; }));
      if (cfg.miruro) tasks.push(runSourceWithRetry(() => getMiruroStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { mrStreams = r; }));
      if (cfg.moviedokan) tasks.push(runSourceWithRetry(() => getMovieDokanStreams(meta, srcDeadline), srcDeadline).then((r) => { mdkStreams = r; }));
      if (cfg.cinego) tasks.push(runSourceWithRetry(() => getCineGoStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { cgStreams = r; }));
      if (cfg.cinesrc) tasks.push(runSourceWithRetry(() => getCineSrcStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { csStreams = r; }));
      if (cfg.uncensoredhentai) tasks.push(runSourceWithRetry(() => uh.getUhStreams(rawId, meta, meta.episode || 1, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { uhStreams = r; }));

      const outerWait = Math.max(250, deadline - Date.now() - 110);
      await Promise.race([Promise.all(tasks), new Promise((r) => setTimeout(r, outerWait))]);
      if (meta.isSeries && !meta.epTitle && meta._enrichP) {
        const remE = Math.min(180, Math.max(0, deadline - Date.now() - 120));
        if (remE > 30) await Promise.race([meta._enrichP, new Promise((r) => setTimeout(r, remE))]);
      }
      const all = [...vrStreams, ...cyStreams, ...hubStreams, ...asStreams, ...mrStreams, ...mdkStreams, ...cgStreams, ...csStreams, ...uhStreams];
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

async function handleVrPlay(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyVrToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const publicBaseUrl = getPublicBaseUrl(req);
  const hdrs = {
    'User-Agent': AS_UA,
    Referer: `${VIDROCK_BASE}/`,
    Origin: VIDROCK_BASE,
  };
  if (data.k === 'pl') {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    try {
      let up = await fetch(data.u, { headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(6500) }).catch(() => null);
      let txt = (up && up.ok) ? await up.text() : '';
      let finalPlUrl = (up && up.url) || data.u;
      let usedPx = data.px || '';
      if (!txt.includes('#EXTM3U')) {
        const pxList = [data.px, ...miruroPool.getFastNodes(3)].filter((x, i, a) => x && x !== 'direct' && a.indexOf(x) === i);
        for (const px of pxList) {
          const pr = await miruroPool.fetchViaProxy(px, data.u, { timeoutMs: 5000, headers: hdrs }).catch(() => null);
          const pt = pr && pr.body ? pr.body.toString('utf8') : '';
          if (pr && pr.status >= 200 && pr.status < 400 && pt.includes('#EXTM3U')) {
            txt = pt;
            finalPlUrl = pr.finalUrl || data.u;
            usedPx = px;
            break;
          }
        }
      }
      if (!txt.includes('#EXTM3U')) {
        res.writeHead(up.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('vidrock playlist error');
      }
      const rw = rewriteVrM3u8(txt, finalPlUrl, publicBaseUrl, usedPx);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(rw);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.message || 'vidrock proxy error');
    }
  }

  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), 12000);
  try {
    if (req.headers.range) hdrs.Range = req.headers.range;
    const up = await fetch(data.u, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: hdrs,
      redirect: 'follow',
      signal: ac.signal,
    }).catch(() => null);
    clearTimeout(tm);
    if ((!up || !up.ok) && (data.px || miruroPool.getFastNodes(2).length)) {
      const pxList = [data.px, ...miruroPool.getFastNodes(2)].filter((x, i, a) => x && x !== 'direct' && a.indexOf(x) === i);
      for (const px of pxList) {
        const pr = await miruroPool.fetchViaProxy(px, data.u, {
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: hdrs,
          timeoutMs: 8000,
        }).catch(() => null);
        if (pr && pr.status >= 200 && pr.status < 400) {
          const ctP = (pr.headers && pr.headers['content-type']) || 'video/mp2t';
          const outP = { 'Content-Type': ctP, 'Access-Control-Allow-Origin': '*' };
          if (pr.headers && pr.headers['content-range']) outP['Content-Range'] = pr.headers['content-range'];
          if (pr.body && req.method !== 'HEAD') outP['Content-Length'] = pr.body.length;
          res.writeHead(pr.status, outP);
          return res.end(req.method === 'HEAD' ? undefined : pr.body);
        }
      }
    }
    if (!up) throw new Error('vidrock seg fetch failed');
    const ct = up.headers.get('content-type') || 'video/mp2t';
    const outH = {
      'Content-Type': ct,
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': up.headers.get('accept-ranges') || 'bytes',
    };
    if (up.headers.get('content-range')) outH['Content-Range'] = up.headers.get('content-range');
    if (up.headers.get('content-length')) outH['Content-Length'] = up.headers.get('content-length');
    res.writeHead(up.status, outH);
    if (req.method === 'HEAD' || !up.body) return res.end();
    const s = Readable.fromWeb(up.body);
    res.once('close', () => { try { s.destroy(); } catch {} });
    s.on('error', () => { if (!res.writableEnded) res.end(); });
    s.pipe(res);
  } catch (e) {
    clearTimeout(tm);
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    if (!res.writableEnded) res.end(e.message || 'vidrock seg error');
  }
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
        miruroPool: miruroPool.poolStatus(),
      });
    }

    if (path === '/_diag') {
      await miruroPool.refreshPool(true);
      return sendJson(res, 200, {
        ok: 1,
        miruroPool: miruroPool.poolStatus(),
      });
    }

    if (path === '/' || path === '/configure' || /^\/cfg\/[^/]+\/configure$/.test(path)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(renderConfigureHtml(getPublicBaseUrl(req)));
    }

    if (path === '/manifest.json') {
      await uh.discoverGenres(false).catch(() => {});
      return sendJson(res, 200, buildManifest(null));
    }
    const cfgManM = /^\/cfg\/([^/]+)\/manifest\.json$/.exec(path);
    if (cfgManM) {
      await uh.discoverGenres(false).catch(() => {});
      return sendJson(res, 200, buildManifest(parseCfg(cfgManM[1])));
    }

    if (path === '/vr-play' || /^\/vr-play\/[^/]+\.(?:m3u8|ts)$/i.test(path)) {
      return handleVrPlay(req, res, urlObj);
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

    if (path === '/cg-play' || /^\/cg-play\/[^/]+\.(?:m3u8|ts)$/i.test(path)) {
      return handleCgPlay(req, res, urlObj, getPublicBaseUrl(req));
    }

    if (path === '/cs-play' || /^\/cs-play\/[^/]+\.(?:m3u8|ts)$/i.test(path)) {
      return handleCsPlay(req, res, urlObj, getPublicBaseUrl(req));
    }

    if (path === '/uh-play' || /^\/uh-play\/[^/]+\.mp4$/i.test(path)) {
      return uh.handleUhPlay(req, res, urlObj);
    }

    const uhImgM = /^\/uh\/img\/([A-Za-z0-9_-]+)(?:\.[a-z0-9]+)?$/i.exec(path);
    if (uhImgM) {
      return uh.handleUhImageProxy(req, res, uhImgM[1]);
    }

    const tmoParam = parseInt(urlObj.searchParams.get('tmo') || '0', 10);
    const tmoMs = Number.isFinite(tmoParam) ? Math.min(15000, Math.max(0, tmoParam)) : 0;

    let decodedPath = path;
    try { decodedPath = decodeURIComponent(path); } catch { decodedPath = path; }

    let m = /^(?:\/cfg\/([^/]+))?\/catalog\/series\/uncensoredhentai(?:\/(.*))?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.uncensoredhentai) return sendJson(res, 200, { metas: [] });
      const ex = {};
      if (m[2]) m[2].split('&').forEach((kv) => { const idx = kv.indexOf('='); if (idx > 0) ex[kv.slice(0, idx)] = decodeURIComponent(kv.slice(idx + 1)); });
      for (const [qk, qv] of urlObj.searchParams) if (!ex[qk]) ex[qk] = qv;
      const metas = await uh.getCatalog(ex.genre || '', ex.search || '', Number(ex.skip || 0) || 0, tmoMs || 9500, getPublicBaseUrl(req)).catch(() => []);
      return sendJson(res, 200, { metas });
    }

    m = /^(?:\/cfg\/([^/]+))?\/meta\/series\/uh:([^/.]+?)(?:[:/]\d+[:/]\d+)?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.uncensoredhentai) return sendJson(res, 200, { meta: null });
      const meta = await uh.getMeta(m[2], tmoMs || 9500, getPublicBaseUrl(req)).catch(() => null);
      return sendJson(res, 200, { meta });
    }

    m = /^(?:\/cfg\/([^/]+))?\/stream\/series\/(uh:[^/]+)\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.uncensoredhentai) return sendJson(res, 200, { streams: [] });
      const streams = await uh.getUhStreams(m[2], null, 1, getPublicBaseUrl(req), Date.now() + (tmoMs || 9500)).catch(() => []);
      return sendJson(res, 200, { streams });
    }

    m = /^\/stream\/([^/]+)\/([^/]+)\.json$/.exec(decodedPath);
    if (m) {
      return handleStream(req, res, m[1], m[2], parseCfg(null), tmoMs);
    }

    m = /^\/cfg\/([^/]+)\/stream\/([^/]+)\/([^/]+)\.json$/.exec(decodedPath);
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
    miruroPool.startDaemon();
    miruroPool.refreshPool(false).catch(() => {});
    uh.discoverGenres(false).catch(() => {});
    setInterval(() => {
      miruroPool.refreshPool(false).catch(() => {});
    }, 3 * 60 * 1000).unref();
  });
}

module.exports = { createServer, BASE_MANIFEST, buildManifest, getPublicBaseUrl };
