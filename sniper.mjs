#!/usr/bin/env node
import { config, modeSummary } from './src/config.mjs';
import { log, fmtPct } from './src/logger.mjs';
import { store } from './src/store.mjs';
import { notify } from './src/notify.mjs';
import { handleCandidate, manualSnipe } from './src/engine/sniper.mjs';
import { startMonitor, evaluate } from './src/engine/monitor.mjs';
import { startPumpfunListener } from './src/listeners/pumpfun.mjs';
import { startRaydiumListener } from './src/listeners/raydium.mjs';
import { loadWallet, getSolBalance } from './src/chain/solana.mjs';
import { getSolUsd } from './src/trade/quotes.mjs';
import { trendingTokens } from './src/analytics/gmgn.mjs';
import fs from 'node:fs';
import path from 'node:path';

// --- single-instance lock (two concurrent instances would race data/store.json) ---
const LOCKFILE = path.join(config.dataDir, 'sniper.lock');
function acquireLock() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    if (fs.existsSync(LOCKFILE)) {
      const pid = Number(fs.readFileSync(LOCKFILE, 'utf8'));
      if (pid && Number.isInteger(pid)) {
        let alive = false;
        try { process.kill(pid, 0); alive = true; } catch { alive = false; }
        if (alive) {
          log.error(`another SolSniper instance is running (pid ${pid}). Stop it first (pm2 stop / kill ${pid}).`);
          process.exit(1);
        }
      }
    }
    fs.writeFileSync(LOCKFILE, String(process.pid));
    return () => { try { fs.unlinkSync(LOCKFILE); } catch {} };
  } catch (e) {
    log.warn(`[lock] ${e.message}`);
    return () => {};
  }
}

const BANNER = `
  ____        _ _____   ____ _   _   _   _____ ____  
  / ___|  ___ | (_-) ) / ___| | | | | | |_   _|  _ \\ 
  \\___ \\ / _ \\| |/ / / \\___ \\| | | | | | | | | |_) |
   ___) | (_) | | / /_   ___) | |_| | |_| |_| |  __/ 
  |____/ \\___/|_|\\___/  |____/ \\___/ \\___/|_|_|    
  SolSniper Pro v1.0 - launch sniper + profit-taker
`;

const args = process.argv.slice(2);
const cmd = args[0] || 'run';
const flags = args.slice(1);
if (flags.includes('--live')) config.paperMode = false;
if (flags.includes('--paper')) config.paperMode = true;

function printBanner() {
  console.log('\x1b[35m%s\x1b[0m', BANNER);
  log.plain(modeSummary());
  log.plain('');
}

async function cmdRun() {
  printBanner();
  const releaseLock = acquireLock();
  process.on('exit', releaseLock);
  process.on('SIGINT', () => { releaseLock(); process.exit(0); });
  process.on('SIGTERM', () => { releaseLock(); process.exit(0); });


  if (!config.paperMode && !config.privateKey) {
    log.error('LIVE mode selected but PRIVATE_KEY is not set in .env.');
    log.plain('  -> Keep PAPER_MODE=true while testing, or set PRIVATE_KEY (base58 or [array]) to trade real SOL.');
    process.exit(1);
  }
  if (!config.paperMode) {
    const wallet = loadWallet();
    const bal = await getSolBalance(wallet);
    log.ok(`[wallet] ${wallet.publicKey.toBase58()} | balance ${bal.toFixed(4)} SOL`);
    if (bal < config.buyAmountSol * 2) log.warn('[wallet] balance low - fewer than 2 buys possible at current size');
  }
  const solUsd = await getSolUsd();
  if (solUsd) log.info(`[market] SOL ~$${solUsd.toFixed(2)}`);

  // resume open positions from previous run
  const openCount = store.positionCount();
  if (openCount > 0) log.info(`[store] resuming ${openCount} open position(s) from previous run`);

  if (config.enablePumpfun) startPumpfunListener(handleCandidate);
  if (config.enableRaydium) startRaydiumListener(handleCandidate);
  startMonitor();

  notify('SolSniper Pro started', `mode: ${config.paperMode ? 'PAPER' : 'LIVE'}\nbuy: ${config.buyAmountSol} SOL\nTP: +${config.profitTargetPercent}% sell ${config.tpSellPercent}%, trail -${config.trailingStopPercent}%`);

  // periodic status line
  setInterval(() => {
    const ps = store.openPositions();
    const s = store.state.stats;
    log.plain(
      `[status] open ${ps.length}/${config.maxConcurrentPositions} | day PnL ${store.state.day.pnlSol.toFixed(3)} SOL | ` +
      `closed ${s.wins}W/${s.losses}L pnl ${s.realizedPnlSol.toFixed(4)} SOL` +
      (ps.length ? ` | ` + ps.map(p => `${p.symbol || p.mint.slice(0, 4)}:${p.tokensRaw > 0 ? 'holding' : '-'}`).join(' ') : '')
    );
  }, 60000);

  const shutdown = () => { log.warn('[main] shutting down'); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdStatus() {
  const ps = store.openPositions();
  const s = store.state.stats;
  const solUsd = await getSolUsd();
  const { decide, momentumOver } = await import('./src/engine/brain.mjs');
  const now = Date.now();
  log.plain(`Open positions: ${ps.length} | kills today allowed: ${!store.killSwitchTripped()}`);
  for (const p of ps) {
    const priceInfo = await import('./src/trade/quotes.mjs').then(m => m.tokenPriceInSol(p.mint, BigInt(Math.floor(p.tokensRaw))));
    if (!priceInfo) { log.plain(`  ${p.symbol || '?'} ${p.mint} | no price data`); continue; }
    const d = decide({ ...p, history: p.history || [] }, priceInfo.priceSolPerRaw, now);
    const cuts = (p.plan?.tpSteps || []).map((st, i) => `${st.at}%:${p.tpDone?.[i] ? 'DONE' : 'pending'}`).join(' ');
    log.plain(
      `  ${p.symbol || '?'} ${p.mint}` +
      ` | sniped ${new Date(p.snipeTime || p.enteredAt).toISOString().slice(11, 19)} | invested ${p.investedSol} SOL | banked ${p.realizedSol.toFixed(4)} SOL` +
      ` | now ${fmtPct(d.profitPct)} | peak +${((d.peak / p.entryPriceSol - 1) * 100).toFixed(0)}%` +
      ` | 1m ${d.momentum1m === null ? '-' : fmtPct(d.momentum1m)} 5m ${d.momentum5m === null ? '-' : fmtPct(d.momentum5m)}` +
      ` | plan ${p.plan?.mode || 'legacy'} cuts[${cuts}]` +
      ` | ${p.paper ? 'PAPER' : 'LIVE'} | ${Math.round((now - (p.snipeTime || p.enteredAt)) / 60000)}m held`
    );
    for (const n of d.notes.slice(0, 2)) log.plain(`      brain: ${n}`);
  }
  log.plain(`Totals: ${s.wins}W/${s.losses}L | realized ${s.realizedPnlSol.toFixed(4)} SOL (~$${(s.realizedPnlSol * solUsd).toFixed(2)})`);
}

async function cmdReport() {
  const closed = store.state.closed;
  const s = store.state.stats;
  log.plain(`Closed trades: ${closed.length}`);
  for (const t of closed.slice(-40).reverse()) {
    log.plain(
      `  ${new Date(t.closedAt).toISOString().slice(5, 16)} ${t.symbol || t.mint.slice(0, 6)} ` +
      `${t.reason.padEnd(16)} in ${t.investedSol} SOL -> out ${t.realizedSol.toFixed(4)} SOL ` +
      `${fmtPct(t.pnlPct)} ${t.pnlSol >= 0 ? 'WIN ' : 'LOSS'} ${t.paper ? '(paper)' : ''}`
    );
  }
  const wr = s.wins + s.losses > 0 ? (s.wins / (s.wins + s.losses) * 100).toFixed(0) : '-';
  log.plain(`\nWin rate: ${wr}% (${s.wins}W/${s.losses}L) | total realized ${s.realizedPnlSol.toFixed(4)} SOL | kills ${store.state.day.pnlSol.toFixed(3)} SOL today`);
}

async function cmdSnipe() {
  const mint = args[1];
  const amt = args[2] ? Number(args[2]) : undefined;
  if (!mint) { log.error('usage: node sniper.mjs snipe <mint> [solAmount]'); process.exit(1); }
  printBanner();
  const releaseLock = acquireLock();
  process.on('exit', releaseLock);
  await manualSnipe(mint, amt);
  startMonitor();
}

async function cmdTrending() {
  const list = await trendingTokens();
  if (!list) { log.error('GMGN unreachable from this host'); process.exit(1); }
  log.plain('GMGN trending (24h volume):');
  for (const t of list.slice(0, 20)) {
    log.plain(`  ${t.symbol.padEnd(10)} ${t.mint} liq ${t.liquidity || '-'} vol ${t.volume24h || '-'}`);
  }
}

(async () => {
  try {
    switch (cmd) {
      case 'run': await cmdRun(); break;
      case 'status': await cmdStatus(); break;
      case 'report': await cmdReport(); break;
      case 'snipe': await cmdSnipe(); break;
      case 'trending': await cmdTrending(); break;
      case 'help': default:
        printBanner();
        log.plain('commands:');
        log.plain('  run                - start the sniper (PAPER mode default)');
        log.plain('  run --live         - start in LIVE mode (needs PRIVATE_KEY in .env)');
        log.plain('  status             - show open positions + live prices');
        log.plain('  report             - closed trades + win rate + PnL');
        log.plain('  snipe <mint> [sol] - manually snipe a specific token');
        log.plain('  trending           - GMGN trending tokens (24h)');
        log.plain('  selftest           - npm run selftest');
    }
  } catch (e) {
    log.error(`fatal: ${e.message}`);
    process.exit(1);
  }
})();
