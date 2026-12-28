'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const { createServer, BASE_MANIFEST, getPublicBaseUrl } = require('./server');
const {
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
} = require('./4khdhub-source');
const {
  decryptUrl: vrDecryptUrl,
  signVrToken,
  verifyVrToken,
  rewriteVrM3u8,
} = require('./vidrock-source');
const { absApiUrl: cyAbsUrl, parseQuality: cyParseQuality } = require('./cyneva-source');
const {
  parseSearchResults,
  pickBestResult,
  parseSeasonButtons,
  mapTmdbEpisodeToAnimeSalt,
  rewriteAsMasterM3u8,
  normalizeSrtToVtt,
  attachMpCdnToken,
  decryptMpEnc,
  signAsToken,
  verifyAsToken,
} = require('./animesalt-source');
const {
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
} = require('./miruro-source');
const miruroPool = require('./miruro-pool');

async function runUnitTests() {
  console.log('1. Unit: 4kHdHub strict 10Gbps exclusion + FSL/FSLv2/decoy extraction...');
  assert.equal(isForbidden10Gbps('Download [Server : 10Gbps]', 'https://pixel.hubcloud.mov/?id=abc'), true);
  assert.equal(isForbidden10Gbps('Download File', 'https://gpdl.hubcloud.mov/?id=abc'), true);
  assert.equal(isForbidden10Gbps('Download [Server : 10Gbps]', 'https://hubcloud.mov/re/testzip.php?id=123'), true);
  assert.equal(isForbidden10Gbps('Download File [35.55 GB]', 'https://hubcloud-dl.sumitbotdl1.workers.dev/abc/Inception.mkv'), false);

  const watchB64 = Buffer.from('https://cdn99.r2.cloudflarestorage.com/hub/WatchOnline.mkv', 'utf8').toString('base64');
  const mockHubCloudHtml = `
    <div class="card-header">Inception.2010.2160p.UHD.BluRay.x265.10bit.HDR.DDP5.1-4KHDHub.mkv</div>
    <table><tr><td>File Size :</td><td>35.55 GB</td></tr></table>
    <a href="https://pixel.hubcloud.mov/?id=bad10g">Download [Server : 10Gbps]</a>
    <a href="https://gpdl.hubcloud.mov/?id=bad10g2">Download [10Gbps Server]</a>
    <a href="https://hubcloud.mov/re/testzip.php?id=badzip">Download [Server : 10Gbps]</a>
    <a href="https://hubcloud-dl.sumitbotdl1.workers.dev/abc/Inception.4kHdHub.Com.mkv">Download File [35.55 GB]</a>
    <a href="https://cee4a5cf74935f8a680f710564b4282f.r2.cloudflarestorage.com/hub/file1-4kHdHub.Com.mkv">Download [FSL Server]</a>
    <a href="https://556138dca7367763ed46eecaa4284eca.r2.cloudflarestorage.com/hub3/file2-HDHub4u.Tv.mkv">Download [FSLv2 Server]</a>
    <a id="pxl-1" href="https://pixeldrain.dev/u/negn6f">Download [PixelServer : 2]</a>
    <script>var pxl = "https://pixeldrain.dev/u/AbCdEf12";</script>
    <a href="https://hbplay.pages.dev/?u=${watchB64}">Watch Online</a>
    <a href="https://storage.googleapis.com/photos-web-downloads-anonymous/item1">Download [ZipDisk Server]</a>
    <a href="https://t.me/hubcloudreport">@Telegram Group</a>
  `;
  const parsed = parseHubCloudFinalPage(mockHubCloudHtml, 'https://gamerxyt.com/hubcloud.php?id=1', '2160P', '35.55 GB', 148);
  const urls = parsed.map((x) => x.stream.url);
  assert.equal(urls.some((u) => /10gbps|pixel\.hubcloud|gpdl\.hubcloud|testzip\.php/i.test(u)), false, '10Gbps leaked!');
  assert.equal(urls.some((u) => /negn6f/i.test(u)), false, 'PixelDrain decoy negn6f leaked!');
  assert.equal(urls.some((u) => /workers\.dev/.test(u)), true, 'Workers server missing');
  assert.equal(parsed.some((x) => x.server === 'FSL'), true, 'FSL label missing');
  assert.equal(parsed.some((x) => x.server === 'FSLv2'), true, 'FSLv2 label missing');
  assert.equal(urls.some((u) => /WatchOnline\.mkv/.test(u)), true, 'Watch Online R2 decode missing');
  assert.equal(urls.some((u) => /pixeldrain\.dev\/api\/file\/AbCdEf12/.test(u)), true, 'PixelDrain missing');
  assert.equal(urls.some((u) => /storage\.googleapis\.com/.test(u)), true, 'ZipDisk missing');
  assert.equal(parsed.length, 6);
  const fslEntry = parsed.find((x) => x.server === 'FSL');
  assert.ok(fslEntry, 'FSL entry missing');
  assert.equal(fslEntry.stream.name, '\u25a5 2160 \u25a5', 'Expected Vidy-format name badge');
  assert.equal(fslEntry.stream.behaviorHints.notWebReady, false, 'Direct MKV streams must set notWebReady: false');
  assert.ok(fslEntry.stream.behaviorHints.proxyHeaders.request['User-Agent'], 'User-Agent header missing');
  assert.equal(fslEntry.stream.behaviorHints.proxyHeaders.request.Referer, undefined, 'Direct R2/Workers streams should not force Referer');
  assert.match(fslEntry.stream.title, /^\u29c9 Inception \| 2010 \|\n \u2318 4kHdHub \u2317 .*10Bit.*HDR.*DDP 5\.1.* \u2022 FSL$/);
  assert.equal(fslEntry.stream.description, fslEntry.stream.title);

  console.log('2. Unit: VidRock AES-GCM/token/M3U8 & Cyneva URL/quality...');
  const vrTok = signVrToken({ u: 'https://example.com/master.m3u8', k: 'pl' });
  assert.equal(verifyVrToken(vrTok).u, 'https://example.com/master.m3u8');
  assert.equal(verifyVrToken(vrTok + 'tamper'), null);
  const vrRw = rewriteVrM3u8('#EXTM3U\n#EXTINF:5.0,\nhttps://planetaryodyssey.xyz/seg/abc', 'https://planetaryodyssey.xyz/m.m3u8', 'http://127.0.0.1:7000');
  assert.ok(vrRw.includes('/vr-play/seg.ts?t='));
  assert.equal(cyAbsUrl('/api/v1/proxy/hls/x'), 'https://api.cyneva.space/api/v1/proxy/hls/x');
  assert.equal(cyParseQuality('2160p', ''), 2160);
  assert.equal(typeof vrDecryptUrl, 'function');

  assert.equal(getPublicBaseUrl({ headers: { host: '293c2a7d7dd6-texa' }, socket: {} }), 'https://293c2a7d7dd6-texa.baby-beamup.club');
  assert.equal(getPublicBaseUrl({ headers: { host: '127.0.0.1:7000' }, socket: {} }), 'http://127.0.0.1:7000');

  console.log('2b. Unit: 4kHdHub series episode boundary, ZipDisk host classification, ZIP/error byte guard & strict workers verify...');
  const seriesHtml = `
    <div class="episode-item">
      <div class="episode-title">Season 1 - S01</div>
      <div class="episode-download-item">Episode-1 <a href="https://hubcloud.mov/drive/ep1">HubCloud</a></div>
      <div class="episode-download-item">Episode-10 <a href="https://hubcloud.mov/drive/ep10">HubCloud</a></div>
      <div class="episode-download-item">S01E11 1080p <a href="https://hubcloud.mov/drive/ep11">HubCloud</a></div>
    </div>
  `;
  const ep1Items = extractDownloadItems(seriesHtml, { isSeries: true, season: 1, episode: 1 }, 'https://4khdhub.one/s/');
  assert.equal(ep1Items.length, 1, 'S01E01 must not match Episode-10 or S01E11');
  assert.ok(ep1Items[0].links[0].href.endsWith('/ep1'));

  assert.equal(classifyServerHost('Download [ZipDisk Server]', 'https://ddl2.cloudserver-1692958882.workers.dev/1398/x.mkv'), 'ZipDisk');
  assert.equal(classifyServerHost('Download File [35 GB]', 'https://old-art.workers.dev/abc/x.mkv'), 'CF-Workers');
  assert.equal(classifyServerHost('Download [T3 Server]', 'https://hubcloud.mov/drive/t3dl.php?id=eey16wdu2mmdoeb'), 'T3');

  assert.equal(isBadHeaderBytes(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x2d])), true, 'Must reject PK ZIP header');
  assert.equal(isBadHeaderBytes(Buffer.from([0x52, 0x61, 0x72, 0x21])), true, 'Must reject RAR header');
  assert.equal(isBadHeaderBytes(Buffer.from('{"error":{"code":403}}')), true, 'Must reject JSON error header');
  assert.equal(isBadHeaderBytes(Buffer.from('<!DOCTYPE html><html>')), true, 'Must reject HTML error header');
  assert.equal(isBadHeaderBytes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0xa3])), false, 'Must allow EBML/Matroska header');

  // Mock fetch to verify strict verifyPlayableStream rejects 255-only/quota-403 workers & x-zip archives
  const origFetch = global.fetch;
  try {
    global.fetch = async (url, opts) => {
      const rng = (opts && opts.headers && opts.headers.Range) || '';
      if (String(url).includes('quota-flaky.workers.dev')) {
        if (rng === 'bytes=0-255') {
          return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), { status: 206, headers: { 'content-type': 'video/x-matroska' } });
        }
        if (rng === 'bytes=0-') {
          return new Response('{"error":{"code":403,"message":"The download quota for this file has been exceeded."}}', { status: 403, headers: { 'content-type': 'text/html' } });
        }
      }
      if (String(url).includes('zip-disguised')) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), { status: 206, headers: { 'content-type': 'application/x-zip' } });
      }
      if (String(url).includes('good.workers.dev')) {
        return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), { status: 206, headers: { 'content-type': 'video/x-matroska' } });
      }
      return new Response('', { status: 404 });
    };
    assert.equal(await verifyPlayableStream({ server: 'CF-Workers', mb: 5000, stream: { url: 'https://quota-flaky.workers.dev/a.mkv', behaviorHints: { proxyHeaders: { request: {} } } } }), false);
    assert.equal(await verifyPlayableStream({ server: 'ZipDisk', mb: 5000, stream: { url: 'https://ddl.workers.dev/zip-disguised', behaviorHints: { proxyHeaders: { request: {} } } } }), false);
    assert.equal(await verifyPlayableStream({ server: 'CF-Workers', mb: 5000, stream: { url: 'https://good.workers.dev/a.mkv', behaviorHints: { proxyHeaders: { request: {} } } } }), true);

    // Genre-labeled movie cards (e.g. "Adventure") must match, while explicit "Series" cards must not
    const genreMovieHtml = `<a class="movie-card" href="/inception-movie-509/"><span class="movie-card-title">Inception</span><span class="movie-card-format">Adventure</span><span class="movie-card-meta">2010</span></a><a class="movie-card" href="/inception-series-1/"><span class="movie-card-title">Inception</span><span class="movie-card-format">Series</span><span class="movie-card-meta">2010</span></a>`;
    assert.equal(pickBestCard(genreMovieHtml, { title: 'Inception', year: 2010, isSeries: false }, 'https://4khdhub.one'), 'https://4khdhub.one/inception-movie-509/');

    // PixelDrain .dev -> .com fallback & Referer fallback sets notWebReady: true
    global.fetch = async (url, opts) => {
      const ref = (opts && opts.headers && opts.headers.Referer) || '';
      if (String(url).includes('pixeldrain.dev/api/file/TestId12')) {
        return new Response('', { status: 404 });
      }
      if (String(url).includes('pixeldrain.com/api/file/TestId12')) {
        return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), { status: 206, headers: { 'content-type': 'video/x-matroska' } });
      }
      if (String(url).includes('ref-only.r2.dev/file')) {
        if (ref === 'https://hubcloud.mov/') {
          return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), { status: 206, headers: { 'content-type': 'application/octet-stream' } });
        }
        return new Response('', { status: 403 });
      }
      return new Response('', { status: 404 });
    };
    const pxlFallbackEntry = { server: 'PixelDrain', mb: 400, stream: { url: 'https://pixeldrain.dev/api/file/TestId12', behaviorHints: { notWebReady: false, proxyHeaders: { request: {} } } } };
    assert.equal(await verifyPlayableStream(pxlFallbackEntry), true);
    assert.equal(pxlFallbackEntry.stream.url, 'https://pixeldrain.com/api/file/TestId12');

    const refEntry = { server: 'FSL', mb: 400, referer: 'https://hubcloud.mov/', stream: { url: 'https://ref-only.r2.dev/file', behaviorHints: { notWebReady: false, proxyHeaders: { request: {} } } } };
    assert.equal(await verifyPlayableStream(refEntry), true);
    assert.equal(refEntry.stream.behaviorHints.proxyHeaders.request.Referer, 'https://hubcloud.mov/');
    assert.equal(refEntry.stream.behaviorHints.notWebReady, true);

    // Workers.dev: fullRef 403 quota error must still fall back to originRef 206
    global.fetch = async (url, opts) => {
      const ref = (opts && opts.headers && opts.headers.Referer) || '';
      if (String(url).includes('orig-only.workers.dev/file.mkv')) {
        if (ref === 'https://gamerxyt.com/') {
          return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), { status: 206, headers: { 'content-type': 'video/x-matroska' } });
        }
        return new Response('{"error":{"code":403,"message":"The download quota for this file has been exceeded."}}', { status: 403, headers: { 'content-type': 'text/html' } });
      }
      if (String(url).includes('dldokan.biz/file/tok123')) {
        return new Response('<script>const currentToken="tok123";</script>', { status: 200 });
      }
      if (String(url).includes('dldokan.biz/download/instant.php?token=tok123')) {
        return new Response('<a href="https://pub-123.r2.dev/Movie.1080p.mkv">Download</a>', { status: 200 });
      }
      return new Response('', { status: 500 });
    };
    const origOnlyEntry = { server: 'CF-Workers', mb: 5000, referer: 'https://gamerxyt.com/hubcloud.php?id=1', stream: { url: 'https://orig-only.workers.dev/file.mkv', behaviorHints: { notWebReady: false, proxyHeaders: { request: {} } } } };
    assert.equal(await verifyPlayableStream(origOnlyEntry), true);
    assert.equal(origOnlyEntry.stream.behaviorHints.proxyHeaders.request.Referer, 'https://gamerxyt.com/');

    const { resolveDldokanPage } = require('./moviedokan-source');
    const mdLinks = await resolveDldokanPage('https://dldokan.biz/file/tok123', 'https://linkshield.cfd/', Date.now() + 4000);
    assert.ok(mdLinks.some((x) => x.server === 'FastR2' && x.url === 'https://pub-123.r2.dev/Movie.1080p.mkv'), 'MovieDokan instant.php R2 extraction missing');
  } finally {
    global.fetch = origFetch;
  }

  console.log('2c. Unit: AV1/VC-1/HDR10+ tagging, .mp4 ext preservation, multi-season card/episode matching...');
  const av1Html = `
    <div class="card-header">Street.Fighter.2026.1080p.WEB-DL.AV1.HDR10P.DDP5.1-ESub.mp4</div>
    <table><tr><td>File Size :</td><td>404.33 MB</td></tr></table>
    <a href="https://cee4a5cf74935f8a680f710564b4282f.r2.cloudflarestorage.com/hub/abc123def456">Download [FSL Server]</a>
  `;
  const av1Parsed = parseHubCloudFinalPage(av1Html, 'https://gamerxyt.com/hubcloud.php?id=av1', '1080P', '404.33 MB', 110);
  assert.equal(av1Parsed.length, 1);
  assert.equal(av1Parsed[0].codec, 'AV1');
  assert.match(av1Parsed[0].stream.title, /HDR10\+(?!\w)/);
  assert.match(av1Parsed[0].stream.title, /\bAV1\b/);
  assert.equal(av1Parsed[0].stream.behaviorHints.filename, 'Street.Fighter.2026.1080p.WEB-DL.AV1.HDR10P.DDP5.1-ESub.mp4');
  assert.ok(weightCodec('H.264') > weightCodec('AV1') && weightCodec('AV1') > weightCodec('VC-1'));

  assert.equal(matchesSeasonText('2025 • S01-S02', 2), true);
  assert.equal(matchesSeasonText('2022 • S1.0-S3.0', 2), true);
  assert.equal(matchesSeasonText('2016 • S01-S5.3', 5), true);
  assert.equal(matchesSeasonText('Season 1 - Season 3', 2), true);
  assert.equal(matchesSeasonText('Season 01', 10), false);
  assert.equal(matchesSeasonText('Season 010', 1), false);
  const multiSeasonSearchHtml = `
    <a href="/the-hunting-wives-series/" class="movie-card">
      <h3 class="movie-card-title">The Hunting Wives</h3>
      <p class="movie-card-meta">2025 • S01-S02</p>
      <span class="movie-card-format">Series</span>
    </a>
    <a href="/something-unrelated-series/" class="movie-card">
      <h3 class="movie-card-title">Something About 1%</h3>
      <p class="movie-card-meta">2016 • S01</p>
      <span class="movie-card-format">Series</span>
    </a>
  `;
  assert.equal(
    pickBestCard(multiSeasonSearchHtml, { title: 'The Hunting Wives', names: ['The Hunting Wives'], year: 2025, isSeries: true, season: 2 }, 'https://4khdhub.one'),
    'https://4khdhub.one/the-hunting-wives-series/'
  );
  assert.equal(
    pickBestCard(multiSeasonSearchHtml, { title: 'Re:ZERO -Starting Life in Another World-', names: ['Re:ZERO -Starting Life in Another World-'], year: 2016, isSeries: true, season: 1 }, 'https://4khdhub.one'),
    null
  );

  console.log('2d. Unit: AnimeSalt search matching, TMDB->AnimeSalt season mapping, MegaPlay crypto, SRT->VTT, pinned M3U8...');
  const asSearchHtml = `
    <li id="post-1" class="post-1 movies type-movies"><article><h2 class="entry-title">Jujutsu Kaisen 0</h2><a href="https://animesalt.cx/movies/jujutsu-kaisen-0/"></a></article></li>
    <li id="post-2" class="post-2 series type-series"><article><h2 class="entry-title">Jujutsu Kaisen</h2><a href="https://animesalt.cx/series/jujutsu-kaisen/"></a></article></li>
    <li id="post-3" class="post-3 series type-series"><article><h2 class="entry-title">Dan Da Dan</h2><a href="https://animesalt.cx/series/dan-da-dan/"></a></article></li>
    <li id="post-4" class="post-4 series type-series"><article><h2 class="entry-title">Demon Slayer</h2><a href="https://animesalt.cx/series/demon-slayer/"></a></article></li>
  `;
  const asItems = parseSearchResults(asSearchHtml);
  assert.equal(pickBestResult(asItems, { title: 'Jujutsu Kaisen', names: ['Jujutsu Kaisen'], isSeries: true }), 'https://animesalt.cx/series/jujutsu-kaisen/');
  assert.equal(pickBestResult(asItems, { title: 'Jujutsu Kaisen 0', names: ['Jujutsu Kaisen 0'], isSeries: false }), 'https://animesalt.cx/movies/jujutsu-kaisen-0/');
  assert.equal(pickBestResult(asItems, { title: 'Dandadan', names: ['Dandadan'], isSeries: true }), 'https://animesalt.cx/series/dan-da-dan/');
  assert.equal(pickBestResult(asItems, { title: 'Demon Slayer: Kimetsu no Yaiba', names: ['Demon Slayer: Kimetsu no Yaiba'], isSeries: true }), 'https://animesalt.cx/series/demon-slayer/');
  const asUnicodeItems = parseSearchResults(`
    <li class="post-9 series type-series"><article><h2 class="entry-title">Naruto Shippuden</h2><a href="https://animesalt.cx/series/naruto-shippuden/"></a></article></li>
    <li class="post-10 series type-series"><article><h2 class="entry-title">Re Zero - Starting Life in Another World</h2><a href="https://animesalt.cx/series/re-zero-starting-life-in-another-world/"></a></article></li>
    <li class="post-11 series type-series"><article><h2 class="entry-title">SPY x FAMILY</h2><a href="https://animesalt.cx/series/spy-x-family/"></a></article></li>
  `);
  assert.equal(pickBestResult(asUnicodeItems, { title: 'Naruto Shippūden', names: ['Naruto Shippūden'], isSeries: true }), 'https://animesalt.cx/series/naruto-shippuden/');
  assert.equal(pickBestResult(asUnicodeItems, { title: 'Re:ZERO -Starting Life in Another World-', names: ['Re:ZERO -Starting Life in Another World-'], isSeries: true }), 'https://animesalt.cx/series/re-zero-starting-life-in-another-world/');
  assert.equal(pickBestResult(asUnicodeItems, { title: 'SPY×FAMILY', names: ['SPY×FAMILY'], isSeries: true }), 'https://animesalt.cx/series/spy-x-family/');
  assert.equal(
    pickBestResult(
      parseSearchResults('<li class="post-12 series type-series"><article><h2 class="entry-title">Haikyu!!</h2><a href="https://animesalt.cx/series/haikyu/"></a></article></li>'),
      { title: 'Haikyuu!!', names: ['Haikyuu!!'], isSeries: true }
    ),
    'https://animesalt.cx/series/haikyu/'
  );

  const soloBtns = parseSeasonButtons(`
    <a class="season-btn sel-temp active" data-post="292" data-season="1">Season 1 • 1-12 (12)</a>
    <a class="season-btn sel-temp" data-post="292" data-season="2">Season 2 • 1-13 (13)</a>
  `);
  assert.deepEqual(
    mapTmdbEpisodeToAnimeSalt(soloBtns, { season: 1, episode: 13, seasons: [{ season_number: 1, episode_count: 25 }] }),
    { targetSeason: 2, targetEpInSeason: 1, absEp: 13 }
  );
  const dsBtns = parseSeasonButtons(`
    <a class="season-btn" data-post="63" data-season="1">Season 1 • 1-26 (26)</a>
    <a class="season-btn" data-post="63" data-season="2">Season 2 • 1-18 (18)</a>
    <a class="season-btn" data-post="63" data-season="3">Season 3 • 1-11 (11)</a>
    <a class="season-btn" data-post="63" data-season="4">Season 4 • 1-8 (8)</a>
  `);
  assert.deepEqual(
    mapTmdbEpisodeToAnimeSalt(dsBtns, {
      season: 5,
      episode: 1,
      seasons: [
        { season_number: 1, episode_count: 26 },
        { season_number: 2, episode_count: 7 },
        { season_number: 3, episode_count: 11 },
        { season_number: 4, episode_count: 11 },
        { season_number: 5, episode_count: 8 },
      ],
    }),
    { targetSeason: 4, targetEpInSeason: 1, absEp: 56 }
  );

  const asMaster = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#',
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="jpn",NAME="Japanese",URI="/hls/jpn"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="hin",NAME="Hindi",URI="/hls/hin"',
    '#EXT-X-STREAM-INF:BANDWIDTH=750000,RESOLUTION=842x480,AUDIO="audio"',
    '/hls/480',
    '#EXT-X-STREAM-INF:BANDWIDTH=4096000,RESOLUTION=1920x1080,AUDIO="audio"',
    '/hls/1080',
  ].join('\n');
  const asUnpinned = rewriteAsMasterM3u8(asMaster, 'https://ravok.buzz/cdn/hls/abc/master.m3u8', 'http://127.0.0.1:7000', 0, false);
  const asUnpinnedLines = asUnpinned.split('\n');
  assert.equal(asUnpinnedLines.filter((l) => l === '#EXTM3U').length, 1, 'Duplicate #EXTM3U must be stripped');
  assert.equal(asUnpinnedLines.filter((l) => l.startsWith('#EXT-X-MEDIA:TYPE=AUDIO')).length, 2, 'All audio tracks must stay');
  assert.equal(asUnpinnedLines.filter((l) => l.startsWith('#EXT-X-STREAM-INF:')).length, 2, 'Unpinned master must keep all variants');
  const asPinned = rewriteAsMasterM3u8(asMaster, 'https://ravok.buzz/cdn/hls/abc/master.m3u8', 'http://127.0.0.1:7000', 1080, false);
  const asLines = asPinned.split('\n');
  assert.equal(asLines.filter((l) => l.startsWith('#EXT-X-STREAM-INF:')).length, 1, 'Explicit pinned master must have 1 variant');
  assert.ok(asLines.some((l) => l.includes('RESOLUTION=1920x1080')));
  const asTok = verifyAsToken(decodeURIComponent(/t=([^&\s]+)/.exec(asLines[asLines.length - 1])[1]));
  assert.equal(asTok.u, 'https://ravok.buzz/hls/1080');
  assert.equal(asTok.k, 'child');

  const vtt = normalizeSrtToVtt('1\n0:00:02.08 --> 0:00:03.55\nHello!\n');
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.ok(vtt.includes('00:00:02.080 --> 00:00:03.550'));
  assert.equal(normalizeSrtToVtt('WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nHi'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n');

  const mpTokUrl = attachMpCdnToken('https://fetch.nexabloom.top/anime/f899139df5e1059396431415e770c6dd/a72c8157308741bbd674483805b859d5/master.m3u8');
  assert.match(mpTokUrl, /[?&]token=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  assert.equal(typeof decryptMpEnc, 'function');
  assert.equal(verifyAsToken(signAsToken({ u: 'https://x.test', k: 'master' })).u, 'https://x.test');
  const { parseStremioId } = require('./tmdb');
  assert.deepEqual(parseStremioId('series', 'tmdb127532:1:2'), {
    tmdbId: '127532',
    imdbId: null,
    isSeries: true,
    season: 1,
    episode: 2,
  });
  assert.deepEqual(parseStremioId('movie', 'tmdb27205'), {
    tmdbId: '27205',
    imdbId: null,
    isSeries: false,
    season: null,
    episode: null,
  });
  const mdk = require('./moviedokan-source');
  assert.ok(!fs.existsSync(require('node:path').join(__dirname, 'bb-pool.js')));
  assert.ok(!fs.existsSync(require('node:path').join(__dirname, 'bingebang-source.js')));
  assert.ok(!fs.existsSync(require('node:path').join(__dirname, 'fojik-pool.js')));
  assert.ok(!fs.existsSync(require('node:path').join(__dirname, 'fojik-source.js')));
  assert.ok(!fs.existsSync(require('node:path').join(__dirname, 'katdrama-source.js')));
  assert.equal(mdk.cleanTitle('Inception 2010 Full Movie Download Dual Audio [Hindi-English] 720p'), 'Inception');
  assert.ok(mdk.scoreTitleMatch('Inception 2010 Full Movie Download Dual Audio [Hindi-English] 720p', { title: 'Inception', year: '2010', isSeries: false }) >= 100);
  assert.equal(mdk.scoreTitleMatch('Squid Game (2025) S03', { title: 'Squid Game', year: '2021', isSeries: true, season: 1 }), 0);
  console.log('   Unit tests passed!');
}

async function runLiveIntegrationTests() {
  console.log('3. Live integration: Starting local Texa server...');
  await require('./miruro-pool').refreshPool(false);
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const man = await (await fetch(`${base}/manifest.json`)).json();
    assert.equal(man.id, BASE_MANIFEST.id);
    assert.equal(man.name, 'Texa');
    assert.ok(Array.isArray(man.idPrefixes) && man.idPrefixes.includes('tmdb'), 'Expected idPrefixes to include tmdb');

    const health = await (await fetch(`${base}/_health`)).json();
    assert.equal(health.ok, 1);
    assert.ok(health.miruroPool && health.miruroPool.totalNodes >= 5, 'Expected miruroPool status in /_health');

    console.log('2d. Unit: Miruro SvelteKit hydration, keeply XOR+base64url, token signing, season/abs mapping, HLS rewrite...');
    const sampleUrl = 'https://dekwf.vertexhub.bar/anime/abc/seg-000.jpg';
    const sampleRef = 'https://megaplay.buzz/';
    const kUrl = keeplyUrl('segment', sampleUrl, sampleRef);
    assert.match(kUrl, /^https:\/\/s[12]\.keeply\.top\/[^~]+~[^/]+\/seg\.jpg$/);
    const [uEnc, rEnc] = kUrl.replace(/^https:\/\/s[12]\.keeply\.top\//, '').replace(/\/seg\.jpg$/, '').split('~');
    assert.equal(deobfKeeply(uEnc), sampleUrl);
    assert.equal(deobfKeeply(rEnc), sampleRef);

    const mrTok = signMrToken({ u: 'https://cdn.test/master.m3u8', r: 'https://ultracloud.cc/', o: 'https://ultracloud.cc', k: 'master' });
    assert.equal(verifyMrToken(mrTok).u, 'https://cdn.test/master.m3u8');
    assert.equal(verifyMrToken(mrTok + 'x'), null);

    const ndjson = [
      JSON.stringify({ type: 'data', nodes: [null, { type: 'data', data: [{ items: 1 }, [2], { id: 3, title: 4 }, 'id_123', { english: 5 }, 'Solo Leveling'] }] }),
      JSON.stringify({ type: 'chunk', id: 1, data: [[1], { id: 2, seasonNumber: 3 }, 'id_123', 1] }),
    ].join('\n');
    const parsedNd = parseSvelteNdjson(ndjson);
    assert.equal(parsedNd.nodes[1].items[0].id, 'id_123');
    assert.equal(parsedNd.nodes[1].items[0].title.english, 'Solo Leveling');
    assert.equal(parsedNd.chunks.get(1)[0].seasonNumber, 1);
    assert.equal(computeAbsoluteEpisode({ season: 2, episode: 3, seasons: [{ season_number: 1, episode_count: 12 }, { season_number: 2, episode_count: 13 }] }), 15);
    assert.ok(scoreSearchItem({ id: 'a', format: 'TV', season_year: 2024, title: { english: 'Solo Leveling' }, external_ids: { imdb: ['tt21209876'] } }, { imdbId: 'tt21209876', isSeries: true, season: 1, year: 2024, names: ['Solo Leveling'] }) > 1200);

    const mrMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",LANGUAGE="ja",DEFAULT=YES,URI="audio/ja/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
      'index-f1.m3u8',
    ].join('\n');
    const mrRewrittenMaster = rewriteMiruroM3u8(mrMaster, 'https://fetch.nexabloom.top/a/master.m3u8', {
      r: 'https://megaplay.buzz/',
      o: '',
      so: 'https://qx-01.quavex.top',
      sq: { skip: '8sG45' },
    }, base);
    const mrMasterLines = mrRewrittenMaster.split('\n');
    const mrChildTok = verifyMrToken(decodeURIComponent(/t=([^&\s]+)/.exec(mrMasterLines[3])[1]));
    assert.equal(mrChildTok.u, 'https://fetch.nexabloom.top/a/index-f1.m3u8?skip=8sG45');
    assert.equal(mrChildTok.so, 'https://qx-01.quavex.top');
    const mrChildRewritten = rewriteMiruroM3u8('#EXTM3U\n#EXTINF:4.0,\nhttps://dekwf.vertexhub.bar/a/seg0.jpg', mrChildTok.u, mrChildTok, base);
    const mrSegUrl = mrChildRewritten.split('\n').find((l) => l.startsWith('https://'));
    assert.match(mrSegUrl, /^https:\/\/s[12]\.keeply\.top\/[^/]+\/seg\.jpg$/);
    const segOrigEnc = mrSegUrl.replace(/^https:\/\/s[12]\.keeply\.top\//, '').split('~')[0];
    assert.equal(deobfKeeply(segOrigEnc), 'https://qx-01.quavex.top/a/seg0.jpg');
    assert.ok(miruroPool.poolStatus().totalNodes >= 5);

    // Test Movie: Inception (tt1375666)
    console.log('4. Live movie test: Inception (tt1375666)...');
    const t0Inc = Date.now();
    const mv = await (await fetch(`${base}/stream/movie/tt1375666.json`)).json();
    const incMs = Date.now() - t0Inc;
    const vrMv = mv.streams.filter((s) => (s.title || '').includes('\u2318 VidRock'));
    const cyMv = mv.streams.filter((s) => (s.title || '').includes('\u2318 Cyneva'));
    const hdMv = mv.streams.filter((s) => (s.title || '').includes('\u2318 4kHdHub'));
    console.log(`   Inception (${incMs}ms) -> total=${mv.streams.length} (VidRock=${vrMv.length}, Cyneva=${cyMv.length}, 4kHdHub=${hdMv.length})`);
    assert.ok(vrMv.length >= 2, `Expected >=2 VidRock movie streams, got ${vrMv.length}`);
    assert.ok(cyMv.length >= 1, `Expected >=1 Cyneva movie streams, got ${cyMv.length}`);
    assert.match(vrMv[0].name, /^\u25a5 (?:\d{3,4}|Auto) \u25a5$/);
    assert.match(vrMv[0].title, /^\u29c9 Inception \| 2010 \|\n \u2318 VidRock \u2022 /);
    assert.match(cyMv[0].title, /^\u29c9 Inception \| 2010 \|\n \u2318 Cyneva \u2022 /);
    assert.ok(
      vrMv.some((s) => Array.isArray(s.subtitles) && s.subtitles.length > 5)
      || cyMv.some((s) => Array.isArray(s.subtitles) && s.subtitles.length > 5),
      'Expected subtitles on VidRock or Cyneva'
    );

    // Verify VidRock proxied & direct HLS playback!
    const vrProxied = vrMv.find((s) => s.url.includes('/vr-play/'));
    if (vrProxied) {
      const m3uRes = await fetch(vrProxied.url, { signal: AbortSignal.timeout(12000) });
      const m3uTxt = await m3uRes.text();
      assert.equal(m3uRes.status, 200);
      assert.ok(m3uTxt.includes('#EXTM3U'), 'Expected valid proxied VidRock M3U8');
      const nextU = m3uTxt.split('\n').find((l) => l.trim() && !l.startsWith('#'));
      if (nextU) {
        const subRes = await fetch(nextU.trim(), { signal: AbortSignal.timeout(12000) });
        assert.equal(subRes.status, 200);
      }
      console.log(`   VidRock proxied HLS verified (${vrProxied._srv})`);
    }
    const cyRes = await fetch(cyMv[0].url, { headers: cyMv[0].headers || {}, signal: AbortSignal.timeout(12000) });
    assert.equal(cyRes.status, 200);
    assert.ok((await cyRes.text()).includes('#EXTM3U'), 'Expected valid Cyneva M3U8');
    console.log(`   Cyneva live HLS verified (${cyMv[0]._srv})`);

    // Any 4kHdHub streams returned must exclude 10Gbps and pass real Range: bytes=0- playback
    assert.equal(hdMv.some((s) => /10\s*gbps|pixel\.hubcloud|gpdl\.hubcloud|testzip\.php/i.test(`${s.name} ${s.title} ${s.url}`)), false, '4kHdHub 10Gbps must be excluded!');
    let hdIncOk = 0;
    for (const hs of hdMv) {
      const hdHdrs = Object.assign({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36', Range: 'bytes=0-' }, (hs.behaviorHints && hs.behaviorHints.proxyHeaders && hs.behaviorHints.proxyHeaders.request) || {});
      let hdCheck = await fetch(hs.url, { headers: hdHdrs, signal: AbortSignal.timeout(12000) }).catch(() => ({ status: 0 }));
      try { if (hdCheck.body && hdCheck.body.cancel) await hdCheck.body.cancel(); } catch { /* ignore */ }
      if (hdCheck.status === 403 && /\.workers\.dev/i.test(hs.url)) {
        await new Promise((r) => setTimeout(r, 1200));
        hdCheck = await fetch(hs.url, { headers: hdHdrs, signal: AbortSignal.timeout(12000) }).catch(() => ({ status: 0 }));
        try { if (hdCheck.body && hdCheck.body.cancel) await hdCheck.body.cancel(); } catch { /* ignore */ }
      }
      if (hdCheck.status === 200 || hdCheck.status === 206) hdIncOk++;
      else if (!/\.workers\.dev/i.test(hs.url)) {
        assert.ok(false, `Expected live 4kHdHub stream on Inception, got ${hdCheck.status} for ${hs.url}`);
      }
    }
    if (hdMv.length > 0 && !hdMv.every((hs) => /\.workers\.dev/i.test(hs.url))) {
      assert.ok(hdIncOk >= 1, 'Expected >=1 non-workers 4kHdHub stream on Inception');
    }

    // Test Movie 2 with resilient 4kHdHub mirrors: The Matrix (tt0133093 & tmdb603) + Street Fighter (tt27419420)
    console.log('4b. Live 4kHdHub resilient movie tests: The Matrix (tt0133093 & tmdb603) & Street Fighter (tt27419420)...');
    const mx = await (await fetch(`${base}/stream/movie/tt0133093.json`)).json();
    const hdMx = mx.streams.filter((s) => (s.title || '').includes('\u2318 4kHdHub'));
    console.log(`   The Matrix -> total=${mx.streams.length} (4kHdHub=${hdMx.length})`);
    assert.ok(hdMx.length >= 1, `Expected >=1 live 4kHdHub stream on The Matrix, got ${hdMx.length}`);
    const mxBare = await (await fetch(`${base}/stream/movie/tmdb603.json`)).json();
    const hdMxBare = mxBare.streams.filter((s) => (s.title || '').includes('\u2318 4kHdHub'));
    assert.ok(hdMxBare.length >= 1, `Expected >=1 live 4kHdHub stream on tmdb603, got ${hdMxBare.length}`);
    assert.match(hdMx[0].name, /^\u25a5 (?:\d{3,4}|Auto) \u25a5$/);
    assert.match(hdMx[0].title, /^\u29c9 The Matrix \| 1999 \|\n \u2318 4kHdHub \u2317 /);
    assert.equal(hdMx.some((s) => /10\s*gbps|pixel\.hubcloud|gpdl\.hubcloud|testzip\.php/i.test(`${s.name} ${s.title} ${s.url}`)), false, '4kHdHub 10Gbps must be excluded!');

    const sf = await (await fetch(`${base}/stream/movie/tt27419420.json`)).json();
    const hdSf = sf.streams.filter((s) => (s.title || '').includes('\u2318 4kHdHub'));
    console.log(`   Street Fighter -> total=${sf.streams.length} (4kHdHub=${hdSf.length})`);
    assert.ok(hdSf.length >= 4, `Expected >=4 live 4kHdHub streams on Street Fighter, got ${hdSf.length}`);
    assert.equal(hdSf.some((s) => /10\s*gbps|pixel\.hubcloud|gpdl\.hubcloud|testzip\.php/i.test(`${s.name} ${s.title} ${s.url}`)), false, '4kHdHub 10Gbps must be excluded!');
    let hdOk = 0;
    for (const hs of hdSf.slice(0, 3)) {
      const hdHdrs = Object.assign({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36', Range: 'bytes=0-' }, (hs.behaviorHints && hs.behaviorHints.proxyHeaders && hs.behaviorHints.proxyHeaders.request) || {});
      const hdCheck = await fetch(hs.url, { headers: hdHdrs, signal: AbortSignal.timeout(12000) }).catch(() => ({ status: 0 }));
      try { if (hdCheck.body && hdCheck.body.cancel) await hdCheck.body.cancel(); } catch { /* ignore */ }
      console.log(`   4kHdHub direct check (${hs.name}): ${hdCheck.status}`);
      if (hdCheck.status === 200 || hdCheck.status === 206) { hdOk++; }
    }
    assert.ok(hdOk >= 2, `Expected >=2 live playable 4kHdHub streams on Street Fighter, got ${hdOk}`);

    // Test Series: Breaking Bad S01E01 (tt0903747:1:1)
    console.log('5. Live series test: Breaking Bad S01E01 (tt0903747:1:1)...');
    const tv = await (await fetch(`${base}/stream/series/tt0903747:1:1.json`)).json();
    const vrTv = tv.streams.filter((s) => (s.title || '').includes('\u2318 VidRock'));
    const cyTv = tv.streams.filter((s) => (s.title || '').includes('\u2318 Cyneva'));
    const hdTv = tv.streams.filter((s) => (s.title || '').includes('\u2318 4kHdHub'));
    console.log(`   Breaking Bad S01E01 -> total=${tv.streams.length} (VidRock=${vrTv.length}, Cyneva=${cyTv.length}, 4kHdHub=${hdTv.length})`);
    assert.ok(vrTv.length >= 2, `Expected >=2 VidRock TV streams, got ${vrTv.length}`);
    assert.ok(cyTv.length >= 1, `Expected >=1 Cyneva TV streams, got ${cyTv.length}`);
    assert.match(vrTv[0].title, /^\u29c9 Breaking Bad \| 2008 \|\n \u23e3 S1E1(?: \u2022 [^\n]+)?\n \u2318 VidRock \u2022 /);
    assert.match(cyTv[0].title, /^\u29c9 Breaking Bad \| 2008 \|\n \u23e3 S1E1(?: \u2022 [^\n]+)?\n \u2318 Cyneva \u2022 /);
    if (hdTv.length > 0) {
      assert.match(hdTv[0].title, /^\u29c9 Breaking Bad \| 2008 \|\n \u23e3 S1E1(?: \u2022 [^\n]+)?\n \u2318 4kHdHub \u2317 /);
      assert.equal(hdTv.some((s) => /10\s*gbps|pixel\.hubcloud|gpdl\.hubcloud|testzip\.php/i.test(`${s.name} ${s.title} ${s.url}`)), false, '4kHdHub TV 10Gbps must be excluded!');
    } else {
      console.log('   [INFO] Breaking Bad S01E01 4kHdHub currently has only expired CF-Workers mirrors upstream');
    }

    // Test AnimeSalt: Solo Leveling S1E13 (maps to AS S2E1) + Ben 10 vs Universe (Cartoon movie)
    console.log('6. Live AnimeSalt tests: Solo Leveling S1E13 & Ben 10 vs. the Universe...');
    const sl = await (await fetch(`${base}/stream/series/tt21209876:1:13.json?tmo=11000`)).json();
    const asSl = sl.streams.filter((s) => (s.title || '').includes('\u2318 AnimeSalt'));
    console.log(`   Solo Leveling S1E13 -> total=${sl.streams.length} (AnimeSalt=${asSl.length})`);
    assert.equal(asSl.length, 1, `Expected 1 unsplit AnimeSalt master stream on Solo Leveling S1E13, got ${asSl.length}`);
    assert.equal(asSl[0].name, '\u25a5 1080 \u25a5', 'Top AnimeSalt stream must be 1080p');
    assert.ok(asSl[0].url.includes('/as-play/master.m3u8?t='), `Expected /as-play/master.m3u8 proxy URL for Ravok, got ${asSl[0].url}`);
    assert.equal(asSl[0].behaviorHints.filename, 'animesalt.m3u8');
    assert.equal(asSl[0].behaviorHints.notWebReady, false);
    const asTok = verifyAsToken(decodeURIComponent(/t=([^&]+)/.exec(asSl[0].url)[1]));
    assert.equal(asTok.k, 'master', 'AnimeSalt master token must have k=master');
    assert.equal(asTok.q, 0, 'AnimeSalt master token must be unpinned (q=0)');
    assert.ok(Array.isArray(asSl[0].subtitles) && asSl[0].subtitles.length >= 1, 'Expected AnimeSalt subtitle');
    const asMasterRes = await fetch(asSl[0].url, { signal: AbortSignal.timeout(12000) });
    const asMasterTxt = await asMasterRes.text();
    assert.equal(asMasterRes.status, 200);
    assert.ok(asMasterTxt.includes('#EXTM3U') && asMasterTxt.split('\n').filter((l) => l.startsWith('#EXT-X-STREAM-INF:')).length >= 2, 'Proxied Ravok master must retain multiple variants');
    assert.ok(asMasterTxt.includes('DEFAULT=YES'), 'Proxied Ravok master must declare at least one DEFAULT=YES audio track');
    const asChildRel = asMasterTxt.split('\n').find((l) => l.trim() && !l.trim().startsWith('#'));
    assert.ok(asChildRel && asChildRel.includes('/as-play/playlist.m3u8?t='), `Expected proxied .m3u8 child playlist URL, got ${asChildRel}`);
    const asChildUrl = new URL(asChildRel.trim(), asSl[0].url).href;
    const asChildTxt = await (await fetch(asChildUrl, { signal: AbortSignal.timeout(12000) })).text();
    const asSegRel = asChildTxt.split('\n').find((l) => l.trim() && !l.trim().startsWith('#'));
    assert.ok(asSegRel && /^https:\/\//i.test(asSegRel) && !asSegRel.includes('/as-play'), `Expected direct CDN segment URL, got ${asSegRel}`);
    const asSegUrl = new URL(asSegRel.trim(), asChildUrl).href;
    const asSegRes = await fetch(asSegUrl, { headers: { Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(12000) });
    const asSegBuf = Buffer.from(await asSegRes.arrayBuffer());
    assert.ok((asSegRes.status === 200 || asSegRes.status === 206) && asSegBuf[0] === 0x47, 'Expected MPEG-TS sync byte 0x47');
    const asSubTxt = await (await fetch(asSl[0].subtitles[0].url, { signal: AbortSignal.timeout(12000) })).text();
    assert.ok(asSubTxt.startsWith('WEBVTT'), 'Expected normalized WEBVTT subtitle');

    const b10 = await (await fetch(`${base}/stream/movie/tmdb:724475.json?tmo=9000`)).json();
    const asB10 = b10.streams.filter((s) => (s.title || '').includes('\u2318 AnimeSalt'));
    console.log(`   Ben 10 vs Universe -> total=${b10.streams.length} (AnimeSalt=${asB10.length})`);
    assert.equal(asB10.length, 1, `Expected 1 unsplit AnimeSalt master stream on Ben 10 movie, got ${asB10.length}`);
    assert.equal(asB10[0].name, '\u25a5 720 \u25a5', 'Ben 10 top stream must be 720p (highest available), not 360p');

    // Test Miruro: Solo Leveling S1E13 + Frieren S01E01 + Your Name (Movie)
    console.log('7. Live Miruro parallel server tests: Solo Leveling S1E13, Frieren S01E01 & Your Name...');
    const mrSl = sl.streams.filter((s) => (s.title || '').includes('\u2318 Miruro'));
    console.log(`   Solo Leveling S1E13 Miruro servers=${mrSl.length}: ${mrSl.map((s) => `${s._srv}(${s._lang})`).slice(0, 6).join(', ')}`);
    assert.ok(mrSl.length >= 4, `Expected >=4 parallel Miruro server cards on Solo Leveling S1E13, got ${mrSl.length}`);
    assert.ok(mrSl.some((s) => s.url.includes('/mr-play/miruro.m3u8?t=')), 'Expected /mr-play proxy URL on Miruro stream');
    assert.match(
      mrSl[0].title,
      /^\u29c9 Solo Leveling \| 2024 \|\n \u23e3 S1E13(?: \u2022 [^\n]+)?\n \u2318 Miruro \u2317 (?:Japanese|English|Dual Audio|Multi Audio) \u00b7 (?:SSub|Sub|Dub) \u00b7 (?:HLS|MP4) \u2022 [^\n]+$/,
      `Unexpected Miruro series Vidy-card format: ${mrSl[0].title}`
    );

    const fr = await (await fetch(`${base}/stream/series/tt22248376:1:1.json?tmo=12000`)).json();
    const mrFr = fr.streams.filter((s) => (s.title || '').includes('\u2318 Miruro'));
    console.log(`   Frieren S01E01 -> total=${fr.streams.length} (Miruro=${mrFr.length})`);
    assert.ok(mrFr.length >= 4, `Expected >=4 parallel Miruro server cards on Frieren S01E01, got ${mrFr.length}`);

    // Verify full HLS chain (master -> child -> keeply segment) on at least 2 distinct Miruro providers
    let mrPlayOk = 0;
    const testedProvs = new Set();
    for (const ms of mrFr) {
      const prov = (ms._srv || '').split('/')[0];
      if (testedProvs.has(prov)) continue;
      testedProvs.add(prov);
      try {
        const mRes = await fetch(ms.url, { signal: AbortSignal.timeout(12000) });
        const mTxt = await mRes.text();
        if (mRes.status !== 200 || !mTxt.includes('#EXTM3U')) continue;
        const childRel = mTxt.split('\n').find((l) => l.trim() && !l.trim().startsWith('#'));
        if (!childRel) continue;
        const cRes = await fetch(new URL(childRel.trim(), ms.url).href, { signal: AbortSignal.timeout(12000) });
        const cTxt = await cRes.text();
        if (cRes.status !== 200 || !cTxt.includes('#EXTM3U')) continue;
        const segRel = cTxt.split('\n').find((l) => l.trim() && !l.trim().startsWith('#'));
        if (!segRel) continue;
        const sRes = await fetch(segRel.trim(), { headers: { Range: 'bytes=0-65535' }, signal: AbortSignal.timeout(15000) });
        const sBuf = Buffer.from(await sRes.arrayBuffer());
        console.log(`   Miruro HLS chain [${ms._srv}]: master=${mRes.status} child=${cRes.status} seg=${sRes.status}(${sBuf.length}B)`);
        if ((sRes.status === 200 || sRes.status === 206) && sBuf.length > 50000) mrPlayOk++;
        if (mrPlayOk >= 2) break;
      } catch (e) {
        console.log(`   Miruro HLS chain [${ms._srv}] retryable err: ${e.message}`);
      }
    }
    assert.ok(mrPlayOk >= 2, `Expected >=2 distinct Miruro providers passing full HLS playback, got ${mrPlayOk}`);

    const yn = await (await fetch(`${base}/stream/movie/tt5311514.json?tmo=10000`)).json();
    const mrYn = yn.streams.filter((s) => (s.title || '').includes('\u2318 Miruro'));
    console.log(`   Your Name -> total=${yn.streams.length} (Miruro=${mrYn.length})`);
    assert.ok(mrYn.length >= 2, `Expected >=2 Miruro server cards on Your Name movie, got ${mrYn.length}`);
    assert.match(
      mrYn[0].title,
      /^\u29c9 Your Name\.? \| 2016 \|\n \u2318 Miruro \u2317 (?:Japanese|English|Dual Audio|Multi Audio) \u00b7 (?:SSub|Sub|Dub) \u00b7 (?:HLS|MP4) \u2022 [^\n]+$/,
      `Unexpected Miruro movie Vidy-card format: ${mrYn[0].title}`
    );

    // Regression: IMDb-matched Chainsaw Man / SPY x FAMILY must never pick unrelated older ONA/TV titles
    const cm = await fetch(`${base}/stream/series/tt13616990:1:1.json?tmo=10000`).then((r) => r.json());
    const sp = await fetch(`${base}/stream/series/tt13706018:1:1.json?tmo=10000`).then((r) => r.json());
    const mrCm = cm.streams.filter((s) => (s.title || '').includes('\u2318 Miruro'));
    const mrSp = sp.streams.filter((s) => (s.title || '').includes('\u2318 Miruro'));
    console.log(`   Chainsaw Man -> Miruro=${mrCm.length}, SPY x FAMILY -> Miruro=${mrSp.length}`);
    assert.ok(mrCm.length >= 4, `Expected >=4 Miruro streams on Chainsaw Man, got ${mrCm.length}`);
    assert.ok(mrSp.length >= 4, `Expected >=4 Miruro streams on SPY x FAMILY, got ${mrSp.length}`);

    // 8. Live MovieDokan + Fojik/KatDrama removal check
    console.log('8. Live MovieDokan & deletion verification...');
    assert.ok(!fs.existsSync(require('node:path').join(__dirname, 'fojik-source.js')), 'fojik-source.js must be deleted');
    assert.ok(!fs.existsSync(require('node:path').join(__dirname, 'katdrama-source.js')), 'katdrama-source.js must be deleted');
    const mdkDirect = await require('./moviedokan-source').getMovieDokanStreams({ title: 'Killer', year: '2026', isSeries: false }, Date.now() + 9000);
    console.log(`   MovieDokan direct Killer (2026)=${mdkDirect.length}`);
    assert.ok(mdkDirect.length >= 1, `Expected >=1 live MovieDokan stream on Killer (2026), got ${mdkDirect.length}`);

    // 9. Live CineGo (Inception + Breaking Bad) & UncensoredHentai (catalog + meta + stream + MP4 Range)
    console.log('9. Live CineGo & UncensoredHentai tests...');
    const cg = require('./cinego-source');
    assert.equal(cg.xorHexKey('player', '2756-1'), '212426253e22');
    const cgToken = cg.signCgToken({ u: 'https://example.com/a.ts', k: 'seg' });
    assert.equal(cg.verifyCgToken(cgToken).u, 'https://example.com/a.ts');
    const cgCfg = Buffer.from(JSON.stringify({ vr: 0, cy: 0, hd: 0, as: 0, mr: 0, mdk: 0, cg: 1, cs: 0, uh: 0 })).toString('base64url');
    const cgIncep = await (await fetch(`${base}/cfg/${cgCfg}/stream/movie/tt1375666.json?tmo=10000`)).json();
    console.log(`   CineGo Inception streams=${cgIncep.streams.length}`);
    assert.ok(cgIncep.streams.length >= 2, `Expected >=2 CineGo streams (Ployan + Vidara) on Inception, got ${cgIncep.streams.length}`);
    assert.ok(cgIncep.streams.some((s) => s._srv === 'Ployan') || cgIncep.streams.some((s) => (s.title || '').includes('Ployan')), 'Expected Ployan stream on CineGo');
    assert.ok(cgIncep.streams.some((s) => s._srv === 'Vidara') || cgIncep.streams.some((s) => (s.title || '').includes('Vidara')), 'Expected Vidara (bfgouwq) stream on CineGo');
    assert.ok(cgIncep.streams[0].url.includes('/cg-play/'), 'Expected /cg-play proxy URL on CineGo');
    const cgM3Res = await fetch(cgIncep.streams[0].url, { signal: AbortSignal.timeout(10000) });
    assert.equal(cgM3Res.status, 200);
    const cgM3Txt = await cgM3Res.text();
    assert.ok(cgM3Txt.includes('#EXTM3U') && cgM3Txt.includes('/cg-play/seg.ts?t='), 'Expected rewritten CineGo playlist');
    const cgSegUrl = cgM3Txt.split('\n').find((l) => l.includes('/cg-play/seg.ts?t=')).trim();
    const cgSegRes = await fetch(cgSegUrl, { headers: { Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(10000) });
    assert.ok(cgSegRes.status === 200 || cgSegRes.status === 206);
    assert.match(cgSegRes.headers.get('content-type') || '', /^video\//i, 'CineGo segment Content-Type must be video/*');
    await cgSegRes.body?.cancel();

    // 10. Live CineSrc (cinesrc.st Movie + TV)
    console.log('10. Live CineSrc tests...');
    const cs = require('./cinesrc-source');
    const csToken = cs.signCsToken({ u: 'https://cinesrc.st/api/playlist/abc.m3u8', k: 'pl' });
    assert.equal(cs.verifyCsToken(csToken).u, 'https://cinesrc.st/api/playlist/abc.m3u8');
    const csCfg = Buffer.from(JSON.stringify({ vr: 0, cy: 0, hd: 0, as: 0, mr: 0, mdk: 0, cg: 0, cs: 1, uh: 0 })).toString('base64url');
    const [csIncep, csBb] = await Promise.all([
      fetch(`${base}/cfg/${csCfg}/stream/movie/tt1375666.json?tmo=10000`).then((r) => r.json()),
      fetch(`${base}/cfg/${csCfg}/stream/series/tt0903747:1:1.json?tmo=10000`).then((r) => r.json()),
    ]);
    console.log(`   CineSrc Inception=${csIncep.streams.length}, Breaking Bad S1E1=${csBb.streams.length}`);
    assert.ok(csIncep.streams.length >= 4, `Expected >=4 CineSrc streams on Inception, got ${csIncep.streams.length}`);
    assert.ok(csBb.streams.length >= 4, `Expected >=4 CineSrc streams on Breaking Bad S1E1, got ${csBb.streams.length}`);
    const csPlayUrl = csIncep.streams[0].url;
    const csPlayRes = await fetch(csPlayUrl, { headers: csIncep.streams[0].behaviorHints?.proxyHeaders?.request || {}, signal: AbortSignal.timeout(10000) });
    assert.equal(csPlayRes.status, 200);
    const csPlayTxt = await csPlayRes.text();
    assert.ok(csPlayTxt.includes('#EXTM3U'), 'Expected valid #EXTM3U from CineSrc stream');

    const uhCat = await (await fetch(`${base}/catalog/series/uncensoredhentai/genre=Latest.json?tmo=10000`)).json();
    console.log(`   UncensoredHentai catalog items=${uhCat.metas.length}`);
    assert.ok(uhCat.metas.length >= 10, 'Expected >=10 UncensoredHentai catalog items');
    const uhFirst = uhCat.metas[0];
    assert.ok(uhFirst.id.startsWith('uh:'));
    const uhMeta = await (await fetch(`${base}/meta/series/${encodeURIComponent(uhFirst.id)}.json?tmo=10000`)).json();
    assert.ok(uhMeta.meta && Array.isArray(uhMeta.meta.videos) && uhMeta.meta.videos.length >= 1, 'Expected UncensoredHentai meta with episodes');
    const uhEpId = uhMeta.meta.videos[0].id;
    const uhStrm = await (await fetch(`${base}/stream/series/${encodeURIComponent(uhEpId)}.json?tmo=12000`)).json();
    console.log(`   UncensoredHentai streams on ${uhEpId}: ${uhStrm.streams.length}`);
    assert.ok(uhStrm.streams.length >= 1, 'Expected >=1 UncensoredHentai MP4 stream');
    assert.ok(uhStrm.streams[0].url.includes('/uh-play/'), 'Expected /uh-play proxy URL on UncensoredHentai');
    const uhRange = await fetch(uhStrm.streams[0].url, { headers: { Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(10000) });
    assert.ok(uhRange.status === 200 || uhRange.status === 206, `Expected 200/206 on /uh-play, got ${uhRange.status}`);
    assert.match(uhRange.headers.get('content-type') || '', /^video\/mp4/i);
    await uhRange.body?.cancel();

    console.log('ALL TEXA TESTS PASSED!');
  } finally {
    srv.close();
  }
}

(async () => {
  await runUnitTests();
  await runLiveIntegrationTests();
  process.exit(0);
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
