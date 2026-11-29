import { config } from '../config.mjs';
import { log } from '../logger.mjs';
import { httpJson } from '../ratelimit.mjs';
import { connection, confirmSignature, VersionedTransaction } from '../chain/solana.mjs';
import { quoteBuy, quoteSell } from './quotes.mjs';

const SWAP_URLS = [config.jupiterSwapUrl, 'https://lite-api.jup.ag/swap/v1/swap', 'https://quote-api.jup.ag/v6/swap'];

/**
 * Execute a Jupiter swap from a prepared quote using the loaded keypair.
 * Returns { signature, confirmed, failed, error, tokensOutRaw? }
 */
export async function executeSwap(quote, keypair) {
  const body = {
    quoteResponse: quote,
    userPublicKey: keypair.publicKey.toBase58(),
    wrapAndUnwrapSol: true
  };
  if (config.priorityFeeLevel) {
    body.prioritizationFeeLamports = {
      priorityLevelWithMaxLamports: {
        priorityLevel: config.priorityFeeLevel,
        maxLamports: config.priorityFeeMaxLamports
      }
    };
  }

  let swapResp = null;
  let lastErr = null;
  for (const url of SWAP_URLS) {
    try {
      const { ok, status, body: b } = await httpJson(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }, { retries: 0, timeoutMs: 20000 });
      if (ok && b && b.swapTransaction) { swapResp = b; break; }
      lastErr = new Error(`swap HTTP ${status} ${typeof b === 'string' ? b.slice(0, 120) : JSON.stringify(b).slice(0, 120)}`);
      if (status === 400 && b && b.error) { lastErr = new Error('swap error: ' + (b.error || '')); break; }
    } catch (e) { lastErr = e; }
  }
  if (!swapResp) throw lastErr || new Error('swap API unreachable');

  const tx = VersionedTransaction.deserialize(Buffer.from(swapResp.swapTransaction, 'base64'));
  tx.sign([keypair]);
  const conn = connection();
  const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 2 });
  const conf = await confirmSignature(signature, { timeoutMs: 90000 });
  if (!conf.confirmed) log.warn(`[swap] ${signature} not confirmed in time - check explorer`);
  if (conf.failed) log.error(`[swap] tx FAILED: ${conf.err}`);
  return { signature, ...conf };
}

export async function realBuy(mint, solAmount, keypair) {
  const q = await quoteBuy(mint, solAmount);
  if (!q) return { ok: false, error: 'no buy route' };
  const impact = q.priceImpactPct ? Number(q.priceImpactPct) * 100 : 0;
  if (impact > config.maxPriceImpactPct) return { ok: false, error: `price impact ${impact.toFixed(2)}% > max` };
  const res = await executeSwap(q, keypair);
  const tokensOutRaw = BigInt(q.outAmount);
  return {
    ok: !res.failed,
    signature: res.signature,
    error: res.failed ? `tx failed: ${res.err}` : (!res.confirmed ? 'tx unconfirmed (check explorer)' : null),
    tokensOutRaw,
    inAmountRaw: BigInt(q.inAmount),
    entryPriceSolPerRaw: Number(BigInt(q.outAmount)) === 0 ? 0 : (Number(BigInt(q.inAmount)) / 1e9) / Number(BigInt(q.outAmount))
  };
}

export async function realSell(mint, tokensRaw, keypair) {
  const q = await quoteSell(mint, tokensRaw);
  if (!q) return { ok: false, error: 'no sell route' };
  const res = await executeSwap(q, keypair);
  const solOut = Number(BigInt(q.outAmount)) / 1e9;
  return {
    ok: !res.failed,
    signature: res.signature,
    error: res.failed ? `tx failed: ${res.err}` : null,
    solOut,
    tokensSoldRaw: BigInt(q.inAmount)
  };
}
