import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDecimalStrings,
  decimalIsZero,
  decimalRatio,
  decimalString,
} from '../src/decimal.js';

test('normalizes decimal counters', () => {
  assert.equal(decimalString(0), '0');
  assert.equal(decimalString(42), '42');
  assert.equal(decimalString('000123'), '123');
  assert.equal(decimalString(0n), '0');
  assert.equal(decimalIsZero('000'), true);
  assert.throws(() => decimalString('12x'));
  assert.throws(() => decimalString(-1));
});

test('adds with carries like vertical addition', () => {
  assert.equal(addDecimalStrings('0', '0'), '0');
  assert.equal(addDecimalStrings('999', '1'), '1000');
  assert.equal(addDecimalStrings('9'.repeat(18), '1'), '1' + '0'.repeat(18));
  assert.equal(addDecimalStrings('12345678901234567890', '98765432109876543210'), '111111111011111111100');
  assert.equal(addDecimalStrings('00099', '00001'), '100');
});

test('keeps exact precision beyond Number.MAX_SAFE_INTEGER', () => {
  const expected = '18014398509481982';
  assert.equal(addDecimalStrings('9007199254740991', '9007199254740991'), expected);
  const odd = addDecimalStrings(expected, '1');
  assert.equal(odd, '18014398509481983');
  assert.notEqual(String(Number(odd)), odd);
});

test('accepts unsafe integer numbers instead of throwing', () => {
  // Counters can arrive as plain JSON numbers that exceed 2^53; the ledger
  // must keep working (converting the already-rounded value via BigInt)
  // rather than dropping the whole record.
  const huge = 9_007_199_254_740_993; // > Number.MAX_SAFE_INTEGER
  assert.equal(decimalString(huge), '9007199254740992');
  assert.equal(addDecimalStrings(huge, '7'), '9007199254740999');
});

test('computes an exact bounded cache ratio from strings', () => {
  assert.equal(decimalRatio('50', '100'), 0.5);
  assert.equal(decimalRatio('1', '3'), 0.3333);
  assert.equal(decimalRatio('99999999999999999999', '100000000000000000000'), 0.9999);
  assert.equal(decimalRatio('5', '0'), 0);
});
