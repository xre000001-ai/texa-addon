'use strict';

const crypto = require('node:crypto');
const miruroPool = require('./miruro-pool');
const { inspectHlsPlaylist, parseQuality } = require('./bingebang-source');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const TOKEN_SECRET = process.env.TEXA_PLAY_SECRET || crypto.createHash('sha256').update('texa-mr-play-secret-v1').digest('hex');

// Extracted from miruro.cx (/env2.js) and miruro.tv (__sveltekit env)
const PROXY_A = 'https://s1.keeply.top/';
const PROXY_B = 'https://s2.keeply.top/';
const PROXY_OBF_KEY = Buffer.from('a54d389c18527d9fd3e7f0643e27edbe', 'hex');

const CACHE_TTL = 10 * 60 * 1000;
const MR_M3U8_CACHE_TTL = 55 * 1000;
const _searchCache = new Map();
const _watchCache = new Map();
const _mrM3u8Cache = new Map();

function getCachedMrM3u8(url) {
  const hit = _mrM3u8Cache.get(url);
  if (hit && Date.now() - hit.at < MR_M3U8_CACHE_TTL) return hit;
  return null;
}

function setCachedMrM3u8(url, text, finalUrl) {
  if (!url || !text) return;
  if (_mrM3u8Cache.size >= 250) _mrM3u8Cache.delete(_mrM3u8Cache.keys().next().value);
  _mrM3u8Cache.set(url, { at: Date.now(), text, finalUrl: finalUrl || url });
}

function trimMap(map, max = 120) {
  if (map.size >= max) map.delete(map.keys().next().value);
}

function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function obfKeeply(str) {
  const b = Buffer.from(String(str || ''), 'utf8');
  for (let i = 0; i < b.length; i++) b[i] ^= PROXY_OBF_KEY[i % PROXY_OBF_KEY.length];
  return b.toString('base64url');
}

function deobfKeeply(token) {
  const b = Buffer.from(String(token || ''), 'base64url');
  for (let i = 0; i < b.length; i++) b[i] ^= PROXY_OBF_KEY[i % PROXY_OBF_KEY.length];
  return b.toString('utf8');
}

function keeplyUrl(kind, targetUrl, referer = '') {
  if (!targetUrl || /^data:|^blob:/i.test(targetUrl)) return targetUrl;
  const origin = (fnv1a(targetUrl) % 2 === 0) ? PROXY_A : PROXY_B;
  const suffix = kind === 'm3u8' ? '/pl.m3u8' : kind === 'vtt' ? '/sub.vtt' : '/seg.jpg';
  return `${origin}${obfKeeply(targetUrl)}${referer ? `~${obfKeeply(referer)}` : ''}${suffix}`;
}

function signMrToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 22);
  return `${data}.${sig}`;
}

function verifyMrToken(token) {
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

function makeMrPlayUrl(publicBaseUrl, payload) {
  const t = signMrToken(payload);
  const base = String(publicBaseUrl || '').replace(/\/+$/, '');
  return `${base}/mr-play/miruro.m3u8?t=${encodeURIComponent(t)}`;
}

function decodeSvelteData(data) {
  if (!Array.isArray(data) || !data.length) return {};
  const seen = new Map();
  function walk(val) {
    if (typeof val === 'number') {
      if (val < 0) return undefined;
      if (seen.has(val)) return seen.get(val);
      const raw = data[val];
      if (raw === null || typeof raw !== 'object') return raw;
      if (Array.isArray(raw)) {
        const arr = [];
        seen.set(val, arr);
        for (const item of raw) arr.push(typeof item === 'number' ? walk(item) : item);
        return arr;
      }
      const obj = {};
      seen.set(val, obj);
      for (const [k, v] of Object.entries(raw)) {
        obj[k] = typeof v === 'number' ? walk(v) : v;
      }
      return obj;
    }
    if (Array.isArray(val)) return val.map((v) => (typeof v === 'number' ? walk(v) : v));
    if (val && typeof val === 'object') {
      const obj = {};
      for (const [k, v] of Object.entries(val)) obj[k] = typeof v === 'number' ? walk(v) : v;
      return obj;
    }
    return val;
  }
  return walk(0);
}

function parseSvelteNdjson(rawText) {
  const lines = String(rawText || '').trim().split(/\r?\n/).filter(Boolean);
  const out = { redirect: null, nodes: [], chunks: new Map() };
  for (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type === 'redirect' && obj.location) {
      out.redirect = obj.location;
    } else if (obj.type === 'data' && Array.isArray(obj.nodes)) {
      for (const nd of obj.nodes) {
        out.nodes.push(nd && nd.type === 'data' && Array.isArray(nd.data) ? decodeSvelteData(nd.data) : null);
      }
    } else if (obj.type === 'chunk' && obj.id != null && Array.isArray(obj.data)) {
      out.chunks.set(Number(obj.id), decodeSvelteData(obj.data));
    }
  }
  return out;
}

function foldAccents(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00d7/g, 'x');
}

function normTitle(s) {
  return foldAccents(s)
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
  const aN = a.replace(/\s+/g, '');
  const bN = b.replace(/\s+/g, '');
  if (aN && aN === bN) return 0.98;
  const aR = romajiFold(a);
  const bR = romajiFold(b);
  if (aR === bR) return 0.96;
  if (aR.replace(/\s+/g, '') === bR.replace(/\s+/g, '')) return 0.94;
  const ta = new Set(aR.split(' ').filter(Boolean));
  const tb = new Set(bR.split(' ').filter(Boolean));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = new Set([...ta, ...tb]).size;
  let sc = union ? inter / union : 0;
  if (bR.startsWith(aR) || aR.startsWith(bR)) sc = Math.max(sc, 0.84);
  return sc;
}

function isValidMiruroJson(res) {
  if (!res || res.status !== 200 || !res.body) return false;
  const s = res.body.toString('utf8', 0, 200);
  if (!s || s.includes('Attention Required!') || s.includes('Just a moment')) return false;
  return s.includes('"type":"data"') || s.includes('"type":"redirect"');
}

async function searchMiruro(query, timeoutMs = 4200) {
  const key = String(query || '').trim().toLowerCase();
  if (!key) return [];
  const hit = _searchCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.items;

  const path = `/search/__data.json?q=${encodeURIComponent(query)}`;
  const res = await miruroPool.raceMiruro(path, {
    count: 10,
    timeoutMs,
    accept: isValidMiruroJson,
  }).catch(() => null);
  if (!res) return [];

  const parsed = parseSvelteNdjson(res.body.toString('utf8'));
  const items = [];
  for (const nd of parsed.nodes) {
    if (nd && Array.isArray(nd.items)) items.push(...nd.items);
  }
  if (items.length) {
    trimMap(_searchCache, 120);
    _searchCache.set(key, { at: Date.now(), items });
  }
  return items;
}

function scoreSearchItem(item, meta) {
  if (!item || !item.id) return -1;
  const ext = item.external_ids || {};
  const imdbArr = Array.isArray(ext.imdb) ? ext.imdb : [];
  const tmdbArr = Array.isArray(ext.tmdb_tv) ? ext.tmdb_tv.concat(ext.tmdb_movie || []) : [];

  let score = 0;
  if (meta.imdbId && imdbArr.includes(meta.imdbId)) score += 1000;
  if (meta.tmdbId && tmdbArr.includes(String(meta.tmdbId))) score += 900;

  const fmt = String(item.format || '').toUpperCase();
  if (meta.isSeries) {
    if (fmt === 'TV' || fmt === 'ONA' || fmt === 'OVA' || fmt === 'TV_SHORT') score += 100;
    else if (fmt === 'MOVIE') score -= 120;
  } else {
    if (fmt === 'MOVIE') score += 120;
    else if (fmt === 'TV') score -= 80;
  }

  const titles = [item.title && item.title.english, item.title && item.title.romaji, item.title && item.title.native].filter(Boolean);
  let bestTitleSc = 0;
  for (const q of (meta.names || [meta.title])) {
    for (const t of titles) {
      bestTitleSc = Math.max(bestTitleSc, titleScore(q, t));
    }
  }
  score += bestTitleSc * 200;

  if (meta.year && item.season_year) {
    const diff = Math.abs(Number(item.season_year) - Number(meta.year));
    if (diff === 0) score += 45;
    else if (diff <= 1) score += 20;
  }

  // Prefer base Season 1 entry when searching initially so seasonsData maps accurately
  const epCount = (item.episode_counts && (item.episode_counts.raw || item.episode_counts.sub)) || 0;
  if (epCount > 0) score += 15;
  if (meta.isSeries && Number(meta.season) === 1 && !/\b(?:season\s*[2-9]|part\s*[2-9]|2nd|3rd|final season)\b/i.test(titles.join(' '))) {
    score += 30;
  }
  return score;
}

async function fetchWatchPage(animeId, episodeNum, timeoutMs = 4500, slugHint = '-') {
  const ep = Math.max(1, Number(episodeNum) || 1);
  const cKey = `${animeId}:${ep}`;
  const hit = _watchCache.get(cKey);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.data;

  const slug = slugHint || '-';
  let res = await miruroPool.raceMiruro(`/watch/${encodeURIComponent(animeId)}/${encodeURIComponent(slug)}/__data.json?ep=${ep}`, {
    count: 10,
    timeoutMs: Math.min(timeoutMs, 5200),
    accept: isValidMiruroJson,
  }).catch(() => null);
  if (!res) {
    res = await miruroPool.raceMiruro(`/watch/${encodeURIComponent(animeId)}/${encodeURIComponent(slug)}/__data.json?ep=${ep}`, {
      count: 12,
      timeoutMs: Math.min(timeoutMs, 4200),
      accept: isValidMiruroJson,
    }).catch(() => null);
  }
  if (!res) return null;

  let parsed = parseSvelteNdjson(res.body.toString('utf8'));
  if (parsed.redirect) {
    const [pPart, qPart] = parsed.redirect.split('?');
    const redirPath = `${pPart.replace(/\/+$/, '')}/__data.json?${qPart || `ep=${ep}`}`;
    res = await miruroPool.raceMiruro(redirPath, {
      count: 10,
      timeoutMs: Math.min(timeoutMs, 4200),
      accept: isValidMiruroJson,
    }).catch(() => null);
    if (!res) return null;
    parsed = parseSvelteNdjson(res.body.toString('utf8'));
  }

  const node1 = parsed.nodes[1] || {};
  const data = {
    media: node1.media || null,
    seasonsData: parsed.chunks.get(1) || [],
    episodesData: parsed.chunks.get(4) || null,
    sourcesData: parsed.chunks.get(5) || null,
  };
  if (data.sourcesData && Array.isArray(data.sourcesData.tracks) && data.sourcesData.tracks.length) {
    trimMap(_watchCache, 120);
    _watchCache.set(cKey, { at: Date.now(), data });
  }
  return data;
}

function extractSeasonNumFromTitle(title) {
  const s = String(title || '');
  const m1 = /\b(?:season|s)\s*(\d+)\b/i.exec(s);
  if (m1) return parseInt(m1[1], 10);
  const m2 = /\b(\d+)(?:nd|rd|th)\s+season\b/i.exec(s);
  if (m2) return parseInt(m2[1], 10);
  return null;
}

function computeAbsoluteEpisode(meta) {
  const s = Number(meta.season) || 1;
  const e = Number(meta.episode) || 1;
  if (s <= 1 || !Array.isArray(meta.seasons) || !meta.seasons.length) return e;
  let offset = 0;
  for (const sn of meta.seasons) {
    if (sn && Number(sn.season_number) > 0 && Number(sn.season_number) < s) {
      offset += Number(sn.episode_count) || 0;
    }
  }
  return offset + e;
}

function slugifyMiruroTitle(item) {
  const raw = (item && item.title && (item.title.romaji || item.title.english)) || (item && (item.romaji || item.english)) || '';
  const slug = String(raw).toLowerCase().replace(/\u00d7/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || '-';
}

async function resolveWatchForMeta(meta, deadlineMs) {
  const queries = [];
  for (const n of (meta.names || [meta.title])) {
    const folded = foldAccents(n || '').trim();
    if (folded && !queries.includes(folded)) queries.push(folded);
    if (n && !queries.includes(n)) queries.push(n);
    const colon = folded ? folded.indexOf(':') : -1;
    if (colon > 3) {
      const pre = folded.slice(0, colon).trim();
      if (pre && !queries.includes(pre)) queries.push(pre);
    }
  }

  const searchBudget = Math.min(4800, Math.max(2000, deadlineMs - Date.now() - 2200));
  let items = await searchMiruro(queries[0], searchBudget);
  if ((!items || !items.length) && deadlineMs - Date.now() >= 3200) {
    items = await searchMiruro(queries[0], Math.min(3600, deadlineMs - Date.now() - 2000));
  }
  if ((!items || !items.length || !items.some((it) => scoreSearchItem(it, meta) >= 95)) && queries[1]) {
    const more = await searchMiruro(queries[1], Math.min(3200, Math.max(1500, deadlineMs - Date.now() - 2000)));
    if (more && more.length) items = items && items.length ? [...items, ...more] : more;
  }
  if (!items || !items.length) return null;

  const ranked = items
    .map((it) => ({ it, sc: scoreSearchItem(it, meta) }))
    .filter((x) => x.sc >= 95)
    .sort((a, b) => b.sc - a.sc);
  if (!ranked.length) return null;

  if (!meta.isSeries) {
    const left = Math.max(1500, deadlineMs - Date.now() - 1600);
    return fetchWatchPage(ranked[0].it.id, 1, left, slugifyMiruroTitle(ranked[0].it));
  }

  const targetSeason = Number(meta.season) || 1;
  const targetEp = Number(meta.episode) || 1;

  let directPick = ranked[0].it;
  let directEp = targetEp;
  const hasIdMatch = (it) => {
    const ext = (it && it.external_ids) || {};
    const imdbArr = Array.isArray(ext.imdb) ? ext.imdb : [];
    const tmdbArr = Array.isArray(ext.tmdb_tv) ? ext.tmdb_tv : [];
    return Boolean((meta.imdbId && imdbArr.includes(meta.imdbId)) || (meta.tmdbId && tmdbArr.includes(String(meta.tmdbId))));
  };
  const tvCandidates = ranked.filter((x) => {
    const fmt = String(x.it.format || '').toUpperCase();
    return fmt === 'TV' || fmt === 'ONA';
  });
  const idMatchedTv = tvCandidates.filter((x) => hasIdMatch(x.it)).map((x) => x.it);
  const imdbMatchedTv = idMatchedTv.length
    ? idMatchedTv
    : tvCandidates
        .filter((x) => x.sc >= 280 && (!meta.year || !x.it.season_year || Number(x.it.season_year) >= Number(meta.year) - 1))
        .map((x) => x.it);

  if (targetSeason > 1) {
    const seasonHit = imdbMatchedTv.find((it) => {
      const t = `${it.title?.english || ''} ${it.title?.romaji || ''}`;
      return extractSeasonNumFromTitle(t) === targetSeason;
    });
    if (seasonHit) directPick = seasonHit;
  } else if (imdbMatchedTv.length > 1) {
    // Continuous TMDB season 1 numbering (e.g. Solo Leveling S1E13 -> Miruro Season 2 Ep 1):
    // Walk imdb-matched TV entries in chronological/season order using their search episode_counts.
    const ordered = imdbMatchedTv.slice().sort((a, b) => {
      const sa = extractSeasonNumFromTitle(`${a.title?.english || ''} ${a.title?.romaji || ''}`) || 1;
      const sb = extractSeasonNumFromTitle(`${b.title?.english || ''} ${b.title?.romaji || ''}`) || 1;
      return (sa - sb) || ((Number(a.season_year) || 9999) - (Number(b.season_year) || 9999));
    });
    let rem = targetEp;
    for (const cand of ordered) {
      const cnt = Number((cand.episode_counts && (cand.episode_counts.raw || cand.episode_counts.sub)) || 0);
      if (cnt > 0 && rem > cnt) {
        rem -= cnt;
        continue;
      }
      directPick = cand;
      directEp = rem;
      break;
    }
  }

  let firstEpToFetch = (targetSeason > 1 && directPick.id === ranked[0].it.id)
    ? ((ranked[0].it.episode_counts?.raw || 0) > 30 ? computeAbsoluteEpisode(meta) : directEp)
    : directEp;
  const pickEpCount = Number((directPick.episode_counts && (directPick.episode_counts.raw || directPick.episode_counts.sub)) || 0);
  const wasClamped = pickEpCount > 0 && firstEpToFetch > pickEpCount;
  if (wasClamped) firstEpToFetch = 1;

  const firstWatch = await fetchWatchPage(
    directPick.id,
    firstEpToFetch,
    Math.min(4800, Math.max(1800, deadlineMs - Date.now() - 1300)),
    slugifyMiruroTitle(directPick)
  );
  if (!firstWatch) return null;

  const seasonsData = Array.isArray(firstWatch.seasonsData) ? firstWatch.seasonsData : [];
  if (!seasonsData.length) return firstWatch;

  // Filter out seasonNumber 0 / movies / specials when resolving TV seasons
  const tvSeasons = seasonsData.filter((s) => s && Number(s.seasonNumber) > 0);
  if (tvSeasons.length <= 1) {
    // Single-entry long-running anime (e.g. One Piece): ensure absolute episode number was fetched
    const absEp = computeAbsoluteEpisode(meta);
    if (absEp !== firstEpToFetch && deadlineMs - Date.now() > 1600) {
      return fetchWatchPage(directPick.id, absEp, Math.min(3200, deadlineMs - Date.now() - 1000), slugifyMiruroTitle(directPick)) || firstWatch;
    }
    return firstWatch;
  }

  const matchingSeason = tvSeasons.filter((s) => Number(s.seasonNumber) === targetSeason);
  let selectedWatch = firstWatch;
  let selectedSeasonIdx = tvSeasons.findIndex((s) => s.id === directPick.id);

  if (!wasClamped && directEp !== targetEp && firstWatch.sourcesData && Array.isArray(firstWatch.sourcesData.tracks) && firstWatch.sourcesData.tracks.length) {
    return firstWatch;
  }

  if (!wasClamped && directEp === firstEpToFetch && matchingSeason.some((s) => s.id === directPick.id)) {
    return firstWatch;
  }

  if (!wasClamped && matchingSeason.length === 1) {
    const sObj = matchingSeason[0];
    selectedSeasonIdx = tvSeasons.findIndex((s) => s.id === sObj.id);
    if (sObj.id !== directPick.id || firstEpToFetch !== directEp) {
      if (deadlineMs - Date.now() > 1500) {
        selectedWatch = await fetchWatchPage(sObj.id, directEp, Math.min(3400, deadlineMs - Date.now() - 1000), slugifyMiruroTitle(sObj)) || firstWatch;
      }
    }
  } else if (!wasClamped && matchingSeason.length > 1) {
    matchingSeason.sort((a, b) => (Number(a.partNumber) || 1) - (Number(b.partNumber) || 1));
    let remEp = directEp;
    for (const part of matchingSeason) {
      const partWatch = (part.id === directPick.id && firstEpToFetch === remEp)
        ? firstWatch
        : await fetchWatchPage(part.id, remEp, Math.min(3000, Math.max(1200, deadlineMs - Date.now() - 800)), slugifyMiruroTitle(part));
      const epListLen = (partWatch && partWatch.episodesData && Array.isArray(partWatch.episodesData.episodes))
        ? partWatch.episodesData.episodes.length
        : 0;
      if (!epListLen || remEp <= epListLen) return partWatch || firstWatch;
      remEp -= epListLen;
    }
    return firstWatch;
  }

  // Handle TMDB/Cinemeta continuous season numbering (e.g. Solo Leveling S1E13 -> Miruro Season 2 Ep 1)
  const hasTracks = !!(selectedWatch && selectedWatch.sourcesData && Array.isArray(selectedWatch.sourcesData.tracks) && selectedWatch.sourcesData.tracks.length);
  const curEpLen = (selectedWatch && selectedWatch.episodesData && Array.isArray(selectedWatch.episodesData.episodes))
    ? selectedWatch.episodesData.episodes.length
    : 0;
  if ((!hasTracks || wasClamped) && curEpLen > 0 && targetEp > curEpLen && selectedSeasonIdx >= 0) {
    let remEp = targetEp - curEpLen;
    for (let idx = selectedSeasonIdx + 1; idx < tvSeasons.length && remEp > 0; idx++) {
      if (deadlineMs - Date.now() < 1400) break;
      const nextSeason = tvSeasons[idx];
      const nextWatch = await fetchWatchPage(
        nextSeason.id,
        remEp,
        Math.min(3200, Math.max(1200, deadlineMs - Date.now() - 900)),
        slugifyMiruroTitle(nextSeason)
      );
      if (!nextWatch) break;
      const nextTracks = nextWatch.sourcesData && Array.isArray(nextWatch.sourcesData.tracks) ? nextWatch.sourcesData.tracks : [];
      if (nextTracks.length) return nextWatch;
      const nextLen = (nextWatch.episodesData && Array.isArray(nextWatch.episodesData.episodes))
        ? nextWatch.episodesData.episodes.length
        : 0;
      if (!nextLen || remEp <= nextLen) return nextWatch;
      remEp -= nextLen;
    }
  }

  return selectedWatch;
}

function applyHlsQuery(urlStr, hlsCfg) {
  if (!hlsCfg || !hlsCfg.query || !hlsCfg.query.enabled || !hlsCfg.query.params) return urlStr;
  try {
    const u = new URL(urlStr);
    for (const [k, v] of Object.entries(hlsCfg.query.params)) {
      u.searchParams.set(k, String(v));
    }
    return u.href;
  } catch {
    return urlStr;
  }
}

function applyHlsSegOrigin(urlStr, segOrigin) {
  if (!segOrigin) return urlStr;
  try {
    const u = new URL(urlStr);
    const o = new URL(segOrigin);
    u.protocol = o.protocol;
    u.host = o.host;
    u.port = o.port;
    return u.href;
  } catch {
    return urlStr;
  }
}

function buildHeaders(svHeaders) {
  const out = { 'User-Agent': UA };
  if (svHeaders && typeof svHeaders === 'object') {
    for (const [k, v] of Object.entries(svHeaders)) {
      if (v) out[k] = String(v);
    }
  }
  return out;
}

function rewriteMiruroM3u8(m3u8Text, playlistUrl, tokenData, publicBaseUrl) {
  const lines = String(m3u8Text || '').split(/\r?\n/);
  const isMaster = lines.some((l) => /^#EXT-X-STREAM-INF:/i.test(l.trim()));
  const ref = tokenData.r || '';
  const orig = tokenData.o || '';
  const segOrigin = tokenData.so || '';
  const segQuery = tokenData.sq || null;
  const hlsCfg = segQuery ? { query: { enabled: true, params: segQuery } } : null;

  const wrapPlaylist = (absUrl) => {
    const withQ = applyHlsQuery(absUrl, hlsCfg);
    return makeMrPlayUrl(publicBaseUrl, {
      u: withQ,
      r: ref,
      o: orig,
      k: 'child',
      ...(segOrigin ? { so: segOrigin } : {}),
      ...(segQuery ? { sq: segQuery } : {}),
    });
  };

  const wrapSegment = (absUrl) => {
    if (/^https?:\/\/s\d+\.keeply\.top\//i.test(absUrl)) return absUrl;
    if (/^https?:\/\/[^/]*(?:tiktokcdn|byteoversea|akamaized|cloudfront)\./i.test(absUrl)) return absUrl;
    const useSegOrigin = segOrigin && (!ref || /megaplay\.buzz/i.test(ref));
    const segUrl = useSegOrigin ? applyHlsSegOrigin(absUrl, segOrigin) : absUrl;
    return keeplyUrl('segment', segUrl, ref);
  };

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (/^#EXT-X-I-FRAME-STREAM-INF:/i.test(trimmed)) continue;

    if (trimmed.startsWith('#')) {
      if (/^#EXT-X-(MEDIA|RENDITION-REPORT):/i.test(trimmed)) {
        out.push(trimmed.replace(/URI="([^"]+)"/i, (_m, uri) => {
          try {
            return `URI="${wrapPlaylist(new URL(uri, playlistUrl).href)}"`;
          } catch {
            return _m;
          }
        }));
      } else if (/^#EXT-X-(KEY|MAP):/i.test(trimmed)) {
        out.push(trimmed.replace(/URI="([^"]+)"/i, (_m, uri) => {
          try {
            return `URI="${wrapSegment(new URL(uri, playlistUrl).href)}"`;
          } catch {
            return _m;
          }
        }));
      } else {
        out.push(trimmed);
      }
      continue;
    }

    try {
      const abs = new URL(trimmed, playlistUrl).href;
      out.push(isMaster ? wrapPlaylist(abs) : wrapSegment(abs));
    } catch {
      out.push(trimmed);
    }
  }
  return out.join('\n');
}

function mapMiruroSubtitles(subtitles, referer) {
  if (!Array.isArray(subtitles) || !subtitles.length) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < subtitles.length; i++) {
    const s = subtitles[i];
    if (!s || !s.file || /^https?:\/\//i.test(s.file) === false) continue;
    if (s.format && !/vtt|srt/i.test(s.format)) continue;
    if (seen.has(s.file)) continue;
    seen.add(s.file);
    out.push({
      id: `mr-${i}`,
      url: keeplyUrl('vtt', s.file, referer || ''),
      lang: s.label || s.language || 'Unknown',
    });
  }
  return out;
}

function formatTrackLabel(trackName) {
  if (trackName === 'dub') return 'Dub';
  if (trackName === 'sub') return 'Sub';
  if (trackName === 'ssub') return 'SSub';
  return String(trackName || 'Sub');
}

function friendlyServerLabel(provider, serverName) {
  const srv = String(serverName || '')
    .replace(/^[a-f0-9]{20,}-/i, '')
    .replace(/-direct-\d+$/i, '')
    .replace(/-\d+-\d+$/i, '')
    .trim();
  const prov = String(provider || '').trim();
  return prov ? `${prov}/${srv || serverName}` : (srv || serverName);
}

function formatMiruroAudio(rawAudio) {
  const raw = String(rawAudio || '').trim();
  const ma = /^Multi Audio\s*\(([^)]+)\)$/i.exec(raw);
  if (ma && ma[1]) {
    const langs = ma[1].split(/\s*\u2022\s*|\s*,\s*/).map((x) => x.trim()).filter(Boolean);
    if (langs.length === 1) return { cardAudio: langs[0], metaLang: langs[0] };
    if (langs.length === 2) return { cardAudio: 'Dual Audio', metaLang: `Dual Audio (${langs.join(' \u2022 ')})` };
    if (langs.length >= 3) return { cardAudio: 'Multi Audio', metaLang: `Multi Audio (${langs.join(' \u2022 ')})` };
  }
  return { cardAudio: raw || 'Japanese', metaLang: raw || 'Japanese' };
}

async function inspectServerJob(job, meta, publicBaseUrl, timeoutMs) {
  const { track, provider, server, stream, hdrs, subs, hlsCfg } = job;
  const reqHdrs = buildHeaders(hdrs);
  const ref = reqHdrs.Referer || reqHdrs.referer || '';
  const orig = reqHdrs.Origin || reqHdrs.origin || '';
  const segOrigin = (hlsCfg && hlsCfg.segments && hlsCfg.segments.enabled && hlsCfg.segments.origin) || '';
  const segQuery = (hlsCfg && hlsCfg.query && hlsCfg.query.enabled && hlsCfg.query.params) || null;
  const srvLabel = friendlyServerLabel(provider, server);
  const trackTag = formatTrackLabel(track);
  const headLine = `\u29c9 ${(meta && meta.title) || 'Miruro'}${meta && meta.year ? ` | ${meta.year} |` : ' |'}`;
  const epLine = meta && meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';

  if (stream.format === 'mp4') {
    const q = parseQuality(stream.quality || (stream.resolution ? `${stream.resolution}p` : '1080p'));
    const qNum = String(q.height || '1080');
    const audioDisp = track === 'dub' ? 'English' : 'Japanese';
    const srcLine = ` \u2318 Miruro \u2317 ${audioDisp} \u00b7 ${trackTag} \u00b7 MP4 \u2022 ${srvLabel}`;
    const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');
    return {
      name: `\u25a5 ${qNum} \u25a5`,
      title: cardText,
      description: cardText,
      quality: qNum,
      _src: 'Miruro',
      _srv: srvLabel,
      _lang: audioDisp,
      _q: qNum,
      _rank: q.rank,
      _h: q.height || 1080,
      url: stream.url,
      ...(subs.length ? { subtitles: subs } : {}),
      behaviorHints: {
        notWebReady: false,
        ...(Object.keys(reqHdrs).length > 1 ? { proxyHeaders: { request: reqHdrs } } : {}),
        ...(meta && meta.isSeries ? { isBingeable: true } : {}),
        bingeGroup: `texa-miruro-${provider}-${server}-${track}`,
      },
    };
  }

  // HLS stream: inspect master.m3u8 concurrently so we verify liveness & real quality/audio
  const targetUrl = applyHlsQuery(stream.url, hlsCfg);
  const res = await fetch(targetUrl, {
    headers: reqHdrs,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const text = await res.text().catch(() => '');
  if (!text || !text.trimStart().startsWith('#EXTM3U')) return null;

  const finalMasterUrl = res.url || targetUrl;
  setCachedMrM3u8(finalMasterUrl, text, finalMasterUrl);
  const info = inspectHlsPlaylist(text);
  const top = (info.variants && info.variants[0]) || { height: 0, label: 'Auto', rank: 3 };
  const qNum = top.height ? String(top.height) : 'Auto';
  const rawAudio = (info.audioLabel && info.audioLabel !== 'Single Audio' && !/^(?:default|audio|main|primary|und|unknown|track\s*\d*)$/i.test(info.audioLabel))
    ? info.audioLabel
    : (track === 'dub' ? 'English' : 'Japanese');
  const { cardAudio, metaLang } = formatMiruroAudio(rawAudio);
  const srcLine = ` \u2318 Miruro \u2317 ${cardAudio} \u00b7 ${trackTag} \u00b7 HLS \u2022 ${srvLabel}`;
  const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');

  const playUrl = makeMrPlayUrl(publicBaseUrl, {
    u: res.url || targetUrl,
    r: ref,
    o: orig,
    k: 'master',
    ...(segOrigin ? { so: segOrigin } : {}),
    ...(segQuery ? { sq: segQuery } : {}),
  });

  return {
    name: `\u25a5 ${qNum} \u25a5`,
    title: cardText,
    description: cardText,
    quality: qNum === 'Auto' ? '' : qNum,
    _src: 'Miruro',
    _srv: srvLabel,
    _lang: metaLang,
    _q: qNum === 'Auto' ? '' : qNum,
    _rank: Number.isFinite(top.rank) ? top.rank : 3,
    _h: top.height || 0,
    url: playUrl,
    ...(subs.length ? { subtitles: subs } : {}),
    behaviorHints: {
      notWebReady: false,
      filename: 'miruro.m3u8',
      ...(meta && meta.isSeries ? { isBingeable: true } : {}),
      bingeGroup: `texa-miruro-${provider}-${server}-${track}`,
    },
  };
}

async function getMiruroStreams(meta, publicBaseUrl, deadlineMs = Date.now() + 10200) {
  if (!meta || meta.isAnimation === false) return [];

  const watchData = await resolveWatchForMeta(meta, deadlineMs);
  if (!watchData || !watchData.sourcesData || !Array.isArray(watchData.sourcesData.tracks)) return [];

  const cfgMap = watchData.sourcesData.config || {};
  const seenUrls = new Set();
  const jobs = [];

  for (const tr of watchData.sourcesData.tracks) {
    if (!tr || !Array.isArray(tr.providers)) continue;
    for (const pr of tr.providers) {
      if (!pr || !Array.isArray(pr.servers)) continue;
      const pCfg = cfgMap[pr.provider] || {};
      for (const sv of pr.servers) {
        if (!sv || !Array.isArray(sv.streams) || !sv.streams.length) continue;
        const stream = sv.streams.find((s) => s && s.url && (s.format === 'hls' || s.format === 'mp4'));
        if (!stream || !stream.url) continue;
        const dedupeKey = `${tr.track}|${stream.url}`;
        if (seenUrls.has(dedupeKey)) continue;
        seenUrls.add(dedupeKey);
        const ref = (sv.headers && (sv.headers.Referer || sv.headers.referer)) || '';
        jobs.push({
          track: tr.track,
          provider: pr.provider,
          server: sv.server,
          stream,
          hdrs: sv.headers || {},
          subs: mapMiruroSubtitles(pr.subtitles, ref),
          hlsCfg: pCfg.hls || null,
        });
      }
    }
  }

  if (!jobs.length) return [];
  const softDeadline = Math.max(Date.now() + 600, deadlineMs - 220);
  const leftMs = Math.max(800, Math.min(1750, softDeadline - Date.now() - 60));

  // Fetch and inspect ALL Miruro servers in parallel; collect incrementally and trigger a short
  // 450ms grace window once >= 12 servers (or >= 75%) finish so 1-2 hanging CDNs never stall all streams.
  const streams = [];
  const remWait = Math.max(300, softDeadline - Date.now());
  await new Promise((resolve) => {
    let settled = false;
    let doneCount = 0;
    let graceTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      clearTimeout(hardTimer);
      resolve();
    };
    const hardTimer = setTimeout(finish, remWait);
    const threshold = Math.min(jobs.length, Math.max(10, Math.ceil(jobs.length * 0.75)));
    for (const job of jobs) {
      inspectServerJob(job, meta, publicBaseUrl, leftMs)
        .then((card) => { if (card) streams.push(card); })
        .catch(() => {})
        .finally(() => {
          doneCount++;
          if (doneCount >= jobs.length) return finish();
          if (!graceTimer && streams.length >= 10 && doneCount >= threshold) {
            graceTimer = setTimeout(finish, Math.min(450, Math.max(50, softDeadline - Date.now())));
          }
        });
    }
  });

  streams.sort((a, b) => {
    const trackWeight = (s) => (/\bSSub\b/i.test(s.title) ? 3 : /\bSub\b/i.test(s.title) ? 2 : 1);
    return (b._rank - a._rank) || (b._h - a._h) || (trackWeight(b) - trackWeight(a));
  });
  return streams;
}

module.exports = {
  getMiruroStreams,
  getCachedMrM3u8,
  decodeSvelteData,
  parseSvelteNdjson,
  keeplyUrl,
  obfKeeply,
  deobfKeeply,
  rewriteMiruroM3u8,
  signMrToken,
  verifyMrToken,
  scoreSearchItem,
  computeAbsoluteEpisode,
  extractSeasonNumFromTitle,
};
