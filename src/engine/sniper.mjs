import { config } from '../config.mjs';
import { log, shortMint, fmtPct } from '../logger.mjs';
import { store } from '../store.mjs';
import { notify } from '../notify.mjs';
import { scoreToken } from '../analytics/scorer.mjs';
import { quoteBuy, getSolUsd, tokenPriceInSol } from '../trade/quotes.mjs';
import { realBuy } from '../trade/jupiter.mjs';
import { paperBuy } from '../trade/paper.mjs';
import { loadWallet } from '../chain/solana.mjs';

const recentMints = new Set();
let busy = false;

const QUOTE_WAIT_SEC = Number(process.env.QUOTE_WAIT_SEC || 45);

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
        txBuy: buyRes.signature
      });

      const explorer = buyRes.signature ? `\nbuy tx: https://solscan.io/tx/${buyRes.signature}` : '';
      log.trade(`[BUY] ${cand.symbol || shortMint(cand.mint)} (${config.buyAmountSol} SOL -> ${tokensRaw / 10 ** (verdict.signals.decimals ?? 6)} tokens) [${config.paperMode ? 'PAPER' : 'LIVE'}]`);
      notify('BUY ' + (config.paperMode ? '(PAPER)' : '(LIVE)'),
        `${cand.symbol || cand.mint}\nsource: ${cand.source}\namount: ${config.buyAmountSol} SOL (~$${(config.buyAmountSol * solUsd).toFixed(2)})\nscore: ${verdict.score}/100${explorer}`);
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
  const priceInfo = await tokenPriceInSol(mint, BigInt(Math.floor(amount * 1e6)));
  const verdict = await scoreToken({ source: 'manual', mint, symbol: '', name: '', devBuySol: 0, liquiditySol: 0 });
  log.info(`[manual] score ${verdict.score}/100 (${verdict.reasons.join('; ')})`);

  const buyRes = config.paperMode
    ? await paperBuy(mint, amount)
    : await realBuy(mint, amount, loadWallet());
  if (!buyRes.ok) { log.error(`[manual] buy failed: ${buyRes.error}`); return; }

  store.openPosition({
    paper: config.paperMode,
    mint,
    symbol: '',
    name: '',
    source: 'manual',
    entryPriceSol: buyRes.entryPriceSolPerRaw,
    investedSol: amount,
    tokensRaw: Number(buyRes.tokensOutRaw),
    decimals: verdict.signals.decimals ?? 6,
    txBuy: buyRes.signature
  });
  log.trade(`[BUY/MANUAL] ${shortMint(mint)} ${amount} SOL [${config.paperMode ? 'PAPER' : 'LIVE'}]`);
  notify('BUY MANUAL ' + (config.paperMode ? '(PAPER)' : '(LIVE)'),
    `${mint}\namount: ${amount} SOL (~$${(amount * solUsd).toFixed(2)})\nscore: ${verdict.score}/100`);
}
