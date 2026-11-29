import { config } from '../config.mjs';
import { quoteBuy, quoteSell } from './quotes.mjs';

const PAPER_FEE_BPS = 50; // simulated round-trip fees/slippage on top of real quotes

/**
 * Paper executor: fills at REAL Jupiter quote prices (true liquidity + impact),
 * with a small simulated fee. No transaction is signed, no SOL is spent.
 */

export async function paperBuy(mint, solAmount) {
  const q = await quoteBuy(mint, solAmount);
  if (!q) return { ok: false, error: 'no buy route (token may be unsellable)' };
  const impact = q.priceImpactPct ? Number(q.priceImpactPct) * 100 : 0;
  if (impact > config.maxPriceImpactPct) return { ok: false, error: `price impact ${impact.toFixed(2)}% > max` };
  const inRaw = BigInt(q.inAmount);
  const outRaw = BigInt(q.outAmount);
  if (outRaw <= 0n) return { ok: false, error: 'zero output' };
  const feeAdj = 1 - PAPER_FEE_BPS / 10000;
  const tokensOutRaw = BigInt(Math.floor(Number(outRaw) * feeAdj));
  return {
    ok: true,
    signature: null,
    tokensOutRaw,
    inAmountRaw: inRaw,
    entryPriceSolPerRaw: (Number(inRaw) / 1e9) / Number(outRaw)
  };
}

export async function paperSell(mint, tokensRaw) {
  const q = await quoteSell(mint, tokensRaw);
  if (!q) return { ok: false, error: 'no sell route (liquidity gone?)' };
  const outRaw = BigInt(q.outAmount);
  const feeAdj = 1 - PAPER_FEE_BPS / 10000;
  const solOut = (Number(outRaw) / 1e9) * feeAdj;
  return { ok: true, signature: null, solOut, tokensSoldRaw: BigInt(q.inAmount) };
}
