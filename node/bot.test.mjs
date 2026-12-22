import { test } from 'node:test';
import assert from 'node:assert/strict';
import { momentum, targetWeight, orderQty, CONFIG } from './bot.mjs';

test('momentum sign and magnitude', () => {
  assert.ok(Math.abs(momentum([100, 110], 1) - 0.1) < 1e-9);
  assert.equal(momentum([100], 5), 0);
});
test('target weight is signed, capped, and small on weak signals', () => {
  const up = Array.from({length: 200}, (_, i) => 100 * Math.pow(1.001, i));
  const down = [...up].reverse();
  const cap = CONFIG.maxGross / CONFIG.symbols.length;
  assert.ok(targetWeight(up) > 0 && targetWeight(up) <= cap + 1e-12);
  assert.ok(targetWeight(down) < 0 && targetWeight(down) >= -cap - 1e-12);
  assert.equal(targetWeight(Array(200).fill(100)), 0);
});
test('order qty converts notional at price', () => {
  assert.equal(orderQty(1000, 250, 6), '4.000000');
});
