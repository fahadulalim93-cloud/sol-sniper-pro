import { Connection, PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';
import { config, deriveWs } from '../config.mjs';
import { log } from '../logger.mjs';

const RAYDIUM_V4 = '675kPX9MHTjS2zt1qfr1NYHuZeLZf27VcH3iSSyUNdBz';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbqKP1CWGkd7mCNspQWPXkX';

/**
 * Raydium new-pool listener via raw JSON-RPC logsSubscribe over WebSocket.
 * On pool init, extracts the non-SOL mint from the parsed transaction.
 * Works best with a dedicated RPC (Helius/QuickNode); public RPC may not push logs.
 */
export function startRaydiumListener(onNewPool) {
  let stopped = false;
  let ws = null;
  let reconnectDelay = 5000;
  const seenPools = new Set();

  const wsUrl = config.rpcWs || deriveWs(config.rpcHttp);

  async function parseMintFromTx(sig) {
    try {
      const conn = new Connection(config.rpcHttp, 'confirmed');
      const tx = await conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0 });
      if (!tx) return null;
      const mints = [];
      for (const ix of tx.transaction.message.instructions || []) {
        const anyIx = ix;
        if (anyIx.parsed && anyIx.parsed.type === 'initializeMint2' && anyIx.program === 'spl-token') {
          mints.push(anyIx.parsed.info.mint);
        }
      }
      return mints.find(m => m && m !== 'So11111111111111111111111111111111111111112') || mints[0] || null;
    } catch (e) {
      log.warn(`[raydium] tx parse failed: ${e.message}`);
      return null;
    }
  }

  function connect() {
    if (stopped) return;
    try {
      ws = new WebSocket(wsUrl, { handshakeTimeout: 10000 });
    } catch (e) {
      log.warn(`[raydium] ws construction failed: ${e.message}`);
      return setTimeout(connect, reconnectDelay);
    }

    ws.on('open', () => {
      reconnectDelay = 5000;
      const params = [
        { mentions: [RAYDIUM_V4] },
        { commitment: 'confirmed' }
      ];
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'logsSubscribe', params }));
    });

    ws.on('message', async (d) => {
      try {
        const msg = JSON.parse(d.toString());
        if (msg.id === 1) {
          if (msg.error) {
            // retry with alternate param shape
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'logsSubscribe', params: [{ mentions: [RAYDIUM_V4] }, 'confirmed'] }));
            return;
          }
          log.ok('[raydium] subscribed to new pool logs');
          return;
        }
        if (msg.id === 2) {
          if (msg.error) { log.warn(`[raydium] subscribe rejected: ${msg.error.message}`); return; }
          log.ok('[raydium] subscribed to new pool logs (alt)');
          return;
        }
        const logs = msg.params?.result?.logs;
        const signature = msg.params?.result?.signature;
        if (!logs || !signature) return;
        const initLog = logs.some(l => /RaydiumLogLevel.*(initialize|init_)/i.test(l));
        if (!initLog || seenPools.has(signature)) return;
        seenPools.add(signature);
        if (seenPools.size > 2000) seenPools.clear();
        const mint = await parseMintFromTx(signature);
        if (!mint) return;
        onNewPool({
          source: 'raydium',
          mint,
          symbol: '',
          name: '',
          creator: null,
          devBuySol: 0,
          liquiditySol: 0,
          marketCapSol: 0,
          signature,
          raw: null
        });
      } catch (e) {
        log.warn(`[raydium] message error: ${e.message}`);
      }
    });

    ws.on('error', (e) => {
      log.warn(`[raydium] ws error: ${e.message}`);
    });
    ws.on('close', () => {
      if (stopped) return;
      reconnectDelay = Math.min(reconnectDelay * 1.5, 60000);
      setTimeout(connect, reconnectDelay);
    });
  }
  connect();

  return { stop: () => { stopped = true; try { ws && ws.close(); } catch {} } };
}
