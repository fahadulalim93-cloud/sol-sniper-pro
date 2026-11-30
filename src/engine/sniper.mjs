import { config } from '../config.mjs';
import { log, shortMint, fmtPct } from '../logger.mjs';
import { store } from '../store.mjs';
import { notify } from '../notify.mjs';
import { scoreToken } from '../analytics/scorer.mjs';
import { quoteBuy, getSolUsd, tokenPriceInSol } from '../trade/quotes.mjs';
import { realBuy } from '../trade/jupiter.mjs';
import { paperBuy } from '../trade/paper.mjs';
import { loadWallet } from '../chain/solana.mjs';
import { makePlan, describePlan } from './brain.mjs';
import { httpJson } from '../ratelimit.mjs';

const recentMints = new Set();
let busy = false;

const QUOTE_WAIT_SEC = Number(process.env.QUOTE_WAIT_SEC || 45);

/** Entry context for the brain: momentum right before the snipe (DexScreener 5m). */
async function getEntryContext(mint) {
  try {
    const { ok, body } = await httpJson(`https://api.dexscreener.com/tokens/v1/solana/${mint}`, { method: 'GET' }, { retries: 0, timeoutMs: 8000 });
    if (ok && Array.isArray(body) && body.length) {
      const best = body.sort((a, b) => (((b.liquidity || {}).usd || 0) - ((a.liquidity || {}).usd || 0)))[0];
      const ch = best.priceChange || {};
      return {
        momentum5mPct: Number(ch.m5 ?? ch.m15 ?? 0) || 0,
        symbol: best.baseToken?.symbol || '',
        dex: best.dexId || ''
      };
    }
  } catch { /* fresh launches not indexed yet - fine */ }
  return { momentum5mPct: 0, symbol: '', dex: '' };
}

/** Try to buy, retrying while the Jupiter route for a brand-new launch settles in. */
async function buyWithRetry(mint, solAmount) {
  const deadline = Date.now() + QUOTE_WAIT_SEC * 1000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = config.paperMode
        ? await paperBuy(mint, solAmount)
        : await realBuy(mint, solAmount, loadWallet());
      if (res.ok) return res;
      lastErr = res.error || 'unknown';
      if (/impact|max/i.test(lastErr)) return res; // real quote answer - don't retry
    } catch (e) { lastErr = e.message; }
    await new Promise(r => setTimeout(r, 2000));
  }
  return { ok: false, error: `no buy route within ${QUOTE_WAIT_SEC}s (${lastErr})` };
}

/**
 * Launch pipeline: candidate -> safety scoring -> size check -> BUY -> position opened.
 */
export async function handleCandidate(cand) {
  try {
    if (recentMints.has(cand.mint)) return;
    if (recentMints.size > 4000) recentMints.clear();
    recentMints.add(cand.mint);

    if (store.positionCount() >= config.maxConcurrentPositions) return;
    if (store.killSwitchTripped()) {
      log.warn(`[sniper] kill switch active (day PnL ${store.state.day.pnlSol.toFixed(3)} SOL <= -${config.maxDailyLossSol}) - skipping`);
      return;
    }

    log.info(`[sniper] NEW LAUNCH ${cand.source}: ${cand.symbol || '?'} ${shortMint(cand.mint)}${cand.devBuySol ? ` devBuy ${cand.devBuySol.toFixed(2)}SOL` : ''}${cand.liquiditySol ? ` liq ${cand.liquiditySol.toFixed(0)}SOL` : ''}`);

    if (busy) return; // one buy at a time; next launches still get scored in later batches
    busy = true;
    try {
      // let liquidity settle so quotes reflect tradable depth
      if (config.waitForDataSec > 0) await new Promise(r => setTimeout(r, config.waitForDataSec * 1000));

      const verdict = await scoreToken(cand);
      log.info(`[sniper] score ${verdict.score}/100 (${verdict.reasons.join('; ') || 'no signals'})`);
      if (!verdict.pass) {
        if (!config.buyBlind) return;
        log.warn('[sniper] BUY_BLIND=true - buying despite failed filters (dangerous)');
      }

      const buyRes = await buyWithRetry(cand.mint, config.buyAmountSol);
      if (!buyRes.ok) {
        log.warn(`[sniper] buy failed: ${buyRes.error}`);
        return;
      }

      const solUsd = await getSolUsd();
      const tokensRaw = Number(buyRes.tokensOutRaw);
      const entryCtx = { momentum5mPct: 0, devBuySol: cand.devBuySol || 0 }; // fresh launches: no pre-history
      const plan = makePlan(entryCtx);
      store.openPosition({
        paper: config.paperMode,
        mint: cand.mint,
        symbol: cand.symbol,
        name: cand.name,
        source: cand.source,
        entryPriceSol: buyRes.entryPriceSolPerRaw,
        investedSol: config.buyAmountSol,
        tokensRaw,
        decimals: verdict.signals.decimals ?? 6,
        txBuy: buyRes.signature,
        plan
      });
      const snipeTs = new Date().toISOString();
      const explorer = buyRes.signature ? `\nbuy tx: https://solscan.io/tx/${buyRes.signature}` : '';
      log.trade(`[SNIPE] ${snipeTs} | ${cand.symbol || shortMint(cand.mint)} | ${config.buyAmountSol} SOL -> ${(tokensRaw / 10 ** (verdict.signals.decimals ?? 6)).toFixed(2)} tokens @ ${(buyRes.entryPriceSolPerRaw * 1e9).toExponential(4)} SOL/1e9raw [${config.paperMode ? 'PAPER' : 'LIVE'}]`);
      log.info(`[brain] ${describePlan(plan)}`);
      notify('SNIPE ' + (config.paperMode ? '(PAPER)' : '(LIVE)'),
        `${cand.symbol || cand.mint}\ntime: ${snipeTs}\nsource: ${cand.source}\namount: ${config.buyAmountSol} SOL (~$${(config.buyAmountSol * solUsd).toFixed(2)})\nscore: ${verdict.score}/100\nplan: ${plan.mode}${explorer}`);
    } finally {
      busy = false;
    }
  } catch (e) {
    log.error(`[sniper] pipeline error: ${e.message}`);
  }
}

/** Manual snipe of a specific mint (e.g. from GMGN trending list). */
export async function manualSnipe(mint, solAmountOverride) {
  const amount = solAmountOverride || config.buyAmountSol;
  if (store.state.positions[mint]) { log.warn('[manual] already in position'); return; }
  const solUsd = await getSolUsd();
  const entryCtx = await getEntryContext(mint);
  const verdict = await scoreToken({ source: 'manual', mint, symbol: entryCtx.symbol, name: '', devBuySol: 0, liquiditySol: 0 });
  log.info(`[manual] score ${verdict.score}/100 (${verdict.reasons.join('; ')})`);

  const buyRes = config.paperMode
    ? await paperBuy(mint, amount)
    : await realBuy(mint, amount, loadWallet());
  if (!buyRes.ok) { log.error(`[manual] buy failed: ${buyRes.error}`); return; }

  const plan = makePlan({ momentum5mPct: entryCtx.momentum5mPct, devBuySol: 0 });
  store.openPosition({
    paper: config.paperMode,
    mint,
    symbol: entryCtx.symbol,
    name: '',
    source: 'manual',
    entryPriceSol: buyRes.entryPriceSolPerRaw,
    investedSol: amount,
    tokensRaw: Number(buyRes.tokensOutRaw),
    decimals: verdict.signals.decimals ?? 6,
    txBuy: buyRes.signature,
    plan
  });
  const snipeTs = new Date().toISOString();
  log.trade(`[SNIPE] ${snipeTs} | ${entryCtx.symbol || shortMint(mint)} | ${amount} SOL -> ${(Number(buyRes.tokensOutRaw) / 10 ** (verdict.signals.decimals ?? 6)).toFixed(2)} tokens | entry momentum(5m) ${entryCtx.momentum5mPct.toFixed(1)}% [${config.paperMode ? 'PAPER' : 'LIVE'}]`);
  log.info(`[brain] ${describePlan(plan)}`);
  notify('SNIPE MANUAL ' + (config.paperMode ? '(PAPER)' : '(LIVE)'),
    `${entryCtx.symbol || mint}\ntime: ${snipeTs}\namount: ${amount} SOL (~$${(amount * solUsd).toFixed(2)})\nscore: ${verdict.score}/100\nplan: ${plan.mode}`);
}
