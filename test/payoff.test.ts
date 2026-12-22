// node --test test/payoff.test.ts   — the same cases as test/Payoff.t.sol, plus the replay and the second-source rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { backtest, observe, simulate, worstLevel, type Rule } from '../shared/payoff.ts';
import { secondSourceHold, usMarketOpen } from '../shared/market.ts';

const rule = (memoryCoupon = true): Rule => ({ couponBps: 250, couponBarrierBps: 7000, autocallBps: 10000, autocallFrom: 2, knockInBps: 6000, memoryCoupon, periods: 4 });

test('worst level takes the lower performer', () => {
  assert.equal(worstLevel([400e6, 100e6], [380e6, 110e6]), 9500);
  assert.equal(worstLevel([400e6, 100e6], [440e6, 59e6]), 5900);
});
test('coupon at the line, none below it', () => {
  assert.deepEqual(observe(rule(), 1, 0, 7000), { coupon: 250, missedAfter: 0, ended: false, redemptionBps: 0 });
  assert.deepEqual(observe(rule(), 1, 0, 6999), { coupon: 0, missedAfter: 1, ended: false, redemptionBps: 0 });
});
test('memory pays missed coupons', () => {
  assert.equal(observe(rule(), 3, 2, 8000).coupon, 750);
  assert.equal(observe(rule(false), 3, 2, 8000).coupon, 250);
});
test('early redemption only from its first check', () => {
  assert.equal(observe(rule(), 1, 0, 12000).ended, false);
  assert.deepEqual(observe(rule(), 2, 0, 10000), { coupon: 250, missedAfter: 0, ended: true, redemptionBps: 10000 });
  assert.equal(observe(rule(), 2, 0, 9999).ended, false);
});
test('maturity: in full at the barrier, the worst level below it', () => {
  assert.equal(observe(rule(), 4, 1, 6000).redemptionBps, 10000);
  assert.equal(observe(rule(), 4, 1, 5999).redemptionBps, 5999);
  assert.deepEqual(observe(rule(), 4, 1, 13000), { coupon: 500, missedAfter: 0, ended: true, redemptionBps: 10000 });
});
test('a whole note', () => {
  assert.deepEqual(simulate(rule(), [6500, 10070]), { endedAt: 2, calledEarly: true, couponsBps: 500, redemptionBps: 10000, totalBps: 10500, paidChecks: 1 });
  assert.equal(simulate(rule(), [9000, 9000, 9000, 5000]).totalBps, 750 + 5000);
});
test('replay on history', () => {
  const day = (i: number) => 1_780_000_000 + i * 86_400;
  const flat = Array.from({ length: 30 }, (_, i) => [day(i), 100] as const);
  const falling = Array.from({ length: 30 }, (_, i) => [day(i), 100 - i * 3] as const);
  const up = backtest(rule(), [flat], 2)!;
  assert.equal(up.calledEarly, up.starts); // flat prices: called at check 2 every time
  assert.equal(up.avgTotal, 10500);
  const down = backtest(rule(), [flat, falling], 2)!;
  assert.ok(down.loss > 0 && down.worstTotal < 10000);
  assert.equal(backtest(rule(), [flat.slice(0, 6)], 2), null); // too short
});
test('second source: agreement, disagreement, stale, missing', () => {
  const sat = Date.UTC(2026, 11, 19, 15) / 1000; // a Saturday: 2% limit
  const tue = Date.UTC(2026, 11, 22, 15) / 1000; // a Tuesday 10:00 New York: 3% limit
  assert.equal(usMarketOpen(sat), false);
  assert.equal(usMarketOpen(tue), true);
  assert.equal(secondSourceHold(100, { price: 101.5, at: sat - 60 }, sat), null);
  assert.match(secondSourceHold(100, { price: 102.5, at: sat - 60 }, sat)!, /disagree/);
  assert.equal(secondSourceHold(100, { price: 102.5, at: tue - 60 }, tue), null);
  assert.match(secondSourceHold(100, { price: 100, at: tue - 2000 }, tue)!, /old/);
  assert.match(secondSourceHold(100, undefined, tue)!, /no price/);
});
