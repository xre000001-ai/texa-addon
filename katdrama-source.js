'use strict';

const { resolveHubCloud, parseHubCloudFinalPage, isForbidden10Gbps, verifyPlayableStream, PLAY_UA } = require('./4khdhub-source');

const BASE_URL = (process.env.KATDRAMA_BASE || 'https://katdrama.org').replace(/\/+$/, '');
const UA = PLAY_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const _streamCache = new Map();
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

function cleanTitle(raw) {
  let s = stripTags(raw);
  s = s.replace(/\s*[\(\[]\s*(?:19|20)\d{2}\s*[\)\]][\s\S]*$/i, '');
  s = s.replace(/\s*[\(\[]?\s*(?:Season\s*\d+|S\d{1,2})\b[\s\S]*$/i, '');
  s = s.replace(/\s*\(?(?:Korean|Japanese|Chinese|Thai)\s+(?:Drama|Movie|Series)[\s\S]*$/i, '');
  s = s.replace(/\s+(?:Hindi\s*Dubbed|Dual\s*Audio|480p|720p|1080p|2160p|WEB-?DL|Download)\b[\s\S]*$/i, '');
  return s.replace(/[\s:\-–—]+$/, '').trim();
}

function normTitle(s) {
  return decodeHtml(String(s || ''))
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]/g, '');
}

function extractSeasonNum(s) {
  const m = /\b(?:season|s)\s*0*(\d{1,2})\b/i.exec(String(s || ''));
  return m ? Number(m[1]) : 0;
}

function extractYear(s) {
  const m = /\b((?:19|20)\d{2})\b/.exec(String(s || ''));
  return m ? Number(m[1]) : 0;
}

function scoreTitleMatch(rawTitle, meta) {
  const a = normTitle(cleanTitle(rawTitle));
  const targets = [meta.title, meta.originalTitle].filter(Boolean).map(normTitle).filter(Boolean);
  if (!a || !targets.length) return 0;

  let sc = 0;
  for (const b of targets) {
    if (a === b) { sc = 100; break; }
    if (a.includes(b) || b.includes(a)) {
      const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
      if (ratio >= 0.7) sc = Math.max(sc, Math.round(ratio * 85));
    }
  }
  if (!sc) return 0;

  const wy = Number(meta.year) || 0;
  const py = extractYear(rawTitle);
  if (wy && py && Math.abs(wy - py) > 2) return 0;
  if (wy && py && wy === py) sc += 10;

  if (meta.isSeries) {
    const ps = extractSeasonNum(rawTitle);
    const ws = Number(meta.season || 1);
    if (ps && ps !== ws) return 0;
    if (ps === ws) sc += 15;
  }
  return sc;
}

function parseQualityRes(text) {
  const m = /(2160|1080|720|480)\s*[pP]?\b/.exec(String(text || ''));
  if (m) return `${m[1]}P`;
  return /\b4k\b/i.test(String(text || '')) ? '2160P' : '720P';
}

function parseSizeStr(text) {
  const m = /(\d+(?:\.\d+)?\s*(?:GB|MB))\b/i.exec(String(text || ''));
  return m ? m[1].replace(/\s+/g, ' ').toUpperCase() : '';
}

function extractLangs(text) {
  const map = [
    [/\bhindi\b/i, 'Hindi'], [/\benglish|eng\b/i, 'English'], [/\bkorean\b/i, 'Korean'],
    [/\bjapanese\b/i, 'Japanese'], [/\bchinese|mandarin\b/i, 'Chinese'],
    [/\btamil\b/i, 'Tamil'], [/\btelugu\b/i, 'Telugu'], [/\bthai\b/i, 'Thai'],
  ];
  const out = [];
  for (const [re, name] of map) if (re.test(text) && !out.includes(name)) out.push(name);
  return out;
}

async function fetchHttp(url, referer = `${BASE_URL}/`, timeoutMs = 4500) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: referer },
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(1200, timeoutMs)),
  });
  return { status: res.status, ok: res.ok, url: res.url || url, text: await res.text() };
}

async function searchKatDrama(meta, deadlineMs) {
  const queries = [meta.title, meta.originalTitle].filter((x, i, a) => x && a.indexOf(x) === i);
  const candidates = [];
  const resArr = await Promise.all(queries.map(async (q) => {
    const api = `${BASE_URL}/wp-json/wp/v2/posts?search=${encodeURIComponent(q)}&per_page=10&_fields=id,link,title`;
    const r = await fetchHttp(api, `${BASE_URL}/`, Math.min(3500, deadlineMs - Date.now())).catch(() => null);
    if (!r || !r.ok) return [];
    try { const arr = JSON.parse(r.text); return Array.isArray(arr) ? arr : []; } catch { return []; }
  }));
  for (const arr of resArr) {
    for (const item of arr) {
      if (!item || !item.link || !item.title || !item.title.rendered) continue;
      const sc = scoreTitleMatch(item.title.rendered, meta);
      if (sc >= 75) candidates.push({ url: item.link, title: stripTags(item.title.rendered), score: sc });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] || null;
}

function extractPostLinkPages(html, postUrl) {
  const out = [];
  const seen = new Set();
  for (const m of String(html || '').matchAll(/<a\b[^>]*href=["'](https?:\/\/(?:kdlinks\.[^"']+|dhlinks\d*\.blogspot\.com\/[^"']+|hubcloud\.[^"']+))["'][^>]*>([\s\S]{0,160}?)<\/a>/gi)) {
    const href = decodeHtml(m[1]);
    if (seen.has(href)) continue;
    seen.add(href);
    const start = Math.max(0, m.index - 220);
    const ctx = stripTags(html.slice(start, m.index + m[0].length + 60));
    out.push({ href, label: stripTags(m[2]), ctx, res: parseQualityRes(`${m[2]} ${ctx}`), size: parseSizeStr(ctx) });
  }
  return out;
}

function extractHubCloudTargetsFromPage(html, pageUrl, fallbackRes, fallbackSize, meta) {
  const targets = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["'](https?:\/\/hubcloud\.[^"']+)["'][^>]*>([\s\S]{0,160}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const href = decodeHtml(m[1]).replace(/https?:\/\/hubcloud\.(?:lol|ink|dad|art|one|foo|top)\//i, 'https://hubcloud.mov/');
    if (seen.has(href)) continue;
    seen.add(href);
    const ctx = stripTags(html.slice(Math.max(0, m.index - 220), m.index + m[0].length + 80));
    targets.push({
      href,
      ctx: `${m[2]} ${ctx}`,
      res: parseQualityRes(`${m[2]} ${ctx}`) || fallbackRes,
      size: parseSizeStr(ctx) || fallbackSize,
      referer: pageUrl,
    });
  }
  if (meta && meta.isSeries && targets.length > 1) {
    const ep = Number(meta.episode || 1);
    const epRe = new RegExp(`\\b(?:E|EP|Episode)\\s*0*${ep}\\b`, 'i');
    const epHits = targets.filter((t) => epRe.test(t.ctx));
    if (epHits.length) return epHits.slice(0, 4);
  }
  return targets.sort((a, b) => parseInt(b.res, 10) - parseInt(a.res, 10)).slice(0, 4);
}

async function getKatDramaStreams(meta, deadlineMs = Date.now() + 9200) {
  if (!meta || !meta.title) return [];
  const ck = `${meta.isSeries ? `tv:${meta.season}:${meta.episode}` : 'mv'}|${meta.imdbId || meta.tmdbId || meta.title}`;
  const hit = _streamCache.get(ck);
  if (hit && Date.now() - hit.at < STREAM_TTL) return hit.streams;

  const post = await searchKatDrama(meta, deadlineMs);
  if (!post) return [];

  const postRes = await fetchHttp(post.url, `${BASE_URL}/`, Math.min(3200, deadlineMs - Date.now())).catch(() => null);
  if (!postRes || !postRes.ok) return [];

  const linkPages = extractPostLinkPages(postRes.text, postRes.url);
  if (!linkPages.length) return [];

  // Prioritize highest quality link pages
  linkPages.sort((a, b) => parseInt(b.res, 10) - parseInt(a.res, 10));

  const hcTargets = [];
  await Promise.all(linkPages.slice(0, 4).map(async (lp) => {
    if (/hubcloud\./i.test(lp.href)) {
      hcTargets.push({ href: lp.href, ctx: lp.ctx, res: lp.res, size: lp.size, referer: postRes.url });
      return;
    }
    const r = await fetchHttp(lp.href, postRes.url, Math.min(3200, deadlineMs - Date.now())).catch(() => null);
    if (!r || !r.ok) return;
    for (const t of extractHubCloudTargetsFromPage(r.text, r.url, lp.res, lp.size, meta)) {
      hcTargets.push(t);
    }
  }));

  if (!hcTargets.length) return [];

  const uniqTargets = [];
  const seenHc = new Set();
  for (const t of hcTargets.sort((a, b) => parseInt(b.res, 10) - parseInt(a.res, 10))) {
    if (seenHc.has(t.href)) continue;
    seenHc.add(t.href);
    uniqTargets.push(t);
    if (uniqTargets.length >= 4) break;
  }

  const rawEntries = (await Promise.all(
    uniqTargets.map(async (t) => {
      const ents = await resolveHubCloud(t.href, t.referer, t.res, t.size, meta.runtime, meta).catch(() => []);
      if (ents.length) return ents;
      const r = await fetchHttp(t.href, t.referer, 2800).catch(() => null);
      const gm = r && r.ok ? /href=["'](https?:\/\/gamerxyt\.com\/hubcloud\.php[^"']+)["']/i.exec(r.text) : null;
      if (!gm) return [];
      const gr = await fetchHttp(decodeHtml(gm[1]), r.url, 2800).catch(() => null);
      if (!gr || !gr.ok) return [];
      return parseHubCloudFinalPage(gr.text, gr.url, t.res, t.size, meta.runtime, meta);
    })
  )).flat();

  const seenUrls = new Set();
  const candidates = [];
  for (const entry of rawEntries) {
    if (!entry || !entry.stream || !entry.stream.url) continue;
    if (isForbidden10Gbps(entry.stream.title, entry.stream.url)) continue;
    if (seenUrls.has(entry.stream.url)) continue;
    seenUrls.add(entry.stream.url);
    // Re-brand clean KatDrama label while preserving quality/size/server
    const langs = extractLangs(`${post.title} ${entry.stream._lang || ''}`);
    const langDisplay = langs.length > 2 ? 'Multi Audio' : (langs.length === 2 ? 'Dual Audio' : (langs[0] || entry.stream._lang || 'Original'));
    const qStr = entry.stream._q || String(parseInt(entry.res || '720', 10));
    const yrTx = meta.year ? ` | ${meta.year} |` : '';
    const epLine = meta.isSeries ? `\n \u23e3 S${meta.season}E${meta.episode}` : '';
    const szMatch = /\b(\d+(?:\.\d+)?\s*(?:GB|MB))\b/i.exec(entry.stream.title || '');
    const detail = [langDisplay, szMatch ? szMatch[1] : ''].filter(Boolean).join(' \u00b7 ') + (entry.server ? ` \u2022 ${entry.server}` : '');
    const txt = `\u29c9 ${meta.title}${yrTx}${epLine}\n \u2318 KatDrama \u2317 ${detail}`;
    entry.stream._src = 'KatDrama';
    entry.stream.title = txt;
    entry.stream.description = txt;
    entry.stream.behaviorHints.bingeGroup = `texa-katdrama-${qStr}-${entry.server}`;
    candidates.push(entry);
  }
  if (!candidates.length) return [];

  const vLeft = Math.max(1200, Math.min(2500, deadlineMs - Date.now() - 150));
  const verified = [];
  await Promise.all(candidates.slice(0, 8).map(async (entry) => {
    const ok = await verifyPlayableStream(entry, vLeft).catch(() => false);
    if (ok) verified.push(entry);
  }));

  verified.sort((a, b) => (parseInt(b.res || '0', 10) - parseInt(a.res || '0', 10)) || ((b.mb || 0) - (a.mb || 0)));
  const out = verified.map((e) => e.stream);
  if (out.length) {
    if (_streamCache.size >= 80) _streamCache.delete(_streamCache.keys().next().value);
    _streamCache.set(ck, { at: Date.now(), streams: out });
  }
  return out;
}

module.exports = {
  BASE_URL,
  getKatDramaStreams,
  cleanTitle,
  scoreTitleMatch,
  extractPostLinkPages,
  extractHubCloudTargetsFromPage,
};
