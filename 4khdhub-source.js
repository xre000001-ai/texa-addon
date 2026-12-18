'use strict';

const BASE_URLS = ['https://4khdhub.one'];
const miruroPool = (() => { try { return require('./miruro-pool'); } catch (_) { return null; } })();
const bbPool = (() => { try { return require('./bb-pool'); } catch (_) { return null; } })();

const MOBILE_UAS = [
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
];
const PLAY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

function pickUA() {
  return MOBILE_UAS[Math.floor(Math.random() * MOBILE_UAS.length)];
}

function gatherFastProxyNodes(limit = 5) {
  const out = [];
  const seen = new Set();
  const push = (px) => {
    if (!px || px === 'direct') return;
    const norm = String(px).trim();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  if (miruroPool && typeof miruroPool.getFastNodes === 'function') {
    for (const px of miruroPool.getFastNodes(limit)) push(px);
  }
  if (bbPool && typeof bbPool.poolStatus === 'function') {
    try {
      const st = bbPool.poolStatus();
      for (const g of (st && st.goodProxies) || []) {
        if (g && g.px) push(g.px);
        if (out.length >= limit * 2) break;
      }
    } catch {}
  }
  return out.slice(0, limit);
}

async function raceProxiesForHtml(nodes, url, referer, timeoutMs) {
  if (!miruroPool || typeof miruroPool.fetchViaProxy !== 'function' || !nodes.length) return null;
  try {
    return await Promise.any(nodes.map(async (px) => {
      const t0 = Date.now();
      const r = await miruroPool.fetchViaProxy(px, url, {
        timeoutMs: Math.max(900, Math.min(timeoutMs, 3600)),
        headers: {
          'User-Agent': pickUA(),
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: referer,
        },
      });
      const html = r && r.body ? r.body.toString('utf8') : '';
      const cfBlocked = /Attention Required!\s*\|\s*Cloudflare|<title>Just a moment\.\.\.<\/title>|cf-browser-verification/i.test(html.slice(0, 800));
      if (!r || r.status < 200 || r.status >= 400 || html.length <= 80 || cfBlocked) {
        /* keep miruroPool pristine for miruro.to */
        throw new Error(`px-${r ? r.status : 0}`);
      }
      try { miruroPool.recordSuccess(px, Date.now() - t0); } catch {}
      return { html, url: r.finalUrl || url };
    }));
  } catch {
    return null;
  }
}

async function fetchPageHedged(url, referer = `${BASE_URLS[0]}/`, timeoutMs = 10000) {
  const nodes = gatherFastProxyNodes(5);
  if (!nodes.length || timeoutMs < 1400) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': pickUA(),
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: referer,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { html: await res.text(), url: res.url || url };
    } catch {}
    return nodes.length ? raceProxiesForHtml(nodes, url, referer, timeoutMs) : null;
  }

  const hedgeDelay = Math.min(2400, Math.floor(timeoutMs * 0.65));
  const tStart = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let proxyStarted = false;
    let proxiesDone = false;
    let directDone = false;
    let hedgeTimer = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      resolve(val);
    };

    const launchProxies = () => {
      if (settled || proxyStarted) return;
      proxyStarted = true;
      if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      const rem = timeoutMs - (Date.now() - tStart);
      if (rem < 400) {
        proxiesDone = true;
        if (directDone) finish(null);
        return;
      }
      raceProxiesForHtml(nodes, url, referer, rem).then((res) => {
        proxiesDone = true;
        if (res) finish(res);
        else if (directDone) finish(null);
      });
    };

    hedgeTimer = setTimeout(launchProxies, hedgeDelay);
    fetch(url, {
      headers: {
        'User-Agent': pickUA(),
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: referer,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    }).then(async (res) => {
      const html = res.ok ? await res.text() : '';
      const cfBlocked = /Attention Required!\s*\|\s*Cloudflare|<title>Just a moment\.\.\.<\/title>|cf-browser-verification/i.test(html.slice(0, 800));
      if (res.ok && html && !cfBlocked) {
        return finish({ html, url: res.url || url });
      }
      directDone = true;
      if (proxiesDone) finish(null);
      else launchProxies();
    }).catch(() => {
      directDone = true;
      if (proxiesDone) finish(null);
      else launchProxies();
    });
  });
}

async function fetchText(url, referer = `${BASE_URLS[0]}/`, timeoutMs = 10000) {
  const r = await fetchPageHedged(url, referer, timeoutMs);
  return r ? r.html : null;
}

async function fetchPageWithUrl(url, referer = `${BASE_URLS[0]}/`, timeoutMs = 10000) {
  return fetchPageHedged(url, referer, timeoutMs);
}

function decodeEntities(s) {
  if (!s || !s.includes('&')) return String(s || '');
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(s).replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (all, body) => {
    if (body[0] !== '#') return named[body] || all;
    const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : all;
  });
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function clean(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function pad2(n) {
  const s = String(n);
  return s.length < 2 ? `0${s}` : s;
}

function absUrl(href, base) {
  if (!href) return '';
  try {
    return new URL(decodeEntities(String(href).trim()), base).href;
  } catch {
    return '';
  }
}

function dec64(s) {
  return Buffer.from(String(s).trim(), 'base64').toString('utf8');
}

function rot13(s) {
  return String(s).replace(/[a-zA-Z]/g, (c) => {
    const limit = c <= 'Z' ? 90 : 122;
    const code = c.charCodeAt(0) + 13;
    return String.fromCharCode(code <= limit ? code : code - 26);
  });
}

function unwrapRedirectorHtml(html) {
  if (!html) return null;
  const m = /['"]o['"]\s*,\s*['"]([^'"]+)['"]/.exec(html);
  if (!m) return null;
  try {
    const payload = JSON.parse(dec64(rot13(dec64(dec64(m[1])))));
    return payload && payload.o ? dec64(payload.o).trim() : null;
  } catch {
    return null;
  }
}

function foldAccents(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00d7/g, 'x');
}

function normalizeTitle(s) {
  return foldAccents(s)
    .toLowerCase()
    .replace(/\[[^\]]*]/g, ' ')
    .replace(/\b(the|a|an|directors?|cut|extended|unrated|imax)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleScore(expected, candidate) {
  const nExp = normalizeTitle(expected);
  const nCand = normalizeTitle(candidate);
  if (nExp && nCand && nExp.replace(/\s+/g, '') === nCand.replace(/\s+/g, '')) return 0.95;
  const want = nExp.split(' ').filter(Boolean);
  const gotSet = new Set(nCand.split(' ').filter(Boolean));
  if (!want.length) return 0;
  let hits = 0;
  for (const w of want) {
    if (gotSet.has(w)) hits++;
  }
  return hits / want.length;
}

function parseCards(html, baseUrl) {
  const out = [];
  if (!html) return out;
  const re = /<a\b([^>]*class="[^"]*\bmovie-card\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1];
    const inner = m[2];
    const hrefM = /\bhref="([^"]+)"/i.exec(attrs) || /\bhref="([^"]+)"/i.exec(inner);
    const titleM = /class="[^"]*\bmovie-card-title\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i.exec(inner);
    const fmts = [...inner.matchAll(/class="[^"]*\bmovie-card-format\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/gi)]
      .map((x) => stripTags(x[1]))
      .filter(Boolean);
    const metas = [...inner.matchAll(/class="[^"]*\bmovie-card-meta\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/gi)]
      .map((x) => stripTags(x[1]))
      .filter(Boolean);
    const href = hrefM ? absUrl(hrefM[1], baseUrl) : '';
    const title = titleM ? stripTags(titleM[1]) : '';
    const format = fmts.join(' ');
    const meta = metas.join(' ');
    if (href && title) out.push({ href, title, format, meta });
  }
  return out;
}

function matchesSeasonText(text, seasonNum) {
  const s = Number(seasonNum);
  if (!Number.isFinite(s) || s <= 0) return null;
  const hay = String(text || '');
  const rangeRe = /(?:season\s*|s)0*(\d{1,2})(?:\.\d+)?\s*(?:[-–—]|to)\s*(?:season\s*|s)?0*(\d{1,2})(?:\.\d+)?/gi;
  let rm;
  let sawSeason = false;
  while ((rm = rangeRe.exec(hay)) !== null) {
    sawSeason = true;
    const a = Number(rm[1]);
    const b = Number(rm[2]);
    if (s >= Math.min(a, b) && s <= Math.max(a, b)) return true;
  }
  const singleRe = /(?:^|[^a-z0-9])(?:season\s*|s)0*(\d{1,2})(?!\d)/gi;
  let sm;
  while ((sm = singleRe.exec(hay)) !== null) {
    sawSeason = true;
    if (Number(sm[1]) === s) return true;
  }
  return sawSeason ? false : null;
}

function pickBestCard(html, meta, baseUrl) {
  const cards = parseCards(html, baseUrl);
  let best = null;
  for (const card of cards) {
    if (meta.isSeries && card.format && !/(?:series|tv|show|anime)/i.test(card.format)) continue;
    // 4khdhub.one now uses genre labels (e.g. "Adventure", "Action") in .movie-card-format for movies;
    // reject only explicit series/TV cards instead of requiring literal "Movie".
    if (!meta.isSeries && card.format && /\b(?:series|tv\s*show|web\s*series|season)\b/i.test(card.format)) continue;
    let tScore = 0;
    for (const candidateName of (meta.names || [meta.title])) {
      tScore = Math.max(tScore, titleScore(candidateName, card.title));
    }
    // Never allow year + season bonuses alone to match an unrelated title (titleScore 0 -> 0.75 false positive)
    if (tScore < 0.45) continue;
    const ym = /\b(19|20)\d{2}\b/.exec(card.meta);
    const cardYear = ym ? Number(ym[0]) : null;
    const wantYear = meta.year ? Number(meta.year) : 0;
    let score = tScore;
    if (!meta.isSeries && (/movies?/i.test(card.format) || /-movie-/i.test(card.href))) score += 0.1;
    if (wantYear && cardYear === wantYear) score += 0.35;
    else if (wantYear && cardYear && Math.abs(cardYear - wantYear) > 1) score -= 0.5;
    if (meta.isSeries && meta.season) {
      const sMatch = matchesSeasonText(`${card.title} ${card.meta}`, meta.season);
      if (sMatch === true) score += 0.4;
      else if (sMatch === false) score -= 0.6;
    }
    if (!best || score > best.score) best = { url: card.href, score, title: card.title };
  }
  return best && best.score >= 0.5 ? best.url : null;
}

const _pageCache = new Map();
const _pageHtmlCache = new Map();
const _unwrapCache = new Map();
const _khStreamCache = new Map();
const PAGE_CACHE_TTL = 10 * 60 * 1000;
const PAGE_HTML_TTL = 5 * 60 * 1000;
const KH_STREAM_TTL = 4 * 60 * 1000;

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

async function fetchPageHtmlCached(pageUrl, referer, timeoutMs = 4500) {
  const cached = _pageHtmlCache.get(pageUrl);
  if (cached && Date.now() - cached.at < PAGE_HTML_TTL) return cached.html;
  const html = await fetchText(pageUrl, referer, timeoutMs);
  if (html) {
    if (_pageHtmlCache.size >= 60) _pageHtmlCache.delete(_pageHtmlCache.keys().next().value);
    _pageHtmlCache.set(pageUrl, { html, at: Date.now() });
  }
  return html;
}

async function findPageUrl(meta, baseUrl, deadlineMs = Date.now() + 5000) {
  const cKey = `${baseUrl}|${meta.isSeries ? `tv:${meta.season}` : 'mv'}|${meta.imdbId || meta.tmdbId || meta.title}`;
  const cached = _pageCache.get(cKey);
  if (cached && Date.now() - cached.at < PAGE_CACHE_TTL) return cached.url;

  const cleanSearchStr = (raw) => foldAccents(raw || '')
    .replace(/[:\-–—.,!?•·/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const queries = [];
  const pushQ = (q) => {
    const s = String(q || '').trim();
    if (s && !queries.includes(s)) queries.push(s);
  };
  for (const cand of (meta.names || [meta.title])) {
    const cleaned = cleanSearchStr(cand);
    if (!cleaned || (/[^\x00-\x7F]/.test(cleaned) && cleaned.replace(/[^\x00-\x7F]/g, '').trim().length < 3)) continue;
    if (meta.isSeries && meta.season) {
      pushQ(`${cleaned} Season ${meta.season}`);
      pushQ(cleaned);
    } else {
      if (meta.year) pushQ(`${cleaned} ${meta.year}`);
      pushQ(cleaned);
    }
  }
  if (!queries.length && meta.title) pushQ(meta.title);
  const uniqQueries = queries;

  const searchOne = async (q, tmo) => {
    const html = await fetchText(`${baseUrl}/?s=${encodeURIComponent(q)}`, `${baseUrl}/`, tmo);
    return pickBestCard(html, meta, baseUrl);
  };

  const batch = uniqQueries.slice(0, 2);
  const left = deadlineMs - Date.now();
  if (left >= 600 && batch.length) {
    const tmo = Math.min(3400, left);
    const url = await raceFirstTruthy(batch.map((q) => searchOne(q, tmo)));
    if (url) {
      _pageCache.set(cKey, { url, at: Date.now() });
      return url;
    }
  }
  if (uniqQueries[2]) {
    const left3 = deadlineMs - Date.now();
    if (left3 >= 600) {
      const url = await searchOne(uniqQueries[2], Math.min(2200, left3));
      if (url) {
        _pageCache.set(cKey, { url, at: Date.now() });
        return url;
      }
    }
  }
  return null;
}

function extractAnchors(html, baseUrl) {
  const out = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const hrefM = /\bhref=["']([^"']+)["']/i.exec(m[1]);
    if (!hrefM) continue;
    const href = decodeEntities(hrefM[1].trim());
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    out.push({
      href: absUrl(href, baseUrl),
      rawHref: href,
      text: stripTags(m[2]),
    });
  }
  return out;
}

function extractDownloadItems(html, meta, pageUrl) {
  const items = [];
  if (meta.isSeries) {
    const sNum = Number(meta.season);
    const epNum = Number(meta.episode);
    const epRe = new RegExp(`(?:Episode[-\\s]*0*${epNum}(?!\\d)|\\bS0*${sNum}E0*${epNum}(?!\\d)|\\bE0*${epNum}(?!\\d)|\\bEp\\.?\\s*0*${epNum}(?!\\d))`, 'i');
    const sections = html.split(/class="[^"]*\bepisode-item\b[^"]*"/i).slice(1);
    for (const sec of sections) {
      const titleM = /class="[^"]*\bepisode-title\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i.exec(sec);
      const secTitle = titleM ? stripTags(titleM[1]) : '';
      if (secTitle && matchesSeasonText(secTitle, sNum) === false) {
        continue;
      }
      const dlBlocks = sec.split(/class="[^"]*\bepisode-download-item\b[^"]*"/i).slice(1);
      for (const blk of dlBlocks) {
        const chunk = blk.split(/<div\b[^>]*class="[^"]*\bepisode-download-item\b/i)[0];
        const ctx = stripTags(chunk);
        if (!epRe.test(ctx)) continue;
        // Reject blocks explicitly labeled for a different episode (e.g. S01E10 vs S01E01)
        const explicitEps = [...ctx.matchAll(/(?:S0*\d+\s*E|Episode[-\s]*)0*(\d+)/gi)].map((m) => Number(m[1]));
        if (explicitEps.length && !explicitEps.includes(epNum)) continue;
        const links = extractAnchors(chunk, pageUrl);
        if (links.length) items.push({ context: ctx, links });
      }
    }
    if (items.length) return items;

    // Fallback: older series posts using .download-item blocks with episode markers
    const dlFallback = html.split(/class="[^"]*\bdownload-item\b[^"]*"/i).slice(1);
    for (const blk of dlFallback) {
      const chunk = blk.split(/class="[^"]*\bdownload-item\b|<script\b[^>]*data-swup-reload|<div\b[^>]*class="[^"]*\b(?:info-box|footer|related|comments)\b|<a\b[^>]*class="[^"]*\bmovie-card\b|<footer\b/i)[0];
      const ctx = stripTags(chunk);
      if (matchesSeasonText(ctx, sNum) === false) continue;
      if (!epRe.test(ctx)) continue;
      const explicitEps = [...ctx.matchAll(/(?:S0*\d+\s*E|Episode[-\s]*)0*(\d+)/gi)].map((m) => Number(m[1]));
      if (explicitEps.length && !explicitEps.includes(epNum)) continue;
      const links = extractAnchors(chunk, pageUrl);
      if (links.length) items.push({ context: ctx, links });
    }
    return items;
  }

  const blocks = html.split(/class="[^"]*\bdownload-item\b[^"]*"/i).slice(1);
  for (const blk of blocks) {
    const chunk = blk.split(/class="[^"]*\bdownload-item\b|<script\b[^>]*data-swup-reload|<div\b[^>]*class="[^"]*\b(?:info-box|footer|related|comments)\b|<a\b[^>]*class="[^"]*\bmovie-card\b|<footer\b/i)[0];
    const ctx = stripTags(chunk);
    const links = extractAnchors(chunk, pageUrl);
    if (links.length) items.push({ context: ctx, links });
  }
  return items;
}

// STRICTLY exclude 10Gbps server from 4kHdHub per user constraint
function isForbidden10Gbps(btnText, url) {
  const txt = String(btnText || '');
  const u = String(url || '');
  if (/\b10\s*gbps\b/i.test(txt)) return true;
  if (/\b10gbps\b/i.test(u)) return true;
  if (/\/\/(?:pixel|gpdl)\.hubcloud\./i.test(u)) return true;
  if (/\/re\/testzip\.php/i.test(u)) return true;
  return false;
}

function isSkippableUtilityLink(btnText, url) {
  const txt = String(btnText || '').toLowerCase();
  const u = String(url || '').toLowerCase();
  if (!u || !/^https?:\/\//i.test(u)) return true;
  if (/\.(?:zip|rar|7z|tar|gz)(?:$|[?#])/i.test(u)) return true;
  if (/\.zip\b|\.rar\b/i.test(txt)) return true;
  if (/t\.me\/|telegram|whatsapp|instagram|facebook|twitter|discord/i.test(u) || /telegram/.test(txt)) return true;
  const host = hostOf(u);
  if (/^(?:www\.)?(?:hdhub4u|4khdhub|snvhost)\./i.test(host) || host === 'one.one.one.one') return true;
  if (/unblock-ban-site|google\.com\/search/i.test(u)) return true;
  if (/hubcloud\.[^/]+\/(?:drive\/)?(?:admin|login|sign)\b/i.test(u) || /\/(?:admin|login|sign)(?:$|[?#])/i.test(u)) return true;
  if (/^(?:login|vpn|idm|ida|how \?)/i.test(txt)) return true;
  return false;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function classifyServerHost(btnText, url) {
  const host = hostOf(url);
  const txt = String(btnText || '').toLowerCase();
  if (/\bfsl\s*-?\s*v?2\b|\bfsl2\b/.test(txt) || /\bfsl\s*-?\s*v?2\b/.test(host)) return 'FSLv2';
  if (/\bfsl\b/.test(txt) || /fsl-buckets\.life$|\bfsl\b/.test(host)) return 'FSL';
  if (/\bt3(?:\s*server)?\b/.test(txt) || /\/t3dl\.php/i.test(url)) return 'T3';
  if (/r2\.cloudflarestorage\.com$|r2\.dev$/.test(host)) return 'FSL-R2';
  if (/storage\.googleapis\.com$/.test(host) || /zipdisk/.test(txt)) return 'ZipDisk';
  if (/workers\.dev$/.test(host)) return 'CF-Workers';
  if (/pixeldrain\./.test(host) || /pixelserver|pixeldrain/.test(txt)) return 'PixelDrain';
  if (/buzzheavier/.test(host) || /buzzheavier/.test(txt)) return 'Buzzheavier';
  if (/hubcdn|vcloud|fastdl|gdflix|gofile|filepress/.test(host)) {
    const k = host.split('.')[0];
    return k.charAt(0).toUpperCase() + k.slice(1);
  }
  if (/\bdownload\b/i.test(txt) && /\.(?:mkv|mp4|avi|mov|webm)(?:$|[?#])|\/(?:hub|hax|dl|file)\//i.test(url)) {
    return 'FSL-Direct';
  }
  return null;
}

const PIXELDRAIN_DECOY_IDS = new Set(['negn6f']);

function normalizePixelDrainUrl(url) {
  const m = /https?:\/\/(pixeldrain\.[a-z0-9.-]+)\/(?:u|api\/file)\/([A-Za-z0-9_-]+)/i.exec(url);
  if (!m) return null;
  if (PIXELDRAIN_DECOY_IDS.has(m[2])) return null;
  return `https://pixeldrain.dev/api/file/${m[2]}`;
}

function decodeWatchOnlineUrl(url) {
  try {
    const u = new URL(url);
    if (!/hbplay\.pages\.dev$/i.test(u.hostname)) return null;
    const raw = u.searchParams.get('u');
    if (!raw) return null;
    const decoded = dec64(raw).trim();
    return /^https?:\/\//i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function qualityOf(text) {
  const m = /(2160|1080|720|480)p|\b(4K|UHD)\b/i.exec(text || '');
  if (!m) return '1080P';
  const v = (m[1] || m[2]).toUpperCase();
  return v === '4K' || v === 'UHD' ? '2160P' : `${v}P`;
}

function sizeOf(text) {
  const m = /(?:^|[\s\[\(])(\d+(?:\.\d+)?)\s*(GB|MB)\b/i.exec(text || '');
  return m ? `${m[1]} ${m[2].toUpperCase()}` : '';
}

function parseSizeMB(size) {
  const m = /(\d+(?:\.\d+)?)\s*(GB|MB)/i.exec(size || '');
  if (!m) return 0;
  return m[2].toUpperCase() === 'GB' ? parseFloat(m[1]) * 1024 : parseFloat(m[1]);
}

function bitrate(sizeMB, runtime) {
  if (!sizeMB || !runtime) return '';
  return `${((sizeMB * 1024 * 1024 * 8) / (runtime * 60) / 1000000).toFixed(1)} Mbps`;
}

function extractFilenameInfo(html, url) {
  const cardM = /class="[^"]*\bcard-header\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html);
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  let raw = stripTags(cardM ? cardM[1] : (titleM ? titleM[1] : ''));
  if (!raw || /hubcloud|error|404/i.test(raw)) {
    try {
      raw = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch { /* ignore */ }
  }
  const extM = /\.(mkv|mp4|avi|mov|webm)$/i.exec(raw.trim());
  return {
    filename: raw.replace(/\.(mkv|mp4|avi|mov|webm)$/i, '').trim(),
    sourceExt: extM ? extM[1].toLowerCase() : '',
  };
}

function extractFilename(html, url) {
  return extractFilenameInfo(html, url).filename;
}

function parseHubCloudFinalPage(html, pageUrl, fallbackRes, fallbackSize, runtime, meta = null) {
  const entries = [];
  if (!html) return entries;

  const { filename, sourceExt } = extractFilenameInfo(html, pageUrl);
  if (/\.(?:zip|rar|7z)$/i.test(filename)) return entries;

  const fsM = /<td[^>]*>\s*File\s*Size\s*:\s*<\/td>\s*<td[^>]*>\s*([\d.]+\s*[MGBtbi]+)\s*<\/td>/i.exec(html) ||
    /Size\s*:\s*<\/strong>\s*([\d.]+\s*[MGBtbi]+)/i.exec(html);
  const size = fsM ? clean(fsM[1]).toUpperCase() : fallbackSize;
  const res = qualityOf(`${filename} ${fallbackRes}`);
  const seen = new Set();

  // Check `var pxl = "https://pixeldrain.../u/..."` first (HubCloud replaces decoy #pxl-1 client-side)
  const pxlRe = /var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain\.[a-z0-9.-]+\/u\/[A-Za-z0-9_-]+)["']/gi;
  let pm;
  while ((pm = pxlRe.exec(html)) !== null) {
    const pUrl = normalizePixelDrainUrl(pm[1]);
    if (pUrl && !seen.has(pUrl)) {
      seen.add(pUrl);
      entries.push(buildEntry({ filename, sourceExt, serverLabel: 'PixelDrain', url: pUrl, res, size, runtime, referer: pageUrl, meta }));
    }
  }

  const anchors = extractAnchors(html, pageUrl);
  for (const a of anchors) {
    if (isForbidden10Gbps(a.text, a.href)) continue;
    if (isSkippableUtilityLink(a.text, a.href)) continue;

    let finalUrl = a.href;
    let btnText = a.text;
    const watchDecoded = decodeWatchOnlineUrl(finalUrl);
    if (watchDecoded) {
      if (isForbidden10Gbps(btnText, watchDecoded) || isSkippableUtilityLink(btnText, watchDecoded)) continue;
      finalUrl = watchDecoded;
      btnText = 'Download [FSL Server]';
    }
    if (/pixeldrain\./i.test(finalUrl)) {
      const pxl = normalizePixelDrainUrl(finalUrl);
      if (!pxl) continue;
      finalUrl = pxl;
    }

    const serverLabel = classifyServerHost(btnText, finalUrl);
    if (!serverLabel) continue;
    if (/\.(?:zip|rar|7z)(?:$|[?#])/i.test(finalUrl)) continue;
    if (seen.has(finalUrl)) continue;
    seen.add(finalUrl);

    const btnSize = sizeOf(a.text) || size;
    entries.push(buildEntry({ filename, sourceExt, serverLabel, url: finalUrl, res, size: btnSize, runtime, referer: pageUrl, meta }));
  }

  return entries;
}

function titleYearFromFilename(filename) {
  const raw = String(filename || '').replace(/\.(mkv|mp4|avi|mov|webm)$/i, '');
  const ym = /(?:^|[.\s(_-])((?:19|20)\d{2})(?:$|[.\s)_-])/.exec(raw);
  const year = ym ? parseInt(ym[1], 10) : null;
  let head = ym ? raw.slice(0, ym.index) : raw;
  head = head.replace(/[._]+/g, ' ').replace(/\s*[\[(].*$/, '').trim();
  return { title: head || '4kHdHub', year };
}

function buildEntry({ filename, sourceExt = '', serverLabel, url, res, size, runtime, referer, meta }) {
  const mb = parseSizeMB(size);
  let urlPath = '';
  try { urlPath = decodeURIComponent(new URL(url).pathname); } catch { /* ignore */ }
  const hay = `${filename} ${urlPath}`.toLowerCase();
  const langs = [];
  if (/\b(?:english|eng)\b/.test(hay)) langs.push('English');
  if (/\bhindi\b/.test(hay)) langs.push('Hindi');
  if (/\btamil\b/.test(hay)) langs.push('Tamil');
  if (/\btelugu\b/.test(hay)) langs.push('Telugu');
  if (/\bkannada\b/.test(hay)) langs.push('Kannada');
  if (/\bmalayalam\b/.test(hay)) langs.push('Malayalam');
  if (/\bbengali|bangla\b/.test(hay)) langs.push('Bengali');
  if (/\bmarathi\b/.test(hay)) langs.push('Marathi');
  if (/\bpunjabi\b/.test(hay)) langs.push('Punjabi');
  if (/\bjapanese|jpn\b/.test(hay)) langs.push('Japanese');
  if (/\bkorean|kor\b/.test(hay)) langs.push('Korean');
  if (/\bspanish|spa\b/.test(hay)) langs.push('Spanish');
  if (/\bfrench|fre\b/.test(hay)) langs.push('French');
  if (/\bgerman|ger\b/.test(hay)) langs.push('German');

  let langDisplay = '';
  if (langs.length === 1) langDisplay = langs[0];
  else if (langs.length === 2) langDisplay = 'Dual Audio';
  else if (langs.length >= 3) langDisplay = 'Multi Audio';
  else if (/\bmulti\s*(?:audio)?\b/.test(hay)) langDisplay = 'Multi Audio';
  else if (/\bdual\b/.test(hay)) langDisplay = 'Dual Audio';

  const specs = [];
  if (/\bremux\b/.test(hay)) specs.push('REMUX');
  else if (/\bblu[-\s]?ray|bdrip\b/.test(hay)) specs.push('Blu-ray');
  else if (/\bweb[-\s]?rip\b/.test(hay)) specs.push('WEB-Rip');
  else specs.push('WEB-DL');
  if (/\bimax\b/.test(hay)) specs.push('IMAX');
  if (/\b10\s*bit\b/.test(hay)) specs.push('10Bit');
  if (/\b(?:dv|dovi|dolby[\s._-]*vision)\b/.test(hay)) specs.push('DV');
  if (/\bhdr10(?:\+|p)\b/i.test(hay)) specs.push('HDR10+');
  else if (/\bhdr10\b/i.test(hay)) specs.push('HDR10');
  else if (/\bhdr\b/i.test(hay)) specs.push('HDR');
  else if (/\bsdr\b/i.test(hay)) specs.push('SDR');
  let videoCodec = '';
  if (/\bav1\b/i.test(hay)) videoCodec = 'AV1';
  else if (/\bvc[-\s]?1\b/i.test(hay)) videoCodec = 'VC-1';
  else if (/\b(?:hevc|x265|h\.?265|265)\b/.test(hay) || res === '2160P') videoCodec = 'H.265';
  else if (/\b(?:avc|x264|h\.?264)\b/.test(hay)) videoCodec = 'H.264';
  if (videoCodec) specs.push(videoCodec);

  // Audio codecs (matching Eclipsia detail extraction)
  if (/\btruehd[\s._-]*7[\s._-]*1\b/.test(hay)) specs.push('TrueHD 7.1');
  else if (/\btruehd[\s._-]*5[\s._-]*1\b/.test(hay)) specs.push('TrueHD 5.1');
  else if (/\btruehd\b/.test(hay)) specs.push('TrueHD');
  else if (/\b(?:ddp|dd\+|e-?ac-?3)[\s._-]*5[\s._-]*1\b/.test(hay)) specs.push('DDP 5.1');
  else if (/\b(?:ddp|dd\+|e-?ac-?3)\b/.test(hay)) specs.push('DDP');
  else if (/\b(?:dd|ac-?3)[\s._-]*5[\s._-]*1\b/.test(hay)) specs.push('DD 5.1');
  else if (/\bdts[\s._-]*hd[\s._-]*ma\b/.test(hay)) specs.push('DTS-HD MA');
  else if (/\bdts\b/.test(hay)) specs.push('DTS');
  else if (/\baac[\s._-]*7[\s._-]*1\b/.test(hay)) specs.push('AAC 7.1');
  else if (/\baac[\s._-]*5[\s._-]*1\b/.test(hay)) specs.push('AAC 5.1');
  else if (/\baac\b/.test(hay)) specs.push('AAC');
  if (/\batmos\b/.test(hay)) specs.push('Atmos');

  const br = bitrate(mb, runtime);
  if (br) specs.push(br);

  const encodedUrl = url.replace(/ /g, '%20');
  const qNum = String(res || '').replace(/[^0-9]/g, '') || 'Auto';
  const fallbackMeta = titleYearFromFilename(filename);
  const titleText = (meta && meta.title) || fallbackMeta.title;
  const yearVal = (meta && meta.year) || fallbackMeta.year;
  const headLine = `\u29c9 ${titleText}${yearVal ? ` | ${yearVal} |` : ' |'}`;
  const epLine = meta && meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';
  const metaBits = [langDisplay, size, ...specs].filter(Boolean).join(' \u00b7 ');
  const srcLine = ` \u2318 4kHdHub${metaBits ? ` \u2317 ${metaBits}` : ''}${serverLabel ? ` \u2022 ${serverLabel}` : ''}`;
  const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');
  const extM = /\.(mkv|mp4|webm|avi|mov)(?:$|[?#])/i.exec(url);
  const fileExt = extM ? extM[1].toLowerCase() : (sourceExt || 'mkv');

  // Direct MKV/MP4 hosts (FSL, FSLv2, R2, CF-Workers, PixelDrain, ZipDisk) default to
  // notWebReady: false without Referer; verifyPlayableStream flips notWebReady: true if Referer is required.
  return {
    source: '4kHdHub',
    server: serverLabel,
    res,
    mb,
    codec: videoCodec,
    referer: referer || '',
    stream: {
      name: `\u25a5 ${qNum} \u25a5`,
      title: cardText,
      description: cardText,
      quality: qNum === 'Auto' ? '' : qNum,
      _src: '4kHdHub',
      _srv: serverLabel,
      _lang: langs.length ? langs.join(' / ') : langDisplay,
      _q: qNum === 'Auto' ? '' : qNum,
      url: encodedUrl,
      behaviorHints: {
        notWebReady: false,
        isBingeable: true,
        bingeGroup: `texa-4khdhub-${res}-${serverLabel}`,
        proxyHeaders: {
          request: {
            'User-Agent': PLAY_UA,
          },
        },
        ...(filename ? { filename: `${filename}.${fileExt}` } : {}),
      },
    },
  };
}

async function unwrapT3Url(t3Url, referer) {
  try {
    const r = await fetch(t3Url, {
      headers: { 'User-Agent': PLAY_UA, Referer: referer || 'https://hubcloud.mov/' },
      redirect: 'manual',
      signal: AbortSignal.timeout(1800),
    });
    const loc = r.headers && r.headers.get('location');
    try { if (r.body && r.body.cancel) await r.body.cancel(); } catch { /* ignore */ }
    if (loc && /^https?:\/\//i.test(loc)) return loc;
  } catch { /* ignore */ }
  return t3Url;
}

async function resolveHubCloud(cloudUrl, referer, res, size, runtime, meta = null) {
  const first = await fetchPageWithUrl(cloudUrl, referer, 3400);
  if (!first || !first.html) return [];
  const redM = /var\s+url\s*=\s*['"]([^'"]+)['"]/.exec(first.html) ||
    /id=["']download["'][^>]*href=["']([^"']+)["']/i.exec(first.html) ||
    /href=["']([^"']+)["'][^>]*id=["']download["']/i.exec(first.html);

  let finalPage = first;
  if (redM && redM[1]) {
    const nextUrl = absUrl(redM[1], first.url);
    let second = await fetchPageWithUrl(nextUrl, first.url, 2600);
    if (!second || !second.html) {
      await new Promise((r) => setTimeout(r, 100));
      second = await fetchPageWithUrl(nextUrl, first.url, 2000);
    }
    if (second && second.html) finalPage = second;
  }
  const entries = parseHubCloudFinalPage(finalPage.html, finalPage.url, res, size, runtime, meta);
  const t3Jobs = entries.filter((e) => e && e.stream && /\/t3dl\.php\?/i.test(e.stream.url));
  if (t3Jobs.length) {
    await Promise.all(t3Jobs.map(async (e) => {
      const direct = await unwrapT3Url(e.stream.url, finalPage.url);
      if (direct && direct !== e.stream.url) e.stream.url = direct.replace(/ /g, '%20');
    }));
  }
  return entries;
}

async function resolveHubDrive(driveUrl, referer, res, size, runtime, meta = null) {
  const page = await fetchPageWithUrl(driveUrl, referer, 2200);
  if (!page || !page.html) return [];
  if (/File not found\s*!/i.test(page.html)) return [];

  const anchors = extractAnchors(page.html, page.url);
  const hcAnchor = anchors.find((a) => /hubcloud/i.test(`${a.text} ${a.href}`));
  if (hcAnchor) {
    const hcUrl = await unwrapLink(hcAnchor.href, page.url);
    const hcEntries = await resolveHubCloud(hcUrl, page.url, res, size, runtime, meta);
    if (hcEntries.length) return hcEntries;
  }

  // Try HubDrive's native AJAX direct generator if present
  const downIdM = /id=["']down-id["'][^>]*>([^<]+)</i.exec(page.html);
  if (downIdM && downIdM[1]) {
    try {
      const origin = new URL(page.url).origin;
      const r = await fetch(`${origin}/ajax.php?ajax=download`, {
        method: 'POST',
        headers: {
          'User-Agent': pickUA(),
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: page.url,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: `id=${encodeURIComponent(downIdM[1].trim())}`,
        signal: AbortSignal.timeout(2000),
      });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        if (j && j.code === '200' && j.file && /^https?:\/\//i.test(j.file)) {
          if (!isForbidden10Gbps('HubDrive', j.file)) {
            return [buildEntry({ filename: extractFilename(page.html, page.url), serverLabel: 'HubDrive', url: j.file, res, size, runtime, referer: page.url, meta })];
          }
        }
      }
    } catch { /* ignore */ }
  }
  return [];
}

async function unwrapLink(href, referer) {
  if (/hubcloud|hubdrive/i.test(href)) return href;
  const cached = _unwrapCache.get(href);
  if (cached && Date.now() - cached.at < PAGE_CACHE_TTL) return cached.url;
  const html = await fetchText(href, referer, 2200);
  const unwrapped = unwrapRedirectorHtml(html);
  if (unwrapped) {
    if (_unwrapCache.size >= 400) _unwrapCache.delete(_unwrapCache.keys().next().value);
    _unwrapCache.set(href, { url: unwrapped, at: Date.now() });
    return unwrapped;
  }
  return href;
}

async function resolveDownloadItem(item, pageUrl, runtime, meta = null, onEntries = null) {
  const ctx = clean(item.context);
  if (/\.zip\b|\.rar\b/i.test(ctx)) return [];
  const res = qualityOf(ctx);
  const size = sizeOf(ctx);

  const hubCloudLinks = [];
  const hubDriveLinks = [];
  for (const link of item.links) {
    const hay = `${link.text} ${link.href}`;
    if (/hubcloud/i.test(hay) && !hubCloudLinks.includes(link.href)) hubCloudLinks.push(link.href);
    else if (/hubdrive/i.test(hay) && !hubDriveLinks.includes(link.href)) hubDriveLinks.push(link.href);
  }

  // Unwrap both HubCloud and HubDrive links concurrently, and start verifying HubCloud
  // entries immediately as they arrive without waiting for HubDrive resolution!
  const hcP = Promise.all(hubCloudLinks.map((u) => unwrapLink(u, pageUrl)))
    .then(async (raw) => {
      const targets = [...new Set(raw)].filter((u) => /hubcloud/i.test(u));
      if (!targets.length) return [];
      const groups = await Promise.all(targets.map((u) => resolveHubCloud(u, pageUrl, res, size, runtime, meta)));
      return groups.flat();
    });
  const hdTargetsP = Promise.all(hubDriveLinks.map((u) => unwrapLink(u, pageUrl)))
    .then((raw) => [...new Set(raw)].filter((u) => /hubdrive/i.test(u)));

  const verifyPromise = onEntries ? (entries) => onEntries(entries) : null;
  const hcResults = await hcP;
  let hcVerified = [];
  if (hcResults.length && verifyPromise) {
    hcVerified = (await verifyPromise(hcResults)) || [];
  }

  // Skip HubDrive fallback if HubCloud already verified a live stream (including PixelDrain/FSL/ZipDisk)
  // or if it had an unverified non-Workers/non-PixelDrain mirror when no verify callback was passed.
  const hasLiveHc = verifyPromise
    ? hcVerified.some((e) => e && e.server !== 'CF-Workers')
    : hcResults.some((e) => e && e.server !== 'CF-Workers' && e.server !== 'PixelDrain');
  if (hasLiveHc) {
    return hcResults;
  }

  const hdTargets = await hdTargetsP;
  if (!hdTargets.length) {
    return hcResults;
  }

  const hdResults = (await Promise.all(
    hdTargets.map((u) => resolveHubDrive(u, pageUrl, res, size, runtime, meta))
  )).flat();
  if (hdResults.length && verifyPromise) await verifyPromise(hdResults);

  return [...hcResults, ...hdResults];
}

function weightRes(res) {
  if (res === '2160P') return 4;
  if (res === '1080P') return 3;
  if (res === '720P') return 2;
  return 1;
}

function weightCodec(codec) {
  if (codec === 'VC-1') return 0;
  if (codec === 'AV1') return 1;
  return 2;
}

function isBadHeaderBytes(chunk) {
  if (!chunk || !chunk.length) return false;
  // Reject ZIP (PK\x03\x04 / PK\x05\x06), RAR (Rar!), 7z, Gzip archives disguised as media
  if (chunk.length >= 2 && chunk[0] === 0x50 && chunk[1] === 0x4b && (chunk[2] === 0x03 || chunk[2] === 0x05)) return true;
  if (chunk.length >= 4 && chunk[0] === 0x52 && chunk[1] === 0x61 && chunk[2] === 0x72 && chunk[3] === 0x21) return true;
  if (chunk.length >= 4 && chunk[0] === 0x37 && chunk[1] === 0x7a && chunk[2] === 0xbc && chunk[3] === 0xaf) return true;
  if (chunk.length >= 3 && chunk[0] === 0x1f && chunk[1] === 0x8b && chunk[2] === 0x08) return true;
  const head = Buffer.from(chunk.slice(0, 32)).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<!doc') || head.startsWith('<html') || head.startsWith('<?xml') || head.startsWith('<error') || head.startsWith('{"error');
}

const _hostPerf = new Map();
const HOST_PERF_TTL = 10 * 60 * 1000;
function hostOfUrl(u) { try { return new URL(String(u || '')).hostname.toLowerCase(); } catch { return ''; } }
function recordHostPerf(url, ok, ttfbMs = 0, kbps = 0) {
  const h = hostOfUrl(url);
  if (!h) return;
  const now = Date.now();
  let cur = _hostPerf.get(h);
  if (!cur || now - cur.ts > HOST_PERF_TTL) cur = { ok: 0, fail: 0, ewmaMs: 0, ewmaKbps: 0, ts: now };
  cur.ts = now;
  if (ok) {
    cur.ok++;
    if (ttfbMs > 0) cur.ewmaMs = cur.ewmaMs ? Math.round(cur.ewmaMs * 0.4 + ttfbMs * 0.6) : ttfbMs;
    if (kbps > 0) cur.ewmaKbps = cur.ewmaKbps ? Math.round(cur.ewmaKbps * 0.4 + kbps * 0.6) : kbps;
  } else {
    cur.fail++;
  }
  if (_hostPerf.size > 120) _hostPerf.delete(_hostPerf.keys().next().value);
  _hostPerf.set(h, cur);
}
function hostPenalty(entry) {
  const h = hostOfUrl(entry && entry.stream && entry.stream.url);
  const st = h ? _hostPerf.get(h) : null;
  if (st && Date.now() - st.ts <= HOST_PERF_TTL) {
    if (st.fail >= 2 && st.ok === 0) return 3;
    if (st.ewmaKbps > 0 && st.ewmaKbps < 150) return 2; // < 150 KB/s severely throttled mirror
  }
  if (entry && entry._kbps > 0 && entry._kbps < 150) return 2;
  return 0;
}
function streamableTier(entry) {
  const mb = (entry && entry.mb) || 0;
  const res = entry && entry.res;
  if (!mb) return 1;
  if (res === '2160P') return mb <= 38000 ? 2 : (mb <= 50000 ? 1 : 0);
  if (res === '1080P') return mb <= 24000 ? 2 : 1;
  return 2;
}

async function probeRange(url, headers, timeoutMs = 2400) {
  const t0 = Date.now();
  const res = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const ttfbMs = Date.now() - t0;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (res.status !== 200 && res.status !== 206) {
    let quotaDead = false;
    if (res.status === 403 && isWorkersUrl(url)) {
      try {
        const errTxt = await res.text();
        if (/quota|not found|expired/i.test(errTxt)) quotaDead = true;
      } catch { /* ignore */ }
    } else {
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch { /* ignore */ }
    }
    recordHostPerf(url, false, ttfbMs, 0);
    return { ok: false, status: res.status, badBody: false, quotaDead, ttfbMs, kbps: 0 };
  }
  if (/text\/|html|json|xml|zip|rar|7z|x-tar|gzip|bittorrent/i.test(ct)) {
    try { if (res.body && res.body.cancel) await res.body.cancel(); } catch { /* ignore */ }
    recordHostPerf(url, false, ttfbMs, 0);
    return { ok: false, status: res.status, badBody: true, ttfbMs, kbps: 0 };
  }
  // Peek initial bytes (up to ~192KB / 650ms burst) to reject disguised HTML/ZIP & measure speed
  let kbps = 0;
  try {
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (reader) {
      let bytes = 0;
      const tRead = Date.now();
      const first = await reader.read();
      if (first && first.value) {
        if (isBadHeaderBytes(first.value)) {
          try { await reader.cancel(); } catch { /* ignore */ }
          recordHostPerf(url, false, ttfbMs, 0);
          return { ok: false, status: res.status, badBody: true, ttfbMs, kbps: 0 };
        }
        bytes += first.value.length;
      }
      while (!first.done && bytes < 196608 && Date.now() - tRead < 650 && Date.now() - t0 < timeoutMs - 150) {
        const next = await reader.read();
        if (next.done || !next.value) break;
        bytes += next.value.length;
      }
      try { await reader.cancel(); } catch { /* ignore */ }
      const dtSec = Math.max(0.05, (Date.now() - tRead) / 1000);
      if (bytes >= 65536) kbps = Math.round((bytes / 1024) / dtSec);
    }
  } catch { /* ignore peek read errors if status/ct already valid */ }
  recordHostPerf(url, true, ttfbMs, kbps);
  return { ok: true, status: res.status, badBody: false, ttfbMs, kbps };
}

function isWorkersUrl(url) {
  return /\.workers\.dev(?:$|[/?#])/i.test(String(url || ''));
}

async function verifyPlayableStream(entry, timeoutMs = 1800) {
  const stream = entry && entry.stream ? entry.stream : entry;
  const referer = (entry && entry.referer) || '';
  const workers = isWorkersUrl(stream.url);
  const probeWithHeaders = async (targetUrl, extraHeaders, capMs = timeoutMs) => {
    const openHdrs = { 'User-Agent': PLAY_UA, Range: 'bytes=0-', ...extraHeaders };
    return probeRange(targetUrl, openHdrs, workers ? Math.min(capMs, 2200) : capMs);
  };

  try {
    if (workers && referer) {
      let originRef = 'https://gamerxyt.com/';
      try { originRef = new URL(referer).origin + '/'; } catch {}
      const rFullRef = await probeWithHeaders(stream.url, { Referer: referer }, Math.min(timeoutMs, 2000));
      if (rFullRef.ok) {
        if (entry && typeof entry === 'object') { entry._ttfbMs = rFullRef.ttfbMs || 0; entry._kbps = rFullRef.kbps || 0; }
        if (stream.behaviorHints) {
          stream.behaviorHints.notWebReady = true;
          if (!stream.behaviorHints.proxyHeaders) stream.behaviorHints.proxyHeaders = { request: { 'User-Agent': PLAY_UA } };
          if (!stream.behaviorHints.proxyHeaders.request) stream.behaviorHints.proxyHeaders.request = { 'User-Agent': PLAY_UA };
          stream.behaviorHints.proxyHeaders.request.Referer = referer;
        }
        return true;
      }
      if (rFullRef.quotaDead) return false;
      if (originRef !== referer) {
        const rOrig = await probeWithHeaders(stream.url, { Referer: originRef }, Math.min(timeoutMs, 1600));
        if (rOrig.ok) {
          if (entry && typeof entry === 'object') { entry._ttfbMs = rOrig.ttfbMs || 0; entry._kbps = rOrig.kbps || 0; }
          if (stream.behaviorHints) {
            stream.behaviorHints.notWebReady = true;
            if (!stream.behaviorHints.proxyHeaders) stream.behaviorHints.proxyHeaders = { request: { 'User-Agent': PLAY_UA } };
            if (!stream.behaviorHints.proxyHeaders.request) stream.behaviorHints.proxyHeaders.request = { 'User-Agent': PLAY_UA };
            stream.behaviorHints.proxyHeaders.request.Referer = originRef;
          }
          return true;
        }
        if (rOrig.quotaDead) return false;
      }
    }
    const r1 = await probeWithHeaders(stream.url, {});
    if (r1.ok) {
      if (entry && typeof entry === 'object') { entry._ttfbMs = r1.ttfbMs || 0; entry._kbps = r1.kbps || 0; }
      return true;
    }
    if (workers && (r1.status === 403 || r1.status === 429 || r1.status >= 500)) {
      let originRef = 'https://gamerxyt.com/';
      try { if (referer) originRef = new URL(referer).origin + '/'; } catch {}
      const rOriginRef = await probeWithHeaders(stream.url, { Referer: originRef }, Math.min(timeoutMs, 1800));
      if (rOriginRef.ok) {
        if (entry && typeof entry === 'object') { entry._ttfbMs = rOriginRef.ttfbMs || 0; entry._kbps = rOriginRef.kbps || 0; }
        if (stream.behaviorHints) {
          stream.behaviorHints.notWebReady = true;
          if (!stream.behaviorHints.proxyHeaders) stream.behaviorHints.proxyHeaders = { request: { 'User-Agent': PLAY_UA } };
          if (!stream.behaviorHints.proxyHeaders.request) stream.behaviorHints.proxyHeaders.request = { 'User-Agent': PLAY_UA };
          stream.behaviorHints.proxyHeaders.request.Referer = originRef;
        }
        return true;
      }
      if (rOriginRef.quotaDead || r1.quotaDead) return false;
      await new Promise((r) => setTimeout(r, 350));
      const r1Retry = await probeWithHeaders(stream.url, {}, Math.min(timeoutMs, 1600));
      if (r1Retry.ok) {
        if (entry && typeof entry === 'object') { entry._ttfbMs = r1Retry.ttfbMs || 0; entry._kbps = r1Retry.kbps || 0; }
        return true;
      }
      // BeamUp datacenter IP 429 on workers.dev while not quotaDead -> keep user-playable stream
      if ((r1.status === 429 || r1Retry.status === 429) && !r1.quotaDead && !r1Retry.quotaDead) {
        return true;
      }
    }
    const pxlM = /^https:\/\/pixeldrain\.(dev|com)(\/api\/file\/[A-Za-z0-9_-]+(?:\?download)?)$/i.exec(stream.url);
    if (pxlM) {
      const altUrl = `https://pixeldrain.${pxlM[1].toLowerCase() === 'dev' ? 'com' : 'dev'}${pxlM[2]}`;
      const rAlt = await probeWithHeaders(altUrl, {}, Math.min(timeoutMs, 1500));
      if (rAlt.ok) {
        stream.url = altUrl;
        if (entry && typeof entry === 'object') { entry._ttfbMs = rAlt.ttfbMs || 0; entry._kbps = rAlt.kbps || 0; }
        return true;
      }
    }
    if (!workers && (r1.status === 401 || r1.status === 403) && referer) {
      const r2 = await probeWithHeaders(stream.url, { Referer: referer }, Math.min(timeoutMs, 1500));
      if (r2.ok) {
        if (entry && typeof entry === 'object') { entry._ttfbMs = r2.ttfbMs || 0; entry._kbps = r2.kbps || 0; }
        if (stream.behaviorHints) {
          stream.behaviorHints.notWebReady = true;
          if (!stream.behaviorHints.proxyHeaders) stream.behaviorHints.proxyHeaders = { request: { 'User-Agent': PLAY_UA } };
          if (!stream.behaviorHints.proxyHeaders.request) stream.behaviorHints.proxyHeaders.request = { 'User-Agent': PLAY_UA };
          stream.behaviorHints.proxyHeaders.request.Referer = referer;
        }
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function get4kHdHubStreams(meta, deadlineMs = Date.now() + 7200) {
  const sCacheKey = `${meta.isSeries ? `tv:${meta.season}:${meta.episode}` : 'mv'}|${meta.imdbId || meta.tmdbId || meta.title}`;
  const sCached = _khStreamCache.get(sCacheKey);
  if (sCached && Date.now() - sCached.at < KH_STREAM_TTL && sCached.streams.length) {
    return sCached.streams;
  }

  for (const baseUrl of BASE_URLS) {
    const leftFind = deadlineMs - Date.now();
    if (leftFind < 900) break;
    const findDeadline = Math.min(deadlineMs - 2200, Date.now() + 3800);
    const pageUrl = await findPageUrl(meta, baseUrl, Math.max(Date.now() + 900, findDeadline));
    if (!pageUrl) continue;
    const leftHtml = deadlineMs - Date.now();
    if (leftHtml < 800) break;
    const html = await fetchPageHtmlCached(pageUrl, `${baseUrl}/`, Math.min(3200, leftHtml - 500));
    if (!html) continue;

    const items = extractDownloadItems(html, meta, pageUrl);
    if (!items.length) continue;

    // Prioritize 2160p/1080p/720p over 480p and stream-friendly sizes (<=38GB 4K / <=22GB 1080p) ahead of 60-82GB remuxes before slicing/resolving
    const itemMb = (ctx) => {
      const m = /(\d+(?:\.\d+)?)\s*(GB|MB)\b/i.exec(String(ctx || ''));
      if (!m) return 0;
      const v = parseFloat(m[1]);
      return m[2].toUpperCase() === 'GB' ? v * 1024 : v;
    };
    const itemTier = (ctx, q) => {
      const mb = itemMb(ctx);
      if (!mb) return 1;
      if (q === '2160P') return mb <= 38000 ? 2 : (mb <= 50000 ? 1 : 0);
      if (q === '1080P') return mb <= 24000 ? 2 : 1;
      return 2;
    };
    items.sort((a, b) => {
      const qa = qualityOf(a.context), qb = qualityOf(b.context);
      const rd = weightRes(qb) - weightRes(qa);
      if (rd !== 0) return rd;
      const td = itemTier(b.context, qb) - itemTier(a.context, qa);
      if (td !== 0) return td;
      const ma = /multi|dual/i.test(a.context || '') ? 1 : 0;
      const mb = /multi|dual/i.test(b.context || '') ? 1 : 0;
      return mb - ma;
    });

    // Pipeline resolve + verify per item (and per HubCloud/HubDrive sub-step!) up to softDeadline
    // so fast PixelDrain/FSL/ZipDisk links are NEVER lost if another item or HubDrive stalls.
    const softDeadline = Math.max(Date.now() + 800, deadlineMs - 250);
    const seenUrls = new Set();
    const liveEntries = [];

    const verifyBatch = async (entries) => {
      const toVerify = [];
      for (const entry of entries) {
        if (!entry || !entry.stream || !entry.stream.url) continue;
        if (isForbidden10Gbps(entry.stream.title, entry.stream.url)) continue;
        if (seenUrls.has(entry.stream.url)) continue;
        seenUrls.add(entry.stream.url);
        toVerify.push(entry);
      }
      if (!toVerify.length) return [];
      const vMs = Math.max(1400, Math.min(2800, softDeadline - Date.now() - 80));
      const passed = [];
      await Promise.all(toVerify.map(async (entry) => {
        let ok = await verifyPlayableStream(entry, vMs).catch(() => false);
        if (!ok && softDeadline - Date.now() >= 1200) {
          await new Promise((r) => setTimeout(r, 200));
          ok = await verifyPlayableStream(entry, Math.min(vMs, Math.max(800, softDeadline - Date.now() - 80))).catch(() => false);
        }
        if (ok) {
          liveEntries.push(entry);
          passed.push(entry);
        }
      }));
      return passed;
    };

    const pickedItems = items.slice(0, 8);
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
      const threshold = Math.min(pickedItems.length, Math.max(4, Math.ceil(pickedItems.length * 0.75)));
      for (const it of pickedItems) {
        resolveDownloadItem(it, pageUrl, meta.runtime, meta, verifyBatch)
          .catch(() => [])
          .finally(() => {
            doneCount++;
            if (doneCount >= pickedItems.length) return finish();
            if (!graceTimer && liveEntries.length >= 4 && doneCount >= threshold) {
              graceTimer = setTimeout(finish, Math.min(450, Math.max(50, softDeadline - Date.now())));
            }
          });
      }
    });

    if (!liveEntries.length) continue;

function audioSortWeight(entry) {
  const t = String((entry && entry.stream && entry.stream.title) || '');
  if (/Multi Audio|Dual Audio/i.test(t)) return 2;
  if (/English/i.test(t)) return 1;
  return 0;
}

    // Sort highest resolution -> dead-host penalty -> stream-friendly bitrate ahead of 60-82GB remuxes -> non-CF-Workers -> soft speed penalty -> multi/dual audio -> H.264/H.265 -> fastest mirror -> largest within tier
    liveEntries.sort((a, b) => {
      const rd = weightRes(b.res) - weightRes(a.res);
      if (rd !== 0) return rd;
      const deadA = hostPenalty(a) >= 3 ? 1 : 0;
      const deadB = hostPenalty(b) >= 3 ? 1 : 0;
      if (deadA !== deadB) return deadA - deadB;
      const relA = a.server === 'CF-Workers' ? 0 : 1;
      const relB = b.server === 'CF-Workers' ? 0 : 1;
      if (relB !== relA) return relB - relA;
      const stDiff = streamableTier(b) - streamableTier(a);
      if (stDiff !== 0) return stDiff;
      const penDiff = hostPenalty(a) - hostPenalty(b);
      if (penDiff !== 0) return penDiff;
      const audDiff = audioSortWeight(b) - audioSortWeight(a);
      if (audDiff !== 0) return audDiff;
      const cd = weightCodec(b.codec) - weightCodec(a.codec);
      if (cd !== 0) return cd;
      const kDiff = (b._kbps || 0) - (a._kbps || 0);
      if (Math.abs(kDiff) >= 1200) return kDiff;
      return (b.mb || 0) - (a.mb || 0);
    });

    const outStreams = liveEntries.map((c) => c.stream);
    if (_khStreamCache.size >= 80) _khStreamCache.delete(_khStreamCache.keys().next().value);
    _khStreamCache.set(sCacheKey, { at: Date.now(), streams: outStreams });
    return outStreams;
  }
  return [];
}

module.exports = {
  get4kHdHubStreams,
  isForbidden10Gbps,
  parseHubCloudFinalPage,
  unwrapRedirectorHtml,
  extractDownloadItems,
  classifyServerHost,
  isBadHeaderBytes,
  verifyPlayableStream,
  matchesSeasonText,
  pickBestCard,
  weightCodec,
  streamableTier,
  hostPenalty,
};
