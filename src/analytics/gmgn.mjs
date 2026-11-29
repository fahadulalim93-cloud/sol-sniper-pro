import { config } from '../config.mjs';
import { httpJson } from '../ratelimit.mjs';

const GMGN_QUOTATION = 'https://gmgn.ai/defi/quotation/v1';
const GMGN_API = 'https://api.gmgn.ai';

/**
 * GMGN analytics client (best-effort; often geo/Cloudflare-gated from datacenters).
 * Official API key supported via GMGN_API_KEY.
 */

export async function tokenSecurity(mint) {
  const headers = config.gmgnApiKey ? { Authorization: `Bearer ${config.gmgnApiKey}` } : {};
  const urls = [
    `${GMGN_API}/defi/quotation/v1/token_security_sol/${mint}`,
    `${GMGN_QUOTATION}/token_security_sol/${mint}`
  ];
  for (const u of urls) {
    try {
      const { ok, body } = await httpJson(u, { method: 'GET', headers }, { retries: 0, timeoutMs: 8000 });
      if (ok && body && (body.data || body.security)) {
        const d = body.data || body.security;
        return {
          liquidity: d.liquidity ?? null,
          top10HoldersPct: d.top_10_holder_rate != null ? d.top_10_holder_rate * 100 : (d.top_10_holder_pct ?? null),
          devHoldingPct: d.dev_token_percent != null ? d.dev_token_percent * 100 : (d.dev_holding_pct ?? null),
          mintRevoked: d.is_mint_revoked ?? null,
          freezeRevoked: d.is_freeze_revoked ?? null,
          rugged: d.rugged ?? null,
          source: 'gmgn'
        };
      }
    } catch { /* try next */ }
  }
  return null;
}

export async function trendingTokens({ timeframe = '24h', orderBy = 'volume' } = {}) {
  const headers = config.gmgnApiKey ? { Authorization: `Bearer ${config.gmgnApiKey}` } : {};
  const urls = [
    `${GMGN_API}/defi/quotation/v1/rank/sol/swaps/${timeframe}?orderby=${orderBy}&direction=desc`,
    `${GMGN_QUOTATION}/rank/sol/swaps/${timeframe}?orderby=${orderBy}&direction=desc`
  ];
  for (const u of urls) {
    try {
      const { ok, body } = await httpJson(u, { method: 'GET', headers }, { retries: 0, timeoutMs: 10000 });
      const list = body?.data?.rank || body?.data || body?.rank;
      if (ok && Array.isArray(list)) {
        return list.map(it => ({
          mint: it.token_address || it.address || (it.url ? String(it.url).split('/').pop() : null),
          symbol: it.symbol || '',
          name: it.name || '',
          liquidity: it.liquidity ?? null,
          volume24h: it.volume ?? it.recent_volume ?? null,
          priceChange24h: it.price_change24h ?? it.price_change_percent_24h ?? null
        })).filter(x => x.mint);
      }
    } catch { /* try next */ }
  }
  return null;
}
