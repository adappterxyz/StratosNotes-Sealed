// The second-source rule: no Atlas price is written unless CoinMarketCap's latest price of the same token agrees
// with it, within 3% while the US stock market is open and 2% while it is closed (the token then trades alone).

export const TOLERANCE_OPEN_BPS = 300;
export const TOLERANCE_CLOSED_BPS = 200;
/** Oldest CoinMarketCap point the comparison accepts, seconds. */
export const CMC_MAX_AGE = 900;

/** New York's offset from UTC at `tSec`, hours: -4 from the second Sunday of March to the first of November. */
export function newYorkOffset(tSec: number): -4 | -5 {
  const year = new Date(tSec * 1000).getUTCFullYear();
  const sunday = (month: number, n: number) => {
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return 1 + ((7 - first) % 7) + 7 * (n - 1);
  };
  const start = Date.UTC(year, 2, sunday(2, 2), 7) / 1000;
  const end = Date.UTC(year, 10, sunday(10, 1), 6) / 1000;
  return tSec >= start && tSec < end ? -4 : -5;
}

/** NYSE full-day closures and 13:00 early closes, as New York dates. Years not listed fall back to plain weekdays. */
export const US_MARKET_HOLIDAYS = [
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07',
  '2026-11-26', '2026-12-25', '2027-01-01', '2027-01-18',
];
export const US_MARKET_EARLY_CLOSES = ['2026-11-27', '2026-12-24'];

/** Whether the US stock market's regular session is open at `tSec`. */
export function usMarketOpen(tSec: number): boolean {
  const local = new Date((tSec + newYorkOffset(tSec) * 3600) * 1000);
  const day = local.getUTCDay();
  const date = local.toISOString().slice(0, 10);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const close = US_MARKET_EARLY_CLOSES.includes(date) ? 13 * 60 : 16 * 60;
  return day >= 1 && day <= 5 && !US_MARKET_HOLIDAYS.includes(date) && minutes >= 9 * 60 + 30 && minutes < close;
}

export const tolerance = (tSec: number): number => (usMarketOpen(tSec) ? TOLERANCE_OPEN_BPS : TOLERANCE_CLOSED_BPS);

/** Why an Atlas price must not be written now, or null when it may. */
export function secondSourceHold(atlas: number, cmc: { price: number; at: number } | undefined, nowSec: number): string | null {
  if (!cmc) return 'CoinMarketCap has no price to compare with';
  const age = nowSec - cmc.at;
  if (age > CMC_MAX_AGE) return `CoinMarketCap's newest price is ${age}s old (limit ${CMC_MAX_AGE}s)`;
  const bps = Math.round((Math.abs(atlas - cmc.price) / cmc.price) * 10_000);
  const limit = tolerance(nowSec);
  return bps > limit
    ? `Atlas and CoinMarketCap disagree by ${(bps / 100).toFixed(2)}% (limit ${(limit / 100).toFixed(2)}%${usMarketOpen(nowSec) ? '' : ', US market closed'})`
    : null;
}
