import { config } from '../config.mjs';
import { log } from '../logger.mjs';
import { getMintInfo } from '../chain/solana.mjs';
import { quoteSell } from '../trade/quotes.mjs';
import { tokenSecurity as gmgnSecurity } from './gmgn.mjs';
import { tokenReport as rugcheckReport } from './rugcheck.mjs';

/**
 * Composite launch scorer.
 * Combines launch metadata (dev buy, virtual liquidity), on-chain authority state,
 * honeypot (sell-route) test, and optional GMGN/RugCheck signals.
 * Returns { score (0-100), pass, reasons[], signals }.
 */
export async function scoreToken(cand) {
  const reasons = [];
  let score = 50; // neutral start
  const isPump = cand.source === 'pumpfun' || cand.source === 'pumpfun-poll' ||
                 (cand.mint || '').toLowerCase().endsWith('pump');

  // ---- 1. launch liquidity (virtual SOL reserves for pump.fun; dex route otherwise) ----
  if (cand.liquiditySol > 0) {
    if (cand.liquiditySol >= config.minPoolLiquiditySol) {
      score += 15;
      reasons.push(`liq ${cand.liquiditySol.toFixed(1)} SOL ok`);
    } else {
      score -= 20;
      reasons.push(`liq ${cand.liquiditySol.toFixed(1)} SOL < min ${config.minPoolLiquiditySol}`);
    }
  }

  // ---- 2. dev initial buy (skin in the game vs. instant-dump) ----
  if (cand.devBuySol > 0) {
    if (cand.devBuySol > config.maxDevBuySol) {
      score -= 25;
      reasons.push(`dev buy ${cand.devBuySol.toFixed(2)} SOL > ${config.maxDevBuySol} (likely dump)`);
    } else if (cand.devBuySol >= 0.02) {
      score += 10;
      reasons.push(`dev buys ${cand.devBuySol.toFixed(2)} SOL (skin in game)`);
    } else {
      reasons.push(`dev buy tiny (${cand.devBuySol.toFixed(3)} SOL)`);
    }
  }

  // ---- 3. market cap sanity: absurd MC at launch = copy/scam pattern ----
  if (cand.marketCapSol > 500) {
    score -= 10;
    reasons.push(`launch MC ${Math.round(cand.marketCapSol)} SOL very high`);
  }

  // ---- 4. on-chain mint authorities (skip for pump.fun: authorities commonly not renounced at creation) ----
  const mintInfo = await getMintInfo(cand.mint);
  let renounceOk = null;
  if (mintInfo) {
    const mintRenounced = mintInfo.mintAuthority === null || mintInfo.mintAuthority === undefined;
    const freezeRenounced = mintInfo.freezeAuthority === null || mintInfo.freezeAuthority === undefined;
    if (mintInfo.freezeAuthority) {
      score -= 15;
      reasons.push('freeze authority ACTIVE');
    }
    if (mintInfo.mintAuthority && !isPump) {
      score -= 15;
      reasons.push('mint authority ACTIVE (can mint more)');
    }
    renounceOk = mintRenounced && freezeRenounced;
    if (renounceOk) { score += 10; reasons.push('authorities renounced'); }
  } else if (!isPump) {
    reasons.push('mint info unavailable');
  }

  // ---- 5. honeypot / sellability (Jupiter route both ways is the actual exit door) ----
  let sellable = null;
  if (config.requireSellable) {
    const probeRaw = 10 ** Math.max(1, (mintInfo?.decimals ?? 6)); // 1 token equivalent probe
    let q = await quoteSell(cand.mint, probeRaw, { slippageBps: 5000 });
    if (!q) {
      // Jupiter indexer can lag a few seconds behind a brand-new launch - retry once before condemning
      await new Promise(r => setTimeout(r, 2000));
      q = await quoteSell(cand.mint, probeRaw, { slippageBps: 5000 });
    }
    sellable = !!(q && BigInt(q.outAmount) > 0n);
    if (sellable) { score += 20; reasons.push('sell route exists'); }
    else { score -= 35; reasons.push('NO sell route (honeypot risk)'); }
  }

  // ---- 6. GMGN security (optional signal) ----
  if (config.enableGmgn) {
    const g = await gmgnSecurity(cand.mint);
    if (g) {
      if (g.rugged) { score -= 100; reasons.push('GMGN: rugged'); }
      if (typeof g.top10HoldersPct === 'number') {
        if (g.top10HoldersPct > config.maxTop10HoldersPct) { score -= 20; reasons.push(`top10 ${g.top10HoldersPct.toFixed(0)}%`); }
        else { score += 10; reasons.push(`top10 ${g.top10HoldersPct.toFixed(0)}% ok`); }
      }
      if (typeof g.liquidity === 'number' && g.liquidity > 0) {
        const liqSol = g.liquidity / 100; // rough USD->SOL scale guard; informational only
        if (liqSol < config.minPoolLiquiditySol / 2) { score -= 10; reasons.push('GMGN liq low'); }
      }
    }
  }

  // ---- 7. RugCheck (optional signal, informational) ----
  if (config.enableRugcheck) {
    const r = await rugcheckReport(cand.mint);
    if (r) {
      if (r.rugged) { score -= 100; reasons.push('RugCheck: rugged'); }
      else if (r.riskCount === 0) { score += 10; reasons.push('RugCheck clean'); }
      else reasons.push(`RugCheck: ${r.riskCount} risks ${r.riskNames.slice(0, 2).join('/') || ''}`);
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const pass = score >= config.minScore &&
    (!config.requireSellable || sellable !== false) &&
    !(cand.liquiditySol > 0 && cand.liquiditySol < config.minPoolLiquiditySol);

  return { score, pass, reasons, signals: { renounceOk, sellable, decimals: mintInfo?.decimals } };
}
