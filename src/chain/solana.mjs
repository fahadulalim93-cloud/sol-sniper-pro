import { Connection, PublicKey, VersionedTransaction, Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { config, deriveWs } from '../config.mjs';
import { log } from '../logger.mjs';

export const WSOL = 'So11111111111111111111111111111111111111112';

let _conn = null;
export function connection() {
  if (!_conn) _conn = new Connection(config.rpcHttp, 'confirmed');
  return _conn;
}

let _keypair = null;
export function loadWallet() {
  if (_keypair) return _keypair;
  const raw = config.privateKey;
  if (!raw) throw new Error('PRIVATE_KEY not set. Add your wallet secret key to .env to go live.');
  try {
    let bytes;
    if (raw.trim().startsWith('[')) {
      const arr = JSON.parse(raw);
      if (arr.length !== 64) throw new Error(`private key array must have 64 bytes, got ${arr.length}`);
      bytes = Uint8Array.from(arr);
    } else {
      bytes = bs58.decode(raw.trim());
      if (bytes.length !== 64) throw new Error(`bs58 key must decode to 64 bytes, got ${bytes.length}`);
    }
    _keypair = Keypair.fromSecretKey(bytes);
    return _keypair;
  } catch (e) {
    throw new Error('Failed to parse PRIVATE_KEY: ' + e.message);
  }
}

/** Mint info: decimals + authority renounce status. */
export async function getMintInfo(mint) {
  try {
    const info = await connection().getParsedAccountInfo(new PublicKey(mint));
    const parsed = info?.value?.data?.parsed?.info;
    if (!parsed) return null;
    return {
      decimals: parsed.decimals,
      mintAuthority: parsed.mintAuthority,       // null => renounced
      freezeAuthority: parsed.freezeAuthority   // null => renounced
    };
  } catch (e) {
    log.warn(`[chain] getMintInfo ${mint.slice(0, 8)} failed: ${e.message}`);
    return null;
  }
}

export async function getSolBalance(pubkeyOrKeypair) {
  const pk = typeof pubkeyOrKeypair === 'string' ? new PublicKey(pubkeyOrKeypair) : pubkeyOrKeypair.publicKey;
  const lam = await connection().getBalance(pk);
  return lam / 1e9;
}

/** Poll confirmation for a transaction signature. */
export async function confirmSignature(sig, { timeoutMs = 60000 } = {}) {
  const conn = connection();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await conn.getSignatureStatuses([sig], { searchTransactionHistory: false });
      const val = res?.value?.[0];
      if (val && val.confirmationStatus === 'confirmed' || val?.confirmationStatus === 'finalized') {
        if (val.err) return { confirmed: true, failed: true, err: JSON.stringify(val.err) };
        return { confirmed: true, failed: false, err: null };
      }
      if (val && val.err) return { confirmed: true, failed: true, err: JSON.stringify(val.err) };
    } catch { /* transient RPC errors - keep polling */ }
    await new Promise(r => setTimeout(r, 3000));
  }
  return { confirmed: false, failed: null, err: 'timeout' };
}

export { VersionedTransaction };
