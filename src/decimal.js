/**
 * Exact non-negative decimal counters for lifetime totals.
 *
 * Numbers are fine for the 24-hour window, but lifetime totals must survive
 * beyond Number.MAX_SAFE_INTEGER. These helpers keep every count as decimal
 * text and add it with a base-1e9 carry algorithm (schoolbook vertical addition,
 * nine digits per column). No external runtime or dependency is needed.
 */

const BASE = 1_000_000_000;
const CHUNK = 9;

export function decimalString(value) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TypeError('decimal counters must be non-negative');
    return value.toString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError('decimal counters must be finite and non-negative');
    }
    // Convert through BigInt so very large (but already integer) counters do
    // not throw. Numbers above 2^53 may have lost precision at the source, but
    // the ledger must keep working rather than dropping the whole record.
    return BigInt(Math.trunc(value)).toString();
  }
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new TypeError('decimal counters must contain digits only');
  }
  return text.replace(/^0+(?=\d)/, '');
}

export function addDecimalStrings(a, b) {
  const left = decimalString(a);
  const right = decimalString(b);

  // Fast path: two values shorter than 16 digits are exact JavaScript integers,
  // and their sum (at most 2e15) still fits below Number.MAX_SAFE_INTEGER. This
  // covers virtually every per-request counter update; only genuinely huge
  // lifetime totals pay for the chunked vertical addition below.
  if (left.length <= 15 && right.length <= 15) {
    return String(Number(left) + Number(right));
  }

  let i = left.length;
  let j = right.length;
  let carry = 0;
  const chunks = [];

  while (i > 0 || j > 0 || carry > 0) {
    const startI = Math.max(0, i - CHUNK);
    const startJ = Math.max(0, j - CHUNK);
    const leftChunk = i > 0 ? Number(left.slice(startI, i)) : 0;
    const rightChunk = j > 0 ? Number(right.slice(startJ, j)) : 0;
    const sum = leftChunk + rightChunk + carry;
    chunks.push(String(sum % BASE).padStart(CHUNK, '0'));
    carry = Math.floor(sum / BASE);
    i = startI;
    j = startJ;
  }

  const joined = chunks.reverse().join('').replace(/^0+(?=\d)/, '');
  return joined || '0';
}

export function decimalRatio(numerator, denominator, decimals = 4) {
  const d = decimalString(denominator);
  if (d === '0') return 0;
  const factor = 10n ** BigInt(Math.max(0, Math.min(8, Math.trunc(decimals))));
  const value = (BigInt(decimalString(numerator)) * factor) / BigInt(d);
  return Math.min(1, Number(value) / Number(factor));
}

export function decimalIsZero(value) {
  return decimalString(value) === '0';
}
