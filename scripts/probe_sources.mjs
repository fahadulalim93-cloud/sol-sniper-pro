// Probe launch-detection sources: PumpPortal WS, RPC logsSubscribe (pump.fun program), Raydium logs
import WebSocket from 'ws';
import { Connection, PublicKey } from '@solana/web3.js';

const RPC_HTTP = process.env.RPC_HTTP_URL || 'https://api.mainnet-beta.solana.com';
const RPC_WS = (RPC_HTTP.replace('https://', 'wss://').replace('http://', 'ws://')) + '/';
const PUMPFUN_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14MjueEXTz8x';
const RAYDIUM_V4 = '675kPX9MHTjS2zt1qfr1NYHuZeLZf27VcH3iSSyUNdBz';

const pumpCount = { events: 0, mints: new Set() };
const rayCount = { events: 0 };

// --- 1. PumpPortal WS ---
function testPumpPortal() {
  return new Promise((resolve) => {
    try {
      const ws = new WebSocket('wss://pumpportal.fun/api/data', { handshakeTimeout: 8000 });
      const timer = setTimeout(() => { try { ws.close(); } catch {} resolve('pumpportal: timeout'); }, 20000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
        ws.send(JSON.stringify({ method: 'subscribeMigration' }));
        console.log('[pumpportal] WS open, subscribed newToken');
      });
      ws.on('message', (d) => {
        const s = d.toString().slice(0, 400);
        pumpCount.events++;
        if (pumpCount.events <= 3) console.log('[pumpportal] sample:', s);
        clearTimeout(timer);
        setTimeout(() => { try { ws.close(); } catch {} }, 100);
        resolve(`pumpportal: OK ${pumpCount.events} events`);
      });
      ws.on('error', (e) => { clearTimeout(timer); resolve(`pumpportal: ERR ${e.message}`); });
      ws.on('close', () => resolve(`pumpportal: closed after ${pumpCount.events} events`));
    } catch (e) { resolve(`pumpportal: EXC ${e.message}`); }
  });
}

// --- 2. RPC logsSubscribe on pump.fun program ---
function testRpcLogs() {
  return new Promise(async (resolve) => {
    try {
      const conn = new Connection(RPC_HTTP, 'confirmed');
      let got = 0;
      const sub = conn.onLogs(new PublicKey(PUMPFUN_PROGRAM), (logs) => {
        got++;
        const createish = (logs.logs || []).filter(l => /Instruction: Create|create/i.test(l));
        if (got <= 3) console.log('[rpclogs] sig:', logs.signature?.slice(0, 16), 'logs sample:', (logs.logs || []).slice(0, 4).join(' | ').slice(0, 200));
      }, 'confirmed');
      setTimeout(async () => {
        try { await sub(); } catch {}
        resolve(`rpclogs: ${got} log notifications in 20s`);
      }, 20000);
    } catch (e) { resolve(`rpclogs: ERR ${e.message}`); }
  });
}

// --- 3. Raydium logs (mentions new pool init) ---
function testRaydiumLogs() {
  return new Promise(async (resolve) => {
    try {
      const conn = new Connection(RPC_HTTP, 'confirmed');
      let got = 0;
      const sub = conn.onLogs(new PublicKey(RAYDIUM_V4), (logs) => {
        const init = (logs.logs || []).some(l => /RaydiumLogLevel.*(initialize|init_)/i.test(l));
        if (init) { got++; if (got <= 2) console.log('[raydium] pool init sig:', logs.signature?.slice(0, 20)); }
      }, 'confirmed');
      setTimeout(async () => {
        try { await sub(); } catch {}
        resolve(`raydium: ${got} new-pool inits in 20s`);
      }, 20000);
    } catch (e) { resolve(`raydium: ERR ${e.message}`); }
  });
}

const [a, b, c] = await Promise.all([testPumpPortal(), testRpcLogs(), testRaydiumLogs()]);
console.log('\n=== RESULTS ===');
console.log(a); console.log(b); console.log(c);
process.exit(0);
