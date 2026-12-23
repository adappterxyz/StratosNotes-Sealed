// The price keeper. For every note whose start prices or next check have fallen due it:
//   1. reads each stock token's price from Atlas's Multi-Feed contract on BNB Chain mainnet;
//   2. refuses a price that is stale or outside its bounds;
//   3. asks CoinMarketCap for the same token's latest five-minute price and refuses to go on unless the two agree;
//   4. waits while Atlas itself rates a feed's sources critical or split;
//   5. takes as the price the median of Atlas's reading and CoinMarketCap's prices over the last 15 minutes, and
//      postpones the check (twice at most) when those are more than 5% apart;
//   6. writes the prices to the note on BNB Chain testnet, and keeps the pool's price of the collateral token fresh.
// A note that cannot be priced safely is left to wait and tried again on the next run. Nothing here touches or can
// read an encrypted amount: the keeper only writes public prices.
//
// Runs as the hosted site's one-minute job (worker/index.ts) and from the command line (keeper/run.ts).
import { createPublicClient, createWalletClient, http, parseAbi, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bsc, bscTestnet } from 'viem/chains';
import { ATLAS_MULTI_FEED, ATLAS_STALENESS, BSC_MAINNET_RPC, feedById, type Feed } from '../shared/feeds.ts';
import { disruptionHold, fixingReadings, median, secondSourceHold } from '../shared/market.ts';

export interface KeeperEnv {
  /** SealedNotes on BNB Chain testnet, the pool that holds its collateral stock token's price, and that token's feed. */
  contract: Hex;
  pool: Hex;
  stockFeed: number;
  testnetRpc: string;
  /** CoinMarketCap Pro API key. Without it nothing is written: no price is fixed on one source alone. */
  cmcApiKey?: string;
  /** The reporter's key. Without it the run only reports what it would do. */
  reporterKey?: Hex;
  /** Where Atlas's quality reading is fetched from (signature-verified by that server). */
  atlasStatusUrl?: string;
  /** Collateral price is refreshed when older than this, seconds. */
  stockPriceMaxAge?: number;
  fetch?: typeof fetch;
}

export interface NoteRun {
  id: number;
  due: 'start prices' | `check ${number}`;
  symbols: string[];
  /** The fixing: the median of Atlas's reading and CoinMarketCap's last 15 minutes. */
  prices?: number[];
  /** Atlas's reading alone, and how many readings each median was taken over. */
  atlas?: number[];
  readings?: number[];
  /** Why the note waits; empty when the prices were (or would be) written. */
  holds: string[];
  tx?: string;
}
export interface KeeperRun {
  at: number;
  wrote: boolean;
  notes: NoteRun[];
  stockPrice?: { price: number; tx?: string; hold?: string };
  error?: string;
}

const notesAbi = parseAbi([
  'struct Terms { address token; address auditor; uint64 cap; uint32[] feeds; uint16 couponBps; uint16 couponBarrierBps; uint16 autocallBps; uint8 autocallFrom; uint16 knockInBps; bool memoryCoupon; uint8 periods; uint48 subscribeUntil; uint32 periodSeconds; uint16 stockHaircutBps; uint16 collateralRatioBps; uint32 settlementLag; uint32 grace; address notifier; bool stockDelivery; }',
  'struct Progress { address issuer; uint32 subscribers; uint64[] strikes; uint32[] levels; uint32[] cumCouponBps; uint8 missed; bool ended; uint16 redemptionBps; uint48 endedAt; bool totalRevealed; uint64 finalPrice; uint8 paidThrough; uint8 missedCheck; uint48 marginCallAt; bool defaulted; bool released; }',
  'function noteCount() view returns (uint256)',
  'function terms(uint256 id) view returns (Terms)',
  'function progress(uint256 id) view returns (Progress)',
  'function report(uint256 id, uint64[] prices)',
]);
const poolAbi = parseAbi(['function priceAt() view returns (uint48)', 'function reportPrice(uint64 price)']);
const atlasAbi = parseAbi(['function fetch(bytes4 id) view returns (uint80 price, uint48 aggregatedTs, uint48 onchainTs)']);

const CMC_API = 'https://pro-api.coinmarketcap.com';
const CMC_STEP = 300;

type Point = { price: number; at: number };
/** CoinMarketCap's five-minute prices of each id over the last hour, oldest first (the key goes to CoinMarketCap only, in its own header). */
async function cmcPoints(ids: number[], key: string, nowSec: number, f: typeof fetch): Promise<Map<number, Point[]>> {
  const end = Math.floor((nowSec - 90) / CMC_STEP) * CMC_STEP;
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const url = `${CMC_API}/v3/cryptocurrency/quotes/historical?id=${sorted.join(',')}&time_start=${end - 3600 - CMC_STEP}&time_end=${end}&interval=5m&convert=USD&aux=`;
  const res = await f(url, { headers: { 'X-CMC_PRO_API_KEY': key, Accept: 'application/json' } });
  const body = (await res.json()) as {
    status?: { error_code?: number | string };
    data?: Record<string, { quotes?: Array<{ timestamp?: string; quote?: { USD?: { price?: number } } }> }>;
  };
  const code = Number(body?.status?.error_code ?? 0);
  if (code !== 0 || !body.data) throw new Error(`CoinMarketCap refused the request${code ? ` (code ${code})` : ''}`);
  const out = new Map<number, Point[]>();
  for (const id of sorted) {
    const points: Point[] = [];
    for (const q of body.data[String(id)]?.quotes ?? []) {
      const at = Math.floor(Date.parse(q?.timestamp ?? '') / 1000);
      const price = q?.quote?.USD?.price;
      if (!Number.isFinite(at) || typeof price !== 'number' || !(price > 0)) continue;
      points.push({ price, at });
    }
    out.set(id, points.sort((a, b) => a.at - b.at));
  }
  return out;
}

/** Atlas's own quality status per symbol, when the status server answers; a missing answer holds nothing. */
async function atlasStatuses(url: string | undefined, symbols: string[], f: typeof fetch): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!url || !symbols.length) return out;
  try {
    const res = await f(`${url}?symbols=${symbols.join(',')}`);
    const body = (await res.json()) as { verified?: boolean; prices?: Record<string, { status?: string }> };
    if (body?.verified) for (const s of symbols) if (body.prices?.[s]?.status) out.set(s, body.prices[s].status!);
  } catch {
    // The on-chain price and CoinMarketCap still have to agree.
  }
  return out;
}

export async function runKeeper(env: KeeperEnv, nowSec = Math.floor(Date.now() / 1000)): Promise<KeeperRun> {
  const f = env.fetch ?? fetch;
  const run: KeeperRun = { at: nowSec, wrote: false, notes: [] };
  const testnet = createPublicClient({ chain: bscTestnet, transport: http(env.testnetRpc) });
  const mainnet = createPublicClient({ chain: bsc, transport: http(BSC_MAINNET_RPC) });
  const read = <T>(functionName: string, args: unknown[] = []) =>
    testnet.readContract({ address: env.contract, abi: notesAbi, functionName, args } as never) as Promise<T>;

  // 1. Which notes are due.
  const count = Number(await read<bigint>('noteCount'));
  const chainNow = Number((await testnet.getBlock()).timestamp);
  const due: Array<{ id: number; label: NoteRun['due']; feeds: number[]; dueAt: number }> = [];
  for (let id = Math.max(0, count - 60); id < count; id++) {
    const [t, p] = await Promise.all([
      read<{ feeds: number[]; subscribeUntil: number; periodSeconds: number }>('terms', [BigInt(id)]),
      read<{ subscribers: number; strikes: bigint[]; levels: number[]; ended: boolean; defaulted: boolean }>('progress', [BigInt(id)]),
    ]);
    if (p.ended || p.defaulted || p.subscribers === 0 || chainNow < t.subscribeUntil) continue;
    const dueAt = t.subscribeUntil + (p.strikes.length ? (p.levels.length + 1) * t.periodSeconds : 0);
    if (!p.strikes.length) due.push({ id, label: 'start prices', feeds: [...t.feeds], dueAt });
    else if (chainNow >= dueAt) due.push({ id, label: `check ${p.levels.length + 1}`, feeds: [...t.feeds], dueAt });
  }
  const stockAge = chainNow - Number(await testnet.readContract({ address: env.pool, abi: poolAbi, functionName: 'priceAt' }));
  const refreshStock = stockAge > (env.stockPriceMaxAge ?? 600);
  if (!due.length && !refreshStock) return run;

  // 2. Prices: Atlas on BNB Chain mainnet, CoinMarketCap as the second source, Atlas's quality status.
  const ids = [...new Set([...due.flatMap((d) => d.feeds), ...(refreshStock ? [env.stockFeed] : [])])];
  const known = ids.map(feedById).filter((x): x is Feed => !!x);
  const atlas = new Map<number, { price: number; micro: bigint; at: number }>();
  await Promise.all(
    known.map(async (feed) => {
      const [price, aggregatedTs] = await mainnet.readContract({ address: ATLAS_MULTI_FEED, abi: atlasAbi, functionName: 'fetch', args: [toHex(feed.atlasId, { size: 4 })] });
      const micro = price / 10n ** 12n; // 18 decimals to 6
      atlas.set(feed.atlasId, { price: Number(micro) / 1e6, micro, at: Number(aggregatedTs) });
    }),
  );
  let cmc = new Map<number, Point[]>();
  let cmcError = env.cmcApiKey ? '' : 'CoinMarketCap is not configured (second source)';
  if (env.cmcApiKey) {
    try {
      cmc = await cmcPoints(known.map((x) => x.cmcId), env.cmcApiKey, nowSec, f);
    } catch (e) {
      cmcError = (e as Error).message;
    }
  }
  const statuses = await atlasStatuses(env.atlasStatusUrl, known.map((x) => x.symbol), f);

  const holdsFor = (atlasId: number): string[] => {
    const feed = feedById(atlasId);
    if (!feed) return [`feed ${atlasId} is not one of the stock tokens this keeper prices`];
    const a = atlas.get(atlasId);
    if (!a) return [`${feed.symbol}: Atlas gave no price`];
    const out: string[] = [];
    if (nowSec - a.at > ATLAS_STALENESS) out.push(`${feed.symbol}: Atlas's price is ${nowSec - a.at}s old (limit ${ATLAS_STALENESS}s)`);
    if (a.price < feed.minPrice || a.price > feed.maxPrice) out.push(`${feed.symbol}: Atlas's price ${a.price} is outside ${feed.minPrice} to ${feed.maxPrice}`);
    const second = cmcError || secondSourceHold(a.price, cmc.get(feed.cmcId)?.at(-1), nowSec);
    if (second) out.push(`${feed.symbol}: ${second}`);
    const status = statuses.get(feed.symbol);
    if (status === 'CRITICAL' || status === 'SPLIT_MARKET') out.push(`${feed.symbol}: Atlas rates its sources ${status.toLowerCase().replace('_', ' ')}`);
    return out;
  };
  /** The readings a fixing is taken over: Atlas now, and CoinMarketCap over the last 15 minutes. */
  const readingsOf = (atlasId: number): number[] => {
    const a = atlas.get(atlasId), feed = feedById(atlasId);
    return a && feed ? fixingReadings(a.price, cmc.get(feed.cmcId) ?? [], nowSec) : [];
  };
  const disruptionFor = (atlasId: number, dueAt: number): string[] => {
    const values = readingsOf(atlasId);
    const hold = values.length ? disruptionHold(values, dueAt, nowSec) : null;
    return hold ? [`${feedById(atlasId)!.symbol}: ${hold}`] : [];
  };

  // 3. Write.
  const account = env.reporterKey ? privateKeyToAccount(env.reporterKey) : undefined;
  const wallet = account ? createWalletClient({ account, chain: bscTestnet, transport: http(env.testnetRpc) }) : undefined;
  const send = async (functionName: 'report' | 'reportPrice', args: unknown[]): Promise<string | undefined> => {
    if (!wallet) return undefined;
    // Never below 0.1 gwei: a node that answers a gas price of 0 would leave the transaction stuck.
    const quoted = await testnet.getGasPrice().catch(() => 0n);
    const gasPrice = quoted > 100_000_000n ? quoted : 100_000_000n;
    const hash = await wallet.writeContract(
      (functionName === 'report' ? { address: env.contract, abi: notesAbi, functionName, args, gasPrice } : { address: env.pool, abi: poolAbi, functionName, args, gasPrice }) as never,
    );
    const receipt = await testnet.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted (${hash})`);
    run.wrote = true;
    return hash;
  };

  if (refreshStock) {
    const holds = holdsFor(env.stockFeed);
    const a = atlas.get(env.stockFeed);
    run.stockPrice = { price: a?.price ?? 0, ...(holds.length ? { hold: holds.join('; ') } : {}) };
    if (!holds.length && a) run.stockPrice.tx = await send('reportPrice', [a.micro]);
  }
  for (const d of due) {
    let holds = d.feeds.flatMap(holdsFor);
    if (!holds.length) holds = d.feeds.flatMap((x) => disruptionFor(x, d.dueAt));
    const fixings = d.feeds.map((x) => { const v = readingsOf(x); return v.length ? median(v) : 0; });
    const note: NoteRun = {
      id: d.id,
      due: d.label,
      symbols: d.feeds.map((x) => feedById(x)?.symbol ?? `#${x}`),
      prices: fixings,
      atlas: d.feeds.map((x) => atlas.get(x)?.price ?? 0),
      readings: d.feeds.map((x) => readingsOf(x).length),
      holds,
    };
    if (!holds.length) {
      try {
        note.tx = await send('report', [BigInt(d.id), fixings.map((v) => BigInt(Math.round(v * 1e6)))]);
      } catch (e) {
        note.holds = [`the transaction failed: ${(e as Error).message.slice(0, 160)}`];
      }
    }
    run.notes.push(note);
  }
  return run;
}
