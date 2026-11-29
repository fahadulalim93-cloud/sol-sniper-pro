// Observe PumpPortal newToken events + raw RPC WS logsSubscribe
import WebSocket from 'ws';

const PUMPFUN_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14MjueEXTz8x';

// --- PumpPortal: wait for a REAL newToken event ---
function pumpPortalReal() {
  return new Promise((resolve) => {
    let done = false;
    const ws = new WebSocket('wss://pumpportal.fun/api/data', { handshakeTimeout: 8000 });
    ws.on('open', () => {
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      console.log('[pumpportal] subscribed newToken, waiting for launches...');
    });
    ws.on('message', (d) => {
      try {
        const ev = JSON.parse(d.toString());
        if (ev.message && /subscribed/i.test(ev.message || '')) return; // ack
        console.log('[pumpportal] EVENT keys:', Object.keys(ev).join(','), '| txType:', ev.txType || ev.type || ev.event);
        console.log('[pumpportal] full:', d.toString().slice(0, 700));
        if (!done) { done = true; setTimeout(() => { try { ws.close(); } catch {} resolve('got event'); }, 2500); }
      } catch (e) { console.log('[pumpportal] parse err', e.message); }
    });
    ws.on('error', (e) => resolve('pumpportal error: ' + e.message));
    setTimeout(() => { if (!done) { try { ws.close(); } catch {} resolve('pumpportal: no launch in 45s'); } }, 45000);
  });
}

// --- Raw RPC WS logsSubscribe ---
function rawRpcWs() {
  return new Promise((resolve) => {
    const ws = new WebSocket('wss://api.mainnet-beta.solana.com/', { handshakeTimeout: 8000 });
    const id = 1;
    ws.on('open', () => {
      console.log('[rpcws] open, sending logsSubscribe...');
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'logsSubscribe', params: [{ mentions: [PUMPFUN_PROGRAM] }, 'confirmed'] }));
    });
    ws.on('message', (d) => {
      const s = d.toString().slice(0, 250);
      if (s.includes('result')) { console.log('[rpcws] sub ack:', s.slice(0, 120)); return; }
      console.log('[rpcws] NOTIFICATION:', s);
    });
    ws.on('error', (e) => resolve('rpcws error: ' + e.message));
    ws.on('close', () => resolve('rpcws closed'));
    setTimeout(() => { try { ws.close(); } catch {}; resolve('rpcws done'); }, 45000);
  });
}

const [a, b] = await Promise.all([pumpPortalReal(), rawRpcWs()]);
console.log('\n=== RESULT ===');
console.log(a);
console.log(b);
process.exit(0);
