// node --test test/payoff.test.ts   — the same cases as test/Payoff.t.sol, plus the replay and the second-source rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { backtest, observe, simulate, worstLevel, type Rule } from '../shared/payoff.ts';
import { disruptionHold, fixingReadings, median, secondSourceHold, usMarketOpen } from '../shared/market.ts';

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

test('fixing: the median ignores a short spike; a violent move postpones, twice at most', () => {
  const now = 1_800_000_000;
  const cmc = [{ price: 99, at: now - 1500 }, { price: 400, at: now - 780 }, { price: 401, at: now - 480 }, { price: 402, at: now - 180 }];
  // Atlas spikes to 420 for a moment: the fixing stays with the prices that held.
  const spike = fixingReadings(420, cmc, now);
  assert.deepEqual(spike, [420, 400, 401, 402]);
  assert.equal(median(spike), 401);
  assert.equal(median([400]), 400);
  assert.equal(disruptionHold([400, 401, 402, 403], now, now), null);
  assert.match(disruptionHold([400, 401, 402, 430], now - 60, now) ?? '', /postponed/);
  assert.equal(disruptionHold([400, 401, 402, 430], now - 1800, now), null);
});

test('alert emails state the payment amounts', async () => {
  const { checkEmail, defaultEmail, endedEmail, missedEmail, paidEmail } = await import('../shared/alert-emails.ts');
  const note = { id: 3, symbols: ['TSLAB'], periods: 4, couponBarrierBps: 7000, knockInBps: 6000, stockDelivery: true, stockSymbol: 'cTSLAB' };
  const coupon = checkEmail(note, 'https://x', 2, 9500, 500, 1_250_000000n);
  assert.match(coupon.subject, /coupon of 62\.50 cUSDC ready to collect/);
  assert.match(checkEmail(note, 'https://x', 1, 6500, 0, 1_250_000000n).subject, /no coupon at check 1/);
  const ended = endedEmail(note, 'https://x', 4, 5000, 250, 5000, 400_000000n, 200_000000n);
  assert.match(ended.subject, /ended: 210\.00 cUSDC to collect/);
  assert.match(ended.text, /you can take 1\.0000 cTSLAB/);
  assert.match(paidEmail(note, 'https://x', 30_000000n, 600_000000n, 0n).subject, /paid 30\.00 cUSDC, 600\.00 cUSDC still due in cash/);
  // a missed coupon of 2.5% on 150: 3.75, with the end of the grace period
  const missed = missedEmail(note, 'https://x', 1, 250, 150_000000n, 1_800_000_000);
  assert.match(missed.subject, /payment of 3\.75 cUSDC missed/);
  assert.match(missed.text, /until 2027-01-15 08:00 UTC/);
  // a default: 150 units owed 102.5% each, paid 26.82% in cash and 73.18% in stock at 400.00, as the contract computes it
  const dflt = defaultEmail(note, 'https://x', 10250, 150_000000n, 2682, 7318, 40000n);
  assert.match(dflt.subject, /your share is 41\.24 cUSDC and 0\.2813 cTSLAB/);
  assert.match(dflt.text, /You are owed 153\.75 cUSDC/);
  assert.doesNotMatch(dflt.text, /is not paid/);
  assert.match(defaultEmail(note, 'https://x', 10250, 150_000000n, 2682, 5000, 40000n).text, /23\.18% of what holders are owed is not paid/);
  assert.match(paidEmail(note, 'https://x', 0n, 0n, 598200n).subject, /paid 0\.5982 cTSLAB/);
});
