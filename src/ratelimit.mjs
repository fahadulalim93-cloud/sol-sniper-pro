// Simple global token-bucket rate limiter for outbound API calls.
const buckets = new Map();

function bucket(key, maxPerMinute) {
  if (!buckets.has(key)) buckets.set(key, { tokens: maxPerMinute, updated: Date.now() });
  return buckets.get(key);
}

/**
 * Acquire one token from a named rate-limited bucket.
 * Returns true if allowed, false if rate limited.
 */
export function acquire(key, maxPerMinute = 30) {
  const b = bucket(key, maxPerMinute);
  const now = Date.now();
  const refill = ((now - b.updated) / 60000) * maxPerMinute;
  b.tokens = Math.min(maxPerMinute, b.tokens + refill);
  b.updated = now;
  if (b.tokens >= 1) { b.tokens -= 1; return true; }
  return false;
}

/** Sleep helper */
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** fetch with timeout + retry + browser UA */
export async function httpJson(url, opts = {}, { retries = 2, timeoutMs = 12000 } = {}) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    'Accept': 'application/json',
    ...(opts.headers || {})
  };
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...opts, headers, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let body = text;
      try { body = JSON.parse(text); } catch { /* keep text */ }
      if (!res.ok && res.status >= 500 && attempt < retries) { lastErr = new Error(`HTTP ${res.status}`); await sleep(800 * (attempt + 1)); continue; }
      return { ok: res.ok, status: res.status, body };
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr || new Error('request failed');
}
