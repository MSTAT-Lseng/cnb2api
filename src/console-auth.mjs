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

function candidateKey(req) {
  const auth = req.headers.authorization || '';
  const xapi = req.headers['x-api-key'] ? `Bearer ${req.headers['x-api-key']}` : '';
  const raw = auth || xapi;
  return raw.startsWith('Bearer ') ? raw.slice(7) : '';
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

// Authenticate an admin request using ADMIN_KEY only. When ADMIN_KEY is unset
// the console admin API is disabled (cannot be accessed with any key).
export function authenticateAdmin(req) {
  if (!config.adminKey) return false;
  return timingSafeEqual(candidateKey(req), config.adminKey);
}
