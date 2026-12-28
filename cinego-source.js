'use strict';

const crypto = require('node:crypto');

const CINEGO_BASE = (process.env.CINEGO_BASE || 'https://cinego.co').replace(/\/+$/, '');
const PLOYAN_BASE = (process.env.PLOYAN_BASE || 'https://ployan.me').replace(/\/+$/, '');
const VIDARA_API_BASE = (process.env.VIDARA_API_BASE || 'https://bfgouwq.work').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const TOKEN_SECRET = process.env.TEXA_TOKEN_SECRET || crypto.createHash('sha256').update('texa-cinego-secret-v1').digest();

const _searchCache = new Map();
const _pageCache = new Map();
const _streamCache = new Map();
const _m3u8Cache = new Map();

const SEARCH_TTL = 20 * 60 * 1000;
const PAGE_TTL = 20 * 60 * 1000;
const STREAM_TTL = 10 * 60 * 1000;
const M3U8_TTL = 5 * 60 * 1000;

function trimMap(map, max = 120) {
  while (map.size >= max) map.delete(map.keys().next().value);
}

function normTitle(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function signCgToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  return `${payload}.${sig}`;
}

function verifyCgToken(token) {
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

function encryptPloyanReq(plain, secret = 'player') {
  const salt = crypto.randomBytes(8);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(secret, salt, 1000, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${salt.toString('hex')}-${iv.toString('hex')}-${ct.toString('hex')}`;
}

function decryptPloyanResp(enc, secret = 'player') {
  const [saltHex, ivHex, ctHex] = String(enc || '').split('-');
  if (!saltHex || !ivHex || !ctHex) return '';
  const salt = Buffer.from(saltHex, 'hex');
  const iv = Buffer.from(ivHex, 'hex');
  const all = Buffer.from(ctHex, 'hex');
  if (all.length < 16) return '';
  const key = crypto.pbkdf2Sync(secret, salt, 1000, 32, 'sha256');
  const dec = crypto.createDecipheriv('aes-256-gcm', key, iv);
  dec.setAuthTag(all.subarray(all.length - 16));
  return Buffer.concat([dec.update(all.subarray(0, all.length - 16)), dec.final()]).toString('utf8');
}

function xorHexKey(key, val) {
  const kBytes = String(key || '').split('').map((ch) => ch.charCodeAt(0));
  return String(val || '')
    .split('')
    .map((ch) => {
      const x = kBytes.reduce((acc, kb) => acc ^ kb, ch.charCodeAt(0));
      return ('0' + Number(x).toString(16)).slice(-2);
    })
    .join('');
}

async function searchCineGo(query, timeoutMs = 4500) {
  const q = String(query || '').trim();
  if (!q) return [];
  const ck = q.toLowerCase();
  const hit = _searchCache.get(ck);
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.data;

  const r = await fetch(`${CINEGO_BASE}/searching?q=${encodeURIComponent(q)}&limit=25&offset=0`, {
    headers: { 'User-Agent': UA, Referer: `${CINEGO_BASE}/`, Accept: 'application/json' },
    signal: AbortSignal.timeout(Math.max(1500, timeoutMs)),
  });
  if (!r.ok) return [];
  const j = await r.json().catch(() => null);
  const data = Array.isArray(j && j.data) ? j.data : [];
  if (data.length) {
    trimMap(_searchCache, 150);
    _searchCache.set(ck, { at: Date.now(), data });
  }
  return data;
}

function pickBestItem(items, meta) {
  const wantSeries = Boolean(meta.isSeries);
  const wantKind = wantSeries ? 's' : 'm';
  const wantSeason = Number(meta.season) || 1;
  const wantYear = parseInt(meta.year, 10) || 0;
  const normNames = [meta.title, meta.originalTitle, ...(meta.names || [])].map(normTitle).filter(Boolean);
  const flatNames = normNames.map((n) => n.replace(/\s+/g, ''));

  let best = null;
  let bestScore = -1;
  for (const it of items || []) {
    if (!it || !it.s || !it.t) continue;
    if (String(it.d || '').toLowerCase() !== wantKind) continue;

    let cleanIt = String(it.t || '');
    if (wantSeries) cleanIt = cleanIt.replace(/\s*[-:]?\s*Season\s*\d+\s*$/i, '').trim();
    const nt = normTitle(cleanIt);
    const ft = nt.replace(/\s+/g, '');
    if (!nt) continue;

    let score = 0;
    if (normNames.includes(nt) || flatNames.includes(ft)) score += 100;
    else if (normNames.some((n) => n.length >= 3 && (nt.startsWith(n) || n.startsWith(nt)))) score += 55;
    else if (normNames.some((n) => n.length >= 4 && nt.includes(n))) score += 30;
    else continue;

    if (wantSeries) {
      const itSeason = Number(it.n) || 0;
      if (itSeason === wantSeason) score += 60;
      else if (itSeason && itSeason !== wantSeason) continue;
      if (meta.episode && Number(it.e) && Number(meta.episode) > Number(it.e)) score -= 20;
    } else if (wantYear && it.y) {
      const diff = Math.abs(Number(it.y) - wantYear);
      if (diff === 0) score += 25;
      else if (diff === 1) score += 10;
      else if (diff > 2) score -= 45;
    }

    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 70 ? best : null;
}

async function fetchDetailPage(item, timeoutMs = 4500) {
  const path = item.d === 's' ? `/tv-serie/${item.s}` : `/movie/${item.s}`;
  const url = `${CINEGO_BASE}${path}`;
  const hit = _pageCache.get(url);
  if (hit && Date.now() - hit.at < PAGE_TTL) return hit.info;

  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: `${CINEGO_BASE}/` },
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(1500, timeoutMs)),
  });
  if (!r.ok) return null;
  const html = await r.text();
  const mid = (/id=["']?mid["']?[^>]*data-id=["']?(\d+)["']?/i.exec(html) || [])[1] || '';
  if (!mid) return null;

  const servers = [...new Set([...html.matchAll(/id=["']?srv-(\d+)["']?/gi)].map((m) => Number(m[1])).filter(Boolean))];
  const eps = [...new Set([...html.matchAll(/id=["']?ep-(\d+)["']?/gi)].map((m) => Number(m[1])).filter(Boolean))];
  const info = { mid, servers: servers.length ? servers : [1], eps };
  trimMap(_pageCache, 150);
  _pageCache.set(url, { at: Date.now(), info });
  return info;
}

function parseMasterVariants(m3u8Text, baseUrl) {
  const lines = String(m3u8Text || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l.startsWith('#EXT-X-STREAM-INF:')) continue;
    const next = (lines[i + 1] || '').trim();
    if (!next || next.startsWith('#')) continue;
    const resM = /RESOLUTION=\d+x(\d+)/i.exec(l);
    const bwM = /BANDWIDTH=(\d+)/i.exec(l);
    let abs = next;
    try { abs = new URL(next, baseUrl).href; } catch {}
    variants.push({
      q: resM ? Number(resM[1]) : 0,
      bw: bwM ? Number(bwM[1]) : 0,
      url: abs,
    });
  }
  return variants;
}

function rewriteCgM3u8(text, baseUrl, publicBaseUrl, referer = `${PLOYAN_BASE}/`) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let nextIsVariant = false;
  const makeUrl = (rawUri, kind = 'seg') => {
    let abs = rawUri;
    try { abs = new URL(rawUri, baseUrl).href; } catch {}
    const tok = signCgToken({ u: abs, k: kind, r: referer });
    const ext = kind === 'pl' ? 'playlist.m3u8' : 'seg.ts';
    return `${publicBaseUrl}/cg-play/${ext}?t=${encodeURIComponent(tok)}`;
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

function mapSubLang(code) {
  const c = String(code || '').trim().toLowerCase();
  const map = {
    en: 'eng', eng: 'eng', es: 'spa', spa: 'spa', fr: 'fre', fre: 'fre',
    de: 'ger', ger: 'ger', pt: 'por', por: 'por', ar: 'ara', ara: 'ara',
    hi: 'hin', hin: 'hin', bn: 'ben', ben: 'ben', ja: 'jpn', jpn: 'jpn',
    ko: 'kor', kor: 'kor', it: 'ita', ita: 'ita', ru: 'rus', rus: 'rus',
    tr: 'tur', tur: 'tur', id: 'ind', ind: 'ind',
  };
  return map[c] || (c.length === 3 ? c : 'eng');
}

async function fetchPloyanSubs(mid, epId, timeoutMs = 2800) {
  try {
    const slug = xorHexKey('player', `${mid}-${epId}`);
    const r = await fetch(`${PLOYAN_BASE}/sub/${slug}/index.json`, {
      headers: { 'User-Agent': UA, Referer: `${PLOYAN_BASE}/` },
      signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
    });
    if (!r.ok) return [];
    const arr = await r.json().catch(() => null);
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (let i = 0; i < arr.length && out.length < 12; i++) {
      const tr = arr[i];
      if (!tr || !tr.file) continue;
      let abs = String(tr.file);
      if (!/^https?:\/\//i.test(abs)) {
        abs = `${PLOYAN_BASE}${abs.startsWith('/') ? '' : '/'}${abs}`;
      }
      out.push({
        id: `cg-${mapSubLang(tr.lang || tr.label)}-${i}`,
        url: abs,
        lang: mapSubLang(tr.lang || tr.label),
        label: String(tr.label || tr.lang || 'Subtitle'),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchVidaraEmbedStream(embedUrl, timeoutMs = 4500) {
  const m = /\/e\/([A-Za-z0-9]+)(?:-\d+)?$/i.exec(String(embedUrl || '').trim());
  if (!m) return null;
  const filecode = m[1];
  const ref = `${VIDARA_API_BASE}/e/${filecode}`;
  const r = await fetch(`${VIDARA_API_BASE}/api/stream`, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Referer: ref,
      Origin: VIDARA_API_BASE,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ filecode, device: 'web', codecs: ['h264', 'h265'] }),
    signal: AbortSignal.timeout(Math.max(1500, timeoutMs)),
  }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
  if (!r || !r.streaming_url) return null;
  const subtitles = [];
  const rawSubs = Array.isArray(r.subtitles) ? r.subtitles : [];
  for (let i = 0; i < rawSubs.length && subtitles.length < 15; i++) {
    const sub = rawSubs[i];
    const subUrl = sub && (sub.url || sub.file);
    if (!subUrl || !/^https?:\/\//i.test(String(subUrl))) continue;
    const lang = mapSubLang(sub.lang || sub.language || sub.label);
    subtitles.push({
      id: `cg-vidara-${lang}-${i}`,
      url: String(subUrl),
      lang,
      label: String(sub.label || sub.language || sub.lang || 'Subtitle'),
    });
  }
  return { streamingUrl: String(r.streaming_url), referer: `${VIDARA_API_BASE}/`, subtitles };
}

async function getCineGoStreams(meta, publicBaseUrl, deadlineMs) {
  if (!meta || !meta.title) return [];
  const cacheKey = `${publicBaseUrl}|${meta.isSeries ? 'tv' : 'mv'}|${meta.tmdbId || meta.imdbId || meta.title}|${meta.season || 0}|${meta.episode || 0}`;
  const cached = _streamCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STREAM_TTL) return cached.streams;

  const rem = () => Math.max(1000, deadlineMs - Date.now() - 200);

  const queries = [...new Set([
    meta.title,
    meta.originalTitle,
    String(meta.title || '').replace(/[:\-\u2013\u2014]+/g, ' ').replace(/\s+/g, ' ').trim(),
  ].filter(Boolean))].slice(0, 2);

  let picked = null;
  for (const q of queries) {
    if (Date.now() > deadlineMs - 1400) break;
    const rows = await searchCineGo(q, Math.min(3500, rem())).catch(() => []);
    picked = pickBestItem(rows, meta);
    if (picked) break;
  }
  if (!picked) return [];

  const detail = await fetchDetailPage(picked, Math.min(3500, rem())).catch(() => null);
  if (!detail || !detail.mid) return [];

  const epId = meta.isSeries ? (Number(meta.episode) || 1) : 1;
  if (meta.isSeries && detail.eps.length && !detail.eps.includes(epId)) return [];

  const wantSrvs = detail.servers.filter((s) => s === 1 || s === 5);
  if (!wantSrvs.length) return [];

  const subsP = fetchPloyanSubs(detail.mid, epId, Math.min(2400, rem()));
  const ts = Math.floor(Date.now() / 1000);

  const srvResults = await Promise.all(wantSrvs.map(async (srvId) => {
    try {
      const tok = encryptPloyanReq(`${detail.mid}+${epId}+${srvId}+${ts}`, 'player');
      const getRes = await fetch(`${PLOYAN_BASE}/get/${tok}`, {
        headers: { 'User-Agent': UA, Referer: `${PLOYAN_BASE}/watch/?v${srvId}${epId}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(3200, rem())),
      }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (!getRes || getRes.code !== 200 || !getRes.info) return null;

      if (srvId === 1 && getRes.mode === 'direct') {
        const masterUrl = `${PLOYAN_BASE}/hls/${getRes.info}/master.m3u8`;
        const mRes = await fetch(masterUrl, {
          headers: { 'User-Agent': UA, Referer: `${PLOYAN_BASE}/` },
          signal: AbortSignal.timeout(Math.min(3400, rem())),
        }).catch(() => null);
        if (!mRes || !mRes.ok) return null;
        const masterText = await mRes.text();
        if (!masterText || !masterText.includes('#EXTM3U')) return null;
        trimMap(_m3u8Cache, 140);
        _m3u8Cache.set(masterUrl, { at: Date.now(), text: masterText, finalUrl: mRes.url || masterUrl });
        return { srvLabel: 'Ployan', masterUrl, masterText, finalUrl: mRes.url || masterUrl, referer: `${PLOYAN_BASE}/`, subtitles: null };
      }

      if (srvId === 5 && getRes.mode === 'embed') {
        const embedUrl = decryptPloyanResp(getRes.info, 'player');
        if (!embedUrl || !/vidara\./i.test(embedUrl)) return null;
        const vidara = await fetchVidaraEmbedStream(embedUrl, Math.min(3800, rem())).catch(() => null);
        if (!vidara || !vidara.streamingUrl) return null;
        const mRes = await fetch(vidara.streamingUrl, {
          headers: { 'User-Agent': UA, Referer: vidara.referer },
          signal: AbortSignal.timeout(Math.min(3400, rem())),
        }).catch(() => null);
        if (!mRes || !mRes.ok) return null;
        const masterText = await mRes.text();
        if (!masterText || !masterText.includes('#EXTM3U')) return null;
        trimMap(_m3u8Cache, 140);
        _m3u8Cache.set(vidara.streamingUrl, { at: Date.now(), text: masterText, finalUrl: mRes.url || vidara.streamingUrl });
        return { srvLabel: 'Vidara', masterUrl: vidara.streamingUrl, masterText, finalUrl: mRes.url || vidara.streamingUrl, referer: vidara.referer, subtitles: vidara.subtitles };
      }
    } catch { /* ignore */ }
    return null;
  }));

  const validSrvs = srvResults.filter(Boolean);
  if (!validSrvs.length) return [];

  const ploySubs = await Promise.race([subsP, new Promise((r) => setTimeout(() => r([]), Math.min(300, rem())))]);
  const origLang = (meta && meta.originalLanguage) ? String(meta.originalLanguage).trim() : 'English';
  const headLine = `\u29c9 ${meta.title}${meta.year ? ` | ${meta.year} |` : ' |'}`;
  const epLine = meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';
  const bingeBase = `cg|${String(meta.tmdbId || meta.imdbId || meta.title)}::${meta.isSeries ? `S${meta.season}E${meta.episode}` : 'm'}`;

  const out = [];
  for (const srvObj of validSrvs) {
    const subtitles = (srvObj.subtitles && srvObj.subtitles.length) ? srvObj.subtitles : ploySubs;
    const subTag = subtitles.length ? `${subtitles.length} Subtitles` : '';
    const variants = parseMasterVariants(srvObj.masterText, srvObj.finalUrl);

    if (variants.length) {
      const byQ = new Map();
      for (const v of variants) {
        if (v.q && v.q < 480 && variants.some((x) => x.q >= 480)) continue;
        const prev = byQ.get(v.q || 0);
        if (!prev || v.bw > prev.bw) byQ.set(v.q || 0, v);
      }
      for (const v of [...byQ.values()].sort((a, b) => (b.q - a.q) || (b.bw - a.bw))) {
        const qStr = v.q ? String(v.q) : 'Auto';
        const mbps = v.bw ? `${(v.bw / 1000000).toFixed(1)} Mbps` : '';
        const metaBits = [origLang, mbps, 'HLS', srvObj.srvLabel, subTag].filter(Boolean);
        const srcLine = ` \u2318 CineGo \u2317 ${metaBits.join(' \u00b7 ')}`;
        const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');
        const playTok = signCgToken({ u: v.url, k: 'pl', r: srvObj.referer });
        out.push({
          _src: 'CineGo',
          _txSrc: 'cg',
          _srv: srvObj.srvLabel,
          _lang: origLang,
          name: `\u25a5 ${qStr} \u25a5`,
          quality: v.q ? String(v.q) : '',
          title: cardText,
          description: cardText,
          url: `${publicBaseUrl}/cg-play/cinego-${qStr}.m3u8?t=${encodeURIComponent(playTok)}`,
          ...(subtitles.length ? { subtitles } : {}),
          behaviorHints: { notWebReady: false, isBingeable: true, bingeGroup: `${bingeBase}|${srvObj.srvLabel}` },
        });
      }
    } else {
      const qM = /\/(2160|1440|1080|720|480|360)\//i.exec(srvObj.masterText) || /\/(2160|1440|1080|720|480|360)p?\b/i.exec(String(picked.q || ''));
      const qNum = qM ? Number(qM[1]) : 1080;
      const qStr = qNum ? String(qNum) : 'Auto';
      const metaBits = [origLang, 'HLS', srvObj.srvLabel, subTag].filter(Boolean);
      const srcLine = ` \u2318 CineGo \u2317 ${metaBits.join(' \u00b7 ')}`;
      const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');
      const playTok = signCgToken({ u: srvObj.masterUrl, k: 'pl', r: srvObj.referer });
      out.push({
        _src: 'CineGo',
        _txSrc: 'cg',
        _srv: srvObj.srvLabel,
        _lang: origLang,
        name: `\u25a5 ${qStr} \u25a5`,
        quality: qNum ? String(qNum) : '',
        title: cardText,
        description: cardText,
        url: `${publicBaseUrl}/cg-play/cinego-${qStr}.m3u8?t=${encodeURIComponent(playTok)}`,
        ...(subtitles.length ? { subtitles } : {}),
        behaviorHints: { notWebReady: false, isBingeable: true, bingeGroup: `${bingeBase}|${srvObj.srvLabel}` },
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

async function handleCgPlay(req, res, urlObj, publicBaseUrl) {
  const t = urlObj.searchParams.get('t');
  const data = verifyCgToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const ref = data.r || `${PLOYAN_BASE}/`;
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
          headers: { 'User-Agent': UA, Referer: ref },
          redirect: 'follow',
          signal: AbortSignal.timeout(7000),
        });
        if (!up.ok) {
          res.writeHead(up.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          return res.end('cinego playlist error');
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
      const rewritten = rewriteCgM3u8(txt, baseUrl, publicBaseUrl, ref);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(rewritten);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.message || 'cinego playlist error');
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
    if (!res.writableEnded) res.end(e.message || 'cinego seg error');
  }
}

module.exports = {
  getCineGoStreams,
  handleCgPlay,
  encryptPloyanReq,
  decryptPloyanResp,
  xorHexKey,
  signCgToken,
  verifyCgToken,
  rewriteCgM3u8,
  pickBestItem,
};
