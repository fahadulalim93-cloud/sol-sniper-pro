import { httpJson } from '../ratelimit.mjs';

/**
 * RugCheck.xyz public report (best-effort; may be unreachable from some datacenters).
 */
export async function tokenReport(mint) {
  try {
    const { ok, body } = await httpJson(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`,
      { method: 'GET' }, { retries: 0, timeoutMs: 8000 });
    if (ok && body) {
      const risks = Array.isArray(body.risks) ? body.risks : [];
      return {
        score: body.score ?? body.score_normalised ?? null,
        riskCount: risks.length,
        riskNames: risks.map(r => r.name).filter(Boolean).slice(0, 5),
        rugged: body.rugged ?? false,
        source: 'rugcheck'
      };
    }
  } catch { /* unreachable - fine */ }
  return null;
}
