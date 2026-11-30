import { config } from '../config.mjs';
import { log, fmtPct } from '../logger.mjs';
import { store } from '../store.mjs';
import { notify } from '../notify.mjs';
import { decide, makePlan, describePlan, momentumOver } from './brain.mjs';
import { tokenPriceInSol, getSolUsd } from '../trade/quotes.mjs';
import { realSell } from '../trade/jupiter.mjs';
import { paperSell } from '../trade/paper.mjs';
import { loadWallet } from '../chain/solana.mjs';

const HISTORY_CAP = 150;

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

/** Prepare brain state on a position (handles legacy positions resumed from disk). */
function ensureBrainState(p) {
  if (!p.plan) {
    p.plan = makePlan({ momentum5mPct: 0, devBuySol: 0 });
    p.tpDone = p.tpDone || [];
    p.tpDefers = p.tpDefers || [];
    p.history = p.history || [];
    log.info(`[brain] migrated legacy position ${p.symbol || p.mint.slice(0, 6)} -> ${describePlan(p.plan)}`);
  }
  p.tpDone = p.tpDone || [];
  p.tpDefers = p.tpDefers || [];
  p.history = p.history || [];
}

export async function processPosition(p, priceInfo, now = Date.now()) {
  const { priceSolPerRaw, solUsd } = priceInfo;
  ensureBrainState(p);

  // record tick history (the brain's memory)
  p.history.push({ t: now, price: priceSolPerRaw });
  while (p.history.length > HISTORY_CAP) p.history.shift();

  const decision = decide(p, priceSolPerRaw, now);
  const pnlPctNow = decision.profitPct;

  if (decision.peak !== p.peakPriceSol) {
    store.update(p.mint, { peakPriceSol: decision.peak, peakAt: now });
    p.peakAt = now;
  }
  if (decision.stop !== (p.stopPriceSol || 0)) {
    store.update(p.mint, { stopPriceSol: decision.stop });
  }
  for (const n of decision.notes) log.info(`[brain] ${p.symbol || p.mint.slice(0, 6)} ${n}`);

  for (const a of decision.actions) {
    if (a.type === 'partial_exit') {
      const tokensToSell = (p.tokensRaw * a.pct) / 100;
      const r = await sellTokens(p, tokensToSell);
      if (r.ok) {
        const usd = (r.solOut || 0) * (solUsd || 0);
        store.registerPartialSell(p.mint, r.tokensSoldRaw, r.solOut, usd);
        p.tpDone[a.stepIdx] = true;
        store.update(p.mint, { tpDone: p.tpDone, tpDefers: p.tpDefers, history: p.history });
        log.trade(`[CUT] +${a.pct}% of ${p.symbol || p.mint.slice(0, 6)} @ ${fmtPct(pnlPctNow)} -> ${r.solOut?.toFixed(4)} SOL banked (${a.reason}) @ ${new Date(now).toISOString()}`);
        notify('PROFIT CUT (brain)', `${p.symbol || p.mint}\n${a.reason}: sold ${a.pct}% @ ${fmtPct(pnlPctNow)}\nbanked ${r.solOut?.toFixed(4)} SOL\nreason trail: remainder rides`);
        return { exit: false };
      }
      log.error(`[brain] cut failed: ${r.error}`);
      return { exit: false };
    }

    if (a.type === 'full_exit') {
      const r = await sellTokens(p, p.tokensRaw);
      if (r.ok) {
        const usd = (r.solOut || 0) * (solUsd || 0);
        store.registerPartialSell(p.mint, r.tokensSoldRaw, r.solOut, usd);
        const rec = store.closePosition(p.mint, a.reason, priceSolPerRaw);
        log.trade(`[EXIT] ${p.symbol || p.mint.slice(0, 6)} ${a.reason} @ ${fmtPct(rec.pnlPct)} | PnL ${rec.pnlSol.toFixed(4)} SOL | ${a.detail || ''} @ ${new Date(now).toISOString()}`);
        notify('EXIT ' + a.reason.toUpperCase(),
          `${p.symbol || p.mint}\nreason: ${a.reason}${a.detail ? '\n' + a.detail : ''}\nPnL: ${rec.pnlSol.toFixed(4)} SOL (${fmtPct(rec.pnlPct)})${r.signature ? '\ntx: ' + r.signature : ''}`);
        return { exit: true, rec };
      }
      log.error(`[brain] full sell failed (${a.reason}): ${r.error} - retry next tick`);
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
    const solUsd = await getSolUsd();
    const now = Date.now();

    for (const p of positions) {
      try {
        const price = await tokenPriceInSol(p.mint, BigInt(Math.floor(p.tokensRaw)));
        if (!price || !price.priceSolPerRaw || price.priceSolPerRaw <= 0) {
          store.update(p.mint, { missCount: (p.missCount || 0) + 1 });
          if (p.missCount >= 6) {
            const rec = store.closePosition(p.mint, 'liquidity_lost', p.peakPriceSol);
            if (rec) {
              log.error(`[monitor] ${p.symbol || p.mint.slice(0, 6)} LIQUIDITY LOST - closed at last price, PnL ${rec.pnlSol.toFixed(4)} SOL`);
              notify('LIQUIDITY LOST', `${p.symbol || p.mint}\nno price data 6 ticks\nPnL: ${rec.pnlSol.toFixed(4)} SOL`);
            }
          }
          continue;
        }
        store.update(p.mint, { missCount: 0 });
        await processPosition(p, { priceSolPerRaw: price.priceSolPerRaw, solUsd }, now);
      } catch (e) {
        log.error(`[monitor] position ${p.mint.slice(0, 8)} error: ${e.message}`);
      }
    }

    if (!stopped) setTimeout(tick, config.monitorIntervalSec * 1000);
  }
  tick();
  log.ok(config.brainMode
    ? `[monitor] AI BRAIN armed - adaptive ladder, defer-cuts, ratchet locks, stall/flip/flash exits, momentum-adaptive trail`
    : `[monitor] static exit engine armed - TP +${config.profitTargetPercent}%, trail -25%, SL -${config.stopLossPercent}%`);
  return { stop: () => { stopped = true; } };
}
