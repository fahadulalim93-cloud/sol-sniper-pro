import fs from 'node:fs';
import path from 'node:path';

// ---- tiny .env loader (no dependency needed) ----
function loadEnvFile(file) {
  const p = path.resolve(process.cwd(), file);
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    if (line.trim().startsWith('#')) continue;
    let v = m[2].replace(/^["']|["']$/g, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnvFile('.env');

const num = (v, d) => (v !== undefined && v !== '' && !isNaN(Number(v)) ? Number(v) : d);
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const str = (v, d) => (v === undefined || v === '' ? d : String(v).trim());

export const config = {
  // -- mode --
  paperMode: bool(process.env.PAPER_MODE, true),
  privateKey: str(process.env.PRIVATE_KEY, ''),
  rpcHttp: str(process.env.RPC_HTTP_URL, 'https://api.mainnet-beta.solana.com'),
  rpcWs: str(process.env.RPC_WS_URL, ''),
  jupiterQuoteUrl: str(process.env.JUPITER_QUOTE_URL, 'https://api.jup.ag/swap/v1/quote'),
  jupiterSwapUrl: str(process.env.JUPITER_SWAP_URL, 'https://api.jup.ag/swap/v1/swap'),
  jupiterFallbackUrls: [
    'https://lite-api.jup.ag/quote/v1/quote',
    'https://quote-api.jup.ag/v6/quote'
  ],

  // -- trade sizing --
  buyAmountSol: num(process.env.BUY_AMOUNT_SOL, 0.05),
  maxConcurrentPositions: num(process.env.MAX_CONCURRENT_POSITIONS, 3),
  maxDailyLossSol: num(process.env.MAX_DAILY_LOSS_SOL, 0.5),
  maxPriceImpactPct: num(process.env.MAX_PRICE_IMPACT_PCT, 10),

  // -- exit engine (legacy static rules; used when BRAIN_MODE=false) --
  profitTargetPercent: num(process.env.PROFIT_TARGET_PERCENT, 30),
  tpSellPercent: num(process.env.TP_SELL_PERCENT, 50),
  trailingStopPercent: num(process.env.TRAILING_STOP_PERCENT, 25),
  breakevenTriggerPercent: num(process.env.BREAKEVEN_TRIGGER_PERCENT, 15),
  stopLossPercent: num(process.env.STOP_LOSS_PERCENT, 30),

  // -- AI brain (adaptive exit engine; BRAIN_MODE=true default) --
  brainMode: bool(process.env.BRAIN_MODE, true),
  trailTightPct: num(process.env.BRAIN_TRAIL_TIGHT_PCT, 15),
  trailBasePct: num(process.env.BRAIN_TRAIL_BASE_PCT, 25),
  trailWidePct: num(process.env.BRAIN_TRAIL_WIDE_PCT, 35),
  stallSec: num(process.env.BRAIN_STALL_SEC, 90),
  stallMinProfitPct: num(process.env.BRAIN_STALL_MIN_PROFIT_PCT, 15),
  flipDropPct: num(process.env.BRAIN_FLIP_DROP_PCT, 8),
  flashDumpPct: num(process.env.BRAIN_FLASH_DUMP_PCT, 12),
  maxHoldMinutes: num(process.env.MAX_HOLD_MINUTES, 180),
  monitorIntervalSec: num(process.env.MONITOR_INTERVAL_SEC, 5),

  // -- launch filters --
  waitForDataSec: num(process.env.WAIT_FOR_DATA_SEC, 2),
  minPoolLiquiditySol: num(process.env.MIN_POOL_LIQUIDITY_SOL, 25),
  maxDevBuySol: num(process.env.MAX_DEV_BUY_SOL, 2),
  minScore: num(process.env.MIN_SCORE, 55),
  requireSellable: bool(process.env.REQUIRE_SELLABLE, true),
  requireRenounced: bool(process.env.REQUIRE_RENOUNCED, true), // applied to non-pumpfun sources
  maxTop10HoldersPct: num(process.env.MAX_TOP10_HOLDERS_PCT, 60),
  buyBlind: bool(process.env.BUY_BLIND, false), // buy even if safety data unavailable

  // -- slippage / fees --
  buySlippageBps: num(process.env.BUY_SLIPPAGE_BPS, 1000),
  sellSlippageBps: num(process.env.SELL_SLIPPAGE_BPS, 300),
  priorityFeeLevel: str(process.env.PRIORITY_FEE_LEVEL, ''), // e.g. "high", "veryHigh"
  priorityFeeMaxLamports: num(process.env.PRIORITY_FEE_MAX_LAMPORTS, 1000000),

  // -- sources --
  enablePumpfun: bool(process.env.ENABLE_PUMPFUN, true),
  enableRaydium: bool(process.env.ENABLE_RAYDIUM, true),
  enableGmgn: bool(process.env.ENABLE_GMGN, true),
  enableRugcheck: bool(process.env.ENABLE_RUGCHECK, true),
  gmgnApiKey: str(process.env.GMGN_API_KEY, ''),

  // -- notifications --
  telegramBotToken: str(process.env.TELEGRAM_BOT_TOKEN, ''),
  telegramChatId: str(process.env.TELEGRAM_CHAT_ID, ''),
  notifyLevel: str(process.env.NOTIFY_LEVEL, 'trades'), // all | trades | errors | off

  // -- misc --
  logLevel: str(process.env.LOG_LEVEL, 'info'),
  dataDir: path.resolve(process.cwd(), 'data')
};

export function deriveWs(httpUrl) {
  return httpUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:').replace(/\/+$/, '') + '/';
}

export function modeSummary() {
  const c = config;
  const brain = c.brainMode
    ? `exit brain     : AI BRAIN - adaptive profit ladder, defers cuts on vertical pumps, ratchet locks, stall/flip/flash-dump exits, trail 15/25/35% by momentum`
    : `exit engine    : static TP +${c.profitTargetPercent}% sell ${c.tpSellPercent}%, trail -25%, SL -${c.stopLossPercent}%`;
  return [
    `mode            : ${c.paperMode ? 'PAPER (simulated money - no real buys)' : 'LIVE TRADING (real SOL at risk)'}`,
    `buy size        : ${c.buyAmountSol} SOL  |  max open positions: ${c.maxConcurrentPositions}`,
    brain,
    `stop loss       : -${c.stopLossPercent}% (ratchets up: +1% @+15, +20% @+40, +50% @+80, +100% @+120)`,
    `max hold        : ${c.maxHoldMinutes} min  |  monitor every ${c.monitorIntervalSec}s`,
    `filters         : liq>=${c.minPoolLiquiditySol} SOL, dev buy<=${c.maxDevBuySol} SOL, score>=${c.minScore}, sellable=${c.requireSellable}`,
    `sources         : pump.fun=${c.enablePumpfun} raydium=${c.enableRaydium} gmgn=${c.enableGmgn} rugcheck=${c.enableRugcheck}`
  ].join('\n');
}
