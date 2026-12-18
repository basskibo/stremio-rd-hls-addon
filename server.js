/**
 * Jednostavan RD → HLS server za stari iPad (iOS 12 Safari).
 *
 *  - Torrentio + Real-Debrid daje direktan HTTP link do fajla.
 *  - ffmpeg pravi HLS (H.264 + AAC, .ts segmenti) koji Safari pušta nativno.
 *  - Titlove server izvlači posebno (ugrađeni + OpenSubtitles), a plejer ih sam crta,
 *    pa može da se bira prevod i pomera sinhronizacija.
 *  - Može preko Stremio addona (/manifest.json) ili direktno iz browsera (/).
 *
 * Pokretanje: npm start  (podešavanja u .env, vidi README.md)
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// U Windows .exe (Node SEA) fajlovi (public/, .env, ffmpeg.exe) stoje pored exe-a.
const ROOT = process.env.IPAD_HLS_SEA
  ? path.dirname(process.execPath)
  : path.dirname(fileURLToPath(import.meta.url));
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {}
const HLS_DIR = path.join(ROOT, 'hls');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const FAVORITES_FILE = path.join(DATA_DIR, 'favorites.json');
const PORT = Number(process.env.PORT) || 3000;
const RD_TOKEN = (process.env.RD_TOKEN || process.env.RD_API_TOKEN || '').trim();
const LAN_URL = trimSlash(process.env.LAN_URL) || `http://${lanIp()}:${PORT}`;
/** Adresa addona za Stremio (npr. ngrok https ako Stremio web ne prihvata http). */
const PUBLIC_URL = trimSlash(process.env.PUBLIC_URL || process.env.NGROK_URL) || LAN_URL;
const TORRENTIO = trimSlash(process.env.TORRENTIO_URL) || 'https://torrentio.strem.fun';
/** Bez 4K/HDR/remux-a — preteški za transkodiranje i nepotrebni za iPad. */
const TORRENTIO_OPTS =
  process.env.TORRENTIO_OPTS ||
  'qualityfilter=brremux,hdrall,dolbyvision,dolbyvisionwithhdr,threed,4k,scr,cam,unknown';
const MAX_SIZE_GB = Number(process.env.MAX_SIZE_GB) || 1.5;
/** Na slabom hardveru (Raspberry Pi) H.264 izvori idu prvi — samo se kopiraju, bez transkodiranja. */
const PREFER_H264 = process.env.PREFER_H264 === '1';
/** Raspberry Pi 3 ne stiže da transkodira HEVC/10-bit — takvi izvori se ne prikazuju. */
const HIDE_HEVC = process.env.HIDE_HEVC === '1';
const HEVC_RE = /x265|hevc|h\.?265|10.?bit|hi10/i;
const AUDIO_LANGS = langList(process.env.AUDIO_LANG || 'jpn,ja,jp');
const SUB_LANGS = langList(process.env.SUB_LANG || 'eng,en');
const MAX_HEIGHT = Number(process.env.MAX_HEIGHT) || 1080;
const X264_PRESET = process.env.X264_PRESET || 'veryfast';
/**
 * Dužina segmenta. Bez -hls_init_time: uz event playlistu ffmpeg ga nikad ne „završi”, pa su svi
 * segmenti seckani na 1 s, a uz kopiranje videa i na 0,1–0,5 s — od toga iPad zastane i ne kreće dalje.
 */
const SEG_SEC = 4;
/** Koliko keširanih izvora se unapred proveri (RD link + ffprobe) kad se otvori lista; 0 = isključeno. */
const PROBE_TOP = process.env.PROBE_TOP != null && process.env.PROBE_TOP !== '' ? Number(process.env.PROBE_TOP) : 4;
/** auto = proba nvenc/qsv/amf/vaapi pa libx264; može i tačno ime (nvenc…) ili x264. */
const HW_ENCODER = (process.env.HW_ENCODER || 'auto').toLowerCase();
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || '/dev/dri/renderD128';
const EXE = process.platform === 'win32' ? '.exe' : '';
const localBin = (name) => (fs.existsSync(path.join(ROOT, name + EXE)) ? path.join(ROOT, name + EXE) : name);
const FFMPEG = process.env.FFMPEG_PATH || localBin('ffmpeg');
const FFPROBE = process.env.FFPROBE_PATH || localBin('ffprobe');

const KITSU = 'https://anime-kitsu.strem.fun';
const CINEMETA = 'https://v3-cinemeta.strem.io';
const OPENSUBS = 'https://opensubtitles-v3.strem.io';

function trimSlash(s) {
  return s ? String(s).trim().replace(/\/+$/, '') : '';
}
function langList(s) {
  return s.split(/[,\s]+/).filter(Boolean).map((x) => x.toLowerCase());
}
function lanIp() {
  // Windows ima gomilu virtuelnih mreža (WSL, Hyper-V, VirtualBox…) — kućni LAN ide prvi.
  const virt = /virtual|vethernet|wsl|hyper-v|vmware|vbox|docker|br-|tailscale|zerotier|loopback/i;
  const all = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) all.push({ name, ip: a.address });
    }
  }
  const rank = (x) => (virt.test(x.name) ? 2 : 0) + (/^(192\.168|10)\./.test(x.ip) ? 0 : 1);
  all.sort((a, b) => rank(a) - rank(b));
  return all.length ? all[0].ip : '127.0.0.1';
}
function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}
const hashKey = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${url.replace(RD_TOKEN, '***')}`);
  return res.text();
}
const getJson = async (url) => JSON.parse(await fetchText(url));

/** Mali keš za meta/katalog/titl odgovore (One Piece meta ima 1400 epizoda). */
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await fn();
  cache.set(key, { value, until: Date.now() + ttlMs });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  return value;
}

// ---------------------------------------------------------------------------
// Katalog: pretraga, meta, epizode
// ---------------------------------------------------------------------------

function posterFor(m) {
  if (m.poster) return m.poster;
  const imdb = m.imdb_id || (String(m.id).startsWith('tt') ? m.id : '');
  return imdb ? `https://images.metahub.space/poster/medium/${imdb}/img` : '';
}
const brief = (m) => ({ id: m.id, type: m.type, name: m.name, poster: posterFor(m), year: m.releaseInfo || m.year || '' });

/** Spori katalog (Cinemeta zna da kasni) ne sme da zadrži ostale. */
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

async function catalogs(lists) {
  const results = await Promise.allSettled(lists.map(([, url]) => withTimeout(getJson(url), 6000)));
  return lists.map(([name], i) => ({
    name,
    items: results[i].status === 'fulfilled' ? (results[i].value.metas || []).slice(0, 20).map(brief) : [],
  }));
}

function search(q) {
  const e = encodeURIComponent(q);
  return catalogs([
    ['Anime', `${KITSU}/catalog/anime/kitsu-anime-list/search=${e}.json`],
    ['Serije', `${CINEMETA}/catalog/series/top/search=${e}.json`],
    ['Filmovi', `${CINEMETA}/catalog/movie/top/search=${e}.json`],
  ]);
}

function home() {
  return cached('home', 3600_000, () =>
    catalogs([
      ['Popularni anime', `${KITSU}/catalog/anime/kitsu-anime-trending.json`],
      ['Trenutno se emituje', `${KITSU}/catalog/anime/kitsu-anime-airing.json`],
      ['Popularne serije', `${CINEMETA}/catalog/series/top.json`],
    ])
  );
}

function rawMeta(type, id) {
  const base = id.startsWith('kitsu:') ? KITSU : CINEMETA;
  return cached(`meta:${type}:${id}`, 6 * 3600_000, async () => (await getJson(`${base}/meta/${type}/${encodeURIComponent(id)}.json`)).meta);
}

/**
 * Sličice epizoda sa TVmaze-a, po datumu emitovanja: { 'YYYY-MM-DD': [url, ...] }.
 * Cinemeta/Kitsu daju metahub linkove koji za duge serije (One Piece) uglavnom vraćaju 404.
 */
function tvmazeThumbs(imdb) {
  return cached(`tvmaze:${imdb}`, 24 * 3600_000, async () => {
    try {
      const show = await withTimeout(getJson(`https://api.tvmaze.com/lookup/shows?imdb=${imdb}`), 6000);
      const eps = await withTimeout(getJson(`https://api.tvmaze.com/shows/${show.id}/episodes`), 6000);
      const byDate = {};
      for (const e of eps) {
        if (e.airdate) (byDate[e.airdate] = byDate[e.airdate] || []).push(e.image ? e.image.medium : '');
      }
      return byDate;
    } catch (e) {
      log('TVmaze sličice:', imdb, e.message);
      return {};
    }
  });
}

const shiftDay = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);

/** Dodeli TVmaze sličicu svakoj epizodi istog datuma (±1 dan zbog vremenskih zona), redom. */
function applyTvmazeThumbs(videos, byDate) {
  const used = {};
  for (const v of videos) {
    if (!v.season || !v.released) continue; // specijali se ne poklapaju pouzdano
    for (const d of [v.released, shiftDay(v.released, 1), shiftDay(v.released, -1)]) {
      const list = byDate[d];
      const i = used[d] || 0;
      if (list && i < list.length) {
        used[d] = i + 1;
        if (list[i]) v.thumb = list[i];
        break;
      }
    }
  }
}

async function meta(type, id) {
  const m = await rawMeta(type, id);
  const videos = (m.videos || [])
    .map((v) => ({
      id: v.id,
      season: Number(v.season) || 0,
      episode: Number(v.episode || v.number) || 0,
      title: v.title || v.name || '',
      released: (v.released || '').slice(0, 10),
      thumb: v.thumbnail || '',
    }))
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  const imdb = m.imdb_id || (String(m.id).startsWith('tt') ? m.id : '') || ((m.videos || [])[0] || {}).imdb_id;
  if (imdb && videos.length > 1) applyTvmazeThumbs(videos, await tvmazeThumbs(imdb));
  return {
    id: m.id,
    type: m.type,
    name: m.name,
    poster: posterFor(m),
    background: m.background || '',
    description: m.description || '',
    year: m.releaseInfo || m.year || '',
    videos,
  };
}

// ---------------------------------------------------------------------------
// Omiljeno (JSON fajl na serveru — preživi brisanje Safari keša)
// ---------------------------------------------------------------------------

function readFavorites() {
  try {
    return JSON.parse(fs.readFileSync(FAVORITES_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeFavorites(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FAVORITES_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, FAVORITES_FILE);
}

function addFavorite(item) {
  if (!item || !item.id || !item.type) throw new Error('Nedostaje id/type');
  const entry = {
    id: String(item.id),
    type: String(item.type),
    name: String(item.name || ''),
    poster: String(item.poster || ''),
    year: String(item.year || ''),
    added: new Date().toISOString(),
  };
  const list = readFavorites().filter((f) => f.id !== entry.id);
  list.unshift(entry);
  writeFavorites(list);
  return list;
}

function removeFavorite(id) {
  const list = readFavorites().filter((f) => f.id !== id);
  writeFavorites(list);
  return list;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 100_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(new Error('Neispravan JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Izvori (Torrentio + RD)
// ---------------------------------------------------------------------------

/** key → { url, label, type, id }; linkovi u Stremio/browseru nose samo ključ, ne RD token. */
const sourcesByKey = new Map();

function sizeGb(text) {
  const m = String(text).match(/([\d.]+)\s*([KMGT])B/i);
  if (!m) return null;
  return Number(m[1]) * { K: 1e-6, M: 1e-3, G: 1, T: 1e3 }[m[2].toUpperCase()];
}

/** Fansub/web grupe koje izbacuju japanski zvuk + engleski titl. */
const SUB_GROUPS = new Set(['subsplease', 'horriblesubs', 'erai-raws', 'asw', 'ember', 'judas', 'yameii', 'varyg', 'anime time',
  'mtbb', 'minimtbb', '9volt', 'hatsubs', 'tatakaesubs', 'lia', 'sallysubs', 'kametsu', 'df68', 'sokudo', 'commie', 'gjm',
  'kaleido-subs', 'smol', 'ao', 'one pace', 'muhn pace', 'rapta', 'nandesuka', 'trix', 'newbsubs', 'cleo', 'dkb', 'bluelobster', 'kawaiika']);
/** „Raw” grupe: japanski zvuk, bez titla. */
const RAW_RE = /\b(nanako|ohys|leopard|beatrice|snow|sofcj|kawaiika|lilith|nyanko)[\s-]?raws?\b|\[raw\]/i;
const RU_AUDIO_RE = /RUS\((int|ext)\)|\banidub|anilibria|animevost|dream ?cast|shiza|\b[MD]VO\b/i;

/**
 * Šta izdanje ima, po nazivu i Torrentio oznakama („Dubbed / Multi Subs / Dual Audio / 🇬🇧”):
 *  audio: sub (japanski) | dual (JP+EN) | dub (samo EN) | multi | ru | raw | ''
 *  subs:  en | multi | burned | fr | ru | none | ''
 * Ovo je procena; posle ffprobe-a (trackSummary) zna se tačno.
 */
function describeRelease(release, file, langs) {
  const t = `${release}\n${file}\n${langs}`;
  const groups = [releaseGroup(release), releaseGroup(file)];
  const subGroup = groups.some((g) => SUB_GROUPS.has(g));
  const cyrillic = /[Ѐ-ӿ]/.test(release);
  const multiAudio = /multi[\s._-]*audio|\bmulti\b(?![\s._-]*subs?)|multilang|super multi/i.test(t);
  const dual = /dual[\s._-]*audio|\bdual\b|\beng(lish)?[\s._+&-]+jap(anese)?\b|\bjap(anese)?[\s._+&-]+eng(lish)?\b|\beng\+jap\b/i.test(t);
  const dub = /\bdub(bed|s)?\b/i.test(t);
  const ru = (cyrillic && !/\bjap/i.test(t)) || RU_AUDIO_RE.test(t) || (!cyrillic && /🇷🇺/u.test(langs) && !/🇬🇧|🇺🇸|multi|subs/iu.test(langs));
  const raw = (RAW_RE.test(t) || /\bRAW\b/.test(t)) && !/subs?\b|subtitle/i.test(t);
  const jp = dual || subGroup || raw || /\bjap(anese)?\b|\bjpn\b|\bvostfr\b|\bsub(bed|s)?\b|subtitle/i.test(t);

  let audio = '';
  if (multiAudio) audio = 'multi';
  else if (dual) audio = 'dual';
  else if (ru && !jp) audio = 'ru';
  else if (dub) audio = 'dub';
  else if (raw) audio = 'raw';
  else if (jp) audio = ru ? 'multi' : 'sub';

  let subs = '';
  if (/hard[\s._-]*sub|\bHC\b/i.test(t)) subs = 'burned';
  else if (/multi[\s._-]*subs?|multiple[\s._-]*subtitles?|\bmsubs\b|sub:\s*\w+\s+\w+/i.test(t)) subs = 'multi';
  else if (cyrillic) subs = 'ru';
  else if (/vostfr/i.test(t)) subs = 'fr';
  else if (subGroup || /eng(lish)?[\s._-]*subs?|\besubs?\b|\bsubs?[\s:._-]+eng|\bsub(bed|s)?\b|subtitle/i.test(t)) subs = 'en';
  else if (raw) subs = 'none';
  return { audio, subs };
}

/** Koliko izdanje odgovara podešenom zvuku/titlu (podrazumevano: japanski zvuk + engleski titl). */
function langScore({ audio, subs }) {
  const wantJp = AUDIO_LANGS.some((l) => ['jpn', 'ja', 'jp'].includes(l));
  const a = { sub: 3, dual: 3, multi: 1, raw: -2, dub: wantJp ? -3 : 3, ru: -4 }[audio] || 0;
  const s = { en: 3, multi: 2, burned: 1, fr: -2, ru: -3, none: -3 }[subs] || 0;
  return a + s;
}

const LANG_SHORT = { jpn: 'JP', ja: 'JP', eng: 'EN', en: 'EN', spa: 'ES', es: 'ES', por: 'PT', pt: 'PT', fre: 'FR', fra: 'FR', fr: 'FR',
  ger: 'DE', deu: 'DE', de: 'DE', ita: 'IT', it: 'IT', rus: 'RU', ru: 'RU', ara: 'AR', chi: 'ZH', zho: 'ZH', kor: 'KO',
  pol: 'PL', tur: 'TR', hin: 'HI', ind: 'ID', may: 'MS', msa: 'MS', tha: 'TH', vie: 'VI', ukr: 'UK', hrv: 'HR', srp: 'SR' };

function trackLang(s) {
  const l = tag(s, 'language');
  const title = tag(s, 'title');
  if (LANG_SHORT[l]) return LANG_SHORT[l];
  if (/japan/.test(title)) return 'JP';
  if (/english/.test(title)) return 'EN';
  return l && l !== 'und' ? l.toUpperCase() : '?';
}

/** Tačne trake iz ffprobe-a, za prikaz u listi izvora. */
function trackSummary(probe) {
  const streams = probe.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !disp(s, 'attached_pic'));
  const audio = [...new Set(streams.filter((s) => s.codec_type === 'audio').map(trackLang))];
  const subs = [];
  for (const s of streams.filter((x) => x.codec_type === 'subtitle')) {
    const extra = [];
    if (/sign|song|forced/.test(tag(s, 'title')) || disp(s, 'forced')) extra.push('natpisi');
    if (BITMAP_SUBS.has(s.codec_name)) extra.push('slika');
    const label = trackLang(s) + (extra.length ? ` (${extra.join(', ')})` : '');
    if (!subs.includes(label)) subs.push(label);
  }
  const enSubs = streams.filter((s) => s.codec_type === 'subtitle' && subScore(s) > 0);
  const enSub = enSubs.length > 0;
  // Samo PGS (slika) engleski: mora da se „upeče” u video — radi, ali uvek uz konverziju.
  const enText = enSubs.some((s) => !BITMAP_SUBS.has(s.codec_name));
  const jp = audio.includes('JP');
  const en = audio.includes('EN');
  return {
    video: v ? `${String(v.codec_name).toUpperCase()} ${v.height || '?'}p${/10/.test(v.pix_fmt || '') ? ' 10-bit' : ''}` : '',
    copy: Boolean(v && canCopyVideo(v) && (enText || !enSub)),
    audio,
    subs,
    audioKind: audio.length > 2 ? 'multi' : jp && en ? 'dual' : jp ? (enSub ? 'sub' : 'raw') : en ? 'dub' : audio.includes('RU') ? 'ru' : '',
    subsKind: enText ? 'en' : enSub ? 'enimg' : subs.length ? 'other' : 'none',
  };
}

async function findSources(type, id) {
  if (!RD_TOKEN) throw new Error('RD_TOKEN nije podešen u .env');
  const torType = type === 'movie' ? 'movie' : 'series';
  const opts = [TORRENTIO_OPTS, `realdebrid=${RD_TOKEN}`].filter(Boolean).join('|');
  // Keš 10 min: povratak na listu, „sledeća epizoda” i Stremio ne čekaju Torrentio ponovo.
  const data = await cached(`torrentio:${torType}:${id}`, 10 * 60_000, () =>
    getJson(`${TORRENTIO}/${opts}/stream/${torType}/${encodeURIComponent(id)}.json`)
  );
  const out = [];
  let tooBig = 0;
  let hevcHidden = 0;
  (data.streams || []).forEach((s, order) => {
    if (!s.url) return;
    const name = String(s.name || '');
    const title = String(s.title || '');
    const lines = title.split('\n');
    const info = lines.find((l) => /💾|👤/.test(l)) || '';
    const size = (info.match(/💾\s*([\d.]+\s*[KMGT]B)/) || [])[1] || '';
    const gb = sizeGb(size);
    if (gb != null && gb > MAX_SIZE_GB) {
      tooBig += 1;
      return;
    }
    if (HIDE_HEVC && HEVC_RE.test(title)) {
      hevcHidden += 1;
      return;
    }
    const file = (s.behaviorHints && s.behaviorHints.filename) || lines[lines.length > 1 ? 1 : 0] || '';
    // Torrentio: naslov / fajl / 👤 💾 ⚙️ / jezici i oznake (Dubbed / Multi Subs / 🇬🇧).
    const langs = lines.slice(lines.indexOf(info) + 1).join(' ').trim();
    const kind = describeRelease(lines[0] || file, file, langs);
    const src = {
      key: hashKey(s.url),
      cached: /RD\+/.test(name),
      quality: name.split('\n').slice(1).join(' ').trim(),
      file,
      release: lines[0] || file,
      size,
      seeds: (info.match(/👤\s*(\d+)/) || [])[1] || '',
      langs,
      audioKind: kind.audio,
      subsKind: kind.subs,
      subsHint: langScore(kind),
      h264: /\b(x264|h\.?264|avc)\b/i.test(title) && !HEVC_RE.test(title),
      order,
    };
    sourcesByKey.set(src.key, { url: s.url, label: file || src.release, type, id });
    out.push(src);
  });
  // Keširani na RD-u prvi (kreću odmah), pa verovatno sa engleskim titlom, pa Torrentio redosled.
  const h264First = (a, b) => Number(b.h264) - Number(a.h264);
  out.sort(
    (a, b) =>
      Number(b.cached) - Number(a.cached) ||
      (PREFER_H264 && h264First(a, b)) ||
      b.subsHint - a.subsHint ||
      h264First(a, b) ||
      a.order - b.order
  );
  const sources = out.slice(0, 25);
  for (const src of sources) src.tracks = knownTracks(src.key);
  const checking = prewarm(sources);
  return { maxSizeGb: MAX_SIZE_GB, tooBig, hevcHidden, checking, sources };
}

/**
 * Prvih PROBE_TOP keširanih izvora se odmah pripremi u pozadini (RD link + ffprobe):
 * klik na njih kreće bez čekanja, a lista dobija tačne trake (zvuk/titlovi).
 */
function prewarm(sources) {
  const keys = sources.filter((s) => s.cached && !s.tracks).slice(0, PROBE_TOP).map((s) => s.key);
  let i = 0;
  const next = () => {
    if (i >= keys.length) return;
    prepareSource(keys[i++]).catch(() => {}).finally(next);
  };
  for (let n = 0; n < 2; n++) next(); // najviše 2 istovremeno
  return keys;
}

/** Trake izvora ako je već pročitan: objekat, { error }, ili null dok se čita. */
function knownTracks(key) {
  const hit = probeCache.get(key);
  if (!hit) return null;
  if (hit.tracks) return hit.tracks;
  if (hit.error) return { error: hit.error };
  return null;
}

/** Torrentio /resolve vraća 302 ka RD linku; ako RD još skida, vraća video-placeholder. */
async function resolveDirectUrl(url) {
  if (!url.startsWith(TORRENTIO)) return url;
  const res = await fetch(url, { redirect: 'manual' });
  const loc = res.headers.get('location');
  if (!loc) throw new Error(`Torrentio resolve: HTTP ${res.status}`);
  if (/\/videos\/|torrentio/.test(loc) && !/real-debrid/.test(loc)) {
    const what = (loc.match(/videos\/(\w+)/) || [])[1] || loc;
    throw new Error(
      what.startsWith('downloading')
        ? 'Real-Debrid još skida ovaj torrent — izaberi izvor sa ⚡ ili probaj kasnije.'
        : what.startsWith('download_failed')
          ? 'Real-Debrid ne može da skine ovaj torrent — izaberi drugi izvor.'
          : `Real-Debrid/Torrentio greška: ${what}`
    );
  }
  return loc;
}

// ---------------------------------------------------------------------------
// ffprobe + izbor traka
// ---------------------------------------------------------------------------

function ffprobe(url) {
  return new Promise((resolve, reject) => {
    execFile(
      FFPROBE,
      ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', '-show_chapters', url],
      { timeout: 90_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`ffprobe: ${(stderr || err.message).trim().slice(-300)}`));
        resolve(JSON.parse(stdout));
      }
    );
  });
}

const BITMAP_SUBS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub', 'dvb_teletext']);
const tag = (s, k) => String((s.tags && (s.tags[k] || s.tags[k.toUpperCase()])) || '').toLowerCase();
const disp = (s, k) => Boolean(s.disposition && s.disposition[k]);

function trackLabel(s) {
  const title = (s.tags && (s.tags.title || s.tags.TITLE)) || '';
  return [tag(s, 'language') || '?', title, s.codec_name].filter(Boolean).join(' · ');
}

/** Ocena titla: engleski gore, „Full/Dialogue” još više, „Signs & Songs/Forced” dole. */
function subScore(s) {
  const t = tag(s, 'title');
  let n = 0;
  if (SUB_LANGS.includes(tag(s, 'language')) || /english/.test(t)) n += 50;
  if (/sign|song|forced/.test(t) || disp(s, 'forced')) n -= 100;
  if (/full|dialog/.test(t)) n += 10;
  if (disp(s, 'default')) n += 1;
  return n;
}

/** H.264 8-bit ≤ MAX_HEIGHT iPad pušta direktno — samo se kopira, bez konverzije. */
function canCopyVideo(v) {
  return v.codec_name === 'h264' && v.pix_fmt === 'yuv420p' && (!v.level || v.level <= 42) && (v.height || 0) <= MAX_HEIGHT;
}

function pickTracks(probe, audioIndex) {
  const streams = probe.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && !disp(s, 'attached_pic'));
  if (!video) throw new Error('Fajl nema video traku');

  const audios = streams.filter((s) => s.codec_type === 'audio');
  const audio =
    audios.find((s) => s.index === audioIndex) ||
    audios.find((s) => AUDIO_LANGS.includes(tag(s, 'language'))) ||
    audios.find((s) => /japan/.test(tag(s, 'title'))) ||
    audios.find((s) => disp(s, 'default')) ||
    audios[0];

  const subs = streams.filter((s) => s.codec_type === 'subtitle');
  const textSubs = subs.filter((s) => !BITMAP_SUBS.has(s.codec_name)).slice(0, 12);
  // PGS se ne može crtati u plejeru — „upeče” se u sliku samo ako nema tekstualnog engleskog.
  const bitmapEng = subs
    .filter((s) => BITMAP_SUBS.has(s.codec_name) && subScore(s) > 0)
    .sort((a, b) => subScore(b) - subScore(a))[0];
  const hasEngText = textSubs.some((s) => subScore(s) > 0);
  return { video, audio, audios, textSubs, burnSub: !hasEngText && bitmapEng ? bitmapEng : null };
}

// ---------------------------------------------------------------------------
// Titlovi: parsiranje i čišćenje (ASS karaoke/natpisi, SRT)
// ---------------------------------------------------------------------------

function parseTime(t) {
  const m = String(t).trim().match(/(?:(\d+):)?(\d+):(\d+)[.,](\d+)/);
  if (!m) return NaN;
  return (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3] + Number(`0.${m[4]}`);
}

/**
 * ASS → [[start, end, text, top]]. Izbacuje ono što kao običan titl izgleda kao smeće:
 * crteže (\p1), pozicionirane natpise (\pos/\move), natpise/karaoke/romaji stilove i
 * „slovo po slovo” linije. Prevod pesama ostaje; `top` = linija ide na vrh ekrana
 * (stil ili \an7-9), kao romaji u One Piece fansubovima.
 */
function parseAss(text) {
  const cues = [];
  const styleTop = {};
  let styleFields = null;
  let fields = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('Format:')) {
      const f = line.slice(7).split(',').map((x) => x.trim().toLowerCase());
      if (f.includes('text') && f.includes('start')) fields = f;
      else if (f.includes('alignment')) styleFields = f;
      continue;
    }
    if (line.startsWith('Style:') && styleFields) {
      const parts = line.slice(6).split(',').map((x) => x.trim());
      const al = Number(parts[styleFields.indexOf('alignment')]);
      styleTop[parts[styleFields.indexOf('name')]] = al >= 7 && al <= 9;
      continue;
    }
    if (!line.startsWith('Dialogue:') || !fields) continue;
    const parts = line.slice(9).split(',');
    const rec = {};
    fields.forEach((f, i) => {
      rec[f] = i === fields.length - 1 ? parts.slice(i).join(',') : (parts[i] || '').trim();
    });
    const raw = rec.text || '';
    if (/\\p[1-9]/.test(raw) || /\\(pos|move)\(/.test(raw)) continue;
    if (/sign|kara|title|typeset|^ts\b|romaji|kanji|note/i.test(rec.style || '')) continue;
    const clean = raw
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/gi, '\n')
      .replace(/\\h/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim();
    if (clean.replace(/\s/g, '').length <= 1) continue;
    const an = raw.match(/\\an(\d)/);
    const top = an ? Number(an[1]) >= 7 : Boolean(styleTop[rec.style]);
    const s = parseTime(rec.start);
    const e = parseTime(rec.end);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) cues.push([s, e, clean, top ? 1 : 0]);
  }
  return tidyCues(cues);
}

function parseSrt(text) {
  const cues = [];
  for (const block of text.replace(/^﻿/, '').split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const s = parseTime(a);
    const e = parseTime(b);
    const t = lines
      .slice(i + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\{[^}]*\}/g, '')
      .trim();
    if (t && Number.isFinite(s) && Number.isFinite(e)) cues.push([s, e, t]);
  }
  return tidyCues(cues);
}

/** Sortira i spaja duplikate (isti tekst koji se preklapa ili se nastavlja). */
function tidyCues(cues) {
  cues.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const c of cues) {
    let dup = null;
    for (let k = out.length - 1; k >= 0 && k >= out.length - 20; k--) {
      const o = out[k];
      if (o[2] === c[2] && c[0] <= o[1] + 0.05) {
        dup = o;
        break;
      }
    }
    if (dup) dup[1] = Math.max(dup[1], c[1]);
    else out.push([Math.round(c[0] * 1000) / 1000, Math.round(c[1] * 1000) / 1000, c[2], c[3] || 0]);
  }
  return out;
}

/** Ćirilica/latinica — da ruski titl pogrešno označen kao „eng” ne bude izabran. */
function scriptOf(cues) {
  const sample = cues.slice(0, 80).map((c) => c[2]).join(' ');
  const cyr = (sample.match(/[Ѐ-ӿ]/g) || []).length;
  const lat = (sample.match(/[A-Za-z]/g) || []).length;
  if (cyr + lat < 20) return 'unknown';
  return cyr > lat ? 'cyrillic' : 'latin';
}

/** Spoljni (OpenSubtitles) titlovi preko Stremio OpenSubtitles v3 addona. */
async function externalSubs(type, id) {
  if (!type || !id) return [];
  const ids = [];
  if (id.startsWith('kitsu:')) {
    // Kitsu numeracija (npr. One Piece 800) → IMDb sezona/epizoda; probaj i S1E<apsolutni broj>.
    const kid = id.split(':')[1];
    try {
      const m = await rawMeta('series', `kitsu:${kid}`);
      const v = (m.videos || []).find((x) => x.id === id);
      if (v && v.imdb_id) {
        if (v.imdbSeason) ids.push(['series', `${v.imdb_id}:${v.imdbSeason}:${v.imdbEpisode}`]);
        if (v.episode) ids.push(['series', `${v.imdb_id}:1:${v.episode}`]);
      } else if (m.imdb_id && !(m.videos || []).length) {
        ids.push(['movie', m.imdb_id]);
      }
    } catch (e) {
      log('Kitsu meta za titlove:', e.message);
    }
  } else if (id.startsWith('tt')) {
    ids.push([type === 'movie' ? 'movie' : 'series', id]);
  }
  const seen = new Set();
  const out = [];
  for (const [t, i] of ids) {
    try {
      const d = await cached(`os:${t}:${i}`, 3600_000, () => getJson(`${OPENSUBS}/subtitles/${t}/${i}.json`));
      for (const s of d.subtitles || []) {
        if (!SUB_LANGS.includes(String(s.lang).toLowerCase()) || seen.has(s.url)) continue;
        seen.add(s.url);
        out.push({ sid: `os-${hashKey(s.url)}`, url: s.url });
      }
    } catch (e) {
      log('OpenSubtitles:', e.message);
    }
  }
  return out.slice(0, 15).map((s, n) => ({ ...s, label: `OpenSubtitles EN #${n + 1}`, kind: 'external' }));
}

function loadExternalCues(url) {
  return cached(`oscues:${url}`, 6 * 3600_000, async () => parseSrt(await fetchText(url)));
}

// ---------------------------------------------------------------------------
// Preskakanje uvoda / rezimea, odjavna špica (za „sledeća epizoda”)
// ---------------------------------------------------------------------------

/** Iz poglavlja fajla (BD/fansub izdanja ih često imaju): [{ type: op|ed|recap, start, end }]. */
function chapterSkips(probe, fmtStart) {
  const out = [];
  for (const c of probe.chapters || []) {
    const title = String((c.tags && (c.tags.title || c.tags.TITLE)) || '').trim();
    const start = Number(c.start_time) - fmtStart;
    const end = Number(c.end_time) - fmtStart;
    const len = end - start;
    let type = '';
    if (/^(op|opening|intro|op ?\d|opening ?(song|theme)?|theme song)$/i.test(title)) type = 'op';
    else if (/^(ed|ending|credits|end credits|outro|ed ?\d|ending ?(song|theme)?)$/i.test(title)) type = 'ed';
    else if (/^(recap|previously|summary)$/i.test(title)) type = 'recap';
    if (type && len >= 10 && len <= 200 && !out.some((x) => x.type === type)) out.push({ type, start, end });
  }
  return out;
}

/** MAL id za Kitsu / IMDb id (preko kitsu.app mapiranja, odnosno arm.haglund.dev). */
function malId(kind, id) {
  return cached(`mal:${kind}:${id}`, 7 * 24 * 3600_000, async () => {
    try {
      if (kind === 'kitsu') {
        const d = await withTimeout(getJson(`https://kitsu.app/api/edge/anime/${id}/mappings?filter[externalSite]=myanimelist/anime`), 6000);
        return Number(((d.data || [])[0] || { attributes: {} }).attributes.externalId) || 0;
      }
      const list = await withTimeout(getJson(`https://arm.haglund.dev/api/v2/imdb?id=${id}`), 6000);
      const mals = [...new Set((list || []).map((x) => x.myanimelist).filter(Boolean))];
      return mals.length === 1 ? mals[0] : 0; // više MAL unosa (sezone) → ne znamo koji je
    } catch {
      return 0;
    }
  });
}

/** OP/ED/rezime vremena sa AniSkip-a (zajednička baza za anime). */
async function aniSkips(type, videoId, duration) {
  try {
    const p = String(videoId || '').split(':');
    let mal = 0;
    let ep = 0;
    if (p[0] === 'kitsu') {
      mal = await malId('kitsu', p[1]);
      ep = Number(p[2]) || 1;
    } else if (/^tt\d+$/.test(p[0])) {
      mal = await malId('imdb', p[0]);
      if (type !== 'movie' && p.length === 3) {
        // IMDb sezona/epizoda → redni broj epizode (MAL broji sve sezone redom).
        const m = await rawMeta('series', p[0]);
        const eps = (m.videos || []).filter((v) => Number(v.season) > 0)
          .sort((a, b) => a.season - b.season || (a.episode || a.number) - (b.episode || b.number));
        ep = eps.findIndex((v) => v.id === videoId) + 1;
      } else ep = 1;
    }
    if (!mal || !ep) return [];
    const types = ['op', 'ed', 'recap', 'mixed-op', 'mixed-ed'].map((t) => `types=${t}`).join('&');
    const d = await cached(`aniskip:${mal}:${ep}:${Math.round(duration)}`, 24 * 3600_000, () =>
      withTimeout(getJson(`https://api.aniskip.com/v2/skip-times/${mal}/${ep}?${types}&episodeLength=${Math.round(duration) || 0}`), 6000)
        .catch(() => ({ results: [] }))
    );
    const out = [];
    for (const r of d.results || []) {
      const t = r.skipType.replace('mixed-', '');
      if (!out.some((x) => x.type === t)) out.push({ type: t, start: r.interval.startTime, end: r.interval.endTime });
    }
    return out;
  } catch (e) {
    log('AniSkip:', e.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Sledeća epizoda
// ---------------------------------------------------------------------------

/** Ime grupe izdanja: „[SubsPlease] …” ili „…-GROUP.mkv”. */
function releaseGroup(name) {
  const s = String(name || '');
  const m = s.match(/^\[([^\]]+)\]/) || s.match(/-([A-Za-z0-9]+)(?:\.\w{2,4})?$/);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Izvor za sledeću epizodu: keširan na RD-u, po mogućstvu iste grupe kao trenutni (isti
 * titlovi/kvalitet). Odmah se priprema (RD link + probe) da bi prelazak bio trenutan.
 */
async function nextSource(type, id, prevLabel) {
  const { sources } = await findSources(type, id);
  const ready = sources.filter((s) => s.cached);
  if (!ready.length) return { key: '' };
  const group = releaseGroup(prevLabel);
  const pick = (group && ready.find((s) => releaseGroup(s.file) === group || releaseGroup(s.release) === group)) || ready[0];
  prepareSource(pick.key).catch(() => {});
  return { key: pick.key, label: pick.file || pick.release };
}

// ---------------------------------------------------------------------------
// H.264 enkoder: hardverski (GPU) ako postoji, inače libx264
// ---------------------------------------------------------------------------

/** pre = pre ulaza, fmt = kraj filtera (format slike koji enkoder prima), args = enkoder. */
const ENCODERS = {
  nvenc: {
    fmt: 'format=yuv420p',
    args: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-forced-idr', '1', '-profile:v', 'high', '-level', '4.1', '-maxrate', '8M', '-bufsize', '16M'],
  },
  qsv: {
    fmt: 'format=nv12',
    args: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '23', '-profile:v', 'high', '-level', '41'],
  },
  amf: {
    fmt: 'format=nv12',
    args: ['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', 'speed', '-rc', 'vbr_peak', '-b:v', '5M', '-maxrate', '8M', '-profile:v', 'high', '-level', '4.1'],
  },
  vaapi: {
    pre: ['-vaapi_device', VAAPI_DEVICE],
    fmt: 'format=nv12,hwupload',
    args: ['-c:v', 'h264_vaapi', '-qp', '23', '-profile:v', 'high', '-level', '4.1'],
  },
  x264: {
    fmt: 'format=yuv420p',
    args: ['-c:v', 'libx264', '-preset', X264_PRESET, '-crf', '21', '-profile:v', 'high', '-level', '4.1', '-maxrate', '8M', '-bufsize', '16M'],
  },
};

/** Kratka proba: da li ovaj enkoder stvarno radi na ovoj mašini (drajver, GPU). */
function encoderWorks(name) {
  const e = ENCODERS[name];
  const args = ['-hide_banner', '-loglevel', 'error', ...(e.pre || []), '-f', 'lavfi', '-i', 'testsrc=d=1:r=24:s=640x360',
    '-vf', e.fmt, ...e.args, '-frames:v', '10', '-f', 'null', '-'];
  return new Promise((resolve) => execFile(FFMPEG, args, { timeout: 20_000, windowsHide: true }, (err) => resolve(!err)));
}

let encoder = 'x264';
const encoderReady = (async () => {
  const candidates =
    HW_ENCODER === 'auto'
      ? ['nvenc', 'qsv', 'amf', ...(process.platform === 'linux' ? ['vaapi'] : [])]
      : ENCODERS[HW_ENCODER] && HW_ENCODER !== 'x264' ? [HW_ENCODER] : [];
  for (const name of candidates) {
    if (await encoderWorks(name)) {
      encoder = name;
      break;
    }
  }
  log(`Video enkoder: ${encoder === 'x264' ? `libx264 (${X264_PRESET})` : encoder}`);
})();

// ---------------------------------------------------------------------------
// ffmpeg posao (samo jedan istovremeno — kućna upotreba)
// ---------------------------------------------------------------------------

/** key → { input, probe, until }: premotavanje i promena zvuka ne čekaju ponovo RD i ffprobe. */
const probeCache = new Map();
const PROBE_TTL = 2 * 3600_000;

let job = null;

function stopJob() {
  if (!job) return;
  const old = job;
  job = null;
  if (old.proc && old.proc.exitCode === null) old.proc.kill('SIGKILL');
  fs.rm(old.dir, { recursive: true, force: true }, () => {});
}

function startJob(key, startSec, audioIndex) {
  const jobId = `${key}-${startSec}-${audioIndex >= 0 ? audioIndex : 'a'}`;
  if (job && job.id === jobId && !job.error) return job;
  const source = sourcesByKey.get(key);
  if (!source) throw new Error('Nepoznat izvor — vrati se na listu izvora i izaberi ponovo (server je možda restartovan).');
  stopJob();
  const dir = path.join(HLS_DIR, jobId);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const j = {
    id: jobId,
    key,
    dir,
    label: source.label,
    videoType: source.type || '',
    videoId: source.id || '',
    startSec,
    state: 'resolve',
    info: {},
    audios: [],
    audioIndex: -1,
    embedded: [],
    external: null,
    skips: [],
    error: null,
    proc: null,
    tail: [],
    t0: Date.now(),
  };
  job = j;
  j.externalPromise = externalSubs(source.type, source.id).then((list) => (j.external = list));
  runJob(j, audioIndex).catch((e) => failJob(j, e));
  return j;
}

function failJob(j, e) {
  j.error = e.message || String(e);
  j.state = 'error';
  probeCache.delete(j.key); // možda je RD link istekao — sledeći put ispočetka
  log('GREŠKA:', j.error);
}

/**
 * RD link + ffprobe za izvor, zapamćeno 2 h. Isti posao deli start videa i priprema
 * sledeće epizode, pa sledeća kreće bez čekanja.
 */
function prepareSource(key) {
  const hit = probeCache.get(key);
  if (hit && hit.until > Date.now() && !hit.error) return hit.promise;
  const source = sourcesByKey.get(key);
  if (!source) return Promise.reject(new Error('Nepoznat izvor'));
  const t0 = Date.now();
  const promise = (async () => {
    const input = await resolveDirectUrl(source.url);
    const probe = await ffprobe(input);
    log(`Resolve + probe: ${((Date.now() - t0) / 1000).toFixed(1)}s — ${source.label}`);
    return { input, probe };
  })();
  const entry = { promise, until: Date.now() + PROBE_TTL, tracks: null, error: '' };
  probeCache.set(key, entry);
  promise.then(
    ({ probe }) => (entry.tracks = trackSummary(probe)),
    (e) => {
      // Greška ostaje kratko vidljiva u listi, a sledeći pokušaj kreće ispočetka.
      entry.error = e.message;
      entry.until = Date.now() + 60_000;
    }
  );
  if (probeCache.size > 50) probeCache.delete(probeCache.keys().next().value);
  return promise;
}

async function runJob(j, audioIndex) {
  log('Start:', j.label, j.startSec ? `od ${j.startSec}s` : '');
  const { input, probe } = await prepareSource(j.key);
  if (job !== j) return;
  await encoderReady;
  if (job !== j) return;
  const t = pickTracks(probe, audioIndex);
  const v = t.video;
  const copyVideo = !t.burnSub && canCopyVideo(v);
  j.audios = t.audios.map((a) => ({ index: a.index, label: trackLabel(a) }));
  j.audioIndex = t.audio ? t.audio.index : -1;
  j.embedded = t.textSubs.map((s) => ({
    sid: `emb-${s.index}`,
    index: s.index,
    label: trackLabel(s),
    score: subScore(s),
    kind: 'embedded',
    file: path.join(j.dir, `sub_${s.index}.ass`),
  }));
  j.info = {
    video: `${v.codec_name} ${v.width}x${v.height} ${v.pix_fmt || ''} → ${copyVideo ? 'kopija' : `H.264 (${encoder})`}`,
    audio: t.audio ? trackLabel(t.audio) : 'nema',
    burned: t.burnSub ? trackLabel(t.burnSub) : '',
    duration: Number(probe.format && probe.format.duration) || 0,
  };
  j.fmtStart = Number(probe.format && probe.format.start_time) || 0;
  j.skips = chapterSkips(probe, j.fmtStart);
  aniSkips(j.videoType, j.videoId, j.info.duration).then((list) => {
    // Poglavlja iz fajla su tačnija; AniSkip dopunjuje samo ono što fali.
    const have = new Set(j.skips.map((x) => x.type));
    j.skips = j.skips.concat(list.filter((x) => !have.has(x.type)));
  });
  log('Trake:', JSON.stringify(j.info), `ugrađenih titlova: ${j.embedded.length}`);
  spawnEncode(j, input, t, copyVideo, encoder);
}

function spawnEncode(j, input, t, copyVideo, enc) {
  const v = t.video;
  const e = ENCODERS[enc];
  const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];
  if (!copyVideo && e.pre) args.push(...e.pre);
  if (/^https?:/.test(input)) {
    args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '10');
  }
  if (j.startSec > 0) args.push('-ss', String(j.startSec));
  // -copyts: izlaz zadržava vremena izvora, pa titlovi (ugrađeni i spoljni) idu po istom satu.
  args.push('-copyts', '-i', input);

  // Izlaz 1: HLS (video + audio).
  const scale = `scale=-2:'min(${MAX_HEIGHT},ih)',${e.fmt}`;
  if (t.burnSub) {
    args.push('-filter_complex', `[0:${v.index}][0:${t.burnSub.index}]overlay,${scale}[v]`, '-map', '[v]');
  } else {
    args.push('-map', `0:${v.index}`);
    if (!copyVideo) args.push('-vf', scale);
  }
  if (copyVideo) {
    args.push('-c:v', 'copy');
  } else {
    args.push(...e.args, '-force_key_frames', `expr:gte(t,n_forced*${SEG_SEC})`);
  }
  if (t.audio) {
    // AAC stereo se samo kopira (manje posla za CPU), ostalo → AAC stereo.
    const copyAudio = t.audio.codec_name === 'aac' && (t.audio.channels || 2) <= 2;
    args.push('-map', `0:${t.audio.index}`, ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '160k', '-ac', '2']));
  }
  args.push(
    '-muxdelay', '0', '-muxpreload', '0',
    '-f', 'hls', '-hls_time', String(SEG_SEC), '-hls_list_size', '0',
    '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments+temp_file',
    '-hls_segment_filename', path.join(j.dir, 'seg_%05d.ts'),
    path.join(j.dir, 'stream.m3u8')
  );
  // Izlazi 2..n: svaki tekstualni titl kao .ass (piše se usput, dok se video konvertuje).
  // -ignore_readorder: inače ASS muxer drži sve linije do kraja ako fansub nije u ReadOrder redu.
  for (const s of j.embedded) {
    args.push('-map', `0:${s.index}`, '-c:s', 'ass', '-flush_packets', '1', '-f', 'ass', '-ignore_readorder', '1', s.file);
  }

  j.state = 'encode';
  const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  j.proc = proc;
  proc.stderr.on('data', (d) => {
    j.tail.push(...String(d).split('\n').filter(Boolean));
    j.tail = j.tail.slice(-20);
  });
  proc.on('exit', (code, signal) => {
    if (job !== j) return;
    if (code === 0) {
      j.state = 'done';
      log('Gotovo:', j.label);
    } else if (!signal && !copyVideo && enc !== 'x264' && !fs.existsSync(path.join(j.dir, 'seg_00000.ts'))) {
      // GPU enkoder ne prihvata ovaj video (npr. drajver) — ostatak sesije ide preko libx264.
      log(`${enc} nije uspeo (${j.tail.slice(-2).join(' | ')}), prelazim na libx264`);
      encoder = 'x264';
      j.tail = [];
      j.info.video = j.info.video.replace(`(${enc})`, '(x264)');
      spawnEncode(j, input, t, copyVideo, 'x264');
    } else if (!signal) {
      failJob(j, new Error(`ffmpeg izašao (${code}): ${j.tail.slice(-3).join(' | ')}`));
    }
  });
}

/**
 * Koje vreme izvora odgovara video.currentTime = 0. Uz -ss i kopiranje videa to je
 * ključni frejm pre traženog trenutka, pa se čita iz prvog segmenta.
 */
function detectOrigin(j) {
  if (j.origin != null || j.originPending) return;
  j.originPending = true;
  execFile(
    FFPROBE,
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', path.join(j.dir, 'seg_00000.ts')],
    { timeout: 10_000, windowsHide: true },
    (err, stdout) => {
      j.originPending = false;
      const pts = parseFloat(stdout);
      if (!err && Number.isFinite(pts)) j.origin = Math.max(0, Math.round((pts - j.fmtStart) * 1000) / 1000);
    }
  );
}

function jobStatus(j) {
  let segments = 0;
  let encodedSec = 0;
  try {
    for (const m of fs.readFileSync(path.join(j.dir, 'stream.m3u8'), 'utf8').matchAll(/#EXTINF:([\d.]+)/g)) {
      segments += 1;
      encodedSec += Number(m[1]);
    }
  } catch {}
  if (segments >= 1) detectOrigin(j);
  // Dva segmenta (~8 s) da iPad krene bez zastoja.
  const ready = !j.error && j.origin != null && ((segments >= 2 && encodedSec >= 3) || j.state === 'done');
  if (ready && !j.readyLogged) {
    j.readyLogged = true;
    log(`Spremno za gledanje posle ${((Date.now() - j.t0) / 1000).toFixed(1)}s`);
  }
  return {
    id: j.id,
    key: j.key,
    label: j.label,
    videoType: j.videoType,
    videoId: j.videoId,
    state: j.state,
    error: j.error,
    info: j.info,
    audios: j.audios,
    audioIndex: j.audioIndex,
    startSec: j.startSec,
    encodedSec: Math.round(encodedSec * 10) / 10,
    origin: j.origin == null ? null : j.origin,
    ready,
    playlist: `/hls/${j.id}/stream.m3u8`,
    skips: j.skips,
  };
}

/** Ugrađeni titl; vremena se svode na „od početka fajla” kao i kod spoljnih titlova. */
function embeddedCues(j, s) {
  let cues = [];
  try {
    cues = parseAss(fs.readFileSync(s.file, 'utf8'));
  } catch {}
  return j.fmtStart ? cues.map(([a, b, t, top]) => [a - j.fmtStart, b - j.fmtStart, t, top]) : cues;
}

/** Lista titlova za trenutni video + predlog koji da se uključi. */
async function subsList(j) {
  await Promise.race([j.externalPromise, new Promise((r) => setTimeout(r, 8000))]);
  const embedded = j.embedded.map((s) => {
    const cues = embeddedCues(j, s);
    const script = scriptOf(cues);
    let score = s.score;
    if (script === 'cyrillic') score -= 200;
    if (script === 'latin') score += 5;
    if (!cues.length && j.state === 'done') score -= 100;
    const sample = cues[Math.min(cues.length - 1, 5)];
    return {
      sid: s.sid,
      kind: s.kind,
      label: s.label + (script === 'cyrillic' ? ' (ćirilica)' : ''),
      sample: sample ? sample[2].replace(/\n/g, ' ').slice(0, 70) : '',
      score,
    };
  });
  const external = (j.external || []).map(({ sid, label, kind }) => ({ sid, label, kind, sample: '' }));
  const bestEmb = embedded.filter((s) => s.score > 0).sort((a, b) => b.score - a.score)[0];
  return {
    default: bestEmb ? bestEmb.sid : external.length ? external[0].sid : '',
    burned: j.info.burned || '',
    pending: !j.embedded.length && !['encode', 'done', 'error'].includes(j.state),
    subs: [...embedded, ...external],
  };
}

async function subCues(j, sid) {
  const emb = j.embedded.find((s) => s.sid === sid);
  if (emb) return { cues: embeddedCues(j, emb), complete: j.state === 'done' };
  const ext = (j.external || []).find((s) => s.sid === sid);
  if (ext) return { cues: await loadExternalCues(ext.url), complete: true };
  throw new Error('Nepoznat titl');
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'content-type': type, 'access-control-allow-origin': '*', 'cache-control': 'no-store', ...extra });
  res.end(body);
}
const sendJson = (res, obj, status = 200) => send(res, status, JSON.stringify(obj), 'application/json');

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
function serveStatic(res, file) {
  fs.readFile(path.join(PUBLIC_DIR, file), (err, buf) => {
    if (err) return send(res, 404, 'Nema');
    send(res, 200, buf, STATIC_TYPES[path.extname(file)] || 'application/octet-stream');
  });
}

const manifest = {
  id: 'org.local.ipad-hls',
  version: '2.1.0',
  name: 'iPad HLS (RD)',
  description: 'Real-Debrid → HLS za stari iPad. Otvara se u Safariju sa japanskim zvukom i engleskim titlovima.',
  resources: ['stream'],
  types: ['movie', 'series', 'anime'],
  idPrefixes: ['tt', 'kitsu'],
  catalogs: [],
};

const AUDIO_TEXT = {
  sub: 'SUB · 🔊 japanski',
  dual: 'DUAL · 🔊 japanski + engleski',
  dub: 'DUB · 🔊 engleski',
  multi: 'MULTI · 🔊 više jezika',
  ru: '🔊 ruska sinhronizacija',
  raw: 'RAW · 🔊 japanski',
};
const SUBS_TEXT = {
  en: '💬 EN titl',
  multi: '💬 titlovi na više jezika',
  burned: '💬 upečen titl',
  enimg: '💬 EN titl (slika)',
  fr: '💬 FR titl',
  ru: '💬 RU titl',
  none: '💬 bez titla',
};
const AUDIO_SHORT = { sub: 'SUB', dual: 'DUAL', dub: 'DUB', multi: 'MULTI', ru: 'RU', raw: 'RAW' };

/** Jedan red „šta ima” za Stremio: tačno (✓) ako je fajl već pročitan, inače procena po nazivu. */
function langLine(s) {
  const tr = s.tracks && !s.tracks.error ? s.tracks : null;
  if (tr) {
    return `✓ ${AUDIO_SHORT[tr.audioKind] || ''} 🔊 ${tr.audio.join(' + ') || '?'} · 💬 ${tr.subs.slice(0, 6).join(', ') || 'bez titla'}`.replace('✓  ', '✓ ');
  }
  return [AUDIO_TEXT[s.audioKind] || '🔊 ?', SUBS_TEXT[s.subsKind] || '💬 titl ?'].join(' · ');
}

async function stremioStreams(type, id) {
  const { sources } = await findSources(type, id);
  return sources.map((s, i) => {
    const kind = (s.tracks && !s.tracks.error && s.tracks.audioKind) || s.audioKind;
    return {
      name: `${s.cached ? '⚡' : '⏳'} iPad ${AUDIO_SHORT[kind] || ''}\n${s.quality}`,
      title: [
        langLine(s),
        s.release,
        s.file !== s.release ? s.file : '',
        [s.size && `💾 ${s.size}`, s.seeds && `👤 ${s.seeds}`, s.langs].filter(Boolean).join('  '),
      ]
        .filter(Boolean)
        .join('\n'),
      externalUrl: `${LAN_URL}/watch/${s.key}`,
      behaviorHints: { bingeGroup: `ipad-hls-${i}` },
    };
  });
}

function serveHls(res, rel) {
  const [jobId, file] = rel.split('/');
  if (!job || job.id !== jobId || !/^[\w.-]+$/.test(file || '')) return send(res, 404, 'nema');
  fs.readFile(path.join(job.dir, file), (err, buf) => {
    if (err) return send(res, 404, 'nema');
    if (file.endsWith('.m3u8')) {
      // Kreni od početka, ne od „live” ivice event playliste.
      const txt = String(buf).replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n');
      return send(res, 200, txt, 'application/vnd.apple.mpegurl');
    }
    send(res, 200, buf, 'video/mp2t', { 'cache-control': 'max-age=3600' });
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  let m;
  try {
    if (req.method === 'OPTIONS') {
      return send(res, 204, '', 'text/plain', { 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, DELETE' });
    }
    if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
    if (/^\/watch\/\w+$/.test(p)) return serveStatic(res, 'watch.html');
    if ((m = p.match(/^\/static\/([\w.-]+)$/))) return serveStatic(res, m[1]);
    if (p === '/manifest.json') return sendJson(res, manifest);
    if ((m = p.match(/^\/stream\/(\w+)\/(.+)\.json$/))) {
      log(`Stremio: ${m[1]} ${m[2]}`);
      return sendJson(res, { streams: await stremioStreams(m[1], m[2]) });
    }
    if (p === '/api/config') return sendJson(res, { addonUrl: `${PUBLIC_URL}/manifest.json`, maxSizeGb: MAX_SIZE_GB });
    if (p === '/api/home') return sendJson(res, await home());
    if (p === '/api/favorites') {
      if (req.method === 'POST') return sendJson(res, addFavorite(await readBody(req)));
      if (req.method === 'DELETE') return sendJson(res, removeFavorite(u.searchParams.get('id') || ''));
      return sendJson(res, readFavorites());
    }
    if (p === '/api/search') return sendJson(res, await search(u.searchParams.get('q') || ''));
    if ((m = p.match(/^\/api\/meta\/(\w+)\/(.+)$/))) return sendJson(res, await meta(m[1], m[2]));
    if ((m = p.match(/^\/api\/sources\/(\w+)\/(.+)$/))) return sendJson(res, await findSources(m[1], m[2]));
    if (p === '/api/link') {
      const link = String(u.searchParams.get('u') || '').trim();
      if (!/^https?:\/\//.test(link)) return sendJson(res, { error: 'Link mora da počne sa http(s)://' }, 400);
      const key = hashKey(link);
      // type/id (npr. series + tt0388629:1:1) su opcioni — služe samo za OpenSubtitles.
      sourcesByKey.set(key, {
        url: link,
        label: decodeURIComponent(link.split('/').pop() || link),
        type: u.searchParams.get('type') || '',
        id: u.searchParams.get('id') || '',
      });
      return sendJson(res, { key });
    }
    if (p === '/api/tracks') {
      // Tačne trake (zvuk/titlovi) za izvore koji se proveravaju u pozadini.
      const out = {};
      for (const k of String(u.searchParams.get('keys') || '').split(',').filter(Boolean).slice(0, 30)) out[k] = knownTracks(k);
      return sendJson(res, out);
    }
    if ((m = p.match(/^\/api\/prepare\/(\w+)$/))) {
      // Dodir na izvor: RD link + ffprobe kreću pre nego što se plejer uopšte učita.
      prepareSource(m[1]).catch(() => {});
      return sendJson(res, { ok: true });
    }
    if ((m = p.match(/^\/api\/start\/(\w+)$/))) {
      const t = Math.max(0, Math.floor(Number(u.searchParams.get('t')) || 0));
      const a = u.searchParams.has('audio') ? Number(u.searchParams.get('audio')) : -1;
      return sendJson(res, jobStatus(startJob(m[1], t, a)));
    }
    if (p === '/api/next') {
      const q = u.searchParams;
      return sendJson(res, await nextSource(q.get('type') || 'series', q.get('id') || '', q.get('prev') || ''));
    }
    if (p === '/api/status') return sendJson(res, job ? jobStatus(job) : { state: 'idle' });
    if (p === '/api/subs') return job ? sendJson(res, await subsList(job)) : sendJson(res, { error: 'Nema aktivnog videa' }, 404);
    if ((m = p.match(/^\/api\/sub\/([\w-]+)$/))) {
      if (!job) return sendJson(res, { error: 'Nema aktivnog videa' }, 404);
      return sendJson(res, await subCues(job, m[1]));
    }
    if (p === '/api/stop') {
      stopJob();
      return sendJson(res, { state: 'idle' });
    }
    if (p.startsWith('/hls/')) return serveHls(res, p.slice(5));
    send(res, 404, 'Nema');
  } catch (e) {
    log('Greška:', req.url.replace(RD_TOKEN, '***'), e.message);
    sendJson(res, { error: e.message }, 500);
  }
});

fs.mkdirSync(HLS_DIR, { recursive: true });
for (const d of fs.readdirSync(HLS_DIR)) fs.rmSync(path.join(HLS_DIR, d), { recursive: true, force: true });
process.on('SIGINT', () => (stopJob(), process.exit(0)));
process.on('SIGTERM', () => (stopJob(), process.exit(0)));

server.listen(PORT, '0.0.0.0', () => {
  log(`Browser (iPad):  ${LAN_URL}/`);
  log(`Stremio addon:   ${PUBLIC_URL}/manifest.json`);
  if (!RD_TOKEN) log('UPOZORENJE: RD_TOKEN nije podešen u .env — izvori neće raditi.');
});
