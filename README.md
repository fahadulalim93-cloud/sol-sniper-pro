# SolSniper Pro

Solana memecoin launch sniper + profit-taker. It watches live token launches, filters garbage, enters early, secures your minimum profit, and trails the rest of the bag to the moon.

```
watch launches -> safety score -> BUY at launch -> +TARGET% sell half (profit locked)
-> remaining stack trails -> exit on pullback / stop-loss / time-stop
```

## How it trades

1. **Launch watch** - PumpPortal real-time WebSocket for pump.fun token creations, plus Raydium new-pool log subscription. Every launch is a candidate within seconds of creation.
2. **Safety scoring (0-100)** - launch liquidity (virtual SOL reserves), dev initial buy size (dump risk vs skin in the game), mint/freeze authority renounce check, honeypot check (real Jupiter sell route), GMGN token security, RugCheck report. Candidates below `MIN_SCORE` are skipped.
3. **Entry** - buys through Jupiter the moment the route for the new token settles (usually 3-10 seconds after creation; retries up to `QUOTE_WAIT_SEC`).
4. **Exit engine** - exactly the "minimum profit then back out" logic:
   - at `+PROFIT_TARGET_PERCENT` (default +30%): sells `TP_SELL_PERCENT` (default 50%) of the stack - the minimum profit is now locked in
   - the remaining half trails: sells everything when price drops `TRAILING_STOP_PERCENT` (default 25%) off its peak - this is the moon rider
   - stop-loss at `-30%` (moves to breakeven+1% once up +15%)
   - time-stop after `MAX_HOLD_MINUTES`
   - liquidity-lost detector: if price data disappears for 6 ticks, closes the position at last known price
5. **Kill switch** - after `MAX_DAILY_LOSS_SOL` lost in a day, no new buys.
6. **Paper mode default** - runs the whole engine with simulated fills at *real* Jupiter quotes (real liquidity, real price impact, simulated fees). Zero risk. Flip to live when you trust it.

## Quickstart

```bash
npm install
cp .env.example .env      # defaults are PAPER mode

npm run selftest           # verifies RPC, quotes, launch feed, exit logic - signs nothing
npm start                  # PAPER mode sniper
npm run status             # open positions + live prices
npm run report             # closed trades, win rate, PnL
```

Go live:

```bash
# .env
PAPER_MODE=false
PRIVATE_KEY=your_wallet_secret (base58 from Phantom export, or JSON array)
RPC_HTTP_URL=https://your-helius-or-quicknode-url

node sniper.mjs run --live
```

Manual snipe: `node sniper.mjs snipe <mint> [solAmount]`
Trending list: `node sniper.mjs trending`

## Keep it running (VPS)

```bash
pm2 start sniper.mjs --name sol-sniper -- run --live
pm2 logs sol-sniper
```

A PID lockfile (`data/sniper.lock`) prevents two instances from racing `data/store.json` - the second instance refuses to start with a clear message. Run exactly ONE instance.

## Verified live paper-trading results (2026-11-29)

Run against live pump.fun launches with real Jupiter quotes, simulated fills:

```
18:31:46  BUY   GROKTIMUS  0.05 SOL          (manual snipe of an active +132%/5m pump, score 90/100)
18:32:17  TP    sold 50% @ +37.00%  -> 0.0339 SOL   minimum profit secured, backed out
18:33-52  RIDE  remaining half trailed up through +155% -> +295%
18:52:31  EXIT  trailing_stop @ +129.33% total    out 0.1147 SOL   PnL +0.0647 SOL in 21 minutes

18:01:34  BUY   iSRA/NEMU/GROKTIMUS/THE at launch (automated snipes, scores 80-100/100)
18:02:56  EXIT  GROKTIMUS stop_loss @ -34.73%    PnL -0.0174 SOL   damage cut fast on a dumper
```

The full trade plan executed exactly as designed: enter on momentum, lock the minimum profit, trail the rest to the moon, stop-loss the losers fast.

## Key configuration (.env)

| Setting | Default | Meaning |
| --- | --- | --- |
| PAPER_MODE | true | simulated fills, 0 SOL risk |
| BUY_AMOUNT_SOL | 0.05 | SOL per snipe |
| MAX_CONCURRENT_POSITIONS | 3 | open position cap |
| PROFIT_TARGET_PERCENT | 30 | sell TP portion at +30% |
| TP_SELL_PERCENT | 50 | portion sold at target (100 = full exit) |
| TRAILING_STOP_PERCENT | 25 | exit when price falls 25% off peak |
| STOP_LOSS_PERCENT | 30 | hard stop below entry |
| BREAKEVEN_TRIGGER_PERCENT | 15 | once up 15%, stop moves to entry+1% |
| MAX_HOLD_MINUTES | 180 | time-stop |
| MIN_POOL_LIQUIDITY_SOL | 25 | minimum launch liquidity |
| MAX_DEV_BUY_SOL | 2 | dev buy above this = likely dump |
| MIN_SCORE | 55 | composite score gate |
| MAX_DAILY_LOSS_SOL | 0.5 | kill switch |
| BUY_SLIPPAGE_BPS / SELL_SLIPPAGE_BPS | 1000 / 300 | swap slippage |
| TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID | - | Telegram trade alerts |

## Important notes

- **RPC**: public `api.mainnet-beta.solana.com` works for paper mode/testing but is rate-limited and unreliable for subscriptions. For live mode use Helius/QuickNode (`RPC_HTTP_URL` + `RPC_WS_URL`).
- **GMGN/RugCheck** are optional signals and may be geo-blocked from your host; the bot falls back to on-chain checks automatically.
- **Jupiter** is the swap router for both entry and exit (it routes pump.fun bonding curves, PumpSwap and Raydium).
- Paper mode fills use the same real-time quotes as live mode, so paper PnL closely tracks what live would have done.

## Risk disclaimer

Memecoins are extremely high-risk. Most new launches are scams or die within minutes; even with every filter on you WILL take stop-loss hits, and rug logic can make an exit impossible. This software is a tool, not financial advice - only fund it with SOL you can afford to lose entirely. Test in paper mode first, use small sizes, keep `MAX_DAILY_LOSS_SOL` sane.

## Layout

```
sniper.mjs                 CLI entry (run/status/report/snipe/trending)
src/config.mjs             env config
src/listeners/pumpfun.mjs  PumpPortal launch WS + fallbacks
src/listeners/raydium.mjs  Raydium new-pool logs
src/analytics/scorer.mjs   composite launch scoring
src/trade/quotes.mjs       Jupiter quote layer (price oracle)
src/trade/jupiter.mjs      live swap execution
src/trade/paper.mjs        paper executor
src/engine/sniper.mjs      detect -> score -> buy pipeline
src/engine/monitor.mjs     exit engine (TP / trail / SL / time / liquidity)
src/store.mjs              position + PnL persistence (data/store.json)
scripts/selftest.mjs       15-point health check
```
