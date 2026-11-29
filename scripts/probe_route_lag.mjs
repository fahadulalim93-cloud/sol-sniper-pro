// Measure: how long after a pump.fun launch does the Jupiter route appear?
import WebSocket from 'ws';
import { httpJson } from '../src/ratelimit.mjs';

const JUP = 'https://api.jup.ag/swap/v1/quote';

function waitLaunch() {
  return new Promise((resolve) => {
    const ws = new WebSocket('wss://pumpportal.fun/api/data', { handshakeTimeout: 8000 });
    ws.on('open', () => ws.send(JSON.stringify({ method: 'subscribeNewToken' })));
    ws.on('message', (d) => {
      try {
        const ev = JSON.parse(d.toString());
        if (ev.mint && ev.txType === 'create') {
          try { ws.close(); } catch {}
          resolve(ev);
        }
      } catch {}
    });
    ws.on('error', () => resolve(null));
    setTimeout(() => { try { ws.close(); } catch {}; resolve(null); }, 60000);
  });
}

const ev = await waitLaunch();
if (!ev) { console.log('no launch seen in 60s'); process.exit(1); }
console.log(`LAUNCH: ${ev.symbol} ${ev.mint} devBuy=${ev.solAmount} liq=${ev.vSolInBondingCurve} SOL`);
const t0 = Date.now();

let delayS = null;
while (Date.now() - t0 < 120000) {
  try {
    const qs = new URLSearchParams({
      inputMint: 'So11111111111111111111111111111111111111112',
      outputMint: ev.mint,
      amount: String(Math.floor(0.01 * 1e9)),
      slippageBps: '1000'
    });
    const { ok, status, body } = await httpJson(`${JUP}?${qs}`, { method: 'GET' }, { retries: 0, timeoutMs: 8000 });
    if (ok && body && body.outAmount) {
      delayS = (Date.now() - t0) / 1000;
      console.log(`ROUTE APPEARED after ${delayS.toFixed(1)}s | outAmount=${body.outAmount} impact=${body.priceImpactPct}`);
      break;
    } else {
      console.log(`t+${((Date.now() - t0) / 1000).toFixed(0)}s no route (HTTP ${status})`);
    }
  } catch (e) { console.log('poll err', e.message); }
  await new Promise(r => setTimeout(r, 3000));
}
if (delayS === null) console.log('NO ROUTE in 120s');
process.exit(0);
