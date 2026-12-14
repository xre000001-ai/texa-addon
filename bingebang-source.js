'use strict';

const crypto = require('node:crypto');
const pool = require('./bb-pool');
const miruroPool = require('./miruro-pool');

const MIRRORS = [
  'https://bingebang.sx',
];

const SEED_K = [199, 71, 13, 231, 255, 68, 237];
const SEED_V = [254, 34, 63, 133, 200, 39, 217, 246, 38, 61, 129, 201, 32, 213, 242, 37, 62, 132, 206, 33, 218, 166, 126, 57, 129, 205, 113, 137, 247, 37, 53, 209];
const BB_SEED = (() => {
  let s = '';
  for (let i = 0; i < SEED_V.length; i++) s += String.fromCharCode(SEED_V[i] ^ SEED_K[i % SEED_K.length]);
  return s;
})();

const TOKEN_SECRET = process.env.TEXA_TOKEN_SECRET || crypto.createHash('sha256').update('texa-bb-play-secret-v1').digest();

function signPlayToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  return `${payload}.${sig}`;
}

function verifyPlayToken(token) {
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

function decryptXorBlock(html) {
  if (!html) return null;
  const km = /k\s*=\s*\[([0-9,\s]+)\]/.exec(html);
  const dm = /d\s*=\s*\[([0-9,\s]+)\]/.exec(html);
  if (!km || !dm) return null;
  const key = km[1].split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => !Number.isNaN(x));
  const data = dm[1].split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => !Number.isNaN(x));
  if (!key.length || !data.length) return null;
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = (data[i] ^ key[i % key.length]) & 255;
  return out.toString('utf8');
}

function decryptPayload(body, ticket) {
  const m = /"enc":"([^"]+)"/.exec(String(body || ''));
  if (!m) return body;
  let raw;
  try {
    raw = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  } catch {
    return body;
  }
  if (raw.length <= 48) return body;

  const payload = raw.subarray(16);
  const block = Buffer.alloc(52);
  crypto.createHash('sha256').update(BB_SEED + ticket).digest().copy(block, 0);
  raw.subarray(0, 16).copy(block, 32);

  const out = Buffer.alloc(payload.length);
  for (let pos = 0, counter = 0; pos < payload.length; pos += 32, counter++) {
    block.writeUInt32BE(counter >>> 0, 48);
    const stream = crypto.createHash('sha256').update(block).digest();
    const n = Math.min(32, payload.length - pos);
    for (let i = 0; i < n; i++) out[pos + i] = payload[pos + i] ^ stream[i];
  }
  return out.toString('utf8');
}

function foldAccents(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00d7/g, 'x');
}

function norm(s) {
  return foldAccents(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const _watchCache = new Map();
const WATCH_CACHE_TTL = 6 * 3600 * 1000;
let _cfBlockedUntil = 0;
const CF_COOLDOWN_MS = 3 * 60 * 1000;

function pickWatchHit(d, meta, name, isTv) {
  if (!d || !Array.isArray(d.results)) return null;
  const list = d.results.filter((it) => it && it.url && (it.media_type === 'tv') === isTv);
  for (const it of list) {
    if (meta.tmdbId && (String(it.id) === String(meta.tmdbId) || String(it.tmdb_id) === String(meta.tmdbId))) {
      return it.url;
    }
  }
  const wanted = norm(name);
  const wantedNoSp = wanted.replace(/\s+/g, '');
  let best = null;
  let bestScore = 0;
  for (const it of list) {
    const t = norm(it.title || it.name);
    const tNoSp = t.replace(/\s+/g, '');
    let score = 0;
    if (t === wanted) score = 100;
    else if (tNoSp && tNoSp === wantedNoSp) score = 95;
    else if (t.startsWith(wanted) || wanted.startsWith(t)) score = 60;
    if (score && meta.year && it.year && Math.abs(it.year - meta.year) <= 1) score += 20;
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 60 && best ? best.url : null;
}

async function searchWatchUrl(baseUrl, meta) {
  const isTv = Boolean(meta.isSeries);
  const cKey = `${baseUrl}|${isTv ? 'tv' : 'mv'}|${meta.tmdbId || norm(meta.title)}`;
  const cached = _watchCache.get(cKey);
  if (cached && Date.now() - cached.at < WATCH_CACHE_TTL) {
    return { url: cached.url, px: cached.px || null };
  }

  const st = pool.poolStatus();
  const coldPool = !st.directOk && st.totalGood === 0;
  if (coldPool && Date.now() < _cfBlockedUntil) return null;

  const bbSearchCands = pool.getSearchCandidates(9).map((px) => ({ px: pool.canonPx(px), fromBb: true }));
  const mrSearchCands = miruroPool.getFastNodes(24)
    .map((px) => pool.canonPx(px))
    .filter((px) => px && !bbSearchCands.some((b) => b.px === px))
    .slice(0, coldPool ? 3 : 7)
    .map((px) => ({ px, fromBb: pool.isVerifiedGood(px) }));
  const cands = [...bbSearchCands, ...mrSearchCands].slice(0, coldPool ? 3 : 14);

  const searchNames = [];
  for (const rawName of (meta.names || [meta.title])) {
    const folded = foldAccents(rawName).trim();
    if (folded && !/[^\x00-\x7F]/.test(folded) && !searchNames.includes(folded)) {
      searchNames.push(folded);
    } else if (rawName && !/[^\x00-\x7F]/.test(rawName) && !searchNames.includes(rawName)) {
      searchNames.push(rawName);
    }
  }
  if (!searchNames.length && meta.title) searchNames.push(foldAccents(meta.title) || meta.title);

  let cfSaw403 = false;
  const maxNames = coldPool ? 1 : searchNames.length;
  for (let ni = 0; ni < maxNames; ni++) {
    const name = searchNames[ni];
    const searchUrl = `${baseUrl}/api/search/multi?query=${encodeURIComponent(name)}`;
    const probes = [];
    probes.push((async () => {
      const r = await fetch(searchUrl, {
        headers: {
          'User-Agent': pool.UA,
          Accept: 'application/json, text/plain, */*',
          Referer: `${baseUrl}/`,
          'X-Requested-With': 'XMLHttpRequest',
        },
        signal: AbortSignal.timeout(coldPool ? 1500 : 2000),
      });
      if (r.status === 403 || r.headers.get('cf-mitigated')) cfSaw403 = true;
      if (r.ok) {
        const d = await r.json().catch(() => null);
        const u = pickWatchHit(d, meta, name, isTv);
        if (u) return { url: u, px: 'direct', fromBb: st.directOk };
      }
      throw new Error('direct-miss');
    })());
    for (const cand of cands) {
      const px = cand.px;
      probes.push((async () => {
        const client = pool.getSharedSession(px, baseUrl);
        try {
          const pr = await client.request(searchUrl, {
            headers: { Accept: 'application/json, text/plain, */*', Referer: `${baseUrl}/`, 'X-Requested-With': 'XMLHttpRequest' },
            timeoutMs: coldPool ? 1600 : 2200,
          }, 2);
          if (pr.status === 200) {
            if (cand.fromBb) pool.recordSearchOk(px, true);
            const d = JSON.parse(pr.body.toString('utf8'));
            const u = pickWatchHit(d, meta, name, isTv);
            if (u) return { url: u, px, fromBb: cand.fromBb };
          } else {
            if (pr.status === 403) cfSaw403 = true;
            if (cand.fromBb && pr.status >= 400) pool.recordSearchOk(px, false);
          }
        } catch (err) {
          const msg = String((err && err.message) || '');
          if (cand.fromBb && /eof|socket|timeout|CONNECT|ECONN|tls|socks5|hang up/i.test(msg)) {
            pool.recordSearchOk(px, false);
          }
        }
        throw new Error('search-miss');
      })());
    }
    const hit = probes.length
      ? await Promise.race([
          Promise.any(probes).catch(() => null),
          ...(coldPool ? [new Promise((r) => setTimeout(() => r(null), 1600))] : []),
        ])
      : null;

    if (hit && hit.url) {
      _cfBlockedUntil = 0;
      const preferPx = (hit.px === 'direct' && !st.directOk) || !hit.fromBb ? null : hit.px;
      _watchCache.set(cKey, { url: hit.url, px: preferPx, at: Date.now() });
      return { url: hit.url, px: preferPx };
    }
  }
  if (coldPool && (cfSaw403 || !cands.length || true)) {
    _cfBlockedUntil = Date.now() + CF_COOLDOWN_MS;
  }
  return null;
}

function parseQuality(raw) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('2160') || s.includes('4k')) return { height: 2160, label: '2160p', rank: 4 };
  if (s.includes('1440') || s.includes('2k')) return { height: 1440, label: '1440p', rank: 3.5 };
  if (s.includes('1080') || s.includes('full hd')) return { height: 1080, label: '1080p', rank: 3 };
  if (s.includes('720') || s.includes('hd')) return { height: 720, label: '720p', rank: 2 };
  if (s.includes('480')) return { height: 480, label: '480p', rank: 1 };
  if (s.includes('360')) return { height: 360, label: '360p', rank: 0 };
  return { height: 1080, label: '1080p', rank: 3 };
}

function parseVariantQuality(attrLine) {
  const s = String(attrLine || '');
  const resM = /\bRESOLUTION=(\d+)x(\d+)/i.exec(s);
  if (resM) {
    const w = parseInt(resM[1], 10);
    const h = parseInt(resM[2], 10);
    if (w >= 3600 || h >= 2000) return { height: 2160, label: '2160p', rank: 4 };
    if (w >= 2400 || h >= 1350) return { height: 1440, label: '1440p', rank: 3.5 };
    if (w >= 1800 || h >= 1000) return { height: 1080, label: '1080p', rank: 3 };
    if (w >= 1200 || h >= 680) return { height: 720, label: '720p', rank: 2 };
    if (w >= 800 || h >= 440) return { height: 480, label: '480p', rank: 1 };
    return { height: 360, label: '360p', rank: 0 };
  }
  const nameM = /\bNAME="([^"]+)"/i.exec(s);
  if (nameM) return parseQuality(nameM[1]);
  return { height: 1080, label: '1080p', rank: 3 };
}

const LANG_NAME_MAP = {
  en: 'English', eng: 'English', english: 'English',
  hi: 'Hindi', hin: 'Hindi', hindi: 'Hindi',
  bn: 'Bengali', ben: 'Bengali', bengali: 'Bengali', bangla: 'Bengali',
  ta: 'Tamil', tam: 'Tamil', tamil: 'Tamil',
  te: 'Telugu', tel: 'Telugu', telugu: 'Telugu',
  ml: 'Malayalam', mal: 'Malayalam', malayalam: 'Malayalam',
  kn: 'Kannada', kan: 'Kannada', kannada: 'Kannada',
  ja: 'Japanese', jpn: 'Japanese', japanese: 'Japanese',
  ko: 'Korean', kor: 'Korean', korean: 'Korean',
  es: 'Spanish', spa: 'Spanish', spanish: 'Spanish',
  fr: 'French', fra: 'French', fre: 'French', french: 'French',
  de: 'German', deu: 'German', ger: 'German', german: 'German',
  it: 'Italian', ita: 'Italian', italian: 'Italian',
  pt: 'Portuguese', por: 'Portuguese', portuguese: 'Portuguese',
  ru: 'Russian', rus: 'Russian', russian: 'Russian',
  ar: 'Arabic', ara: 'Arabic', arabic: 'Arabic',
  zh: 'Chinese', zho: 'Chinese', chi: 'Chinese', chinese: 'Chinese',
};

function normLangLabel(code, fallbackName) {
  const c = String(code || '').trim().toLowerCase().split(/[-_]/)[0];
  if (c && LANG_NAME_MAP[c]) return LANG_NAME_MAP[c];
  const raw = String(fallbackName || '').replace(/\b(?:5\.1|7\.1|2\.0|surround|aac|ac3|eac3|ddp?|dolby|atmos|stereo|audio|track)\b/gi, '').replace(/[^a-zA-Z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (raw) {
    const low = raw.toLowerCase();
    if (LANG_NAME_MAP[low]) return LANG_NAME_MAP[low];
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  }
  return '';
}

function inspectHlsPlaylist(text) {
  const lines = String(text || '').split(/\r?\n/);
  const audioTracks = [];
  const variantMap = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^#EXT-X-MEDIA:/i.test(line) && /\bTYPE=AUDIO\b/i.test(line)) {
      const langM = /\bLANGUAGE="([^"]+)"/i.exec(line);
      const nameM = /\bNAME="([^"]+)"/i.exec(line);
      const grpM = /\bGROUP-ID="([^"]+)"/i.exec(line);
      const label = normLangLabel(langM && langM[1], nameM && nameM[1]);
      audioTracks.push({
        lang: langM ? langM[1].toLowerCase() : '',
        name: nameM ? nameM[1] : '',
        groupId: grpM ? grpM[1] : '',
        label,
      });
    } else if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      const q = parseVariantQuality(line);
      const bwM = /\bBANDWIDTH=(\d+)/i.exec(line);
      const bw = bwM ? parseInt(bwM[1], 10) : 0;
      const existing = variantMap.get(q.height);
      if (!existing || bw > existing.bandwidth) {
        variantMap.set(q.height, { height: q.height, label: q.label, rank: q.rank, bandwidth: bw });
      }
    }
  }

  const distinctLangs = [];
  for (const t of audioTracks) {
    if (t.label && !distinctLangs.includes(t.label)) distinctLangs.push(t.label);
  }
  let audioLabel = 'Single Audio';
  if (audioTracks.length >= 2) {
    audioLabel = distinctLangs.length >= 2
      ? `Multi Audio (${distinctLangs.slice(0, 3).join(' • ')})`
      : 'Multi Audio';
  } else if (audioTracks.length === 1) {
    audioLabel = distinctLangs[0] || 'Single Audio';
  }

  const variants = [...variantMap.values()].sort((a, b) => b.rank - a.rank);
  return { isMaster: variants.length > 0, audioLabel, audioCount: audioTracks.length, variants };
}

function mapSubtitles(rawSubs) {
  const out = [];
  if (!Array.isArray(rawSubs)) return out;
  const seen = new Set();
  for (let i = 0; i < rawSubs.length; i++) {
    const s = rawSubs[i];
    if (!s || !s.url || seen.has(s.url)) continue;
    seen.add(s.url);
    out.push({
      id: `bb-${s.lang || 'sub'}-${i}`,
      url: s.url,
      lang: s.label ? `${s.label} (${s.lang || 'sub'})` : (s.lang || 'und'),
    });
  }
  return out;
}

function makeProxyUrl(publicBaseUrl, rawUrl, px, ref, isM3u8 = false, q = 0, isMaster = false, directSegs = false) {
  const token = signPlayToken({
    u: rawUrl,
    px,
    ref,
    ...(isM3u8 ? { m: 1 } : {}),
    ...(q ? { q } : {}),
    ...(directSegs ? { d: 1 } : {}),
  });
  const sub = isM3u8 ? (isMaster ? '/master.m3u8' : '/playlist.m3u8') : '';
  if (publicBaseUrl) return `${publicBaseUrl}/bb-play${sub}?t=${encodeURIComponent(token)}`;
  return `/bb-play${sub}?t=${encodeURIComponent(token)}`;
}

async function fetchPlaySession(baseUrl, playUrl, skipProxies = new Set(), preferPx = null, deadlineMs = 0) {
  let candidates = (await pool.getWorkingCandidates()).map((px) => pool.canonPx(px)).filter((px) => px && !skipProxies.has(px));
  const canonPrefer = preferPx ? pool.canonPx(preferPx) : null;
  if (canonPrefer && !skipProxies.has(canonPrefer)) {
    candidates = [canonPrefer, ...candidates.filter((px) => px !== canonPrefer)];
  }
  candidates = [...new Set(candidates)];
  if (!candidates.length) return null;

  let claimed = false;
  const tryOne = async (px, reqTmo) => {
    const t0 = Date.now();
    const client = pool.getSharedSession(px, baseUrl);
    try {
      const res = await client.request(playUrl, { headers: { Referer: `${baseUrl}/` }, timeoutMs: reqTmo }, 3);
      const html = res.body.toString('utf8');
      if (res.status === 200 && !/Quick check/i.test(html)) {
        const cfg = decryptXorBlock(html);
        const tm = cfg && /ticket:\s*"([^"]+)"/.exec(cfg);
        if (tm && tm[1]) {
          if (claimed) return null;
          const ticket = tm[1];
          const hdrs = {
            Accept: 'application/json, text/plain, */*',
            Referer: playUrl,
            Origin: baseUrl,
            'X-BB-Player': '1',
            'X-BB-Ticket': ticket,
          };
          const srcTmo = deadlineMs ? Math.max(900, Math.min(2000, deadlineMs - Date.now() - 400)) : 2000;
          const srcRes = await client.request(`${baseUrl}/api/player/sources`, { headers: hdrs, timeoutMs: srcTmo }, 2);
          if (srcRes.status === 429) {
            if (px !== 'direct') pool.markBadProxy(px, 12 * 60 * 1000);
            throw new Error('sources-429');
          }
          if (srcRes.status !== 200) {
            if (px !== 'direct') pool.markBadProxy(px, 3 * 60 * 1000);
            throw new Error(`sources-${srcRes.status}`);
          }
          let payload = null;
          try {
            payload = JSON.parse(decryptPayload(srcRes.body.toString('utf8'), ticket));
          } catch {
            if (px !== 'direct') pool.markBadProxy(px, 3 * 60 * 1000);
            throw new Error('sources-parse');
          }
          if (payload && payload.error === 'rate_limited') {
            if (px !== 'direct') pool.markBadProxy(px, 12 * 60 * 1000);
            throw new Error('rate-limited');
          }
          const servers = Array.isArray(payload && payload.servers) ? payload.servers : [];
          if (!servers.length) {
            if (px !== 'direct') pool.markBadProxy(px, 3 * 60 * 1000);
            throw new Error('sources-empty');
          }
          if (px !== 'direct') pool.recordGoodProxy(px, Date.now() - t0);
          if (!claimed) {
            claimed = true;
            return { px, ticket, playUrl, baseUrl, client, servers };
          }
          return null;
        }
      }
      if (px !== 'direct' && (res.status === 403 || res.status === 429 || /Quick check/i.test(html))) {
        pool.markBadProxy(px, res.status === 429 ? 12 * 60 * 1000 : 2 * 60 * 1000);
      }
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (px !== 'direct' && /eof|timeout|CONNECT|ECONNREFUSED|ECONNRESET|tls|socks5|hang up/i.test(msg)) {
        pool.markBadProxy(px, 2 * 60 * 1000);
      }
    }
    throw new Error('session-miss');
  };

  for (let i = 0; i < Math.min(candidates.length, 54); i += 6) {
    const rem = deadlineMs ? deadlineMs - Date.now() : 9000;
    if (i > 0 && deadlineMs && rem < 1400) break;
    const reqTmo = deadlineMs ? Math.max(1000, Math.min(2500, rem - 700)) : 2500;
    const batch = candidates.slice(i, i + 6);
    try {
      const winner = await Promise.any(batch.map((px) => tryOne(px, reqTmo)));
      if (winner) return winner;
    } catch { /* try next batch of 6 */ }
  }
  return null;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const _hlsInspectCache = new Map();
const HLS_INSPECT_TTL = 30 * 60 * 1000;
const _bbStreamCache = new Map();
const BB_STREAM_TTL = 90 * 1000;

function formatBbAudioLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Original Audio';
  const ma = /^multi[- ]?audio\s*\(([^)]+)\)$/i.exec(s);
  if (ma && ma[1]) {
    const parts = ma[1].split(/[\u2022,+/|]+/).map((x) => x.trim()).filter(Boolean);
    if (parts.length === 1) return parts[0];
    if (parts.length === 2) return 'Dual Audio';
    if (parts.length >= 3) return 'Multi Audio';
  }
  return s;
}

async function resolveWithSession(session, publicBaseUrl, meta = null, deadlineMs = 0) {
  const { px, ticket, playUrl, baseUrl, client } = session;
  const sessClient = client || pool.getSharedSession(px, baseUrl);
  const headers = {
    Accept: 'application/json, text/plain, */*',
    Referer: playUrl,
    Origin: baseUrl,
    'X-BB-Player': '1',
    'X-BB-Ticket': ticket,
  };

  try {
    // Ticket, /api/player/sources, /api/player/resolve, and stream playback MUST share
    // the same egress IP (px) — workers.dev / CDN tokens 403 on IP mismatch.
    let servers = Array.isArray(session.servers) ? session.servers : null;
    if (!servers) {
      const srcTmo = deadlineMs ? Math.max(1100, Math.min(2200, deadlineMs - Date.now() - 700)) : 2200;
      const srcRes = await sessClient.request(`${baseUrl}/api/player/sources`, { headers, timeoutMs: srcTmo }, 2);
      if (srcRes.status !== 200) {
        if (px !== 'direct') {
          pool.markBadProxy(px, srcRes.status === 429 ? 12 * 60 * 1000 : 3 * 60 * 1000);
        }
        return [];
      }
      let payload;
      try {
        payload = JSON.parse(decryptPayload(srcRes.body.toString('utf8'), ticket));
      } catch {
        if (px !== 'direct') pool.markBadProxy(px);
        return [];
      }
      if (payload && payload.error === 'rate_limited') {
        if (px !== 'direct') pool.markBadProxy(px, 12 * 60 * 1000);
        return [];
      }
      servers = Array.isArray(payload && payload.servers) ? payload.servers : [];
    }
    if (!servers.length) {
      if (px !== 'direct') pool.markBadProxy(px);
      return [];
    }

    // Pipelined Phase 1 + Phase 2: resolve up to 9 servers over the keep-alive tunnel
    // and immediately inspect each HLS master.m3u8 as soon as its URL resolves (saving ~1.4s).
    const resolvedItems = [];
    const inspectPromises = [];
    const softDeadline = deadlineMs ? Math.max(Date.now() + 800, deadlineMs - 160) : (Date.now() + 3400);
    const p1Cap = Math.max(850, Math.min(2000, softDeadline - Date.now() - 350));

    const inspectOneHls = async (it) => {
      const cKey = `${playUrl}|${it.serverLabel}`;
      const cached = _hlsInspectCache.get(cKey);
      if (cached && Date.now() - cached.at < HLS_INSPECT_TTL) {
        it.inspect = cached.info;
        return;
      }
      const remMs = softDeadline - Date.now() - 40;
      if (remMs < 350) return;
      try {
        const pr = await pool.fetchFollowPooled(px, it.rawUrl, {
          headers: { Referer: `${baseUrl}/`, Origin: baseUrl },
          timeoutMs: Math.max(500, Math.min(1450, remMs)),
        }, 5);
        if (pr.status >= 200 && pr.status < 300) {
          const txt = pr.body.toString('utf8');
          if (txt.trimStart().startsWith('#EXTM3U')) {
            const info = inspectHlsPlaylist(txt);
            it.inspect = info;
            _hlsInspectCache.set(cKey, { info, at: Date.now() });
          } else {
            it.dead = true;
          }
        } else if (pr.status >= 400) {
          it.dead = true;
        }
      } catch (err) {
        if (/too many redirects|CONNECT 4/i.test(String((err && err.message) || ''))) {
          it.dead = true;
        }
        it.peekErr = true;
      }
    };

    const resolveAll = mapWithConcurrency(servers.slice(0, 9), 9, async (sv, idx) => {
      if (!sv || !sv.source_url) return;
      const resolveUrl = `${baseUrl}/api/player/resolve?src=${encodeURIComponent(sv.source_url)}`;
      try {
        const r = await sessClient.request(resolveUrl, { headers, timeoutMs: Math.min(2300, p1Cap + 400) }, 2);
        if (r.status !== 200) return;
        const data = JSON.parse(decryptPayload(r.body.toString('utf8'), ticket));
        if (!data || !data.ok || (!data.url && !(Array.isArray(data.qualities) && data.qualities.length))) {
          return;
        }

        const serverLabel = sv.label || `Server ${idx + 1}`;
        const subs = mapSubtitles(data.subtitles);
        const probeDirectCandidate = async (u) => {
          if (px === 'direct') return true;
          if (!u || /\.workers\.dev(?:$|[/?#])/i.test(u)) return false;
          try {
            const dr = await fetch(u, {
              headers: { 'User-Agent': pool.UA, Referer: `${baseUrl}/`, Origin: baseUrl, Range: 'bytes=0-0' },
              signal: AbortSignal.timeout(700),
            });
            try { if (dr.body && dr.body.cancel) await dr.body.cancel(); } catch { /* ignore */ }
            return dr.status === 200 || dr.status === 206;
          } catch {
            return false;
          }
        };

        if (Array.isArray(data.qualities) && data.qualities.length > 0) {
          for (const qItem of data.qualities) {
            if (!qItem || !qItem.url) continue;
            const q = parseQuality(qItem.label || sv.quality || data.quality);
            const item = {
              rank: q.rank,
              qualityLabel: q.label,
              serverLabel,
              rawUrl: qItem.url,
              type: data.type || 'progressive',
              subs,
              directStream: px === 'direct',
            };
            resolvedItems.push(item);
            if (!item.directStream && qItem.url && !/\.workers\.dev(?:$|[/?#])/i.test(qItem.url)) {
              inspectPromises.push(probeDirectCandidate(qItem.url).then((ok) => { if (ok) item.directStream = true; }));
            }
          }
        } else if (data.url) {
          const q = parseQuality(sv.quality || data.quality);
          const item = {
            rank: q.rank,
            qualityLabel: q.label,
            qualityHeight: q.height,
            serverLabel,
            rawUrl: data.url,
            type: data.type || 'hls',
            subs,
            directStream: px === 'direct',
          };
          resolvedItems.push(item);
          if (item.type === 'hls') {
            inspectPromises.push(inspectOneHls(item));
          }
          if (!item.directStream && data.url && !/\.workers\.dev(?:$|[/?#])/i.test(data.url)) {
            inspectPromises.push(probeDirectCandidate(data.url).then((ok) => { if (ok) item.directStream = true; }));
          }
        }
      } catch { /* ignore slow/dropped server */ }
    });

    await Promise.race([
      resolveAll.then(async () => {
        const verifiedReady = () => resolvedItems.filter((it) => it.type !== 'hls' || it.inspect).length;
        if (verifiedReady() >= 6) {
          await Promise.race([
            Promise.all(inspectPromises),
            new Promise((r) => setTimeout(r, 280)),
          ]);
        } else {
          await Promise.race([
            Promise.all(inspectPromises),
            new Promise((r) => setTimeout(r, Math.max(300, Math.min(700, softDeadline - Date.now())))),
          ]);
        }
      }),
      new Promise((r) => setTimeout(r, Math.max(350, softDeadline - Date.now()))),
    ]);

    if (!resolvedItems.length) return [];

    // Share richest subtitle set across resolved servers of the same episode when a mirror (e.g. Yildun) omits subtitles
    let bestSubs = [];
    for (const it of resolvedItems) {
      if (!it.dead && Array.isArray(it.subs) && it.subs.length > bestSubs.length) {
        bestSubs = it.subs;
      }
    }
    if (bestSubs.length) {
      for (const it of resolvedItems) {
        if (!it.dead && (!Array.isArray(it.subs) || !it.subs.length)) {
          it.subs = bestSubs;
        }
      }
    }

    const hlsItems = resolvedItems.filter((it) => it.type === 'hls');
    const verifiedHlsCount = hlsItems.filter((it) => !it.dead && it.inspect).length;
    if (verifiedHlsCount >= 2) {
      for (const it of hlsItems) {
        if (!it.inspect) it.dead = true;
      }
    }

    const flat = [];
    for (const it of resolvedItems) {
      if (it.dead) continue;
      if (it.type !== 'hls') {
        flat.push({ ...it, pinnedHeight: 0, audioLabel: 'Single Audio' });
        continue;
      }
      const info = it.inspect;
      const audioLabel = (info && info.audioLabel) || 'Single Audio';
      if (info && info.isMaster && info.variants.length > 0) {
        const top = info.variants.slice().sort((a, b) => (b.rank - a.rank) || (b.height - a.height) || (b.bandwidth - a.bandwidth))[0];
        flat.push({
          rank: top.rank,
          qualityLabel: top.label,
          pinnedHeight: 0,
          serverLabel: it.serverLabel,
          rawUrl: it.rawUrl,
          type: 'hls',
          audioLabel,
          subs: it.subs,
          directStream: Boolean(it.directStream),
        });
      } else {
        flat.push({ ...it, pinnedHeight: 0, audioLabel });
      }
    }

    flat.sort((a, b) => b.rank - a.rank);
    if (flat.length > 0) {
      if (_bbStreamCache.size >= 150) _bbStreamCache.delete(_bbStreamCache.keys().next().value);
      _bbStreamCache.set(playUrl, { at: Date.now(), px, baseUrl, flat });
    }
    return buildBbCardsFromFlat(flat, px, baseUrl, publicBaseUrl, meta);
  } catch {
    return [];
  }
}

function buildBbCardsFromFlat(flat, px, baseUrl, publicBaseUrl, meta) {
  const seenKeys = new Set();
  const streams = [];
  const headLine = `\u29c9 ${(meta && meta.title) || 'BingeBang'}${meta && meta.year ? ` | ${meta.year} |` : ' |'}`;
  const epLine = meta && meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';
  for (const item of flat) {
    const dedupeKey = `${item.rawUrl}|${item.pinnedHeight || 0}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const isDirect = px === 'direct' || Boolean(item.directStream);
    const useDirectUrl = isDirect && item.type !== 'hls';
    const playProxyUrl = useDirectUrl
      ? item.rawUrl
      : makeProxyUrl(publicBaseUrl, item.rawUrl, isDirect ? 'direct' : px, baseUrl, item.type === 'hls', item.pinnedHeight, item.type === 'hls', isDirect);
    const qNum = String(item.qualityLabel || '').replace(/[^0-9]/g, '') || 'Auto';
    const rawAudio = String(item.audioLabel || 'Single Audio');
    const audioDisp = formatBbAudioLabel(rawAudio);
    const modeTag = item.type === 'hls' ? 'HLS' : 'MP4';
    const metaBits = [audioDisp, modeTag].filter(Boolean).join(' \u00b7 ');
    const srcLine = ` \u2318 BingeBang${metaBits ? ` \u2317 ${metaBits}` : ''}${item.serverLabel ? ` \u2022 ${item.serverLabel}` : ''}`;
    const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');
    streams.push({
      name: `\u25a5 ${qNum} \u25a5`,
      title: cardText,
      description: cardText,
      quality: qNum === 'Auto' ? '' : qNum,
      _src: 'BingeBang',
      _srv: item.serverLabel,
      _lang: rawAudio,
      _q: qNum === 'Auto' ? '' : qNum,
      url: playProxyUrl,
      ...(item.subs.length ? { subtitles: item.subs } : {}),
      behaviorHints: {
        notWebReady: useDirectUrl ? true : false,
        ...(useDirectUrl ? {
          proxyHeaders: {
            request: {
              Referer: `${baseUrl}/`,
              Origin: baseUrl,
              'User-Agent': pool.UA,
            },
          },
        } : {}),
        filename: item.type === 'hls' ? 'bingebang.m3u8' : 'bingebang.mp4',
        bingeGroup: `texa-bingebang-${item.serverLabel}-${item.qualityLabel}`,
      },
    });
  }
  return streams;
}

async function getBingeBangStreams(meta, publicBaseUrl, deadlineMs = 0) {
  if (!meta) return [];
  const ps = pool.poolStatus ? pool.poolStatus() : null;
  const coldPool = ps && !ps.directOk && ps.totalGood === 0;
  if (coldPool && Date.now() < _cfBlockedUntil) return [];
  const mrCount = miruroPool && miruroPool.getFastNodes ? miruroPool.getFastNodes(1).length : 0;
  if (coldPool && mrCount === 0) return [];
  if (coldPool && !process.env.BB_FORCE_COLD_SEARCH) {
    // When bingebang.sx is Cloudflare-JS-challenged across all IPs (totalGood === 0),
    // skip slow cold search attempts until bb-pool-daemon verifies a working exit.
    _cfBlockedUntil = Date.now() + CF_COOLDOWN_MS;
    return [];
  }
  let searchHit = null;
  let activeBase = MIRRORS[0];
  const maxMirrors = coldPool ? 1 : Math.min(MIRRORS.length, 2);
  for (let mIdx = 0; mIdx < maxMirrors; mIdx++) {
    const baseUrl = MIRRORS[mIdx];
    searchHit = await searchWatchUrl(baseUrl, meta);
    if (searchHit && searchHit.url) {
      activeBase = baseUrl;
      break;
    }
    if (coldPool && Date.now() < _cfBlockedUntil) break;
    if (deadlineMs && deadlineMs - Date.now() < 3800) break;
  }
  if (!searchHit || !searchHit.url) return [];

  const watchPath = searchHit.url;
  const playBase = `${activeBase}${watchPath.startsWith('/') ? '' : '/'}${watchPath}`.replace('/watch/', '/play/');
  const playUrl = meta.isSeries ? `${playBase}/${meta.season}/${meta.episode}` : playBase;

  const cachedRes = _bbStreamCache.get(playUrl);
  if (cachedRes && Date.now() - cachedRes.at < BB_STREAM_TTL && cachedRes.flat.length > 0) {
    return buildBbCardsFromFlat(cachedRes.flat, cachedRes.px, cachedRes.baseUrl, publicBaseUrl, meta);
  }

  const triedProxies = new Set();
  let best = [];
  for (let tryIdx = 0; tryIdx < 2; tryIdx++) {
    const rem = deadlineMs ? deadlineMs - Date.now() : 9000;
    if (tryIdx > 0 && deadlineMs && rem < 2000) break;
    const session = await fetchPlaySession(activeBase, playUrl, triedProxies, tryIdx === 0 ? searchHit.px : null, deadlineMs);
    if (!session) break;
    triedProxies.add(session.px);

    const remAfterSess = deadlineMs ? deadlineMs - Date.now() : 9000;
    const tryDeadline = (tryIdx === 0 && deadlineMs && remAfterSess > 3800)
      ? Math.min(deadlineMs, Date.now() + 3400)
      : deadlineMs;
    const streams = await resolveWithSession(session, publicBaseUrl, meta, tryDeadline);
    if (streams.length >= 4) return streams;
    if (streams.length > best.length) best = streams;
  }
  return best;
}

function normalizeStreamInfName(infLine, label) {
  if (/\bNAME="[^"]*"/i.test(infLine)) {
    return infLine.replace(/\bNAME="[^"]*"/i, `NAME="${label}"`);
  }
  return `${infLine},NAME="${label}"`;
}

function rewriteMediaUri(line, finalUrl, px, ref, publicBaseUrl, directSegs = false) {
  const isMediaPlaylist = /^#EXT-X-MEDIA:/i.test(line.trim()) && /URI="/i.test(line);
  return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
    try {
      const abs = new URL(uri, finalUrl).href;
      const isM3u8 = isMediaPlaylist || /\.m3u8(?:$|[?#])/i.test(abs);
      if (directSegs && !isM3u8) return `URI="${abs}"`;
      return `URI="${makeProxyUrl(publicBaseUrl, abs, px, ref, isM3u8, 0, false, directSegs)}"`;
    } catch {
      return _m;
    }
  });
}

function rewriteM3u8(playlistText, finalUrl, px, ref, publicBaseUrl, targetQuality = 0, directSegs = false) {
  const lines = String(playlistText || '').split(/\r?\n/);
  const wantedH = Number(targetQuality) || 0;

  if (wantedH > 0 && lines.some((l) => /^#EXT-X-STREAM-INF:/i.test(l.trim()))) {
    const headers = [];
    const mediaLines = [];
    const variants = [];
    let seenBody = false;

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      if (/^#EXT-X-STREAM-INF:/i.test(trimmed)) {
        seenBody = true;
        let uriLine = '';
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) {
          j++;
        }
        if (j < lines.length) {
          uriLine = lines[j].trim();
          i = j;
        }
        if (uriLine) {
          const q = parseVariantQuality(trimmed);
          const bwM = /\bBANDWIDTH=(\d+)/i.exec(trimmed);
          const audM = /\bAUDIO="([^"]+)"/i.exec(trimmed);
          variants.push({
            infLine: trimmed,
            uriLine,
            q,
            bw: bwM ? parseInt(bwM[1], 10) : 0,
            audioGroup: audM ? audM[1] : '',
          });
        }
      } else if (/^#EXT-X-MEDIA:/i.test(trimmed)) {
        seenBody = true;
        mediaLines.push(trimmed);
      } else if (!seenBody && trimmed.startsWith('#')) {
        headers.push(trimmed);
      }
    }

    if (variants.length > 0) {
      variants.sort((a, b) => {
        const da = Math.abs(a.q.height - wantedH);
        const db = Math.abs(b.q.height - wantedH);
        if (da !== db) return da - db;
        return b.bw - a.bw;
      });
      const chosen = variants[0];
      const keptMedia = mediaLines.filter((ml) => {
        if (!/\bTYPE=AUDIO\b/i.test(ml) || !chosen.audioGroup) return true;
        const gm = /\bGROUP-ID="([^"]+)"/i.exec(ml);
        return !gm || gm[1] === chosen.audioGroup;
      });
      const out = [
        ...headers,
        ...keptMedia.map((ml) => rewriteMediaUri(ml, finalUrl, px, ref, publicBaseUrl, directSegs)),
        normalizeStreamInfName(chosen.infLine, chosen.q.label),
      ];
      try {
        const abs = new URL(chosen.uriLine, finalUrl).href;
        out.push(makeProxyUrl(publicBaseUrl, abs, px, ref, true, 0, false, directSegs));
      } catch {
        out.push(chosen.uriLine);
      }
      return out.join('\n');
    }
  }

  const out = [];
  const hasDefaultAudio = lines.some((ln) => /^#EXT-X-MEDIA:/i.test(ln.trim()) && /\bTYPE=AUDIO\b/i.test(ln) && /\bDEFAULT=YES\b/i.test(ln));
  let promotedAudioDefault = false;
  let nextLineIsPlaylist = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      nextLineIsPlaylist = /^#EXT-X-STREAM-INF:/i.test(trimmed);
      let baseLine = nextLineIsPlaylist
        ? normalizeStreamInfName(line, parseVariantQuality(trimmed).label)
        : line;
      if (!hasDefaultAudio && !promotedAudioDefault && /^#EXT-X-MEDIA:/i.test(trimmed) && /\bTYPE=AUDIO\b/i.test(trimmed)) {
        promotedAudioDefault = true;
        if (/\bDEFAULT=NO\b/i.test(baseLine)) baseLine = baseLine.replace(/\bDEFAULT=NO\b/i, 'DEFAULT=YES');
        else if (!/\bDEFAULT=/i.test(baseLine)) baseLine = `${baseLine},DEFAULT=YES`;
      }
      out.push(rewriteMediaUri(baseLine, finalUrl, px, ref, publicBaseUrl, directSegs));
      continue;
    }
    try {
      const abs = new URL(trimmed, finalUrl).href;
      const isM3u8Target = nextLineIsPlaylist || /\.m3u8(?:$|[?#])/i.test(abs);
      nextLineIsPlaylist = false;
      out.push(directSegs && !isM3u8Target ? abs : makeProxyUrl(publicBaseUrl, abs, px, ref, isM3u8Target, 0, false, directSegs));
    } catch {
      nextLineIsPlaylist = false;
      out.push(line);
    }
  }
  return out.join('\n');
}

module.exports = {
  getBingeBangStreams,
  decryptXorBlock,
  decryptPayload,
  signPlayToken,
  verifyPlayToken,
  rewriteM3u8,
  parseQuality,
  parseVariantQuality,
  inspectHlsPlaylist,
  mapSubtitles,
};
