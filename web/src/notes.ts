// A note as the app reads it from the contract, and the words used to describe it.
import type { Address, Hex } from 'viem';
import { read } from './chain';
import { feedById } from '../../shared/feeds';
import type { Rule } from '../../shared/payoff';

export type Note = {
  id: number; issuer: Address; auditor: Address; cap: bigint; feeds: number[]; couponBps: number; couponBarrierBps: number;
  autocallBps: number; autocallFrom: number; knockInBps: number; memoryCoupon: boolean; periods: number; subscribeUntil: number;
  periodSeconds: number; stockHaircutBps: number; collateralRatioBps: number; settlementLag: number; grace: number; notifier: Address;
  stockDelivery: boolean; finalPrice: number; subscribers: number; strikes: number[]; levels: number[]; cumCouponBps: number[];
  missed: number; ended: boolean; redemptionBps: number; endedAt: number; totalRevealed: boolean;
  paidThrough: number; missedCheck: number; marginCallAt: number; defaulted: boolean; released: boolean;
  raised: Hex; proceeds: Hex; cash: Hex; outstanding: Hex; due: Hex; stock: Hex; investors: Address[];
  /** The yes/no tests waiting for their answer to be posted, and the total owed after a default. */
  fundedAsk: Hex; fundedObs: number; fundedAt: number; marginAsk: Hex; marginAt: number; owed: Hex;
  /** How a defaulted note pays, once settled. */
  split: { settled: boolean; cashBps: number; stockBps: number; cents: number; leftCash: bigint; leftStock: bigint };
};
export type Holding = { units: Hex; received: Hex; owed: Hex; stockReceived: Hex; claimedObs: number; subscribed: boolean; redeemed: boolean };
/** A sealed figure on screen: still sealed, opened to a value, or refused. */
export type Seal = { state: 'sealed' } | { state: 'busy' } | { state: 'open'; value: bigint } | { state: 'refused' };

export const NO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO = `0x${'0'.repeat(64)}`;
export const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const pct = (bps: number, digits = 2) => `${(bps / 100).toFixed(digits).replace(/\.?0+$/, '')}%`;
export const price = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const symbolsOf = (feeds: number[]) => feeds.map((f) => feedById(f)?.symbol ?? `#${f}`);
export const namesOf = (feeds: number[]) => feeds.map((f) => feedById(f)?.name ?? `#${f}`);
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export async function loadNote(id: number): Promise<Note> {
  const [t, p, s, investors, c, d] = await Promise.all([read('terms', [BigInt(id)]), read('progress', [BigInt(id)]), read('totals', [BigInt(id)]), read('investorsOf', [BigInt(id)]), read('checks', [BigInt(id)]), read('defaultPay', [BigInt(id)])]);
  return {
    id, issuer: p.issuer, auditor: t.auditor, cap: t.cap, feeds: [...t.feeds], couponBps: t.couponBps, couponBarrierBps: t.couponBarrierBps,
    autocallBps: t.autocallBps, autocallFrom: t.autocallFrom, knockInBps: t.knockInBps, memoryCoupon: t.memoryCoupon, periods: t.periods,
    subscribeUntil: Number(t.subscribeUntil), periodSeconds: t.periodSeconds, stockHaircutBps: t.stockHaircutBps,
    collateralRatioBps: t.collateralRatioBps, settlementLag: t.settlementLag, grace: t.grace, notifier: t.notifier, stockDelivery: t.stockDelivery,
    finalPrice: Number(p.finalPrice) / 1e6, subscribers: p.subscribers,
    strikes: p.strikes.map((x: bigint) => Number(x) / 1e6), levels: [...p.levels], cumCouponBps: [...p.cumCouponBps], missed: p.missed,
    ended: p.ended, redemptionBps: p.redemptionBps, endedAt: Number(p.endedAt), totalRevealed: p.totalRevealed,
    paidThrough: p.paidThrough, missedCheck: p.missedCheck, marginCallAt: Number(p.marginCallAt), defaulted: p.defaulted, released: p.released,
    raised: s.raised, proceeds: s.proceeds, cash: s.cash, outstanding: s.outstanding, due: s.due, stock: s.stock, investors,
    fundedAsk: c.funded, fundedObs: c.fundedObs, fundedAt: Number(c.fundedAt), marginAsk: c.margin, marginAt: Number(c.marginAt), owed: c.owed,
    split: { settled: d.settled, cashBps: d.cashBps, stockBps: d.stockBps, cents: Number(d.cents), leftCash: d.leftCash, leftStock: d.leftStock },
  };
}

export type RuleLike = Pick<Note, 'couponBps' | 'couponBarrierBps' | 'autocallBps' | 'autocallFrom' | 'knockInBps' | 'memoryCoupon' | 'periods'>;
export const ruleOf = (n: RuleLike): Rule => ({
  couponBps: n.couponBps, couponBarrierBps: n.couponBarrierBps, autocallBps: n.autocallBps, autocallFrom: n.autocallFrom,
  knockInBps: n.knockInBps, memoryCoupon: n.memoryCoupon, periods: n.periods,
});

export function duration(s: number) {
  if (s % 86400 === 0) return `${s / 86400} day${s === 86400 ? '' : 's'}`;
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} h`;
  return s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;
}
export const when = (ts: number) => new Date(ts * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** The note's name, in the main product's words: "Income while Tesla holds 70%". */
export const titleOf = (feeds: number[], couponBarrierBps: number) => {
  const names = namesOf(feeds);
  return `Income while ${list(names)} ${names.length > 1 ? 'hold' : 'holds'} ${pct(couponBarrierBps)}`;
};
export const subjectOf = (feeds: number[]) => (feeds.length > 1 ? 'the weaker one' : namesOf(feeds)[0]);
export const describe = (n: RuleLike, names: string) =>
  `Pays ${pct(n.couponBps)} at each of ${n.periods} checks while ${names} ${n.couponBarrierBps ? `holds ${pct(n.couponBarrierBps)} of its start price` : ''}` +
  `${n.memoryCoupon ? '; a missed coupon is paid with the next one earned' : ''}. ` +
  (n.autocallBps ? `Ends early, repaid in full, if it is at or above ${pct(n.autocallBps)} from check ${n.autocallFrom}. ` : '') +
  `At the last check: repaid in full at or above ${pct(n.knockInBps)}; below it, the holder takes the loss of the worst performer.`;

export type Stage = 'open' | 'starting' | 'running' | 'repaid' | 'early' | 'defaulted';
export const stageOf = (n: Note, now: number): Stage =>
  n.defaulted ? 'defaulted' : n.ended ? (n.levels.length < n.periods ? 'early' : 'repaid') : now < n.subscribeUntil ? 'open' : n.strikes.length === 0 ? 'starting' : 'running';
export const stageLabel = (n: Note, s: Stage) =>
  s === 'open' ? 'Open to buy' : s === 'starting' ? 'Starting' : s === 'running' ? 'Running' : s === 'early' ? 'Repaid early'
    : s === 'repaid' ? (n.redemptionBps >= 10000 ? 'Repaid in full' : `Repaid at ${pct(n.redemptionBps)}`) : 'Paid from escrow';
export const finished = (s: Stage) => s === 'repaid' || s === 'early' || s === 'defaulted';

/** One sentence on where the note stands, for cards and the note page. */
export function statusLine(n: Note, now: number): string {
  const s = stageOf(n, now), done = n.levels.length, subject = subjectOf(n.feeds);
  if (s === 'defaulted') return `The issuer missed ${n.missedCheck ? `the payment due at check ${n.missedCheck}` : 'a margin call'}, so holders are paid what they are owed from the escrow: cash first, then the pledged stock.`;
  if (s === 'open') return `Open to buy for another ${duration(Math.max(1, n.subscribeUntil - now))}. The starting price is fixed when the book closes.`;
  if (s === 'starting') return n.subscribers === 0 ? 'Nobody bought this note, so it did not start.' : 'The book has closed. The starting price is being written.';
  if (s === 'early') return `Repaid early at check ${done}: ${subject} was at or above ${pct(n.autocallBps)}.`;
  if (s === 'repaid') return n.redemptionBps >= 10000 ? `Finished: repaid in full after ${done} checks.` : `Finished below the ${pct(n.knockInBps)} line: repaid at ${pct(n.redemptionBps)}.`;
  if (!done) return `Running. Check 1 of ${n.periods} is ${now >= n.subscribeUntil + n.periodSeconds ? 'due' : `in ${duration(Math.max(1, n.subscribeUntil + n.periodSeconds - now))}`}.`;
  return `At check ${done} of ${n.periods}, ${subject} was at ${pct(n.levels[done - 1], 1)} of its starting price.`;
}
