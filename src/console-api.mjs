// HTTP handlers for the console admin API (/v1/admin/*).
// All endpoints require ADMIN_KEY. The web UI is an intentional placeholder.
import { authenticateAdmin } from './console-auth.mjs';
import { addKey, deleteKey, setEnabled, listKeys, statsSnapshot } from './console-store.mjs';

function json(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function adminError(message, status = 400) {
  return { error: { message, type: 'invalid_request_error' } };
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

// Handle /v1/admin/* requests. Returns true when the request was handled.
export async function handleAdmin(req, res, pathname) {
  if (!pathname.startsWith('/v1/admin')) return false;
  if (!authenticateAdmin(req)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    json(res, 401, adminError('invalid admin key', 401));
    return true;
  }

  const method = req.method;

  // GET /v1/admin/keys — list managed keys (no raw key material).
  if (method === 'GET' && (pathname === '/v1/admin/keys' || pathname === '/v1/admin/keys/')) {
    json(res, 200, { object: 'list', data: listKeys() });
    return true;
  }

  // POST /v1/admin/keys — create a key. The raw key is returned only here.
  if (method === 'POST' && (pathname === '/v1/admin/keys' || pathname === '/v1/admin/keys/')) {
    const body = await readObject(req, res);
    if (body === null) return true;
    const created = addKey(body.label || '');
    json(res, 201, created);
    return true;
  }

  // GET /v1/admin/stats — per-key and PROXY_KEY totals.
  if (method === 'GET' && (pathname === '/v1/admin/stats' || pathname === '/v1/admin/stats/')) {
    json(res, 200, statsSnapshot());
    return true;
  }

  // DELETE /v1/admin/keys/:id
  let match = pathname.match(/^\/v1\/admin\/keys\/(\d+)\/?$/);
  if (method === 'DELETE' && match) {
    const removed = deleteKey(match[1]);
    if (!removed) { json(res, 404, adminError('key not found', 404)); return true; }
    json(res, 200, { id: Number(match[1]), deleted: true });
    return true;
  }

  // POST /v1/admin/keys/:id/disable | /enable
  match = pathname.match(/^\/v1\/admin\/keys\/(\d+)\/(disable|enable)\/?$/);
  if (method === 'POST' && match) {
    const result = setEnabled(match[1], match[2] === 'enable');
    if (!result) { json(res, 404, adminError('key not found', 404)); return true; }
    json(res, 200, result);
    return true;
  }

  // GET /v1/admin/ui — placeholder for the future web console.
  if (method === 'GET' && (pathname === '/v1/admin/ui' || pathname === '/v1/admin/ui/')) {
    json(res, 200, {
      status: 'placeholder',
      message: 'Web console UI is not implemented yet. Use the /v1/admin/keys and /v1/admin/stats API.',
    });
    return true;
  }

  json(res, 404, adminError('not found', 404));
  return true;
}
