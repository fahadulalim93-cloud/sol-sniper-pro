const COLORS = { reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', white: '\x1b[37m' };

const ts = () => new Date().toISOString().slice(11, 23);

function out(level, color, args) {
  const parts = args.map(a => (typeof a === 'string' ? a : typeof a === 'bigint' ? a.toString() : JSON.stringify(a))).join(' ');
  console.log(`${COLORS.dim}[${ts()}]${COLORS.reset} ${color}${level.padEnd(5)}${COLORS.reset} ${parts}`);
}

export const log = {
  info: (...a) => out('INFO', COLORS.cyan, a),
  ok: (...a) => out(' OK ', COLORS.green, a),
  warn: (...a) => out('WARN', COLORS.yellow, a),
  error: (...a) => out(' ERR', COLORS.red, a),
  trade: (...a) => out('TRADE', COLORS.magenta, a),
  plain: (...a) => console.log(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
};

export function fmtPct(x) {
  if (x === null || x === undefined || isNaN(x)) return '-';
  const v = Number(x);
  return (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
}

export function fmtSol(x, digits = 4) {
  if (x === null || x === undefined || isNaN(Number(x))) return '-';
  return Number(x).toFixed(digits) + ' SOL';
}

export function shortMint(m) {
  if (!m) return '-';
  return m.length > 14 ? m.slice(0, 6) + '..' + m.slice(-4) : m;
}
