// The text of each alert email. Amounts are in the note's stablecoin, 6 decimals, already read by the alert service.

export interface NoteFacts {
  id: number;
  symbols: string[];
  periods: number;
  couponBarrierBps: number;
  knockInBps: number;
  stockDelivery: boolean;
  stockSymbol: string;
}
export interface Email {
  subject: string;
  text: string;
}

const money = (v: bigint): string => {
  const cents = (v + 5_000n) / 10_000n;
  return `${(cents / 100n).toLocaleString('en-US')}.${String(cents % 100n).padStart(2, '0')} cUSDC`;
};
const pct = (bps: number): string => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
const shares = (v: bigint): string => (Number(v) / 1e6).toFixed(4);
const title = (n: NoteFacts): string => `Note ${n.id} on ${n.symbols.join(', ')}`;
const link = (site: string, n: NoteFacts): string => `${site}/#/note/${n.id}`;
/** units x bps / 10,000, as the contract computes it. */
export const share = (units: bigint, bps: number): bigint => (units * BigInt(bps)) / 10_000n;

/** A check that did not end the note, once its payment was found funded. */
export function checkEmail(n: NoteFacts, site: string, k: number, level: number, couponBps: number, units: bigint): Email {
  const head = `${title(n)}: check ${k} of ${n.periods}. The ${n.symbols.length > 1 ? 'worst performer' : 'stock token'} stood at ${pct(level)} of its start price.`;
  if (couponBps === 0)
    return {
      subject: `${title(n)}: no coupon at check ${k}`,
      text: `${head}\n\nThat is below the ${pct(n.couponBarrierBps)} coupon line, so no coupon was paid at this check.\n\n${link(site, n)}`,
    };
  const amount = share(units, couponBps);
  return {
    subject: `${title(n)}: coupon of ${money(amount)} ready to collect`,
    text: `${head}\n\nThis check paid ${pct(couponBps)}, and the issuer has funded it. On your holding of ${money(units)} your coupon is ${money(amount)}. Collect it on the note's page.\n\n${link(site, n)}`,
  };
}

/** The check that ended the note, once its final payment was found funded. `uncollectedBps` is every coupon the investor has not collected yet. */
export function endedEmail(n: NoteFacts, site: string, k: number, level: number, uncollectedBps: number, redemptionBps: number, units: bigint, finalPrice: bigint): Email {
  const redemption = share(units, redemptionBps), coupons = share(units, uncollectedBps);
  const early = k < n.periods;
  const lines = [
    `${title(n)} ended at check ${k} of ${n.periods}${early ? ' (early)' : ''}. The ${n.symbols.length > 1 ? 'worst performer' : 'stock token'} stood at ${pct(level)} of its start price.`,
    redemptionBps >= 10_000
      ? `Your holding of ${money(units)} is redeemed in full: ${money(redemption)}.`
      : `That is below the ${pct(n.knockInBps)} barrier, so your holding of ${money(units)} is redeemed at ${pct(redemptionBps)}: ${money(redemption)}.`,
  ];
  if (coupons > 0n) lines.push(`Coupons not yet collected: ${money(coupons)}.`);
  lines.push(`Total to collect: ${money(redemption + coupons)}. The issuer has funded it.`);
  if (n.stockDelivery && redemptionBps < 10_000 && finalPrice > 0n)
    lines.push(`This note offers delivery: instead of the ${money(redemption)} you can take ${shares((redemption * 100n) / (finalPrice / 10_000n))} ${n.stockSymbol}.`);
  return { subject: `${title(n)} ended: ${money(redemption + coupons)} to collect`, text: `${lines.join('\n\n')}\n\nRedeem on the note's page: ${link(site, n)}` };
}

/** A payment the issuer had not funded on its payment date. `owedBps` is what the check owes per unit. */
export function missedEmail(n: NoteFacts, site: string, k: number, owedBps: number, units: bigint, graceEnds: number): Email {
  const amount = share(units, owedBps);
  const until = new Date(graceEnds * 1000).toISOString().replace('T', ' ').slice(0, 16);
  return {
    subject: `${title(n)}: payment of ${money(amount)} missed`,
    text: `${title(n)}: the issuer had not funded the payment of check ${k} on its payment date. On your holding of ${money(units)} that payment is ${money(amount)}.\n\nThe issuer has until ${until} UTC to fund it. If it is still unfunded then, the note defaults and holders are paid from the collateral.\n\n${link(site, n)}`,
  };
}

/** The note defaulted and its split is settled. `owedBps` is what the investor is owed per unit. */
export function defaultEmail(n: NoteFacts, site: string, owedBps: number, units: bigint, cashBps: number, stockBps: number, cents: bigint): Email {
  const owed = share(units, owedBps);
  const cash = share(units, Math.floor((owedBps * cashBps) / 10_000));
  const stock = cents > 0n ? (units * BigInt(Math.floor((owedBps * stockBps * 100) / 10_000))) / (cents * 10_000n) : 0n;
  const parts = [cash > 0n ? money(cash) : '', stock > 0n ? `${shares(stock)} ${n.stockSymbol}` : ''].filter(Boolean).join(' and ') || 'nothing';
  const lines = [
    `${title(n)} defaulted: the issuer did not cure a missed payment or margin call within the grace period.`,
    `You are owed ${money(owed)} on your holding of ${money(units)}. Holders are paid pro rata from the escrow: ${pct(cashBps)} in cash${stockBps ? ` and ${pct(stockBps)} in ${n.stockSymbol} at its market price` : ''}.`,
    `Your share: ${parts}.`,
  ];
  if (cashBps + stockBps < 10_000) lines.push(`The escrow did not cover everything: ${pct(10_000 - cashBps - stockBps)} of what holders are owed is not paid.`);
  return { subject: `${title(n)} defaulted: your share is ${parts}`, text: `${lines.join('\n\n')}\n\nTake it on the note's page: ${link(site, n)}` };
}

/** After the investor redeemed (or took their share of a default): what they have been paid in all, and any delivery in stock that could not be made. */
export function paidEmail(n: NoteFacts, site: string, received: bigint, owed: bigint, stockReceived: bigint): Email {
  const got = [received > 0n ? money(received) : '', stockReceived > 0n ? `${shares(stockReceived)} ${n.stockSymbol}` : ''].filter(Boolean).join(' and ') || 'nothing yet';
  const lines = [`${title(n)}: your redemption went through. In all you have received ${got} from this note.`];
  if (owed > 0n) lines.push(`A delivery in ${n.stockSymbol} could not be made: ${money(owed)} is due to you in cash instead. Collect it on the note's page.`);
  return { subject: owed > 0n ? `${title(n)}: paid ${got}, ${money(owed)} still due in cash` : `${title(n)}: paid ${got}`, text: `${lines.join('\n\n')}\n\n${link(site, n)}` };
}
