// HTTP handlers for the console admin API (/v1/admin/*) and the web console.
// Management endpoints require ADMIN_KEY (Bearer or HttpOnly cookie).
// The login page and static assets are intentionally public; they contain no
// secrets and simply let a person submit the admin secret.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  authenticateAdmin, verifyAdminSecret, adminCookieHeader, clearAdminCookieHeader,
} from './console-auth.mjs';
import { config } from './config.mjs';
import { addKey, deleteKey, setEnabled, listKeys, statsSnapshot } from './console-store.mjs';

const WEB_DIR = path.resolve(fileURLToPath(new URL('../web/', import.meta.url)));
const COOKIE_MAX_AGE = 12 * 60 * 60; // 12h

function json(res, status, body, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function adminError(message, status = 400) {
  return { error: { message, type: 'invalid_request_error' } };
}

function isSecure(req) {
  // Behind the Nginx relay the browser speaks https, Node sees http. Trust the
  // standard forwarded header so the Secure flag is set in that deployment.
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
    || !!req.socket?.encrypted;
}

// Read a JSON object body with a small cap. Returns null after writing an error.
async function readObject(req, res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) {
      json(res, 413, adminError('request body too large'));
      return null;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {}; // empty body is acceptable for endpoints with no fields
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    json(res, 400, adminError('invalid JSON'));
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    json(res, 400, adminError('body must be a JSON object'));
    return null;
  }
  return parsed;
}

// --- Static assets -------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStatic(res, filename) {
  // Only fixed, known filenames are served — never a path from the request.
  const allowed = new Set(['console.html', 'console.css', 'console.js']);
  if (!allowed.has(filename)) { json(res, 404, adminError('not found', 404)); return; }
  try {
    const body = fs.readFileSync(path.join(WEB_DIR, filename));
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filename)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    json(res, 404, adminError('console asset not found', 404));
  }
}

// --- Routing -------------------------------------------------------------

// Handle /v1/admin/* requests. Returns true when the request was handled.
export async function handleAdmin(req, res, pathname) {
  if (!pathname.startsWith('/v1/admin')) return false;
  const method = req.method;

  // Login and the web UI are public. The UI itself checks /session on load.
  if (method === 'GET' && (pathname === '/v1/admin/ui' || pathname === '/v1/admin/ui/')) {
    serveStatic(res, 'console.html');
    return true;
  }
  if (method === 'GET' && pathname.startsWith('/v1/admin/ui/') && /^\/v1\/admin\/ui\/[\w.-]+$/.test(pathname)) {
    serveStatic(res, pathname.slice('/v1/admin/ui/'.length));
    return true;
  }

  if (pathname === '/v1/admin/login' && method === 'POST') {
    const body = await readObject(req, res);
    if (body === null) return true;
    if (!verifyAdminSecret(body.secret)) {
      json(res, 401, adminError('incorrect admin key', 401));
      return true;
    }
    json(res, 200, { ok: true }, {
      'Set-Cookie': adminCookieHeader(config.adminKey, { secure: isSecure(req), maxAge: COOKIE_MAX_AGE }),
    });
    return true;
  }

  if (pathname === '/v1/admin/logout' && method === 'POST') {
    json(res, 200, { ok: true }, {
      'Set-Cookie': clearAdminCookieHeader({ secure: isSecure(req) }),
    });
    return true;
  }

  // Lets the browser decide between the login view and the dashboard.
  if (pathname === '/v1/admin/session' && method === 'GET') {
    json(res, 200, { authenticated: authenticateAdmin(req) });
    return true;
  }

  // Every remaining endpoint requires the admin credential.
  if (!authenticateAdmin(req)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    json(res, 401, adminError('admin authentication required', 401));
    return true;
  }

  if (method === 'GET' && (pathname === '/v1/admin/keys' || pathname === '/v1/admin/keys/')) {
    json(res, 200, { object: 'list', data: listKeys() });
    return true;
  }

  if (method === 'POST' && (pathname === '/v1/admin/keys' || pathname === '/v1/admin/keys/')) {
    const body = await readObject(req, res);
    if (body === null) return true;
    const created = addKey(body.label || '');
    json(res, 201, created);
    return true;
  }

  if (method === 'GET' && (pathname === '/v1/admin/stats' || pathname === '/v1/admin/stats/')) {
    json(res, 200, statsSnapshot());
    return true;
  }

  let match = pathname.match(/^\/v1\/admin\/keys\/(\d+)\/?$/);
  if (method === 'DELETE' && match) {
    const removed = deleteKey(match[1]);
    if (removed === 'builtin') {
      json(res, 403, adminError('the built-in PROXY_KEY cannot be deleted', 403));
      return true;
    }
    if (!removed) { json(res, 404, adminError('key not found', 404)); return true; }
    json(res, 200, { id: Number(match[1]), deleted: true });
    return true;
  }

  match = pathname.match(/^\/v1\/admin\/keys\/(\d+)\/(disable|enable)\/?$/);
  if (method === 'POST' && match) {
    const result = setEnabled(match[1], match[2] === 'enable');
    if (!result) { json(res, 404, adminError('key not found', 404)); return true; }
    json(res, 200, result);
    return true;
  }

  json(res, 404, adminError('not found', 404));
  return true;
}
