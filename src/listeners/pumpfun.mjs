import WebSocket from 'ws';
import { log } from '../logger.mjs';
import { httpJson } from '../ratelimit.mjs';

/**
 * Pump.fun launch listener.
 * Primary: PumpPortal real-time WS (token creation events with launch metadata).
 * Fallbacks: RPC logsSubscribe (works with Helius/paid RPC), pump.fun frontend API poll.
 */

const PP_WS = 'wss://pumpportal.fun/api/data';

export function startPumpfunListener(onLaunch) {
  let closedByUs = false;
  let reconnectDelay = 3000;

  function connect() {
    if (closedByUs) return;
    let ws;
    try {
      ws = new WebSocket(PP_WS, { handshakeTimeout: 10000 });
    } catch (e) {
      log.warn(`[pumpfun] WS construction failed: ${e.message}`);
      return setTimeout(connect, reconnectDelay);
    }

    ws.on('open', () => {
      reconnectDelay = 3000;
      log.ok('[pumpfun] PumpPortal connected - watching launches');
      try {
        ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      } catch {}
    });

    ws.on('message', (d) => {
      let ev;
      try { ev = JSON.parse(d.toString()); } catch { return; }
      if (typeof ev.message === 'string' && ev.message.includes('subscribed')) return; // ack
      const mint = ev.mint || ev.tokenCA || ev.mintAddress || ev.address;
      if (!mint || typeof mint !== 'string') return;
      onLaunch({
        source: 'pumpfun',
        mint,
        symbol: ev.symbol || ev.ticker || '',
        name: ev.name || '',
        creator: ev.traderPublicKey || ev.creator || null,
        devBuySol: ev.solAmount || 0,                        // dev's initial buy (SOL)
        liquiditySol: ev.vSolInBondingCurve || 0,            // virtual SOL reserves
        virtualTokenReserves: ev.vTokensInBondingCurve || 0,
        marketCapSol: ev.marketCapSol || 0,
        signature: ev.signature || null,
        raw: ev
      });
    });

    ws.on('error', (e) => {
      log.warn(`[pumpfun] PumpPortal error: ${e.message} - will retry`);
    });
    ws.on('close', () => {
      if (closedByUs) return;
      reconnectDelay = Math.min(reconnectDelay * 1.5, 30000);
      setTimeout(connect, reconnectDelay);
    });
  }

  connect();
  return { stop: () => { closedByUs = true; } };
}

// ---- Fallback: pump.fun frontend API poll (works off some networks, blocked on others) ----
export function startPumpfunPolling(onLaunch, { intervalSec = 4 } = {}) {
  const seen = new Set();
  let stopped = false;
  async function poll() {
    if (stopped) return;
    try {
      const { ok, body } = await httpJson(
        'https://frontend-api.pump.fun/coins/list-new?offset=0&limit=25&sort=created&includeNsfw=false',
        { method: 'GET' }, { retries: 0, timeoutMs: 10000 });
      if (ok && Array.isArray(body)) {
        for (const c of body.slice().reverse()) {
          const mint = c.mintAddress || c.mint || c.id;
          if (!mint || seen.has(mint)) continue;
          seen.add(mint);
          if (seen.size > 3000) for (const k of seen) { if (seen.size > 2000) seen.delete(k); else break; }
          onLaunch({
            source: 'pumpfun-poll',
            mint,
            symbol: c.symbol || '',
            name: c.name || '',
            creator: c.creator || null,
            devBuySol: 0,
            liquiditySol: 0,
            marketCapSol: 0,
            signature: null,
            raw: null
          });
        }
      }
    } catch { /* silently retry on next tick */ }
    if (!stopped) setTimeout(poll, intervalSec * 1000);
  }
  poll();
  return { stop: () => { stopped = true; } };
}
