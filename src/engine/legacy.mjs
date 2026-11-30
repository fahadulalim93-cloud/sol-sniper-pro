import { config } from '../config.mjs';

/**
 * Legacy static exit rules (pre-brain). Kept for BRAIN_MODE=false and for the
 * status command's quick readout.
 */
export function evaluate(p, priceSolPerRaw) {
  const E = p.entryPriceSol;
  const P = priceSolPerRaw;
  const K = Math.max(p.peakPriceSol || E, P);
  const changePct = (P / E - 1) * 100;
  const actions = [];
  const c = config;

  const stop = p.stopPriceSol || E * (1 - c.stopLossPercent / 100);

  if (!p.tp1Done && P >= E * (1 + c.profitTargetPercent / 100)) {
    if (c.tpSellPercent >= 100) actions.push({ type: 'full_exit', reason: 'take_profit' });
    else actions.push({ type: 'partial_exit', pct: c.tpSellPercent, reason: 'take_profit_partial' });
  }
  if (p.trailingArmed && P <= K * (1 - c.trailingStopPercent / 100)) {
    actions.push({ type: 'full_exit', reason: 'trailing_stop' });
  }
  const beRaise = !p.breakevenArmed && P >= E * (1 + (c.breakevenTriggerPercent ?? 15) / 100);
  if (P <= stop) actions.push({ type: 'full_exit', reason: 'stop_loss' });

  return { actions, beRaise, peak: K, changePct };
}
