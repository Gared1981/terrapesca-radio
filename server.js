const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

// ---- AUDIO EN SEGUNDO PLANO (yt-dlp + ffmpeg → /radio/stream) ----
// yt-dlp extrae el audio de YouTube y ffmpeg lo transcodifica a un MP3 continuo
// que un <audio> del celular sí puede reproducir con la pantalla apagada.
let ytdlpReady = false, ffmpegReady = false;
function _checkBin(bin, args, cb) {
  try {
    const p = spawn(bin, args);
    p.on('error', () => cb(false));
    p.on('close', () => cb(true));
    if (p.stdout) p.stdout.on('data', () => {});
    if (p.stderr) p.stderr.on('data', () => {});
  } catch (_) { cb(false); }
}
_checkBin('yt-dlp', ['--version'], ok => { ytdlpReady = ok; console.log('[audio] yt-dlp', ok ? 'disponible' : 'NO disponible'); });
_checkBin('ffmpeg', ['-version'], ok => { ffmpegReady = ok; console.log('[audio] ffmpeg', ok ? 'disponible' : 'NO disponible'); });

// Red de seguridad: una radio de 24/7 no debe caerse por un error suelto
// (un fallo de yt-dlp/ffmpeg, un socket roto, etc.). Registramos y seguimos.
process.on('uncaughtException', (e) => { console.error('[uncaughtException]', e && e.stack || e); });
process.on('unhandledRejection', (e) => { console.error('[unhandledRejection]', e && e.stack || e); });

// ---- CONTROL DE VERSIONES Y ACTUALIZACIÓN EN VIVO ----
const SERVER_BOOT_TIME = Date.now();
const SERVER_VERSION = process.env.RAILWAY_DEPLOYMENT_ID || process.env.COMMIT_SHA || `ver-${SERVER_BOOT_TIME}`;

// ---- LOGIN / GATE ----
// Todas las páginas (Cabina, Sucursal, Tienda, Panel, Inicio) requieren login.
// EXCEPCIÓN: /listen es pública (la radio para el público).
// Credenciales por variables de entorno (recomendado en Railway) con respaldo por defecto.
// Cuenta por defecto (respaldo). Se puede sobreescribir con TP_USER / TP_PASS.
const AUTH_USER = process.env.TP_USER || 'EDGAR';
const AUTH_PASS = process.env.TP_PASS || '9970002';
// Secreto para firmar las cookies; si no se define, se deriva de las credenciales
// por defecto (basta para un gate simple; en producción define TP_AUTH_SECRET).
const AUTH_SECRET = process.env.TP_AUTH_SECRET || ('tp-radio-' + AUTH_USER + '-' + AUTH_PASS);
const AUTH_COOKIE = 'tp_auth';

// Varios logins sin backend: TP_USERS = "usuario1:clave1,usuario2:clave2,..."
// Cada usuario recibe su propio token (sha256 user:pass:secret). La cuenta por
// defecto (EDGAR o TP_USER/TP_PASS) siempre existe. No hay bibliotecas por usuario
// (eso requiere backend); esto es solo control de acceso con varias credenciales.
function authToken(user, pass) {
  return crypto.createHash('sha256').update(user + ':' + pass + ':' + AUTH_SECRET).digest('hex');
}
function buildUsers() {
  const list = [];
  const seen = new Set();
  const add = (u, p) => {
    u = String(u || '').trim();
    p = String(p || '');
    if (!u || seen.has(u)) return;
    seen.add(u);
    list.push({ user: u, pass: p, token: authToken(u, p) });
  };
  add(AUTH_USER, AUTH_PASS); // cuenta por defecto siempre presente
  (process.env.TP_USERS || '').split(',').forEach(pair => {
    if (!pair.trim()) return;
    const i = pair.indexOf(':');
    if (i < 0) return;
    add(pair.slice(0, i), pair.slice(i + 1));
  });
  return list;
}
const AUTH_USERS = buildUsers();
const AUTH_TOKENS = new Set(AUTH_USERS.map(u => u.token));
// Compat: token de la cuenta por defecto (usado por rutas antiguas si las hubiera).
const AUTH_TOKEN = AUTH_USERS[0].token;

function parseCookies(req) {
  const out = {};
  const raw = req.headers && req.headers.cookie;
  if (!raw) return out;
  raw.split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function isAuthed(req) {
  return AUTH_TOKENS.has(parseCookies(req)[AUTH_COOKIE]);
}
function readBody(req, cb) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
  req.on('end', () => cb(body));
}

let ytdl = null;
try { ytdl = require('@distube/ytdl-core'); } catch(e) { console.warn('ytdl-core not available:', e.message); }

const PORT = process.env.PORT || 3000;

// ---- TIDECHECK: mareas, sol, luna e índice solunar de pesca ----
// La clave vive SOLO en el servidor (variable de entorno), por límite de cuota
// (50/día) y para no exponerla. Añádela en Railway → Variables: TIDECHECK_KEY.
const TIDECHECK_KEY = process.env.TIDECHECK_KEY || '';
const TIDE_ZONES = {
  los_mochis: { point: 'Topolobampo', lat: 25.5819, lng: -109.0592 },
  culiacan:   { point: 'Altata',      lat: 24.6267, lng: -107.9258 },
  mazatlan:   { point: 'Mazatlán',    lat: 23.2028, lng: -106.4133 },
};
const TIDE_FILE = path.join(__dirname, '.tides.json'); // caché 24 h (gitignored)
let _tideCache = {}; // zone -> { ts, stationId, stationName, data }
try { _tideCache = JSON.parse(fs.readFileSync(TIDE_FILE, 'utf8')) || {}; } catch (_) { _tideCache = {}; }
function _tideSave() { try { fs.writeFileSync(TIDE_FILE, JSON.stringify(_tideCache)); } catch (_) {} }
function _tcGet(apiPath, cb) {
  const r = https.request({ hostname: 'tidecheck.com', path: apiPath, method: 'GET', headers: { 'X-API-Key': TIDECHECK_KEY, 'Accept': 'application/json', 'User-Agent': 'terrapesca-radio' } }, (res) => {
    let raw = ''; res.on('data', c => raw += c); res.on('end', () => { try { cb(JSON.parse(raw), res.statusCode); } catch (e) { cb(null, res.statusCode); } });
  });
  r.on('error', () => cb(null, 0));
  r.setTimeout(12000, () => { r.destroy(); cb(null, 0); });
  r.end();
}
// ---- CACHÉ de búsquedas de YouTube (ahorra cuota de la YouTube Data API) ----
// Cada /youtube/v3/search cuesta 100 unidades (10,000/día). Importar una playlist
// de Spotify hace 1 búsqueda por canción; sin caché, reimportar la misma playlist
// (o varias que comparten canciones) agota la cuota rápido. Guardamos query->items
// para que una reimportación cueste ~0 cuota. Mapeo canción→video es estable, TTL 30 días.
const YTS_FILE = path.join(__dirname, '.ytsearch.json'); // caché (gitignored)
const YTS_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días
const YTS_MAX = 4000; // tope de entradas para no crecer sin límite
let _ytsCache = {}; // qNorm -> { ts, items }
try { _ytsCache = JSON.parse(fs.readFileSync(YTS_FILE, 'utf8')) || {}; } catch (_) { _ytsCache = {}; }
let _ytsDirty = false, _ytsTimer = null;
function _ytsSaveSoon() {
  _ytsDirty = true;
  if (_ytsTimer) return;
  _ytsTimer = setTimeout(() => {
    _ytsTimer = null;
    if (!_ytsDirty) return;
    _ytsDirty = false;
    try { fs.writeFileSync(YTS_FILE, JSON.stringify(_ytsCache)); } catch (_) {}
  }, 4000); // agrupa escrituras durante una importación
}
function _ytsKey(q) { return 'v3:' + String(q || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
function _ytsGet(q) {
  const e = _ytsCache[_ytsKey(q)];
  if (e && (Date.now() - e.ts) < YTS_TTL_MS && Array.isArray(e.items) && e.items.length) return e.items;
  return null;
}

// ---- VERIFICADOR REAL DE EMBED YOUTUBE (evita Error 101 / 150 "El video no se puede reproducir") ----
let _ytEmbedParams = null, _ytEmbedParamsTs = 0;
const _embedVerifyCache = new Map(); // ytId -> { ok, duration, title, author, ts }

function _httpsReqText(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: Object.assign({
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8'
      }, opts.headers || {})
    }, (res) => {
      let raw = '';
      res.on('data', c => { if (raw.length < 3 * 1024 * 1024) raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: raw }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(opts.timeout || 7000, () => { req.destroy(); reject(new Error('timeout')); });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function _getYtEmbedParams() {
  if (_ytEmbedParams && (Date.now() - _ytEmbedParamsTs) < 6 * 3600 * 1000) return _ytEmbedParams;
  try {
    const r = await _httpsReqText('https://www.youtube.com/embed/dQw4w9WgXcQ', { timeout: 6000 });
    const ver = (r.body.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/) || [])[1];
    const jsUrl = (r.body.match(/"jsUrl":"([^"]+)"/) || [])[1];
    if (!ver || !jsUrl) return null;
    const jr = await _httpsReqText('https://www.youtube.com' + jsUrl, { timeout: 8000 });
    const sts = parseInt((jr.body.match(/signatureTimestamp:(\d+)/) || [])[1], 10);
    if (!sts) return null;
    _ytEmbedParams = { ver, sts };
    _ytEmbedParamsTs = Date.now();
    return _ytEmbedParams;
  } catch (_) {
    return _ytEmbedParams;
  }
}

async function verifyEmbedPlayable(ytId) {
  if (!ytId || !/^[\w-]{11}$/.test(ytId)) return { ok: false, duration: 0 };
  const cached = _embedVerifyCache.get(ytId);
  if (cached && (Date.now() - cached.ts) < 12 * 3600 * 1000) return cached;

  try {
    const params = await _getYtEmbedParams();
    if (!params) return { ok: true, duration: 0, fallback: true };

    const er = await _httpsReqText('https://www.youtube.com/embed/' + ytId + '?origin=https://radio.terrapescaapi.com', {
      headers: { 'Referer': 'https://radio.terrapescaapi.com/listen' },
      timeout: 5500
    });
    const ep = (er.body.match(/"encryptedHostFlags":"([^"]+)"/) || [])[1];
    const vd = (er.body.match(/"visitorData":"([^"]+)"/) || [])[1];

    const pr = await _httpsReqText('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://www.youtube.com',
        'Referer': 'https://www.youtube.com/embed/' + ytId
      },
      timeout: 5500,
      body: JSON.stringify({
        videoId: ytId,
        playbackContext: {
          contentPlaybackContext: {
            signatureTimestamp: params.sts,
            encryptedHostFlags: ep
          }
        },
        context: {
          client: { clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: params.ver, visitorData: vd, hl: 'es-419', gl: 'MX' },
          thirdParty: { embedUrl: 'https://radio.terrapescaapi.com/' }
        }
      })
    });
    const j = JSON.parse(pr.body);
    const st = j.playabilityStatus && j.playabilityStatus.status;
    // En IPs de centros de datos (Railway/cloud) YouTube suele devolver LOGIN_REQUIRED ("confirm you're not a bot")
    // aunque el embed funcione al 100% en navegadores reales. Solo marcar no reproducible si es bloqueo real (UNPLAYABLE/ERROR).
    const isHardBlock = (st === 'UNPLAYABLE' || st === 'ERROR');
    const ok = !isHardBlock;
    const out = {
      ok,
      status: st || 'UNKNOWN',
      duration: parseInt((j.videoDetails && j.videoDetails.lengthSeconds) || '0', 10) || 0,
      title: (j.videoDetails && j.videoDetails.title) || '',
      author: (j.videoDetails && j.videoDetails.author) || '',
      ts: Date.now()
    };
    if (_embedVerifyCache.size >= 5000) {
      const firstKey = _embedVerifyCache.keys().next().value;
      if (firstKey) _embedVerifyCache.delete(firstKey);
    }
    _embedVerifyCache.set(ytId, out);
    return out;
  } catch (_) {
    return { ok: true, duration: 0, fallback: true };
  }
}

function searchYouTubeRawNoKey(queryStr) {
  return new Promise((resolve) => {
    const url = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(queryStr);
    const sReq = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8'
      },
      timeout: 10000
    }, res => {
      let html = '';
      res.on('data', chunk => { if (html.length < 2.5 * 1024 * 1024) html += chunk; });
      res.on('end', () => {
        try {
          const match = html.match(/var ytInitialData = ({.*?});<\/script>/s) || html.match(/ytInitialData\s*=\s*({.+?});/);
          if (!match) return resolve([]);
          const data = JSON.parse(match[1]);
          const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
          const results = [];
          for (const sec of sections) {
            const contents = sec?.itemSectionRenderer?.contents || [];
            for (const item of contents) {
              const vr = item.videoRenderer;
              if (vr && vr.videoId) {
                const title = vr.title?.runs?.map(r => r.text).join('') || '';
                const channel = vr.ownerText?.runs?.[0]?.text || '';
                const durText = vr.lengthText?.simpleText || '';
                if (!durText) continue; // ignorar lives activos sin duración
                let duration = 0;
                const parts = durText.split(':').map(Number);
                if (parts.length === 2) duration = parts[0] * 60 + parts[1];
                else if (parts.length === 3) duration = parts[0] * 3600 + parts[1] * 60 + parts[2];
                if (duration > 0 && (duration < 45 || duration > 900)) continue; // descartar shorts (<45s) y compilados (>15m)
                const tl = title.toLowerCase();
                const cl = channel.toLowerCase();
                let score = 0;
                if (/\baudio\b|official audio|audio oficial|\bletra\b|\blyrics\b/i.test(tl)) score += 4;
                if (/- topic$/i.test(cl)) score += 3;
                if (/official video|video oficial|videoclip/i.test(tl)) score -= 2;
                if (/vevo$/i.test(cl)) score -= 1;
                if (/\bkaraoke\b|\binstrumental\b|reacci[oó]n|reaction|tutorial/i.test(tl) && !/karaoke|instrumental/i.test(queryStr)) score -= 6;
                results.push({
                  ytId: vr.videoId,
                  title,
                  channel,
                  duration: duration || 210,
                  thumb: `https://img.youtube.com/vi/${vr.videoId}/mqdefault.jpg`,
                  _score: score
                });
                if (results.length >= 12) break;
              }
            }
            if (results.length >= 12) break;
          }
          results.sort((a, b) => b._score - a._score);
          resolve(results);
        } catch (_) { resolve([]); }
      });
    });
    sReq.on('error', () => resolve([]));
    sReq.on('timeout', () => { sReq.destroy(); resolve([]); });
  });
}

async function filterVerifiedEmbedItems(candidates, excludeSet, maxVerify = 5) {
  const filtered = (candidates || []).filter(c => c && c.ytId && !(excludeSet && excludeSet.has(c.ytId)));
  if (!filtered.length) return [];
  const head = filtered.slice(0, maxVerify);
  const tail = filtered.slice(maxVerify);
  const checks = await Promise.all(head.map(c => verifyEmbedPlayable(c.ytId).then(v => ({ c, v }))));
  const verified = [];
  for (const { c, v } of checks) {
    if (v.ok) {
      const clean = {
        ytId: c.ytId,
        title: c.title || v.title || 'YouTube',
        channel: c.channel || v.author || '',
        duration: c.duration || v.duration || 210,
        thumb: c.thumb || `https://img.youtube.com/vi/${c.ytId}/mqdefault.jpg`
      };
      verified.push(clean);
    }
  }
  // Si todos los primeros fallaron embed, probar el resto uno por uno hasta hallar al menos uno reproducible
  if (!verified.length && tail.length) {
    for (const c of tail) {
      const v = await verifyEmbedPlayable(c.ytId);
      if (v.ok) {
        verified.push({
          ytId: c.ytId,
          title: c.title || v.title || 'YouTube',
          channel: c.channel || v.author || '',
          duration: c.duration || v.duration || 210,
          thumb: c.thumb || `https://img.youtube.com/vi/${c.ytId}/mqdefault.jpg`
        });
        break;
      }
    }
  }
  return verified;
}

async function searchEmbeddableYouTube(q, excludeSet = null) {
  const hasAudioWord = /\baudio\b|\bletra\b|\blyrics\b/i.test(q);
  const q1 = hasAudioWord ? q : (q + ' audio');
  let raw = await searchYouTubeRawNoKey(q1);
  let verified = await filterVerifiedEmbedItems(raw, excludeSet, 5);
  if (!verified.length) {
    raw = await searchYouTubeRawNoKey(q + ' letra lyrics');
    verified = await filterVerifiedEmbedItems(raw, excludeSet, 5);
  }
  return verified;
}
function _ytsPut(q, items) {
  if (!Array.isArray(items) || !items.length) return; // no cachear vacíos (reintenta luego)
  const keys = Object.keys(_ytsCache);
  if (keys.length >= YTS_MAX) { // evicción simple: quita las más viejas
    keys.sort((a, b) => (_ytsCache[a].ts || 0) - (_ytsCache[b].ts || 0));
    for (let i = 0; i < Math.ceil(YTS_MAX * 0.1); i++) delete _ytsCache[keys[i]];
  }
  _ytsCache[_ytsKey(q)] = { ts: Date.now(), items };
  _ytsSaveSoon();
}
const _moonES = { 'New Moon': 'luna nueva', 'Waxing Crescent': 'luna creciente', 'First Quarter': 'cuarto creciente', 'Waxing Gibbous': 'gibosa creciente', 'Full Moon': 'luna llena', 'Waning Gibbous': 'gibosa menguante', 'Last Quarter': 'cuarto menguante', 'Waning Crescent': 'luna menguante' };
function _tcHHMM(iso) { const m = String(iso || '').match(/T(\d{2}):(\d{2})/); return m ? m[1] + ':' + m[2] : ''; }
function parseTide(zone, d) {
  const now = Date.now();
  const ex = (d.extremes || [])
    .filter(e => { const t = Date.parse(e.time); return isNaN(t) || t >= now - 30 * 60000; })
    .slice(0, 4)
    .map(e => ({ type: e.type, hhmm: _tcHHMM(e.localTime || e.time), height: Math.round((+e.height || 0) * 100) / 100 }));
  const dc = (d.dailyConditions && d.dailyConditions[0]) || d.conditions || {};
  const periods = (dc.solunarPeriods || []).map(p => ({ type: p.type, start: _tcHHMM(p.startLocal), peak: _tcHHMM(p.peakLocal), end: _tcHHMM(p.endLocal) }));
  return {
    ok: true, zone, point: TIDE_ZONES[zone].point,
    station: (d.station && d.station.name) || '', tz: (d.station && d.station.timezone) || '',
    extremes: ex,
    sunrise: _tcHHMM(dc.sunriseLocal || dc.sunrise), sunset: _tcHHMM(dc.sunsetLocal || dc.sunset),
    moonPhase: _moonES[dc.moonPhase] || dc.moonPhase || '', moonIllum: (dc.moonIllumination != null ? dc.moonIllumination : null),
    solunar: (dc.solunarRating != null ? dc.solunarRating : null), solunarLabel: dc.solunarLabel || '',
    periods, updated: new Date().toISOString(),
  };
}
function buildTideZone(zone, cb) {
  const z = TIDE_ZONES[zone]; if (!z) { cb(null); return; }
  const cached = _tideCache[zone];
  const fresh = cached && cached.data && (Date.now() - cached.ts < 24 * 3600 * 1000);
  if (fresh) { cb(cached.data); return; }
  const withStation = (stationId, stationName) => {
    _tcGet(`/api/station/${encodeURIComponent(stationId)}/tides?days=2&datum=MSL`, (d) => {
      if (!d || !d.station) { cb(cached && cached.data ? cached.data : null); return; }
      const data = parseTide(zone, d);
      _tideCache[zone] = { ts: Date.now(), stationId, stationName: d.station.name || stationName || '', data };
      _tideSave();
      cb(data);
    });
  };
  if (cached && cached.stationId) { withStation(cached.stationId, cached.stationName); return; }
  // Resolver la estación más cercana (una sola vez; luego se guarda el ID).
  _tcGet(`/api/stations/nearest?lat=${z.lat}&lng=${z.lng}`, (d) => {
    const st = (d && (d.station || d)) || {};
    const id = st.id || st.stationId || (d && d.id);
    if (!id) { cb(cached && cached.data ? cached.data : null); return; }
    withStation(id, st.name || '');
  });
}

// Caché del pronóstico oficial SMN (CONAGUA). Los Mochis = municipio Ahome.
let _smnCache = null, _smnTs = 0;
const SMN_TARGETS = { culiacan: ['culiacán', 'culiacan'], mazatlan: ['mazatlán', 'mazatlan'], los_mochis: ['ahome'] };
// Lee el archivo del SMN en streaming (gzip) y extrae solo las 3 ciudades objetivo,
// tomando la hora más cercana a "ahora" (nhor 0). No carga todo el archivo en memoria.
function smnExtract(pathUrl, cb) {
  const zlib2 = zlib;
  const N = v => { const n = parseFloat(String(v).replace(',', '.')); return isNaN(n) ? null : n; };
  const MUNI2KEY = { 'culiacán': 'culiacan', 'culiacan': 'culiacan', 'mazatlán': 'mazatlan', 'mazatlan': 'mazatlan', 'ahome': 'los_mochis' };
  const out = {}; let partial = ''; let finished = false; let processed = 0; let done = false;
  const req2 = https.request({ hostname: 'smn.conagua.gob.mx', path: pathUrl, method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'gzip' } }, (r2) => {
    const finish = (err) => {
      if (finished) return; finished = true;
      try { r2.destroy(); } catch (_) {}
      const keys = Object.keys(out);
      keys.forEach(k => { delete out[k]._nh; });
      cb(keys.length ? out : null, err);
    };
    const onText = (txt) => {
      if (done) return;
      partial += txt; processed += txt.length;
      if (processed > 200 * 1024 * 1024) { done = true; finish('too big'); return; }
      let start;
      while ((start = partial.indexOf('{')) !== -1) {
        let depth = 0, end = -1, inStr = false, esc = false;
        for (let i = start; i < partial.length; i++) {
          const ch = partial[i];
          if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
          if (ch === '"') inStr = true; else if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end === -1) { if (start > 0) partial = partial.slice(start); break; }
        const objStr = partial.slice(start, end + 1);
        partial = partial.slice(end + 1);
        let o; try { o = JSON.parse(objStr); } catch (_) { continue; }
        const key = MUNI2KEY[String(o.nmun || o.name || '').toLowerCase().trim()];
        if (!key) continue;
        const isSin = String(o.nes || o.state || '').toLowerCase().includes('sinaloa') || String(o.ides || '') === '25';
        if (!isSin) continue;
        const nh = (o.nhor != null) ? N(o.nhor) : null;
        const hourly = (o.temp != null && nh != null);
        const cand = hourly
          ? { city: o.nmun || o.name, temp: N(o.temp), prob: N(o.probprec), cielo: o.desciel || '', viento: N(o.velvien), dir: o.dirvienc || '', hr: N(o.hr), _nh: (nh >= 0 ? nh : 9999) }
          : { city: o.nmun || o.name, prob: N(o.probprec), tmax: N(o.tmax), tmin: N(o.tmin), cielo: o.desciel || '', viento: N(o.velvien), dir: o.dirvienc || '', _nh: 0 };
        if (!out[key] || cand._nh < out[key]._nh) out[key] = cand;
        if (out.culiacan && out.mazatlan && out.los_mochis && [out.culiacan, out.mazatlan, out.los_mochis].every(x => x._nh <= 1)) { done = true; finish(); return; }
      }
    };
    const gunzip = zlib2.createGunzip();
    gunzip.on('data', c => onText(c.toString('utf8')));
    gunzip.on('end', () => finish());
    gunzip.on('error', () => finish('gunzip'));
    r2.on('error', () => finish('stream'));
    r2.pipe(gunzip);
  });
  req2.on('error', () => { if (!finished) { finished = true; cb(null, 'request'); } });
  req2.setTimeout(30000, () => { try { req2.destroy(); } catch (_) {} if (!finished) { finished = true; cb(null, 'timeout'); } });
  req2.end();
}

let radioState = {
  currentTrack: null,
  isPlaying: false,
  position: 0,
  volume: 80,
  playlist: [],
  autopilotOn: false,
  lastUpdate: Date.now()
};

// ---- RADIO STREAM ENGINE ----
const streamClients = new Set();
let currentStreamDestroy = null; // function to cancel current stream
let streamBusy = false;
let streamGen = 0; // bumped on every startStreamTrack; stale streams stop writing

function writeToStreamClients(chunk) {
  streamClients.forEach(client => {
    if (!client.destroyed && !client.writableEnded) {
      try { client.write(chunk); } catch(_) {}
    }
  });
}

function silenceChunk(ms = 200) {
  // ~200ms of MP3 silence at 128kbps ≈ 3200 bytes of zeros
  return Buffer.alloc(Math.ceil(128000 / 8 * ms / 1000));
}

async function streamYouTubeVideo(videoId, gen) {
  if (!ytdl) throw new Error('ytdl-core not available');
  return new Promise((resolve, reject) => {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    let stream;
    try {
      stream = ytdl(url, {
        filter: 'audioonly',
        quality: 'highestaudio',
        highWaterMark: 1 << 25 // 32MB buffer
      });
    } catch(e) { reject(e); return; }

    currentStreamDestroy = () => {
      try { stream.destroy(); } catch(_) {}
    };

    // Only the latest stream may write — a cancelled/stale one stays silent.
    stream.on('data', chunk => { if (gen === streamGen) writeToStreamClients(chunk); });
    // Only clear shared stream state if WE are still the latest generation —
    // a stale stream that ends/errors after a new track started must NOT wipe
    // the new generation's currentStreamDestroy/streamBusy.
    stream.on('end', () => { if (gen === streamGen) { currentStreamDestroy = null; streamBusy = false; } resolve(); });
    stream.on('error', (e) => { if (gen === streamGen) { currentStreamDestroy = null; streamBusy = false; } reject(e); });
  });
}

// Extrae audio con yt-dlp y lo transcodifica a MP3 continuo con ffmpeg.
function streamYouTubeYtdlp(videoId, gen) {
  return new Promise((resolve, reject) => {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    let yt = null, ff = null, settled = false;
    const finish = (fn, arg) => {
      if (settled) return; settled = true;
      try { yt && yt.kill('SIGKILL'); } catch (_) {}
      try { ff && ff.kill('SIGKILL'); } catch (_) {}
      if (gen === streamGen) { currentStreamDestroy = null; streamBusy = false; }
      fn(arg);
    };
    try {
      yt = spawn('yt-dlp', ['-q', '--no-warnings', '--no-playlist', '-f', 'bestaudio/best', '-o', '-', url]);
      ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-ac', '2', '-ar', '44100', '-b:a', '128k', '-f', 'mp3', 'pipe:1']);
    } catch (e) { finish(reject, e); return; }
    // Cancelar (nueva pista) = terminar en silencio.
    currentStreamDestroy = () => finish(resolve);
    yt.on('error', e => finish(reject, e));
    ff.on('error', e => finish(reject, e));
    // Blindaje: ningún stream hijo puede tumbar el servidor (EPIPE, etc.).
    yt.stdout.on('error', () => {});
    yt.stderr.on('error', () => {});
    ff.stdin.on('error', () => {});
    ff.stdout.on('error', () => {});
    ff.stderr.on('error', () => {});
    ff.stderr.on('data', () => {}); // drenar stderr para que no bloquee a ffmpeg
    yt.stderr.on('data', d => { const s = d.toString(); if (/error/i.test(s)) console.error('[yt-dlp]', s.trim().slice(0, 180)); });
    ff.stdout.on('data', chunk => { if (gen === streamGen) writeToStreamClients(chunk); });
    try { yt.stdout.pipe(ff.stdin); } catch (e) { finish(reject, e); return; }
    ff.on('close', () => finish(resolve));
  });
}

async function streamAudioBuffer(buffer, gen) {
  // Send first ~5 seconds immediately so browser starts playing fast
  const PREBUFFER = 80000; // ~5s at 128kbps
  const HEAD = Math.min(PREBUFFER, buffer.length);
  let cancelled = false;
  currentStreamDestroy = () => { cancelled = true; };
  const stale = () => cancelled || gen !== streamGen;

  if (!stale()) writeToStreamClients(buffer.slice(0, HEAD));
  if (stale() || HEAD >= buffer.length) { if (!cancelled) currentStreamDestroy = null; return; }

  // Stream remainder at 1.5× real-time: 24000 bytes/s → 48KB every 2s
  // This keeps browser buffer ~1.5s ahead, absorbs jitter without excess latency
  const CHUNK = 48000;
  const INTERVAL = 2000;
  for (let i = HEAD; i < buffer.length; i += CHUNK) {
    if (stale()) break;
    writeToStreamClients(buffer.slice(i, i + CHUNK));
    await new Promise(r => setTimeout(r, INTERVAL));
  }
  if (!cancelled) currentStreamDestroy = null;
}

// Called when the panel sends a PLAY/SPOT WebSocket message
function startStreamTrack(track) {
  // Cancel any in-flight stream first, then claim a new generation so that the
  // previous stream's async callbacks/timeouts can no longer write to clients.
  if (currentStreamDestroy) { currentStreamDestroy(); currentStreamDestroy = null; }
  const gen = ++streamGen;
  streamBusy = false;
  if (!track) return;

  if (track.ytId && ytdlpReady && ffmpegReady) {
    // Motor nuevo: yt-dlp + ffmpeg (audio en segundo plano, robusto).
    streamBusy = true;
    console.log('[stream] start yt-dlp', track.ytId, '(gen', gen + ')');
    streamYouTubeYtdlp(track.ytId, gen)
      .then(() => { if (gen === streamGen) streamBusy = false; })
      .catch(e => { console.error('[stream] yt-dlp error for', track.ytId, e && e.message); if (gen === streamGen) streamBusy = false; });
  } else if (track.ytId && ytdl) {
    // Respaldo: ytdl-core (si yt-dlp/ffmpeg no están disponibles).
    streamBusy = true;
    console.log('[stream] start ytdl', track.ytId, '(gen', gen + ')');
    streamYouTubeVideo(track.ytId, gen)
      .then(() => { if (gen === streamGen) streamBusy = false; })
      .catch(e => {
        console.error('[stream] ytdl error for', track.ytId, e.message);
        if (gen === streamGen) streamBusy = false;
        // Do NOT send invalid silence bytes — just let the connection stay open silently
      });
  } else if (track.b64) {
    // Uploaded MP3: base64-encoded audio from panel
    streamBusy = true;
    console.log('[stream] start mp3 (gen', gen + ')');
    const buf = Buffer.from(track.b64, 'base64');
    streamAudioBuffer(buf, gen)
      .then(() => { if (gen === streamGen) streamBusy = false; })
      .catch(() => { if (gen === streamGen) streamBusy = false; });
  } else if (track.url && typeof track.url === 'string' && track.url.startsWith('/')) {
    try {
      const p = path.join(__dirname, 'public', track.url);
      if (fs.existsSync(p)) {
        streamBusy = true;
        console.log('[stream] start local audio (gen', gen + ')', track.url);
        const buf = fs.readFileSync(p);
        streamAudioBuffer(buf, gen)
          .then(() => { if (gen === streamGen) streamBusy = false; })
          .catch(() => { if (gen === streamGen) streamBusy = false; });
      }
    } catch (_) {}
  }
}

// Keep stream connections alive between tracks using valid MPEG1 Layer3 silent frames.
// Each frame: sync(FF FB) + header(90 04) + 413 bytes of zeros = 417 bytes ≈ 26ms of silence.
// Sending 8 frames = ~208ms of valid silence keeps the browser's decoder happy during gaps.
const SILENT_FRAME = Buffer.concat([Buffer.from([0xFF,0xFB,0x90,0x04]), Buffer.alloc(413)]);
const SILENT_BURST = Buffer.concat(Array(8).fill(SILENT_FRAME)); // ~208ms silence

let _keepaliveInterval = null;
function startStreamKeepalive() {
  if (_keepaliveInterval) return;
  _keepaliveInterval = setInterval(() => {
    // Stop the timer entirely once no one is listening — avoids a forever-running
    // interval and lets it restart cleanly when the next client connects.
    if (streamClients.size === 0) { clearInterval(_keepaliveInterval); _keepaliveInterval = null; return; }
    if (!streamBusy) {
      writeToStreamClients(SILENT_BURST);
    }
  }, 3000); // every 3s during idle gaps between tracks
}

// ---- HTTP PROXY HELPERS ----
const PROXY_TIMEOUT_MS = 60000;       // upstream APIs must answer within 60s (TTS puede tardar)
const MAX_PROXY_BYTES = 8 * 1024 * 1024; // cap non-audio proxy responses at 8MB

function proxyPost(hostname, path, headers, body, res) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  const options = {
    hostname,
    path,
    method: 'POST',
    headers: { ...headers, 'Content-Length': Buffer.byteLength(data) }
  };

  let settled = false;
  const fail = (code, msg) => {
    if (settled) return; settled = true;
    try { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: msg })); } catch(_) {}
  };

  const req = https.request(options, (apiRes) => {
    const isAudio = (apiRes.headers['content-type'] || '').includes('audio');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (isAudio) {
      // Guard the upstream (ElevenLabs) response stream against mid-stream drops.
      // By the time any async 'error' can fire, headers are already written, so we
      // can only tear down cleanly — we cannot send a 502 at this point.
      apiRes.on('error', () => { try { res.destroy(); } catch(_) {} try { apiRes.destroy(); } catch(_) {} });
      // Destroy upstream if the client hangs up (graceful FIN or socket error).
      res.on('error', () => { try { apiRes.destroy(); } catch(_) {} });
      res.on('close', () => { try { apiRes.destroy(); } catch(_) {} });
      settled = true; // streaming response — headers go out now
      res.writeHead(apiRes.statusCode, { 'Content-Type': apiRes.headers['content-type'] || 'audio/mpeg' });
      apiRes.pipe(res);
    } else {
      // Guard the upstream (Anthropic/JSON) response stream: a mid-body drop would
      // emit 'error' with no listener and crash the process.
      apiRes.on('error', (e) => { fail(502, 'Error del proveedor: ' + (e && e.message || 'desconocido')); try { apiRes.destroy(); } catch(_) {} });
      let raw = '', size = 0, aborted = false;
      apiRes.on('data', chunk => {
        if (aborted) return;
        size += chunk.length;
        if (size > MAX_PROXY_BYTES) { aborted = true; apiRes.destroy(); fail(502, 'Respuesta demasiado grande'); return; }
        raw += chunk;
      });
      apiRes.on('end', () => {
        if (aborted || settled) return; settled = true;
        res.writeHead(apiRes.statusCode, { 'Content-Type': 'application/json' });
        res.end(raw);
      });
    }
  });
  req.on('error', (e) => fail(500, e.message));
  req.setTimeout(PROXY_TIMEOUT_MS, () => { req.destroy(); fail(504, 'Tiempo de espera agotado'); });
  req.write(data);
  req.end();
}

// Read an incoming request body with a hard size cap so a huge/malicious POST
// can't exhaust memory. Calls cb(body) on success; sends 413 and skips cb if over limit.
const MAX_REQUEST_BYTES = 12 * 1024 * 1024; // 12MB (covers large TTS payloads, blocks abuse)
function readLimitedBody(req, res, cb) {
  let body = '', size = 0, aborted = false;
  req.on('data', chunk => {
    if (aborted) return;
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      aborted = true;
      try { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Cuerpo demasiado grande' })); } catch(_) {}
      req.destroy();
      return;
    }
    body += chunk;
  });
  req.on('end', () => { if (!aborted) cb(body); });
}

// Returns true if AI spot generation is allowed right now (9:00–17:59 America/Mazatlan).
// Override for local testing: AI_SPOT_TEST_TIME=HH:MM
function aiHoursAllowed() {
  let h, m;
  const testTime = process.env.AI_SPOT_TEST_TIME;
  if (testTime && /^\d{1,2}:\d{2}$/.test(testTime)) {
    [h, m] = testTime.split(':').map(Number);
  } else {
    const mzt = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mazatlan' }));
    h = mzt.getHours();
    m = mzt.getMinutes();
  }
  const mins = h * 60 + m;
  return mins >= 9 * 60 && mins < 18 * 60; // 09:00 to 17:59
}

// Extrae [{title,artist}] de la página embed pública de una playlist de Spotify.
// Spotify no permite retransmitir su audio (DRM); esto SOLO lee metadatos para
// luego resolver cada canción en YouTube. Es best-effort: si Spotify cambia el
// formato del embed, el recorrido recursivo intenta hallar la lista igualmente.
function parseSpotifyEmbed(html) {
  let data = null;
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (m) {
    try { data = JSON.parse(m[1]); } catch (_) {}
  }
  if (!data) {
    const mInit = html.match(/<script id="initial-state"[^>]*>([\s\S]*?)<\/script>/);
    if (mInit) {
      try { data = JSON.parse(Buffer.from(mInit[1].trim(), 'base64').toString('utf8')); } catch (_) {}
    }
  }
  if (!data) throw new Error('formato de Spotify no reconocido');

  let name = 'Playlist de Spotify';
  const entity = data?.props?.pageProps?.state?.data?.entity || data?.entities?.items?.[Object.keys(data?.entities?.items || {})[0]] || null;
  try { name = entity?.name || entity?.title || name; } catch (_) {}

  let list = null;
  try {
    const tl = entity?.trackList || entity?.tracks?.items;
    if (Array.isArray(tl) && tl.length) list = tl;
  } catch (_) {}
  if (!list) {
    // Fallback: buscar recursivamente un arreglo de objetos {title,subtitle}.
    const found = [];
    (function walk(o) {
      if (!o || typeof o !== 'object' || found.length) return;
      if (Array.isArray(o)) {
        if (o.length && o.every(x => x && typeof x === 'object' &&
            (typeof x.title === 'string' || typeof x.name === 'string'))) {
          found.push(o); return;
        }
        for (const it of o) walk(it);
      } else {
        for (const k in o) walk(o[k]);
      }
    })(data);
    if (found.length) list = found[0];
  }
  if (!list && entity && (entity.name || entity.title) && entity.type === 'track') {
    const artist = (entity.artists && entity.artists.map(a => a.name).join(', ')) || entity.subtitle || '';
    return { name: entity.name || entity.title, count: 1, tracks: [{ title: String(entity.name || entity.title).trim(), artist: String(artist).trim() }] };
  }
  if (!list) throw new Error('la playlist no trae canciones (¿privada o vacía?)');
  const tracks = list
    .map(raw => {
      const t = raw.track || raw.item || raw;
      const title = String(t.title || t.name || '').trim();
      const artist = String(t.subtitle || (Array.isArray(t.artists) ? t.artists.map(a => a.name || a).join(', ') : '') || '').replace(/\u00a0/g, ' ').trim();
      return { title, artist };
    })
    .filter(t => t.title)
    .slice(0, 300);
  if (!tracks.length) throw new Error('la playlist no trae canciones válidas');
  return { name, count: tracks.length, tracks };
}

function _clientIP(req) {
  const xf = (req.headers && req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (xf || (req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}

const _loginRateLimit = new Map(); // ip -> { count, resetAt }
function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = _loginRateLimit.get(ip);
  if (entry && entry.resetAt > now) {
    if (entry.count >= 10) return false;
    entry.count++;
  } else {
    _loginRateLimit.set(ip, { count: 1, resetAt: now + 60000 });
  }
  return true;
}
function recordLoginSuccess(ip) {
  _loginRateLimit.delete(ip);
}

// ---- HTTP SERVER ----
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, xi-api-key, x-api-key, x-openai-key, api-key, userid, x-shopify-shop, x-shopify-token, anthropic-version');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── Login: valida credenciales y setea cookie httpOnly con rate-limit ──
  if (req.url === '/api/login' && req.method === 'POST') {
    const ip = _clientIP(req);
    if (!checkLoginRateLimit(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Demasiados intentos fallidos. Espera 1 minuto antes de reintentar.' }));
      return;
    }
    readBody(req, (body) => {
      let user = '', pass = '';
      try { const j = JSON.parse(body || '{}'); user = String(j.user || '').trim(); pass = String(j.pass || ''); } catch (_) {}
      const match = AUTH_USERS.find(u => u.user.toUpperCase() === user.toUpperCase() && u.pass === pass);
      if (match) {
        recordLoginSuccess(ip);
        const secure = (req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${AUTH_COOKIE}=${match.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Usuario o contraseña incorrectos' }));
      }
    });
    return;
  }

  // ── Logout: borra la cookie ──
  if (req.url === '/api/logout' && (req.method === 'POST' || req.method === 'GET')) {
    res.setHeader('Set-Cookie', `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    if (req.method === 'GET') { res.writeHead(302, { Location: '/' }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── Health check ──
  if (req.url === '/health' || req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      clients: wss.clients.size,
      streamClients: streamClients.size,
      streamBusy,
      ytdlAvailable: !!ytdl,
      ytdlpReady,   // true = yt-dlp instalado (motor de audio en segundo plano)
      ffmpegReady,  // true = ffmpeg instalado
      tideKeySet: !!TIDECHECK_KEY, // true = el servidor SÍ ve TIDECHECK_KEY (no expone la clave)
      users: AUTH_USERS.length  // número de logins activos (no expone nombres ni claves)
    }));
    return;
  }

  // ── /radio/stream — continuous HTTP audio stream ──
  const urlPath = req.url.split('?')[0].replace(/\/+$/, '') || '/';
  if (urlPath === '/radio/stream' || urlPath === '/live.mp3' || urlPath === '/stream.mp3') {
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Transfer-Encoding': 'chunked',
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'icy-name': 'Radio Terrapesca',
      'icy-genre': 'Fishing & Outdoor',
      'icy-url': 'https://terrapesca.com',
      'icy-metaint': '0',
      'X-Content-Type-Options': 'nosniff',
    });
    streamClients.add(res);
    console.log(`Stream client connected. Total: ${streamClients.size}`);
    startStreamKeepalive();

    // Only start new stream if nothing is currently streaming
    if (radioState.isPlaying && radioState.currentTrack && !streamBusy) {
      startStreamTrack(radioState.currentTrack);
    }

    req.on('close', () => {
      streamClients.delete(res);
      console.log(`Stream client disconnected. Total: ${streamClients.size}`);
    });
    return;
  }

  // ── /api/ytaudio/:videoId — direct audio proxy (for <audio> tag fallback) ──
  if (req.url.startsWith('/api/ytaudio/') && req.method === 'GET') {
    if (!ytdl) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ytdl not available' }));
      return;
    }
    const videoId = req.url.replace('/api/ytaudio/', '').split('?')[0].trim();
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    try {
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Transfer-Encoding': 'chunked',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*'
      });
      const stream = ytdl(url, { filter: 'audioonly', quality: 'highestaudio' });
      stream.pipe(res);
      stream.on('error', () => { try { res.end(); } catch(_) {} });
      req.on('close', () => { try { stream.destroy(); } catch(_) {} });
    } catch(e) {
      try { res.end(); } catch(_) {}
    }
    return;
  }

  // ── /api/ytinfo/:videoId — return stream URL without proxying ──
  if (req.url.startsWith('/api/ytinfo/') && req.method === 'GET') {
    if (!ytdl) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ytdl not available' }));
      return;
    }
    const videoId = req.url.replace('/api/ytinfo/', '').split('?')[0].trim();
    ytdl.getInfo(`https://www.youtube.com/watch?v=${videoId}`)
      .then(info => {
        const fmt = ytdl.chooseFormat(info.formats, { filter: 'audioonly', quality: 'highestaudio' });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ url: fmt.url, mimeType: fmt.mimeType || 'audio/mp4', title: info.videoDetails.title }));
      })
      .catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  // ── Proxy Anthropic ──
  if (req.url === '/api/anthropic' && req.method === 'POST') {
    if (req.headers['x-tp-ai-spot'] === '1') {
      const allowed = aiHoursAllowed();
      console.log(allowed ? '[ai-hours] permitido' : '[ai-hours] bloqueado fuera de horario');
      if (!allowed) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Generación de IA fuera de horario. Permitido solo de 9:00 AM a 6:00 PM.' }));
        return;
      }
    }
    readLimitedBody(req, res, (body) => {
      const apiKey = req.headers['x-api-key'] || '';
      proxyPost('api.anthropic.com', '/v1/messages', {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      }, body, res);
    });
    return;
  }

  // ── Proxy YouTube playlist items (YouTube Data API v3) ──
  if (req.url.startsWith('/api/ytplaylist') && req.method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const playlistId = u.searchParams.get('playlistId') || '';
    const pageToken  = u.searchParams.get('pageToken')  || '';
    const apiKey     = u.searchParams.get('key')        || '';
    if (!playlistId || !apiKey) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'playlistId and key required' }));
      return;
    }
    let ytPath = `/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=${encodeURIComponent(playlistId)}&key=${encodeURIComponent(apiKey)}`;
    if (pageToken) ytPath += `&pageToken=${encodeURIComponent(pageToken)}`;
    const ytReq = https.request({
      hostname: 'www.googleapis.com',
      path: ytPath,
      method: 'GET',
      headers: { 'Accept': 'application/json' }
    }, (apiRes) => {
      let raw = '';
      apiRes.on('data', chunk => raw += chunk);
      apiRes.on('end', () => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.writeHead(apiRes.statusCode, { 'Content-Type': 'application/json' });
        res.end(raw);
      });
    });
    ytReq.on('error', (e) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    ytReq.setTimeout(PROXY_TIMEOUT_MS, () => { ytReq.destroy(); try { res.writeHead(504, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Tiempo de espera agotado' })); } catch(_) {} });
    ytReq.end();
    return;
  }

  // ── Proxy YouTube search (Fase 2 plan Spotify — con verificación real de embed) ──
  // GET /api/ytsearch?q=...&key=...&exclude=...&heal=1 → busca videos de música reproducibles en iframe
  if (req.url.startsWith('/api/ytsearch') && req.method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const q       = u.searchParams.get('q')       || '';
    const apiKey  = u.searchParams.get('key')     || '';
    const heal    = u.searchParams.get('heal') === '1';
    const exclude = new Set((u.searchParams.get('exclude') || '').split(',').map(s => s.trim()).filter(Boolean));
    if (!q) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'q required' }));
      return;
    }
    if (!heal && exclude.size === 0) {
      const cached = _ytsGet(q);
      if (cached) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: cached, cached: true }));
        return;
      }
    }
    const getJson = (apiPath) => new Promise((resolve, reject) => {
      const r = https.request({ hostname: 'www.googleapis.com', path: apiPath, method: 'GET', headers: { 'Accept': 'application/json' } }, (apiRes) => {
        let raw = '';
        apiRes.on('data', c => raw += c);
        apiRes.on('end', () => {
          try { resolve({ status: apiRes.statusCode, json: JSON.parse(raw) }); }
          catch (e) { reject(new Error('Respuesta inválida de YouTube')); }
        });
        apiRes.on('error', reject);
      });
      r.on('error', reject);
      r.setTimeout(PROXY_TIMEOUT_MS, () => { r.destroy(); reject(new Error('Tiempo de espera agotado')); });
      r.end();
    });
    const iso8601ToSecs = (iso) => {
      const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '');
      if (!m) return 0;
      return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
    };
    (async () => {
      let items = [];
      if (apiKey) {
        try {
          const sr = await getJson(`/youtube/v3/search?part=snippet&type=video&videoCategoryId=10&videoEmbeddable=true&videoSyndicated=true&maxResults=8&q=${encodeURIComponent(q)}&key=${encodeURIComponent(apiKey)}`);
          if (sr.status === 200) {
            let apiItems = (sr.json.items || []).filter(it => it.id && it.id.videoId && !exclude.has(it.id.videoId)).map(it => ({
              ytId: it.id.videoId,
              title: it.snippet?.title || 'YouTube',
              channel: it.snippet?.channelTitle || '',
              thumb: it.snippet?.thumbnails?.medium?.url || `https://img.youtube.com/vi/${it.id.videoId}/mqdefault.jpg`,
              duration: 0,
            }));
            if (apiItems.length) {
              try {
                const vr = await getJson(`/youtube/v3/videos?part=contentDetails,status&id=${apiItems.map(i => i.ytId).join(',')}&key=${encodeURIComponent(apiKey)}`);
                const durs = {}, embedOk = {};
                (vr.json.items || []).forEach(v => {
                  durs[v.id] = iso8601ToSecs(v.contentDetails?.duration);
                  embedOk[v.id] = (v.status?.embeddable !== false);
                });
                apiItems = apiItems.filter(i => embedOk[i.ytId] !== false);
                apiItems.forEach(i => { i.duration = durs[i.ytId] || 0; });
              } catch (_) {}
              items = await filterVerifiedEmbedItems(apiItems, exclude, 4);
            }
          }
        } catch (_) {}
      }

      if (!items || !items.length) {
        items = await searchEmbeddableYouTube(q, exclude);
      }

      if (items && items.length && exclude.size === 0) {
        _ytsPut(q, items);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: items || [] }));
    })().catch(() => {
      searchEmbeddableYouTube(q, exclude).then(items => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: items || [] }));
      }).catch(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: [] }));
      });
    });
    return;
  }

  // ── Duraciones de videos (para la Radio 24/7) ──
  // GET /api/ytdur?ids=a,b,c&key=... → { durations: {id: segundos} }
  if (req.url.startsWith('/api/ytdur') && req.method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const ids    = (u.searchParams.get('ids') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);
    const apiKey = u.searchParams.get('key') || '';
    if (!ids.length || !apiKey) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ids and key required' }));
      return;
    }
    const path = `/youtube/v3/videos?part=contentDetails&id=${ids.map(encodeURIComponent).join(',')}&key=${encodeURIComponent(apiKey)}`;
    const r = https.request({ hostname: 'www.googleapis.com', path, method: 'GET', headers: { 'Accept': 'application/json' } }, (apiRes) => {
      let raw = ''; apiRes.on('data', c => raw += c);
      apiRes.on('end', () => {
        const durations = {};
        try {
          const j = JSON.parse(raw);
          (j.items || []).forEach(v => {
            const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(v.contentDetails?.duration || '');
            durations[v.id] = m ? (+m[1]||0)*3600 + (+m[2]||0)*60 + (+m[3]||0) : 0;
          });
        } catch (_) {}
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ durations }));
      });
    });
    r.on('error', (e) => { try { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); } catch (_) {} });
    r.setTimeout(PROXY_TIMEOUT_MS, () => { r.destroy(); try { res.writeHead(504); res.end('{}'); } catch (_) {} });
    r.end();
    return;
  }

  // ── Proxy ElevenLabs TTS ──
  if (req.url.startsWith('/api/elevenlabs/') && req.method === 'POST') {
    readLimitedBody(req, res, (body) => {
      const voiceId = req.url.replace('/api/elevenlabs/', '');
      const apiKey = req.headers['xi-api-key'] || '';
      proxyPost('api.elevenlabs.io', `/v1/text-to-speech/${voiceId}`, {
        'Content-Type': 'application/json',
        'xi-api-key': apiKey
      }, body, res);
    });
    return;
  }

  // ── API Versión y Estado del Servidor (para auto-recarga de oyentes y cabina) ──
  if (urlPath === '/api/version') {
    const st = _horaExactaSinaloa();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.end(JSON.stringify({
      ok: true,
      version: SERVER_VERSION,
      bootTime: SERVER_BOOT_TIME,
      autopilotOn: !!radioState.autopilotOn,
      isPlaying: !!radioState.isPlaying,
      livePosition: Math.round(_getLivePositionSecs() * 100) / 100,
      currentYtId: (radioState.currentTrack && radioState.currentTrack.ytId) || null,
      sinaloaTime: st.display,
      sinaloaPhrase: st.phrase
    }));
    return;
  }

  // ── API Estado en Vivo de Sucursales por Dirección / IP (solo Cabina autenticada) ──
  if (urlPath === '/api/branches/status' && req.method === 'GET') {
    if (!isAuthed(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'No autorizado' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.end(JSON.stringify(Object.assign({ ok: true }, collectListeners())));
    return;
  }

  if (urlPath === '/api/branches/assign-ip' && req.method === 'POST') {
    if (!isAuthed(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'No autorizado' }));
      return;
    }
    let body = '';
    req.on('data', chunk => { if (body.length < 16384) body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const ip = String(payload.ip || '').trim();
        const branchId = String(payload.branchId || '').trim();
        _setBranchIpPin(ip, branchId);
        broadcastListeners();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Object.assign({ ok: true }, collectListeners())));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // ── API Playlist Compartida de Cabina (GET / POST) ──
  // Sincroniza la playlist de Cabina con la Radio 24/7 y los oyentes
  if (urlPath === '/api/playlist') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const plFile = path.join(__dirname, '.playlist.json');
    if (req.method === 'GET') {
      try {
        if (fs.existsSync(plFile)) {
          const content = fs.readFileSync(plFile, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(content);
          return;
        }
      } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ playlist: (radioState.playlist && radioState.playlist.length) ? radioState.playlist : autopilot.list }));
      return;
    }

    if (req.method === 'POST') {
      readLimitedBody(req, res, (body) => {
        try {
          const data = JSON.parse(body);
          const list = Array.isArray(data) ? data : (data.playlist || []);
          if (Array.isArray(list) && list.length <= 2 && !data.allowSingle && Array.isArray(autopilot.list) && autopilot.list.length >= 10) {
            console.warn(`[API] Ignorado intento de sobrescribir playlist de ${autopilot.list.length} pistas con lista truncada (${list.length})`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ignoredTruncated: true, count: autopilot.list.length }));
            return;
          }
          if (Array.isArray(list) && list.length) {
            radioState.playlist = list;
            try { fs.writeFileSync(plFile, JSON.stringify(list)); } catch (_) {}
            
            const valid = list.map(_normalizePlaylistItem).filter(Boolean);
            if (valid.length) {
              autopilot.list = valid;
              _apHistory = [];
              if (autopilot.idx >= valid.length) autopilot.idx = 0;
              _apSave();
              _apUpdatePreview();
              console.log(`[API] Playlist de cabina sincronizada (${valid.length} canciones) — baraja aleatoria lista`);
            }
            broadcast({ type: 'PLAYLIST_UPDATE', playlist: list });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, count: list.length }));
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Playlist inválida o vacía' }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
  }

  // ── API Subir MP3 directo a la fila de la lista en reproducción (POST /api/playlist/upload-mp3) ──
  if (urlPath === '/api/playlist/upload-mp3') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Filename');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Método no permitido' }));
      return;
    }

    const MAX_MP3_BYTES = 45 * 1024 * 1024; // hasta 45 MB por archivo de audio
    const qUrl = new URL(req.url, 'http://localhost');
    const rawName = (qUrl.searchParams.get('name') || 'Pista MP3').trim();
    const rawArtist = (qUrl.searchParams.get('artist') || 'MP3 en Fila').trim();
    const rawDur = Math.max(15, Math.ceil(Number(qUrl.searchParams.get('duration')) || 180));
    const rawExt = (qUrl.searchParams.get('ext') || '.mp3').toLowerCase().replace(/[^.a-z0-9]/g, '');
    const safeExt = ['.mp3', '.m4a', '.wav', '.ogg', '.aac'].includes(rawExt) ? rawExt : '.mp3';

    const uploadsDir = path.join(__dirname, 'public', 'uploads');
    try { if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true }); } catch (_) {}

    const trackId = `mp3_${Date.now()}_${crypto.randomInt(1000, 9999)}`;
    const fname = `${trackId}${safeExt}`;
    const fpath = path.join(uploadsDir, fname);
    const outStream = fs.createWriteStream(fpath);
    let received = 0;
    let aborted = false;

    req.on('data', chunk => {
      if (aborted) return;
      received += chunk.length;
      if (received > MAX_MP3_BYTES) {
        aborted = true;
        outStream.destroy();
        try { fs.unlinkSync(fpath); } catch (_) {}
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'El archivo excede el límite de 45 MB' }));
        return;
      }
      outStream.write(chunk);
    });

    req.on('error', err => {
      if (aborted) return;
      aborted = true;
      outStream.destroy();
      try { fs.unlinkSync(fpath); } catch (_) {}
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });

    req.on('end', () => {
      if (aborted) return;
      outStream.end(() => {
        if (received < 1024) {
          try { fs.unlinkSync(fpath); } catch (_) {}
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Archivo de audio vacío o inválido' }));
          return;
        }

        const mp3Track = {
          type: 'mp3',
          id: trackId,
          ytId: trackId,
          url: `/uploads/${fname}`,
          name: rawName || 'Pista MP3',
          artist: rawArtist || 'MP3 en Fila',
          cover: '/buenfin/logo_terrapesca_marine.png',
          duration: rawDur,
          _queuedNext: true
        };

        // Insertar en la fila inmediatamente detrás de la canción actual (y detrás de otros MP3 recién puestos en fila, orden FIFO)
        if (!Array.isArray(autopilot.list)) autopilot.list = [];
        let insertAt = (typeof autopilot.idx === 'number' && autopilot.idx >= 0 && autopilot.list.length > 0)
          ? (autopilot.idx + 1)
          : 0;
        while (insertAt < autopilot.list.length && autopilot.list[insertAt] && autopilot.list[insertAt]._queuedNext) {
          insertAt++;
        }
        const finalIdx = Math.min(insertAt, autopilot.list.length);
        autopilot.list.splice(finalIdx, 0, mp3Track);

        // Sincronizar también en radioState.playlist y .playlist.json para que persista en toda la lista activa
        const cleanStored = Object.assign({}, mp3Track);
        delete cleanStored._queuedNext;
        if (!Array.isArray(radioState.playlist) || !radioState.playlist.length) {
          radioState.playlist = autopilot.list.map(t => { const c = Object.assign({}, t); delete c._queuedNext; return c; });
        } else {
          const curYtId = (autopilot.list[autopilot.idx] && autopilot.list[autopilot.idx].ytId) || '';
          const plCurIdx = curYtId ? radioState.playlist.findIndex(x => x && x.ytId === curYtId) : -1;
          if (plCurIdx >= 0) radioState.playlist.splice(plCurIdx + 1, 0, cleanStored);
          else radioState.playlist.unshift(cleanStored);
        }

        try { fs.writeFileSync(PL_FILE, JSON.stringify(radioState.playlist, null, 2)); } catch (_) {}
        _apSave();

        const turnInLine = Math.max(1, finalIdx - (autopilot.idx || 0));
        console.log(`[MP3 en Fila] 🎵 Subido "${mp3Track.name}" (${rawDur}s, ${received} bytes) → turno #${turnInLine} en la fila`);

        if (!autopilot.on && !radioState.isPlaying) {
          startAutopilot(autopilot.list, finalIdx, { leadWithSpot: false });
        } else {
          _apUpdatePreview();
        }
        broadcast({ type: 'PLAYLIST_UPDATE', playlist: radioState.playlist });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          track: cleanStored,
          turnInLine,
          totalCount: autopilot.list.length
        }));
      });
    });
    return;
  }

  // ── Estado en vivo de DJ Rodo (Hora Exacta + Clima en Tiempo Real + Spots Activos y Programados) ──
  if (req.url.startsWith('/api/rodo/live-status') && req.method === 'GET') {
    _fetchLiveSinaloaWeather().then(wx => {
      const now = Date.now();
      const info = _horaExactaSinaloa(new Date(now));
      const allSpots = (customSpots && customSpots.length ? customSpots : OFFICIAL_CAMPAIGN_SPOTS);
      const activeNow = _getActiveCampaignSpotsPool(now);
      const scheduledPending = allSpots.filter(s => s && s.startAtMs && now < s.startAtMs).map(s => ({
        id: s.id,
        name: s.name,
        duration: s.duration,
        startAtMs: s.startAtMs,
        startAtSinaloa: new Intl.DateTimeFormat('es-MX', {
          timeZone: 'America/Mazatlan',
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
        }).format(new Date(s.startAtMs)),
        secondsUntilActivation: Math.round((s.startAtMs - now) / 1000),
        fileExists: fs.existsSync(path.join(__dirname, 'public', String(s.url || '').split('?')[0]))
      }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({
        ok: true,
        promoSpotsDisabled: PROMO_SPOTS_DISABLED,
        sinaloaTime: info,
        weather: wx,
        activeCampaignSpots: activeNow.map(s => ({ id: s.id, name: s.name, duration: s.duration })),
        scheduledPendingSpots: scheduledPending,
        rodoCapsulesCount: _getNonTimeRodoCapsules().length
      }));
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err && err.message }));
    });
    return;
  }

  // ── Sincronización de spots de audio (purgado automático de Buen Fin / promociones vencidas) ──
  if (req.url.startsWith('/api/spots')) {
    const spFile = path.join(__dirname, '.spots_custom.json');
    if (req.method === 'GET') {
      let list = [];
      try {
        if (fs.existsSync(spFile)) list = JSON.parse(fs.readFileSync(spFile, 'utf8')) || [];
      } catch (_) {}
      list = _ensureOfficialSpots(_purgeBuenFinSpots(list));
      if (!req.url.includes('includeScheduled=1')) {
        list = _filterActiveSpotsBySchedule(list, Date.now());
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(list));
      return;
    }

    if (req.method === 'POST') {
      readLimitedBody(req, res, (body) => {
        try {
          const data = JSON.parse(body);
          const rawList = _purgeBuenFinSpots(Array.isArray(data) ? data : (data.spots || []));
          const spotsDir = path.join(__dirname, 'public', 'spots');
          if (!fs.existsSync(spotsDir)) fs.mkdirSync(spotsDir, { recursive: true });

          const savedList = rawList.map((s, idx) => {
            const sid = s.id || ('spot_' + Date.now() + '_' + idx);
            let sUrl = s.url || '';
            if (!sUrl && s.b64) {
              try {
                const fname = `${sid}.mp3`;
                fs.writeFileSync(path.join(spotsDir, fname), Buffer.from(s.b64, 'base64'));
                sUrl = `/spots/${fname}`;
              } catch (_) {}
            }
            return {
              id: sid,
              name: s.name || 'Spot Personalizado',
              bed: s.bed || 'none',
              mime: s.mime || 'audio/mpeg',
              url: sUrl,
              b64: sUrl ? '' : (s.b64 || ''),
              duration: s.duration || 28
            };
          });

          customSpots = savedList;
          try { fs.writeFileSync(spFile, JSON.stringify(customSpots, null, 2)); } catch (_) {}
          console.log(`[API] Spots personalizados sincronizados (${customSpots.length} spots, Buen Fin purgado)`);
          broadcast({ type: 'SPOTS_LIBRARY_UPDATE', spots: customSpots });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, count: customSpots.length }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
  }

  // ── Feed público de productos (para el carrusel de /listen) ──
  // Shopify expone /products.json público (sin token). No requiere credenciales.
  if (req.url.startsWith('/api/shop-feed') && req.method === 'GET') {
    const fr = https.request({
      hostname: 'www.terrapesca.com', path: '/products.json?limit=50', method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TerrapescaRadio/1.0)', 'Accept': 'application/json' }, timeout: 10000
    }, (fRes) => {
      let raw = '', size = 0, aborted = false;
      fRes.on('data', c => { if (aborted) return; size += c.length; if (size > MAX_PROXY_BYTES) { aborted = true; fRes.destroy(); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ products: [] })); return; } raw += c; });
      fRes.on('end', () => {
        if (aborted) return;
        res.setHeader('Access-Control-Allow-Origin', '*');
        try {
          const j = JSON.parse(raw);
          const products = (j.products || []).map(p => ({
            title: p.title,
            price: (p.variants && p.variants[0] && p.variants[0].price) || '',
            image: (p.images && p.images[0] && p.images[0].src) || '',
            url: 'https://www.terrapesca.com/products/' + p.handle
          })).filter(p => p.image).slice(0, 30);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600' });
          res.end(JSON.stringify({ products }));
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ products: [], error: 'parse' }));
        }
      });
    });
    fr.on('error', (e) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ products: [], error: e.message })); });
    fr.setTimeout(10000, () => { fr.destroy(); });
    fr.end();
    return;
  }

  // ── Proxy Shopify Storefront API (buscar productos para spots) ──
  // El cliente manda la query GraphQL + su dominio y token (solo-lectura de
  // productos) por header. El servidor no guarda credenciales.
  if (req.url === '/api/shopify/products' && req.method === 'POST') {
    readLimitedBody(req, res, (body) => {
      const shop = String(req.headers['x-shopify-shop'] || '').replace(/^https?:\/\//,'').replace(/\/.*$/,'').replace(/[^a-zA-Z0-9.\-]/g,'');
      const token = String(req.headers['x-shopify-token'] || '').replace(/[^\x21-\x7E]/g,'');
      if (!shop || !token) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Falta el dominio o el token de Shopify' })); }
      proxyPost(shop, '/api/2024-10/graphql.json', {
        'Content-Type': 'application/json',
        'X-Shopify-Storefront-Access-Token': token
      }, body, res);
    });
    return;
  }

  // ── Proxy VoiceKiller TTS con respaldo automático Neural (Google Chirp3-HD / Edge es-MX) si se agotan minutos ──
  if (req.url === '/api/voicekiller/tts' && req.method === 'POST') {
    readLimitedBody(req, res, async (body) => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch (_) {}
      const scriptTxt = String(parsed.script || parsed.input || '').trim();
      const vkKey = req.headers['api-key'] || '';
      const vkUser = req.headers['userid'] || '';

      const tryFallbackTts = async () => {
        if (!scriptTxt) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Guion vacío' }));
          return;
        }
        const mp3Buf = await _synthesizeNeuralMp3(scriptTxt);
        if (mp3Buf && mp3Buf.length > 1000) {
          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': mp3Buf.length,
            'Access-Control-Allow-Origin': '*'
          });
          res.end(mp3Buf);
        } else {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No se pudo sintetizar audio neural de respaldo' }));
        }
      };

      if (!vkKey || !vkUser) {
        await tryFallbackTts();
        return;
      }

      const bodyBuf = Buffer.from(body, 'utf8');
      const upReq = https.request({
        hostname: 'voicekiller.com',
        path: '/api/generate-speech',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': bodyBuf.length,
          'api-key': vkKey,
          'userid': vkUser
        },
        timeout: 15000
      }, (upRes) => {
        const chunks = [];
        upRes.on('data', c => chunks.push(c));
        upRes.on('end', async () => {
          const buf = Buffer.concat(chunks);
          if (upRes.statusCode === 200 && buf.length > 2000) {
            res.writeHead(200, {
              'Content-Type': 'audio/mpeg',
              'Content-Length': buf.length,
              'Access-Control-Allow-Origin': '*'
            });
            res.end(buf);
          } else {
            console.warn('[TTS] VoiceKiller HTTP', upRes.statusCode, '→ activando voz neural de respaldo');
            await tryFallbackTts();
          }
        });
      });
      upReq.on('error', async () => { await tryFallbackTts(); });
      upReq.setTimeout(15000, () => { upReq.destroy(); });
      upReq.write(bodyBuf);
      upReq.end();
    });
    return;
  }

  // ── Proxy OpenAI TTS (voz para DJ Rodo + spots) ──
  // The client posts {model,input,voice,instructions,response_format} and holds the
  // key itself (x-openai-key). Server never stores it — same model as ElevenLabs.
  // proxyPost detects the audio/mpeg response and streams it back untouched.
  if (req.url === '/api/openai/tts' && req.method === 'POST') {
    readLimitedBody(req, res, (body) => {
      const apiKey = req.headers['x-openai-key'] || '';
      proxyPost('api.openai.com', '/v1/audio/speech', {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      }, body, res);
    });
    return;
  }

  // ── Proxy OpenAI Chat Completions (guiones para spots + intervenciones) ──
  if (req.url === '/api/openai/chat' && req.method === 'POST') {
    readLimitedBody(req, res, (body) => {
      const apiKey = req.headers['x-openai-key'] || '';
      proxyPost('api.openai.com', '/v1/chat/completions', {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      }, body, res);
    });
    return;
  }

  // ── Resolver enlaces cortos de Spotify (spotify.link / spoti.fi) ──
  if (req.url.startsWith('/api/spotify/resolve') && req.method === 'GET') {
    let rawUrl = '';
    try { rawUrl = (new URL(req.url, 'http://x').searchParams.get('url') || '').trim(); } catch (_) {}
    if (!rawUrl || !/^https?:\/\/(spotify\.link|spoti\.fi|open\.spotify\.com)\//i.test(rawUrl)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Enlace de Spotify no válido' }));
    }
    const follow = (uStr, hops) => {
      if (hops > 4) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ resolvedUrl: uStr }));
      }
      let uObj;
      try { uObj = new URL(uStr); } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'URL inválida' }));
      }
      const r = https.request({
        hostname: uObj.hostname,
        path: uObj.pathname + uObj.search,
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
        timeout: 8000
      }, (sRes) => {
        sRes.resume();
        if (sRes.statusCode >= 300 && sRes.statusCode < 400 && sRes.headers.location) {
          const next = new URL(sRes.headers.location, uStr).toString();
          if (/open\.spotify\.com/i.test(next)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ resolvedUrl: next }));
          }
          return follow(next, hops + 1);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ resolvedUrl: uStr }));
      });
      r.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
      r.setTimeout(8000, () => { r.destroy(); });
      r.end();
    };
    follow(rawUrl, 0);
    return;
  }

  // ── Importar playlist o album público de Spotify (título+artista) ──
  // Lee SOLO metadatos de la página embed pública; el cliente resuelve cada
  // canción en YouTube (que sí se puede transmitir a las sucursales).
  if ((req.url.startsWith('/api/spotify/playlist') || req.url.startsWith('/api/spotify/album')) && req.method === 'GET') {
    let id = '';
    const isAlbum = req.url.startsWith('/api/spotify/album');
    try { id = (new URL(req.url, 'http://x').searchParams.get('id') || '').replace(/[^A-Za-z0-9]/g, ''); } catch (_) {}
    if (!id) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Falta el id de Spotify' })); }
    const sReq = https.request({
      hostname: 'open.spotify.com',
      path: `/${isAlbum ? 'embed/album' : 'embed/playlist'}/${id}`,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8'
      },
      timeout: 15000
    }, (sRes) => {
      let raw = '', size = 0, aborted = false;
      sRes.on('error', () => { try { sRes.destroy(); } catch (_) {} });
      sRes.on('data', c => {
        if (aborted) return;
        size += c.length;
        if (size > MAX_PROXY_BYTES) { aborted = true; sRes.destroy(); res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Respuesta demasiado grande' })); return; }
        raw += c;
      });
      sRes.on('end', () => {
        if (aborted) return;
        res.setHeader('Access-Control-Allow-Origin', '*');
        try {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(parseSpotifyEmbed(raw)));
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No se pudo leer la lista de Spotify: ' + e.message }));
        }
      });
    });
    sReq.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    sReq.setTimeout(15000, () => { sReq.destroy(); });
    sReq.end();
    return;
  }

  // ── Importar canción individual de Spotify ──
  if (req.url.startsWith('/api/spotify/track') && req.method === 'GET') {
    let id = '';
    try { id = (new URL(req.url, 'http://x').searchParams.get('id') || '').replace(/[^A-Za-z0-9]/g, ''); } catch (_) {}
    if (!id) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Falta el id de la canción' })); }
    const sReq = https.request({
      hostname: 'open.spotify.com',
      path: `/embed/track/${id}`,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8'
      },
      timeout: 12000
    }, (sRes) => {
      let raw = '';
      sRes.on('data', c => { if (raw.length < 1500000) raw += c; });
      sRes.on('end', () => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        try {
          const m = raw.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
          if (m) {
            const data = JSON.parse(m[1]);
            const entity = data.props?.pageProps?.state?.data?.entity;
            if (entity) {
              const title = entity.name || entity.title || '';
              const artist = (entity.artists && entity.artists.map(a => a.name).join(', ')) || entity.subtitle || '';
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ title, artist }));
            }
          }
          const tm = raw.match(/<title>([^<]+)<\/title>/i);
          if (tm) {
            const parts = tm[1].replace(/ \| Spotify$/, '').split(' - ');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ title: parts[0]?.trim() || '', artist: parts[1]?.trim() || '' }));
          }
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No se pudo leer la canción' }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
    });
    sReq.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    sReq.end();
    return;
  }

  // ── TideCheck: mareas, sol/luna e índice solunar (1 consulta por zona al día, caché 24 h) ──
  if (req.url.startsWith('/api/tides') && req.method === 'GET') {
    const send = (o) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (!TIDECHECK_KEY) { send({ ok: false, error: 'Servicio de mareas temporalmente no disponible' }); return; }
    let zone = ''; try { zone = (new URL(req.url, 'http://x').searchParams.get('zone') || '').toLowerCase(); } catch (_) {}
    if (!TIDE_ZONES[zone]) zone = 'culiacan';
    buildTideZone(zone, (data) => { send(data || { ok: false, error: 'sin datos de mareas' }); });
    return;
  }

  // ── SMN CONAGUA: pronóstico oficial por municipio (prob. de lluvia, cielo). ──
  // El archivo del SMN es enorme (~100 MB al descomprimir), así que lo leemos en
  // STREAMING y extraemos solo Culiacán/Mazatlán/Ahome sin cargar todo en memoria.
  if (req.url.startsWith('/api/smn') && req.method === 'GET') {
    const send = (obj) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (_smnCache && Date.now() - _smnTs < 2 * 3600 * 1000) { send(_smnCache); return; }
    smnExtract('/webservices/?method=1', (out1) => {
      if (out1) { _smnCache = out1; _smnTs = Date.now(); send(out1); return; }
      smnExtract('/webservices/?method=3', (out3) => {
        if (out3) { _smnCache = out3; _smnTs = Date.now(); send(out3); }
        else send({ ok: false, error: 'sin datos del SMN' });
      });
    });
    return;
  }

  // ── Proxy CONAGUA SINAV presas ──
  if (req.url.startsWith('/api/conagua') && req.method === 'GET') {
    const siReq = https.request({
      hostname: 'sinav30.conagua.gob.mx',
      port: 8080,
      path: '/Presas/',
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
      rejectUnauthorized: false
    }, (apiRes) => {
      let raw = '';
      apiRes.on('data', chunk => raw += chunk);
      apiRes.on('end', () => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(raw);
      });
    });
    siReq.on('error', (e) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    siReq.setTimeout(8000, () => { siReq.destroy(); });
    siReq.end();
    return;
  }

  // ── Proxy YouTube oEmbed ──
  // ── /api/scrape — fetch a URL and return plain text (for spot generator) ──
  if (req.url === '/api/scrape' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let targetUrl;
      try { targetUrl = new URL(JSON.parse(body).url); } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'URL inválida' }));
      }
      const lib = targetUrl.protocol === 'https:' ? https : http;
      const options = {
        hostname: targetUrl.hostname,
        path: targetUrl.pathname + targetUrl.search,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; TerrapescaBot/1.0)',
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'es-MX,es;q=0.9',
        },
        timeout: 10000,
      };
      const scrapeReq = lib.request(options, (scrapeRes) => {
        // Follow one redirect
        if ((scrapeRes.statusCode === 301 || scrapeRes.statusCode === 302) && scrapeRes.headers.location) {
          try {
            const redir = new URL(scrapeRes.headers.location, targetUrl.href);
            const rLib = redir.protocol === 'https:' ? https : http;
            const rOpts = { hostname: redir.hostname, path: redir.pathname + redir.search, method: 'GET',
              headers: options.headers, timeout: 10000 };
            const rReq = rLib.request(rOpts, (rRes) => {
              let raw = '';
              rRes.on('data', c => raw += c);
              rRes.on('end', () => {
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ html: raw.slice(0, 80000) }));
              });
            });
            rReq.on('error', e => { try { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); } catch(_) {} });
            rReq.setTimeout(PROXY_TIMEOUT_MS, () => { rReq.destroy(); try { res.writeHead(504); res.end(JSON.stringify({ error: 'Tiempo de espera agotado' })); } catch(_) {} });
            rReq.end();
          } catch(e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
          return;
        }
        let raw = '';
        scrapeRes.on('data', c => raw += c);
        scrapeRes.on('end', () => {
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ html: raw.slice(0, 80000) }));
        });
      });
      scrapeReq.on('error', e => { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); });
      scrapeReq.end();
    });
    return;
  }

  if (req.url.startsWith('/api/ytmeta/') && req.method === 'GET') {
    const videoId = req.url.replace('/api/ytmeta/', '').split('?')[0].trim();
    const oembedPath = `/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&format=json`;
    const oReq = https.request({
      hostname: 'www.youtube.com',
      path: oembedPath,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
    }, (apiRes) => {
      let raw = '';
      apiRes.on('data', chunk => raw += chunk);
      apiRes.on('end', () => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.writeHead(apiRes.statusCode, { 'Content-Type': 'application/json' });
        res.end(raw);
      });
    });
    oReq.on('error', (e) => {
      try { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); } catch(_) {}
    });
    oReq.setTimeout(PROXY_TIMEOUT_MS, () => { oReq.destroy(); try { res.writeHead(504, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Tiempo de espera agotado' })); } catch(_) {} });
    oReq.end();
    return;
  }

  // ── Serve static files ──
  // Núcleo compartido JS (Fase A): sirve /core/<nombre>.js del repo.
  // Nombre saneado a [a-z0-9_-] para no salir del directorio.
  {
    const mCore = (req.url.split('?')[0]).match(/^\/core\/([a-z0-9_\-]+\.js)$/i);
    if (mCore) {
      const cPath = path.join(__dirname, 'core', mCore[1]);
      if (fs.existsSync(cPath)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
        fs.createReadStream(cPath).pipe(res);
      } else { res.writeHead(404); res.end(); }
      return;
    }
  }

  if (urlPath === '/sw.js') {
    const swPath = path.join(__dirname, 'sw.js');
    if (fs.existsSync(swPath)) {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Service-Worker-Allowed': '/',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      fs.createReadStream(swPath).pipe(res);
    } else {
      res.writeHead(404); res.end();
    }
    return;
  }

  // Jingles/fondos empaquetados: sirve cualquier jingle-*.mp3 del repo (Terrapesca,
  // Costa Kayaks, etc.). Nombre saneado a [a-z0-9-] para no salir del directorio.
  if (/^\/jingle-[a-z0-9\-]+\.mp3$/i.test(req.url)) {
    const fname = req.url.slice(1).replace(/[^a-z0-9.\-]/gi, '');
    const jPath = path.join(__dirname, fname);
    if (fs.existsSync(jPath)) {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=86400' });
      fs.createReadStream(jPath).pipe(res);
    } else {
      res.writeHead(404); res.end();
    }
    return;
  }

  // Intervenciones de DJ Rodo (hora, consejos, identificaciones)
  {
    const mRodo = (req.url.split('?')[0]).match(/^\/rodo\/([a-z0-9_\-.]+)$/i);
    if (mRodo) {
      const rPath = path.join(__dirname, 'public', 'rodo', mRodo[1]);
      if (fs.existsSync(rPath)) {
        const stat = fs.statSync(rPath);
        const ext = path.extname(rPath).toLowerCase();
        const cType = ext === '.json' ? 'application/json' : 'audio/mpeg';
        const isLiveHora = mRodo[1].startsWith('rodo_hora_live');
        res.writeHead(200, {
          'Content-Type': cType,
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': isLiveHora ? 'no-cache, no-store, must-revalidate' : 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        fs.createReadStream(rPath).pipe(res);
        return;
      }
    }
  }

  // Spots personalizados subidos o creados en Cabina
  {
    const mSpot = (req.url.split('?')[0]).match(/^\/spots\/([a-z0-9_\-.]+)$/i);
    if (mSpot) {
      const sPath = path.join(__dirname, 'public', 'spots', mSpot[1]);
      if (fs.existsSync(sPath)) {
        const stat = fs.statSync(sPath);
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        fs.createReadStream(sPath).pipe(res);
        return;
      }
    }
  }

  // Archivos MP3/audio subidos a la fila de reproducción (/uploads/<archivo>) con soporte Byte-Range 206
  {
    const mUp = (req.url.split('?')[0]).match(/^\/uploads\/([a-z0-9_\-.]+)$/i);
    if (mUp) {
      const uPath = path.join(__dirname, 'public', 'uploads', mUp[1]);
      if (fs.existsSync(uPath)) {
        const ext = path.extname(uPath).toLowerCase();
        const mimeMap = {
          '.mp3': 'audio/mpeg',
          '.m4a': 'audio/mp4',
          '.aac': 'audio/aac',
          '.wav': 'audio/wav',
          '.ogg': 'audio/ogg'
        };
        const contentType = mimeMap[ext] || 'audio/mpeg';
        const stat = fs.statSync(uPath);
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': stat.size,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*'
          });
          res.end();
          return;
        }
        const range = req.headers.range;
        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = Math.max(0, parseInt(parts[0], 10) || 0);
          const end = parts[1] ? Math.min(stat.size - 1, parseInt(parts[1], 10)) : stat.size - 1;
          const chunksize = Math.max(0, (end - start) + 1);
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize,
            'Content-Type': contentType,
            'Access-Control-Allow-Origin': '*'
          });
          fs.createReadStream(uPath, { start, end }).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        fs.createReadStream(uPath).pipe(res);
        return;
      }
    }
  }

  // Buen Fin assets (fotos, QRs, audios locales de spots, videos MP4)
  {
    const mBf = (req.url.split('?')[0]).match(/^\/buenfin\/([a-z0-9_\-.]+)$/i);
    if (mBf) {
      const bPath = path.join(__dirname, 'public', 'buenfin', mBf[1]);
      if (fs.existsSync(bPath)) {
        const ext = path.extname(bPath).toLowerCase();
        const types = {
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.png': 'image/png',
          '.mp3': 'audio/mpeg',
          '.mp4': 'video/mp4',
          '.webm': 'video/webm',
          '.json': 'application/json'
        };
        const stat = fs.statSync(bPath);
        const contentType = types[ext] || 'application/octet-stream';
        const cacheHeader = (ext === '.json' || ext === '.html')
          ? 'no-cache, no-store, must-revalidate'
          : 'public, max-age=86400';

        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': stat.size,
            'Accept-Ranges': 'bytes',
            'Cache-Control': cacheHeader,
            'Access-Control-Allow-Origin': '*'
          });
          res.end();
          return;
        }

        const range = req.headers.range;
        if (range && ext === '.mp4') {
          const parts = range.replace(/bytes=/, "").split("-");
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
          const chunksize = (end - start) + 1;
          const file = fs.createReadStream(bPath, { start, end });
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize,
            'Content-Type': contentType,
            'Access-Control-Allow-Origin': '*'
          });
          file.pipe(res);
          return;
        }

        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': cacheHeader,
          'Access-Control-Allow-Origin': '*'
        });
        fs.createReadStream(bPath).pipe(res);
        return;
      }
    }
  }

  // PWA Web App Manifest (Instalable en Android, iOS y Escritorio)
  if (urlPath === '/manifest.json') {
    res.writeHead(200, {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600'
    });
    res.end(JSON.stringify({
      id: "/listen",
      name: "Radio Terrapesca 24/7",
      short_name: "Radio TP",
      description: "Radio oficial Terrapesca — Transmisión continua 24/7 de música y pesca deportiva",
      start_url: "/listen?utm_source=pwa",
      scope: "/",
      display: "standalone",
      orientation: "portrait-primary",
      background_color: "#040914",
      theme_color: "#e0241c",
      categories: ["music", "entertainment", "sports"],
      icons: [
        {
          src: "/buenfin/logo_terrapesca_marine.png",
          sizes: "192x192 512x512",
          type: "image/png",
          purpose: "any maskable"
        },
        {
          src: "/icon-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any"
        },
        {
          src: "/icon-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "any maskable"
        },
        {
          src: "https://cdn.shopify.com/s/files/1/0205/5752/9188/files/Logo-Terrapesca-01_205270e5-d546-4e33-a8d1-db0a91f1e554.png?v=1700262873",
          sizes: "512x512",
          type: "image/png",
          purpose: "any maskable"
        }
      ]
    }));
    return;
  }

  // Iconos PWA locales
  if (urlPath === '/icon-192.png' || urlPath === '/icon-512.png') {
    const iconName = urlPath === '/icon-192.png' ? 'icon-192.png' : 'icon-512.png';
    const iconPath = path.join(__dirname, 'public', iconName);
    if (fs.existsSync(iconPath)) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
      fs.createReadStream(iconPath).pipe(res);
      return;
    }
  }

  // Favicon
  if (urlPath === '/favicon.ico') {
    res.writeHead(302, { Location: 'https://cdn.shopify.com/s/files/1/0205/5752/9188/files/Logo-Terrapesca-01_205270e5-d546-4e33-a8d1-db0a91f1e554.png?v=1700262873' });
    res.end();
    return;
  }

  // Robots.txt
  if (urlPath === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end("User-agent: *\nAllow: /\nDisallow: /studio\nDisallow: /sucursal\nDisallow: /panel\n");
    return;
  }

  // Página de login (siempre pública)
  if (urlPath === '/login' || urlPath === '/login.html') {
    const lp = path.join(__dirname, 'login.html');
    if (fs.existsSync(lp)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN'
      });
      fs.createReadStream(lp).pipe(res);
      return;
    }
  }

  let filePath = null;
  let isPublicPage = false; // /listen es pública, el resto exige login
  if (urlPath === '/' || urlPath === '/index.html') {
    // Portada: selector de rol (Cabina / Sucursal / Escuchar / Tienda)
    filePath = path.join(__dirname, 'index.html');
  } else if (urlPath === '/panel' || urlPath === '/panel.html') {
    // panel.html jubilado (Fase B): la cabina única es /studio. La URL vieja redirige.
    res.writeHead(302, { Location: '/studio' }); res.end(); return;
  } else if (urlPath === '/studio' || urlPath === '/studio.html') {
    filePath = path.join(__dirname, 'studio.html');
  } else if (urlPath === '/tienda' || urlPath === '/tienda.html') {
    filePath = path.join(__dirname, 'tienda.html');
  } else if (urlPath === '/sucursal' || urlPath === '/sucursal.html') {
    filePath = path.join(__dirname, 'sucursal.html');
  } else if (urlPath === '/listen' || urlPath === '/listen.html') {
    filePath = path.join(__dirname, 'listen.html');
    isPublicPage = true;
  } else if (urlPath === '/tv' || urlPath === '/tv.html' || urlPath === '/pantalla' || urlPath === '/pantalla.html' || urlPath === '/videos' || urlPath === '/videos.html') {
    filePath = path.join(__dirname, 'videos.html');
    isPublicPage = true; // Pública para que las pantallas de tienda carguen directo
  }

  if (filePath && fs.existsSync(filePath)) {
    // Gate: si la página no es pública y no hay sesión, muestra el login.
    if (!isPublicPage && !isAuthed(req)) {
      const lp = path.join(__dirname, 'login.html');
      if (fs.existsSync(lp)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'SAMEORIGIN'
        });
        fs.createReadStream(lp).pipe(res);
        return;
      }
      res.writeHead(302, { Location: '/login' }); res.end(); return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
});

// ---- WEBSOCKET ----
const wss = new WebSocketServer({ server });

function broadcast(data, excludeWs = null) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client !== excludeWs && client.readyState === 1) {
      client.send(msg);
    }
  });
}

// Reject jingles larger than this over WS — keeps radioState small and avoids
// re-sending a heavy blob to every new connection. (HTTP delivery is a Fase 2 item.)
const MAX_JINGLE_B64 = 3 * 1024 * 1024; // ~2.2MB of audio

// ═══════════════ RADIO 24/7 (piloto automático) ═══════════════
// El servidor avanza una playlist en el tiempo y transmite PLAY a todos los
// clientes, igual que lo haría la cabina — pero sin necesidad de tener el
// studio abierto. El audio sigue sonando en cada navegador oyente (YouTube).
const AP_FILE = path.join(__dirname, '.autopilot.json');
const PL_FILE = path.join(__dirname, '.playlist.json');

// Playlist oficial exclusiva 24/7: Spotify "Mix diario 1" (37i9dQZF1E388cx5so5eef) + "Zumba® Beats" (37i9dQZF1DX7cmFV9rWM0u) — 115 pistas verificadas con duración exacta
const DEFAULT_AUTOPILOT_PLAYLIST = [
  { ytId: "0NiOG80GCZs", name: "BbY WOW", artist: "KAROL G, Judeline, rusowsky", duration: 226 },
  { ytId: "4bXlmgV8CIU", name: "Perdóname", artist: "La Factoria, Eddy Lover", duration: 243 },
  { ytId: "F5KKgASCL4g", name: "Te Amo Tanto", artist: "Nigga", duration: 207 },
  { ytId: "26soitzDQ5E", name: "CARITA FELIZ", artist: "Myke Towers", duration: 194 },
  { ytId: "7EAhE8B9s4s", name: "Malas Ideas", artist: "Ozuna, De La Rose", duration: 217 },
  { ytId: "E39QLhqhoGk", name: "Desesperados", artist: "Rauw Alejandro, Chencho Corleone", duration: 225 },
  { ytId: "_4zpMdVwyQM", name: "Adicto (with Anuel AA & Ozuna)", artist: "Tainy, Anuel AA, Ozuna", duration: 266 },
  { ytId: "IIWwkDUtDZM", name: "Dichavate", artist: "Ya Ice Dilan, Rey Tony, Helabusador, JipMusic Global, Dj Honda", duration: 245 },
  { ytId: "AyPgAkWbsL8", name: "La Bebe - Remix", artist: "Yng Lvcas, Peso Pluma", duration: 230 },
  { ytId: "vKj2eGzpDMU", name: "De Lejitos - Remix", artist: "Jay Wheeler, Omar Courtz", duration: 279 },
  { ytId: "OvSBr-7AROg", name: "No Me Conoce - Remix", artist: "JHAYCO, J Balvin, Bad Bunny", duration: 306 },
  { ytId: "VU4yxYq-i44", name: "LA FALDA", artist: "Myke Towers", duration: 175 },
  { ytId: "nIkMh8xyOYw", name: "LUNA", artist: "Feid, ATL Jacob", duration: 194 },
  { ytId: "ohp8cXhIHXc", name: "Ella Y Yo - Featuring Don Omar", artist: "Aventura, Don Omar", duration: 269 },
  { ytId: "YwJAHTXQJjQ", name: "TQG", artist: "KAROL G, Shakira", duration: 197 },
  { ytId: "fR0AIpJMxsU", name: "DILUVIO", artist: "Rauw Alejandro", duration: 197 },
  { ytId: "7FM0I7dmOiQ", name: "La Curiosidad", artist: "Jay Wheeler, DJ Nelson, Myke Towers", duration: 219 },
  { ytId: "LeUpMWeigdA", name: "Uh Lala", artist: "Trapical, Lalo Ebratt, Yera, Happy Bebé, SANTU", duration: 185 },
  { ytId: "4Ez-zAxa658", name: "Miénteme", artist: "TINI, Maria Becerra", duration: 165 },
  { ytId: "GiC2y2sdmes", name: "UWAIE", artist: "Kapo", duration: 176 },
  { ytId: "OTAvQI0n_no", name: "La player (Bandolera)", artist: "Zion & Lennox", duration: 250 },
  { ytId: "qai8ILeVji8", name: "VeLDÁ", artist: "Bad Bunny, Omar Courtz, Dei V", duration: 235 },
  { ytId: "ya4SOLNN83k", name: "Hasta Que Dios Diga", artist: "Anuel AA, Bad Bunny", duration: 246 },
  { ytId: "hZ8v1wHIA0s", name: "Hey Mor", artist: "Ozuna, Feid", duration: 197 },
  { ytId: "4pdMhRFaj-U", name: "Si Tú La Ves (feat. Wisin)", artist: "Nicky Jam, Wisin", duration: 222 },
  { ytId: "j1ZSYSVXD0g", name: "Déjala Que Vuelva", artist: "Piso 21, Manuel Turizo", duration: 216 },
  { ytId: "ItnBVmNLAYk", name: "la culpa (track 11)", artist: "Alleh, Yorghaki", duration: 164 },
  { ytId: "ET3cyMpFAOM", name: "Pierdo la Cabeza - Remix", artist: "Zion & Lennox, Farruko, Yandel", duration: 287 },
  { ytId: "aCQC6YqRH4M", name: "Callaita", artist: "Bad Bunny, Tainy", duration: 251 },
  { ytId: "eU_p5JwGGZQ", name: "BOTZ", artist: "Daddy Yankee", duration: 179 },
  { ytId: "caBqk21yius", name: "Síguelo Bailando", artist: "Ozuna", duration: 227 },
  { ytId: "FrNoz-Kcv7s", name: "El Perdón (with Enrique Iglesias)", artist: "Nicky Jam, Enrique Iglesias", duration: 209 },
  { ytId: "4oeAB64si04", name: "Quiéreme Mientras Se Pueda", artist: "Manuel Turizo", duration: 192 },
  { ytId: "8g3YJsOYIJI", name: "Tutu", artist: "Camilo, Pedro Capó", duration: 179 },
  { ytId: "tTez58ePZlY", name: "Choca", artist: "Plan B", duration: 221 },
  { ytId: "jxMlfPCbqV8", name: "Arranca (feat. Omega)", artist: "Becky G, Omega", duration: 169 },
  { ytId: "ipO4Vz4axf4", name: "Dura - Remix", artist: "Daddy Yankee, NATTI NATASHA, Becky G, Bad Bunny", duration: 242 },
  { ytId: "T2eguXvbV7s", name: "Ginza - Remix", artist: "J Balvin, Yandel, Farruko, Nicky Jam, De La Ghetto, Daddy Yankee, Zion, Arcángel, Sky Rompiendo, Alejandro \"Mosty\" Patiño", duration: 171 },
  { ytId: "TIsMl5SFWIk", name: "En La Cama (feat. Daddy Yankee)", artist: "Nicky Jam, Daddy Yankee", duration: 157 },
  { ytId: "iWyusw-Vh5c", name: "Na De Na", artist: "Angel Y Khriz, Gocho \"El Lápiz De Platino\", John Eric", duration: 203 },
  { ytId: "W5Sbslo7h_g", name: "AMARGURA", artist: "KAROL G", duration: 168 },
  { ytId: "Tk_l7LW-GE4", name: "Te Boté - Remix", artist: "Nio Garcia, Casper Magico, Bad Bunny, Darell, Ozuna, Nicky Jam", duration: 417 },
  { ytId: "kQKGI24aydk", name: "Dembow", artist: "Danny Ocean", duration: 214 },
  { ytId: "wOxgZCoXRiQ", name: "Limbo", artist: "Daddy Yankee", duration: 225 },
  { ytId: "jrtl-6KEyVE", name: "Sí o No", artist: "Wisin, Farruko", duration: 218 },
  { ytId: "5ogxNPnbVd4", name: "Lo Peor", artist: "Nicky Jam, Chris Lebron", duration: 156 },
  { ytId: "jL6NU_NSYQs", name: "Me Enamoré", artist: "Shakira", duration: 226 },
  { ytId: "MaTvNg4nvJ4", name: "Verano Rosa", artist: "KAROL G, Feid", duration: 210 },
  { ytId: "ooCRvaHmgko", name: "YOYO", artist: "Manuel Turizo, Zaider, Hamilton", duration: 241 },
  { ytId: "8aqIlxphyaY", name: "ALMAS GEMELAS", artist: "Myke Towers", duration: 238 },
  { ytId: "WjoIvrXc420", name: "POKITO", artist: "Daddy Yankee, Diljit Dosanjh", duration: 182 },
  { ytId: "_zOZls5NIr8", name: "NUEVAYoL", artist: "Bad Bunny", duration: 184 },
  { ytId: "oedH5_rIPYA", name: "Qué Pasaría...", artist: "Rauw Alejandro, Bad Bunny", duration: 191 },
  { ytId: "04QdIjPJF3E", name: "Columbia", artist: "Quevedo", duration: 186 },
  { ytId: "FllVQiDJl6c", name: "CHULA", artist: "Becky G", duration: 128 },
  { ytId: "qT7t3yAxQiM", name: "Si Antes Te Hubiera Conocido", artist: "KAROL G", duration: 195 },
  { ytId: "l4TORgwm0lw", name: "COMO FUERA", artist: "Manuel Turizo, J Balvin", duration: 168 },
  { ytId: "tJWWJiVYiUA", name: "Quevedo: Bzrp Music Sessions, Vol. 52/66", artist: "Bizarrap, Quevedo", duration: 199 },
  { ytId: "7RfFDG-mnlc", name: "BODYPAINTING", artist: "Emilia", duration: 153 },
  { ytId: "DFb1i0d1hTE", name: "LALA", artist: "Myke Towers", duration: 194 },
  { ytId: "UAQG9rzAvU8", name: "Rompe", artist: "Daddy Yankee", duration: 189 },
  { ytId: "BUKwaRCV1do", name: "NEL", artist: "Fuerza Regida", duration: 149 },
  { ytId: "tyEL9D8W_Ys", name: "GIRL LIKE ME", artist: "Black Eyed Peas, Shakira", duration: 222 },
  { ytId: "kcYS_cUwr-8", name: "Pepas", artist: "Farruko", duration: 288 },
  { ytId: "wqLgrO9lI4M", name: "Soltera", artist: "Shakira", duration: 216 },
  { ytId: "YAHVUUUrDU4", name: "Shakira: Bzrp Music Sessions, Vol. 53/66", artist: "Bizarrap, Shakira", duration: 213 },
  { ytId: "dQrgw8qo944", name: "Papasito", artist: "KAROL G", duration: 167 },
  { ytId: "rDodf0J62ls", name: "LA NOCHE DE ANOCHE", artist: "Bad Bunny, ROSALÍA", duration: 204 },
  { ytId: "Nqqq1dXS7pY", name: "Después De La 1", artist: "Cris MJ, FloyyMenor, LOUKI", duration: 178 },
  { ytId: "CnEZteulvm4", name: "Todo De Ti", artist: "Rauw Alejandro", duration: 203 },
  { ytId: "feBz1UhWZ14", name: "Daddy Yankee: Bzrp Music Sessions, Vol. 0/66", artist: "Bizarrap, Daddy Yankee", duration: 148 },
  { ytId: "QDkSplKV5PA", name: "EL MAKINON", artist: "KAROL G, Mariah Angeliq", duration: 209 },
  { ytId: "A9mUt5mMO-Q", name: "Después de la Playa", artist: "Bad Bunny", duration: 235 },
  { ytId: "zeaVQhoFB1o", name: "FRESITA", artist: "Fuerza Regida, Bellakath", duration: 143 },
  { ytId: "nYBB0Jfd8UM", name: "Yandel 150", artist: "Yandel, Feid", duration: 213 },
  { ytId: "6uvwZ8FdNpQ", name: "Te hacen falta dos", artist: "Manuel Turizo", duration: 160 },
  { ytId: "CiRdGAjEJ8E", name: "HAY LUPITA", artist: "Lomiiel", duration: 106 },
  { ytId: "p-8_m3zdFTI", name: "TOMMY & PAMELA", artist: "Peso Pluma, Kenia Os", duration: 209 },
  { ytId: "lDG-hZDx0Kw", name: "Monotonía", artist: "Shakira, Ozuna", duration: 157 },
  { ytId: "1f1fBRiYMog", name: "Sexy And I Know It", artist: "LMFAO", duration: 203 },
  { ytId: "D2x3acsGSIM", name: "KESI - Remix", artist: "Camilo, Shawn Mendes", duration: 178 },
  { ytId: "bvzLFaJGNeE", name: "OJOS FERRARI", artist: "KAROL G, Justin Quiles, Angel Dior", duration: 180 },
  { ytId: "SxR_-ormiYY", name: "SG (with Ozuna, Megan Thee Stallion & LISA of BLACKPINK)", artist: "DJ Snake, Ozuna, Megan Thee Stallion, LISA", duration: 226 },
  { ytId: "3TKAWVYOTR4", name: "Revolú", artist: "Rauw Alejandro, Feid", duration: 216 },
  { ytId: "fZ32674QeXg", name: "Qué Más Pues?", artist: "J Balvin, Maria Becerra", duration: 218 },
  { ytId: "jQQUgqC_cxQ", name: "Balenciaga", artist: "El Malilla, Luis R Conriquez", duration: 152 },
  { ytId: "kjqXAIAHF2c", name: "Onana", artist: "Jey One", duration: 128 },
  { ytId: "4cujO3AL_6w", name: "Don't Go Yet", artist: "Camila Cabello", duration: 165 },
  { ytId: "Z9lTFMuqIOQ", name: "BABY HELLO", artist: "Rauw Alejandro, Bizarrap", duration: 225 },
  { ytId: "kGegyUDR1mA", name: "La Nota", artist: "Manuel Turizo, Rauw Alejandro, Myke Towers", duration: 217 },
  { ytId: "GSG7xkHFQ1E", name: "1, 2, 3 (feat. Jason Derulo & De La Ghetto)", artist: "Sofía Reyes, Jason Derulo, De La Ghetto", duration: 197 },
  { ytId: "5OteI7et-PE", name: "MERCHO", artist: "LiL CaKe, Migrantes, Nico Valdi", duration: 162 },
  { ytId: "srD0KpsrSdg", name: "Brisa", artist: "Zion & Lennox, Danny Ocean", duration: 259 },
  { ytId: "m2Ad7NlXsP0", name: "Loco", artist: "Justin Quiles, Chimbala, Zion & Lennox", duration: 232 },
  { ytId: "NtbqnMXdJFg", name: "MAL DE AMORES", artist: "Myke Towers, Junior H, The Rudeboyz", duration: 210 },
  { ytId: "DCT0pthFr6g", name: "FERXXO 30", artist: "Feid", duration: 173 },
  { ytId: "7aPzYlc2RY4", name: "In Da Getto", artist: "J Balvin, Skrillex", duration: 131 },
  { ytId: "chPhGluwC5o", name: "Sal y Perrea", artist: "Sech", duration: 217 },
  { ytId: "dWzizyKnO7A", name: "Muévelo", artist: "Nicky Jam, Daddy Yankee", duration: 195 },
  { ytId: "96q07G62aNg", name: "RUMBATÓN", artist: "Daddy Yankee", duration: 249 },
  { ytId: "XGU-jJzZyB8", name: "Travesuras - Remix", artist: "Nio Garcia, Casper Magico, Ozuna, Wisin & Yandel, Myke Towers, Flow La Movie", duration: 325 },
  { ytId: "n9qfULWBPrA", name: "Canción Bonita", artist: "Carlos Vives, Ricky Martin", duration: 170 },
  { ytId: "YNms4pHKZgg", name: "Bellakita", artist: "Natanael Cano, Victor Mendivil", duration: 219 },
  { ytId: "DkKh1794k1A", name: "Una Noche Más", artist: "TINI", duration: 160 },
  { ytId: "s_X7NNznPBQ", name: "COCO LOCO", artist: "Maluma", duration: 167 },
  { ytId: "0_9pZzBLTVc", name: "Chica Ideal", artist: "Sebastian Yatra, Guaynaa", duration: 181 },
  { ytId: "sw-YBp87kyU", name: "La_Playlist.mpeg", artist: "Emilia", duration: 152 },
  { ytId: "eDN7z1MxnMk", name: "Berlin", artist: "Zion & Lennox, Maria Becerra", duration: 246 },
  { ytId: "xSwlPo2pfck", name: "Djadja (feat. Maluma) - Remix", artist: "Aya Nakamura, Maluma", duration: 165 },
  { ytId: "xDLkGoxP8dM", name: "Ram Pam Pam", artist: "NATTI NATASHA, Becky G", duration: 201 },
  { ytId: "WK0MpK4Jjro", name: "PANTIES Y BRASIERES", artist: "Rauw Alejandro, Daddy Yankee", duration: 197 },
  { ytId: "WuoILCEN3vA", name: "BRONCEADOR", artist: "Maluma", duration: 149 },
  { ytId: "uqf-BTkofuM", name: "TODO O NADA", artist: "Lunay, Anitta", duration: 207 },
  { ytId: "r4rSxa2O1ts", name: "Choka Choka", artist: "Anitta, Shakira", duration: 138 },
  { ytId: "IpBb61iKVRg", name: "Maradona (Tatara)", artist: "Kevin AMF, Tiagz", duration: 150 }
];

function _isMp3TrackItem(x) {
  return !!(x && (x.type === 'mp3' || (x.url && String(x.url).startsWith('/uploads/')) || /^mp3_/.test(x.ytId || x.id || '')));
}

function _normalizePlaylistItem(x) {
  if (!x) return null;
  const isMp3 = _isMp3TrackItem(x);
  const id = x.ytId || x.id || '';
  if (!id && !isMp3) return null;
  const out = {
    type: isMp3 ? 'mp3' : 'yt',
    ytId: id || `mp3_${Date.now()}`,
    name: x.name || x.title || (isMp3 ? 'Pista MP3' : ''),
    artist: x.artist || x.channelTitle || (isMp3 ? 'MP3 en Fila' : ''),
    duration: +x.duration || 210
  };
  if (isMp3) {
    out.url = x.url || '';
    out.cover = x.cover || '/buenfin/logo_terrapesca_marine.png';
  }
  if (x._queuedNext) out._queuedNext = true;
  return out;
}
let autopilot = { on: false, list: [], idx: 0, timer: null, rodoIntroTimer: null, trackEndsAt: 0 };
let _songsSinceIntervention = 1; // Arranca en 1 para que tras la 1ra canción tras deploy suene corte inmediato
let _nextInterventionSongsTarget = 2; // Intervalo aleatorio dinámico (2 a 3 canciones) entre cortes
let _rodoRotationStep = 0;
let _lastRodoFilePicked = '';
let _lastSpotPlayedKey = ''; // Evita repetir el mismo spot dos veces seguidas en selección aleatoria
let _apHistory = []; // Registro de canciones recientes para evitar repeticiones

// Purga automática de spots vencidos (Buen Fin, Venta Nocturna 18 Dic, Santa 18 Dic), conservando Gran Sorteo CANACO 2026
function _purgeBuenFinSpots(list) {
  if (!Array.isArray(list)) return [];
  const bfRegex = /buen\s*fin|alianza\s*shimano|termos\s*hieleras|spot_venta_nocturna|6\s*a\s*10\s*pm|de\s*6\s*a\s*10|spot_foto_santa|spot_gran_venta_nocturna|spot_santa_outlet|especial_costa_kayak|vn18_/i;
  return list.filter(s => {
    if (!s) return false;
    const label = `${s.id || ''} ${s.name || ''} ${s.url || ''}`;
    return !bfRegex.test(label);
  });
}

let customSpots = [];
try {
  const spFile = path.join(__dirname, '.spots_custom.json');
  if (fs.existsSync(spFile)) {
    const rawSpots = JSON.parse(fs.readFileSync(spFile, 'utf8')) || [];
    customSpots = _purgeBuenFinSpots(rawSpots);
    if (customSpots.length !== rawSpots.length) {
      fs.writeFileSync(spFile, JSON.stringify(customSpots, null, 2));
      console.log(`[Init] Purgados ${rawSpots.length - customSpots.length} spots antiguos de Buen Fin / promociones`);
    }
  }
} catch (_) { customSpots = []; }

let _rodoManifest = [];
try {
  const rFile = path.join(__dirname, 'public', 'rodo', 'rodo_manifest.json');
  if (fs.existsSync(rFile)) {
    _rodoManifest = (JSON.parse(fs.readFileSync(rFile, 'utf8')) || []).filter(
      m => m && !/buenfin|buen_fin/i.test(m.file || '') && !/buen\s*fin/i.test(m.title || '')
    );
  }
} catch (_) { _rodoManifest = []; }

// ---- MOTOR DE VOZ NEURAL PARA DJ RODO (Google Chirp3-HD + MsEdgeTTS es-MX + VoiceKiller) ----
const SERVER_VK_KEY = (process.env.VK_KEY || '').trim();
const SERVER_VK_USER = (process.env.VK_USER || '').trim();
let _MsEdgeTTS = null, _EDGE_FORMAT = null;
try {
  const edgeMod = require('msedge-tts');
  _MsEdgeTTS = edgeMod.MsEdgeTTS;
  _EDGE_FORMAT = edgeMod.OUTPUT_FORMAT;
} catch (_) {}

let _googleTokenCache = { token: '', expMs: 0 };
function _getGoogleServiceAccount() {
  if (process.env.GOOGLE_TTS_CLIENT_EMAIL && process.env.GOOGLE_TTS_PRIVATE_KEY) {
    return {
      client_email: process.env.GOOGLE_TTS_CLIENT_EMAIL.trim(),
      private_key: process.env.GOOGLE_TTS_PRIVATE_KEY.replace(/\\n/g, '\n')
    };
  }
  try {
    const credFile = path.join(__dirname, 'credentials', 'google-tts.json');
    if (fs.existsSync(credFile)) return JSON.parse(fs.readFileSync(credFile, 'utf8'));
  } catch (_) {}
  return null;
}

function _synthesizeGoogleChirpMp3(script) {
  return new Promise((resolve) => {
    const sa = _getGoogleServiceAccount();
    if (!sa || !sa.client_email || !sa.private_key) return resolve(null);

    const doTts = (accessToken) => {
      const payload = Buffer.from(JSON.stringify({
        input: { text: script },
        voice: { languageCode: 'es-US', name: 'es-US-Chirp3-HD-Puck' },
        audioConfig: { audioEncoding: 'MP3', speakingRate: 1.04 }
      }), 'utf8');
      const r = https.request({
        hostname: 'texttospeech.googleapis.com',
        path: '/v1/text:synthesize',
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + accessToken,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': payload.length
        },
        timeout: 12000
      }, resp => {
        let raw = '';
        resp.on('data', c => raw += c);
        resp.on('end', () => {
          try {
            const j = JSON.parse(raw);
            if (j && j.audioContent) return resolve(Buffer.from(j.audioContent, 'base64'));
          } catch (_) {}
          resolve(null);
        });
      });
      r.on('error', () => resolve(null));
      r.setTimeout(12000, () => { r.destroy(); resolve(null); });
      r.write(payload);
      r.end();
    };

    if (_googleTokenCache.token && Date.now() < _googleTokenCache.expMs) {
      return doTts(_googleTokenCache.token);
    }

    try {
      const now = Math.floor(Date.now() / 1000);
      const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url');
      const hdr = b64u({ alg: 'RS256', typ: 'JWT' });
      const clm = b64u({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
      });
      const sig = crypto.createSign('RSA-SHA256').update(hdr + '.' + clm).sign(sa.private_key, 'base64url');
      const tokBody = 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + hdr + '.' + clm + '.' + sig;
      const tr = https.request({
        hostname: 'oauth2.googleapis.com',
        path: '/token',
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(tokBody) },
        timeout: 8000
      }, resp => {
        let raw = '';
        resp.on('data', c => raw += c);
        resp.on('end', () => {
          try {
            const j = JSON.parse(raw);
            if (j && j.access_token) {
              _googleTokenCache = { token: j.access_token, expMs: Date.now() + 3300 * 1000 };
              return doTts(j.access_token);
            }
          } catch (_) {}
          resolve(null);
        });
      });
      tr.on('error', () => resolve(null));
      tr.setTimeout(8000, () => { tr.destroy(); resolve(null); });
      tr.write(tokBody);
      tr.end();
    } catch (_) {
      resolve(null);
    }
  });
}

async function _synthesizeEdgeMxMp3(script) {
  if (!_MsEdgeTTS || !_EDGE_FORMAT) return null;
  try {
    const tts = new _MsEdgeTTS();
    await tts.setMetadata('es-MX-JorgeNeural', _EDGE_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(script);
    const chunks = [];
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('EdgeTTS timeout')), 12000);
      audioStream.on('data', c => chunks.push(c));
      audioStream.on('end', () => { clearTimeout(t); resolve(); });
      audioStream.on('error', e => { clearTimeout(t); reject(e); });
    });
    const buf = Buffer.concat(chunks);
    return buf.length > 2000 ? buf : null;
  } catch (e) {
    console.warn('[EdgeTTS] fallo:', e && e.message || e);
    return null;
  }
}

async function _synthesizeNeuralMp3(script) {
  if (!script) return null;
  // 1) Google Cloud Chirp3-HD si hay credenciales configuradas
  const gBuf = await _synthesizeGoogleChirpMp3(script);
  if (gBuf && gBuf.length > 2000) return gBuf;
  // 2) Microsoft Edge Neural Mexican Spanish (es-MX-JorgeNeural, ilimitado y sin cuota)
  const eBuf = await _synthesizeEdgeMxMp3(script);
  if (eBuf && eBuf.length > 2000) return eBuf;
  return null;
}

const _NUM_LETRAS_59 = [
  'cero','uno','dos','tres','cuatro','cinco','seis','siete','ocho','nueve','diez',
  'once','doce','trece','catorce','quince','dieciséis','diecisiete','dieciocho','diecinueve','veinte',
  'veintiuno','veintidós','veintitrés','veinticuatro','veinticinco','veintiséis','veintisiete','veintiocho','veintinueve',
  'treinta','treinta y uno','treinta y dos','treinta y tres','treinta y cuatro','treinta y cinco',
  'treinta y seis','treinta y siete','treinta y ocho','treinta y nueve',
  'cuarenta','cuarenta y uno','cuarenta y dos','cuarenta y tres','cuarenta y cuatro','cuarenta y cinco',
  'cuarenta y seis','cuarenta y siete','cuarenta y ocho','cuarenta y nueve',
  'cincuenta','cincuenta y uno','cincuenta y dos','cincuenta y tres','cincuenta y cuatro','cincuenta y cinco',
  'cincuenta y seis','cincuenta y siete','cincuenta y ocho','cincuenta y nueve'
];
const _HORAS_12 = ['', 'una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce'];

function _horaExactaSinaloa(dateObj) {
  const d = dateObj || new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Mazatlan',
    hour: 'numeric',
    minute: '2-digit',
    hour12: false
  }).formatToParts(d);
  let h = 12, m = 0;
  for (const x of parts) {
    if (x.type === 'hour') h = (+x.value) % 24;
    if (x.type === 'minute') m = +x.value;
  }
  const per = (h >= 5 && h <= 11) ? 'de la mañana'
            : (h === 12) ? 'del mediodía'
            : (h >= 13 && h <= 18) ? 'de la tarde'
            : (h >= 19) ? 'de la noche'
            : 'de la madrugada';
  const h12 = h % 12 || 12;
  const art = h12 === 1 ? 'la' : 'las';
  const minPhrase = m === 0 ? ' en punto'
                  : m === 1 ? ' con un minuto'
                  : (' con ' + (_NUM_LETRAS_59[m] || String(m)));
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hhmm = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
  const display = `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
  return {
    hour24: h,
    min: m,
    hhmm,
    display,
    phrase: `${art} ${_HORAS_12[h12]}${minPhrase} ${per}`
  };
}

// ── CLIMA EN TIEMPO REAL SINALOA (Los Mochis · Culiacán · Mazatlán vía Open-Meteo, caché 20 min) ──
let _liveWeatherCache = { ts: 0, data: null };

function _wmoCodeToSpanish(code) {
  const c = Number(code) || 0;
  if (c === 0) return 'cielo despejado';
  if (c === 1) return 'cielo mayormente despejado';
  if (c === 2) return 'cielo parcialmente nublado';
  if (c === 3) return 'cielo nublado';
  if (c === 45 || c === 48) return 'neblina costera';
  if (c >= 51 && c <= 57) return 'llovizna ligera';
  if (c >= 61 && c <= 67) return 'lluvia';
  if (c >= 80 && c <= 82) return 'chubascos aislados';
  if (c >= 95) return 'actividad eléctrica';
  return 'buen clima';
}

async function _fetchLiveSinaloaWeather() {
  if (_liveWeatherCache.data && (Date.now() - _liveWeatherCache.ts) < 20 * 60 * 1000) {
    return _liveWeatherCache.data;
  }
  try {
    const r = await _httpsReqText(
      'https://api.open-meteo.com/v1/forecast?latitude=25.79,24.80,23.24&longitude=-108.99,-107.39,-106.41&current=temperature_2m,wind_speed_10m,weather_code&timezone=America%2FMazatlan',
      { timeout: 6500 }
    );
    const arr = JSON.parse(r.body);
    if (Array.isArray(arr) && arr.length >= 3) {
      const parseCity = (obj, name, coast) => ({
        city: name,
        coast,
        tempC: Math.round(Number(obj?.current?.temperature_2m) || 25),
        windKmh: Math.round(Number(obj?.current?.wind_speed_10m) || 10),
        sky: _wmoCodeToSpanish(obj?.current?.weather_code)
      });
      const out = {
        mochis: parseCity(arr[0], 'Los Mochis', 'Topolobampo'),
        culiacan: parseCity(arr[1], 'Culiacán', 'Altata'),
        mazatlan: parseCity(arr[2], 'Mazatlán', 'Mazatlán'),
        fetchedAt: Date.now()
      };
      _liveWeatherCache = { ts: Date.now(), data: out };
      return out;
    }
  } catch (e) {
    console.warn('[Clima En Vivo] Fallback caché:', e && e.message);
  }
  return _liveWeatherCache.data;
}

let _rodoExactTimeCache = { key: '', track: null };
let _rodoTimeTemplateIdx = 0;
let _rodoWeatherTemplateIdx = 0;
let _rodoCategoryBag = [];
let _lastRodoCategory = '';
let _rodoCapsuleBag = [];
let _lastRodoCapsuleFile = '';

async function _synthesizeRodoLiveCapsule(mode) {
  const info = _horaExactaSinaloa(new Date(Date.now() + 4000));
  const wx = (mode === 'clima_vivo' || mode === 'hora_y_clima') ? await _fetchLiveSinaloaWeather() : null;
  const cacheKey = `${mode}:${info.hhmm}`;
  if (_rodoExactTimeCache.key === cacheKey && _rodoExactTimeCache.track) {
    return _rodoExactTimeCache.track;
  }

  let script = '';
  let titleName = '';

  if (mode === 'clima_vivo' && wx) {
    const m = wx.mochis, c = wx.culiacan, z = wx.mazatlan;
    const wxTemplates = [
      `¡Reporte del clima y pesca en vivo en Radio Terrapesca! Siendo ${info.phrase}, en Los Mochis y Topolobampo tenemos ${m.tempC} grados con ${m.sky} y viento de ${m.windKmh} kilómetros por hora; en Culiacán y Altata ${c.tempC} grados con ${c.sky}; y en el puerto de Mazatlán ${z.tempC} grados con ${z.sky}. ¡Excelente jornada para equipar tus cañas, kayaks y señuelos en Terrapesca!`,
      `¡Condiciones del tiempo en vivo para tu próxima salida al agua! En Los Mochis marcamos ${m.tempC} grados con ${m.sky}; Culiacán registra ${c.tempC} grados; y Mazatlán disfruta de ${z.tempC} grados con vientos de ${z.windKmh} kilómetros por hora. ¡Recuerda solicitar tu boleto en cada compra para el Gran Sorteo CANACO dos mil veintiséis por un Chevrolet Aveo dos mil veintiséis!`
    ];
    script = wxTemplates[(_rodoWeatherTemplateIdx++) % wxTemplates.length];
    titleName = `🌤️ Radio Terrapesca — Clima en Vivo (Mochis ${m.tempC}°C · Culiacán ${c.tempC}°C · Mazatlán ${z.tempC}°C)`;
  } else if (mode === 'hora_y_clima' && wx) {
    const m = wx.mochis, c = wx.culiacan, z = wx.mazatlan;
    script = `¡Costa Kayaks presenta la hora exacta y el clima en Radio Terrapesca: son ${info.phrase}! Tenemos ${m.tempC} grados en Los Mochis, ${c.tempC} grados en Culiacán y ${z.tempC} grados en Mazatlán. ¡Pasa por tus cañas, kayaks, señuelos y pesca comercial, y pide tu boleto del Gran Sorteo CANACO dos mil veintiséis este dieciocho de febrero! ¡Equipa tu aventura!`;
    titleName = `⚡🌤️ Hora Exacta (${info.display}) y Clima en Vivo (${m.tempC}°C / ${c.tempC}°C / ${z.tempC}°C)`;
  } else {
    const templates = [
      `¡Costa Kayaks presenta la hora exacta en Radio Terrapesca: son ${info.phrase}! ¡Equípate en cañas, kayaks, señuelos y pesca comercial, y recuerda solicitar tu boleto en cada compra para el Gran Sorteo CANACO dos mil veintiséis por un Chevrolet Aveo dos mil veintiséis! ¡Terrapesca: equipa tu aventura!`,
      `¡Marcamos la hora en tiempo real en Radio Terrapesca: son exactamente ${info.phrase}! ¡Te acompañamos con la mejor música en Los Mochis, Culiacán y Mazatlán! ¡Recuerda que en cada compra participas en el Gran Sorteo CANACO dos mil veintiséis este dieciocho de febrero por un automóvil Chevrolet Aveo dos mil veintiséis y más de treinta premios!`,
      `¡La hora exacta con Costa Kayaks en Radio Terrapesca: son ${info.phrase}! ¡Ven por lo mejor en cañas, kayaks, señuelos y pesca comercial en tienda o en terrapesca punto com, y no olvides pedir tu boleto para el Gran Sorteo CANACO dos mil veintiséis! ¡La pasión nos une!`
    ];
    script = templates[(_rodoTimeTemplateIdx++) % templates.length];
    titleName = `⚡ Radio Terrapesca — Hora Exacta (${info.display})`;
  }

  const buf = await _synthesizeNeuralMp3(script);
  if (!buf || buf.length < 2000) return null;

  let liveUrl = '';
  try {
    const rodoDir = path.join(__dirname, 'public', 'rodo');
    if (!fs.existsSync(rodoDir)) fs.mkdirSync(rodoDir, { recursive: true });
    fs.writeFileSync(path.join(rodoDir, 'rodo_hora_live.mp3'), buf);
    liveUrl = `/rodo/rodo_hora_live.mp3?t=${Date.now()}`;
  } catch (_) {}

  const estSecs = Math.max(12, Math.min(28, Math.round(script.split(/\s+/).length / 2.65)));
  const track = {
    type: 'spot',
    isRodo: true,
    overMusic: true,
    name: titleName,
    script,
    url: liveUrl,
    b64: buf.toString('base64'),
    mime: 'audio/mpeg',
    duration: estSecs
  };
  _rodoExactTimeCache = { key: cacheKey, track };
  console.log(`[DJ Rodo En Vivo - ${mode}] Generada: ${titleName} (~${estSecs}s)`);
  return track;
}

function _getNonTimeRodoCapsules() {
  const rodoDir = path.join(__dirname, 'public', 'rodo');
  const candidates = [
    { file: 'rodo_consejo_mar.mp3', name: '🎣🎙️ Consejo de Pesca — Navegación y Altamar', duration: 20 },
    { file: 'rodo_tip_carretes.mp3', name: '🎣🎙️ Consejo Terrapesca — Mantenimiento de Carretes', duration: 25 },
    { file: 'rodo_tip_kayak.mp3', name: '🚣‍♂️🎙️ Consejo Costa Kayaks — Seguridad en Kayak', duration: 21 },
    { file: 'rodo_tip_lineas.mp3', name: '🎣🎙️ Consejo de Pesca — Líneas y Nudos', duration: 22 },
    { file: 'rodo_tip_senuelos.mp3', name: '🎣🎙️ Consejo de Pesca — Selección de Señuelos', duration: 24 },
    { file: 'rodo_id_estacion_1.mp3', name: '📻🌊 Radio Terrapesca 24/7 — Señal Oficial', duration: 18 },
    { file: 'rodo_id_estacion_2.mp3', name: '📻🌊 Radio Terrapesca 24/7 — Equipa tu Aventura', duration: 17 }
  ];
  return candidates.filter(c => {
    try { return fs.existsSync(path.join(rodoDir, c.file)); } catch (_) { return false; }
  });
}

function _pickRandomRodoPrerecordedTrack() {
  const pool = _getNonTimeRodoCapsules();
  if (!pool.length) return null;
  if (!_rodoCapsuleBag.length) {
    let bag = _cryptoShuffle(pool);
    if (_lastRodoCapsuleFile && bag.length > 1 && bag[0].file === _lastRodoCapsuleFile) {
      const sw = crypto.randomInt(1, bag.length);
      const tmp = bag[0]; bag[0] = bag[sw]; bag[sw] = tmp;
    }
    _rodoCapsuleBag = bag;
  }
  const picked = _rodoCapsuleBag.shift();
  _lastRodoCapsuleFile = picked.file;
  let b64 = '';
  try {
    const pFile = path.join(__dirname, 'public', 'rodo', picked.file);
    if (fs.existsSync(pFile)) b64 = fs.readFileSync(pFile).toString('base64');
  } catch (_) {}
  if (!b64) return null;
  return {
    type: 'spot',
    isRodo: true,
    overMusic: true,
    name: picked.name,
    url: `/rodo/${picked.file}?v=1`,
    b64,
    mime: 'audio/mpeg',
    duration: picked.duration
  };
}

const PROMO_SPOTS_DISABLED = false;
const DIA_REYES_START_AT_MS = 1798561800000; // Martes 29/12/2026 09:30:00 AM America/Mazatlan (Sinaloa)
const OFFICIAL_CAMPAIGN_SPOTS = [
  {
    id: 'spot_dia_reyes_2027',
    name: '👑🎣 Día de Reyes en Terrapesca — Combos Infantiles y Juveniles (15% y 20% OFF)',
    url: '/spots/spot_dia_reyes_2027.mp3',
    duration: 48,
    startAtMs: DIA_REYES_START_AT_MS
  },
  {
    id: 'spot_sorteo_canaco_1',
    name: '🚗🎉 Gran Sorteo CANACO 2026 — ¡Estrena un Chevrolet Aveo 2026!',
    url: '/spots/spot_sorteo_canaco_1.mp3',
    duration: 47
  },
  {
    id: 'spot_sorteo_canaco_2',
    name: '🎁✨ Tu Compra Tiene Premio — Gran Sorteo CANACO 2026',
    url: '/spots/spot_sorteo_canaco_2.mp3',
    duration: 49
  }
];
let _campaignSpotIdx = 0;
let _spotBagQueue = [];
let _isFirstSpotBag = true;

function _filterActiveSpotsBySchedule(list, nowMs) {
  const now = nowMs || Date.now();
  return (Array.isArray(list) ? list : []).filter(s => {
    if (!s) return false;
    if (s.startAtMs && now < Number(s.startAtMs)) return false;
    if (s.endAtMs && now > Number(s.endAtMs)) return false;
    return true;
  });
}

function _getActiveCampaignSpotsPool(nowMs) {
  const base = (customSpots && customSpots.length > 0) ? customSpots : OFFICIAL_CAMPAIGN_SPOTS;
  return _filterActiveSpotsBySchedule(base, nowMs);
}

function _ensureOfficialSpots(list) {
  const base = Array.isArray(list) ? list.slice() : [];
  for (let i = OFFICIAL_CAMPAIGN_SPOTS.length - 1; i >= 0; i--) {
    const off = OFFICIAL_CAMPAIGN_SPOTS[i];
    const existing = base.find(s => s && (s.id === off.id || s.url === off.url));
    if (!existing) {
      base.unshift({
        id: off.id,
        name: off.name,
        bed: 'none',
        mime: 'audio/mpeg',
        url: off.url,
        b64: '',
        duration: off.duration,
        startAtMs: off.startAtMs || undefined
      });
    } else if (off.startAtMs && !existing.startAtMs) {
      existing.startAtMs = off.startAtMs;
    }
  }
  return base;
}
customSpots = _ensureOfficialSpots(customSpots);

async function _buildRodoInterventionTrack(forcedMode) {
  try {
    let mode = forcedMode;
    if (!mode) {
      if (!_rodoCategoryBag.length) {
        let bag = _cryptoShuffle(['hora_exacta', 'clima_vivo', 'capsula_rodo', 'hora_y_clima']);
        if (_lastRodoCategory && bag.length > 1 && bag[0] === _lastRodoCategory) {
          const sw = crypto.randomInt(1, bag.length);
          const tmp = bag[0]; bag[0] = bag[sw]; bag[sw] = tmp;
        }
        _rodoCategoryBag = bag;
      }
      mode = _rodoCategoryBag.shift();
      _lastRodoCategory = mode;
    }
    if (mode === 'capsula_rodo') {
      const cap = _pickRandomRodoPrerecordedTrack();
      if (cap) return cap;
      mode = 'hora_exacta';
    }
    const liveTrack = await _synthesizeRodoLiveCapsule(mode);
    if (liveTrack) return liveTrack;
    return _pickRandomRodoPrerecordedTrack();
  } catch (_) {}
  return null;
}

function _apSave() {
  try { fs.writeFileSync(AP_FILE, JSON.stringify({ on: autopilot.on, list: autopilot.list, idx: autopilot.idx })); } catch (_) {}
}
function _apCover(id, item) {
  if ((item && _isMp3TrackItem(item)) || /^mp3_/.test(id || '')) return (item && item.cover) || '/buenfin/logo_terrapesca_marine.png';
  return 'https://img.youtube.com/vi/' + id + '/mqdefault.jpg';
}

// Rotación completa garantizada (baraja tipo mazo completo):
// Reproduce TODAS las canciones de la playlist en orden aleatorio sin repetir ninguna
// hasta completar el 100% de la lista, y al terminar vuelve a barajar todo el mazo.
function _apPickNextTrack() {
  if (!autopilot.list || !autopilot.list.length) return null;
  if (autopilot.list.length === 1) {
    autopilot.idx = 0;
    return autopilot.list[0];
  }

  const prevTrack = autopilot.list[autopilot.idx] || (radioState.currentTrack && { ytId: radioState.currentTrack.ytId });
  let nextIdx = autopilot.idx + 1;

  if (nextIdx >= autopilot.list.length) {
    // Se completó toda la playlist: volver a barajar criptográficamente las 100 pistas
    let reshuffled = _cryptoShuffle(autopilot.list);
    if (prevTrack && prevTrack.ytId && reshuffled.length > 1 && reshuffled[0].ytId === prevTrack.ytId) {
      const swapIdx = crypto.randomInt(1, reshuffled.length);
      const tmp = reshuffled[0];
      reshuffled[0] = reshuffled[swapIdx];
      reshuffled[swapIdx] = tmp;
    }
    autopilot.list = reshuffled;
    nextIdx = 0;
    _apHistory = [];
    console.log(`[24/7 Rotación Completa] Ciclo de ${autopilot.list.length} canciones completado — nuevo orden aleatorio generado.`);
  }

  autopilot.idx = nextIdx;
  const picked = autopilot.list[autopilot.idx];
  if (picked && picked.ytId) {
    _apHistory.push(picked.ytId);
    if (_apHistory.length > autopilot.list.length) _apHistory.shift();
  }
  return picked;
}

function _apUpdatePreview() {
  if (!autopilot.list || !autopilot.list.length) {
    radioState.queuePreview = [];
    broadcast({ type: 'QUEUE_PREVIEW', items: [] });
    return;
  }
  const preview = [];
  const len = autopilot.list.length;
  const maxItems = Math.min(5, Math.max(0, len - 1));
  for (let i = 0; i < maxItems; i++) {
    const item = autopilot.list[(autopilot.idx + 1 + i) % len];
    preview.push({
      type: _isMp3TrackItem(item) ? 'mp3' : 'yt',
      ytId: item.ytId,
      url: item.url || '',
      name: item.name || '',
      artist: item.artist || '',
      cover: _apCover(item.ytId, item),
      queuedNext: !!item._queuedNext
    });
  }
  radioState.queuePreview = preview;
  broadcast({ type: 'QUEUE_PREVIEW', items: preview });
}

function _scheduleAutopilotTrackEnd(delayMs) {
  clearTimeout(autopilot.timer);
  autopilot.trackEndsAt = Date.now() + delayMs;
  autopilot.timer = setTimeout(() => {
    if (!autopilot.on) return;
    if (PROMO_SPOTS_DISABLED) {
      _apAdvanceNextTrack();
      return;
    }
    _songsSinceIntervention++;
    // Si está por entrar una intervención oficial con horario fijo en los próximos 75s, NO lanzar spot aleatorio para evitar choque
    if (_isTimedInterventionImminent(Date.now())) {
      _apAdvanceNextTrack();
      return;
    }
    // Intervalo aleatorio (cada 2 o 3 canciones) para que los spots entren de manera natural y aleatoria
    if (_songsSinceIntervention >= _nextInterventionSongsTarget) {
      _songsSinceIntervention = 0;
      _nextInterventionSongsTarget = crypto.randomInt(2, 4); // 2 o 3 canciones para el siguiente corte
      _apPlayInterventionThenAdvance();
    } else {
      _apAdvanceNextTrack();
    }
  }, delayMs);
}

function _apBroadcast(opts = {}) {
  const t = autopilot.list[autopilot.idx];
  if (!t) { stopAutopilot(); return; }
  if (t._queuedNext) delete t._queuedNext;
  clearTimeout(autopilot.rodoIntroTimer);
  const isMp3 = _isMp3TrackItem(t);
  radioState.currentTrack = {
    type: isMp3 ? 'mp3' : 'yt',
    ytId: t.ytId,
    url: isMp3 ? (t.url || '') : '',
    name: t.name || '',
    channelTitle: t.artist || '',
    cover: _apCover(t.ytId, t),
    duration: t.duration || 0,
    instantStart: !!opts.instantStart
  };
  radioState.musicTrack = radioState.currentTrack;
  radioState.activeSpot = null;
  radioState.isPlaying = true;
  radioState.position = 0;
  radioState.lastUpdate = Date.now();
  broadcast({ type: 'PLAY', track: radioState.currentTrack, position: 0 });
  if (streamClients.size > 0) startStreamTrack(radioState.currentTrack);

  _apUpdatePreview();

  // Intervención de DJ Rodo: entra suavemente a los 4.5s sobre la intro de ESTA canción (ducking FM sin cortar ni brincar pista)
  if (opts.rodoOverIntro) {
    const rodoPromise = _buildRodoInterventionTrack();
    autopilot.rodoIntroTimer = setTimeout(async () => {
      if (!autopilot.on) return;
      const rodoTrack = await rodoPromise;
      if (!autopilot.on || !rodoTrack) return;
      console.log('[24/7 DJ Rodo sobre intro] 🎙️ AL AIRE:', rodoTrack.name, '(' + (rodoTrack.duration || 15) + 's)');
      broadcast({ type: 'SPOT', track: rodoTrack });
    }, 4500);
  }

  // Programar el avance al finalizar la canción COMPLETA (+3.0s de colchón real para buffer del navegador y caída natural de la última nota, garantizando que NUNCA se corte una canción antes de terminar)
  const secs = (t.duration && t.duration > 0) ? t.duration : 210;
  _scheduleAutopilotTrackEnd(Math.round((secs + 3.0) * 1000));
  _apSave();
  console.log('[24/7 Aleatorio] ▶', t.name || t.ytId, '(' + secs + 's +3.0s margen) [' + (autopilot.idx + 1) + '/' + autopilot.list.length + ']');
}

function _apAdvanceNextTrack(opts = {}) {
  _apPickNextTrack();
  _apSave();
  _apBroadcast(opts);
}

// Rotación tipo mazo completo para spots: garantiza que suenen TODOS los spots diferentes
// en orden aleatorio variado sin repetir ninguno hasta completar los 7 spots activos.
function _spotKey(s) {
  return (s && (s.id || s.url || s.name)) || '';
}

function _pickRandomCampaignSpot(pool) {
  if (!Array.isArray(pool) || !pool.length) return OFFICIAL_CAMPAIGN_SPOTS[1] || OFFICIAL_CAMPAIGN_SPOTS[0];
  if (pool.length === 1) return pool[0];

  const validKeys = new Set(pool.map(_spotKey));
  _spotBagQueue = _spotBagQueue.filter(s => validKeys.has(_spotKey(s)));

  if (!_spotBagQueue.length) {
    const reyesSpot = pool.find(s => s && s.id === 'spot_dia_reyes_2027');
    const otherSpots = pool.filter(s => s && s.id !== 'spot_dia_reyes_2027');
    let bag;
    if (reyesSpot && otherSpots.length >= 2) {
      // Intercalar Día de Reyes con los spots existentes (50%/50% de presencia durante todo el día sin repetirse seguido)
      const shOthers = _cryptoShuffle(otherSpots);
      bag = [reyesSpot, shOthers[0], reyesSpot, ...shOthers.slice(1)];
      if (_lastSpotPlayedKey && _spotKey(bag[0]) === _lastSpotPlayedKey) {
        bag.push(bag.shift());
      }
    } else {
      bag = _cryptoShuffle(pool);
      if (_lastSpotPlayedKey && bag.length > 1 && _spotKey(bag[0]) === _lastSpotPlayedKey) {
        const swapIdx = crypto.randomInt(1, bag.length);
        const tmp = bag[0];
        bag[0] = bag[swapIdx];
        bag[swapIdx] = tmp;
      }
    }
    _spotBagQueue = bag;
    console.log('[24/7 Mazo de Spots] Nuevo ciclo mezclado (' + bag.length + ' turnos):', bag.map(s => s.id || s.name).join(' → '));
  }

  const chosen = _spotBagQueue.shift();
  _lastSpotPlayedKey = _spotKey(chosen);
  return chosen;
}

const ONCE_COSTA_KAYAK_MARKER_FILE = path.join(__dirname, '.once_costa_kayak_18dic_played');
const ONE_TIME_COSTA_KAYAK_EXPIRES_AT = 1797627300000; // Ventana única de este despliegue para jamás repetirse en reinicios futuros
let _oneTimeCostaKayakPlayed = false;
const ONE_TIME_OPENING_SPOT_COSTA_KAYAK = {
  id: 'especial_costa_kayak_once',
  name: '🚣‍♂️🔥 Especial Costa Kayak — 30% de Descuento de 8 a 9 PM',
  url: '/spots/especial_costa_kayak_once.mp3?v=1',
  mime: 'audio/mpeg',
  duration: 74
};

function _consumeOneTimeCostaKayakSpot() {
  if (_oneTimeCostaKayakPlayed) return null;
  if (Date.now() > ONE_TIME_COSTA_KAYAK_EXPIRES_AT) return null;
  try {
    if (fs.existsSync(ONCE_COSTA_KAYAK_MARKER_FILE)) {
      _oneTimeCostaKayakPlayed = true;
      return null;
    }
    fs.writeFileSync(ONCE_COSTA_KAYAK_MARKER_FILE, String(Date.now()));
  } catch (_) {}
  _oneTimeCostaKayakPlayed = true;
  return ONE_TIME_OPENING_SPOT_COSTA_KAYAK;
}

function _apLaunchCommercialSpot(opts = {}) {
  const playCurrentIdxAfter = !!opts.playCurrentIdxAfter;
  const activePool = _getActiveCampaignSpotsPool(Date.now());
  if (!opts.forcedSpot && !activePool.length) {
    _apAdvanceNextTrack({ rodoOverIntro: true });
    return;
  }
  const sp = opts.forcedSpot || _pickRandomCampaignSpot(activePool);
  let b64 = sp.b64 || '';
  if (!b64 && sp.url && sp.url.startsWith('/')) {
    try {
      const cleanRelUrl = sp.url.split('?')[0];
      const pFile = path.join(__dirname, 'public', cleanRelUrl);
      if (fs.existsSync(pFile)) b64 = fs.readFileSync(pFile).toString('base64');
    } catch (_) {}
  }

  const trackToPlay = {
    type: 'spot',
    id: sp.id || '',
    spot_id: (sp.id || '').replace(/^spot_/, ''),
    isRodo: false,
    advanceAfter: true,
    bed: 'none',
    name: sp.name || '📢 Spot Oficial Terrapesca',
    url: sp.url || '',
    b64,
    mime: sp.mime || 'audio/mpeg',
    duration: sp.duration || 39
  };

  clearTimeout(autopilot.rodoIntroTimer);
  radioState.activeSpot = trackToPlay;
  radioState.activeSpotStartedAt = Date.now();
  if (playCurrentIdxAfter) {
    // Spot de apertura previo a la playlist: fijar currentTrack al spot para que clientes en SYNC escuchen primero el spot íntegro
    radioState.currentTrack = trackToPlay;
  }
  radioState.isPlaying = true;
  const clipSecs = trackToPlay.duration || 39;
  console.log(playCurrentIdxAfter ? '[24/7 Spot Apertura Playlist] 💥 AL AIRE:' : '[24/7 Spot Estelar] 💥 AL AIRE:', trackToPlay.name, '(' + clipSecs + 's)');
  broadcast({ type: 'SPOT', track: trackToPlay });
  if (streamClients.size > 0) startStreamTrack(trackToPlay);

  // Esperar duración completa del spot + 1.6s (fade-out previo + respiro limpio) para que ni el spot ni la canción entrante se corten
  const extraBuf = Number(opts.extraReconnectBufferSecs) || 0;
  const totalSpotWaitMs = Math.round((clipSecs + 1.6 + extraBuf) * 1000);
  clearTimeout(autopilot.timer);
  autopilot.trackEndsAt = Date.now() + totalSpotWaitMs;
  autopilot.timer = setTimeout(() => {
    if (!autopilot.on) return;
    radioState.activeSpot = null;
    if (playCurrentIdxAfter) {
      _songsSinceIntervention = 0;
      _nextInterventionSongsTarget = crypto.randomInt(2, 4);
      _apBroadcast();
    } else {
      _apAdvanceNextTrack();
    }
  }, totalSpotWaitMs);
}

function _apPlayInterventionThenAdvance() {
  _rodoRotationStep++;
  // Alternancia balanceada 50/50 durante todo el día:
  // ~50% Spot Oficial (Día de Reyes mezclado con Gran Sorteo CANACO 2026) entre canciones para que dé vueltas varias veces al día
  // ~50% Intervención en vivo de Rodo sobre la intro (Hora Exacta en tiempo real / Clima en vivo / Consejos de Pesca)
  const activeSpots = _getActiveCampaignSpotsPool(Date.now());
  if (!activeSpots.length || (_rodoRotationStep % 2 === 1 && crypto.randomInt(0, 100) < 85)) {
    _apAdvanceNextTrack({ rodoOverIntro: true });
    return;
  }
  _apLaunchCommercialSpot({ playCurrentIdxAfter: false });
}

function _cryptoShuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

// Calcula el segundo exacto en vivo de la canción actual usando el reloj del servidor (inmune a desfase de reloj del cliente)
function _getLivePositionSecs() {
  if (!radioState.isPlaying || !radioState.currentTrack || (radioState.currentTrack.type !== 'yt' && radioState.currentTrack.type !== 'mp3')) {
    return Number(radioState.position) || 0;
  }
  const base = Number(radioState.position) || 0;
  const elapsed = radioState.lastUpdate ? Math.max(0, (Date.now() - radioState.lastUpdate) / 1000) : 0;
  const total = base + elapsed;
  const dur = Number(radioState.currentTrack.duration) || 0;
  return dur > 5 ? Math.min(total, Math.max(0, dur - 1)) : total;
}

function _snapshotRadioState() {
  const livePos = Math.round(_getLivePositionSecs() * 100) / 100;
  return Object.assign({}, radioState, {
    position: livePos,
    livePosition: livePos,
    serverNow: Date.now()
  });
}

function startAutopilot(list, startIdx, opts = {}) {
  const srcList = (Array.isArray(list) && list.length)
    ? list
    : (Array.isArray(autopilot.list) && autopilot.list.length)
      ? autopilot.list
      : (Array.isArray(radioState.playlist) && radioState.playlist.length)
        ? radioState.playlist
        : DEFAULT_AUTOPILOT_PLAYLIST;
  let cleaned = srcList.map(_normalizePlaylistItem).filter(Boolean);
  if (!cleaned.length) return;
  // Barajar aleatoriamente y arrancar en canción aleatoria siempre que no se fuerce un índice manual
  const hasExplicitIdx = (typeof startIdx === 'number' && startIdx >= 0 && startIdx < cleaned.length);
  if (!hasExplicitIdx && cleaned.length > 1) {
    cleaned = _cryptoShuffle(cleaned);
  }
  autopilot.on = true;
  radioState.autopilotOn = true;
  autopilot.list = cleaned;
  // Al haber barajado todo el mazo con _cryptoShuffle(cleaned), cleaned[0] YA es una canción inicial 100% aleatoria
  // y arrancar en idx=0 garantiza que se reproduzcan las 100 canciones íntegras (0..N-1) antes de volver a barajar.
  autopilot.idx = hasExplicitIdx ? startIdx : 0;
  _apHistory = [autopilot.list[autopilot.idx].ytId];
  _apSave();
  console.log('[24/7 Aleatorio] playlist lista (' + autopilot.list.length + ' pistas barajadas), 1ra pista:', autopilot.list[autopilot.idx].name);
  broadcast({ type: 'AUTOPILOT', on: true });

  // Antes de reproducir la primera pista de la playlist, lanzar un spot comercial íntegro y enseguida arrancar la música desde 0:00
  const leadWithSpot = (opts && typeof opts.leadWithSpot === 'boolean') ? opts.leadWithSpot : !hasExplicitIdx;
  if (leadWithSpot) {
    _apUpdatePreview();
    _apLaunchCommercialSpot({ playCurrentIdxAfter: true });
  } else {
    _apBroadcast({ rodoOverIntro: !!opts.rodoOverIntro });
  }
}
function stopAutopilot() {
  autopilot.on = false;
  radioState.autopilotOn = false;
  radioState.activeSpot = null;
  clearTimeout(autopilot.timer); autopilot.timer = null;
  clearTimeout(autopilot.rodoIntroTimer); autopilot.rodoIntroTimer = null;
  _apSave();
  radioState.isPlaying = false;
  radioState.position = 0;
  if (currentStreamDestroy) { currentStreamDestroy(); currentStreamDestroy = null; }
  broadcast({ type: 'AUTOPILOT', on: false, serverVer: SERVER_VERSION });
  broadcast({ type: 'PAUSE', position: 0 });
  broadcast({ type: 'SYNC', state: _snapshotRadioState(), serverVer: SERVER_VERSION });
  console.log('[24/7] detenido');
}
function autopilotAdvance(dir) {
  if (!autopilot.on || !autopilot.list.length) return;
  const isInOpeningSpot = !!(radioState.activeSpot && radioState.currentTrack && radioState.currentTrack.type === 'spot');
  if (dir === 'prev') {
    autopilot.idx = (autopilot.idx - 1 + autopilot.list.length) % autopilot.list.length;
  } else if (!isInOpeningSpot) {
    _apPickNextTrack();
  }
  _apBroadcast();
}

// ---- OYENTES Y SUCURSALES EN VIVO (IP real Cloudflare + Direcciones Oficiales Terrapesca) ----
const _geoCache = new Map(); // ip -> {city,region,country,lat,lon,isp}
const LISTENER_ROLES = ['listener', 'sucursal', 'tienda', 'tv'];
const CONTROLLER_ROLES = ['studio', 'panel'];

const OFFICIAL_BRANCHES = [
  {
    id: 'mochis',
    name: 'Los Mochis (Matriz)',
    shortName: 'Los Mochis',
    code: 'LM',
    address: 'Niños Héroes 775, Col. Bienestar, Los Mochis, Sin.',
    lat: 25.7905,
    lon: -108.9936
  },
  {
    id: 'culiacan',
    name: 'Sucursal Culiacán',
    shortName: 'Culiacán',
    code: 'CLN',
    address: 'Blvd. Emiliano Zapata 2400, Lomas del Blvd., Culiacán, Sin.',
    lat: 24.7931,
    lon: -107.4194
  },
  {
    id: 'mazatlan',
    name: 'Sucursal Mazatlán',
    shortName: 'Mazatlán',
    code: 'MZT',
    address: 'Av. Rafael Buelna 327, Lomas de Mazatlán, Mazatlán, Sin.',
    lat: 23.2429,
    lon: -106.4452
  }
];

const BRANCH_IPS_FILE = path.join(__dirname, '.branch_ips.json');
const BRANCH_LAST_SEEN_FILE = path.join(__dirname, '.branch_last_seen.json');
let _branchIpMap = {};
let _branchLastSeen = {};
try {
  if (fs.existsSync(BRANCH_IPS_FILE)) {
    _branchIpMap = JSON.parse(fs.readFileSync(BRANCH_IPS_FILE, 'utf8')) || {};
  }
} catch (_) { _branchIpMap = {}; }
try {
  if (fs.existsSync(BRANCH_LAST_SEEN_FILE)) {
    _branchLastSeen = JSON.parse(fs.readFileSync(BRANCH_LAST_SEEN_FILE, 'utf8')) || {};
  }
} catch (_) { _branchLastSeen = {}; }

function _normalizeBranchId(raw) {
  const s = String(raw || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim();
  if (!s || s === 'auto' || s === 'none') return '';
  if (s.includes('mochis') || s.includes('matriz') || s.includes('ahome') || s === 'lm') return 'mochis';
  if (s.includes('culiacan') || s.includes('zapata') || s === 'cln') return 'culiacan';
  if (s.includes('mazatlan') || s.includes('buelna') || s === 'mzt') return 'mazatlan';
  return '';
}

function _setBranchIpPin(ip, rawBranch) {
  const cleanIp = String(ip || '').trim();
  if (!cleanIp || _isPrivateIP(cleanIp)) return false;
  const bid = _normalizeBranchId(rawBranch);
  if (bid) {
    _branchIpMap[cleanIp] = bid;
  } else {
    delete _branchIpMap[cleanIp];
  }
  try { fs.writeFileSync(BRANCH_IPS_FILE, JSON.stringify(_branchIpMap, null, 2)); } catch (_) {}
  return true;
}

function _recordBranchSeen(branchId, ip, role) {
  if (!branchId) return;
  _branchLastSeen[branchId] = { ts: Date.now(), ip: ip || '', role: role || '' };
  try { fs.writeFileSync(BRANCH_LAST_SEEN_FILE, JSON.stringify(_branchLastSeen, null, 2)); } catch (_) {}
}

function _haversineKm(lat1, lon1, lat2, lon2) {
  if ([lat1, lon1, lat2, lon2].some(v => typeof v !== 'number' || !isFinite(v))) return Infinity;
  const toRad = d => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function _isPrivateIP(ip) {
  return !ip || ip === '::1' || ip.startsWith('127.') || ip.startsWith('10.') ||
    ip.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function _clientIP(req) {
  const cfIp = String(req.headers['cf-connecting-ip'] || req.headers['true-client-ip'] || '').trim();
  if (cfIp) return cfIp.replace(/^::ffff:/, '');
  const realIp = String(req.headers['x-real-ip'] || '').trim();
  if (realIp && !_isPrivateIP(realIp)) return realIp.replace(/^::ffff:/, '');
  const xfList = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(s => s.trim().replace(/^::ffff:/, ''))
    .filter(Boolean);
  const firstPublic = xfList.find(ip => !_isPrivateIP(ip));
  if (firstPublic) return firstPublic;
  if (xfList[0]) return xfList[0];
  return String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}

function _decodeHeaderText(val) {
  const raw = String(val || '').trim();
  if (!raw) return '';
  try { return decodeURIComponent(escape(raw)); } catch (_) { return raw; }
}

function _cfGeoFromHeaders(req) {
  const city = _decodeHeaderText(req.headers['cf-ipcity']);
  const region = _decodeHeaderText(req.headers['cf-region']);
  const countryCode = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
  const lat = parseFloat(req.headers['cf-iplatitude']);
  const lon = parseFloat(req.headers['cf-iplongitude']);
  if (!city && !countryCode && !isFinite(lat)) return null;
  const country = countryCode === 'MX' ? 'Mexico' : (countryCode === 'US' ? 'United States' : countryCode);
  return {
    city,
    region,
    country,
    lat: isFinite(lat) ? lat : null,
    lon: isFinite(lon) ? lon : null,
    isp: ''
  };
}

function _geoLookup(ip, fallbackGeo, cb) {
  if (typeof fallbackGeo === 'function') { cb = fallbackGeo; fallbackGeo = null; }
  if (_isPrivateIP(ip)) { cb(fallbackGeo || null); return; }
  if (_geoCache.has(ip)) { cb(_geoCache.get(ip)); return; }
  const r = https.request({ hostname: 'ipwho.is', path: '/' + encodeURIComponent(ip), method: 'GET', headers: { 'User-Agent': 'terrapesca-radio' } }, (res) => {
    let raw = ''; res.on('data', c => raw += c); res.on('end', () => {
      try {
        const d = JSON.parse(raw);
        if (d && d.success) {
          const isp = (d.connection && (d.connection.isp || d.connection.org)) || '';
          const g = {
            city: d.city || (fallbackGeo && fallbackGeo.city) || '',
            region: d.region || (fallbackGeo && fallbackGeo.region) || '',
            country: d.country || (fallbackGeo && fallbackGeo.country) || '',
            lat: isFinite(d.latitude) ? d.latitude : (fallbackGeo ? fallbackGeo.lat : null),
            lon: isFinite(d.longitude) ? d.longitude : (fallbackGeo ? fallbackGeo.lon : null),
            isp
          };
          _geoCache.set(ip, g);
          cb(g);
          return;
        }
      } catch (_) {}
      if (fallbackGeo) _geoCache.set(ip, fallbackGeo);
      cb(fallbackGeo || null);
    });
  });
  r.on('error', () => cb(fallbackGeo || null));
  r.setTimeout(6000, () => { r.destroy(); cb(fallbackGeo || null); });
  r.end();
}

function _resolveListenerBranch(c) {
  // 1. Etiqueta explícita (?sucursal=culiacan|mazatlan|mochis o selector en /sucursal)
  if (c._explicitBranch) {
    return { branchId: c._explicitBranch, confirmed: true, matchSource: 'tag', distanceKm: 0 };
  }
  // 2. IP pública fijada manualmente a la sucursal desde /studio
  const pinned = c._ip && _branchIpMap[c._ip];
  if (pinned) {
    return { branchId: pinned, confirmed: true, matchSource: 'ip_pin', distanceKm: 0 };
  }
  // 3. Coordenadas GPS exactas del navegador (< 10 km de la dirección física de la sucursal)
  if (typeof c._gpsLat === 'number' && typeof c._gpsLon === 'number') {
    let best = null;
    for (const b of OFFICIAL_BRANCHES) {
      const dist = _haversineKm(c._gpsLat, c._gpsLon, b.lat, b.lon);
      if (dist <= 10 && (!best || dist < best.dist)) best = { id: b.id, dist };
    }
    if (best) {
      return { branchId: best.id, confirmed: true, matchSource: 'gps', distanceKm: Math.round(best.dist * 10) / 10 };
    }
  }
  // 4. Coincidencia aproximada por GeoIP / ciudad del proveedor de internet (no confirmada)
  const g = c._geo;
  if (g) {
    const byCity = _normalizeBranchId(g.city);
    if (byCity) {
      return { branchId: byCity, confirmed: false, matchSource: 'geoip', distanceKm: null };
    }
    if (typeof g.lat === 'number' && typeof g.lon === 'number') {
      let best = null;
      for (const b of OFFICIAL_BRANCHES) {
        const dist = _haversineKm(g.lat, g.lon, b.lat, b.lon);
        if (dist <= 35 && (!best || dist < best.dist)) best = { id: b.id, dist };
      }
      if (best) {
        return { branchId: best.id, confirmed: false, matchSource: 'geoip', distanceKm: Math.round(best.dist) };
      }
    }
  }
  return { branchId: '', confirmed: false, matchSource: '', distanceKm: null };
}

let _wsClientSeq = 1;
function collectListeners() {
  const items = [];
  let total = 0;
  const branchBuckets = {};
  OFFICIAL_BRANCHES.forEach(b => {
    branchBuckets[b.id] = {
      id: b.id,
      name: b.name,
      shortName: b.shortName,
      code: b.code,
      address: b.address,
      lat: b.lat,
      lon: b.lon,
      status: 'offline', // 'online' | 'unconfirmed' | 'offline'
      online: false,
      confirmedCount: 0,
      unconfirmedCount: 0,
      count: 0,
      devices: [],
      pinnedIps: Object.keys(_branchIpMap).filter(ip => _branchIpMap[ip] === b.id),
      lastSeen: _branchLastSeen[b.id] || null,
      tvUrl: '/tv?sucursal=' + b.id
    };
  });

  wss.clients.forEach(c => {
    if (c.readyState !== 1 || !LISTENER_ROLES.includes(c._role)) return;
    total++;
    const g = c._geo;
    const match = _resolveListenerBranch(c);
    if (match.confirmed && match.branchId) {
      _recordBranchSeen(match.branchId, c._ip, c._role);
    }
    const item = {
      cid: c._cid || 0,
      role: c._role,
      ip: c._ip || '',
      pinnedBranch: (c._ip && _branchIpMap[c._ip]) || '',
      explicitBranch: c._explicitBranch || '',
      isp: (g && g.isp) || '',
      city: (g && g.city) || '',
      region: (g && g.region) || '',
      country: (g && g.country) || '',
      lat: (typeof c._gpsLat === 'number') ? c._gpsLat : (g ? g.lat : null),
      lon: (typeof c._gpsLon === 'number') ? c._gpsLon : (g ? g.lon : null),
      branchId: match.branchId,
      confirmed: match.confirmed,
      matchSource: match.matchSource,
      connectedAt: c._connectedAt || Date.now()
    };
    items.push(item);

    if (match.branchId && branchBuckets[match.branchId]) {
      const bk = branchBuckets[match.branchId];
      bk.count++;
      if (match.confirmed) bk.confirmedCount++;
      else bk.unconfirmedCount++;
      bk.devices.push({
        cid: item.cid,
        role: item.role,
        ip: item.ip,
        isp: item.isp,
        city: item.city,
        confirmed: item.confirmed,
        matchSource: item.matchSource,
        connectedAt: item.connectedAt
      });
    }
  });

  const branches = OFFICIAL_BRANCHES.map(b => {
    const bk = branchBuckets[b.id];
    bk.lastSeen = _branchLastSeen[b.id] || bk.lastSeen || null;
    if (bk.confirmedCount > 0) {
      bk.status = 'online';
      bk.online = true;
    } else if (bk.unconfirmedCount > 0) {
      bk.status = 'unconfirmed';
      bk.online = false;
    } else {
      bk.status = 'offline';
      bk.online = false;
    }
    return bk;
  });

  return { total, items, branches, serverNow: Date.now() };
}

function broadcastListeners() {
  const data = JSON.stringify(Object.assign({ type: 'LISTENERS' }, collectListeners()));
  wss.clients.forEach(c => { if (c.readyState === 1 && CONTROLLER_ROLES.includes(c._role)) { try { c.send(data); } catch (_) {} } });
}

wss.on('connection', (ws, req) => {
  console.log('Cliente conectado. Total:', wss.clients.size);
  ws.isAlive = true;
  ws._cid = _wsClientSeq++;
  ws._connectedAt = Date.now();
  ws._ip = _clientIP(req);
  ws._cfGeo = _cfGeoFromHeaders(req);
  if (ws._cfGeo) ws._geo = ws._cfGeo;
  ws._isAuthed = isAuthed(req);
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    const qb = _normalizeBranchId(u.searchParams.get('sucursal') || u.searchParams.get('branch') || '');
    if (qb) ws._explicitBranch = qb;
  } catch (_) {}
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({ type: 'SYNC', state: _snapshotRadioState(), serverVer: SERVER_VERSION }));
  if (radioState.jingleB64) ws.send(JSON.stringify({ type: 'JINGLE_SET', b64: radioState.jingleB64 }));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      switch (msg.type) {
        case 'REQUEST_SYNC':
          try { ws.send(JSON.stringify({ type: 'SYNC', state: _snapshotRadioState(), serverVer: SERVER_VERSION })); } catch (_) {}
          break;
        case 'HELLO': {
          // El cliente se identifica (listener/sucursal/tienda/tv/studio/panel).
          const reqRole = String(msg.role || '').slice(0, 20);
          if (CONTROLLER_ROLES.includes(reqRole) && !ws._isAuthed) {
            console.warn(`[ws] Rol '${reqRole}' rechazado (requiere login) para IP ${ws._ip}`);
            ws._role = 'listener';
            try { ws.send(JSON.stringify({ type: 'AUTH_REQUIRED' })); } catch (_) {}
          } else {
            ws._role = reqRole || 'listener';
          }
          const msgBranch = _normalizeBranchId(msg.branch || msg.sucursal || '');
          if (msgBranch) ws._explicitBranch = msgBranch;
          if (typeof msg.gpsLat === 'number' && isFinite(msg.gpsLat) && typeof msg.gpsLon === 'number' && isFinite(msg.gpsLon)) {
            ws._gpsLat = msg.gpsLat;
            ws._gpsLon = msg.gpsLon;
          }
          if (LISTENER_ROLES.includes(ws._role) && !ws._geoDone) {
            ws._geoDone = true;
            _geoLookup(ws._ip, ws._cfGeo, (g) => { if (g) ws._geo = g; broadcastListeners(); });
          }
          broadcastListeners();
          break;
        }
        case 'ASSIGN_BRANCH_IP': {
          if (!ws._isAuthed && !CONTROLLER_ROLES.includes(ws._role)) {
            try { ws.send(JSON.stringify({ type: 'AUTH_REQUIRED' })); } catch (_) {}
            break;
          }
          _setBranchIpPin(msg.ip, msg.branchId);
          broadcastListeners();
          break;
        }
        case 'PLAY':
          // Un PLAY manual (cabina en vivo) tiene prioridad sobre la Radio 24/7.
          if (autopilot.on) stopAutopilot();
          radioState.isPlaying = true;
          radioState.currentTrack = msg.track;
          radioState.position = msg.position || 0;
          radioState.lastUpdate = Date.now();
          broadcast({ type: 'PLAY', track: msg.track, position: radioState.position }, ws);
          // Trigger server-side stream for mobile clients
          if (streamClients.size > 0) startStreamTrack(msg.track);
          break;
        case 'PAUSE':
          radioState.isPlaying = false;
          radioState.position = msg.position || 0;
          if (currentStreamDestroy) { currentStreamDestroy(); currentStreamDestroy = null; }
          broadcast({ type: 'PAUSE', position: radioState.position }, ws);
          break;
        case 'RESUME':
          radioState.isPlaying = true;
          radioState.position = msg.position || 0;
          radioState.lastUpdate = Date.now();
          broadcast({ type: 'RESUME', position: radioState.position }, ws);
          if (streamClients.size > 0 && radioState.currentTrack) startStreamTrack(radioState.currentTrack);
          break;
        case 'VOLUME':
          radioState.volume = msg.volume;
          broadcast({ type: 'VOLUME', volume: msg.volume }, ws);
          break;
        case 'PLAYLIST_UPDATE': {
          const list = Array.isArray(msg.playlist) ? msg.playlist : [];
          if (list.length <= 2 && !msg.allowSingle && Array.isArray(autopilot.list) && autopilot.list.length >= 10) {
            console.warn(`[WS] Ignorada playlist truncada (${list.length} pistas) — reenviando playlist completa (${autopilot.list.length}) al cliente`);
            try { ws.send(JSON.stringify({ type: 'PLAYLIST_UPDATE', playlist: (radioState.playlist && radioState.playlist.length >= 10) ? radioState.playlist : autopilot.list })); } catch (_) {}
            break;
          }
          if (list.length) {
            radioState.playlist = list;
            try { fs.writeFileSync(PL_FILE, JSON.stringify(list)); } catch (_) {}
            const valid = list.map(_normalizePlaylistItem).filter(Boolean);
            if (valid.length) {
              autopilot.list = valid;
              _apHistory = [];
              if (autopilot.idx >= valid.length) autopilot.idx = 0;
              _apSave();
              _apUpdatePreview();
              console.log(`[WS] Playlist de cabina recibida y sincronizada (${valid.length} canciones) — baraja aleatoria lista`);
            }
            broadcast({ type: 'PLAYLIST_UPDATE', playlist: list }, ws);
          }
          break;
        }
        case 'SPOTS_UPDATE': {
          const list = _ensureOfficialSpots(_purgeBuenFinSpots(Array.isArray(msg.spots) ? msg.spots : []));
          customSpots = list;
          _spotBagQueue = [];
          const spFile = path.join(__dirname, '.spots_custom.json');
          try { fs.writeFileSync(spFile, JSON.stringify(list, null, 2)); } catch (_) {}
          console.log(`[WS] Biblioteca de spots sincronizada (${list.length} spots activos)`);
          broadcast({ type: 'SPOTS_LIBRARY_UPDATE', spots: list }, ws);
          break;
        }
        case 'SPOT': {
          // Ignorar cualquier spot rezagado del Buen Fin
          if (msg.track && msg.track.spot_id && /^spot_(gorras|shadrap|vanford|kayak|maja|hieleras)/i.test(msg.track.spot_id)) {
            console.log('[WS] Spot de Buen Fin bloqueado:', msg.track.spot_id);
            break;
          }
          // NO sobrescribir currentTrack si hay una canción YouTube activa, para que la misma canción continúe sin brincar
          const spTrack = Object.assign({ type: 'spot' }, msg.track || {});
          const isRodoManual = spTrack.isRodo === false
            ? false
            : !!(spTrack.isRodo || (spTrack.url && spTrack.url.startsWith('/rodo/')) || (!(spTrack.url && spTrack.url.startsWith('/spots/')) && spTrack.name && /rodo|locutor|hora|clima|consejo/i.test(spTrack.name)));
          spTrack.isRodo = isRodoManual;
          spTrack.advanceAfter = false;
          radioState.activeSpot = spTrack;
          radioState.activeSpotStartedAt = Date.now();
          if (!radioState.currentTrack || radioState.currentTrack.type !== 'yt') {
            radioState.isPlaying = true;
          }
          // Si Radio 24/7 está activa y se lanza un Spot comercial manual (que pausa la canción en TV/Listen),
          // extender el reloj del 24/7 por la duración REAL completa del spot (hasta 300s) para que jamás desfase ni trunque la música.
          const spSecs = Math.max(8, Math.min(300, Number(spTrack.duration) || 35));
          if (autopilot.on && !isRodoManual) {
            const extraMs = (spSecs + 3) * 1000;
            const remMs = Math.max(8000, (autopilot.trackEndsAt || (Date.now() + 30000)) - Date.now()) + extraMs;
            radioState.lastUpdate = (radioState.lastUpdate || Date.now()) + extraMs;
            _scheduleAutopilotTrackEnd(remMs);
          }
          setTimeout(() => {
            if (radioState.activeSpot === spTrack) radioState.activeSpot = null;
          }, (spSecs + 2) * 1000);
          broadcast({ type: 'SPOT', track: spTrack }, ws);
          if (streamClients.size > 0 && !isRodoManual) startStreamTrack(spTrack);
          break;
        }
        case 'JINGLE_SET':
          if (typeof msg.b64 === 'string' && msg.b64.length > MAX_JINGLE_B64) {
            console.warn('[ws] JINGLE_SET rechazado: demasiado grande (', msg.b64.length, 'bytes )');
            break;
          }
          radioState.jingleB64 = msg.b64;
          broadcast({ type: 'JINGLE_SET', b64: msg.b64 }, ws);
          break;
        case 'MIC_ONAIR':
          radioState.micOnAir = msg.active || false;
          broadcast({ type: 'MIC_ONAIR', active: radioState.micOnAir }, ws);
          break;
        case 'MIC_SPOT':
          broadcast({ type: 'MIC_SPOT', b64: msg.b64, nombre: msg.nombre }, ws);
          break;
        case 'NEXT_TRACK':
        case 'PREV_TRACK':
          // En modo 24/7 el servidor avanza la playlist; si no, se reenvía al studio.
          if (autopilot.on) autopilotAdvance(msg.type === 'PREV_TRACK' ? 'prev' : 'next');
          else broadcast({ type: msg.type }, ws);
          break;
        case 'TRACK_DURATION': {
          // Si el reproductor YouTube real del oyente reporta una duración mayor que el metadato, extender el reloj del 24/7 para JAMÁS cortar la canción antes de terminar
          const repId = String(msg.ytId || '').trim();
          const repDur = Math.ceil(Number(msg.duration) || 0);
          if (repId && repDur >= 45 && repDur <= 900) {
            const item = Array.isArray(autopilot.list) && autopilot.list.find(x => x && x.ytId === repId);
            if (item && repDur > (item.duration || 0)) {
              item.duration = repDur;
            }
            if (autopilot.on && !radioState.activeSpot && radioState.currentTrack && radioState.currentTrack.ytId === repId && repDur > (radioState.currentTrack.duration || 0)) {
              radioState.currentTrack.duration = repDur;
              const elapsedMs = Date.now() - (radioState.lastUpdate || Date.now());
              const targetTotalMs = Math.round((repDur + 3.5) * 1000);
              const remainingMs = Math.max(1500, targetTotalMs - elapsedMs);
              if (Date.now() + remainingMs > (autopilot.trackEndsAt || 0) + 800) {
                console.log(`[24/7 Anti-Corte] Extendiendo duración real de "${radioState.currentTrack.name}" a ${repDur}s (+${Math.round(remainingMs / 1000)}s restantes)`);
                _scheduleAutopilotTrackEnd(remainingMs);
              }
            }
          }
          break;
        }
        case 'VIDEO_ERROR': {
          const badId = String(msg.ytId || '').trim();
          if (badId) _handleReportedVideoError(badId, msg.name || '', msg.artist || '');
          break;
        }
        case 'AUTOPILOT_START':
          if (!ws._isAuthed) {
            console.warn(`[ws] AUTOPILOT_START no autorizado desde ${ws._ip}`);
            try { ws.send(JSON.stringify({ type: 'AUTH_REQUIRED' })); } catch (_) {}
            break;
          }
          // La cabina entrega su playlist (con duraciones) y el servidor toma el control 24/7.
          if (Array.isArray(msg.playlist) && msg.playlist.length > 2) {
            radioState.playlist = msg.playlist;
            try { fs.writeFileSync(PL_FILE, JSON.stringify(msg.playlist)); } catch (_) {}
            startAutopilot(msg.playlist, msg.startIdx);
          } else if (Array.isArray(radioState.playlist) && radioState.playlist.length > 2) {
            startAutopilot(radioState.playlist);
          } else {
            startAutopilot(msg.playlist, msg.startIdx);
          }
          break;
        case 'AUTOPILOT_STOP':
          if (!ws._isAuthed) {
            console.warn(`[ws] AUTOPILOT_STOP no autorizado desde ${ws._ip}`);
            try { ws.send(JSON.stringify({ type: 'AUTH_REQUIRED' })); } catch (_) {}
            break;
          }
          stopAutopilot();
          radioState.isPlaying = false;
          broadcast({ type: 'PAUSE', position: 0 });
          break;
        case 'QUEUE_PREVIEW':
          // Próximas canciones (Fase 4) — se guarda para el SYNC de clientes nuevos.
          radioState.queuePreview = Array.isArray(msg.items) ? msg.items.slice(0, 5) : [];
          broadcast({ type: 'QUEUE_PREVIEW', items: radioState.queuePreview }, ws);
          break;
      }
    } catch (e) {
      console.error('Error:', e.message);
    }
  });

  ws.on('error', () => { try { ws.terminate(); } catch(_) {} });

  ws.on('close', () => {
    console.log('Cliente desconectado. Total:', wss.clients.size);
    if (LISTENER_ROLES.includes(ws._role)) broadcastListeners();
  });
});

// ---- AUTO-CURACIÓN DE CANCIONES NO REPRODUCIBLES (Error 101 / 150 / Video borrado) ----
const _videoErrorCooldown = new Map(); // ytId -> ts
async function _healSingleTrackInLists(badId, fallbackName, fallbackArtist) {
  const existing = (autopilot.list || []).find(t => t.ytId === badId)
    || (radioState.playlist || []).find(t => t.ytId === badId);
  const name = (existing && (existing.name || existing.title)) || fallbackName || '';
  const artist = (existing && (existing.artist || existing.channelTitle)) || fallbackArtist || '';
  let replacement = null;
  if (name) {
    try {
      const items = await searchEmbeddableYouTube(`${name} ${artist}`.trim(), new Set([badId]));
      if (items && items[0]) {
        replacement = {
          ytId: items[0].ytId,
          name: name,
          artist: artist || items[0].channel || '',
          duration: items[0].duration || 210
        };
      }
    } catch (_) {}
  }

  let changed = false;
  // JAMÁS eliminar pistas cuando replacement es null (en IPs cloud YouTube puede limitar búsquedas sin que el video esté caído).
  // Solo sustituir cuando exista un reemplazo verificado; si no hay reemplazo, conservar la lista íntegra.
  if (replacement && Array.isArray(autopilot.list) && autopilot.list.length) {
    autopilot.list = autopilot.list.map(t => {
      if (t.ytId === badId) { changed = true; return replacement; }
      return t;
    });
    if (autopilot.idx >= autopilot.list.length) autopilot.idx = 0;
  }

  if (replacement && Array.isArray(radioState.playlist) && radioState.playlist.length) {
    radioState.playlist = radioState.playlist.map(t => (t && t.ytId === badId) ? Object.assign({}, t, replacement) : t);
    try { fs.writeFileSync(PL_FILE, JSON.stringify(radioState.playlist)); } catch (_) {}
  }

  if (changed) {
    _apSave();
    console.log(`[AutoHeal] Reemplazado video bloqueado ${badId} → ${replacement.ytId} (${name})`);
  }
  return replacement;
}

async function _handleReportedVideoError(badId, name, artist) {
  const now = Date.now();
  const last = _videoErrorCooldown.get(badId) || 0;
  if (now - last < 8000) return;
  _videoErrorCooldown.set(badId, now);

  const isCurrent = !!(radioState.currentTrack && radioState.currentTrack.ytId === badId);
  const replacement = await _healSingleTrackInLists(badId, name, artist);

  if (autopilot.on && isCurrent) {
    if (replacement) {
      const idx = autopilot.list.findIndex(t => t.ytId === replacement.ytId);
      if (idx >= 0) autopilot.idx = idx;
      _apBroadcast();
    } else {
      _apAdvanceNextTrack();
    }
  } else if (replacement) {
    broadcast({ type: 'TRACK_HEALED', oldYtId: badId, track: replacement });
  }
}

async function _sanitizePlaylistInBackground() {
  try {
    const listSnapshot = Array.isArray(autopilot.list) ? autopilot.list.slice() : [];
    if (!listSnapshot.length) return;
    let healedCount = 0;
    for (let i = 0; i < listSnapshot.length; i += 10) {
      const batch = listSnapshot.slice(i, i + 10);
      const checks = await Promise.all(batch.map(t => verifyEmbedPlayable(t.ytId).then(v => ({ t, v }))));
      for (const { t, v } of checks) {
        if (!v.ok) {
          await _healSingleTrackInLists(t.ytId, t.name, t.artist);
          healedCount++;
        } else if (v.duration > 30 && (!t.duration || t.duration === 210)) {
          // Aprovechar duración exacta obtenida sin gastar cuota API
          const target = autopilot.list.find(x => x.ytId === t.ytId);
          if (target) target.duration = v.duration;
        }
      }
    }
    if (healedCount > 0) {
      _apSave();
      if (Array.isArray(radioState.playlist) && radioState.playlist.length) {
        broadcast({ type: 'PLAYLIST_UPDATE', playlist: radioState.playlist });
      }
      console.log(`[AutoHeal Startup] Auditoría completada: ${healedCount} canciones reparadas automáticamente.`);
    } else {
      _apSave();
      console.log(`[AutoHeal Startup] Auditoría completada: ${listSnapshot.length} canciones 100% verificadas para web embed.`);
    }
  } catch (e) {
    console.warn('[AutoHeal Startup] Error no crítico:', e && e.message);
  }
}

// Heartbeat: every 30s ping all clients; any that didn't answer the previous
// ping (dead/zombie sockets) get terminated so wss.clients can't grow forever.
const _wsHeartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) { try { ws.terminate(); } catch(_) {} return; }
    ws.isAlive = false;
    try { ws.ping(); } catch(_) {}
  });
}, 30000);

// ── GUARDIÁN ANTI-SILENCIO 24/7 (ejecuta cada 5s en el servidor) ──
// Garantiza que el piloto automático 24/7 jamás quede detenido, vencido o con un spot colgado.
let _offAirWithoutStudioTicks = 0;
const _apGuardianInterval = setInterval(() => {
  try {
    const now = Date.now();
    // 1. Limpiar cualquier activeSpot que haya excedido su duración máxima + margen
    if (radioState.activeSpot) {
      const startedAt = radioState.activeSpotStartedAt || now;
      const maxSpotMs = ((Number(radioState.activeSpot.duration) || 45) + 12) * 1000;
      if (now - startedAt > maxSpotMs) {
        console.warn('[Guardián 24/7] Limpiando activeSpot expirado:', radioState.activeSpot.name);
        radioState.activeSpot = null;
      }
    }

    if (autopilot.on) {
      _offAirWithoutStudioTicks = 0;
      // 2. Si autopilot está encendido pero isPlaying cayó a false o no hay pista, reactivar de inmediato
      if (!radioState.isPlaying || !radioState.currentTrack) {
        console.warn('[Guardián 24/7] Detectado estado pausado dentro de 24/7 — reactivando reproducción');
        _apBroadcast();
        return;
      }
      // 3. Si el temporizador de avance se retrasó más de 6s respecto a trackEndsAt, avanzar automáticamente
      if (autopilot.trackEndsAt > 0 && now > autopilot.trackEndsAt + 6000) {
        console.warn('[Guardián 24/7] Temporizador vencido detectado (+6s) — avanzando a siguiente pista');
        radioState.activeSpot = null;
        _apAdvanceNextTrack();
        return;
      }
    } else if (!radioState.isPlaying) {
      // 4. Si alguien o algo dejó la radio apagada y NO hay ninguna cabina autenticada conectada, auto-rescatar 24/7 en 15s
      let hasActiveController = false;
      wss.clients.forEach(c => {
        if (c.readyState === 1 && c._isAuthed && CONTROLLER_ROLES.includes(c._role)) {
          hasActiveController = true;
        }
      });
      if (!hasActiveController) {
        _offAirWithoutStudioTicks++;
        if (_offAirWithoutStudioTicks >= 3) {
          _offAirWithoutStudioTicks = 0;
          console.warn('[Guardián 24/7] Radio fuera del aire sin cabina activa — auto-reactivando Radio 24/7');
          const rescueList = (Array.isArray(radioState.playlist) && radioState.playlist.length)
            ? radioState.playlist
            : DEFAULT_AUTOPILOT_PLAYLIST;
          startAutopilot(rescueList, undefined, { leadWithSpot: false });
        }
      } else {
        _offAirWithoutStudioTicks = 0;
      }
    } else {
      _offAirWithoutStudioTicks = 0;
    }
  } catch (e) {
    console.warn('[Guardián 24/7] Error no crítico:', e && e.message);
  }
}, 5000);

// ── PROGRAMADOR DE INTERVENCIONES POR HORA EXACTA (SINALOA UTC-7 · VENTA NOCTURNA 18 DIC 2026) ──
const TIMED_VN18_FIRED_FILE = path.join(__dirname, '.timed_vn18_fired.json');
const TIMED_VN18_INTERVENTIONS = [
  {
    id: 'vn18_1700_5pm_oficial',
    displayTime: '5:00 PM',
    fireAtMs: 1797638400000, // 2026-12-18 17:00:00 America/Mazatlan
    file: 'vn18_1700_5pm_oficial.mp3',
    url: '/spots/vn18_1700_5pm_oficial.mp3?v=1',
    name: '🎙️🔥 5:00 PM — Arranca Gran Venta Nocturna Terrapesca 2026 y Estreno Zona Outlet',
    duration: 105
  },
  {
    id: 'vn18_1720_pino_carretes',
    displayTime: '5:20 PM',
    fireAtMs: 1797639600000, // 2026-12-18 17:20:00 America/Mazatlan
    file: 'vn18_1720_pino_carretes.mp3',
    url: '/spots/vn18_1720_pino_carretes.mp3?v=1',
    name: '🎣🎄 5:20 PM — Pino de Carretes 4000 (Okuma · Marine · Shimano a $550)',
    duration: 30
  },
  {
    id: 'vn18_1730_entrevista_1',
    displayTime: '5:30 PM',
    fireAtMs: 1797640200000, // 2026-12-18 17:30:00 America/Mazatlan
    file: 'vn18_1730_entrevista_1.mp3',
    url: '/spots/vn18_1730_entrevista_1.mp3?v=1',
    name: '🎙️🎣 5:30 PM — Recomendaciones en Piso: Combos 20%, Costa Tackle 30% y Zapatos 2x1',
    duration: 50
  },
  {
    id: 'vn18_1800_6pm_interaccion',
    displayTime: '6:00 PM',
    fireAtMs: 1797642000000, // 2026-12-18 18:00:00 America/Mazatlan
    file: 'vn18_1800_6pm_interaccion.mp3',
    url: '/spots/vn18_1800_6pm_interaccion.mp3?v=1',
    name: '🎉🛒 6:00 PM — 1ra Hora Venta Nocturna (Los Mochis · Culiacán · Mazatlán)',
    duration: 37
  },
  {
    id: 'vn18_1830_entrevista_2',
    displayTime: '6:30 PM',
    fireAtMs: 1797643800000, // 2026-12-18 18:30:00 America/Mazatlan
    file: 'vn18_1830_entrevista_2.mp3',
    url: '/spots/vn18_1830_entrevista_2.mp3?v=1',
    name: '🚣‍♂️🎙️ 6:30 PM — Guía de Modelos Costa Kayak rumbo a la Hora Estelar (30% OFF)',
    duration: 63
  },
  {
    id: 'vn18_1900_7pm_interaccion',
    displayTime: '7:00 PM',
    fireAtMs: 1797645600000, // 2026-12-18 19:00:00 America/Mazatlan
    file: 'vn18_1900_7pm_interaccion.mp3',
    url: '/spots/vn18_1900_7pm_interaccion.mp3?v=1',
    name: '🔥🕖 7:00 PM — ¡Sigue la Venta Nocturna! Ropa, Lentes, Hieleras, Victorinox y Zapatos 2x1',
    duration: 24
  },
  {
    id: 'vn18_1930_aviso_hora_estelar',
    displayTime: '7:30 PM',
    fireAtMs: 1797647400000, // 2026-12-18 19:30:00 America/Mazatlan
    file: 'vn18_1930_aviso_hora_estelar.mp3',
    url: '/spots/vn18_1930_aviso_hora_estelar.mp3?v=1',
    name: '⏰🚣‍♂️ 7:30 PM — ¡Faltan 30 Minutos para la Hora Estelar Costa Kayak (30% OFF)!',
    duration: 37
  },
  {
    id: 'vn18_2000_arranca_hora_estelar',
    displayTime: '8:00 PM',
    fireAtMs: 1797649200000, // 2026-12-18 20:00:00 America/Mazatlan
    file: 'vn18_2000_arranca_hora_estelar.mp3',
    url: '/spots/vn18_2000_arranca_hora_estelar.mp3?v=1',
    name: '🚨🚣‍♂️ 8:00 PM — ¡ARRANCA LA HORA ESTELAR! 30% en Costa Kayaks (8 a 9 PM)',
    duration: 27
  }
];

const _firedTimedInterventions = new Set();
try {
  if (fs.existsSync(TIMED_VN18_FIRED_FILE)) {
    const arr = JSON.parse(fs.readFileSync(TIMED_VN18_FIRED_FILE, 'utf8'));
    if (Array.isArray(arr)) arr.forEach(x => _firedTimedInterventions.add(String(x)));
  }
} catch (_) {}

function _saveFiredTimedInterventions() {
  try {
    fs.writeFileSync(TIMED_VN18_FIRED_FILE, JSON.stringify([..._firedTimedInterventions]));
  } catch (_) {}
}

function _isTimedInterventionImminent(nowMs) {
  const now = nowMs || Date.now();
  if (radioState.activeSpot && radioState.activeSpot.isTimedOfficial) return true;
  for (const it of TIMED_VN18_INTERVENTIONS) {
    if (_firedTimedInterventions.has(it.id)) continue;
    const diff = it.fireAtMs - now;
    if (diff >= -5000 && diff <= 75000) return true;
  }
  return false;
}

function _fireScheduledTimedIntervention(item) {
  _firedTimedInterventions.add(item.id);
  _saveFiredTimedInterventions();

  let b64 = '';
  try {
    const pFile = path.join(__dirname, 'public', 'spots', item.file);
    if (fs.existsSync(pFile)) b64 = fs.readFileSync(pFile).toString('base64');
  } catch (_) {}

  clearTimeout(autopilot.rodoIntroTimer);
  const spSecs = Math.max(15, Number(item.duration) || 40);
  const trackToPlay = {
    type: 'spot',
    id: item.id,
    spot_id: item.id,
    isRodo: false,
    isTimedOfficial: true,
    advanceAfter: false,
    bed: 'none',
    name: item.name,
    url: item.url,
    b64,
    mime: 'audio/mpeg',
    duration: spSecs
  };

  radioState.activeSpot = trackToPlay;
  radioState.activeSpotStartedAt = Date.now();
  if (!radioState.currentTrack || (radioState.currentTrack.type !== 'yt' && radioState.currentTrack.type !== 'mp3')) {
    radioState.isPlaying = true;
  }

  // Reiniciar contador de canciones para que tras la locutora programada suenen 2-3 canciones completas antes de un spot normal
  _songsSinceIntervention = 0;
  _nextInterventionSongsTarget = crypto.randomInt(2, 4);

  if (autopilot.on) {
    const extraMs = (spSecs + 3) * 1000;
    const remMs = Math.max(10000, (autopilot.trackEndsAt || (Date.now() + 30000)) - Date.now()) + extraMs;
    radioState.lastUpdate = (radioState.lastUpdate || Date.now()) + extraMs;
    _scheduleAutopilotTrackEnd(remMs);
  }

  setTimeout(() => {
    if (radioState.activeSpot === trackToPlay) radioState.activeSpot = null;
  }, (spSecs + 2) * 1000);

  console.log(`[Reloj Oficial Venta Nocturna ${item.displayTime}] 🎙️🔴 AL AIRE EXACTO: ${item.name} (${spSecs}s)`);
  broadcast({ type: 'SPOT', track: trackToPlay });
  if (streamClients.size > 0) startStreamTrack(trackToPlay);
}

const CLOSING_9PM_FIRED_FILE = path.join(__dirname, '.closing_9pm_18dic_fired');
const CLOSING_9PM_FIRE_AT_MS = 1797652800000; // 2026-12-18 21:00:00 America/Mazatlan (9:00 PM en punto)
let _closing9pmFired = fs.existsSync(CLOSING_9PM_FIRED_FILE);
const CLOSING_9PM_TRACKS = [
  { type: 'yt', ytId: 'Gs1skuYlLR0', name: 'Gatita', artist: 'Bellakath', duration: 153, _queuedNext: true },
  { type: 'yt', ytId: 'wfJw3iOsNEE', name: 'Raka Taka Taka', artist: 'Alan Gomez, Matias Mareco, Lucas Rmx', duration: 169, _queuedNext: true },
  { type: 'yt', ytId: 'bOws7arB7IQ', name: 'Baila Conmigo (feat. Kelly Ruiz)', artist: 'Dayvi, Victor Cardenas, Kelly Ruíz', duration: 191, _queuedNext: true }
];

function _fireClosing9pmSetlist() {
  _closing9pmFired = true;
  try { fs.writeFileSync(CLOSING_9PM_FIRED_FILE, String(Date.now())); } catch (_) {}

  clearTimeout(autopilot.rodoIntroTimer);
  clearTimeout(autopilot.timer);
  radioState.activeSpot = null;

  if (!Array.isArray(autopilot.list) || !autopilot.list.length) {
    autopilot.list = DEFAULT_AUTOPILOT_PLAYLIST.map(_normalizePlaylistItem).filter(Boolean);
  }
  autopilot.on = true;
  radioState.autopilotOn = true;

  const insertIdx = Math.max(0, Math.min((typeof autopilot.idx === 'number' ? autopilot.idx + 1 : 0), autopilot.list.length));
  const closingClones = CLOSING_9PM_TRACKS.map(t => Object.assign({}, t));
  autopilot.list.splice(insertIdx, 0, ...closingClones);
  autopilot.idx = insertIdx;
  _apSave();

  console.log('[Cierre Oficial 9:00 PM] 🔥🎶 AL AIRE EN PUNTO: 1) Gatita — Bellakath → 2) Raka Taka Taka → 3) Baila Conmigo (sin spots)');
  _apBroadcast({ instantStart: true });
}

// ── ACTIVADOR PUNTUAL DE CAMPAÑA DÍA DE REYES (MARTES 29 DIC 2026 · 9:30:00 AM SINALOA) ──
const REYES_930_DEBUT_FILE = path.join(__dirname, '.reyes_930am_29dic_fired');
let _reyes930DebutFired = fs.existsSync(REYES_930_DEBUT_FILE);

const _reyesScheduleInterval = setInterval(() => {
  try {
    const now = Date.now();
    if (!_reyes930DebutFired && now >= DIA_REYES_START_AT_MS) {
      _reyes930DebutFired = true;
      try { fs.writeFileSync(REYES_930_DEBUT_FILE, String(now)); } catch (_) {}
      _spotBagQueue = []; // Forzar reconstrucción del mazo incluyendo Día de Reyes desde este instante
      const activeList = _getActiveCampaignSpotsPool(now);
      broadcast({ type: 'SPOTS_LIBRARY_UPDATE', spots: activeList });

      // Si estamos cerca de las 9:30 AM (ventana de estreno de 10 minutos), lanzar de inmediato la 1ra vuelta de estreno al aire
      if (now <= DIA_REYES_START_AT_MS + 10 * 60 * 1000) {
        const reyesDef = activeList.find(s => s && s.id === 'spot_dia_reyes_2027') || OFFICIAL_CAMPAIGN_SPOTS[0];
        let b64 = '';
        try {
          const pFile = path.join(__dirname, 'public', 'spots', 'spot_dia_reyes_2027.mp3');
          if (fs.existsSync(pFile)) b64 = fs.readFileSync(pFile).toString('base64');
        } catch (_) {}
        const debutTrack = {
          type: 'spot',
          id: 'spot_dia_reyes_2027',
          spot_id: 'dia_reyes_2027',
          isRodo: false,
          advanceAfter: false,
          bed: 'none',
          name: reyesDef.name,
          url: '/spots/spot_dia_reyes_2027.mp3?v=1',
          b64,
          mime: 'audio/mpeg',
          duration: 48
        };
        clearTimeout(autopilot.rodoIntroTimer);
        radioState.activeSpot = debutTrack;
        radioState.activeSpotStartedAt = now;
        _lastSpotPlayedKey = _spotKey(reyesDef);
        if (autopilot.on) {
          const extraMs = 51 * 1000;
          const remMs = Math.max(10000, (autopilot.trackEndsAt || (now + 30000)) - now) + extraMs;
          radioState.lastUpdate = (radioState.lastUpdate || now) + extraMs;
          _scheduleAutopilotTrackEnd(remMs);
        }
        setTimeout(() => {
          if (radioState.activeSpot === debutTrack) radioState.activeSpot = null;
        }, 50000);
        console.log('[Campaña Día de Reyes 9:30 AM] 👑🎣 ESTRENO PUNTUAL AL AIRE Y ENTRADA A ROTACIÓN CONTINUA');
        broadcast({ type: 'SPOT', track: debutTrack });
        if (streamClients.size > 0) startStreamTrack(debutTrack);
      }
    }
  } catch (_) {}
}, 1000);

wss.on('close', () => {
  clearInterval(_wsHeartbeat);
  clearInterval(_apGuardianInterval);
  clearInterval(_reyesScheduleInterval);
});

server.listen(PORT, () => {
  console.log(`Terrapesca Radio corriendo en puerto ${PORT}`);
  console.log(`Stream disponible en /radio/stream`);
  console.log(`ytdl-core: ${ytdl ? 'disponible' : 'no disponible'}`);

  // Cargar playlist guardada de cabina si existe en disco
  let loadedPl = null;
  try {
    if (fs.existsSync(PL_FILE)) {
      const plData = JSON.parse(fs.readFileSync(PL_FILE, 'utf8'));
      if (Array.isArray(plData) && plData.length) {
        loadedPl = plData.map(_normalizePlaylistItem).filter(Boolean);
        radioState.playlist = plData;
        console.log(`[24/7] Playlist guardada de cabina cargada (${loadedPl.length} canciones)`);
      }
    }
  } catch (_) {}

  // Reanudar Radio 24/7 barajando aleatoriamente y arrancando con música inmediata + intervención en vivo de Rodo sobre intro
  let resumed = false;
  try {
    const saved = JSON.parse(fs.readFileSync(AP_FILE, 'utf8'));
    if (saved && saved.on && Array.isArray(saved.list) && saved.list.length) {
      console.log('[24/7] reanudando desde el disco con arranque musical inmediato + Rodo en vivo…');
      const startList = (loadedPl && loadedPl.length) ? loadedPl : saved.list;
      startAutopilot(startList, undefined, { leadWithSpot: false, rodoOverIntro: true });
      resumed = true;
    }
  } catch (_) {}

  if (!resumed) {
    console.log('[24/7] arrancando autopilot autónomo con rotación aleatoria + Rodo en vivo...');
    const startList = (loadedPl && loadedPl.length) ? loadedPl : DEFAULT_AUTOPILOT_PLAYLIST;
    startAutopilot(startList, undefined, { leadWithSpot: false, rodoOverIntro: true });
  }
  // NOTA: No ejecutar _sanitizePlaylistInBackground en arranque porque las IPs cloud (Railway) reciben
  // LOGIN_REQUIRED antibot de YouTube aunque todas las pistas ya estén 100% verificadas para navegadores web en MX.
});
