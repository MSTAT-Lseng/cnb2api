// Console layer state: managed keys and per-key request/token counters.
// JSON-file persisted (same atomic write pattern as models.mjs), zero deps.
// Layout on disk: { keys: [{ id, key_hash, prefix, enabled, created_at, stats }] }
// Raw keys are never stored — only a SHA-256 hash plus a short display prefix.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { log } from './log.mjs';

const ZERO_STATS = Object.freeze({ requests: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0 });

let state = null; // { keys: Map<id, record>, ... }

function hashKey(key) {
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex');
}

function emptyStats() {
  return { ...ZERO_STATS };
}

function load() {
  if (state) return state;
  const loaded = { keys: new Map(), nextId: 1 };
  try {
    const raw = fs.readFileSync(config.consoleStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    for (const k of Array.isArray(parsed?.keys) ? parsed.keys : []) {
      if (!k || typeof k.key_hash !== 'string') continue;
      loaded.keys.set(k.id, {
        id: k.id,
        key_hash: k.key_hash,
        prefix: typeof k.prefix === 'string' ? k.prefix : '',
        label: typeof k.label === 'string' ? k.label : '',
        enabled: k.enabled !== false,
        created_at: k.created_at || new Date().toISOString(),
        stats: { ...ZERO_STATS, ...(k.stats && typeof k.stats === 'object' ? k.stats : {}) },
      });
      loaded.nextId = Math.max(loaded.nextId, Number(k.id) + 1);
    }
    if (parsed?.proxy_key_totals && typeof parsed.proxy_key_totals === 'object') {
      loaded.proxyKeyTotals = { ...ZERO_STATS, ...parsed.proxy_key_totals };
    }
    log.info('-', 'console: state loaded', { keys: loaded.keys.size, path: config.consoleStatePath });
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('-', 'console: state load failed', { err: String(e).slice(0, 160), path: config.consoleStatePath });
  }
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
    proxy_key_totals: s.proxyKeyTotals || emptyStats(),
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
  let match = null;
  for (const record of s.keys.values()) {
    if (record.key_hash === candidate) { match = record; break; }
  }
  if (!match || !match.enabled) return null;
  return match;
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
    created_at: new Date().toISOString(),
    stats: emptyStats(),
  };
  s.keys.set(id, record);
  persist();
  // The raw key is returned exactly once, at creation time.
  return { id, key: raw, prefix: record.prefix, enabled: true, created_at: record.created_at };
}

export function deleteKey(id) {
  const s = load();
  const numericId = Number(id);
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
      id: k.id, prefix: k.prefix, label: k.label || '', enabled: k.enabled,
      created_at: k.created_at, stats: { ...k.stats },
    }));
}

// Attribute a completed request to a console key (or the special PROXY_KEY
// identity). `usage` may be null when upstream did not report token counts.
export function recordUsage(identity, { requests = 1, errors = 0, usage = null } = {}) {
  const s = load();
  let target;
  let label;
  if (identity.kind === 'proxy_key') {
    // Synthetic record for the top-level PROXY_KEY; not stored as a managed key.
    if (!s.proxyKeyTotals) s.proxyKeyTotals = emptyStats();
    target = s.proxyKeyTotals;
    label = 'proxy_key';
  } else if (identity.kind === 'console_key') {
    target = s.keys.get(identity.id)?.stats;
    label = `key:${identity.id}`;
  }
  if (!target) return;
  target.requests += requests;
  target.errors += errors;
  if (usage) {
    target.prompt_tokens += usage.prompt_tokens || 0;
    target.completion_tokens += usage.completion_tokens || 0;
  }
  persist();
  log.info('-', 'console: usage recorded', {
    identity: label,
    requests: target.requests,
    prompt: usage?.prompt_tokens || 0,
    completion: usage?.completion_tokens || 0,
  });
}

export function statsSnapshot() {
  const s = load();
  const perKey = [...s.keys.values()].map((k) => ({
    id: k.id, prefix: k.prefix, enabled: k.enabled, stats: { ...k.stats },
  })).sort((a, b) => a.id - b.id);
  return {
    keys: perKey,
    proxy_key: { ...(s.proxyKeyTotals || ZERO_STATS) },
    generated_at: new Date().toISOString(),
  };
}
