'use strict';

const CYNEVA_API = (process.env.CYNEVA_API || 'https://api.cyneva.space').replace(/\/+$/, '');
const CYNEVA_REF = 'https://cyneva.space';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

const LANG_MAP = {
  en: 'eng', eng: 'eng',
  es: 'spa', spa: 'spa',
  fr: 'fra', fra: 'fra',
  de: 'deu', deu: 'deu',
  it: 'ita', ita: 'ita',
  pt: 'por', por: 'por',
  ru: 'rus', rus: 'rus',
  ar: 'ara', ara: 'ara',
  hi: 'hin', hin: 'hin',
  bn: 'ben', ben: 'ben',
  ja: 'jpn', jpn: 'jpn',
  ko: 'kor', kor: 'kor',
  zh: 'zho', zho: 'zho',
  tr: 'tur', tur: 'tur',
  id: 'ind', ind: 'ind',
  vi: 'vie', vie: 'vie',
  th: 'tha', tha: 'tha',
};

function absApiUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return `${CYNEVA_API}${s.startsWith('/') ? '' : '/'}${s}`;
}

function parseQuality(qRaw, idRaw = '') {
  const m = /(\d{3,4})p?/i.exec(`${qRaw || ''} ${idRaw || ''}`);
  return m ? Number(m[1]) : 0;
}

async function fetchStreamsJson(url, timeoutMs) {
  const t0 = Date.now();
  const budget = Math.max(2500, Number(timeoutMs) || 9000);
  const run = async (ms) => {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Origin: CYNEVA_REF,
        Referer: `${CYNEVA_REF}/`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(Math.max(1800, ms)),
    });
    if (!res.ok) throw new Error(`cy-http-${res.status}`);
    return res.json();
  };
  try {
    return await run(Math.min(budget, 8800));
  } catch (err) {
    const rem = budget - (Date.now() - t0);
    if (rem >= 1200) return await run(rem);
    throw err;
  }
}

async function probeM3u8(url, timeoutMs = 2400) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Origin: CYNEVA_REF,
        Referer: `${CYNEVA_REF}/`,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(1100, timeoutMs)),
    });
    if (res.status === 429) return 'ok';
    if (!res.ok) return 'bad';
    const txt = await res.text();
    return txt.includes('#EXTM3U') ? 'ok' : 'bad';
  } catch {
    return 'timeout';
  }
}

function buildCyTitle(meta, provLabel) {
  const yr = meta.year ? ` | ${meta.year} |` : '';
  const l1 = `\u29c9 ${meta.title}${yr}`;
  const l2 = meta.isSeries ? ` \u23e3 S${meta.season}E${meta.episode}\n` : '';
  const l3 = ` \u2318 Cyneva \u2022 ${provLabel}`;
  return `${l1}\n${l2}${l3}`;
}

async function getCynevaStreams(meta, deadlineMs) {
  if (!meta || !meta.tmdbId) return [];
  const t0 = Date.now();
  const rem = () => Math.max(900, (deadlineMs || (t0 + 9500)) - Date.now() - 180);

  const apiUrl = meta.isSeries
    ? `${CYNEVA_API}/api/v1/streams/tv/${meta.tmdbId}?season=${meta.season || 1}&episode=${meta.episode || 1}`
    : `${CYNEVA_API}/api/v1/streams/movie/${meta.tmdbId}`;

  let data;
  try {
    data = await fetchStreamsJson(apiUrl, Math.min(9000, rem()));
  } catch {
    return [];
  }
  const rawSources = Array.isArray(data && data.sources) ? data.sources : [];
  if (!rawSources.length) return [];

  const subtitles = Array.isArray(data && data.subtitles)
    ? data.subtitles
        .filter((s) => s && s.url)
        .slice(0, 36)
        .map((s, idx) => {
          const code = String(s.lang || 'en').toLowerCase().split(/[-_]/)[0];
          return {
            id: s.id || `cy-sub-${idx}`,
            url: absApiUrl(s.url),
            lang: LANG_MAP[code] || (code.length === 3 ? code : 'eng'),
          };
        })
    : [];

  // Keep >=720p (or Auto); prefer non-vidrock sources first, fall back to all sources if none
  const nonVr = rawSources.filter((s) => {
    if (!s || !s.url) return false;
    const q = parseQuality(s.quality, s.id);
    if (q > 0 && q < 720) return false;
    return !/^vidrock:/i.test(String(s.id || ''));
  });
  const vrOnly = rawSources.filter((s) => {
    if (!s || !s.url) return false;
    const q = parseQuality(s.quality, s.id);
    if (q > 0 && q < 720) return false;
    return /^vidrock:/i.test(String(s.id || ''));
  });
  const filtered = [...nonVr, ...vrOnly];

  const checked = await Promise.all(filtered.slice(0, 10).map(async (s) => {
    const u = absApiUrl(s.url);
    if (!u) return null;
    if (rem() >= 1200) {
      const st = await probeM3u8(u, Math.min(2200, rem()));
      if (st === 'bad') return null;
      if (st === 'timeout' && s.contentCheck !== 'ok') return null;
    } else if (s.contentCheck && s.contentCheck !== 'ok') {
      return null;
    }
    const q = parseQuality(s.quality, s.id);
    const qBadge = q >= 720 ? String(q) : 'Auto';
    const provLabel = String(s.providerLabel || s.serverName || s.providerId || 'Direct').trim();
    const title = buildCyTitle(meta, provLabel);
    const card = {
      name: `\u25a5 ${qBadge} \u25a5`,
      title,
      description: title,
      url: u,
      _src: 'Cyneva',
      _txSrc: 'cy',
      _srv: provLabel,
      _lang: meta.originalLanguage || '',
      quality: q >= 720 ? String(q) : '',
      behaviorHints: {
        notWebReady: false,
        bingeGroup: `cy|${String(s.providerId || 'direct').toLowerCase()}|${qBadge}`,
      },
      headers: { 'User-Agent': UA },
    };
    if (subtitles.length) card.subtitles = subtitles;
    return card;
  }));

  const out = checked.filter(Boolean);
  out.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));
  return out;
}

module.exports = {
  CYNEVA_API,
  absApiUrl,
  parseQuality,
  getCynevaStreams,
};
