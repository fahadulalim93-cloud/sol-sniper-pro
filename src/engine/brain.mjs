import { config } from '../config.mjs';

/**
 * SolSniper "AI Brain" - adaptive exit engine.
 *
 * At SNIPE time it reads the entry context (launch/momentum) and sets a profit plan:
 *   - how much profit to target, which %-chunks to cut at which levels
 * During the ride it re-decides every tick using measured momentum:
 *   - can DEFER a planned cut while the pump is still vertical (don't sell into a rocket)
 *   - ratchets the stop up progressively to lock profit
 *   - adapts the trailing stop: wide while pumping, tight when momentum dies
 *   - exits on stall (peak not renewed), momentum flip, or flash dump
 *
 * Every decision returns notes so the log shows WHY - full transparency, no cheating.
 */

const DEFAULT_PLAN = () => ({
  mode: 'STANDARD',
  tpSteps: [{ at: 30, sellPct: 50 }],
  trailBasePct: config.trailBasePct
});

/** Profit plan chosen at snipe time from the entry context. */
export function makePlan(entryContext = {}) {
  const momentum5m = Number(entryContext.momentum5mPct ?? 0);
  const devBuy = Number(entryContext.devBuySol ?? 0);

  if (momentum5m >= 50) {
    // already vertical when we entered: ladder higher, smaller chunks, wide trail
    return {
      mode: 'MOON-RUNNER',
      tpSteps: [{ at: 40, sellPct: 40 }, { at: 90, sellPct: 30 }, { at: 160, sellPct: 20 }],
      trailBasePct: config.trailWidePct
    };
  }
  if (momentum5m >= 15 || devBuy >= 1) {
    // decent momentum or dev conviction: two cuts, then trail
    return {
      mode: 'MOMENTUM',
      tpSteps: [{ at: 35, sellPct: 45 }, { at: 80, sellPct: 35 }],
      trailBasePct: config.trailBasePct
    };
  }
  // quiet launch: take the safe 50% early
  return DEFAULT_PLAN();
}

/** % change of price over the last `windowMs`, measured from tick history. null if not enough history. */
export function momentumOver(history, now, windowMs, currentPrice) {
  if (!Array.isArray(history) || history.length < 2) return null;
  const cutoff = now - windowMs;
  const older = history.filter(h => h.t <= cutoff);
  const ref = older.length ? older[older.length - 1] : history[0];
  // need at least half the window of real history to trust the number
  if (now - ref.t < windowMs * 0.5 && history[0].t > cutoff) return null;
  if (ref.price <= 0) return null;
  return ((currentPrice / ref.price) - 1) * 100;
}

/** Progressive profit-lock: returns the stop price the brain wants (highest wins). */
export function ratchetStop(entryPrice, profitPct) {
  let stop = entryPrice * (1 - config.stopLossPercent / 100);
  for (const [trig, lockPct] of [[15, 1], [40, 20], [80, 50], [120, 100]]) {
    if (profitPct >= trig) stop = Math.max(stop, entryPrice * (1 + lockPct / 100));
  }
  return stop;
}

/**
 * The core decision. Pure function - fully unit-testable.
 * p: position (with .plan, .history, .peakAt, .tpDone, .tpDefers)
 */
export function decide(p, price, now = Date.now()) {
  const E = p.entryPriceSol;
  const P = price;
  const profitPct = (P / E - 1) * 100;
  const peak = Math.max(p.peakPriceSol || E, P);
  const sincePeakSec = p.peakAt ? (now - p.peakAt) / 1000 : 0;
  const hist = p.history || [];
  const m1 = momentumOver(hist, now, 60000, P);   // 1-minute momentum
  const m5 = momentumOver(hist, now, 300000, P);  // 5-minute momentum
  const notes = [];
  const actions = [];
  const plan = p.plan || DEFAULT_PLAN();
  p.tpDone = p.tpDone || [];
  p.tpDefers = p.tpDefers || [];

  // ---- 1. profit ladder: cut planned chunks at their levels ----
  plan.tpSteps.forEach((step, i) => {
    if (p.tpDone[i]) return;
    if (profitPct < step.at) return;
    // still vertical? defer the cut a few ticks - don't sell into a rocket
    const vertical = m1 !== null && m1 > 10;
    const defers = p.tpDefers[i] || 0;
    if (vertical && defers < 5) {
      p.tpDefers[i] = defers + 1;
      notes.push(`defer cut#${i + 1} (+${step.at}% -> sell ${step.sellPct}%): 1m momentum +${m1.toFixed(1)}% still vertical (${defers + 1}/5)`);
      return;
    }
    if (vertical) notes.push(`cut#${i + 1} forced after 5 defers`);
    actions.push({ type: 'partial_exit', pct: step.sellPct, reason: `tp_cut_${i + 1}_at_${step.at}pct`, stepIdx: i });
  });

  // ---- 2. ratchet stop (progressive lock-in) ----
  const wantedStop = ratchetStop(E, profitPct);
  const currentStop = p.stopPriceSol || 0;
  if (wantedStop > currentStop * 1.001) {
    notes.push(`stop ratcheted to ${(wantedStop / E - 1) >= 0 ? '+' : ''}${((wantedStop / E - 1) * 100).toFixed(0)}% vs entry`);
  }

  // ---- 3. adaptive trailing stop on the remainder (after first cut level reached) ----
  const firstLevel = plan.tpSteps[0]?.at ?? config.profitTargetPercent;
  if (p.tpDone.some(Boolean) || profitPct >= firstLevel) {
    let trail = config.trailBasePct;
    let why = 'base';
    if (m5 !== null && m5 > 20) { trail = config.trailWidePct; why = 'pump strong -> wide'; }
    else if ((m5 !== null && m5 < 0) || (m1 !== null && m1 < -3)) { trail = config.trailTightPct; why = 'momentum dying -> tight'; }
    if (P <= peak * (1 - trail / 100)) {
      actions.push({ type: 'full_exit', reason: 'trailing_stop', detail: `${trail}% off peak (${why}), 1m ${m1 === null ? '-' : m1.toFixed(1)}% 5m ${m5 === null ? '-' : m5.toFixed(1)}%` });
    } else {
      notes.push(`trail ${trail}% armed off peak (${why})`);
    }
  }

  // ---- 4. stall exit: profit banked but pump stopped making new highs ----
  if (sincePeakSec > config.stallSec && profitPct >= config.stallMinProfitPct && p.tpDone.some(Boolean)) {
    actions.push({ type: 'full_exit', reason: 'stall_exit', detail: `no new peak for ${Math.round(sincePeakSec)}s while +${profitPct.toFixed(1)}%` });
  }

  // ---- 5. momentum flip: fast 1m dump while profitable - don't wait for the trail ----
  if (m1 !== null && m1 < -config.flipDropPct && profitPct > 10) {
    actions.push({ type: 'full_exit', reason: 'momentum_flip', detail: `1m momentum ${m1.toFixed(1)}% while +${profitPct.toFixed(1)}%` });
  }

  // ---- 6. flash dump: violent drop early on - protect capital ----
  if (m1 !== null && m1 < -config.flashDumpPct && profitPct < 10 && now - p.enteredAt > 30000) {
    actions.push({ type: 'full_exit', reason: 'flash_dump', detail: `1m momentum ${m1.toFixed(1)}% early in trade` });
  }

  // ---- 7. hard stop loss (ratcheted) ----
  if (P <= wantedStop) {
    actions.push({ type: 'full_exit', reason: profitPct >= 0 ? 'ratchet_stop' : 'stop_loss', detail: `stop at ${((wantedStop / E - 1) * 100).toFixed(1)}% vs entry` });
  }

  // ---- 8. time stop ----
  if (now - p.enteredAt > config.maxHoldMinutes * 60000) {
    actions.push({ type: 'full_exit', reason: 'time_stop' });
  }

  // decisive ordering: full exits win, then first cut, defer notes are informational
  const fullExit = actions.find(a => a.type === 'full_exit');
  const cut = actions.find(a => a.type === 'partial_exit');
  const finalActions = [];
  if (fullExit) finalActions.push(fullExit);
  else if (cut) finalActions.push(cut);

  return { actions: finalActions, notes, momentum1m: m1, momentum5m: m5, profitPct, peak, stop: wantedStop, sincePeakSec };
}

export function describePlan(plan) {
  const steps = plan.tpSteps.map((s, i) => `cut#${i + 1}: +${s.at}% sell ${s.sellPct}%`).join(' | ');
  return `[BRAIN PLAN ${plan.mode}] ${steps} | remainder trails ${plan.trailBasePct}% off peak`;
}
