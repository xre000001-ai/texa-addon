'use strict';

const fojikPool = require('./fojik-pool');
const { isForbidden10Gbps, verifyPlayableStream } = require('./4khdhub-source');

const BASE_URL = (process.env.FOJIK_BASE || 'https://fojik.site').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const _streamCache = new Map();
const _cfHosts = new Set(['fojik.site', 'search.technews24.site']);
const STREAM_TTL = 10 * 60 * 1000;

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

function stripTags(html) {
  return decodeHtml(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function getAttr(src, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(src);
  return m ? decodeHtml(m[1] || m[2] || '') : null;
}

function normTitle(t) {
  return decodeHtml(String(t || ''))
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]/g, '');
}

function cleanMovieTitle(raw) {
  return String(raw || '')
    .split(/ \| | WEB-DL| WEBRip| HDRip| BluRay| Blu-ray| HDTVRip/i)[0]
    .trim()
    .replace(/[\s:\-]+$/, '');
}

function parseQualityNum(text) {
  const m = /(2160|1440|1080|720|480)\s*[pP]?\b/.exec(String(text || ''));
  if (m) return Number(m[1]);
  return /\b4k\b/i.test(String(text || '')) ? 2160 : 720;
}

function parseSizeMb(text) {
  const m = /(\d+(?:\.\d+)?)\s*(gb|mb)\b/i.exec(String(text || ''));
  if (!m) return 0;
  const v = parseFloat(m[1]);
  return m[2].toUpperCase() === 'GB' ? Math.round(v * 1024) : Math.round(v);
}

function formatSize(mb) {
  if (!mb || mb <= 0) return '';
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

function parseSearchResults(html) {
  const out = [];
  const seen = new Set();
  for (const card of String(html || '').split(/<article\b/i).slice(1)) {
    const lm = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(card);
    const href = lm ? decodeHtml(lm[1]) : '';
    if (!href.startsWith(`${BASE_URL}/`) || !href.includes('/movie/') || seen.has(href)) continue;
    seen.add(href);
    const imgM = /<img\b[^>]*>/i.exec(card);
    let title = (imgM && getAttr(imgM[0], 'alt')) || '';
    if (!title) {
      const hm = /<h[23]\b[^>]*>([\s\S]*?)<\/h[23]>/i.exec(card);
      title = hm ? stripTags(hm[1]) : '';
    }
    title = title.trim();
    if (title.length < 3 || href.includes('/tvshows/') ||
      /\bseason\s*\d|\bs\d{1,2}\s?[-:e]|\bepi(?:sode)?\s?\d|\bcomplete\b.*\bseason|web\s*series|\bkdrama\b|tv\s*\/\s*web/i.test(title)) continue;
    const ym = /\b((?:19|20)\d{2})\b/.exec(title);
    const baseTitle = cleanMovieTitle(title).split(/\s*[\(\[]?\s*(?:19|20)\d{2}\b/)[0].trim();
    out.push({ href, title, baseTitle, year: ym ? Number(ym[1]) : 0 });
  }
  return out;
}

function pickBestMatch(results, wantedTitle, wantedYear) {
  const normW = normTitle(wantedTitle);
  const wy = Number(wantedYear) || 0;
  let best = null;
  let bestScore = 0;
  for (const r of results) {
    if (!normW || normTitle(r.baseTitle) !== normW) continue;
    const diff = wy && r.year ? Math.abs(r.year - wy) : 0;
    const score = (!wy || !r.year) ? 1 : diff === 0 ? 3 : diff === 1 ? 2 : 0;
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return best;
}

function parseForms(html) {
  const forms = [];
  const fre = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let fm;
  while ((fm = fre.exec(String(html || ''))) !== null) {
    const inputs = [];
    const ire = /<input\b[^>]*>/gi;
    let im;
    while ((im = ire.exec(fm[2])) !== null) {
      const name = getAttr(im[0], 'name');
      if (name !== null) {
        inputs.push({ name, type: getAttr(im[0], 'type') || '', value: getAttr(im[0], 'value') || '' });
      }
    }
    forms.push({ action: getAttr(fm[1], 'action') || '', inputs });
  }
  return forms;
}

function resolveAction(action, baseUrl) {
  try { return new URL(action || 'https://search.technews24.site/blog.php', baseUrl).href; } catch { return action; }
}

function parseDownloadRows(html, pageUrl) {
  const seen = new Set();
  const rows = [];
  for (const form of parseForms(html)) {
    const fu = form.inputs.find((x) => x.name === 'FU')?.value ?? null;
    if (fu === null) continue;
    const fn = form.inputs.find((x) => x.name === 'FN')?.value || '';
    const action = resolveAction(form.action || 'https://search.technews24.site/blog.php', pageUrl);
    const rk = `${fu}|${action}|${fn}`;
    if (seen.has(rk)) continue;
    seen.add(rk);
    rows.push({ FU: fu, FN: fn, action });
  }
  return rows;
}

async function sendReq(method, url, headers, body, timeoutMs = 4500, preferPx = '') {
  const hdrs = { 'User-Agent': UA, ...headers };
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch {}
  const skipDirect = !host || _cfHosts.has(host) || /(?:technews24|sharelink|freethemesy|blogging|\.shop(?:\/|$)|dld\d*\.php)/i.test(url);
  if (!skipDirect) {
    try {
      const r = await fetch(url, {
        method,
        headers: hdrs,
        body: body || undefined,
        redirect: 'follow',
        signal: AbortSignal.timeout(Math.max(900, Math.min(timeoutMs, 1800))),
      });
      const text = await r.text();
      if (r.status >= 200 && r.status < 400 && !/Just a moment|cf-browser-verification|cf-chl/i.test(text.slice(0, 1200))) {
        return { text, url: r.url || url, status: r.status, px: preferPx };
      }
      if (host) _cfHosts.add(host);
    } catch {}
  }
  const pr = await fojikPool.raceFojikRequest(url, { method, headers: hdrs, body }, Math.max(1500, timeoutMs), preferPx);
  if (pr) return { text: pr.text, url: pr.url, status: pr.status, px: pr.px };
  throw new Error('fj-req-failed');
}

function postForm(url, fields, referer, timeoutMs = 4500, preferPx = '') {
  return sendReq('POST', url, {
    'Content-Type': 'application/x-www-form-urlencoded',
    Referer: referer,
    'X-Requested-With': 'XMLHttpRequest',
  }, new URLSearchParams(fields).toString(), timeoutMs, preferPx).catch(() => null);
}

function decodeBase64Path(encoded) {
  try {
    let s = String(encoded || '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    while (s.length % 4) s += '=';
    const dec = Buffer.from(s, 'base64').toString('utf8');
    return dec.startsWith('/') && dec.length > 2 ? dec : null;
  } catch { return null; }
}

function extractApiTokens(html) {
  const tm = /var\s+sss\s*=\s*'([^']+)'/.exec(html);
  if (!tm) return null;
  let apiPath = null;
  for (const m of html.matchAll(/atob\('([^']+)'\)/g)) {
    apiPath = decodeBase64Path(m[1]);
    if (apiPath) break;
  }
  if (!apiPath) {
    for (const m of html.matchAll(/['"]([A-Za-z0-9+\/=_-]{8,60})['"]/g)) {
      apiPath = decodeBase64Path(m[1]);
      if (apiPath) break;
    }
  }
  if (!apiPath) return null;
  const vm = /v:\s*['"]([0-9a-f]{12,14})['"]/.exec(html) || /['"]([0-9a-f]{12,14})['"]/.exec(html);
  return { token: tm[1], version: vm ? vm[1] : '', apiPath };
}

async function fetchDestUrl(toks, referer, timeoutMs = 4000, preferPx = '') {
  let origin = '';
  try { origin = new URL(referer).origin; } catch {}
  if (!origin) return null;
  const apiUrl = origin + toks.apiPath;
  const payload = { s: toks.token, v: toks.version };
  const r = await postForm(apiUrl, payload, referer, timeoutMs, preferPx);
  const dest = (r && r.text || '').trim();
  if (dest.startsWith('http')) return dest;
  const r2 = await sendReq('POST', apiUrl, { Referer: referer, 'Content-Type': 'application/json', Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, JSON.stringify(payload), timeoutMs, preferPx).catch(() => null);
  const dest2 = (r2 && r2.text || '').trim();
  return dest2.startsWith('http') ? dest2 : null;
}

async function resolveDest(resp, depth = 0, deadlineMs = Date.now() + 5000) {
  if (!resp || depth >= 10 || Date.now() >= deadlineMs) return null;
  const toks = extractApiTokens(resp.text);
  if (toks) return fetchDestUrl(toks, resp.url, Math.max(1200, deadlineMs - Date.now()), resp.px || '');
  const form = parseForms(resp.text).find((f) => f.inputs.some((i) => /^FU[257]?$/.test(i.name) || i.type === 'hidden'));
  if (!form || !form.action) return null;
  const fields = {};
  for (const inp of form.inputs) fields[inp.name] = inp.value;
  const next = await postForm(resolveAction(form.action, resp.url), fields, resp.url, Math.max(1200, deadlineMs - Date.now()), resp.px || '');
  return resolveDest(next, depth + 1, deadlineMs);
}

async function resolveBoabdLink(url, timeoutMs = 4000) {
  const r = await postForm(url, { clouddownload: '' }, url, timeoutMs);
  if (!r || !r.text) return null;
  const m = /URL='([^']+)'/i.exec(r.text) || /url=([^"'>\s]+)/i.exec(r.text);
  return m ? m[1] : null;
}

function isPlayableUrl(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /\.(mp4|mkv|avi|webm|mov|m4v)(\?|$)/i.test(url) || h.includes('r2.cloudflarestorage.com');
  } catch { return false; }
}

function extractLangs(text) {
  const map = [
    [/\bhindi\b/i, 'Hindi'], [/\benglish|eng\b/i, 'English'], [/\btamil\b/i, 'Tamil'],
    [/\btelugu\b/i, 'Telugu'], [/\bmalayalam\b/i, 'Malayalam'], [/\bkannada\b/i, 'Kannada'],
    [/\bbengali|bangla\b/i, 'Bengali'], [/\bpunjabi\b/i, 'Punjabi'],
  ];
  const out = [];
  for (const [re, name] of map) if (re.test(text) && !out.includes(name)) out.push(name);
  return out;
}

function collectServerTargets(html, releaseText) {
  const targets = [];
  const seen = new Set();
  for (const pm of String(html || '').matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const pTxt = stripTags(pm[1]);
    for (const am of pm[1].matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const href = getAttr(am[1], 'href') || '';
      if (!href.startsWith('http') || href.endsWith('#') || seen.has(href)) continue;
      seen.add(href);
      if (!/technews24/i.test(href)) continue;
      const srv = (stripTags(am[2]) || 'Server').replace(/\bgds\b/i, 'R2');
      if (/^1fi(?:chier)?$/i.test(srv)) continue;
      targets.push({
        href,
        serverName: srv,
        q: parseQualityNum(pTxt || releaseText),
        mb: parseSizeMb(pTxt),
        source: `${releaseText} ${pTxt}`,
      });
    }
  }
  const srvScore = (s) => (/^R2$/i.test(s) ? 2 : (/1drive|gdrive/i.test(s) ? 1 : 0));
  return targets.sort((a, b) => (b.q - a.q) || (srvScore(b.serverName) - srvScore(a.serverName)) || (b.mb - a.mb)).slice(0, 2);
}

const _linksPageCache = new Map();

async function getFojikStreams(meta, deadlineMs = Date.now() + 9800) {
  if (!meta || meta.isSeries || !meta.title) return [];
  const ck = `${meta.imdbId || meta.tmdbId || meta.title}`;
  const hit = _streamCache.get(ck);
  if (hit && Date.now() - hit.at < STREAM_TTL) return hit.streams;

  const titles = [meta.title, meta.originalTitle].filter((t, i, a) => t && a.indexOf(t) === i);
  const wy = Number(meta.year) || 0;
  let match = null;
  let stickyPx = '';

  for (const qTitle of titles) {
    const rem = deadlineMs - Date.now();
    if (rem < 2200) break;
    const sr = await fojikPool.raceFojikHtml(`${BASE_URL}/?s=${encodeURIComponent(qTitle)}`, `${BASE_URL}/`, Math.min(3600, rem - 1000));
    if (!sr || !sr.html) continue;
    stickyPx = sr.px || stickyPx;
    match = pickBestMatch(parseSearchResults(sr.html), qTitle, wy);
    if (match) break;
  }
  if (!match) return [];

  const remPost = deadlineMs - Date.now();
  if (remPost < 1800) return [];
  const postRes = await fojikPool.raceFojikHtml(match.href, `${BASE_URL}/`, Math.min(3400, remPost - 900));
  if (!postRes || !postRes.html) return [];
  stickyPx = postRes.px || stickyPx;

  const rows = parseDownloadRows(postRes.html, match.href).slice(0, 2);
  if (!rows.length) return [];

  const rowStreams = await Promise.all(rows.map(async (row) => {
    const rLeft = deadlineMs - Date.now();
    if (rLeft < 1000) return [];
    const lKey = `${match.href}|${row.FU.slice(0, 48)}`;
    let linksPageUrl = _linksPageCache.get(lKey);
    if (!linksPageUrl) {
      const r1 = await postForm(row.action, { FU: row.FU, FN: row.FN }, match.href, Math.min(3000, rLeft), stickyPx);
      linksPageUrl = await resolveDest(r1, 0, deadlineMs - 500);
      if (linksPageUrl) {
        if (_linksPageCache.size > 120) _linksPageCache.delete(_linksPageCache.keys().next().value);
        _linksPageCache.set(lKey, linksPageUrl);
      }
    }
    if (!linksPageUrl) return [];
    const lp = await sendReq('GET', linksPageUrl, { Referer: `${BASE_URL}/` }, null, Math.min(3200, deadlineMs - Date.now()), stickyPx).catch(() => null);
    if (!lp || !lp.text) return [];
    const px2 = lp.px || stickyPx;
    const targets = collectServerTargets(lp.text, `${match.title} ${row.FN}`);
    const resolved = await Promise.all(targets.map(async (t) => {
      const tLeft = deadlineMs - Date.now();
      if (tLeft < 900) return null;
      const g = await sendReq('GET', t.href, { Referer: linksPageUrl }, null, Math.min(3000, tLeft), px2).catch(() => null);
      let destUrl = await resolveDest(g, 0, deadlineMs - 600);
      if (!destUrl) return null;
      if (destUrl.includes('boabd.')) destUrl = await resolveBoabdLink(destUrl, Math.min(2500, deadlineMs - Date.now()));
      if (!destUrl || !isPlayableUrl(destUrl) || isForbidden10Gbps(t.serverName, destUrl)) return null;
      return { ...t, url: destUrl };
    }));
    return resolved.filter(Boolean);
  }));

  const rawList = [];
  const seenUrls = new Set();
  for (const arr of rowStreams) {
    for (const item of arr) {
      if (!item || seenUrls.has(item.url)) continue;
      seenUrls.add(item.url);
      rawList.push(item);
    }
  }
  if (!rawList.length) return [];

  const vLeft = Math.max(1200, Math.min(2600, deadlineMs - Date.now() - 150));
  const verified = [];
  await Promise.all(rawList.slice(0, 8).map(async (item) => {
    const langs = extractLangs(item.source);
    const langDisplay = langs.length > 2 ? 'Multi Audio' : (langs.length === 2 ? 'Dual Audio' : (langs[0] || 'Original'));
    const qStr = item.q ? String(item.q) : '720';
    const sz = formatSize(item.mb);
    const yrTx = meta.year ? ` | ${meta.year} |` : '';
    const detail = [langDisplay, sz].filter(Boolean).join(' \u00b7 ') + (item.serverName ? ` \u2022 ${item.serverName}` : '');
    const title = `\u29c9 ${meta.title}${yrTx}\n \u2318 Fojik \u2317 ${detail}`;
    const card = {
      name: `\u25a5 ${qStr} \u25a5`,
      title,
      description: title,
      url: item.url,
      _src: 'Fojik',
      _srv: item.serverName,
      _lang: langs.join(' / ') || langDisplay,
      _q: qStr,
      behaviorHints: {
        notWebReady: false,
        isBingeable: true,
        bingeGroup: `texa-fojik-${qStr}-${item.serverName}`,
        proxyHeaders: { request: { 'User-Agent': UA, Referer: `${BASE_URL}/` } },
      },
    };
    const ok = await verifyPlayableStream({ stream: card, mb: item.mb, referer: `${BASE_URL}/` }, vLeft).catch(() => false);
    if (ok) verified.push({ item, card });
  }));

  verified.sort((a, b) => (b.item.q - a.item.q) || (b.item.mb - a.item.mb));
  const out = verified.map((x) => x.card);
  if (out.length) {
    if (_streamCache.size >= 80) _streamCache.delete(_streamCache.keys().next().value);
    _streamCache.set(ck, { at: Date.now(), streams: out });
  }
  return out;
}

module.exports = {
  BASE_URL,
  getFojikStreams,
  parseSearchResults,
  pickBestMatch,
  parseDownloadRows,
  extractApiTokens,
};
