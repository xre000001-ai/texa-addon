'use strict';

const { isForbidden10Gbps, verifyPlayableStream, PLAY_UA } = require('./4khdhub-source');

const BASES = ['https://moviedokan.vip', 'https://moviedokan.net'];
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
  // Strip everything starting from "(2010)" or " 2010 Full Movie..." or "[Hindi...]" or "S01..." or "480p/720p/1080p"
  s = s.replace(/\s*[\(\[]\s*(?:19|20)\d{2}\s*[\)\]][\s\S]*$/i, '');
  s = s.replace(/\s+(?:19|20)\d{2}\s+(?:Full|Dual|Hindi|English|WEB|Blu|HD|480p|720p|1080p|2160p|4K|S\d+)[\s\S]*$/i, '');
  s = s.replace(/\s+(?:19|20)\d{2}$/i, '');
  s = s.replace(/\s+(?:Season\s*\d+|S\d{1,2})\b[\s\S]*$/i, '');
  s = s.replace(/\s*[\[\(](?:Hindi|Dual|English|Tamil|Telugu|Bangla|Bengali|Korean)[\s\S]*$/i, '');
  s = s.replace(/\s+(?:Full\s*Movie|Download|Dual\s*Audio|WEB-?DL|BluRay|HDRip)\b[\s\S]*$/i, '');
  return s.replace(/[\s:\-–—]+$/, '').trim();
}

function normTitle(s) {
  return decodeHtml(String(s || ''))
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]/g, '');
}

function extractYear(s) {
  const m = /\b((?:19|20)\d{2})\b/.exec(String(s || ''));
  return m ? Number(m[1]) : 0;
}

function extractSeasonNum(s) {
  const m = /\b(?:season|s)\s*0*(\d{1,2})\b/i.exec(String(s || ''));
  return m ? Number(m[1]) : 0;
}

function scoreTitleMatch(rawTitle, meta) {
  const cleaned = cleanTitle(rawTitle);
  const a = normTitle(cleaned);
  const targets = [meta.title, meta.originalTitle].filter(Boolean).map(normTitle).filter(Boolean);
  if (!a || !targets.length) return 0;

  let baseScore = 0;
  for (const b of targets) {
    if (a === b) { baseScore = 100; break; }
    if (a.includes(b) || b.includes(a)) {
      const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
      if (ratio >= 0.72) baseScore = Math.max(baseScore, Math.round(ratio * 85));
    }
  }
  if (!baseScore) return 0;

  const wy = Number(meta.year) || 0;
  const py = extractYear(rawTitle);
  if (wy && py) {
    const diff = Math.abs(wy - py);
    if (diff > 2) return 0;
    if (diff === 0) baseScore += 15;
  }

  if (meta.isSeries) {
    const ps = extractSeasonNum(rawTitle);
    if (ps && ps !== Number(meta.season || 1)) return 0;
    if (ps === Number(meta.season || 1)) baseScore += 15;
  }
  return baseScore;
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

function extractLangs(text) {
  const map = [
    [/\bhindi\b/i, 'Hindi'], [/\benglish|eng\b/i, 'English'], [/\btamil\b/i, 'Tamil'],
    [/\btelugu\b/i, 'Telugu'], [/\bmalayalam\b/i, 'Malayalam'], [/\bkannada\b/i, 'Kannada'],
    [/\bbengali|bangla\b/i, 'Bengali'], [/\bkorean\b/i, 'Korean'], [/\bjapanese\b/i, 'Japanese'],
  ];
  const out = [];
  for (const [re, name] of map) if (re.test(text) && !out.includes(name)) out.push(name);
  return out;
}

async function fetchHttp(url, opts = {}, timeoutMs = 4500) {
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: { 'User-Agent': UA, Referer: opts.referer || `${BASES[0]}/`, ...(opts.headers || {}) },
    body: opts.body,
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(1200, timeoutMs)),
  });
  return { status: res.status, ok: res.ok, url: res.url || url, text: await res.text() };
}

async function searchMovieDokan(meta, deadlineMs) {
  const endpoint = meta.isSeries ? 'tvshows' : 'movies';
  const queries = [meta.title, meta.originalTitle].filter((x, i, a) => x && a.indexOf(x) === i);
  const candidates = [];

  for (const base of BASES) {
    if (deadlineMs - Date.now() < 1500) break;
    const hit = await Promise.all(queries.map(async (q) => {
      const apiUrl = `${base}/wp-json/wp/v2/${endpoint}?search=${encodeURIComponent(q)}&per_page=8&_fields=id,link,title`;
      const r = await fetchHttp(apiUrl, { referer: `${base}/`, headers: { Accept: 'application/json' } }, Math.min(3500, deadlineMs - Date.now())).catch(() => null);
      if (!r || !r.ok) return [];
      try {
        const arr = JSON.parse(r.text);
        return Array.isArray(arr) ? arr : [];
      } catch { return []; }
    }));
    for (const arr of hit) {
      for (const item of arr) {
        if (!item || !item.link || !item.title || !item.title.rendered) continue;
        const sc = scoreTitleMatch(item.title.rendered, meta);
        if (sc >= 75) candidates.push({ url: item.link, title: stripTags(item.title.rendered), score: sc });
      }
    }
    if (candidates.length) break;
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] || null;
}

function collectLinkEntries(html, baseUrl, meta) {
  const entries = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"']*\/links\/[A-Za-z0-9_-]+\/?)["'][^>]*>([\s\S]{0,600}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    let href = m[1];
    try { href = new URL(href, baseUrl).href; } catch { continue; }
    if (seen.has(href)) continue;
    seen.add(href);
    const start = Math.max(0, m.index - 260);
    const ctx = stripTags(html.slice(start, m.index + m[0].length + 80));
    const q = parseQualityNum(`${m[2]} ${ctx}`);
    const mb = parseSizeMb(ctx);
    entries.push({ href, label: stripTags(m[2]), ctx, q, mb });
  }
  if (meta.isSeries) {
    const epNum = Number(meta.episode || 1);
    const epRe = new RegExp(`\\b(?:E|EP|Episode)\\s*0*${epNum}\\b`, 'i');
    const epFiltered = entries.filter((e) => epRe.test(`${e.label} ${e.ctx}`));
    if (epFiltered.length) return epFiltered.sort((a, b) => b.q - a.q).slice(0, 6);
  }
  return entries.sort((a, b) => (b.q - a.q) || (b.mb - a.mb)).slice(0, 6);
}

async function resolveDldokanPage(dlUrl, referer, deadlineMs) {
  const r = await fetchHttp(dlUrl, { referer }, Math.min(3500, deadlineMs - Date.now())).catch(() => null);
  if (!r || !r.ok) return [];
  const html = r.text;
  const out = [];

  // 1. Classic dldokan.biz file-card direct mirrors
  const cards = html.split(/class=["'][^"']*file-card[^"']*["']/i).slice(1);
  for (const c of cards) {
    const am = /href=["'](https?:\/\/[^"']+)["']/i.exec(c);
    if (!am) continue;
    const u = decodeHtml(am[1]);
    const srv = stripTags((/<h[345][^>]*>([\s\S]*?)<\/h[345]>/i.exec(c) || [])[1] || 'FastDL');
    if (isForbidden10Gbps(srv, u)) continue;
    out.push({ url: u, server: srv, referer: r.url });
  }

  // 2. dldokan.biz /download/instant.php?token=... (direct R2 MKV) + /download/fastdl.php?go=1&token=...
  const ftM = /fastToken\s*=\s*["']([^"']+)["']/i.exec(html) || /\/file\/([A-Za-z0-9_-]+)/.exec(r.url);
  if (ftM && ftM[1] && deadlineMs - Date.now() > 900) {
    const origin = new URL(r.url).origin;
    const tok = encodeURIComponent(ftM[1]);
    const instantP = fetchHttp(`${origin}/download/instant.php?token=${tok}`, {
      referer: r.url,
    }, Math.min(3400, deadlineMs - Date.now())).catch(() => null);
    const fastdlP = fetchHttp(`${origin}/download/fastdl.php?go=1&token=${tok}`, {
      method: 'POST',
      referer: r.url,
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }, Math.min(3000, deadlineMs - Date.now())).catch(() => null);

    const [instRes, fRes] = await Promise.all([instantP, fastdlP]);
    if (instRes && instRes.ok && instRes.text) {
      for (const rm of instRes.text.matchAll(/https?:\/\/[^"'\s<>]+\.(?:r2\.dev|r2\.cloudflarestorage\.com|workers\.dev)\/[^"'\s<>]+/gi)) {
        const u = decodeHtml(rm[0]);
        if (!isForbidden10Gbps('', u)) out.push({ url: u, server: /r2\./i.test(u) ? 'FastR2' : 'CDN', referer: instRes.url || r.url });
      }
      for (const gm of instRes.text.matchAll(/https:\/\/video-downloads\.googleusercontent\.com\/[A-Za-z0-9_=-]+/g)) {
        out.push({ url: gm[0], server: 'GDirect', referer: instRes.url || r.url });
      }
      for (const pm of instRes.text.matchAll(/https?:\/\/pixeldrain\.(?:dev|com)\/(?:u|api\/file)\/[A-Za-z0-9_-]+/gi)) {
        out.push({ url: pm[0].replace(/\/u\//i, '/api/file/'), server: 'PixelDrain', referer: instRes.url || r.url });
      }
    }
    if (fRes && fRes.ok) {
      try {
        const j = JSON.parse(fRes.text);
        const dkUrl = j && (j.url || j.download_url || (j.data && j.data.url));
        if (dkUrl && /^https?:\/\//i.test(dkUrl)) {
          if (/\.(?:mkv|mp4)(?:$|\?)/i.test(dkUrl)) {
            out.push({ url: dkUrl, server: 'FastDL', referer: origin });
          } else {
            const dkRes = await fetchHttp(dkUrl, { referer: r.url }, Math.min(3000, deadlineMs - Date.now())).catch(() => null);
            if (dkRes && dkRes.ok) {
              for (const gm of dkRes.text.matchAll(/https:\/\/video-downloads\.googleusercontent\.com\/[A-Za-z0-9_=-]+/g)) {
                out.push({ url: gm[0], server: 'GDirect', referer: dkUrl });
              }
              for (const rm of dkRes.text.matchAll(/https?:\/\/[^"'\s<>]*(?:r2\.cloudflarestorage\.com|r2\.dev|workers\.dev|pixeldrain\.com\/api\/file\/)[^"'\s<>]*/gi)) {
                if (!isForbidden10Gbps('', rm[0])) out.push({ url: rm[0], server: 'CDN', referer: dkUrl });
              }
            }
          }
        }
      } catch {}
    }
  }
  return out;
}

async function resolveTicketEntry(entry, postUrl, deadlineMs) {
  const lRes = await fetchHttp(entry.href, { referer: postUrl }, Math.min(3000, deadlineMs - Date.now())).catch(() => null);
  if (!lRes || !lRes.ok) return [];

  let ticket = '';
  const tm = /<a[^>]+id=["']link["'][^>]*href=["']([^"']+)["']/i.exec(lRes.text)
    || /href=["'](https?:\/\/[^"']*(?:dldokan|fastdokan|linkshield)[^"']*)["']/i.exec(lRes.text);
  if (tm) ticket = decodeHtml(tm[1]);
  if (!ticket || /drive\.google\.com/i.test(ticket)) return [];

  let dlTargets = [];
  if (/dldokan\./i.test(ticket)) {
    dlTargets.push({ url: ticket, ref: lRes.url });
  } else if (/fastdokan\.top\/gets\/|linkshield\.[^/]+\/(?:gets|view)\//i.test(ticket)) {
    const gRes = await fetchHttp(ticket, { referer: lRes.url }, Math.min(3000, deadlineMs - Date.now())).catch(() => null);
    if (gRes && gRes.ok) {
      for (const m of gRes.text.matchAll(/href=["'](https?:\/\/[^"']*dldokan\.[^"']+\/file\/[^"']+)["']/gi)) {
        dlTargets.push({ url: decodeHtml(m[1]), ref: gRes.url });
      }
      if (!dlTargets.length) {
        const vm = /href=["']([^"']*views\/([A-Za-z0-9_-]+))["']/i.exec(gRes.text);
        if (vm) {
          const vUrl = new URL(vm[1], gRes.url).href;
          const vRes = await fetchHttp(vUrl, { referer: gRes.url }, Math.min(2800, deadlineMs - Date.now())).catch(() => null);
          if (vRes && vRes.ok) {
            for (const dm of vRes.text.matchAll(/href=["'](https?:\/\/[^"']*(?:dldokan\.|gdlink\.|gdflix\.)[^"']+)["']/gi)) {
              dlTargets.push({ url: decodeHtml(dm[1]), ref: vRes.url });
            }
          }
        }
      }
    }
  } else if (/dl\.fastdokan\.top/i.test(ticket)) {
    const fRes = await fetchHttp(ticket, { referer: lRes.url }, Math.min(3000, deadlineMs - Date.now())).catch(() => null);
    if (fRes && fRes.ok) {
      for (const dm of fRes.text.matchAll(/href=["'](https?:\/\/[^"']*(?:dldokan\.|gdlink\.|gdflix\.|ddflix\.)[^"']+)["']/gi)) {
        dlTargets.push({ url: decodeHtml(dm[1]), ref: fRes.url });
      }
    }
  }

  const results = [];
  await Promise.all(dlTargets.slice(0, 3).map(async (t) => {
    if (/dldokan\./i.test(t.url)) {
      const got = await resolveDldokanPage(t.url, t.ref, deadlineMs);
      for (const g of got) results.push({ ...g, q: entry.q, mb: entry.mb, ctx: entry.ctx });
    } else if (/gdlink\.|gdflix\.|ddflix\./i.test(t.url)) {
      const gRes = await fetchHttp(t.url, { referer: t.ref }, Math.min(3000, deadlineMs - Date.now())).catch(() => null);
      if (gRes && gRes.ok) {
        for (const gm of gRes.text.matchAll(/https:\/\/video-downloads\.googleusercontent\.com\/[A-Za-z0-9_=-]+/g)) {
          results.push({ url: gm[0], server: 'GDirect', referer: gRes.url, q: entry.q, mb: entry.mb, ctx: entry.ctx });
        }
        for (const rm of gRes.text.matchAll(/https?:\/\/[^"'\s<>]*(?:r2\.cloudflarestorage\.com|workers\.dev|pixeldrain\.(?:dev|com)\/(?:u|api\/file)\/)[^"'\s<>]*/gi)) {
          let u = rm[0].replace(/\/u\//i, '/api/file/');
          if (!isForbidden10Gbps('', u)) results.push({ url: u, server: /pixeldrain/i.test(u) ? 'PixelDrain' : 'GDFlix', referer: gRes.url, q: entry.q, mb: entry.mb, ctx: entry.ctx });
        }
      }
    }
  }));
  return results;
}

async function getMovieDokanStreams(meta, deadlineMs = Date.now() + 9200) {
  if (!meta || !meta.title) return [];
  const ck = `${meta.isSeries ? `tv:${meta.season}:${meta.episode}` : 'mv'}|${meta.imdbId || meta.tmdbId || meta.title}`;
  const hit = _streamCache.get(ck);
  if (hit && Date.now() - hit.at < STREAM_TTL) return hit.streams;

  const post = await searchMovieDokan(meta, deadlineMs);
  if (!post) return [];

  const postRes = await fetchHttp(post.url, { referer: `${new URL(post.url).origin}/` }, Math.min(3500, deadlineMs - Date.now())).catch(() => null);
  if (!postRes || !postRes.ok) return [];

  const entries = collectLinkEntries(postRes.text, postRes.url, meta);
  if (!entries.length) return [];

  const resolvedGroups = await Promise.all(entries.slice(0, 4).map((e) => resolveTicketEntry(e, postRes.url, deadlineMs).catch(() => [])));
  const raw = [];
  const seen = new Set();
  for (const grp of resolvedGroups) {
    for (const item of grp) {
      if (!item || !item.url || seen.has(item.url) || isForbidden10Gbps(item.server, item.url)) continue;
      if (process.env.MDK_GD !== '1' && (/googleusercontent\.com/i.test(item.url) || /^g[\s-]*direct$/i.test(String(item.server || '')))) continue;
      seen.add(item.url);
      raw.push(item);
    }
  }
  if (!raw.length) return [];

  const vLeft = Math.max(1200, Math.min(2400, deadlineMs - Date.now() - 150));
  const verified = [];
  await Promise.all(raw.slice(0, 8).map(async (item) => {
    const langs = extractLangs(`${post.title} ${item.ctx}`);
    const langDisplay = langs.length > 2 ? 'Multi Audio' : (langs.length === 2 ? 'Dual Audio' : (langs[0] || 'Original'));
    const qStr = item.q ? String(item.q) : '720';
    const sz = formatSize(item.mb);
    const yrTx = meta.year ? ` | ${meta.year} |` : '';
    const epLine = meta.isSeries ? `\n \u23e3 S${meta.season}E${meta.episode}` : '';
    const detail = [langDisplay, sz].filter(Boolean).join(' \u00b7 ') + (item.server ? ` \u2022 ${item.server}` : '');
    const title = `\u29c9 ${meta.title}${yrTx}${epLine}\n \u2318 MovieDokan \u2317 ${detail}`;
    const card = {
      name: `\u25a5 ${qStr} \u25a5`,
      title,
      description: title,
      url: item.url,
      _src: 'MovieDokan',
      _srv: item.server,
      _lang: langs.join(' / ') || langDisplay,
      _q: qStr,
      behaviorHints: {
        notWebReady: false,
        isBingeable: true,
        bingeGroup: `texa-moviedokan-${qStr}-${item.server}`,
        proxyHeaders: { request: { 'User-Agent': UA } },
      },
    };
    const ok = await verifyPlayableStream({ stream: card, mb: item.mb, referer: item.referer || '' }, vLeft).catch(() => false);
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
  BASES,
  getMovieDokanStreams,
  cleanTitle,
  scoreTitleMatch,
  collectLinkEntries,
  resolveDldokanPage,
};
