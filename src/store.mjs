import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

const FILE = path.join(config.dataDir, 'store.json');

const state = {
  startedAt: Date.now(),
  positions: {},   // mint -> open position
  closed: [],      // closed trade records (newest last)
  stats: { snipes: 0, buys: 0, sells: 0, wins: 0, losses: 0, realizedPnlSol: 0, realizedPnlUsd: 0 },
  day: { date: new Date().toISOString().slice(0, 10), pnlSol: 0, buys: 0 }
};

function ensureDir() { try { fs.mkdirSync(config.dataDir, { recursive: true }); } catch {} }

function save() {
  ensureDir();
  try {
    fs.writeFileSync(FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error('[store] save failed:', e.message);
  }
}

function load() {
  try {
    if (fs.existsSync(FILE)) {
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      for (const k of Object.keys(state)) if (raw[k] !== undefined) state[k] = raw[k];
      // roll daily kill-switch counter
      const today = new Date().toISOString().slice(0, 10);
      if (state.day.date !== today) state.day = { date: today, pnlSol: 0, buys: 0 };
    }
  } catch (e) {
    console.error('[store] load failed:', e.message);
  }
}
load();

export const store = {
  state,
  save,

  openPositions() { return Object.values(state.positions); },
  positionCount() { return Object.keys(state.positions).length; },

  openPosition(p) {
    const now = Date.now();
    state.positions[p.mint] = {
      paper: !!p.paper,
      mint: p.mint,
      symbol: p.symbol || '',
      name: p.name || '',
      source: p.source || 'manual',
      snipeTime: now,
      enteredAt: now,
      entryPriceSol: p.entryPriceSol,      // SOL per 1 token (raw units scaled)
      entrySolUsd: p.entrySolUsd || null,
      investedSol: p.investedSol,
      tokensRaw: p.tokensRaw,               // remaining tokens (raw units, decimals-aware)
      decimals: p.decimals,
      peakPriceSol: p.entryPriceSol,
      peakAt: now,
      realizedSol: 0,
      realizedUsd: 0,
      // brain state
      plan: p.plan || null,
      history: [],
      tpDone: [],
      tpDefers: [],
      stopPriceSol: p.entryPriceSol * (1 - config.stopLossPercent / 100),
      missCount: 0,
      txBuy: p.txBuy || null,
      txSells: []
    };
    state.stats.snipes++;
    state.stats.buys++;
    state.day.buys++;
    save();
  },

  update(mint, fields) {
    const p = state.positions[mint];
    if (!p) return;
    Object.assign(p, fields);
    save();
  },

  registerPartialSell(mint, tokensRawSold, solReceived, usdReceived) {
    const p = state.positions[mint];
    if (!p) return null;
    p.tokensRaw = Math.max(0, p.tokensRaw - tokensRawSold);
    p.realizedSol += solReceived;
    p.realizedUsd += usdReceived || 0;
    state.stats.sells++;
    state.day.pnlSol += solReceived;
    save();
    return p;
  },

  closePosition(mint, reason, exitPriceSol) {
    const p = state.positions[mint];
    if (!p) return null;
    // liquidate whatever tokens are still held at last known price (paper mode assumption)
    delete state.positions[mint];
    const rec = {
      ...p,
      closedAt: Date.now(),
      reason,
      exitPriceSol: exitPriceSol ?? p.peakPriceSol
    };
    const invested = p.investedSol;
    const totalSol = p.realizedSol;
    rec.pnlSol = Number((totalSol - invested).toFixed(6));
    rec.pnlPct = invested > 0 ? Number((((totalSol / invested) - 1) * 100).toFixed(2)) : 0;
    state.closed.push(rec);
    state.stats.realizedPnlSol = Number((state.stats.realizedPnlSol + rec.pnlSol).toFixed(6));
    state.stats.realizedPnlUsd = Number((state.stats.realizedPnlUsd + (p.realizedUsd || 0)).toFixed(2));
    if (rec.pnlSol >= 0) state.stats.wins++; else state.stats.losses++;
    state.day.pnlSol += rec.pnlSol;
    save();
    return rec;
  },

  killSwitchTripped() {
    return state.day.pnlSol <= -Math.abs(config.maxDailyLossSol);
  }
};
