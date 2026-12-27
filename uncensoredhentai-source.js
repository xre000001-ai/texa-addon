'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { Readable } = require('node:stream');

const BASE_URL = (process.env.UH_BASE || 'https://uncensoredhentai.xxx').replace(/\/+$/, '');
const NH_BASE = 'https://nhplayer.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TOKEN_SECRET = process.env.TEXA_TOKEN_SECRET || crypto.createHash('sha256').update('texa-uh-secret-v1').digest();

const BASE_GENRES = [
  { name: 'Latest', path: '/latest/' },
  { name: 'Popular', path: '/popular/' },
  { name: 'Most Liked', path: '/most-liked/' },
  { name: 'All Series', path: '/series/' },
  { name: 'Uncensored', path: '/genres/uncensored/' },
  { name: 'Big Boobs', path: '/genres/big-boobs/' },
  { name: 'Blowjob', path: '/genres/blow-job/' },
  { name: 'Creampie', path: '/genres/creampie/' },
  { name: 'Anal', path: '/genres/anal/' },
  { name: 'Harem', path: '/genres/harem/' },
  { name: 'Fantasy', path: '/genres/fantasy/' },
  { name: 'School Girl', path: '/genres/school-girl/' },
  { name: 'Rape', path: '/genres/rape/' },
  { name: 'Yuri', path: '/genres/yuri/' },
  { name: 'Milf', path: '/genres/milf/' },
  { name: 'Tentacles', path: '/genres/tentacles/' },
  { name: 'Vanilla', path: '/genres/vanilla/' },
];

let _dynamicGenres = BASE_GENRES.slice();
let _discoverAt = 0;
let _discoverFlight = null;

const CAT_TTL = 10 * 60 * 1000;
const META_TTL = 30 * 60 * 1000;
const STREAM_TTL = 15 * 60 * 1000;
const DISCOVER_TTL = 30 * 60 * 1000;
const _catCache = new Map();
const _metaCache = new Map();
const _streamCache = new Map();
const _imdbMetaCache = new Map();
const _inflight = new Map();

function trimMap(m, max = 160) {
  while (m.size >= max) m.delete(m.keys().next().value);
}

function dedupe(key, fn) {
  if (_inflight.has(key)) return _inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => _inflight.delete(key));
  _inflight.set(key, p);
  return p;
}

function signUhToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  return `${payload}.${sig}`;
}

function verifyUhToken(token) {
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

function decodeHtml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(s) {
  return decodeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function absUrl(raw) {
  const s = decodeHtml(String(raw || '').replace(/\\\//g, '/').trim());
  if (!s || /^data:/i.test(s)) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return `${BASE_URL}${s.startsWith('/') ? '' : '/'}${s}`;
}

function proxyUhImg(rawUrl, origin = '') {
  const u = String(rawUrl || '').trim();
  if (!u || !origin || !/^https?:\/\//i.test(u)) return u || undefined;
  const base = String(origin).replace(/\/+$/, '');
  if (u.startsWith(`${base}/uh/img/`)) return u;
  const extM = /\.(webp|jpe?g|png)(?:$|[?#])/i.exec(u);
  const ext = extM ? extM[1].toLowerCase() : 'jpg';
  return `${base}/uh/img/${Buffer.from(u, 'utf8').toString('base64url')}.${ext}`;
}

function wrapCatalogImages(items, origin) {
  if (!origin || !Array.isArray(items)) return items;
  return items.map((it) => {
    if (!it) return it;
    const p = proxyUhImg(it.poster, origin);
    const bg = proxyUhImg(it.background || it.poster, origin);
    return { ...it, ...(p ? { poster: p } : {}), ...(bg ? { background: bg } : {}) };
  });
}

function wrapMetaImages(meta, origin) {
  if (!meta || !origin) return meta;
  const out = { ...meta };
  if (out.poster) out.poster = proxyUhImg(out.poster, origin);
  if (out.background) out.background = proxyUhImg(out.background, origin);
  if (Array.isArray(out.videos)) {
    out.videos = out.videos.map((v) => (v && v.thumbnail ? { ...v, thumbnail: proxyUhImg(v.thumbnail, origin) } : v));
  }
  return out;
}

async function handleUhImageProxy(req, res, tok) {
  let target = '';
  try {
    target = Buffer.from(String(tok || '').replace(/\.[^.]+$/, ''), 'base64url').toString('utf8');
  } catch {
    target = '';
  }
  if (!/^https?:\/\//i.test(target)) {
    res.writeHead(400);
    return res.end('bad-image-token');
  }
  try {
    const r = await fetch(target, {
      headers: { 'User-Agent': UA, Referer: `${BASE_URL}/` },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) {
      res.writeHead(r.status || 502);
      return res.end('img-upstream-' + r.status);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = r.headers.get('content-type') || (/\.webp/i.test(target) ? 'image/webp' : /\.png/i.test(target) ? 'image/png' : 'image/jpeg');
    res.writeHead(200, {
      'Content-Type': ct,
      'Content-Length': buf.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    });
    return req.method === 'HEAD' ? res.end() : res.end(buf);
  } catch {
    res.writeHead(502);
    return res.end('img-proxy-error');
  }
}

async function fetchTextRetry(url, timeoutMs = 8000) {
  const tStart = Date.now();
  const budget = Math.max(2500, Number(timeoutMs) || 8000);
  const attempt = async (ms) => {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: `${BASE_URL}/`,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(2000, ms)),
    });
    if (!res.ok) throw new Error(`uh-http-${res.status}`);
    return res.text();
  };
  try {
    return await attempt(Math.min(budget, 4800));
  } catch (err) {
    const rem = budget - (Date.now() - tStart);
    if (rem >= 2000) return await attempt(rem);
    throw err;
  }
}

function sanitizeGenreLabel(s) {
  return String(s || '').replace(/\//g, ' & ').replace(/\s+/g, ' ').trim();
}

function extractGenresFromHtml(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="[^"]*\/genres\/([a-z0-9_-]+)\/"[^>]*>([\s\S]{1,400}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const slug = m[1].toLowerCase();
    const raw = stripTags(m[2]).replace(/\b\d+\s*(?:titles?|videos?|episodes?|items?)?\b/gi, '').trim();
    const name = sanitizeGenreLabel(raw);
    if (!slug || !name || name.length > 36 || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ name, path: `/genres/${slug}/` });
  }
  return out;
}

async function discoverGenres(force = false) {
  const now = Date.now();
  if (!force && _discoverAt && now - _discoverAt < DISCOVER_TTL) return _dynamicGenres;
  if (_discoverFlight) return _discoverFlight;
  _discoverFlight = (async () => {
    try {
      const html = await fetchTextRetry(`${BASE_URL}/genres/`, 6000);
      const found = extractGenresFromHtml(html);
      const merged = [];
      const seen = new Set();
      for (const g of [...BASE_GENRES, ...found]) {
        if (!g || !g.path || !g.name || seen.has(g.path)) continue;
        seen.add(g.path);
        merged.push(g);
      }
      _dynamicGenres = merged;
      _discoverAt = Date.now();
    } catch { /* keep defaults */ }
    finally { _discoverFlight = null; }
    return _dynamicGenres;
  })();
  return _discoverFlight;
}

function getGenres() {
  return _dynamicGenres.slice();
}

function splitSeriesSlugAndEp(watchSlug) {
  const clean = String(watchSlug || '').replace(/^\/+|\/+$/g, '');
  const m = /^(.*?)-(?:episode|ep|ova|part)-0*(\d+)(?:-[a-z0-9-]+)?$/i.exec(clean);
  if (m && m[1]) {
    return { seriesSlug: m[1], epNum: Number(m[2]) || 1 };
  }
  return { seriesSlug: clean, epNum: 1 };
}

function cleanSeriesTitle(rawTitle) {
  return String(rawTitle || '')
    .replace(/\s*\|\s*Uncensored Hentai.*$/i, '')
    .replace(/\s*-\s*All Episodes.*$/i, '')
    .replace(/\s+(?:Episode|Ep\.?|OVA)\s*0*\d+\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCatalogCards(html) {
  const s = String(html || '');
  const out = [];
  const seen = new Set();

  // 1. Standard catalog-card articles (/latest/, /popular/, /most-liked/, /genres/, /?s=)
  const parts = s.split(/<article\b[^>]*class="[^"]*catalog-card[^"]*"[^>]*>/i);
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i].slice(0, 4000);
    const linkM = /<a\b[^>]*class="[^"]*catalog-card-link[^"]*"[^>]*href="([^"]*\/watch\/([^/"]+)\/)"/i.exec(chunk)
      || /<a\b[^>]*href="([^"]*\/watch\/([^/"]+)\/)"/i.exec(chunk);
    if (!linkM) continue;
    const watchSlug = linkM[2];
    const { seriesSlug } = splitSeriesSlugAndEp(watchSlug);
    if (!seriesSlug || seen.has(seriesSlug)) continue;

    const ariaM = /\baria-label="([^"]+)"/i.exec(chunk);
    const titleM = /<h[234][^>]*>([\s\S]*?)<\/h[234]>/i.exec(chunk) || /\balt="([^"]+)"/i.exec(chunk);
    const rawName = stripTags((ariaM && ariaM[1]) || (titleM && titleM[1]) || '');
    const title = cleanSeriesTitle(rawName) || seriesSlug.replace(/-/g, ' ');
    if (!title) continue;

    const imgM = /<img\b[^>]*\bsrc="([^"]+)"/i.exec(chunk);
    const poster = imgM ? absUrl(imgM[1]) : undefined;
    const epTagM = /class="[^"]*poster-episode[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(chunk);
    const epTag = stripTags(epTagM ? epTagM[1] : '');

    seen.add(seriesSlug);
    out.push({
      id: `uh:${seriesSlug}`,
      type: 'series',
      name: title,
      poster,
      background: poster,
      posterShape: 'poster',
      genres: ['Uncensored', 'Hentai'],
      description: epTag ? `Latest: ${epTag}` : undefined,
    });
  }

  // 2. Series directory cards (/series/ uses <a ... href="/serie/<slug>/">)
  if (!out.length) {
    const sRe = /<a\b[^>]*href="[^"]*\/serie\/([^/"]+)\/"[^>]*>([\s\S]{1,2500}?)<\/a>/gi;
    let sm;
    while ((sm = sRe.exec(s)) !== null) {
      const slug = sm[1];
      const inner = sm[2];
      if (!slug || seen.has(slug)) continue;
      const imgM = /<img\b[^>]*\bsrc="([^"]+)"/i.exec(inner);
      const titleM = /<(?:h[234]|span|p|div)[^>]*class="[^"]*(?:font-semibold|font-bold|title|text-base|text-sm)[^"]*"[^>]*>([\s\S]*?)<\/(?:h[234]|span|p|div)>/i.exec(inner)
        || /\balt="([^"]+)"/i.exec(inner);
      const title = cleanSeriesTitle(stripTags(titleM ? titleM[1] : '') || slug.replace(/-/g, ' '));
      const poster = imgM ? absUrl(imgM[1]) : undefined;
      seen.add(slug);
      out.push({
        id: `uh:${slug}`,
        type: 'series',
        name: title,
        poster,
        background: poster,
        posterShape: 'poster',
        genres: ['Uncensored', 'Hentai'],
      });
    }
  }
  return out;
}

async function getCatalog(genre, search, skip = 0, timeoutMs = 9500, origin = '') {
  await discoverGenres(false).catch(() => {});
  const page = Math.floor(Math.max(0, Number(skip) || 0) / 60) + 1;
  const q = String(search || '').trim();
  const g = String(genre || '').trim();

  let url;
  if (q) {
    const encQ = encodeURIComponent(q);
    url = page > 1 ? `${BASE_URL}/page/${page}/?s=${encQ}` : `${BASE_URL}/?s=${encQ}`;
  } else {
    const cat = _dynamicGenres.find((c) => c.name.toLowerCase() === g.toLowerCase()) || _dynamicGenres[0];
    const clean = cat.path.endsWith('/') ? cat.path : `${cat.path}/`;
    url = page > 1 ? `${BASE_URL}${clean}page/${page}/` : `${BASE_URL}${clean}`;
  }

  const hit = _catCache.get(url);
  if (hit && Date.now() - hit.at < CAT_TTL) return wrapCatalogImages(hit.items, origin);

  return dedupe(`cat:${url}`, async () => {
    let html = '';
    try {
      html = await fetchTextRetry(url, timeoutMs);
    } catch (err) {
      if (page > 1) return [];
      throw err;
    }
    const items = parseCatalogCards(html);
    if (items.length) {
      trimMap(_catCache, 150);
      _catCache.set(url, { at: Date.now(), items });
    }
    return wrapCatalogImages(items, origin);
  });
}

function normImdbTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/the animation$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function lookupImdbMetaForTitle(title, yearHint = '', timeoutMs = 2400) {
  const clean = normImdbTitle(title);
  if (!clean || clean.length < 2) return null;
  const key = `${clean}|${yearHint || ''}`;
  const cached = _imdbMetaCache.get(key);
  if (cached && Date.now() - cached.at < 12 * 3600 * 1000) return cached.meta;

  try {
    const q = encodeURIComponent(clean.slice(0, 80));
    const sugRes = await fetch(`https://v3.sg.media-imdb.com/suggestion/x/${q}.json`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(1800, timeoutMs)),
    });
    if (!sugRes.ok) return null;
    const sug = await sugRes.json().catch(() => null);
    const items = Array.isArray(sug && sug.d) ? sug.d : [];
    const wantYr = yearHint ? Number(String(yearHint).slice(0, 4)) : 0;

    let best = null;
    let bestScore = -1;
    for (const item of items) {
      if (!item || !/^tt\d+$/i.test(String(item.id || ''))) continue;
      const got = normImdbTitle(item.l);
      if (!got) continue;
      let sc = 0;
      if (got === clean) sc += 100;
      else if (got.replace(/\s+/g, '') === clean.replace(/\s+/g, '')) sc += 90;
      else if (got.includes(clean) || clean.includes(got)) sc += 50;
      else continue;

      const kind = String(item.q || item.qid || '').toLowerCase();
      if (/tv\s*series|tv\s*mini|video|ova|short|anime/i.test(kind)) sc += 20;
      if (wantYr && item.y) {
        if (Math.abs(Number(item.y) - wantYr) <= 1) sc += 15;
        else if (Math.abs(Number(item.y) - wantYr) > 3) sc -= 30;
      }
      if (sc > bestScore) { bestScore = sc; best = item; }
    }
    if (!best || bestScore < 95) {
      trimMap(_imdbMetaCache, 250);
      _imdbMetaCache.set(key, { at: Date.now(), meta: null });
      return null;
    }

    let cmMeta = null;
    for (const ct of ['series', 'movie']) {
      const cr = await fetch(`https://v3-cinemeta.strem.io/meta/${ct}/${best.id}.json`, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(1600, timeoutMs)),
      }).catch(() => null);
      if (cr && cr.ok) {
        const cj = await cr.json().catch(() => null);
        if (cj && cj.meta && cj.meta.name) { cmMeta = cj.meta; break; }
      }
    }
    const val = cmMeta || {
      imdb_id: best.id,
      name: best.l,
      releaseInfo: best.y ? String(best.y) : undefined,
      poster: best.i && best.i.imageUrl ? best.i.imageUrl : undefined,
    };
    trimMap(_imdbMetaCache, 250);
    _imdbMetaCache.set(key, { at: Date.now(), meta: val });
    return val;
  } catch {
    return null;
  }
}

async function getMeta(rawId, timeoutMs = 10000, origin = '') {
  const slug = String(rawId || '').replace(/^uh:/i, '').split(':')[0].trim();
  if (!slug) return null;

  const hit = _metaCache.get(slug);
  if (hit && Date.now() - hit.at < META_TTL) return wrapMetaImages(hit.meta, origin);

  return dedupe(`meta:${slug}`, async () => {
    let html = '';
    let isWatchFallback = false;
    try {
      html = await fetchTextRetry(`${BASE_URL}/serie/${encodeURIComponent(slug)}/`, timeoutMs);
    } catch {
      try {
        html = await fetchTextRetry(`${BASE_URL}/watch/${encodeURIComponent(slug)}-episode-1/`, timeoutMs);
        isWatchFallback = true;
      } catch {
        html = await fetchTextRetry(`${BASE_URL}/watch/${encodeURIComponent(slug)}/`, timeoutMs);
        isWatchFallback = true;
      }
    }

    const titleCandidates = [
      /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1],
      /property="og:title"\s+content="([^"]+)"/i.exec(html)?.[1],
      /<title>([^<]+)<\/title>/i.exec(html)?.[1],
    ]
      .map((x) => cleanSeriesTitle(stripTags(x || '')))
      .filter((x) => x && !/^uncensored\s*hentai$/i.test(x));
    const title = titleCandidates[0] || slug.replace(/-/g, ' ');
    const descM = /property="og:description"\s+content="([^"]+)"/i.exec(html) || /name="description"\s+content="([^"]+)"/i.exec(html);
    const rawDesc = stripTags(descM ? descM[1] : '');
    const ogImgM = /property="og:image"\s+content="([^"]+)"/i.exec(html);
    const cardImgM = /<img\b[^>]*class="[^"]*poster-image[^"]*"[^>]*\bsrc="([^"]+)"/i.exec(html)
      || /<img\b[^>]*\bsrc="([^"]*\/uploads\/[^"]+)"/i.exec(html);
    const poster = absUrl((ogImgM && ogImgM[1]) || (cardImgM && cardImgM[1]) || '');

    const epMap = new Map();
    const epRe = new RegExp(`<a\\b[^>]*href="([^"]*\\/watch\\/(${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^/"]*)\\/)"[^>]*>([\\s\\S]{0,2500}?)<\\/a>`, 'gi');
    let em;
    while ((em = epRe.exec(html)) !== null) {
      const epUrl = absUrl(em[1]);
      const watchSlug = em[2];
      const { epNum } = splitSeriesSlugAndEp(watchSlug);
      if (!epMap.has(epNum)) {
        const imgM = /<img\b[^>]*\bsrc="([^"]+)"/i.exec(em[3]);
        epMap.set(epNum, {
          epNum,
          epUrl,
          watchSlug,
          thumbnail: imgM ? absUrl(imgM[1]) : poster,
        });
      }
    }
    if (!epMap.size && isWatchFallback) {
      epMap.set(1, { epNum: 1, epUrl: `${BASE_URL}/watch/${slug}-episode-1/`, watchSlug: `${slug}-episode-1`, thumbnail: poster });
    }
    if (!epMap.size) {
      epMap.set(1, { epNum: 1, epUrl: `${BASE_URL}/watch/${slug}-episode-1/`, watchSlug: `${slug}-episode-1`, thumbnail: poster });
    }

    const eps = [...epMap.values()].sort((a, b) => a.epNum - b.epNum);
    const videos = eps.map((ep) => ({
      id: `uh:${slug}:1:${ep.epNum}`,
      title: `Episode ${ep.epNum}`,
      season: 1,
      episode: ep.epNum,
      thumbnail: ep.thumbnail || poster,
      _epUrl: ep.epUrl,
    }));

    const meta = {
      id: `uh:${slug}`,
      type: 'series',
      name: title,
      poster: poster || eps[0]?.thumbnail || undefined,
      background: poster || eps[0]?.thumbnail || undefined,
      posterShape: 'poster',
      description: rawDesc || undefined,
      genres: ['Uncensored', 'Hentai'],
      videos,
    };

    const imdbMeta = await lookupImdbMetaForTitle(title, '', 2400).catch(() => null);
    if (imdbMeta) {
      if (imdbMeta.imdb_id) meta.imdb_id = imdbMeta.imdb_id;
      if (imdbMeta.imdbRating) meta.imdbRating = String(imdbMeta.imdbRating);
      if (imdbMeta.releaseInfo) meta.releaseInfo = String(imdbMeta.releaseInfo);
      if (imdbMeta.runtime) meta.runtime = String(imdbMeta.runtime);
      if (imdbMeta.logo) meta.logo = imdbMeta.logo;
      if (imdbMeta.background && !meta.background) meta.background = imdbMeta.background;
      if (imdbMeta.poster && !meta.poster) meta.poster = imdbMeta.poster;
      if (Array.isArray(imdbMeta.cast) && imdbMeta.cast.length) meta.cast = imdbMeta.cast;
      if (Array.isArray(imdbMeta.director) && imdbMeta.director.length) meta.director = imdbMeta.director;
      if (Array.isArray(imdbMeta.genres) && imdbMeta.genres.length) {
        meta.genres = [...new Set([...(meta.genres || []), ...imdbMeta.genres])].slice(0, 12);
      }
      if (imdbMeta.description && !meta.description) meta.description = imdbMeta.description;
      if (Array.isArray(imdbMeta.videos) && imdbMeta.videos.length) {
        const epByNum = new Map();
        for (const iv of imdbMeta.videos) {
          if (iv && Number(iv.season || 1) === 1 && Number(iv.episode) > 0) epByNum.set(Number(iv.episode), iv);
        }
        meta.videos = meta.videos.map((v) => {
          const iv = epByNum.get(v.episode);
          if (!iv) return v;
          return {
            ...v,
            title: iv.title || iv.name || v.title,
            ...(iv.overview ? { overview: iv.overview } : {}),
            ...(iv.released ? { released: iv.released } : {}),
            ...(iv.thumbnail && !v.thumbnail ? { thumbnail: iv.thumbnail } : {}),
          };
        });
      }
    }

    trimMap(_metaCache, 220);
    _metaCache.set(slug, { at: Date.now(), meta });
    return wrapMetaImages(meta, origin);
  });
}

function curlReq(url, { jar, referer, headers = {}, timeoutMs = 5500, range = '', head = false } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-sS', '-L', '--max-time', String(Math.max(2, Math.ceil(timeoutMs / 1000))), '-A', UA];
    if (jar) args.push('-c', jar, '-b', jar);
    if (referer) args.push('-e', referer);
    if (range) args.push('-H', `Range: ${range}`);
    if (head) args.push('-I');
    for (const [k, v] of Object.entries(headers || {})) {
      if (v != null) args.push('-H', `${k}: ${v}`);
    }
    args.push('-w', '\n@@%{http_code}|%{url_effective}', url);
    execFile('curl', args, { maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs + 1000 }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      const txt = String(stdout || '');
      const idx = txt.lastIndexOf('\n@@');
      const meta = idx >= 0 ? txt.slice(idx + 3).trim().split('|') : ['0', url];
      resolve({
        status: parseInt(meta[0], 10) || 0,
        finalUrl: meta[1] || url,
        body: idx >= 0 ? txt.slice(0, idx) : txt,
      });
    });
  });
}

function solveNhPow(challengeStr) {
  for (let n = 0; n < 500000; n++) {
    const hex = n.toString(16);
    const dig = crypto.createHash('sha256').update(challengeStr + hex).digest();
    if (dig[0] === 0) return hex;
  }
  return null;
}

function parseNhChallenge(p1Html, p2Js) {
  const fnM = /var\s+parts\s*=\s*([A-Za-z0-9_$]+)\(\)/.exec(p2Js);
  const fnName = fnM ? fnM[1] : '';
  const fnIdx = fnName ? p2Js.indexOf(`var ${fnName}=`) : -1;
  const fnBody = fnIdx >= 0 ? p2Js.slice(fnIdx, fnIdx + 900) : p2Js;

  const p1Attr = (/p1=\w+\.getAttribute\(['"]([^'"]+)['"]\)/.exec(fnBody) || [])[1] || '';
  const p3Attr = (/p3=\w+\.getAttribute\(['"]([^'"]+)['"]\)/.exec(fnBody) || [])[1] || '';
  const tsAttr = (/ts=\w+\.getAttribute\(['"]([^'"]+)['"]\)/.exec(fnBody) || [])[1] || '';

  const p1 = p1Attr ? (new RegExp(`${p1Attr}=["']([^"']+)["']`).exec(p1Html) || [])[1] || '' : '';
  const p2 = (/<input[^>]+id=["']x[a-f0-9]+["'][^>]*value=["']([a-f0-9]{8})["']/i.exec(p1Html) || [])[1]
    || (/value=["']([a-f0-9]{8})["']/i.exec(p1Html) || [])[1]
    || '';
  const p3 = p3Attr ? (new RegExp(`${p3Attr}=["']([^"']+)["']`).exec(p1Html) || [])[1] || '' : '';
  const p4 = (/<template[^>]+id=["']x[a-f0-9]+["'][^>]*>\s*(?:<[^>]+>)*([a-f0-9]{8})/i.exec(p1Html) || [])[1]
    || (/<template[^>]*>\s*(?:<[^>]+>)*([a-f0-9]{8})/i.exec(p1Html) || [])[1]
    || '';
  const ts = tsAttr ? (new RegExp(`${tsAttr}=["'](\\d+)["']`).exec(p1Html) || [])[1] || '' : '';

  const pvRaw = (/window\._pV\s*=\s*(\{[^}]+\})/.exec(p1Html) || [])[1] || '';
  const pvVid = (/vid\s*:\s*["']([^"']+)["']/.exec(pvRaw) || [])[1] || '';
  const ct = (/ct\s*:\s*["']([^"']+)["']/.exec(pvRaw) || [])[1] || '';
  const pid = (/pid\s*:\s*["']([^"']*)["']/.exec(pvRaw) || [])[1] || '';
  const st = (/st\s*:\s*["']([^"']*)["']/.exec(pvRaw) || [])[1] || '';

  const scRidM = /sc\s*:\s*([A-Za-z0-9_$]+)\s*,\s*rid\s*:\s*([A-Za-z0-9_$]+)/.exec(p2Js);
  const sc = scRidM ? (new RegExp(`var\\s+${scRidM[1]}\\s*=\\s*['"]([^'"]+)['"]`).exec(p2Js) || [])[1] || '' : '';
  const rid = scRidM ? (new RegExp(`var\\s+${scRidM[2]}\\s*=\\s*['"]([^'"]+)['"]`).exec(p2Js) || [])[1] || '' : '';

  return { p1, p2, p3, p4, ts, pvVid, ct, pid, st, sc, rid };
}

async function resolveNhPlayerUrl(embedUrl, timeoutMs = 9500) {
  const m = /\/v\/([A-Za-z0-9_-]+)/.exec(String(embedUrl || ''));
  if (!m) return null;
  const vid = m[1];
  const jar = path.join('/tmp', `nhp_${process.pid}_${Math.random().toString(36).slice(2, 8)}.txt`);
  const startedAt = Date.now();
  try {
    const vRes = await curlReq(`${NH_BASE}/v/${encodeURIComponent(vid)}/`, {
      jar,
      referer: `${BASE_URL}/`,
      timeoutMs: Math.min(3800, timeoutMs),
    });
    if (!vRes || vRes.status !== 200 || !vRes.body) return null;

    const pRelM = /player\.php\?[^"'\s]+/i.exec(vRes.body);
    const pRel = pRelM ? decodeHtml(pRelM[0]) : `player.php?vid=${encodeURIComponent(vid)}`;
    const playerUrl = `${NH_BASE}/${pRel.replace(/^\/+/, '')}`;

    let subUrl = '';
    try {
      const sParam = new URL(playerUrl).searchParams.get('s') || '';
      if (sParam) {
        const decS = Buffer.from(sParam, 'base64').toString('utf8').trim();
        if (/^https?:\/\//i.test(decS)) subUrl = decS;
      }
    } catch {}

    const p1Res = await curlReq(playerUrl, {
      jar,
      referer: `${NH_BASE}/v/${vid}/`,
      timeoutMs: Math.min(3800, timeoutMs),
    });
    if (!p1Res || p1Res.status !== 200 || !p1Res.body) return null;

    const p2VidM = /window\._pV\s*=\s*\{[^}]*\bvid\s*:\s*["']([^"']+)["']/.exec(p1Res.body);
    const coreVid = (p2VidM && p2VidM[1]) || vid;
    const p2Res = await curlReq(`${NH_BASE}/player-core-v2.php?vid=${encodeURIComponent(coreVid)}`, {
      jar,
      referer: playerUrl,
      timeoutMs: Math.min(3800, timeoutMs),
    });
    if (!p2Res || p2Res.status !== 200 || !p2Res.body) return null;

    const ch = parseNhChallenge(p1Res.body, p2Res.body);
    if (!ch.p1 || !ch.p2 || !ch.p3 || !ch.p4 || !ch.ts || !ch.sc || !ch.rid || !ch.ct) return null;

    const pow = solveNhPow(ch.p1 + ch.p2 + ch.p3 + ch.p4 + ch.ts);
    if (!pow) return null;

    const waitLeft = 750 - (Date.now() - startedAt);
    if (waitLeft > 0) await new Promise((r) => setTimeout(r, waitLeft));

    const fp = Buffer.from(JSON.stringify({
      t: Math.max(850, Date.now() - startedAt),
      mm: [[412, 310, 180], [518, 345, 420]],
      tm: [],
      cl: [],
      kp: [],
      sc: [],
      i: 1,
      mc: 2,
      tc: 0,
      cc: 0,
      kc: 0,
      b: {
        w: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620, OpenGL 4.6)',
        v: 'Google Inc. (Intel)',
        sw: 1920,
        sh: 1080,
        aw: 1920,
        ah: 1040,
        cd: 24,
        pd: 24,
        tz: 0,
        hc: 8,
        dm: 8,
        pl: 'Win32',
        lang: 'en-US',
        langs: 'en-US,en',
        dpr: 1,
        ww: 1280,
        wh: 720,
        touch: false,
        pdf: true,
        fonts: 18,
      },
    })).toString('base64');

    const qs = new URLSearchParams({
      vid: ch.pvVid || coreVid,
      c: ch.ct,
      p1: ch.p1,
      p2: ch.p2,
      p3: ch.p3,
      p4: ch.p4,
      t: ch.ts,
      sc: ch.sc,
      rid: ch.rid,
      fp,
      df: '',
      pow,
      pid: ch.pid || '',
      st: ch.st || '',
    });
    const apiRes = await curlReq(`${NH_BASE}/get-video-url-v2.php?${qs.toString()}`, {
      jar,
      referer: playerUrl,
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
      timeoutMs: Math.min(4000, timeoutMs),
    });
    if (!apiRes || apiRes.status !== 200 || !apiRes.body) return null;
    const j = JSON.parse(apiRes.body);
    if (!j || !j.url || !/^https?:\/\//i.test(j.url)) return null;
    return {
      url: j.url,
      quality: String(j.quality || '1080').replace(/[^0-9]/g, '') || '1080',
      subUrl,
    };
  } catch {
    return null;
  } finally {
    try { fs.unlink(jar, () => {}); } catch {}
  }
}

async function resolveWatchPageStream(watchUrl, showTitle, epNum, publicBaseUrl, timeoutMs = 9500) {
  const html = await fetchTextRetry(watchUrl, Math.min(4500, timeoutMs)).catch(() => '');
  if (!html) return [];
  const nhM = /property="og:video"\s+content="(https:\/\/nhplayer\.com\/v\/[^"]+)"/i.exec(html)
    || /<iframe[^>]+src="(https:\/\/nhplayer\.com\/v\/[^"]+)"/i.exec(html)
    || /(https:\/\/nhplayer\.com\/v\/[A-Za-z0-9_-]+\/?)/i.exec(html);
  if (!nhM) return [];

  const resolved = await resolveNhPlayerUrl(nhM[1], Math.min(7000, timeoutMs));
  if (!resolved || !resolved.url) return [];

  const qBadge = resolved.quality || '1080';
  const sStr = String(epNum || 1).padStart(2, '0');
  const subTag = resolved.subUrl ? 'English Sub' : 'Raw';
  const cardText = `\u29c9 ${showTitle}\n \u23e3 S01E${sStr}\n \u2318 UncensoredHentai \u2317 Japanese \u00b7 ${subTag} \u00b7 MP4 \u2022 NHPlayer`;
  const tok = signUhToken({ u: resolved.url, r: `${NH_BASE}/` });
  const playUrl = publicBaseUrl
    ? `${publicBaseUrl}/uh-play/video.mp4?t=${encodeURIComponent(tok)}`
    : resolved.url;

  return [{
    _src: 'UncensoredHentai',
    _txSrc: 'uh',
    _srv: 'NHPlayer',
    _lang: 'Japanese',
    name: `\u25a5 ${qBadge} \u25a5`,
    quality: qBadge,
    title: cardText,
    description: cardText,
    url: playUrl,
    ...(resolved.subUrl ? { subtitles: [{ id: 'uh-eng-0', lang: 'eng', url: resolved.subUrl }] } : {}),
    behaviorHints: {
      notWebReady: false,
      isBingeable: true,
      bingeGroup: `uh|${showTitle.toLowerCase().replace(/[^a-z0-9]+/g, '')}|${qBadge}`,
      proxyHeaders: {
        request: {
          'User-Agent': UA,
          Referer: `${NH_BASE}/`,
        },
      },
    },
  }];
}

async function getUhStreams(rawId, metaOrSeason, epOpt, publicBaseUrl, deadlineMs) {
  const raw = String(rawId || '').trim();
  let slug = '';
  let epNum = 1;
  let showTitle = '';

  if (/^uh:/i.test(raw)) {
    const parts = raw.replace(/^uh:/i, '').split(':');
    slug = parts[0];
    epNum = parts.length >= 3 ? (Number(parts[2]) || 1) : (Number(epOpt) || 1);
  } else if (metaOrSeason && typeof metaOrSeason === 'object' && metaOrSeason.title) {
    if (metaOrSeason.isAnimation === false) return [];
    epNum = metaOrSeason.isSeries ? (Number(metaOrSeason.episode) || 1) : 1;
    const hits = await getCatalog('', metaOrSeason.title, 0, Math.min(4000, Math.max(1500, deadlineMs - Date.now() - 300))).catch(() => []);
    const want = normImdbTitle(metaOrSeason.title);
    const match = hits.find((h) => normImdbTitle(h.name) === want) || hits.find((h) => normImdbTitle(h.name).includes(want) || want.includes(normImdbTitle(h.name)));
    if (!match) return [];
    slug = match.id.replace(/^uh:/i, '');
    showTitle = match.name;
  } else {
    return [];
  }

  const ck = `${publicBaseUrl}|${slug}|${epNum}`;
  const hit = _streamCache.get(ck);
  if (hit && Date.now() - hit.at < STREAM_TTL) return hit.streams;

  const rem = () => Math.max(1500, (deadlineMs || (Date.now() + 9000)) - Date.now() - 200);
  if (!showTitle) {
    const meta = await getMeta(slug, Math.min(3500, rem())).catch(() => null);
    showTitle = (meta && meta.name) || slug.replace(/-/g, ' ');
    const epObj = meta && Array.isArray(meta.videos) ? meta.videos.find((v) => v.episode === epNum) : null;
    if (epObj && epObj._epUrl) {
      const streams = await resolveWatchPageStream(epObj._epUrl, showTitle, epNum, publicBaseUrl, rem());
      if (streams.length) {
        trimMap(_streamCache, 100);
        _streamCache.set(ck, { at: Date.now(), streams });
      }
      return streams;
    }
  }

  const watchUrl = `${BASE_URL}/watch/${encodeURIComponent(slug)}-episode-${epNum}/`;
  const streams = await resolveWatchPageStream(watchUrl, showTitle, epNum, publicBaseUrl, rem());
  if (streams.length) {
    trimMap(_streamCache, 100);
    _streamCache.set(ck, { at: Date.now(), streams });
  }
  return streams;
}

async function handleUhPlay(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyUhToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const ref = data.r || `${NH_BASE}/`;
  const args = ['-sS', '-L', '-i', '--no-buffer', '--http1.1', '--max-time', '120', '-A', UA, '-e', ref];
  if (req.method === 'HEAD') args.push('-I');
  if (req.headers.range) args.push('-H', `Range: ${req.headers.range}`);
  args.push(data.u);

  const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let headDone = false;
  let headBuf = Buffer.alloc(0);
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try { child.kill('SIGKILL'); } catch {}
  };
  res.once('close', cleanup);

  child.stdout.on('data', (chunk) => {
    if (closed) return;
    if (headDone) {
      if (!res.writableEnded && req.method !== 'HEAD') res.write(chunk);
      return;
    }
    headBuf = Buffer.concat([headBuf, chunk]);
    let sepIdx = headBuf.indexOf('\r\n\r\n');
    let sepLen = 4;
    if (sepIdx < 0) {
      sepIdx = headBuf.indexOf('\n\n');
      sepLen = 2;
    }
    if (sepIdx < 0) {
      if (headBuf.length > 65536) {
        cleanup();
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        if (!res.writableEnded) res.end('bad upstream headers');
      }
      return;
    }

    // Handle redirect chains where curl outputs multiple HTTP header blocks
    let blockStart = 0;
    while (true) {
      const hBlock = headBuf.subarray(blockStart, sepIdx).toString('latin1');
      const stM = /^HTTP\/[0-9.]+\s+(\d{3})/i.exec(hBlock);
      const st = stM ? Number(stM[1]) : 200;
      const bodyStart = sepIdx + sepLen;
      if (st >= 300 && st < 400) {
        let nextSep = headBuf.indexOf('\r\n\r\n', bodyStart);
        let nextLen = 4;
        if (nextSep < 0) { nextSep = headBuf.indexOf('\n\n', bodyStart); nextLen = 2; }
        if (nextSep >= 0) {
          blockStart = bodyStart;
          sepIdx = nextSep;
          sepLen = nextLen;
          continue;
        }
        // Wait for redirected response headers
        return;
      }
      const hdrMap = {};
      for (const line of hBlock.split(/\r?\n/).slice(1)) {
        const c = line.indexOf(':');
        if (c > 0) hdrMap[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
      }
      headDone = true;
      const outH = {
        'Content-Type': hdrMap['content-type'] || 'video/mp4',
        'Access-Control-Allow-Origin': '*',
        'Accept-Ranges': hdrMap['accept-ranges'] || 'bytes',
      };
      if (hdrMap['content-range']) outH['Content-Range'] = hdrMap['content-range'];
      if (hdrMap['content-length']) outH['Content-Length'] = hdrMap['content-length'];
      res.writeHead(st, outH);
      const rest = headBuf.subarray(bodyStart);
      headBuf = Buffer.alloc(0);
      if (req.method === 'HEAD') {
        res.end();
        cleanup();
        return;
      }
      if (rest.length && !res.writableEnded) res.write(rest);
      return;
    }
  });

  child.stdout.on('end', () => {
    if (!headDone && !res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    }
    if (!res.writableEnded) res.end();
  });

  child.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    if (!res.writableEnded) res.end('uh stream error');
  });
}

module.exports = {
  getGenres,
  discoverGenres,
  getCatalog,
  getMeta,
  getUhStreams,
  handleUhPlay,
  handleUhImageProxy,
  parseCatalogCards,
  splitSeriesSlugAndEp,
  solveNhPow,
  parseNhChallenge,
  sanitizeGenreLabel,
};
