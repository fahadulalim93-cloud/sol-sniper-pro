/**
 * SolSniper Pro selftest.
 * Verifies: RPC, Jupiter quotes both ways (fresh pump.fun token), wallet parse,
 * launch-listener connectivity, exit-engine logic (pure unit tests), store roundtrip.
 * Costs 0 SOL, signs nothing.
 */
import { config } from '../src/config.mjs';
import { log } from '../src/logger.mjs';
import { store } from '../src/store.mjs';
import { evaluate } from '../src/engine/monitor.mjs';
import { quoteBuy, quoteSell, tokenPriceInSol, getSolUsd } from '../src/trade/quotes.mjs';
import { getMintInfo } from '../src/chain/solana.mjs';
import { scoreToken } from '../src/analytics/scorer.mjs';
import WebSocket from 'ws';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

let pass = 0, fail = 0;
function t(name, ok, detail = '') {
  if (ok) { pass++; log.ok(` PASS  ${name}${detail ? ' - ' + detail : ''}`); }
  else { fail++; log.error(` FAIL  ${name}${detail ? ' - ' + detail : ''}`); }
}

log.plain('=== SolSniper Pro selftest ===\n');

// 1. RPC
try {
  const { Connection } = await import('@solana/web3.js');
  const conn = new Connection(config.rpcHttp, 'confirmed');
  const block = await conn.getBlockHeight();
  t('RPC getBlockHeight', typeof block === 'number' && block > 0, `block ${block}`);
} catch (e) { t('RPC getBlockHeight', false, e.message); }

// 2. Jupiter quote SOL -> USDC (known pair)
try {
  const q = await quoteBuy(USDC, 0.01);
  t('Jupiter buy quote SOL->USDC', !!q && BigInt(q.outAmount) > 0n, q ? `0.01 SOL -> ${Number(BigInt(q.outAmount)) / 1e6} USDC` : 'no quote');
} catch (e) { t('Jupiter buy quote', false, e.message); }

// 3. SOL/USD price
try {
  const v = await getSolUsd();
  t('SOL/USD price', v > 0, `~$${v.toFixed(2)}`);
} catch (e) { t('SOL/USD price', false, e.message); }

// 4. PumpPortal launch feed (15s window)
try {
  const gotLaunch = await new Promise((resolve) => {
    let done = false;
    const ws = new WebSocket('wss://pumpportal.fun/api/data', { handshakeTimeout: 8000 });
    ws.on('open', () => ws.send(JSON.stringify({ method: 'subscribeNewToken' })));
    ws.on('message', (d) => {
      try {
        const ev = JSON.parse(d.toString());
        if (ev.mint && ev.txType === 'create' && !done) {
          done = true;
          try { ws.close(); } catch {}
          resolve(ev);
        }
      } catch {}
    });
    ws.on('error', () => { if (!done) resolve(null); });
    setTimeout(() => { if (!done) { try { ws.close(); } catch {}; resolve(null); } }, 60000);
  });
  if (gotLaunch) {
    t('PumpPortal launch feed', true, `saw launch: ${gotLaunch.symbol || gotLaunch.name} (${gotLaunch.mint.slice(0, 10)}..)`);
    // 4b. quote that fresh launch (route settles within seconds of creation)
    let price = null;
    for (let i = 0; i < 8 && !price; i++) {
      await new Promise(r => setTimeout(r, i === 0 ? 2500 : 3000));
      const probeRaw = BigInt(Math.floor(Number(gotLaunch.vTokensInBondingCurve || 1e9) * 0.001)) || 1000000n;
      price = await tokenPriceInSol(gotLaunch.mint, probeRaw);
    }
    t('Fresh launch price oracle (Jupiter sell route)', !!price, price ? `${price.solOut.toFixed(8)} SOL for probe` : 'no route after retries');
    let bq = null;
    for (let i = 0; i < 5 && !bq; i++) {
      bq = await quoteBuy(gotLaunch.mint, 0.001);
      if (!bq) await new Promise(r => setTimeout(r, 3000));
    }
    t('Fresh launch buy route', !!bq, bq ? 'route exists' : 'no route after retries');
    // 4c. full scorer on the fresh token
    const verdict = await scoreToken({
      source: 'pumpfun', mint: gotLaunch.mint, symbol: gotLaunch.symbol, name: gotLaunch.name,
      devBuySol: gotLaunch.solAmount || 0, liquiditySol: gotLaunch.vSolInBondingCurve || 0,
      marketCapSol: gotLaunch.marketCapSol || 0
    });
    t('Scorer on fresh launch', typeof verdict.score === 'number', `score ${verdict.score}/100 pass=${verdict.pass} | ${verdict.reasons.slice(0, 3).join('; ')}`);
    // 4d. mint info parse
    const mi = await getMintInfo(gotLaunch.mint);
    t('Mint info (decimals/authorities)', !!mi && typeof mi.decimals === 'number', `decimals ${mi?.decimals} mintAuth ${mi?.mintAuthority ? 'ACTIVE' : 'null'}`);
  } else {
    t('PumpPortal launch feed', false, 'no launch event in 15s window (rare - or host blocked)');
  }
} catch (e) { t('PumpPortal launch feed', false, e.message); }

// 5. Exit engine unit tests (pure logic)
{
  const mk = (entry) => ({
    mint: 'test', symbol: 'T', entryPriceSol: entry, peakPriceSol: entry, investedSol: 0.05, tokensRaw: 1e9,
    tp1Done: false, trailingArmed: false, breakevenArmed: false, stopPriceSol: entry * (1 - config.stopLossPercent / 100),
    missCount: 0
  });
  const cfgSave = JSON.stringify(config);

  // 5a: price hits take profit -> partial exit action
  config.profitTargetPercent = 30; config.tpSellPercent = 50;
  let p = mk(1.0);
  let ev = evaluate(p, 1.35);
  t('Exit: +35% triggers partial TP', ev.actions.some(a => a.type === 'partial_exit' && a.reason === 'take_profit_partial'),
    ev.actions.map(a => a.type).join(','));

  // 5b: armed trailing -> deep pullback exits
  p = { ...mk(1.0), trailingArmed: true, peakPriceSol: 2.0, tp1Done: true };
  ev = evaluate(p, 1.45); // 27.5% below peak, 25% trail
  t('Exit: trailing stop fires below peak', ev.actions.some(a => a.type === 'full_exit' && a.reason === 'trailing_stop'));

  // 5c: stop loss
  p = mk(1.0);
  ev = evaluate(p, 0.68);
  t('Exit: stop loss fires', ev.actions.some(a => a.type === 'full_exit' && a.reason === 'stop_loss'));

  // 5d: breakeven arm
  p = mk(1.0);
  ev = evaluate(p, 1.18);
  t('Exit: breakeven arms at +18%', ev.beRaise === true);

  // 5e: no action in quiet zone
  p = mk(1.0);
  ev = evaluate(p, 1.10);
  t('Exit: quiet zone no action', ev.actions.length === 0 && !ev.beRaise);

  // 5f: full TP when TP_SELL_PERCENT=100
  config.tpSellPercent = 100;
  p = mk(1.0);
  ev = evaluate(p, 1.31);
  t('Exit: full TP when tpSellPercent=100', ev.actions.some(a => a.type === 'full_exit' && a.reason === 'take_profit'));
  JSON.parse(cfgSave, (k, v) => { if (k === '') Object.assign(config, v); return v; });
}

// 6. store roundtrip
try {
  const before = store.state.stats.snipes;
  store.openPosition({ mint: 'testmint123', symbol: 'TEST', source: 'test', entryPriceSol: 1, investedSol: 0.01, tokensRaw: 100, decimals: 6 });
  store.registerPartialSell('testmint123', 100, 0.012, 2);
  const rec = store.closePosition('testmint123', 'selftest', 1.2);
  const ok = store.state.stats.snipes === before + 1 && rec && rec.pnlSol > 0;
  t('Store open/sell/close roundtrip', ok, `pnl ${rec?.pnlSol?.toFixed(4)} SOL`);
  // cleanup test record from persistent store
  store.state.closed = store.state.closed.filter(x => x.mint !== 'testmint123');
  store.state.stats.snipes = before;
  store.state.stats.wins -= 1; store.state.stats.realizedPnlSol -= rec?.pnlSol || 0;
  store.save();
} catch (e) { t('Store roundtrip', false, e.message); }

log.plain(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
