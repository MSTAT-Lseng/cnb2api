// Console-layer authentication: two-tier key model.
//  1. Managed keys created through /v1/admin/keys — per-key stats and enable/disable.
//  2. PROXY_KEY passthrough — still accepted, tracked under a separate identity.
// Admin endpoints use a separate ADMIN_KEY and never accept managed keys.
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { verifyKey } from './console-store.mjs';

function timingSafeEqual(a, b) {
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false; // byte-length mismatch → authentication failure
  }
}

export const ADMIN_COOKIE = 'console_admin';

function candidateKey(req) {
  const auth = req.headers.authorization || '';
  const xapi = req.headers['x-api-key'] ? `Bearer ${req.headers['x-api-key']}` : '';
  const raw = auth || xapi;
  return raw.startsWith('Bearer ') ? raw.slice(7) : '';
}

// Read a named cookie from the Cookie header. Values are URL-encoded by the
// browser; decode defensively (a malformed escape must not throw).
function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return ''; }
  }
  return '';
}

// Authenticate a normal API request. Returns:
//   { ok: true, identity: { kind: 'console_key', id, prefix } | { kind: 'proxy_key' } }
//   { ok: false } for unknown, disabled, or missing keys.
export function authenticateRequest(req) {
  const key = candidateKey(req);
  if (!key) return { ok: false };

  if (timingSafeEqual(key, config.proxyKey)) {
    return { ok: true, identity: { kind: 'proxy_key' } };
  }
  const record = verifyKey(key);
  if (record) {
    return { ok: true, identity: { kind: 'console_key', id: record.id, prefix: record.prefix } };
  }
  return { ok: false };
}

// Authenticate an admin request. Accepts either `Authorization: Bearer <ADMIN_KEY>`
// (scripts/curl) or the HttpOnly cookie set by the login page (browser). When
// ADMIN_KEY is unset the console admin API is disabled.
export function authenticateAdmin(req) {
  if (!config.adminKey) return false;
  if (timingSafeEqual(candidateKey(req), config.adminKey)) return true;
  return timingSafeEqual(readCookie(req, ADMIN_COOKIE), config.adminKey);
}

// Verify a submitted password for the login endpoint, without tying it to a
// request object (the body carries the candidate).
export function verifyAdminSecret(candidate) {
  if (!config.adminKey || typeof candidate !== 'string') return false;
  return timingSafeEqual(candidate, config.adminKey);
}

// Build the Set-Cookie value for a successful login. The credential is stored
// verbatim in an HttpOnly cookie, as chosen; SameSite=Strict limits cross-site
// sending. Secure is enabled for https requests (detected by the caller).
export function adminCookieHeader(candidate, { secure = false, maxAge = 43200 } = {}) {
  const attrs = [
    `${ADMIN_COOKIE}=${encodeURIComponent(candidate)}`,
    'Path=/v1/admin',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearAdminCookieHeader({ secure = false } = {}) {
  const attrs = [`${ADMIN_COOKIE}=`, 'Path=/v1/admin', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}
