// Console layer state: managed keys, the built-in PROXY_KEY, and counters.
// JSON-file persisted (same atomic write pattern as models.mjs), zero deps.
// Layout on disk: { keys: [{ id, key_hash, prefix, enabled, created_at, stats }] }
// Raw keys are never stored — only a SHA-256 hash plus a short display prefix.
// The built-in PROXY_KEY (id 0) is a reserved record: its hash/prefix are derived
// from the environment at load time, while its enabled flag and stats persist.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { log } from './log.mjs';

const BUILTIN_ID = 0;

const ZERO_STATS = Object.freeze({ requests: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0 });

let state = null; // { keys: Map<id, record>, nextId }

function hashKey(key) {
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex');
}

function emptyStats() {
  return { ...ZERO_STATS };
}

function builtinRecord(saved = {}) {
  return {
    id: BUILTIN_ID,
    // Derived from env, never persisted as a secret.
    key_hash: hashKey(config.proxyKey),
    prefix: `${config.proxyKey.slice(0, 8)}…`,
    label: 'PROXY_KEY',
    enabled: saved.enabled !== false,
    builtin: true,
    created_at: saved.created_at || new Date().toISOString(),
    stats: { ...ZERO_STATS, ...(saved.stats && typeof saved.stats === 'object' ? saved.stats : {}) },
  };
}

function load() {
  if (state) return state;
  const loaded = { keys: new Map(), nextId: 1 };
  let savedBuiltin = {};
  try {
    const raw = fs.readFileSync(config.consoleStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    for (const k of Array.isArray(parsed?.keys) ? parsed.keys : []) {
      if (!k || typeof k.key_hash !== 'string') continue;
      if (Number(k.id) === BUILTIN_ID) {
        savedBuiltin = k;
        continue; // the built-in record is rebuilt from env below
      }
      loaded.keys.set(k.id, {
        id: k.id,
        key_hash: k.key_hash,
        prefix: typeof k.prefix === 'string' ? k.prefix : '',
        label: typeof k.label === 'string' ? k.label : '',
        enabled: k.enabled !== false,
        builtin: false,
        created_at: k.created_at || new Date().toISOString(),
        stats: { ...ZERO_STATS, ...(k.stats && typeof k.stats === 'object' ? k.stats : {}) },
      });
      loaded.nextId = Math.max(loaded.nextId, Number(k.id) + 1);
    }
    // Legacy layout stored PROXY_KEY totals outside the key list; migrate them.
    if (parsed?.proxy_key_totals && typeof parsed.proxy_key_totals === 'object') {
      savedBuiltin.stats = { ...ZERO_STATS, ...parsed.proxy_key_totals, ...(savedBuiltin.stats || {}) };
    }
    log.info('-', 'console: state loaded', { keys: loaded.keys.size, path: config.consoleStatePath });
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('-', 'console: state load failed', { err: String(e).slice(0, 160), path: config.consoleStatePath });
  }
  loaded.keys.set(BUILTIN_ID, builtinRecord(savedBuiltin));
  state = loaded;
  return state;
}

function persist() {
  const s = load();
  const doc = {
    keys: [...s.keys.values()].map((k) => ({
      id: k.id, key_hash: k.key_hash, prefix: k.prefix, label: k.label || '',
      enabled: k.enabled, created_at: k.created_at, stats: k.stats,
    })),
    updated_at: new Date().toISOString(),
  };
  try {
    const tmp = `${config.consoleStatePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
    fs.renameSync(tmp, config.consoleStatePath);
  } catch (e) {
    log.warn('-', 'console: state persist failed', { err: String(e).slice(0, 160), path: config.consoleStatePath });
  }
}

// Verify a candidate key against the registry. Returns the matching record when
// active, or null when unknown/disabled. Only SHA-256 hashes are compared, so no
// raw key material is stored or leaked through logs.
export function verifyKey(key) {
  if (typeof key !== 'string' || !key) return null;
  const candidate = hashKey(key);
  const s = load();
  for (const record of s.keys.values()) {
    if (record.key_hash === candidate) return record.enabled ? record : null;
  }
  return null;
}

// The built-in key is verified by hash just like any managed key, but its
// credentials (hash/prefix) always come from the current environment.
export function verifyBuiltinKey(key) {
  const record = load().keys.get(BUILTIN_ID);
  if (typeof key !== 'string' || !timingSafeHash(key, record.key_hash)) return null;
  return record.enabled ? record : null;
}

function timingSafeHash(key, expected) {
  const actual = hashKey(key);
  try {
    return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

// Returns true when the candidate matches a known key that has been disabled.
// Lets the auth layer answer a disabled key differently from an unknown one.
export function isDisabledKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const candidate = hashKey(key);
  for (const record of load().keys.values()) {
    if (record.key_hash === candidate && !record.enabled) return true;
  }
  return false;
}

export function addKey(label = '') {
  const s = load();
  const raw = crypto.randomBytes(24).toString('hex');
  const id = s.nextId++;
  const record = {
    id,
    key_hash: hashKey(raw),
    prefix: `${raw.slice(0, 8)}…`,
    label: typeof label === 'string' ? label.slice(0, 120) : '',
    enabled: true,
    builtin: false,
    created_at: new Date().toISOString(),
    stats: emptyStats(),
  };
  s.keys.set(id, record);
  persist();
  // The raw key is returned exactly once, at creation time.
  return { id, key: raw, prefix: record.prefix, enabled: true, created_at: record.created_at };
}

// Returns 'builtin' when the caller tries to delete the built-in PROXY_KEY,
// true when a managed key was deleted, false when no key matched.
export function deleteKey(id) {
  const s = load();
  const numericId = Number(id);
  if (numericId === BUILTIN_ID) return 'builtin';
  const existed = s.keys.delete(numericId);
  if (existed) persist();
  return existed;
}

export function setEnabled(id, enabled) {
  const s = load();
  const record = s.keys.get(Number(id));
  if (!record) return null;
  record.enabled = !!enabled;
  persist();
  return { id: record.id, enabled: record.enabled };
}

export function listKeys() {
  const s = load();
  return [...s.keys.values()]
    .sort((a, b) => a.id - b.id)
    .map((k) => ({
      id: k.id, prefix: k.prefix, label: k.label || '', builtin: !!k.builtin,
      enabled: k.enabled, created_at: k.created_at, stats: { ...k.stats },
    }));
}

// Attribute a completed request to a key by id. `usage` may be null when
// upstream did not report token counts.
export function recordUsage(identity, { requests = 1, errors = 0, usage = null } = {}) {
  const s = load();
  const target = s.keys.get(Number(identity.id))?.stats;
  if (!target) return;
  target.requests += requests;
  target.errors += errors;
  if (usage) {
    target.prompt_tokens += usage.prompt_tokens || 0;
    target.completion_tokens += usage.completion_tokens || 0;
  }
  persist();
  log.info('-', 'console: usage recorded', {
    identity: `key:${identity.id}`,
    requests: target.requests,
    prompt: usage?.prompt_tokens || 0,
    completion: usage?.completion_tokens || 0,
  });
}

export function statsSnapshot() {
  const s = load();
  const keys = [...s.keys.values()]
    .sort((a, b) => a.id - b.id)
    .map((k) => ({
      id: k.id, prefix: k.prefix, builtin: !!k.builtin, enabled: k.enabled,
      stats: { ...k.stats },
    }));
  return { keys, generated_at: new Date().toISOString() };
}
