'use strict';

const crypto = require('node:crypto');
const miruroPool = require('./miruro-pool');
const { inspectHlsPlaylist, parseQuality, parseVariantQuality } = require('./bingebang-source');

const BASE_URL = 'https://animesalt.cx';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const TOKEN_SECRET = process.env.TEXA_PLAY_SECRET || crypto.createHash('sha256').update('texa-as-play-secret-v1').digest('hex');

// MegaPlay client crypto constants (extracted from megaplug/e1-player.min.js)
const MP_ENC_KEY = (() => {
  const b = Buffer.alloc(32);
  Buffer.from('i?LMTAx0Q6,:}50U', 'utf8').copy(b);
  return b;
})();
const MP_ENC_IV = (() => {
  const b = Buffer.alloc(16);
  Buffer.from("W0;27ToaUpl_P%'c", 'utf8').copy(b);
  return b;
})();
const MP_CDN_SECRET = 'MpCdnT0k3n!9f2K#xQ7vL5mR8wN1pY4s';

const CACHE_TTL = 10 * 60 * 1000;
const AS_M3U8_CACHE_TTL = 10 * 60 * 1000;
const AS_STREAM_TTL = 5 * 60 * 1000;
const _searchCache = new Map();
const _seriesCache = new Map();
const _seasonCache = new Map();
const _asM3u8Cache = new Map();
const _asStreamCache = new Map();

function getCachedAsM3u8(url) {
  const hit = _asM3u8Cache.get(url);
  if (hit && Date.now() - hit.at < AS_M3U8_CACHE_TTL) return hit;
  return null;
}

function setCachedAsM3u8(url, text, finalUrl, px) {
  if (!url || !text) return;
  if (_asM3u8Cache.size >= 150) _asM3u8Cache.delete(_asM3u8Cache.keys().next().value);
  _asM3u8Cache.set(url, { at: Date.now(), text, finalUrl: finalUrl || url, px: px || 'direct' });
}

function trimMap(map, max = 120) {
  if (map.size >= max) map.delete(map.keys().next().value);
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function foldAccents(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00d7/g, 'x');
}

function normTitle(s) {
  return foldAccents(decodeEntities(String(s || '')))
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function romajiFold(s) {
  return String(s || '')
    .replace(/uu/g, 'u')
    .replace(/ou/g, 'o')
    .replace(/oo/g, 'o');
}

function titleScore(target, candidate) {
  const a = normTitle(target);
  const b = normTitle(candidate);
  if (!a || !b) return 0;
  if (a === b) return 1.0;
  const aNoSp = a.replace(/\s+/g, '');
  const bNoSp = b.replace(/\s+/g, '');
  if (aNoSp && aNoSp === bNoSp) return 0.98;
  const aRom = romajiFold(a);
  const bRom = romajiFold(b);
  if (aRom === bRom) return 0.96;
  if (aRom.replace(/\s+/g, '') === bRom.replace(/\s+/g, '')) return 0.94;
  const ta = new Set(aRom.split(' ').filter(Boolean));
  const tb = new Set(bRom.split(' ').filter(Boolean));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = new Set([...ta, ...tb]).size;
  let score = union ? inter / union : 0;
  if (bRom.startsWith(aRom) || aRom.startsWith(bRom)) score = Math.max(score, 0.85);
  // Penalize movie subtitles like "Jujutsu Kaisen 0" vs "Jujutsu Kaisen"
  const numA = [...a.matchAll(/\b\d+\b/g)].map((m) => m[0]).join(',');
  const numB = [...b.matchAll(/\b\d+\b/g)].map((m) => m[0]).join(',');
  if (numA !== numB) score -= 0.2;
  return score;
}

function signAsToken(payloadObj) {
  const data = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 22);
  return `${data}.${sig}`;
}

function verifyAsToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 22);
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function decryptMpEnc(encStr) {
  const dec = crypto.createDecipheriv('aes-256-cbc', MP_ENC_KEY, MP_ENC_IV);
  const out = Buffer.concat([dec.update(Buffer.from(String(encStr), 'base64url')), dec.final()]).toString('utf8');
  return JSON.parse(out);
}

function createMpCdnToken(urlStr) {
  const m = /\/([a-f0-9]{32})\/([a-f0-9]{32})\//i.exec(String(urlStr || ''));
  if (!m) return null;
  const pathKey = `${m[1].toLowerCase()}/${m[2].toLowerCase()}`;
  const exp = Math.floor(Date.now() / 1000) + 90;
  const msg = `${exp}|${pathKey}`;
  const sig = crypto.createHmac('sha256', MP_CDN_SECRET).update(msg).digest('base64url');
  return `${Buffer.from(msg, 'utf8').toString('base64url')}.${sig}`;
}

function attachMpCdnToken(urlStr) {
  const u = String(urlStr || '');
  if (!u || /[?&]token=/.test(u)) return u;
  const tok = createMpCdnToken(u);
  if (!tok) return u;
  return `${u}${u.includes('?') ? '&' : '?'}token=${encodeURIComponent(tok)}`;
}

function decryptCryptoJsAesJson(jsonStr, passphrase) {
  const data = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
  if (!data || !data.ct || !data.s) return '';
  const ct = Buffer.from(data.ct, 'base64');
  const salt = Buffer.from(data.s, 'hex');
  const pass = Buffer.from(String(passphrase || ''), 'utf8');
  const hashes = [];
  let prev = Buffer.alloc(0);
  while (Buffer.concat(hashes).length < 48) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, pass, salt])).digest();
    hashes.push(prev);
  }
  const dk = Buffer.concat(hashes);
  const key = dk.subarray(0, 32);
  const iv = data.iv ? Buffer.from(data.iv, 'hex') : dk.subarray(32, 48);
  const dec = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const plain = Buffer.concat([dec.update(ct), dec.final()]).toString('utf8');
  try { return JSON.parse(plain); } catch { return plain; }
}

function isBlockedBody(text) {
  if (!text) return false;
  const head = text.slice(0, 800);
  return /Attention Required!\s*\|\s*Cloudflare|<title>Just a moment\.\.\.<\/title>|cf-browser-verification|REMOTE_ADDR\s*=|REQUEST_METHOD\s*=|HTTP_HOST\s*=/i.test(head);
}

async function fetchAsWithFallback(url, opts = {}) {
  const totalTmo = opts.timeoutMs || 5200;
  const hdrs = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/json,*/*;q=0.8',
    ...(opts.referer ? { Referer: opts.referer } : {}),
    ...(opts.headers || {}),
  };
  const method = String(opts.method || 'GET').toUpperCase();

  // If caller already has an egress proxy that issued an IP-locked token (e.g. Ravok securedLink),
  // try that exact proxy FIRST before falling back.
  if (opts.preferPx && opts.preferPx !== 'direct') {
    try {
      const r = await miruroPool.fetchViaProxy(opts.preferPx, url, {
        method,
        body: opts.body,
        headers: hdrs,
        timeoutMs: Math.min(totalTmo, 3400),
      });
      const txt = r && r.body ? r.body.toString('utf8') : '';
      if (r && r.status >= 200 && r.status < 300 && !isBlockedBody(txt)) {
        return { ok: true, status: r.status, text: txt, url: r.finalUrl || url, px: opts.preferPx };
      }
    } catch { /* fall through */ }
  }

  const fastNodes = miruroPool.getFastNodes(5);
  const canHedge = fastNodes.length > 0 && totalTmo >= 1500 && opts.preferPx !== 'direct';
  if (!canHedge) {
    try {
      const res = await fetch(url, {
        headers: hdrs,
        method,
        body: opts.body,
        redirect: 'follow',
        signal: AbortSignal.timeout(totalTmo),
      });
      const text = await res.text();
      if (res.ok && !isBlockedBody(text)) {
        return { ok: true, status: res.status, text, url: res.url || url, px: 'direct' };
      }
      if (res.status !== 403 && res.status !== 429 && res.status < 500 && !isBlockedBody(text)) {
        return { ok: false, status: res.status, text, url: res.url || url, px: 'direct' };
      }
    } catch { /* fall through */ }
    if (!fastNodes.length) return null;
    try {
      const winner = await Promise.any(fastNodes.map(async (px) => {
        const r = await miruroPool.fetchViaProxy(px, url, {
          method,
          body: opts.body,
          headers: hdrs,
          timeoutMs: Math.max(900, totalTmo - 200),
        });
        const txt = r && r.body ? r.body.toString('utf8') : '';
        if (!r || r.status < 200 || r.status >= 300 || isBlockedBody(txt)) {
          throw new Error(`px-${r ? r.status : 0}`);
        }
        return { ok: true, status: r.status, text: txt, url: r.finalUrl || url, px };
      }));
      return winner;
    } catch {
      return null;
    }
  }

  // Hedged request: start direct immediately, and if direct hasn't resolved by hedgeDelay (~650ms)
  // or fails early, launch 5 fast proxies IN PARALLEL instead of waiting sequentially.
  const hedgeDelay = Math.min(650, Math.floor(totalTmo * 0.30));
  const tStart = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let proxyStarted = false;
    let hedgeTimer = null;
    let directDone = false;
    let proxyPending = 0;
    let nonRetryableFail = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      resolve(val);
    };

    const startProxies = () => {
      if (settled || proxyStarted) return;
      proxyStarted = true;
      if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      const rem = totalTmo - (Date.now() - tStart);
      if (rem < 500) {
        if (directDone) finish(nonRetryableFail);
        return;
      }
      const pxTmo = Math.max(800, Math.min(3400, rem));
      proxyPending = fastNodes.length;
      for (const px of fastNodes) {
        miruroPool.fetchViaProxy(px, url, {
          method,
          body: opts.body,
          headers: hdrs,
          timeoutMs: pxTmo,
        }).then((r) => {
          const txt = r && r.body ? r.body.toString('utf8') : '';
          if (r && r.status >= 200 && r.status < 300 && !isBlockedBody(txt)) {
            finish({ ok: true, status: r.status, text: txt, url: r.finalUrl || url, px });
          } else if (--proxyPending <= 0 && directDone) {
            finish(nonRetryableFail);
          }
        }).catch(() => {
          if (--proxyPending <= 0 && directDone) finish(nonRetryableFail);
        });
      }
    };

    hedgeTimer = setTimeout(startProxies, hedgeDelay);

    fetch(url, {
      headers: hdrs,
      method,
      body: opts.body,
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.min(totalTmo, 3600)),
    }).then(async (res) => {
      const text = await res.text();
      if (res.ok && !isBlockedBody(text)) {
        return finish({ ok: true, status: res.status, text, url: res.url || url, px: 'direct' });
      }
      if (res.status !== 403 && res.status !== 429 && res.status < 500 && !isBlockedBody(text)) {
        nonRetryableFail = { ok: false, status: res.status, text, url: res.url || url, px: 'direct' };
        directDone = true;
        if (!proxyStarted || proxyPending <= 0) return finish(nonRetryableFail);
      } else {
        directDone = true;
        startProxies();
      }
    }).catch(() => {
      directDone = true;
      startProxies();
    });
  });
}

async function fetchText(url, opts = {}) {
  const r = await fetchAsWithFallback(url, opts);
  return r && r.ok ? r.text : null;
}

function parseSearchResults(html) {
  const items = [];
  const liRe = /<li\b([^>]*)>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = liRe.exec(String(html || ''))) !== null) {
    const attrs = m[1];
    const body = m[2];
    const hrefM = /href=["'](https?:\/\/animesalt\.cx\/(?:series|movies)\/[^"']+)["']/i.exec(body);
    if (!hrefM) continue;
    const href = hrefM[1];
    const isSeries = /\/series\//i.test(href) || /\btype-series\b/i.test(attrs);
    const isMovie = /\/movies\//i.test(href) || /\btype-movies\b/i.test(attrs);
    const titleM = /<h2[^>]*class="[^"]*entry-title[^"]*"[^>]*>([\s\S]*?)<\/h2>/i.exec(body) ||
      /<h2[^>]*>([\s\S]*?)<\/h2>/i.exec(body);
    const title = titleM ? stripTags(titleM[1]) : '';
    if (!title) continue;
    items.push({ href, title, isSeries, isMovie });
  }
  if (items.length) return items;

  // Fallback parser for action_tr_search_suggest HTML
  const sugRe = /<a\b[^>]*href=["'](https?:\/\/animesalt\.cx\/(?:series|movies)\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let sm;
  while ((sm = sugRe.exec(String(html || ''))) !== null) {
    const href = sm[1];
    const text = stripTags(sm[2].replace(/<span[^>]*class="[^"]*type-[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ''));
    if (!text) continue;
    items.push({
      href,
      title: text,
      isSeries: /\/series\//i.test(href),
      isMovie: /\/movies\//i.test(href),
    });
  }
  return items;
}

function pickBestResult(items, meta) {
  const candidates = [];
  for (const n of (meta.names || [meta.title])) {
    if (!n) continue;
    candidates.push(n);
    const colonIdx = n.indexOf(':');
    if (colonIdx > 3) candidates.push(n.slice(0, colonIdx).trim());
  }
  let best = null;
  for (const it of items) {
    if (meta.isSeries && !it.isSeries) continue;
    if (!meta.isSeries && !it.isMovie) continue;
    let sc = 0;
    for (const c of candidates) sc = Math.max(sc, titleScore(c, it.title));
    if (!best || sc > best.score) best = { url: it.href, score: sc, title: it.title };
  }
  return best && best.score >= 0.55 ? best.url : null;
}

async function raceFirstTruthy(promises) {
  if (!promises.length) return null;
  return new Promise((resolve) => {
    let settled = false;
    let pending = promises.length;
    for (const p of promises) {
      Promise.resolve(p).then((val) => {
        if (val && !settled) {
          settled = true;
          resolve(val);
        } else if (--pending <= 0 && !settled) {
          settled = true;
          resolve(null);
        }
      }).catch(() => {
        if (--pending <= 0 && !settled) {
          settled = true;
          resolve(null);
        }
      });
    }
  });
}

async function findTitleUrl(meta, deadlineMs = Date.now() + 5000) {
  if (!meta || meta.isAnimation === false) return null;
  const cKey = `${meta.isSeries ? 'tv' : 'mv'}|${meta.imdbId || meta.tmdbId || meta.title}`;
  const cached = _searchCache.get(cKey);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.url;

  const queries = [];
  const pushQ = (raw) => {
    const folded = foldAccents(String(raw || '').trim()).trim();
    if (!folded) return;
    if (/[^\x00-\x7F]/.test(folded) && folded.replace(/[^\x00-\x7F]/g, '').trim().length < 3) return;
    const punctClean = folded.replace(/[:\-–—_•【】「」『』()\[\]/!]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (punctClean && !queries.includes(punctClean)) queries.push(punctClean);
    if (!queries.includes(folded)) queries.push(folded);
    if (/(?:uu|ou|oo)/i.test(punctClean)) {
      const rom = punctClean.replace(/uu/gi, 'u').replace(/ou/gi, 'o').replace(/oo/gi, 'o');
      if (rom && !queries.includes(rom)) queries.push(rom);
    }
  };
  pushQ(meta.title);
  if (meta.title && /[:\-–—]/.test(meta.title)) {
    const pre = meta.title.split(/[:\-–—]/)[0].trim();
    if (pre.length >= 3) pushQ(pre);
  }
  if (meta.originalTitle && meta.originalTitle !== meta.title) pushQ(meta.originalTitle);
  for (const n of (meta.names || [])) pushQ(n);

  const searchQ = async (q, tmo) => {
    const html = await fetchText(`${BASE_URL}/?s=${encodeURIComponent(q)}`, {
      referer: `${BASE_URL}/`,
      timeoutMs: tmo,
    }).catch(() => null);
    return pickBestResult(parseSearchResults(html), meta);
  };

  for (let i = 0; i < Math.min(queries.length, 6); i += 2) {
    const left = deadlineMs - Date.now();
    if (left < 700) break;
    const batch = queries.slice(i, i + 2);
    const tmo = Math.min(2800, left);
    const hit = await raceFirstTruthy(batch.map((q) => searchQ(q, tmo)));
    if (hit) {
      trimMap(_searchCache);
      _searchCache.set(cKey, { url: hit, at: Date.now() });
      return hit;
    }
  }
  return null;
}

function parseSeasonButtons(html) {
  const seasons = [];
  const re = /<a\b([^>]*class="[^"]*\bseason-btn\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const attrs = m[1];
    const label = stripTags(m[2]);
    const postM = /data-post=["'](\d+)["']/i.exec(attrs);
    const seaM = /data-season=["'](\d+)["']/i.exec(attrs);
    if (!seaM) continue;
    const rangeM = /(\d+)\s*[-–]\s*(\d+)/.exec(label);
    const cntM = /\((\d+)\)/.exec(label);
    const season = Number(seaM[1]);
    const rangeStart = rangeM ? Number(rangeM[1]) : 1;
    const rangeEnd = rangeM ? Number(rangeM[2]) : (cntM ? Number(cntM[1]) : 0);
    const count = cntM ? Number(cntM[1]) : (rangeEnd >= rangeStart ? rangeEnd - rangeStart + 1 : 0);
    seasons.push({
      season,
      postId: postM ? postM[1] : '',
      rangeStart,
      rangeEnd,
      count,
      label,
    });
  }
  return seasons.sort((a, b) => a.season - b.season);
}

function parseEpisodeLinks(html) {
  const seen = new Set();
  const out = [];
  const re = /href=["'](https?:\/\/animesalt\.cx\/episode\/[^"']+)["']/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const u = m[1];
    if (seen.has(u)) continue;
    seen.add(u);
    const numM = /-(\d+)x(\d+)\/?$/i.exec(u);
    out.push({
      url: u,
      season: numM ? Number(numM[1]) : null,
      ep: numM ? Number(numM[2]) : null,
    });
  }
  return out;
}

function mapTmdbEpisodeToAnimeSalt(asSeasons, meta) {
  const reqSeason = Number(meta.season) || 1;
  const reqEp = Number(meta.episode) || 1;
  const tmdbSeasons = Array.isArray(meta.seasons) ? meta.seasons : [];

  let absEp = reqEp;
  if (tmdbSeasons.length) {
    let sum = 0;
    for (const s of tmdbSeasons) {
      if (s.season_number < reqSeason) sum += Number(s.episode_count) || 0;
    }
    if (sum > 0) absEp = sum + reqEp;
  }

  if (!asSeasons.length) {
    return { targetSeason: reqSeason, targetEpInSeason: reqEp, absEp };
  }

  const direct = asSeasons.find((s) => s.season === reqSeason);
  const tmdbCountMatches = tmdbSeasons.length && tmdbSeasons.length === asSeasons.length;
  if (direct && (!direct.count || reqEp <= direct.count) && (!tmdbSeasons.length || tmdbCountMatches)) {
    return { targetSeason: reqSeason, targetEpInSeason: reqEp, absEp };
  }

  // Try explicit absolute range match (e.g. One Piece Season 21: 1089-1155)
  const ranged = asSeasons.find((s) => s.rangeEnd > s.count && absEp >= s.rangeStart && absEp <= s.rangeEnd);
  if (ranged) {
    return { targetSeason: ranged.season, targetEpInSeason: absEp - ranged.rangeStart + 1, absEp };
  }

  // Walk cumulative episode counts (handles Solo Leveling S01E13 -> S02E01, Demon Slayer S05E01 -> S04E01)
  let rem = absEp;
  for (const s of asSeasons) {
    const cnt = s.count || 0;
    if (cnt > 0 && rem <= cnt) {
      return { targetSeason: s.season, targetEpInSeason: rem, absEp };
    }
    if (cnt > 0) rem -= cnt;
  }

  if (direct) return { targetSeason: reqSeason, targetEpInSeason: reqEp, absEp };
  return { targetSeason: asSeasons[asSeasons.length - 1].season, targetEpInSeason: reqEp, absEp };
}

async function resolveEpisodeUrl(seriesUrl, meta, deadlineMs = Date.now() + 5200) {
  let cachedSeries = _seriesCache.get(seriesUrl);
  if (!cachedSeries || Date.now() - cachedSeries.at >= CACHE_TTL) {
    const html = await fetchText(seriesUrl, {
      referer: `${BASE_URL}/`,
      timeoutMs: Math.min(3200, Math.max(1000, deadlineMs - Date.now())),
    }).catch(() => null);
    if (!html) return null;
    const seasons = parseSeasonButtons(html);
    const activeM = /class="[^"]*\bseason-btn\b[^"]*\bactive\b[^"]*"[^>]*data-season=["'](\d+)["']/i.exec(html);
    const activeSeason = activeM ? Number(activeM[1]) : (seasons[0] ? seasons[0].season : 1);
    const preloadedEps = parseEpisodeLinks(html);
    const yearM = /<span[^>]*class="[^"]*year[^"]*"[^>]*>(\d{4})<\/span>/i.exec(html);
    cachedSeries = {
      at: Date.now(),
      seasons,
      activeSeason,
      preloadedEps,
      year: yearM ? Number(yearM[1]) : null,
    };
    trimMap(_seriesCache);
    _seriesCache.set(seriesUrl, cachedSeries);
  }

  const { targetSeason, targetEpInSeason, absEp } = mapTmdbEpisodeToAnimeSalt(cachedSeries.seasons, meta);
  const sObj = cachedSeries.seasons.find((s) => s.season === targetSeason) || cachedSeries.seasons[0];
  let epLinks = [];

  if (targetSeason === cachedSeries.activeSeason && cachedSeries.preloadedEps.length) {
    epLinks = cachedSeries.preloadedEps.filter((e) => e.season === null || e.season === targetSeason);
    if (!epLinks.length) epLinks = cachedSeries.preloadedEps;
  } else if (sObj && sObj.postId) {
    const scKey = `${sObj.postId}:${targetSeason}`;
    let scCached = _seasonCache.get(scKey);
    if (!scCached || Date.now() - scCached.at >= CACHE_TTL) {
      const left = deadlineMs - Date.now();
      if (left >= 700) {
        const ajaxHtml = await fetchText(
          `${BASE_URL}/wp-admin/admin-ajax.php?action=action_select_season&season=${targetSeason}&post=${sObj.postId}`,
          { referer: seriesUrl, timeoutMs: Math.min(2800, left) }
        ).catch(() => null);
        if (ajaxHtml) {
          scCached = { at: Date.now(), eps: parseEpisodeLinks(ajaxHtml) };
          trimMap(_seasonCache);
          _seasonCache.set(scKey, scCached);
        }
      }
    }
    if (scCached) epLinks = scCached.eps;
  }

  if (epLinks.length) {
    const exact = epLinks.find((e) => e.season === targetSeason && (e.ep === targetEpInSeason || e.ep === absEp)) ||
      epLinks.find((e) => e.ep === targetEpInSeason || e.ep === absEp) ||
      epLinks[targetEpInSeason - 1];
    if (exact && exact.url) return exact.url;
  }

  // Deterministic slug fallback
  const slugM = /\/series\/([^/]+)\/?$/i.exec(seriesUrl);
  if (slugM) {
    return `${BASE_URL}/episode/${slugM[1]}-${targetSeason}x${targetEpInSeason}/`;
  }
  return null;
}

function extractEmbedUrls(pageHtml) {
  const ravok = [];
  const megaplay = [];
  const seen = new Set();
  const re = /<iframe\b[^>]*(?:data-src|src)=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(String(pageHtml || ''))) !== null) {
    const url = decodeEntities(m[1].trim());
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (/ravok\.buzz\/video\/([a-f0-9]+)/i.test(url)) ravok.push(url);
    else if (/megaplay\.buzz\/stream\//i.test(url)) megaplay.push(url);
  }
  return { ravok, megaplay };
}

function unpackPacker(html) {
  const sIdx = String(html || '').indexOf('eval(function(p,a,c,k,e,d)');
  if (sIdx < 0) return '';
  const eIdx = html.indexOf('</script>', sIdx);
  const raw = html.slice(sIdx + 4, eIdx > sIdx ? eIdx : undefined).trim().replace(/;$/, '');
  const m = /^\(?function\(p,a,c,k,e,d\)\{[\s\S]+?\}\('((?:\\.|[^'])*)',\s*(\d+),\s*(\d+),\s*'((?:\\.|[^'])*)'\.split\('\|'\),\s*(\d+),\s*\{\}\)\)?$/.exec(raw);
  if (!m) return '';
  let p = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  const a = parseInt(m[2], 10);
  let c = parseInt(m[3], 10);
  const k = m[4].split('|');
  const e = (n) => (n < a ? '' : e(parseInt(n / a, 10))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  const d = {};
  while (c--) d[e(c)] = k[c] || e(c);
  return p.replace(/\b\w+\b/g, (w) => d[w] || w);
}

function parseRavokSubtitles(playerHtml, publicBaseUrl) {
  const unpacked = unpackPacker(playerHtml);
  const hay = unpacked || playerHtml;
  const tracksM = /"tracks"\s*:\s*(\[[\s\S]*?\])/.exec(hay);
  const subs = [];
  const seen = new Set();
  if (tracksM) {
    try {
      const arr = JSON.parse(tracksM[1].replace(/\\\//g, '/'));
      for (let i = 0; i < arr.length; i++) {
        const t = arr[i];
        if (!t || t.kind !== 'captions' || !t.file || seen.has(t.file)) continue;
        seen.add(t.file);
        const tok = signAsToken({ u: t.file, ref: 'https://ravok.buzz/' });
        const subUrl = `${publicBaseUrl || ''}/as-sub?t=${encodeURIComponent(tok)}`;
        subs.push({
          id: `as-${t.language || 'sub'}-${i}`,
          url: subUrl,
          lang: t.label ? `${t.label} (${t.language || 'sub'})` : (t.language || 'eng'),
        });
      }
    } catch { /* ignore */ }
  }
  if (!subs.length) {
    const pjM = /playerjsSubtitle\s*=\s*"([^"]+)"/.exec(playerHtml);
    if (pjM && pjM[1]) {
      const m = /^\[([^\]]+)\](https?:\/\/.+)$/i.exec(pjM[1].trim());
      if (m) {
        const tok = signAsToken({ u: m[2].trim(), ref: 'https://ravok.buzz/' });
        subs.push({
          id: 'as-sub-0',
          url: `${publicBaseUrl || ''}/as-sub?t=${encodeURIComponent(tok)}`,
          lang: m[1].trim(),
        });
      }
    }
  }
  return subs;
}

function makeAsPlayUrl(publicBaseUrl, payload) {
  const tok = signAsToken(payload);
  const sub = payload && payload.k === 'master'
    ? '/master.m3u8'
    : (payload && payload.k === 'child' ? '/playlist.m3u8' : (payload && payload.k === 'seg' ? '/seg.ts' : ''));
  return `${publicBaseUrl || ''}/as-play${sub}?t=${encodeURIComponent(tok)}`;
}

function rewriteAsMasterM3u8(m3u8Text, masterUrl, publicBaseUrl, pinnedHeight = 0, isMegaPlay = false, px = '') {
  const lines = String(m3u8Text || '').split(/\r?\n/);
  const ref = isMegaPlay ? 'https://megaplay.buzz/' : 'https://ravok.buzz/';
  const pxExtra = px && px !== 'direct' ? { px } : {};
  const out = ['#EXTM3U'];
  const hasDefaultAudio = lines.some((ln) => /^#EXT-X-MEDIA:/i.test(ln.trim()) && /\bTYPE=AUDIO\b/i.test(ln) && /\bDEFAULT=YES\b/i.test(ln));
  let promotedAudioDefault = false;

  let selectedVariantIdx = -1;
  if (pinnedHeight > 0) {
    const candidates = [];
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i].trim();
      if (/^#EXT-X-STREAM-INF:/i.test(ln)) {
        const q = parseVariantQuality(ln);
        const bwM = /\bBANDWIDTH=(\d+)/i.exec(ln);
        candidates.push({ idx: i, height: q.height, bw: bwM ? parseInt(bwM[1], 10) : 0 });
      }
    }
    const exact = candidates.filter((c) => c.height === pinnedHeight).sort((a, b) => b.bw - a.bw);
    if (exact.length) selectedVariantIdx = exact[0].idx;
    else if (candidates.length) {
      candidates.sort((a, b) => Math.abs(a.height - pinnedHeight) - Math.abs(b.height - pinnedHeight) || b.bw - a.bw);
      selectedVariantIdx = candidates[0].idx;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed === '#' || /^#EXTM3U$/i.test(trimmed)) continue;

    if (/^#EXT-X-MEDIA:/i.test(trimmed)) {
      let mediaLine = trimmed;
      if (!hasDefaultAudio && !promotedAudioDefault && /\bTYPE=AUDIO\b/i.test(mediaLine)) {
        promotedAudioDefault = true;
        if (/\bDEFAULT=NO\b/i.test(mediaLine)) mediaLine = mediaLine.replace(/\bDEFAULT=NO\b/i, 'DEFAULT=YES');
        else if (!/\bDEFAULT=/i.test(mediaLine)) mediaLine = `${mediaLine},DEFAULT=YES`;
      }
      const rewritten = mediaLine.replace(/URI="([^"]+)"/i, (_m, uri) => {
        try {
          const abs = new URL(uri, masterUrl).href;
          return `URI="${makeAsPlayUrl(publicBaseUrl, { u: abs, k: 'child', ref, ...(isMegaPlay ? { mp: 1 } : {}), ...pxExtra })}"`;
        } catch {
          return _m;
        }
      });
      out.push(rewritten);
      continue;
    }

    if (/^#EXT-X-I-FRAME-STREAM-INF:/i.test(trimmed)) {
      // Skip iframe-only tracks on pinned playlists for cleaner player compatibility
      continue;
    }

    if (/^#EXT-X-STREAM-INF:/i.test(trimmed)) {
      let nextUrlIdx = i + 1;
      while (nextUrlIdx < lines.length && (!lines[nextUrlIdx].trim() || lines[nextUrlIdx].trim().startsWith('#'))) {
        nextUrlIdx++;
      }
      if (selectedVariantIdx >= 0 && i !== selectedVariantIdx) {
        if (nextUrlIdx < lines.length) i = nextUrlIdx;
        continue;
      }
      out.push(trimmed);
      if (nextUrlIdx < lines.length) {
        const rawChild = lines[nextUrlIdx].trim();
        try {
          const absChild = new URL(rawChild, masterUrl).href;
          out.push(makeAsPlayUrl(publicBaseUrl, { u: absChild, k: 'child', ref, ...(isMegaPlay ? { mp: 1 } : {}), ...pxExtra }));
        } catch {
          out.push(rawChild);
        }
        i = nextUrlIdx;
      }
      continue;
    }

    out.push(trimmed);
  }
  return out.join('\n');
}

function rewriteAsChildM3u8(m3u8Text, childUrl, publicBaseUrl, isMegaPlay = false) {
  const lines = String(m3u8Text || '').split(/\r?\n/);
  const ref = isMegaPlay ? 'https://megaplay.buzz/' : 'https://ravok.buzz/';
  return lines.map((raw) => {
    const t = raw.trim();
    if (!t) return '';
    if (t.startsWith('#')) {
      if (/^#EXT-X-(?:KEY|MAP):/i.test(t) && /URI="([^"]+)"/i.test(t)) {
        return t.replace(/URI="([^"]+)"/i, (_m, uri) => {
          try {
            const abs = new URL(uri, childUrl).href;
            return isMegaPlay
              ? `URI="${makeAsPlayUrl(publicBaseUrl, { u: abs, k: 'seg', ref, mp: 1 })}"`
              : `URI="${abs}"`;
          } catch {
            return _m;
          }
        });
      }
      return t;
    }
    try {
      const abs = new URL(t, childUrl).href;
      return isMegaPlay ? makeAsPlayUrl(publicBaseUrl, { u: abs, k: 'seg', ref, mp: 1 }) : abs;
    } catch {
      return t;
    }
  }).join('\n');
}

function normalizeSrtToVtt(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!raw) return 'WEBVTT\n\n';
  if (/^WEBVTT/i.test(raw)) return `${raw}\n`;
  const fixed = raw.replace(
    /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{2,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{2,3})/g,
    (_m, h1, m1, s1, ms1, h2, m2, s2, ms2) => {
      const pad = (x) => String(x).padStart(2, '0');
      const padMs = (x) => String(x).padEnd(3, '0').slice(0, 3);
      return `${pad(h1)}:${m1}:${s1}.${padMs(ms1)} --> ${pad(h2)}:${m2}:${s2}.${padMs(ms2)}`;
    }
  );
  return `WEBVTT\n\n${fixed}\n`;
}

function formatAudioLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Single Audio';
  return s.replace(/^Multi[- ]?Audio\s*\(([^)]+)\)$/i, 'Multi Audio ($1)');
}

function buildStreamCards({ meta, serverName, masterUrl, info, subs, publicBaseUrl, isMegaPlay = false, audioHint = '', px = '' }) {
  const headLine = `\u29c9 ${(meta && meta.title) || 'AnimeSalt'}${meta && meta.year ? ` | ${meta.year} |` : ' |'}`;
  const epLine = meta && meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';
  const rawAudio = (info && info.audioLabel && info.audioLabel !== 'Single Audio')
    ? info.audioLabel
    : (audioHint || (info && info.audioLabel) || 'Single Audio');
  const audioDisp = formatAudioLabel(rawAudio);

  const variants = (info && info.variants && info.variants.length)
    ? info.variants.slice().sort((a, b) => (b.rank - a.rank) || (b.height - a.height) || (b.bandwidth - a.bandwidth))
    : [];
  const top = variants[0] || { height: 0, label: 'Auto', rank: 3 };
  const qNum = top.height ? String(top.height) : 'Auto';
  const metaBits = [audioDisp, 'HLS'].filter(Boolean).join(' \u00b7 ');
  const srcLine = ` \u2318 AnimeSalt${metaBits ? ` \u2317 ${metaBits}` : ''} \u2022 ${serverName}`;
  const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');

  // Always proxy master unpinned (q: 0) via /as-play: Ravok md5 token is IP-locked to the egress IP
  // that called getVideo (segments on as-cdn*.top remain direct), and MegaPlay requires Referer + fresh CDN token.
  const playUrl = makeAsPlayUrl(publicBaseUrl, {
    u: masterUrl,
    k: 'master',
    q: 0,
    ref: isMegaPlay ? 'https://megaplay.buzz/' : 'https://ravok.buzz/',
    ...(isMegaPlay ? { mp: 1 } : {}),
    ...(px && px !== 'direct' ? { px } : {}),
  });

  return [{
    name: `\u25a5 ${qNum} \u25a5`,
    title: cardText,
    description: cardText,
    quality: qNum === 'Auto' ? '' : qNum,
    _src: 'AnimeSalt',
    _srv: serverName,
    _lang: rawAudio,
    _q: qNum === 'Auto' ? '' : qNum,
    _rank: Number.isFinite(top.rank) ? top.rank : 3,
    _h: top.height || 0,
    url: playUrl,
    ...(subs && subs.length ? { subtitles: subs } : {}),
    behaviorHints: {
      notWebReady: false,
      filename: 'animesalt.m3u8',
      ...(meta && meta.isSeries ? { isBingeable: true } : {}),
      bingeGroup: `texa-animesalt-${serverName}`,
    },
  }];
}

async function resolveRavok(embedUrl, meta, publicBaseUrl, timeoutMs = 4500) {
  const m = /ravok\.buzz\/video\/([a-f0-9]+)/i.exec(embedUrl);
  if (!m) return [];
  const hash = m[1];
  const tStart = Date.now();
  // Start playerHtml (for multi-language subtitles) and getVideo concurrently, but do NOT
  // block starting master.m3u8 on playerHtml!
  const playerHtmlP = fetchText(`https://ravok.buzz/video/${hash}`, {
    referer: `${BASE_URL}/`,
    timeoutMs: Math.min(4400, timeoutMs),
  }).catch(() => '');
  const videoRes = await fetchAsWithFallback(`https://ravok.buzz/player/index.php?data=${encodeURIComponent(hash)}&do=getVideo`, {
    method: 'POST',
    referer: `https://ravok.buzz/video/${hash}`,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: `hash=${encodeURIComponent(hash)}&r=${encodeURIComponent(`${BASE_URL}/`)}`,
    timeoutMs: Math.min(4400, timeoutMs),
  }).catch(() => null);

  let videoJson = null;
  const videoRaw = videoRes && videoRes.ok ? videoRes.text : null;
  const winPx = (videoRes && videoRes.px) || 'direct';
  if (videoRaw) {
    try { videoJson = JSON.parse(videoRaw); } catch { videoJson = null; }
  }

  if (!videoJson) return [];

  if (videoJson.hls && (videoJson.securedLink || videoJson.videoSource)) {
    const masterUrl = videoJson.securedLink || videoJson.videoSource;
    const remMaster = Math.max(900, Math.min(3800, timeoutMs - (Date.now() - tStart)));
    const mRes = await fetchAsWithFallback(masterUrl, {
      referer: 'https://ravok.buzz/',
      preferPx: winPx,
      timeoutMs: remMaster,
    }).catch(() => null);
    const m3u8Text = mRes && mRes.ok ? mRes.text : '';
    if (!m3u8Text || !m3u8Text.includes('#EXTM3U')) return [];
    const masterPx = (mRes && mRes.px) || winPx;
    setCachedAsM3u8(masterUrl, m3u8Text, (mRes && mRes.url) || masterUrl, masterPx);
    const playerHtml = await Promise.race([playerHtmlP, new Promise((r) => setTimeout(() => r(''), 350))]);
    const subs = parseRavokSubtitles(playerHtml || '', publicBaseUrl);
    const info = inspectHlsPlaylist(m3u8Text);
    return buildStreamCards({
      meta,
      serverName: 'Ravok',
      masterUrl,
      info,
      subs,
      publicBaseUrl,
      isMegaPlay: false,
      px: masterPx,
    });
  }

  const playerHtml = await Promise.race([playerHtmlP, new Promise((r) => setTimeout(() => r(''), 450))]);
  const subs = parseRavokSubtitles(playerHtml || '', publicBaseUrl);

  // Fallback for non-HLS encrypted videoSources
  if (!videoJson.hls && Array.isArray(videoJson.videoSources) && videoJson.videoSources.length) {
    let ck = videoJson.ck || '';
    if (ck.includes('\\x')) {
      ck = ck.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }
    const cards = [];
    for (const vs of videoJson.videoSources) {
      let fileUrl = vs && vs.file;
      if (fileUrl && typeof fileUrl === 'object') {
        fileUrl = decryptCryptoJsAesJson(fileUrl, ck);
      } else if (typeof fileUrl === 'string' && fileUrl.trim().startsWith('{')) {
        fileUrl = decryptCryptoJsAesJson(fileUrl, ck);
      }
      if (!fileUrl || !/^https?:\/\//i.test(fileUrl)) continue;
      const q = parseQuality(vs.label || '1080p');
      const qNum = String(q.height || 'Auto');
      const headLine = `\u29c9 ${(meta && meta.title) || 'AnimeSalt'}${meta && meta.year ? ` | ${meta.year} |` : ' |'}`;
      const epLine = meta && meta.isSeries
        ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
        : '';
      const srcLine = ' \u2318 AnimeSalt \u2317 Single Audio \u00b7 MP4 \u2022 Ravok';
      const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');
      cards.push({
        name: `\u25a5 ${qNum} \u25a5`,
        title: cardText,
        description: cardText,
        quality: qNum,
        _src: 'AnimeSalt',
        _srv: 'Ravok',
        _lang: 'Single Audio',
        _q: qNum,
        _rank: q.rank,
        url: fileUrl,
        ...(subs.length ? { subtitles: subs } : {}),
        behaviorHints: { notWebReady: false, bingeGroup: `texa-animesalt-Ravok-${qNum}` },
      });
    }
    return cards;
  }
  return [];
}

async function resolveMegaPlay(embedUrl, meta, publicBaseUrl, timeoutMs = 4000) {
  const html = await fetchText(embedUrl, {
    referer: `${BASE_URL}/`,
    timeoutMs: Math.min(3200, timeoutMs),
  }).catch(() => null);
  if (!html) return [];
  const idM = /data-id=["'](\d+)["']/i.exec(html);
  if (!idM) return [];
  const isDub = /\/dub(?:$|[/?#])/i.test(embedUrl);
  const typeTag = isDub ? 'dub' : 'sub';

  const gsRaw = await fetchText(`https://megaplay.buzz/stream/getSources?id=${encodeURIComponent(idM[1])}`, {
    referer: embedUrl,
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    timeoutMs: Math.min(3200, timeoutMs),
  }).catch(() => null);
  let gs = null;
  if (gsRaw) {
    try { gs = JSON.parse(gsRaw); } catch { gs = null; }
  }
  if (!gs) return [];

  let fileUrl = '';
  if (gs.enc) {
    try {
      const dec = decryptMpEnc(gs.enc);
      fileUrl = dec && dec.file ? dec.file : '';
    } catch { return []; }
  } else if (typeof gs.sources === 'string') {
    fileUrl = gs.sources;
  } else if (Array.isArray(gs.sources) && gs.sources[0] && gs.sources[0].file) {
    fileUrl = gs.sources[0].file;
  }
  if (!fileUrl) return [];

  const masterWithAudio = `${fileUrl}${fileUrl.includes('?') ? '&' : '?'}t=${typeTag}`;
  const tokenized = attachMpCdnToken(masterWithAudio);
  const mRes = await fetchAsWithFallback(tokenized, {
    referer: 'https://megaplay.buzz/',
    timeoutMs: Math.min(3200, timeoutMs),
  }).catch(() => null);
  const m3u8Text = mRes && mRes.ok ? mRes.text : '';
  if (!m3u8Text || !m3u8Text.includes('#EXTM3U')) return [];
  setCachedAsM3u8(masterWithAudio, m3u8Text, (mRes && mRes.url) || tokenized, (mRes && mRes.px) || 'direct');

  const info = inspectHlsPlaylist(m3u8Text);
  const subs = Array.isArray(gs.tracks)
    ? gs.tracks
      .filter((t) => t && t.kind === 'captions' && t.file)
      .map((t, i) => ({
        id: `mp-${typeTag}-${i}`,
        url: `${publicBaseUrl || ''}/as-sub?t=${encodeURIComponent(signAsToken({ u: t.file, ref: 'https://megaplay.buzz/' }))}`,
        lang: t.label || 'English',
      }))
    : [];

  return buildStreamCards({
    meta,
    serverName: 'MegaPlay',
    masterUrl: masterWithAudio,
    info,
    subs,
    publicBaseUrl,
    isMegaPlay: true,
    audioHint: isDub ? 'English (Dub)' : 'Japanese (Sub)',
    px: (mRes && mRes.px) || '',
  });
}

function slugifyAs(s) {
  return foldAccents(String(s || ''))
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isSpeculatedPageMatch(html, meta) {
  if (!html) return false;
  const h1M = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const h1 = h1M ? stripTags(h1M[1]) : '';
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const pageTitle = titleM ? stripTags(titleM[1]).replace(/\s*-\s*Anime\s*Salt.*$/i, '').trim() : '';
  const candText = h1 || pageTitle;
  if (!candText) return false;
  let bestSc = 0;
  for (const n of (meta.names || [meta.title])) {
    if (!n) continue;
    bestSc = Math.max(bestSc, titleScore(n, candText));
    const colon = n.indexOf(':');
    if (colon > 3) bestSc = Math.max(bestSc, titleScore(n.slice(0, colon).trim(), candText));
  }
  if (bestSc < 0.65) return false;
  if (meta.year) {
    const ym = /<span[^>]*class="[^"]*\byear\b[^"]*"[^>]*>(\d{4})<\/span>/i.exec(html);
    if (ym && Math.abs(Number(ym[1]) - Number(meta.year)) > 2) return false;
  }
  const embeds = extractEmbedUrls(html);
  return embeds.ravok.length > 0 || embeds.megaplay.length > 0;
}

async function speculateWatchPage(meta, timeoutMs = 2400) {
  const slugs = [];
  const pushSlug = (raw) => {
    const s = slugifyAs(raw);
    if (s && s.length >= 2 && !slugs.includes(s)) slugs.push(s);
  };
  for (const n of (meta.names || [meta.title])) {
    if (!n || (/[^\x00-\x7F]/.test(foldAccents(n)) && foldAccents(n).replace(/[^\x00-\x7F]/g, '').trim().length < 3)) continue;
    pushSlug(n);
    if (n.includes(':')) pushSlug(n.replace(/:/g, ' '));
  }
  if (!slugs.length) return null;
  const urls = slugs.slice(0, 2).map((slug) => (
    meta.isSeries
      ? `${BASE_URL}/episode/${slug}-${meta.season}x${meta.episode}/`
      : `${BASE_URL}/movies/${slug}/`
  ));
  return raceFirstTruthy(urls.map(async (u) => {
    const html = await fetchText(u, { referer: `${BASE_URL}/`, timeoutMs }).catch(() => null);
    if (isSpeculatedPageMatch(html, meta)) return html;
    return null;
  }));
}

async function getAnimeSaltStreams(meta, publicBaseUrl, deadlineMs = Date.now() + 10200) {
  if (!meta || meta.isAnimation === false) return [];

  const asCacheKey = `${publicBaseUrl || ''}|${meta.isSeries ? `tv:${meta.season}:${meta.episode}` : 'mv'}|${meta.imdbId || meta.tmdbId || meta.title}`;
  const asHit = _asStreamCache.get(asCacheKey);
  if (asHit && Date.now() - asHit.at < AS_STREAM_TTL && asHit.streams.length) {
    return asHit.streams;
  }

  const runSearchFlow = async () => {
    const titleUrl = await findTitleUrl(meta, deadlineMs - 1600);
    if (!titleUrl) return null;
    let watchUrl = titleUrl;
    if (meta.isSeries) {
      watchUrl = await resolveEpisodeUrl(titleUrl, meta, deadlineMs - 1200);
      if (!watchUrl) return null;
    }
    const leftPage = deadlineMs - Date.now();
    if (leftPage < 700) return null;
    return fetchText(watchUrl, {
      referer: titleUrl,
      timeoutMs: Math.min(3600, leftPage - 200),
    }).catch(() => null);
  };

  const specBudget = Math.min(3400, Math.max(1200, deadlineMs - Date.now() - 1400));
  let pageHtml = await raceFirstTruthy([
    speculateWatchPage(meta, specBudget),
    runSearchFlow(),
  ]);
  if (!pageHtml && deadlineMs - Date.now() >= 2800) {
    pageHtml = await runSearchFlow().catch(() => null);
  }
  if (!pageHtml) return [];

  const { ravok, megaplay } = extractEmbedUrls(pageHtml);
  const resolveAll = async () => {
    const leftRes = Math.max(1800, deadlineMs - Date.now() - 120);
    const ravokP = ravok.length
      ? Promise.all(ravok.slice(0, 2).map((u) => resolveRavok(u, meta, publicBaseUrl, leftRes).catch(() => []))).then((g) => g.flat())
      : Promise.resolve([]);
    const mpP = megaplay.length
      ? Promise.all(megaplay.slice(0, 2).map((u) => resolveMegaPlay(u, meta, publicBaseUrl, leftRes).catch(() => []))).then((g) => g.flat())
      : Promise.resolve([]);
    const r = await ravokP;
    if (r.length) return r;
    return mpP;
  };

  let streams = await resolveAll();
  if (!streams.length && deadlineMs - Date.now() >= 2500) {
    streams = await resolveAll();
  }

  streams.sort((a, b) => ((b._rank ?? 0) - (a._rank ?? 0)) || ((b._h || 0) - (a._h || 0)));
  if (streams.length) {
    trimMap(_asStreamCache);
    _asStreamCache.set(asCacheKey, { at: Date.now(), streams });
  }
  return streams;
}

module.exports = {
  getAnimeSaltStreams,
  fetchAsWithFallback,
  getCachedAsM3u8,
  parseSearchResults,
  pickBestResult,
  parseSeasonButtons,
  parseEpisodeLinks,
  mapTmdbEpisodeToAnimeSalt,
  extractEmbedUrls,
  parseRavokSubtitles,
  rewriteAsMasterM3u8,
  rewriteAsChildM3u8,
  normalizeSrtToVtt,
  signAsToken,
  verifyAsToken,
  attachMpCdnToken,
  decryptMpEnc,
};
