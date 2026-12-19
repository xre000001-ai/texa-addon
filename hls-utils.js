'use strict';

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
  return {
    isMaster: variants.length > 0,
    variants,
    audioTracks,
    distinctLangs,
    audioLabel,
  };
}

module.exports = { parseQuality, parseVariantQuality, inspectHlsPlaylist };
