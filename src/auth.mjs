// Key 鉴权 + 失败计数限速（滑动窗口；恒时比较防时序侧信道）
import crypto from 'node:crypto';
import { config } from './config.mjs';

const failures = []; // 时间戳数组，仅记录失败请求

function prune(now) {
  while (failures.length && now - failures[0] > config.authFailWindowMs) failures.shift();
}

// Shared failure limiter. Records one failure and returns a 401/429 response
// descriptor. Both the legacy PROXY_KEY check and the console layer call this
// so the sliding-window cap is enforced uniformly.
export function authFailureResponse() {
  const now = Date.now();
  prune(now);
  failures.push(now);
  const retryAfterSec = Math.ceil((config.authFailWindowMs - (now - failures[0])) / 1000);
  if (failures.length > config.authFailMax) {
    return { ok: false, status: 429, body: { error: { message: 'too many failed auth attempts, slow down', type: 'rate_limit_error' } }, retryAfterSec };
  }
  return { ok: false, status: 401, body: { error: { message: 'invalid api key', type: 'auth_error' } } };
}

// A successful authentication clears nothing (window is time-based only), which
// matches the original behaviour.
export function checkAuth(req) {
  // OpenAI 客户端用 Authorization: Bearer；Anthropic 客户端（claude code）用 x-api-key。
  // 两种头都接受，恒时比较不变。
  const auth = req.headers.authorization || '';
  const xapiKey = req.headers['x-api-key']
    ? `Bearer ${req.headers['x-api-key']}` : '';
  const expected = `Bearer ${config.proxyKey}`;
  const candidate = auth || xapiKey;
  // 恒时比较要求两串字节等长：客户端头可含非 ASCII（latin1 解码后字节序列更长），
  // 字符串长度相等但字节长度不等时 timingSafeEqual 抛 RangeError——try 包住按
  // 失败处理（长度不同直接拒绝，不泄露除「长度不等」外的任何时序信息）
  let ok = false;
  try {
    ok = crypto.timingSafeEqual(Buffer.from(candidate, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch { /* 字节长度不等 → 认证失败 */ }
  if (ok) return { ok: true };
  return authFailureResponse();
}
