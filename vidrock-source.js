'use strict';

const crypto = require('node:crypto');
const miruroPool = (() => { try { return require('./miruro-pool'); } catch (_) { return null; } })();

const VIDROCK_BASE = (process.env.VIDROCK_BASE || 'https://vidrock.net').replace(/\/+$/, '');
const SUB_BASE = (process.env.VIDROCK_SUB_BASE || 'https://sub.vdrk.site').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const AES_KEY = Buffer.from('7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f', 'hex');

const TOKEN_SECRET = crypto
  .createHash('sha256')
  .update(process.env.TEXA_SECRET || 'texa-vidrock-secret-v1')
  .digest();

const LANG_MAP = {
  english: 'eng', en: 'eng',
  spanish: 'spa', es: 'spa',
  french: 'fra', fr: 'fra',
  german: 'deu', de: 'deu',
  italian: 'ita', it: 'ita',
  portuguese: 'por', pt: 'por',
  russian: 'rus', ru: 'rus',
  arabic: 'ara', ar: 'ara',
  hindi: 'hin', hi: 'hin',
  bengali: 'ben', bangla: 'ben', bn: 'ben',
  japanese: 'jpn', ja: 'jpn',
  korean: 'kor', ko: 'kor',
  chinese: 'zho', zh: 'zho',
  turkish: 'tur', tr: 'tur',
  indonesian: 'ind', id: 'ind',
  vietnamese: 'vie', vi: 'vie',
  thai: 'tha', th: 'tha',
  polish: 'pol', pl: 'pol',
  dutch: 'nld', nl: 'nld',
  swedish: 'swe', sv: 'swe',
};

function mapSubLang(label) {
  const s = String(label || '').trim().toLowerCase();
  const first = s.split(/[\s_-]+/)[0];
  return LANG_MAP[s] || LANG_MAP[first] || 'eng';
}

function decryptUrl(b64u) {
  let s = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const buf = Buffer.from(s, 'base64');
  if (buf.length < 28) throw new Error('vr-short-ct');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(12, buf.length - 16);
  const dec = crypto.createDecipheriv('aes-256-gcm', AES_KEY, iv);
  dec.setAuthTag(tag);
  return Buffer.concat([dec.update(ct), dec.final()]).toString('utf8');
}

function signVrToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 16);
  return `${data}.${sig}`;
}

function verifyVrToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const exp = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 16);
  if (sig.length !== exp.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchTextWithPoolFallback(url, headers, timeoutMs) {
  const t0 = Date.now();
  const budget = Math.max(2500, Number(timeoutMs) || 8500);
  const fullHdrs = {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    ...headers,
  };
  const attemptDirect = async (ms) => {
    const res = await fetch(url, {
      headers: fullHdrs,
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(1800, ms)),
    });
    if (!res.ok) throw new Error(`vr-http-${res.status}`);
    const txt = await res.text();
    return { text: txt, finalUrl: res.url || url, px: '' };
  };
  try {
    return await attemptDirect(Math.min(budget, 4200));
  } catch (err) {
    if (miruroPool && typeof miruroPool.getFastNodes === 'function' && typeof miruroPool.fetchViaProxy === 'function') {
      const nodes = miruroPool.getFastNodes(4);
      const rem = budget - (Date.now() - t0);
      if (nodes.length && rem >= 1400) {
        try {
          return await Promise.any(nodes.map(async (px) => {
            const pt0 = Date.now();
            const r = await miruroPool.fetchViaProxy(px, url, { timeoutMs: Math.min(rem, 3600), headers: fullHdrs });
            const txt = r && r.body ? r.body.toString('utf8') : '';
            if (!r || r.status < 200 || r.status >= 400 || !txt) {
              /* keep miruroPool pristine for miruro.to */
              throw new Error('vr-px-fail');
            }
            try { miruroPool.recordSuccess(px, Date.now() - pt0); } catch {}
            return { text: txt, finalUrl: r.finalUrl || url, px };
          }));
        } catch {}
      }
    }
    const rem = budget - (Date.now() - t0);
    if (rem >= 1800) return await attemptDirect(rem);
    throw err;
  }
}

async function fetchJsonWithRetry(url, headers, timeoutMs) {
  const r = await fetchTextWithPoolFallback(url, headers, timeoutMs);
  return JSON.parse(r.text);
}

function inferQualityFromUrl(u, m3uText = '') {
  const variants = [];
  if (m3uText && /#EXT-X-STREAM-INF:/i.test(m3uText)) {
    const lines = m3uText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l.startsWith('#EXT-X-STREAM-INF:')) continue;
      const next = (lines[i + 1] || '').trim();
      if (!next || next.startsWith('#')) continue;
      const rm = /RESOLUTION=\d+x(\d+)/i.exec(l);
      const bm = /BANDWIDTH=(\d+)/i.exec(l);
      let abs = next;
      try { abs = new URL(next, u).href; } catch {}
      variants.push({ q: rm ? Number(rm[1]) : 0, bw: bm ? Number(bm[1]) : 0, url: abs });
    }
  }
  if (variants.length) {
    variants.sort((a, b) => b.q - a.q || b.bw - a.bw);
    return { variants, q: variants[0].q };
  }
  const um = /\/(2160|1440|1080|720|480|360)(?:p)?\//i.exec(u);
  return { variants: [], q: um ? Number(um[1]) : 0 };
}

function rewriteVrM3u8(text, baseUrl, publicBaseUrl, px = '') {
  const lines = String(text || '').split(/\r?\n/);
  const base = String(publicBaseUrl || '').replace(/\/+$/, '');
  return lines.map((raw) => {
    const l = raw.trim();
    if (!l) return '';
    if (l.startsWith('#')) {
      return l.replace(/URI="([^"]+)"/gi, (_, uri) => {
        let abs = uri;
        try { abs = new URL(uri, baseUrl).href; } catch {}
        const isPl = /\.m3u8(?:$|[?#])/i.test(abs);
        const tok = signVrToken({ u: abs, k: isPl ? 'pl' : 'seg', ...(px ? { px } : {}) });
        return `URI="${base}/vr-play/${isPl ? 'pl.m3u8' : 'seg.ts'}?t=${encodeURIComponent(tok)}"`;
      });
    }
    let abs = l;
    try { abs = new URL(l, baseUrl).href; } catch {}
    const isMediaPl = text.includes('#EXTINF:');
    const isPl = !isMediaPl || /\.m3u8(?:$|[?#])/i.test(abs);
    const tok = signVrToken({ u: abs, k: isPl ? 'pl' : 'seg', ...(px ? { px } : {}) });
    return `${base}/vr-play/${isPl ? 'pl.m3u8' : 'seg.ts'}?t=${encodeURIComponent(tok)}`;
  }).filter(Boolean).join('\n') + '\n';
}

function buildVrTitle(meta, srvName, extra = '') {
  const yr = meta.year ? ` | ${meta.year} |` : '';
  const l1 = `\u29c9 ${meta.title}${yr}`;
  const l2 = meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}\n`
    : '';
  const l3 = ` \u2318 VidRock \u2022 ${srvName}${extra ? ` \u2022 ${extra}` : ''}`;
  return `${l1}\n${l2}${l3}`;
}

async function getVidRockStreams(meta, publicBaseUrl, deadlineMs) {
  if (!meta || !meta.tmdbId) return [];
  const t0 = Date.now();
  const rem = () => Math.max(900, (deadlineMs || (t0 + 9500)) - Date.now() - 180);

  const apiUrl = meta.isSeries
    ? `${VIDROCK_BASE}/api/tv/${meta.tmdbId}/${meta.season || 1}/${meta.episode || 1}`
    : `${VIDROCK_BASE}/api/movie/${meta.tmdbId}`;
  const subUrl = meta.isSeries
    ? `${SUB_BASE}/v1/tv/${meta.tmdbId}/${meta.season || 1}/${meta.episode || 1}`
    : `${SUB_BASE}/v1/movie/${meta.tmdbId}`;

  const hdrs = { Referer: `${VIDROCK_BASE}/`, Origin: VIDROCK_BASE };
  const subsP = fetchJsonWithRetry(subUrl, hdrs, Math.min(4000, rem())).catch(() => []);

  let data;
  try {
    data = await fetchJsonWithRetry(apiUrl, hdrs, Math.min(5200, rem()));
  } catch {
    return [];
  }
  if (!data || typeof data !== 'object') return [];

  const entries = [];
  for (const [srv, val] of Object.entries(data)) {
    if (!val || !val.url) continue;
    try {
      const dec = decryptUrl(val.url);
      if (/^https?:\/\//i.test(dec)) entries.push({ srv, url: dec });
    } catch {}
  }
  if (!entries.length) return [];

  const probed = await Promise.all(entries.map(async ({ srv, url }) => {
    if (rem() < 900) return null;
    try {
      let body = '';
      let pxUsed = '';
      let finalUrl = url;
      let sawRateLimit = false;
      const directR = await fetch(url, {
        headers: { 'User-Agent': UA, ...hdrs },
        redirect: 'follow',
        signal: AbortSignal.timeout(Math.min(3400, rem())),
      }).catch(() => null);
      if (directR && directR.status === 429) sawRateLimit = true;
      if (directR && directR.ok) {
        body = await directR.text();
        finalUrl = directR.url || url;
      }
      if (!body.includes('#EXTM3U') && miruroPool && typeof miruroPool.getFastNodes === 'function' && typeof miruroPool.fetchViaProxy === 'function' && rem() >= 1500) {
        const nodes = miruroPool.getFastNodes(4);
        if (nodes.length) {
          const pxHit = await Promise.any(nodes.map(async (px) => {
            const pt0 = Date.now();
            const r = await miruroPool.fetchViaProxy(px, url, { timeoutMs: Math.min(3000, rem()), headers: { 'User-Agent': UA, ...hdrs } });
            const t = r && r.body ? r.body.toString('utf8') : '';
            if (r && r.status === 429) sawRateLimit = true;
            if (!r || r.status < 200 || r.status >= 400 || !t.includes('#EXTM3U')) {
              /* keep miruroPool pristine for miruro.to */
              throw new Error('vr-m3u-px');
            }
            try { miruroPool.recordSuccess(px, Date.now() - pt0); } catch {}
            return { body: t, px, finalUrl: r.finalUrl || url };
          })).catch(() => null);
          if (pxHit) {
            body = pxHit.body;
            pxUsed = pxHit.px;
            finalUrl = pxHit.finalUrl;
          }
        }
      }
      if (!body.includes('#EXTM3U')) {
        // BeamUp datacenter IP 429s must not discard user-playable VidRock streams:
        // emit direct playable card with proxyHeaders so the user's device fetches cleanly.
        if (sawRateLimit) {
          const { variants, q } = inferQualityFromUrl(finalUrl, '');
          return { srv, url: finalUrl, body: '', needProxy: false, px: '', variants, q, rateLimited: true };
        }
        return null;
      }
      const needProxy = true;
      const { variants, q } = inferQualityFromUrl(finalUrl, body);
      return { srv, url: finalUrl, body, needProxy, px: pxUsed, variants, q };
    } catch {
      return null;
    }
  }));

  const rawSubs = await Promise.race([subsP, new Promise((r) => setTimeout(() => r([]), Math.min(600, rem())))]);
  const subtitles = Array.isArray(rawSubs)
    ? rawSubs
        .filter((s) => s && s.file && /^https?:\/\//i.test(s.file))
        .slice(0, 36)
        .map((s, idx) => ({ id: `vr-sub-${idx}`, url: s.file, lang: mapSubLang(s.label) }))
    : [];

  const out = [];
  const base = String(publicBaseUrl || '').replace(/\/+$/, '');
  for (const p of probed) {
    if (!p) continue;
    const hi = p.variants.filter((v) => !v.q || v.q >= 720);
    const list = p.variants.length
      ? (hi.length ? hi : p.variants.filter((v) => v.q >= 480))
      : ((!p.q || p.q >= 480) ? [{ q: p.q, url: p.url }] : []);

    for (const item of list.slice(0, 2)) {
      const qBadge = item.q >= 480 ? String(item.q) : 'Auto';
      const playUrl = (p.needProxy && base)
        ? `${base}/vr-play/master.m3u8?t=${encodeURIComponent(signVrToken({ u: item.url, k: 'pl', ...(p.px ? { px: p.px } : {}) }))}`
        : item.url;
      const title = buildVrTitle(meta, p.srv, 'HLS');
      const card = {
        name: `\u25a5 ${qBadge} \u25a5`,
        title,
        description: title,
        url: playUrl,
        _src: 'VidRock',
        _txSrc: 'vr',
        _srv: p.srv,
        _lang: meta.originalLanguage || '',
        quality: item.q >= 480 ? String(item.q) : '',
        behaviorHints: {
          notWebReady: false,
          bingeGroup: `vr|${p.srv.toLowerCase()}|${qBadge}`,
          ...(p.needProxy ? {} : { proxyHeaders: { request: { 'User-Agent': UA, ...hdrs } } }),
        },
        headers: p.needProxy ? { 'User-Agent': UA } : { 'User-Agent': UA, ...hdrs },
      };
      if (subtitles.length) card.subtitles = subtitles;
      out.push(card);
    }
  }
  out.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));
  return out;
}

module.exports = {
  VIDROCK_BASE,
  decryptUrl,
  signVrToken,
  verifyVrToken,
  rewriteVrM3u8,
  getVidRockStreams,
};
