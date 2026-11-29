import { config } from '../config.mjs';
import { log } from '../logger.mjs';
import { acquire, httpJson, sleep } from '../ratelimit.mjs';
import { WSOL } from '../chain/solana.mjs';

// Jupiter endpoints, tried in order. First one that answers is cached.
const QUOTE_URLS = [config.jupiterQuoteUrl, ...config.jupiterFallbackUrls];
let workingQuoteUrl = null;

const RATE_KEY = 'jupiter';
const RATE_PER_MIN = 120; // be polite to the free tier

async function quoteOnce(url, params) {
  const qs = new URLSearchParams(params).toString();
  const res = await httpJson(`${url}?${qs}`, { method: 'GET' }, { retries: 0, timeoutMs: 12000 });
  return res;
}

/**
 * Jupiter quote. Returns parsed quote object or null (no route / not reachable).
 */
export async function getQuote({ inputMint, outputMint, amountRaw, slippageBps }) {
  if (!acquire(RATE_KEY, RATE_PER_MIN)) {
    log.warn('[jupiter] local rate limit hit, skipping quote');
    return null;
  }
  const params = {
    inputMint,
    outputMint,
    amount: String(amountRaw),
    slippageBps: String(slippageBps)
  };
  const urls = workingQuoteUrl ? [workingQuoteUrl, ...QUOTE_URLS.filter(u => u !== workingQuoteUrl)] : QUOTE_URLS;
  let lastErr = null;
  for (const url of urls) {
    try {
      const { ok, status, body } = await quoteOnce(url, params);
      if (ok && body && body.outAmount) {
        workingQuoteUrl = url;
        return body;
      }
      // 400/404 with error body = no route for this pair, don't hammer other endpoints
      if (status === 400 || (body && body.error)) {
        workingQuoteUrl = url;
        return null;
      }
      lastErr = new Error(`HTTP ${status}`);
    } catch (e) {
      lastErr = e;
    }
  }
  log.warn(`[jupiter] all quote endpoints failed: ${lastErr?.message}`);
  return null;
}

/** SOL -> token buy quote */
export async function quoteBuy(mint, solAmount, { slippageBps } = {}) {
  return getQuote({
    inputMint: WSOL,
    outputMint: mint,
    amountRaw: String(Math.floor(solAmount * 1e9)),
    slippageBps: slippageBps ?? config.buySlippageBps
  });
}

/** token -> SOL sell quote. tokensRaw must be integer raw units. */
export async function quoteSell(mint, tokensRaw, { slippageBps } = {}) {
  if (!tokensRaw || tokensRaw <= 0n) return null;
  return getQuote({
    inputMint: mint,
    outputMint: WSOL,
    amountRaw: String(tokensRaw),
    slippageBps: slippageBps ?? config.sellSlippageBps
  });
}

/**
 * Price oracle: SOL per 1 raw token unit, via a 1-unit-ish sell quote.
 * Uses a probe amount of `tokenRaw` (e.g. position size) to include real impact.
 * Returns { priceSolPerRaw, solOut, priceImpactPct } or null.
 */
export async function tokenPriceInSol(mint, tokenRawProbe) {
  const q = await quoteSell(mint, tokenRawProbe, { slippageBps: 5000 });
  if (!q || !q.outAmount) return null;
  const inAmt = BigInt(q.inAmount);
  if (inAmt === 0n) return null;
  const solOut = Number(q.outAmount) / 1e9;
  const priceSolPerRaw = Number(BigInt(q.outAmount)) / (Number(inAmt) * 1e9);
  return {
    priceSolPerRaw,
    solOut,
    priceImpactPct: q.priceImpactPct ? Number(q.priceImpactPct) * 100 : 0
  };
}

/** SOL price in USD via Jupiter price API. */
let solUsdCache = { at: 0, v: null };
export async function getSolUsd() {
  if (Date.now() - solUsdCache.at < 60000 && solUsdCache.v) return solUsdCache.v;
  try {
    const { ok, body } = await httpJson('https://api.jup.ag/price/v3?ids=' + WSOL, { method: 'GET' }, { retries: 1 });
    if (ok && body) {
      const entry = body[WSOL] || Object.values(body)[0];
      const v = entry?.usdPrice || entry?.price;
      if (v) { solUsdCache = { at: Date.now(), v: Number(v) }; return Number(v); }
    }
  } catch { /* fall through */ }
  return solUsdCache.v || 0;
}
