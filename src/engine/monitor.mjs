import { config } from '../config.mjs';
import { log, fmtPct } from '../logger.mjs';
import { store } from '../store.mjs';
import { notify } from '../notify.mjs';
import { quoteSell, tokenPriceInSol } from '../trade/quotes.mjs';
import { realSell } from '../trade/jupiter.mjs';
import { paperSell } from '../trade/paper.mjs';
import { loadWallet } from '../chain/solana.mjs';

/**
 * Exit engine - pure evaluation + executor loop.
 *
 * Rules for each open position (price P, entry E, peak K):
 *  1. TARGET    : P >= E*(1+TP%)            -> sell TP_SELL_PERCENT% of stack ("minimum profit, back out")
 *                 arms trailing stop; if TP_SELL_PERCENT >= 100 -> full exit
 *  2. TRAILING  : armed && P <= K*(1-TRAIL%) -> sell everything left (moon ride is over)
 *  3. BREAKEVEN : P >= E*(1+BE_TRIGGER%)    -> raise stop-loss to entry+1%
 *  4. STOP LOSS : P <= stop                 -> full exit (limit the damage)
 *  5. TIME STOP : held > MAX_HOLD_MINUTES    -> exit at market
 */

export function evaluate(p, priceSolPerRaw) {
  const E = p.entryPriceSol;
  const P = priceSolPerRaw;
  const K = Math.max(p.peakPriceSol || E, P);
  const changePct = (P / E - 1) * 100;
  const actions = [];
  const c = config;

  const stop = p.stopPriceSol || E * (1 - c.stopLossPercent / 100);

  // 1. take-profit (partial or full)
  if (!p.tp1Done && P >= E * (1 + c.profitTargetPercent / 100)) {
    if (c.tpSellPercent >= 100) actions.push({ type: 'full_exit', reason: 'take_profit' });
    else actions.push({ type: 'partial_exit', pct: c.tpSellPercent, reason: 'take_profit_partial' });
  }
  // 2. trailing stop
  if (p.trailingArmed && P <= K * (1 - c.trailingStopPercent / 100)) {
    actions.push({ type: 'full_exit', reason: 'trailing_stop' });
  }
  // 3. breakeven protection
  const beRaise = !p.breakevenArmed && P >= E * (1 + c.breakevenTriggerPercent / 100);
  // 4. stop loss
  if (P <= stop) actions.push({ type: 'full_exit', reason: 'stop_loss' });

  return { actions, beRaise, peak: K, changePct };
}

async function sellTokens(p, tokensRaw) {
  if (config.paperMode || p.paper) {
    const r = await paperSell(p.mint, BigInt(Math.floor(tokensRaw)));
    return r.ok ? { ok: true, solOut: r.solOut, tokensSoldRaw: Number(r.tokensSoldRaw), signature: null } : r;
  }
  const wallet = loadWallet();
  const r = await realSell(p.mint, BigInt(Math.floor(tokensRaw)), wallet);
  if (r.ok) return { ok: true, solOut: r.solOut, tokensSoldRaw: Number(r.tokensSoldRaw), signature: r.signature };
  return { ok: false, error: r.error, signature: r.signature };
}

export async function processPosition(p, priceInfo) {
  const { priceSolPerRaw, solUsd } = priceInfo;
  const ev = evaluate(p, priceSolPerRaw);
  const pnlPctNow = ev.changePct;

  if (ev.peak !== p.peakPriceSol) store.update(p.mint, { peakPriceSol: ev.peak });
  if (ev.beRaise) {
    store.update(p.mint, { breakevenArmed: true, stopPriceSol: p.entryPriceSol * 1.01 });
    log.info(`[monitor] ${p.symbol || p.mint.slice(0, 6)} breakeven armed (${fmtPct(pnlPctNow)})`);
  }

  for (const a of ev.actions) {
    if (a.type === 'partial_exit') {
      const tokensToSell = (p.tokensRaw * a.pct) / 100;
      const r = await sellTokens(p, tokensToSell);
      if (r.ok) {
        const usd = (r.solOut || 0) * (solUsd || 0);
        store.registerPartialSell(p.mint, r.tokensSoldRaw, r.solOut, usd);
        store.update(p.mint, { tp1Done: true, trailingArmed: true });
        log.trade(`[TP] SOLD ${a.pct}% of ${p.symbol || p.mint.slice(0, 6)} for ${r.solOut.toFixed(4)} SOL (${fmtPct(pnlPctNow)}) - ${fmtPct(pnlPctNow)} secured`);
        notify('TAKE PROFIT (partial)',
          `${p.symbol || p.mint}\nsold ${a.pct}% @ ${fmtPct(pnlPctNow)}\nreceived ${r.solOut?.toFixed(4)} SOL\nremaining stack trailing to the moon`);
        return { exit: false };
      }
      log.error(`[monitor] partial sell failed: ${r.error}`);
      return { exit: false };
    }

    if (a.type === 'full_exit') {
      const r = await sellTokens(p, p.tokensRaw);
      if (r.ok) {
        const usd = (r.solOut || 0) * (solUsd || 0);
        store.registerPartialSell(p.mint, r.tokensSoldRaw, r.solOut, usd);
        const rec = store.closePosition(p.mint, a.reason, priceSolPerRaw);
        log.trade(`[EXIT] ${p.symbol || p.mint.slice(0, 6)} ${a.reason} @ ${fmtPct(rec.pnlPct)} | PnL ${rec.pnlSol.toFixed(4)} SOL`);
        notify('EXIT ' + a.reason.toUpperCase(),
          `${p.symbol || p.mint}\nreason: ${a.reason}\nPnL: ${rec.pnlSol.toFixed(4)} SOL (${fmtPct(rec.pnlPct)})${r.signature ? '\ntx: ' + r.signature : ''}`);
        return { exit: true, rec };
      }
      log.error(`[monitor] full sell failed (${a.reason}): ${r.error} - will retry next tick`);
      return { exit: false, error: r.error };
    }
  }
  return { exit: false };
}

/** Monitor loop */
export function startMonitor() {
  let stopped = false;

  async function tick() {
    if (stopped) return;
    const positions = store.openPositions();
    const solUsd = await import('../trade/quotes.mjs').then(m => m.getSolUsd());

    for (const p of positions) {
      try {
        const price = await tokenPriceInSol(p.mint, BigInt(Math.floor(p.tokensRaw)));
        if (!price || !price.priceSolPerRaw || price.priceSolPerRaw <= 0) {
          store.update(p.mint, { missCount: (p.missCount || 0) + 1 });
          if (p.missCount >= 6) {
            // liquidity vanished - emergency exit at last known price
            const rec = store.closePosition(p.mint, 'liquidity_lost', p.peakPriceSol);
            if (rec) {
              log.error(`[monitor] ${p.symbol || p.mint.slice(0, 6)} LIQUIDITY LOST - position closed at last price, PnL ${rec.pnlSol.toFixed(4)} SOL`);
              notify('LIQUIDITY LOST', `${p.symbol || p.mint}\nprice data gone for 6 ticks\nPnL: ${rec.pnlSol.toFixed(4)} SOL`);
            }
          } else {
            log.warn(`[monitor] ${p.symbol || p.mint.slice(0, 6)} no price data (miss ${p.missCount})`);
          }
          continue;
        }
        store.update(p.mint, { missCount: 0 });
        const pnlNow = (price.solOut / p.investedSol - 1) * 100;
        await processPosition(p, { priceSolPerRaw: price.priceSolPerRaw, solUsd });
      } catch (e) {
        log.error(`[monitor] position ${p.mint.slice(0, 8)} error: ${e.message}`);
      }
    }

    if (!stopped) setTimeout(tick, config.monitorIntervalSec * 1000);
  }
  tick();
  log.ok(`[monitor] exit engine armed - TP +${config.profitTargetPercent}% (sell ${config.tpSellPercent}%), trail -${config.trailingStopPercent}%, SL -${config.stopLossPercent}%, max hold ${config.maxHoldMinutes}m`);
  return { stop: () => { stopped = true; } };
}
