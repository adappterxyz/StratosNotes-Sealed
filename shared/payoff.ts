// The note's payoff rule in TypeScript, the same rule as contracts/Payoff.sol (integer arithmetic, 1/100 of a
// percent), and a replay of it on price history. test/payoff.test.ts checks the two against the same cases.

export interface Rule {
  couponBps: number;
  couponBarrierBps: number;
  autocallBps: number; // 0 = never
  autocallFrom: number;
  knockInBps: number;
  memoryCoupon: boolean;
  periods: number;
}

const ONE = 10_000;

/** The worst performer's level against its start price (10,000 = unchanged). */
export const worstLevel = (strikes: readonly number[], prices: readonly number[]): number =>
  Math.min(...strikes.map((s, i) => Math.floor((prices[i] * ONE) / s)));

/** One check: the coupon it pays per unit, the missed count after it, and whether (and at what) the note ends. */
export function observe(r: Rule, k: number, missed: number, worst: number) {
  let coupon = 0;
  let missedAfter = missed + 1;
  if (worst >= r.couponBarrierBps) {
    coupon = r.couponBps * (r.memoryCoupon ? missed + 1 : 1);
    missedAfter = 0;
  }
  let ended = false;
  let redemptionBps = 0;
  if (k < r.periods) {
    if (r.autocallBps !== 0 && k >= r.autocallFrom && worst >= r.autocallBps) {
      ended = true;
      redemptionBps = ONE;
    }
  } else {
    ended = true;
    redemptionBps = worst >= r.knockInBps ? ONE : Math.min(worst, ONE);
  }
  return { coupon, missedAfter, ended, redemptionBps };
}

/** A whole note on a given path: `levels[k-1]` is the worst performer's level at check k. */
export function simulate(r: Rule, levels: readonly number[]) {
  let missed = 0;
  let coupons = 0;
  let paidChecks = 0;
  for (let k = 1; k <= r.periods; k++) {
    const o = observe(r, k, missed, levels[k - 1]);
    missed = o.missedAfter;
    coupons += o.coupon;
    if (o.coupon > 0) paidChecks += 1;
    if (o.ended) return { endedAt: k, calledEarly: k < r.periods, couponsBps: coupons, redemptionBps: o.redemptionBps, totalBps: coupons + o.redemptionBps, paidChecks };
  }
  throw new Error('a note always ends at its last check');
}

/** Daily prices, oldest first: [unix seconds, USD price]. */
export type DailySeries = ReadonlyArray<readonly [number, number]>;

export interface Backtest {
  starts: number;
  from: number;
  to: number;
  calledEarly: number;
  allCoupons: number;
  loss: number;
  avgTotal: number;
  worstTotal: number;
  bestTotal: number;
}

/**
 * The rule replayed from every past day the history allows, with checks `daysBetween` days apart: the start price is
 * that day's. A summary of the past, not a forecast. Null when the history is too short for `minStarts` starts.
 */
export function backtest(r: Rule, series: readonly DailySeries[], daysBetween: number, minStarts = 5): Backtest | null {
  const DAY = 86_400;
  if (!series.length || series.some((s) => !s.length) || daysBetween < 1) return null;
  const byDay = series.map((s) => new Map(s.map(([t, px]) => [Math.floor(t / DAY), px])));
  const first = Math.max(...byDay.map((m) => Math.min(...m.keys())));
  const last = Math.min(...byDay.map((m) => Math.max(...m.keys())));
  const out: Backtest = { starts: 0, from: 0, to: 0, calledEarly: 0, allCoupons: 0, loss: 0, avgTotal: 0, worstTotal: Infinity, bestTotal: -Infinity };
  let sum = 0;
  for (let d = first; d + r.periods * daysBetween <= last; d++) {
    const strikes = byDay.map((m) => m.get(d));
    const rows = Array.from({ length: r.periods }, (_, k) => byDay.map((m) => m.get(d + (k + 1) * daysBetween)));
    // A day with no price is left out, never filled in.
    if (strikes.some((x) => !x) || rows.some((row) => row.some((x) => !x))) continue;
    const res = simulate(r, rows.map((row) => worstLevel(strikes as number[], row as number[])));
    if (!out.starts) out.from = d * DAY;
    out.to = d * DAY;
    out.starts += 1;
    if (res.calledEarly) out.calledEarly += 1;
    if (res.paidChecks === res.endedAt) out.allCoupons += 1;
    if (res.redemptionBps < ONE) out.loss += 1;
    out.worstTotal = Math.min(out.worstTotal, res.totalBps);
    out.bestTotal = Math.max(out.bestTotal, res.totalBps);
    sum += res.totalBps;
  }
  if (out.starts < minStarts) return null;
  out.avgTotal = sum / out.starts;
  return out;
}
