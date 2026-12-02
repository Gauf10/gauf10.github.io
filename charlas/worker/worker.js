/*  FARO API — Cloudflare Worker
 *  POST /api/login        → { charla, folder, password } → token
 *  GET  /api/notes        → notes.md content (per charla folder)
 *  PUT  /api/notes        → { content }
 *  GET  /api/aprendizajes → aprendizajes.md content (per charla folder)
 *  PUT  /api/aprendizajes → { content }
 *  GET  /api/charlas      → charlas.json content
 *  PUT  /api/charlas      → { content } (JSON string of charlas array)
 *  POST /api/upload       → { filename, data (base64), mime } → { url }
 *  GET/PUT /api/trama     → { content } ediciones de Trama (trama/ediciones.json)
 *  PUT  /api/preguntas    → { preguntas: [..] } → guarda preguntas/preguntas.json
 *
 *  ENV vars:
 *    GITHUB_TOKEN    — Personal Access Token with repo scope (Secret)
 *    GITHUB_REPO     — "Gauf10/gauf10.github.io" (Plain text) — repo público: covers subidos
 *    PRIVATE_REPO    — "Gauf10/gauf-privado" (Plain text) — notas.md, aprendizajes.md, charlas.json
 *                      (si falta, usa GITHUB_REPO). El token debe tener acceso a ambos.
 *    CHARLA_PATH     — "charlas/exp-humanas" (Plain text, fallback if no folder in token)
 *    FARO_PASSWORD   — contraseña global para todas las charlas (Secret)
 */

const TOKEN_EXPIRY_MS = 24 * 60 * 60 * 1000;
const tokens = new Map();

/* ── Límite de intentos de login ──────────────────────────────
   5 fallos por IP en 10 minutos → bloqueo de 10 minutos.
   Un login correcto limpia el contador de esa IP.
   Las entradas vencidas se purgan al superar 500 IPs.
   El estado vive en memoria del isolate: es "best effort".
   ────────────────────────────────────────────────────────────── */
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_MAP_MAX = 500;
const loginFails = new Map();

function clientIp(request) {
  var ip = request.headers.get('CF-Connecting-IP');
  if (ip) return ip;
  var xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}

function bloqueoRestante(ip) {
  var e = loginFails.get(ip);
  if (!e || !e.blockedUntil) return 0;
  var rest = e.blockedUntil - Date.now();
  if (rest <= 0) { loginFails.delete(ip); return 0; }
  return Math.ceil(rest / 1000);
}

function limpiarVencidos() {
  var now = Date.now();
  loginFails.forEach(function (e, ip) {
    var vencido = e.blockedUntil
      ? e.blockedUntil <= now
      : (now - e.first) > LOGIN_WINDOW_MS;
    if (vencido) loginFails.delete(ip);
  });
}

function registrarFallo(ip) {
  var now = Date.now();
  var e = loginFails.get(ip);
  if (!e || (now - e.first) > LOGIN_WINDOW_MS) {
    e = { count: 0, first: now, blockedUntil: 0 };
  }
  e.count += 1;
  if (e.count >= LOGIN_MAX_FAILS) e.blockedUntil = now + LOGIN_WINDOW_MS;
  loginFails.set(ip, e);
  if (loginFails.size > LOGIN_MAP_MAX) limpiarVencidos();
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  });
}

function error(msg, status, origin) {
  return json({ error: msg }, status || 400, origin);
}

function tooMany(retryAfter, origin) {
  return new Response(JSON.stringify({
    error: 'too_many_attempts',
    message: 'Demasiados intentos. Probá de nuevo en ' + retryAfter + ' segundos.',
    retryAfter: retryAfter,
  }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(retryAfter),
      ...corsHeaders(origin),
    },
  });
}

function getOrigin(request) {
  var o = request.headers.get('Origin');
  return o && (o.endsWith('gaufgang.com') || o === 'http://localhost:8787') ? o : null;
}

function getAuth(request) {
  var h = request.headers.get('Authorization');
  if (!h || !h.startsWith('Bearer ')) return null;
  return h.slice(7);
}

/* Tokens firmados (HMAC con FARO_PASSWORD): no dependen de la memoria del worker,
   así no se pierden cuando Cloudflare reinicia o cambia de instancia. */
function b64url(bytes) {
  var bin = '';
  for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  var bin = atob(s), out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmac(data, env) {
  var key = await crypto.subtle.importKey('raw', new TextEncoder().encode('faro:' + env.FARO_PASSWORD),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))));
}
async function makeToken(entry, env) {
  var payload = b64url(new TextEncoder().encode(JSON.stringify(entry)));
  return payload + '.' + (await hmac(payload, env));
}
async function verifyToken(token, env) {
  var parts = (token || '').split('.');
  if (parts.length !== 2) return null;
  if ((await hmac(parts[0], env)) !== parts[1]) return null;
  try {
    var entry = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
    if (Date.now() - entry.created > TOKEN_EXPIRY_MS) return null;
    return entry;
  } catch (e) { return null; }
}

async function requireAuth(request, env) {
  var token = getAuth(request);
  if (!token) return null;
  return verifyToken(token, env);
}

async function ghGet(path, env, repo) {
  var url = 'https://api.github.com/repos/' + (repo || env.GITHUB_REPO) + '/contents/' + path;
  var res = await fetch(url, {
    headers: {
      'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'faro-worker',
    },
  });
  if (!res.ok) return null;
  var data = await res.json();
  if (data.type !== 'file') return null;
  var binary = atob(data.content.replace(/\n/g, ''));
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return {
    content: new TextDecoder().decode(bytes),
    sha: data.sha,
  };
}

async function ghPut(path, content, sha, env, charla, isBinary, repo) {
  var url = 'https://api.github.com/repos/' + (repo || env.GITHUB_REPO) + '/contents/' + path;
  var b64;
  if (isBinary) {
    b64 = content; // already base64
  } else {
    var bytes = new TextEncoder().encode(content);
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    b64 = btoa(binary);
  }
  var body = {
    message: 'Actualiza ' + path.split('/').pop() + (charla ? ' de ' + charla : ''),
    content: b64,
    branch: 'main',
  };
  if (sha) body.sha = sha;
  var res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'faro-worker',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return res.ok;
}

export default {
  async fetch(request, env) {
    var url = new URL(request.url);
    var origin = getOrigin(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    /* ── POST /api/login ── */
    if (url.pathname === '/api/login' && request.method === 'POST') {
      var ip = clientIp(request);

      /* Si la IP está bloqueada, no se evalúa la contraseña. */
      var espera = bloqueoRestante(ip);
      if (espera > 0) return tooMany(espera, origin);

      var body = await request.json();
      if (!body.charla || !body.password) {
        return error('charla and password required', 400, origin);
      }
      if (body.password !== env.FARO_PASSWORD) {
        registrarFallo(ip);
        return error('invalid credentials', 401, origin);
      }
      loginFails.delete(ip);
      var token = await makeToken({
        charla: body.charla,
        folder: body.folder || null,
        created: Date.now(),
      }, env);
      return json({ token: token, expiresIn: TOKEN_EXPIRY_MS }, 200, origin);
    }

    /* ── require auth for all other endpoints ── */
    var entry = await requireAuth(request, env);
    if (!entry) return error('unauthorized', 401, origin);
    var charla = entry.charla;
    var charlaPath = entry.folder ? 'charlas/' + entry.folder : env.CHARLA_PATH;
    var PRIV = env.PRIVATE_REPO || env.GITHUB_REPO;

    /* ── GET /api/notes ── */
    if (url.pathname === '/api/notes' && request.method === 'GET') {
      var file = await ghGet(charlaPath + '/notas.md', env, PRIV);
      if (!file) return json({ content: '' }, 200, origin);
      return json({ content: file.content }, 200, origin);
    }

    /* ── PUT /api/notes ── */
    if (url.pathname === '/api/notes' && request.method === 'PUT') {
      var body = await request.json();
      if (typeof body.content !== 'string') return error('content required', 400, origin);
      var existing = await ghGet(charlaPath + '/notas.md', env, PRIV);
      var sha = existing ? existing.sha : null;
      var ok = await ghPut(charlaPath + '/notas.md', body.content, sha, env, charla, false, PRIV);
      if (!ok) return error('failed to save', 500, origin);
      return json({ ok: true }, 200, origin);
    }

    /* ── GET /api/aprendizajes ── */
    if (url.pathname === '/api/aprendizajes' && request.method === 'GET') {
      var file = await ghGet(charlaPath + '/aprendizajes.md', env, PRIV);
      if (!file) return json({ content: '' }, 200, origin);
      return json({ content: file.content }, 200, origin);
    }

    /* ── PUT /api/aprendizajes ── */
    if (url.pathname === '/api/aprendizajes' && request.method === 'PUT') {
      var body = await request.json();
      if (typeof body.content !== 'string') return error('content required', 400, origin);
      var existing = await ghGet(charlaPath + '/aprendizajes.md', env, PRIV);
      var sha = existing ? existing.sha : null;
      var ok = await ghPut(charlaPath + '/aprendizajes.md', body.content, sha, env, charla, false, PRIV);
      if (!ok) return error('failed to save', 500, origin);
      return json({ ok: true }, 200, origin);
    }

    /* ── GET /api/charlas ── */
    if (url.pathname === '/api/charlas' && request.method === 'GET') {
      var file = await ghGet('charlas/charlas.json', env, PRIV);
      if (!file) return json({ content: '[]' }, 200, origin);
      return json({ content: file.content }, 200, origin);
    }

    /* ── PUT /api/charlas ── */
    if (url.pathname === '/api/charlas' && request.method === 'PUT') {
      var body = await request.json();
      if (typeof body.content !== 'string') return error('content required', 400, origin);
      var existing = await ghGet('charlas/charlas.json', env, PRIV);
      var sha = existing ? existing.sha : null;
      var ok = await ghPut('charlas/charlas.json', body.content, sha, env, charla, false, PRIV);
      if (!ok) return error('failed to save', 500, origin);
      return json({ ok: true }, 200, origin);
    }

    /* ── GET/PUT /api/trama ── (ediciones de Trama invisible, repo público) */
    if (url.pathname === '/api/trama' && request.method === 'GET') {
      var tf = await ghGet('trama/ediciones.json', env);
      return json({ content: tf ? tf.content : '[]' }, 200, origin);
    }
    if (url.pathname === '/api/trama' && request.method === 'PUT') {
      var tb = await request.json();
      if (typeof tb.content !== 'string') return error('content required', 400, origin);
      try { if (!Array.isArray(JSON.parse(tb.content))) throw 0; } catch (e) { return error('invalid json', 400, origin); }
      var tex = await ghGet('trama/ediciones.json', env);
      var tok = await ghPut('trama/ediciones.json', tb.content, tex ? tex.sha : null, env, 'trama');
      if (!tok) return error('failed to save', 500, origin);
      return json({ ok: true }, 200, origin);
    }

    /* ── PUT /api/preguntas ── (panel admin de /preguntas, repo público) */
    if (url.pathname === '/api/preguntas' && request.method === 'PUT') {
      var body = await request.json();
      var list = Array.isArray(body.preguntas) ? body.preguntas
        .filter(function(p) { return typeof p === 'string'; })
        .map(function(p) { return p.trim(); })
        .filter(function(p) { return p.length > 0 && p.length < 500; }) : [];
      if (!list.length) return error('preguntas required', 400, origin);
      var path = 'preguntas/preguntas.json';
      var existing = await ghGet(path, env);
      var sha = existing ? existing.sha : null;
      var ok = await ghPut(path, JSON.stringify(list, null, 2), sha, env, 'preguntas');
      if (!ok) return error('failed to save', 500, origin);
      return json({ ok: true, count: list.length }, 200, origin);
    }

    /* ── POST /api/upload ── */
    if (url.pathname === '/api/upload' && request.method === 'POST') {
      var body = await request.json();
      if (!body.filename || !body.data) return error('filename and data required', 400, origin);
      var safeName = body.filename.replace(/[^a-zA-Z0-9.\-_]/g, '-').toLowerCase();
      var folder   = String(body.folder || 'covers').replace(/[^a-z0-9-]/gi, '') || 'covers';
      var path     = 'charlas/' + folder + '/' + safeName;
      var existing = await ghGet(path, env);
      var sha = existing ? existing.sha : null;
      var ok = await ghPut(path, body.data, sha, env, charla, true);
      if (!ok) return error('failed to upload', 500, origin);
      var baseUrl = env.SITE_BASE_URL || 'https://gaufgang.com';
      var publicUrl = baseUrl + '/' + path;
      return json({ ok: true, url: publicUrl }, 200, origin);
    }

    return error('not found', 404, origin);
  },
};
