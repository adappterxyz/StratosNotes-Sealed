import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Address, Hex } from 'viem';
import {
  CUSDC, EXPLORER, NOTIFIER, POOL, REPORTER, SEALED, STOCK, STOCK_FEED, STOCK_SYMBOL, NotEntitled, abi, alertStatus, allowNotes, balanceOf,
  connect, encryptAmount, getTestMoney, getTestStock, hasWallet, isOperator, poolPrice, poolSwap, proven, read, reveal, revealPublic, setAlertEmail, short,
  stockBalanceHandle, units, usd, write, type Wallet,
} from './chain';
import { FEEDS, feedById } from '../../shared/feeds';
import { backtest, type Backtest, type DailySeries, type Rule } from '../../shared/payoff';

type Note = {
  id: number; issuer: Address; auditor: Address; cap: bigint; feeds: number[]; couponBps: number; couponBarrierBps: number;
  autocallBps: number; autocallFrom: number; knockInBps: number; memoryCoupon: boolean; periods: number; subscribeUntil: number;
  periodSeconds: number; stockHaircutBps: number; collateralRatioBps: number; settlementLag: number; grace: number; notifier: Address; stockDelivery: boolean; finalPrice: number; subscribers: number; strikes: number[]; levels: number[]; cumCouponBps: number[];
  missed: number; ended: boolean; redemptionBps: number; endedAt: number; totalRevealed: boolean;
  paidThrough: number; missedCheck: number; marginCallAt: number; defaulted: boolean; released: boolean;
  raised: Hex; proceeds: Hex; cash: Hex; outstanding: Hex; due: Hex; stock: Hex; investors: Address[];
  /** The yes/no tests waiting for their answer to be posted, and the total owed after a default. */
  fundedAsk: Hex; fundedObs: number; fundedAt: number; marginAsk: Hex; marginAt: number; owed: Hex;
  /** How a defaulted note pays, once settled. */
  split: { settled: boolean; cashBps: number; stockBps: number; cents: number; leftCash: bigint; leftStock: bigint };
};
type Holding = { units: Hex; received: Hex; owed: Hex; stockReceived: Hex; claimedObs: number; subscribed: boolean; redeemed: boolean };
/** A sealed figure on screen: still sealed, opened to a value, or refused. */
type Seal = { state: 'sealed' } | { state: 'busy' } | { state: 'open'; value: bigint } | { state: 'refused' };
type Live = Record<string, { price: number; at: number; status?: string }>;
type KeeperNote = { id: number; due: string; symbols: string[]; prices?: number[]; holds: string[] };
type Market = Record<string, { liquidityUsd: number; volume24hUsd: number; low24h: number; high24h: number }>;

const NO_AUDITOR = '0x0000000000000000000000000000000000000000';
const ZERO = `0x${'0'.repeat(64)}`;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const pct = (bps: number, digits = 2) => `${(bps / 100).toFixed(digits).replace(/\.?0+$/, '')}%`;
const symbolsOf = (feeds: number[]) => feeds.map((f) => feedById(f)?.symbol ?? `#${f}`);
const price = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function loadNote(id: number): Promise<Note> {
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
const ruleOf = (n: Pick<Note, 'couponBps' | 'couponBarrierBps' | 'autocallBps' | 'autocallFrom' | 'knockInBps' | 'memoryCoupon' | 'periods'>): Rule => ({
  couponBps: n.couponBps, couponBarrierBps: n.couponBarrierBps, autocallBps: n.autocallBps, autocallFrom: n.autocallFrom,
  knockInBps: n.knockInBps, memoryCoupon: n.memoryCoupon, periods: n.periods,
});

function duration(s: number) {
  if (s % 86400 === 0) return `${s / 86400} day${s === 86400 ? '' : 's'}`;
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} h`;
  return s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;
}
const when = (ts: number) => new Date(ts * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const stage = (n: Note, now: number) => (n.defaulted ? 'defaulted' : n.ended ? (n.levels.length < n.periods ? 'ended early' : 'matured') : now < n.subscribeUntil ? 'open' : 'running');
const describe = (n: Pick<Note, 'couponBps' | 'couponBarrierBps' | 'autocallBps' | 'autocallFrom' | 'knockInBps' | 'memoryCoupon' | 'periods'>, names: string) =>
  `Pays ${pct(n.couponBps)} at each of ${n.periods} checks while ${names} ${n.couponBarrierBps ? `holds ${pct(n.couponBarrierBps)} of its start price` : ''}` +
  `${n.memoryCoupon ? '; a missed coupon is paid with the next one earned' : ''}. ` +
  (n.autocallBps ? `Ends early, repaid in full, if it is at or above ${pct(n.autocallBps)} from check ${n.autocallFrom}. ` : '') +
  `At the last check: repaid in full at or above ${pct(n.knockInBps)}; below it, the holder takes the loss of the worst performer.`;

function Sealed({ seal, onOpen, disabled, unit }: { seal: Seal; onOpen?: () => void; disabled?: boolean; unit?: string }) {
  if (seal.state === 'open') return <span className="fig open">{usd(seal.value)}{unit ? ` ${unit}` : ''}</span>;
  if (seal.state === 'refused') return <span className="fig refused" title="This wallet has no read access to this figure">no access</span>;
  if (seal.state === 'busy') return <span className="fig busy">opening…</span>;
  return (
    <span className="fig sealed">
      <span aria-hidden="true">●●●●●</span>
      {onOpen && <button className="link" onClick={onOpen} disabled={disabled}>Reveal</button>}
    </span>
  );
}

/** Where the worst performer stands against the note's lines. */
function LevelBar({ note, level, live }: { note: Note; level: number | null; live: boolean }) {
  const max = Math.max(13000, note.autocallBps + 1500, (level ?? 0) + 500);
  const at = (bps: number) => `${Math.min(100, (bps / max) * 100)}%`;
  return (
    <div className="bar" role="img" aria-label={level === null ? 'No level yet' : `Worst performer at ${pct(level)} of its start price`}>
      <div className="zone loss" style={{ width: at(note.knockInBps) }} />
      <div className="zone mid" style={{ left: at(note.knockInBps), width: `calc(${at(note.couponBarrierBps)} - ${at(note.knockInBps)})` }} />
      <div className="mark" style={{ left: at(note.knockInBps) }}><span>Barrier {pct(note.knockInBps)}</span></div>
      <div className="mark" style={{ left: at(note.couponBarrierBps) }}><span>Coupon {pct(note.couponBarrierBps)}</span></div>
      {note.autocallBps > 0 && <div className="mark top" style={{ left: at(note.autocallBps) }}><span>Early end {pct(note.autocallBps)}</span></div>}
      {level !== null && <div className={`dot ${live ? 'live' : ''}`} style={{ left: at(level) }}><span>{pct(level, 1)}{live ? ' now' : ''}</span></div>}
    </div>
  );
}

function BacktestResult({ result, days }: { result: Backtest | null | 'loading' | 'failed'; days: number }) {
  if (result === 'loading') return <p className="muted small">Replaying…</p>;
  if (result === 'failed') return <p className="muted small">Price history is not available right now.</p>;
  if (!result) return <p className="muted small">The tokens’ history is too short for these terms with checks {days} days apart. Try fewer days.</p>;
  const share = (n: number) => `${Math.round((n / result.starts) * 100)}%`;
  return (
    <div className="bt">
      <dl className="terms three">
        <div><dt>Average total per 100</dt><dd>{(result.avgTotal / 100).toFixed(2)}</dd></div>
        <div><dt>Worst start</dt><dd>{(result.worstTotal / 100).toFixed(2)}</dd></div>
        <div><dt>Best start</dt><dd>{(result.bestTotal / 100).toFixed(2)}</dd></div>
        <div><dt>Ended early</dt><dd>{share(result.calledEarly)}</dd></div>
        <div><dt>Every coupon paid</dt><dd>{share(result.allCoupons)}</dd></div>
        <div><dt>Ended with a loss</dt><dd>{share(result.loss)}</dd></div>
      </dl>
      <p className="muted small">
        These terms started on each of {result.starts} past days ({when(result.from).split(',')[0]} to {when(result.to).split(',')[0]}), checks {days} days apart, on
        CoinMarketCap’s daily prices of the tokens. What happened, not a forecast.
      </p>
    </div>
  );
}

async function history(symbols: string[]): Promise<DailySeries[]> {
  const res = await fetch(`/api/market/history?symbols=${symbols.join(',')}`);
  if (!res.ok) throw new Error('no history');
  const body = (await res.json()) as { series: Record<string, Array<[number, number]>> };
  return symbols.map((s) => body.series[s] ?? []);
}

const FORM = {
  symbols: ['TSLAB', 'NVDAB'], cap: '10000', coupon: '2.5', couponBarrier: '70', autocall: '100', autocallFrom: '2', knockIn: '60', memory: true,
  periods: '4', periodMin: '5', windowMin: '10', haircut: '60', ratio: '50', lagMin: '1', graceMin: '2', auditor: '', days: '14', alerts: true, delivery: false,
};
const big = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}m` : `$${Math.round(v / 1e3)}k`);

export function App() {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [onlyMine, setOnlyMine] = useState(false);
  const [holdings, setHoldings] = useState<Record<string, Holding>>({});
  const [seals, setSeals] = useState<Record<string, Seal>>({});
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<{ text: string; tx?: string; bad?: boolean } | null>(null);
  const [now, setNow] = useState(Math.floor(Date.now() / 1000));
  const [operator, setOperator] = useState({ cash: false, stock: false });
  const [amount, setAmount] = useState('250');
  const [cashAmount, setCashAmount] = useState('25');
  const [stockAmount, setStockAmount] = useState('3');
  const [viewer, setViewer] = useState('');
  const [transfer, setTransfer] = useState({ to: '', amount: '50' });
  const [form, setForm] = useState(FORM);
  const [live, setLive] = useState<Live>({});
  const [keeper, setKeeper] = useState<KeeperNote[]>([]);
  const [stockPrice, setStockPrice] = useState(0);
  const [replay, setReplay] = useState<{ form?: Backtest | null | 'loading' | 'failed'; note?: Backtest | null | 'loading' | 'failed' }>({});
  const [market, setMarket] = useState<Market>({});
  const [alerts, setAlerts] = useState<{ registered: boolean; email: string | null; sending: boolean } | null>(null);
  const [email, setEmail] = useState('');
  const [swap, setSwap] = useState({ buy: '100', sell: '0.1' });

  const note = useMemo(() => notes.find((n) => n.id === selected) ?? null, [notes, selected]);
  const role = { issuer: same(wallet?.address, note?.issuer), auditor: same(wallet?.address, note?.auditor) };
  const mine = wallet && note ? holdings[wallet.address.toLowerCase()] : undefined;
  const names = note ? symbolsOf(note.feeds) : [];

  const refresh = useCallback(async () => {
    const count = Number(await read('noteCount'));
    const all = await Promise.all(Array.from({ length: count }, (_, i) => loadNote(i)));
    setNotes(all.reverse());
    setSelected((s) => (s === null && count ? count - 1 : s));
    setStockPrice(Number(await poolPrice()) / 1e6);
  }, []);

  useEffect(() => { refresh().catch((e) => setMessage({ text: `Could not load notes: ${e.message}`, bad: true })); }, [refresh]);
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000); return () => clearInterval(t); }, []);
  // Public state moves without this visitor (the keeper writes prices): reload it every 20 s.
  useEffect(() => { const t = setInterval(() => { if (!busy) refresh().catch(() => {}); }, 20_000); return () => clearInterval(t); }, [refresh, busy]);

  // Holdings of the selected note (the encrypted handles are public; their contents are not).
  useEffect(() => {
    if (!note) return;
    const who = [...note.investors];
    if (wallet && !who.some((a) => same(a, wallet.address))) who.push(wallet.address);
    Promise.all(who.map((a) => read('holdingOf', [BigInt(note.id), a]))).then((rows) => {
      const next: Record<string, Holding> = {};
      rows.forEach((r, i) => { next[who[i].toLowerCase()] = r; });
      setHoldings(next);
    });
  }, [note, wallet]);
  useEffect(() => {
    if (wallet) Promise.all([isOperator(wallet.address), isOperator(wallet.address, STOCK)]).then(([cash, stock]) => setOperator({ cash, stock }));
  }, [wallet, notes]);
  // A figure that changed on-chain is a new encrypted value: anything opened earlier is sealed again.
  useEffect(() => { setSeals({}); setReplay((r) => ({ form: r.form })); }, [wallet?.address, selected]);

  // Live prices of the selected note's tokens (Atlas's signed price, signature checked by the server), and what
  // the keeper is waiting for when a check is due.
  const symbolsKey = names.join(',');
  useEffect(() => {
    if (!symbolsKey) return;
    let stop = false;
    const load = () => fetch(`/api/market/atlas?symbols=${symbolsKey}`).then((r) => (r.ok ? r.json() : null)).then((b) => { if (!stop && b?.prices) setLive(b.prices); }).catch(() => {});
    load();
    const t = setInterval(load, 20_000);
    return () => { stop = true; clearInterval(t); };
  }, [symbolsKey]);
  const waitingForPrices = !!note && !note.ended && !note.defaulted && now >= note.subscribeUntil &&
    (note.strikes.length === 0 || now >= note.subscribeUntil + (note.levels.length + 1) * note.periodSeconds);
  useEffect(() => {
    if (!waitingForPrices) return setKeeper([]);
    let stop = false;
    const load = () => fetch('/api/keeper').then((r) => (r.ok ? r.json() : null)).then((b) => { if (!stop && b?.notes) setKeeper(b.notes); }).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => { stop = true; clearInterval(t); };
  }, [waitingForPrices, selected]);

  // Real DEX liquidity of the tokens picked in the issue form: guidance for the note's size and the collateral haircut.
  const formSymbols = [...new Set([...form.symbols, 'TSLAB'])].sort().join(',');
  useEffect(() => {
    let stop = false;
    fetch(`/api/market/liquidity?symbols=${formSymbols}`).then((r) => (r.ok ? r.json() : null)).then((b) => { if (!stop && b?.markets) setMarket(b.markets); }).catch(() => {});
    return () => { stop = true; };
  }, [formSymbols]);
  useEffect(() => { setAlerts(null); if (wallet) alertStatus(wallet.address).then(setAlerts); }, [wallet?.address]);

  const seal = (key: string): Seal => seals[key] ?? { state: 'sealed' };
  const open = async (keys: string[], handles: Hex[], contract?: Address) => {
    if (!wallet) return setMessage({ text: 'Connect a wallet first: opening a figure needs a signature from a wallet that has read access.', bad: true });
    setSeals((s) => ({ ...s, ...Object.fromEntries(keys.map((k) => [k, { state: 'busy' } as Seal])) }));
    try {
      const values = await reveal(wallet, handles, contract);
      setSeals((s) => ({ ...s, ...Object.fromEntries(keys.map((k, i) => [k, { state: 'open', value: values[i] } as Seal])) }));
    } catch (e: any) {
      const refused = e instanceof NotEntitled;
      setSeals((s) => ({ ...s, ...Object.fromEntries(keys.map((k) => [k, { state: refused ? 'refused' : 'sealed' } as Seal])) }));
      setMessage({ text: refused ? 'Refused: this wallet has no read access to that figure. Only its owner, the note’s auditor, or someone the owner chose can open it.' : `Could not open: ${e.message}`, bad: true });
    }
  };
  /** Open one figure through a custom reader (a balance, a published value). */
  const openWith = async (key: string, reader: (w: Wallet) => Promise<bigint>) => {
    if (!wallet) return setMessage({ text: 'Connect a wallet first.', bad: true });
    setSeals((s) => ({ ...s, [key]: { state: 'busy' } }));
    try { const value = await reader(wallet); setSeals((s) => ({ ...s, [key]: { state: 'open', value } })); }
    catch (e: any) { setSeals((s) => ({ ...s, [key]: { state: 'sealed' } })); setMessage({ text: String(e?.message ?? e).slice(0, 200), bad: true }); }
  };

  /** Run one action: show progress, send, refresh, report. */
  const run = async (label: string, action: (w: Wallet) => Promise<Hex | void>, done: string) => {
    if (!wallet) return setMessage({ text: 'Connect a wallet first.', bad: true });
    setBusy(label); setMessage(null);
    try {
      const tx = await action(wallet);
      setSeals({});
      await refresh();
      setMessage({ text: done, tx: tx || undefined });
    } catch (e: any) {
      setMessage({ text: String(e?.shortMessage ?? e?.message ?? e).slice(0, 240), bad: true });
    } finally { setBusy(''); }
  };
  const act = (fn: string, args: unknown[]) => (w: Wallet) => write(w, { address: SEALED, abi, functionName: fn, args });
  const sealedAct = (fn: string, id: number, value: string, extra: unknown[] = []) => async (w: Wallet) =>
    act(fn, [BigInt(id), ...extra, ...(await encryptAmount(w, units(value)))])(w);

  const onConnect = async () => {
    setBusy('connect');
    try { setWallet(await connect()); setMessage(null); } catch (e: any) { setMessage({ text: e.message, bad: true }); } finally { setBusy(''); }
  };

  // The yes/no tests of the cycle. Anyone may ask one and anyone may post its answer: the answer comes from Zama's
  // key service with a proof the contract checks.
  const postFunded = async (w: Wallet) => { const r = await proven(w, [note!.fundedAsk]); return act('confirmFunded', [BigInt(note!.id), r.values[0], r.proof])(w); };
  const postMargin = async (w: Wallet) => { const r = await proven(w, [note!.marginAsk]); return act('confirmMargin', [BigInt(note!.id), r.values[0], r.proof])(w); };
  const settle = async (w: Wallet) => { const r = await proven(w, [note!.cash, note!.stock, note!.owed]); return act('settleDefault', [BigInt(note!.id), ...r.values, r.proof])(w); };

  // The issue form as terms.
  const draft = {
    couponBps: Math.round(Number(form.coupon) * 100), couponBarrierBps: Math.round(Number(form.couponBarrier) * 100),
    autocallBps: Math.round(Number(form.autocall || 0) * 100), autocallFrom: Number(form.autocallFrom || 1),
    knockInBps: Math.round(Number(form.knockIn) * 100), memoryCoupon: form.memory, periods: Number(form.periods),
  };
  const draftOk = form.symbols.length >= 1 && form.symbols.length <= 3 && draft.couponBps > 0 && draft.couponBarrierBps > 0 &&
    draft.knockInBps <= 10000 && draft.periods >= 1 && draft.periods <= 24 && Number(form.cap) > 0 && Number(form.periodMin) > 0 && Number(form.windowMin) > 0 &&
    Number(form.haircut) >= 0 && Number(form.haircut) <= 100 && Number(form.ratio) >= 0 && Number(form.ratio) <= 300 &&
    Number(form.lagMin) >= 0 && Number(form.graceMin) >= 0 && Number(form.graceMin) <= 7 * 1440 && Number(form.lagMin) + Number(form.graceMin) < Number(form.periodMin) && (!form.auditor || /^0x[0-9a-fA-F]{40}$/.test(form.auditor));
  const runReplay = async (which: 'form' | 'note', rule: Rule, symbols: string[], days: number) => {
    setReplay((r) => ({ ...r, [which]: 'loading' }));
    try { const series = await history(symbols); setReplay((r) => ({ ...r, [which]: backtest(rule, series, days) })); }
    catch { setReplay((r) => ({ ...r, [which]: 'failed' })); }
  };
  // Guidance from the tokens' real DEX market: a note no larger than 5% of the thinnest token's liquidity, and
  // collateral counted at no more than 100% less three times its 24-hour range (and never above 80%).
  const thinnest = form.symbols.map((s) => market[s]).filter(Boolean).sort((a, b) => a.liquidityUsd - b.liquidityUsd)[0];
  const suggestedCap = thinnest && form.symbols.every((s) => market[s]) ? Math.floor((thinnest.liquidityUsd * 0.05) / 1000) * 1000 : 0;
  const tsla = market.TSLAB;
  const suggestedHaircut = tsla ? Math.max(0, Math.min(80, Math.floor(100 - 3 * ((tsla.high24h - tsla.low24h) / tsla.low24h) * 100))) : 0;
  const canDeliver = form.symbols.length === 1 && FEEDS.find((f) => f.symbol === form.symbols[0])?.atlasId === STOCK_FEED;
  const toggleSymbol = (s: string) => setForm((f) => ({ ...f, symbols: f.symbols.includes(s) ? f.symbols.filter((x) => x !== s) : f.symbols.length < 3 ? [...f.symbols, s] : f.symbols }));

  const subscriptionsOpen = note ? now < note.subscribeUntil : false;
  const checksDone = note?.levels.length ?? 0;
  const couponsDue = !!(note && mine?.subscribed && !mine.redeemed && !note.defaulted && note.cumCouponBps[note.paidThrough] > note.cumCouponBps[mine.claimedObs]);
  // The cycle: which payment is next, when it falls due and when its grace period ends.
  const nextPay = note ? note.paidThrough + 1 : 0;
  const payDue = !!note && !note.defaulted && checksDone >= nextPay;
  const payAt = note ? note.subscribeUntil + nextPay * note.periodSeconds + note.settlementLag : 0;
  const finalFunded = !!note && note.ended && !note.defaulted && note.paidThrough === checksDone;
  const marginRuns = !!note && note.collateralRatioBps > 0 && note.strikes.length > 0 && !note.ended && !note.defaulted;
  const hasAlerts = !!note && same(note.notifier, NOTIFIER);
  const deliverable = finalFunded && note!.stockDelivery && note!.redemptionBps < 10000;
  const liveLevel = note && note.strikes.length && names.every((s) => live[s])
    ? Math.min(...names.map((s, i) => Math.floor((live[s].price / note.strikes[i]) * 10000))) : null;
  const shownLevel = note ? (note.ended || liveLevel === null ? (checksDone ? note.levels[checksDone - 1] : null) : liveLevel) : null;
  const waiting = note ? keeper.find((k) => k.id === note.id) : undefined;
  const visible = onlyMine && wallet ? notes.filter((n) => same(n.issuer, wallet.address) || same(n.auditor, wallet.address) || n.investors.some((a) => same(a, wallet.address))) : notes;
  const days = Math.max(1, Math.round(Number(form.days) || 14));

  return (
    <div className="page">
      <header className="top">
        <div className="brand"><b>notes</b>.markets <span className="tag">sealed notes · BNB Chain testnet</span></div>
        {wallet ? (
          <div className="who">
            {role.issuer && <span className="chip">Issuer of this note</span>}
            {role.auditor && <span className="chip">Auditor of this note</span>}
            {mine?.subscribed && <span className="chip">Investor</span>}
            <span className="addr">{short(wallet.address)}</span>
          </div>
        ) : (
          <button className="primary" onClick={onConnect} disabled={busy === 'connect'}>{busy === 'connect' ? 'Connecting…' : 'Connect wallet'}</button>
        )}
      </header>

      <section className="hero">
        <h1>Structured notes on stock tokens, with a sealed book.</h1>
        <p>The notes.markets cycle, with a sealed book: the issuer takes the subscriptions, pledges collateral, and funds every payment before it falls due; a missed payment or margin call that is not cured is a default. Terms, prices and every rule are public. How much each investor holds, what each is paid and what sits in escrow stay encrypted on-chain with Zama FHE.</p>
        <div className="see">
          <div><span className="k">An investor sees</span>Their own holding and what they have been paid.</div>
          <div><span className="k">The issuer sees</span>Totals only, once the book has closed: sold, escrow, due. Never one investor’s size.</div>
          <div><span className="k">The auditor sees</span>Every figure of the note they were named on at issuance.</div>
          <div><span className="k">The alert service sees</span>Each investor’s figures on notes whose issuer named it, so payment emails can state the amounts. Not the totals.</div>
          <div><span className="k">Everyone sees</span>Terms, every price and what each check paid per unit, who holds the note, and the yes/no answers: is the collateral enough, is this payment funded? After a default, the escrow totals.</div>
        </div>
      </section>

      {message && (
        <div className={`notice ${message.bad ? 'bad' : ''}`} role="status">
          {message.text} {message.tx && <a href={`${EXPLORER}/tx/${message.tx}`} target="_blank" rel="noreferrer">View transaction</a>}
        </div>
      )}
      {!hasWallet() && <div className="notice">Reading is open to everyone. To subscribe or open a sealed figure you need a wallet on BNB Chain testnet with a little test BNB for fees (<a href="https://www.bnbchain.org/en/testnet-faucet" target="_blank" rel="noreferrer">BNB Chain’s faucet</a>).</div>}

      <div className="cols">
        <aside>
          <div className="listhead">
            <h2>Notes</h2>
            {wallet && <label className="check"><input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} />Mine only</label>}
          </div>
          {visible.length === 0 && <p className="muted">{onlyMine ? 'You have no part in any note yet.' : 'No notes yet. Issue the first one below.'}</p>}
          <ul className="list">
            {visible.map((n) => (
              <li key={n.id}>
                <button className={`card ${n.id === selected ? 'on' : ''}`} onClick={() => setSelected(n.id)}>
                  <span className="k">Note {n.id} · {stage(n, now)}</span>
                  <b>{symbolsOf(n.feeds).join(', ')}</b>
                  <span>{pct(n.couponBps)} × {n.periods} · barrier {pct(n.knockInBps)}</span>
                  <span className="muted">{n.subscribers} investor{n.subscribers === 1 ? '' : 's'} · limit {usd(n.cap)}</span>
                </button>
              </li>
            ))}
          </ul>

          <h2>Issue a note</h2>
          <form className="form" onSubmit={(e) => {
            e.preventDefault();
            const until = Math.floor(Date.now() / 1000) + Math.round(Number(form.windowMin) * 60);
            const terms = {
              token: CUSDC, auditor: form.auditor || NO_AUDITOR, cap: units(form.cap), feeds: form.symbols.map((s) => FEEDS.find((f) => f.symbol === s)!.atlasId),
              ...draft, subscribeUntil: until, periodSeconds: Math.round(Number(form.periodMin) * 60), stockHaircutBps: Math.round(Number(form.haircut) * 100),
              collateralRatioBps: Math.round(Number(form.ratio) * 100), settlementLag: Math.round(Number(form.lagMin) * 60), grace: Math.round(Number(form.graceMin) * 60),
              notifier: form.alerts ? NOTIFIER : NO_AUDITOR, stockDelivery: form.delivery && canDeliver,
            };
            run('issue', act('issue', [terms]), 'Note issued. Its terms are public; its book is sealed.').then(async () => setSelected(Number(await read('noteCount')) - 1));
          }}>
            <fieldset>
              <legend>Stock tokens (1 to 3; the note follows the worst performer)</legend>
              <div className="picks">
                {FEEDS.map((f) => (
                  <button type="button" key={f.symbol} className={`pick ${form.symbols.includes(f.symbol) ? 'on' : ''}`} aria-pressed={form.symbols.includes(f.symbol)} title={f.name} onClick={() => toggleSymbol(f.symbol)}>{f.symbol}</button>
                ))}
              </div>
            </fieldset>
            <div className="two">
              <label>Coupon per check (%)<input value={form.coupon} onChange={(e) => setForm({ ...form, coupon: e.target.value })} inputMode="decimal" /></label>
              <label>Coupon paid at or above (%)<input value={form.couponBarrier} onChange={(e) => setForm({ ...form, couponBarrier: e.target.value })} inputMode="decimal" /></label>
              <label>Ends early at or above (%)<input value={form.autocall} onChange={(e) => setForm({ ...form, autocall: e.target.value })} inputMode="decimal" placeholder="0 = never" /></label>
              <label>…from check<input value={form.autocallFrom} onChange={(e) => setForm({ ...form, autocallFrom: e.target.value })} inputMode="numeric" /></label>
              <label>Barrier at the last check (%)<input value={form.knockIn} onChange={(e) => setForm({ ...form, knockIn: e.target.value })} inputMode="decimal" /></label>
              <label>Number of checks<input value={form.periods} onChange={(e) => setForm({ ...form, periods: e.target.value })} inputMode="numeric" /></label>
              <label>Minutes between checks<input value={form.periodMin} onChange={(e) => setForm({ ...form, periodMin: e.target.value })} inputMode="decimal" /></label>
              <label>Subscriptions open (minutes)<input value={form.windowMin} onChange={(e) => setForm({ ...form, windowMin: e.target.value })} inputMode="decimal" /></label>
              <label>Size limit (USDC)<input value={form.cap} onChange={(e) => setForm({ ...form, cap: e.target.value })} inputMode="decimal" /></label>
              <label>{STOCK_SYMBOL} collateral counts at (%)<input value={form.haircut} onChange={(e) => setForm({ ...form, haircut: e.target.value })} inputMode="decimal" placeholder="0 = cash only" /></label>
              <label>Escrow must cover (% of amount sold)<input value={form.ratio} onChange={(e) => setForm({ ...form, ratio: e.target.value })} inputMode="decimal" placeholder="0 = no requirement" /></label>
              <label>Payment after a check (minutes)<input value={form.lagMin} onChange={(e) => setForm({ ...form, lagMin: e.target.value })} inputMode="decimal" /></label>
              <label>Grace period (minutes)<input value={form.graceMin} onChange={(e) => setForm({ ...form, graceMin: e.target.value })} inputMode="decimal" /></label>
            </div>
            {Number(form.lagMin) + Number(form.graceMin) >= Number(form.periodMin) && <p className="muted small plain">A payment’s deadline (payment date plus grace) must fall before the next check.</p>}
            {(suggestedCap > 0 || tsla) && (
              <p className="muted small plain">
                {suggestedCap > 0 && <>DEX liquidity: {form.symbols.map((s) => `${s} ${big(market[s].liquidityUsd)}`).join(', ')}. Suggested size limit: up to {suggestedCap.toLocaleString('en-US')} (5% of the thinnest).{Number(form.cap) > suggestedCap ? ' Your limit is above it.' : ''} </>}
                {tsla && Number(form.haircut) > 0 && <>TSLAB moved {(((tsla.high24h - tsla.low24h) / tsla.low24h) * 100).toFixed(1)}% in 24 hours: count collateral at {suggestedHaircut}% or less.{Number(form.haircut) > suggestedHaircut ? ' Yours is above it.' : ''} </>}
                Guidance from the real tokens’ market, not enforced.
              </p>
            )}
            <label className="check"><input type="checkbox" checked={form.memory} onChange={(e) => setForm({ ...form, memory: e.target.checked })} />A missed coupon is paid with the next one earned</label>
            <label className="check"><input type="checkbox" checked={form.alerts} onChange={(e) => setForm({ ...form, alerts: e.target.checked })} />Email alerts with amounts: the site’s alert service may read each investor’s holding and payments on this note</label>
            <label className="check"><input type="checkbox" checked={form.delivery && canDeliver} disabled={!canDeliver} onChange={(e) => setForm({ ...form, delivery: e.target.checked })} />Below the barrier, investors may take {STOCK_SYMBOL} instead of cash{canDeliver ? '' : ' (for a note on TSLAB alone)'}</label>
            <label>Auditor address (optional)<input value={form.auditor} onChange={(e) => setForm({ ...form, auditor: e.target.value.trim() })} placeholder="0x…" /></label>
            {draftOk && <p className="muted small plain">{describe(draft, form.symbols.length > 1 ? `the worst of ${form.symbols.join(', ')}` : form.symbols[0])}</p>}
            <div className="row tight">
              <label className="grow">Replay with checks every (days)<input value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })} inputMode="numeric" /></label>
              <button type="button" disabled={!draftOk} onClick={() => runReplay('form', draft, form.symbols, days)}>Replay on history</button>
            </div>
            {replay.form !== undefined && <BacktestResult result={replay.form} days={days} />}
            <button className="primary" disabled={!!busy || !draftOk}>{busy === 'issue' ? 'Issuing…' : 'Issue note'}</button>
          </form>
        </aside>

        <main>
          {!note ? <p className="muted">Select a note.</p> : (
            <>
              <div className="head">
                <h2>Note {note.id} · {names.join(', ')}</h2>
                <span className={`status ${subscriptionsOpen ? 'open' : note.ended || note.defaulted ? 'done' : 'live'}`}>
                  {note.defaulted ? 'Defaulted' : subscriptionsOpen ? `Subscriptions close in ${duration(Math.max(1, note.subscribeUntil - now))}`
                    : note.ended ? `${checksDone < note.periods ? 'Ended early' : 'Matured'}: repaid at ${pct(note.redemptionBps)}`
                    : note.strikes.length === 0 ? 'Waiting for start prices' : `Check ${checksDone + 1} of ${note.periods} ${waitingForPrices ? 'due' : `in ${duration(Math.max(1, note.subscribeUntil + (checksDone + 1) * note.periodSeconds - now))}`}`}
                </span>
              </div>
              <p className="lede">{describe(note, names.length > 1 ? `the worst of ${names.join(', ')}` : names[0])}</p>

              <h3>Public terms</h3>
              <dl className="terms">
                <div><dt>Coupon</dt><dd>{pct(note.couponBps)} per check{note.memoryCoupon ? ', with memory' : ''}</dd></div>
                <div><dt>Coupon paid at or above</dt><dd>{pct(note.couponBarrierBps)} of start</dd></div>
                <div><dt>Ends early</dt><dd>{note.autocallBps ? `${pct(note.autocallBps)} from check ${note.autocallFrom}` : 'Never'}</dd></div>
                <div><dt>Barrier at the last check</dt><dd>{pct(note.knockInBps)} of start</dd></div>
                <div><dt>Checks</dt><dd>{note.periods} × {duration(note.periodSeconds)}</dd></div>
                <div><dt>Subscriptions close</dt><dd>{when(note.subscribeUntil)}</dd></div>
                <div><dt>Size limit</dt><dd>{usd(note.cap)} USDC</dd></div>
                <div><dt>Stock collateral</dt><dd>{note.stockHaircutBps ? `${STOCK_SYMBOL}, counted at ${pct(note.stockHaircutBps)}` : 'Cash only'}</dd></div>
                <div><dt>Escrow must cover</dt><dd>{note.collateralRatioBps ? `${pct(note.collateralRatioBps)} of the amount sold` : 'No requirement'}</dd></div>
                <div><dt>Payment date</dt><dd>{duration(note.settlementLag)} after each check</dd></div>
                <div><dt>Grace period</dt><dd>{duration(note.grace)}</dd></div>
                <div><dt>Issuer</dt><dd><a href={`${EXPLORER}/address/${note.issuer}`} target="_blank" rel="noreferrer">{short(note.issuer)}</a></dd></div>
                <div><dt>Auditor</dt><dd>{same(note.auditor, NO_AUDITOR) ? 'None' : <a href={`${EXPLORER}/address/${note.auditor}`} target="_blank" rel="noreferrer">{short(note.auditor)}</a>}</dd></div>
                <div><dt>Paid in</dt><dd>Confidential USDC (test)</dd></div>
                <div><dt>Below the barrier</dt><dd>{note.stockDelivery ? `Cash, or ${STOCK_SYMBOL} at the final price` : 'Cash'}</dd></div>
                <div><dt>Email alerts</dt><dd>{same(note.notifier, NO_AUDITOR) ? 'None' : <><a href={`${EXPLORER}/address/${note.notifier}`} target="_blank" rel="noreferrer">{short(note.notifier)}</a> reads each investor’s figures</>}</dd></div>
                <div><dt>Prices written by</dt><dd><a href={`${EXPLORER}/address/${REPORTER}`} target="_blank" rel="noreferrer">the keeper</a></dd></div>
              </dl>

              <h3>Prices and checks <span className="hint">public: the median of Atlas’s price and CoinMarketCap’s last 15 minutes, written only when the two agree</span></h3>
              <LevelBar note={note} level={shownLevel} live={!note.ended && liveLevel !== null} />
              <table className="book">
                <thead><tr><th>Stock token</th><th>Start price</th><th>Price now (Atlas)</th><th>Level</th><th>Atlas’s rating of its sources</th></tr></thead>
                <tbody>
                  {names.map((s, i) => (
                    <tr key={s}>
                      <td>{s} <span className="muted">{feedById(note.feeds[i])?.name}</span></td>
                      <td>{note.strikes[i] ? price(note.strikes[i]) : 'at close'}</td>
                      <td>{live[s] ? price(live[s].price) : '…'}</td>
                      <td>{note.strikes[i] && live[s] ? pct(Math.floor((live[s].price / note.strikes[i]) * 10000), 1) : '…'}</td>
                      <td>{live[s]?.status ? live[s].status!.toLowerCase().replace('_', ' ') : '…'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <table className="book">
                <thead><tr><th>Check</th><th>Due</th><th>Worst performer</th><th>Coupon per unit</th><th>Result</th><th>Payment</th></tr></thead>
                <tbody>
                  {Array.from({ length: note.periods }, (_, i) => {
                    const k = i + 1; const done = k <= checksDone; const skipped = note.ended && k > checksDone;
                    const coupon = done ? note.cumCouponBps[k] - note.cumCouponBps[k - 1] : 0;
                    return (
                      <tr key={k} className={skipped ? 'off' : ''}>
                        <td>{k}{k === note.periods ? ' (last)' : ''}</td>
                        <td>{when(note.subscribeUntil + k * note.periodSeconds)}</td>
                        <td>{done ? pct(note.levels[i], 1) : skipped ? 'not needed' : '…'}</td>
                        <td>{done ? (coupon ? pct(coupon) : 'none') : ''}</td>
                        <td>{done ? (note.ended && k === checksDone ? `Ended: repaid at ${pct(note.redemptionBps)}` : coupon ? 'Coupon earned' : 'Below the coupon line') : ''}</td>
                        <td>{!done ? '' : k <= note.paidThrough ? (coupon || (note.ended && k === checksDone) ? 'Funded: holders collect' : 'Nothing due') : note.defaulted ? 'Defaulted' : k <= note.missedCheck ? `Missed; grace to ${when(note.subscribeUntil + k * note.periodSeconds + note.settlementLag + note.grace)}` : `Due ${when(note.subscribeUntil + k * note.periodSeconds + note.settlementLag)}`}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {waitingForPrices && (
                <p className="muted small">
                  {note.subscribers === 0 ? 'No one subscribed, so the keeper leaves this note alone.'
                    : waiting?.holds.length ? `The keeper is waiting: ${waiting.holds.join('; ')}. It tries again every minute.`
                    : 'Prices are due: the keeper writes them within about a minute, once Atlas and CoinMarketCap agree. A move of more than 5% within 15 minutes postpones the check, by 30 minutes at most.'}
                </p>
              )}
              <div className="row tight">
                <button onClick={() => runReplay('note', ruleOf(note), names, days)}>Replay these terms on history</button>
                <span className="muted small">with checks {days} days apart</span>
              </div>
              {replay.note !== undefined && <BacktestResult result={replay.note} days={days} />}

              <h3>Sealed totals <span className="hint">readable by the auditor, and by the issuer once the book has closed</span></h3>
              <table className="book">
                <thead><tr><th>Sold</th><th>Not yet taken by the issuer</th><th>Escrow cash</th><th>Escrow {STOCK_SYMBOL}</th><th>Units outstanding</th><th>Due to holders</th><th></th></tr></thead>
                <tbody><tr>
                  <td>{note.totalRevealed && seal('raised').state !== 'open' && seal('raised').state !== 'busy'
                    ? <span className="fig sealed"><span className="pub">published</span><button className="link" onClick={() => openWith('raised', (w) => revealPublic(w, note.raised))}>Read</button></span>
                    : <Sealed seal={seal('raised')} />}</td>
                  <td><Sealed seal={seal('proceeds')} /></td>
                  <td><Sealed seal={seal('cash')} /></td>
                  <td><Sealed seal={seal('stock')} /></td>
                  <td><Sealed seal={seal('outstanding')} /></td>
                  <td><Sealed seal={seal('due')} /></td>
                  <td><button className="link" onClick={() => open(['raised', 'proceeds', 'cash', 'stock', 'outstanding', 'due'], [note.raised, note.proceeds, note.cash, note.stock, note.outstanding, note.due])}>Reveal totals</button></td>
                </tr></tbody>
              </table>

              <h3>Funding and collateral <span className="hint">public yes/no answers, computed on the encrypted figures</span></h3>
              <div className="cover">
                <div>
                  <span className="k">Payment · public</span>
                  <b>{note.defaulted ? 'This note defaulted.' : payDue ? `Is the payment of check ${nextPay} funded?` : finalFunded ? 'The final payment is funded.' : note.paidThrough ? `Payments are funded up to check ${note.paidThrough}.` : 'No payment has fallen due yet.'}</b>
                  <span className="muted small">
                    {payDue && (note.missedCheck >= nextPay
                      ? `Found unfunded on its payment date. The issuer has until ${when(payAt + note.grace)} to fund it; a test still failing after that is a default.`
                      : `Its payment date is ${when(payAt)}. From then anyone can ask; only the yes or no is decrypted.`)}
                    {!payDue && !note.defaulted && 'The issuer funds each payment into escrow before its payment date. Holders collect once it is found funded.'}
                    {note.defaulted && 'Holders are paid what they are owed and no more, pro rata: escrow cash first, then the stock at its market price.'}
                  </span>
                </div>
                <div className="answer">
                  {payDue && note.fundedAsk !== ZERO && <button className="primary" disabled={!!busy} onClick={() => run('postFunded', postFunded, 'Answer posted. The contract checked the key service’s proof.')}>{busy === 'postFunded' ? 'Posting…' : `Post the answer of ${when(note.fundedAt)}`}</button>}
                  {payDue && <button disabled={!!busy || now < payAt} onClick={() => run('askFunded', act('checkFunded', [BigInt(note.id)]), 'Asked. The answer can be posted in a few seconds.')}>{busy === 'askFunded' ? 'Asking…' : 'Ask now'}</button>}
                </div>
              </div>
              {note.collateralRatioBps > 0 && !note.defaulted && (
                <div className="cover">
                  <div>
                    <span className="k">Margin · public</span>
                    <b>{note.marginCallAt ? `Margin call open since ${when(note.marginCallAt)}.` : `Does the escrow cover ${pct(note.collateralRatioBps)} of the amount sold?`}</b>
                    <span className="muted small">
                      {note.marginCallAt ? `The issuer has until ${when(note.marginCallAt + note.grace)} to add collateral; a test still failing after that is a default. ` : ''}
                      Escrow cash, plus {STOCK_SYMBOL} at {pct(note.stockHaircutBps)} of its value{stockPrice ? ` (now ${price(stockPrice)})` : ''}.
                    </span>
                  </div>
                  <div className="answer">
                    {marginRuns && note.marginAsk !== ZERO && <button className="primary" disabled={!!busy} onClick={() => run('postMargin', postMargin, 'Answer posted. The contract checked the key service’s proof.')}>{busy === 'postMargin' ? 'Posting…' : `Post the answer of ${when(note.marginAt)}`}</button>}
                    <button disabled={!!busy || !marginRuns} onClick={() => run('askMargin', act('checkMargin', [BigInt(note.id)]), 'Asked. The answer can be posted in a few seconds.')}>{busy === 'askMargin' ? 'Asking…' : 'Ask now'}</button>
                  </div>
                </div>
              )}
              {note.defaulted && (
                <div className="cover">
                  <div>
                    <span className="k">Default · public</span>
                    <b>{note.split.settled ? `Holders are paid ${pct(note.split.cashBps)} of what they are owed in cash${note.split.stockBps ? ` and ${pct(note.split.stockBps)} in ${STOCK_SYMBOL} at ${price(note.split.cents / 100)}` : ''}.` : 'The split has not been settled yet.'}</b>
                    <span className="muted small">{note.split.settled ? 'Each holder takes their share below. What is left goes back to the issuer.' : 'On a default the escrow’s cash and stock and the total owed become public. Anyone can post them, with the key service’s proof, to fix the split.'}</span>
                  </div>
                  <div className="answer">
                    {!note.split.settled && <button className="primary" disabled={!!busy} onClick={() => run('settle', settle, 'Settled. Holders can take their share.')}>{busy === 'settle' ? 'Settling…' : 'Settle the split'}</button>}
                  </div>
                </div>
              )}

              <h3>The book <span className="hint">who holds the note is public; how much is not</span></h3>
              {note.investors.length === 0 ? <p className="muted">No subscriptions yet.</p> : (
                <table className="book holders">
                  <thead><tr><th>Investor</th><th>Holding</th><th>Received</th><th>Undelivered</th><th>{STOCK_SYMBOL} received</th><th>Coupons collected</th><th></th></tr></thead>
                  <tbody>
                    {note.investors.map((a) => {
                      const h = holdings[a.toLowerCase()]; const k = a.toLowerCase();
                      return (
                        <tr key={a} className={same(a, wallet?.address) ? 'me' : ''}>
                          <td>{short(a)}{same(a, wallet?.address) && <span className="you">you</span>}</td>
                          <td><Sealed seal={seal(`${k}:u`)} /></td><td><Sealed seal={seal(`${k}:r`)} /></td><td><Sealed seal={seal(`${k}:o`)} /></td><td><Sealed seal={seal(`${k}:s`)} /></td>
                          <td>{h ? (h.redeemed ? 'redeemed' : `to check ${h.claimedObs} of ${note.paidThrough} funded`) : '…'}</td>
                          <td>{h && <button className="link" onClick={() => open([`${k}:u`, `${k}:r`, `${k}:o`, `${k}:s`], [h.units, h.received, h.owed, h.stockReceived])}>Reveal</button>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              <p className="muted small">Try “Reveal” on a row that is not yours: the network refuses unless you are that investor, the auditor, or someone they disclosed to.</p>

              <div className="panels">
                <section className="panel">
                  <h3>Invest</h3>
                  <ol className="steps">
                    <li>
                      <span>Get confidential test USDC</span>
                      <button onClick={() => run('money', (w) => getTestMoney(w, units('1000')), '1,000 test USDC is in your wallet in confidential form.')} disabled={!!busy}>{busy === 'money' ? 'Minting…' : 'Get 1,000'}</button>
                      <span className="inline">Balance <Sealed seal={seal('bal')} onOpen={() => openWith('bal', (w) => balanceOf(w))} /></span>
                    </li>
                    <li>
                      <span>Let the note take your payment</span>
                      {operator.cash ? <span className="ok">Allowed</span> : <button onClick={() => run('allow', (w) => allowNotes(w), 'The note contract may now move confidential USDC you subscribe with.')} disabled={!!busy}>{busy === 'allow' ? 'Allowing…' : 'Allow'}</button>}
                    </li>
                    <li>
                      <span>Subscribe an encrypted amount</span>
                      <input aria-label="Amount to subscribe" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
                      <button className="primary" disabled={!!busy || !subscriptionsOpen || !operator.cash} onClick={() => run('subscribe', sealedAct('subscribe', note.id, amount), 'Subscribed. The amount was encrypted in your browser and is not visible on-chain.')}>{busy === 'subscribe' ? 'Encrypting…' : 'Subscribe'}</button>
                    </li>
                  </ol>
                  {!subscriptionsOpen && <p className="muted small">Subscriptions are closed for this note.</p>}
                  <div className="row">
                    <button disabled={!!busy || !couponsDue} onClick={() => run('coupon', act('claimCoupons', [BigInt(note.id)]), 'Coupons collected from escrow.')}>{busy === 'coupon' ? 'Collecting…' : 'Collect coupons'}</button>
                    <button disabled={!!busy || !mine?.subscribed || mine.redeemed || !finalFunded} title={note.ended && !finalFunded && !note.defaulted ? 'Once the final payment is found funded' : ''} onClick={() => run('redeem', act('redeem', [BigInt(note.id)]), `Redeemed at ${pct(note.redemptionBps)} per unit, with any coupons not yet collected.`)}>{busy === 'redeem' ? 'Redeeming…' : 'Redeem'}</button>
                    {deliverable && <button disabled={!!busy || !mine?.subscribed || mine.redeemed} title="Coupons not yet collected are still paid in cash" onClick={() => run('deliver', act('redeemInStock', [BigInt(note.id)]), `Redeemed in ${STOCK_SYMBOL} at the final price of ${price(note.finalPrice)}: from the note’s pledged stock, or bought at the pool with the escrow cash.`)}>{busy === 'deliver' ? 'Redeeming…' : `Redeem in ${STOCK_SYMBOL}`}</button>}
                    {deliverable && <button disabled={!!busy || !mine?.subscribed} title="If a delivery in stock could not be made, it stays due in cash" onClick={() => run('owed', act('settleOwed', [BigInt(note.id)]), 'Collected in cash any delivery that could not be made.')}>{busy === 'owed' ? 'Collecting…' : 'Collect undelivered in cash'}</button>}
                    {note.defaulted && <button className="primary" disabled={!!busy || !mine?.subscribed || mine.redeemed || !note.split.settled} title={note.split.settled ? '' : 'Once the split is settled'} onClick={() => run('share', act('claimDefault', [BigInt(note.id)]), 'You took your share of the escrow.')}>{busy === 'share' ? 'Taking…' : 'Take my share'}</button>}
                  </div>
                  {mine?.subscribed && !mine.redeemed && note.ended && !finalFunded && !note.defaulted && <p className="muted small">The note has ended. You can redeem once its final payment is found funded (see Funding and collateral).</p>}
                  <div className="row">
                    <input aria-label="Address to transfer units to" value={transfer.to} onChange={(e) => setTransfer({ ...transfer, to: e.target.value.trim() })} placeholder="Transfer units to 0x…" />
                    <input className="num" aria-label="Units to transfer" value={transfer.amount} onChange={(e) => setTransfer({ ...transfer, amount: e.target.value })} inputMode="decimal" />
                    <button disabled={!!busy || !mine?.subscribed || mine.redeemed || note.defaulted || couponsDue || !/^0x[0-9a-fA-F]{40}$/.test(transfer.to)} title={couponsDue ? 'Collect your coupons first' : ''} onClick={() => run('transfer', sealedAct('transferUnits', note.id, transfer.amount, [transfer.to]), 'Transferred. The size is encrypted; only you, the receiver and the auditor can read it.')}>{busy === 'transfer' ? 'Encrypting…' : 'Transfer'}</button>
                  </div>
                  <div className="row">
                    <input aria-label="Address to disclose to" value={viewer} onChange={(e) => setViewer(e.target.value.trim())} placeholder="Show my figures to 0x…" />
                    <button disabled={!!busy || !mine?.subscribed || !/^0x[0-9a-fA-F]{40}$/.test(viewer)} onClick={() => run('disclose', act('discloseTo', [BigInt(note.id), viewer]), 'Disclosed: that address can now open your current figures for this note.')}>{busy === 'disclose' ? 'Disclosing…' : 'Disclose'}</button>
                  </div>
                  <h3>Email alerts</h3>
                  {!hasAlerts ? <p className="muted small">This note’s issuer did not name the site’s alert service, so no emails are sent for it.</p> : (
                    <>
                      <p className="muted small">Each funded payment, a missed payment, the end of the note and your redemption are emailed with your amounts. The issuer allowed the alert service to read your holding and payments on this note for that; your email address is kept by the site and is not on-chain.{alerts && !alerts.sending ? ' Email sending is not set up on this site yet.' : ''}</p>
                      {alerts?.registered && <p className="small">Alerts for this wallet go to {alerts.email}.</p>}
                      <div className="row">
                        <input aria-label="Email address for alerts" type="email" value={email} onChange={(e) => setEmail(e.target.value.trim())} placeholder="you@example.com" />
                        <button disabled={!!busy || !wallet || !/^\S+@\S+\.\S+$/.test(email)} onClick={() => run('alerts', async (w) => { const r = await setAlertEmail(w, email); setAlerts(await alertStatus(w.address)); if (!r.confirmationSent) throw new Error('Saved, but the confirmation email could not be sent.'); }, 'Saved. A confirmation email is on its way.')}>{busy === 'alerts' ? 'Sign in your wallet…' : alerts?.registered ? 'Change' : 'Turn on'}</button>
                        {alerts?.registered && <button disabled={!!busy} onClick={() => run('alertsOff', async (w) => { await setAlertEmail(w, ''); setAlerts(await alertStatus(w.address)); }, 'Alerts are off for this wallet.')}>Turn off</button>}
                      </div>
                    </>
                  )}
                </section>

                <section className="panel">
                  <h3>Issuer</h3>
                  {!role.issuer ? <p className="muted small">Connect as this note’s issuer ({short(note.issuer)}) to use these.</p> : null}
                  {note.stockHaircutBps > 0 && (
                    <ol className="steps">
                      <li>
                        <span>Get test {STOCK_SYMBOL}</span>
                        <button disabled={!!busy || !wallet} onClick={() => run('stock', (w) => getTestStock(w, units('10')), `10 test ${STOCK_SYMBOL} is in your wallet.`)}>{busy === 'stock' ? 'Minting…' : 'Get 10'}</button>
                        <span className="inline">Balance <Sealed seal={seal('sbal')} onOpen={() => openWith('sbal', async (w) => (await reveal(w, [await stockBalanceHandle(w.address)], STOCK))[0])} /></span>
                      </li>
                      <li>
                        <span>Let the note take your {STOCK_SYMBOL}</span>
                        {operator.stock ? <span className="ok">Allowed</span> : <button disabled={!!busy || !wallet} onClick={() => run('allowStock', (w) => allowNotes(w, STOCK), `The note contract may now move ${STOCK_SYMBOL} you lock.`)}>{busy === 'allowStock' ? 'Allowing…' : 'Allow'}</button>}
                      </li>
                      <li>
                        <span>Pledge an encrypted amount into escrow</span>
                        <input aria-label="Stock tokens to lock" value={stockAmount} onChange={(e) => setStockAmount(e.target.value)} inputMode="decimal" />
                        <button disabled={!!busy || !role.issuer || !operator.stock || note.defaulted} onClick={() => run('pledge', sealedAct('pledgeStock', note.id, stockAmount), `Pledged. Counted at ${pct(note.stockHaircutBps)} of its value towards the escrow’s cover.`)}>{busy === 'pledge' ? 'Encrypting…' : 'Pledge'}</button>
                      </li>
                    </ol>
                  )}
                  <div className="row">
                    <input aria-label="Cash to put into escrow" value={cashAmount} onChange={(e) => setCashAmount(e.target.value)} inputMode="decimal" />
                    <button disabled={!!busy || !role.issuer || !operator.cash || note.defaulted} onClick={() => run('cash', sealedAct('addCash', note.id, cashAmount), 'Funded into escrow. It leaves escrow only to holders, or back to you when the note is over.')}>{busy === 'cash' ? 'Encrypting…' : 'Fund escrow'}</button>
                    <span className="inline">Due to holders <Sealed seal={seal('due')} onOpen={() => open(['due', 'cash'], [note.due, note.cash])} /></span>
                  </div>
                  <div className="row">
                    <button disabled={!!busy || !role.issuer || subscriptionsOpen} onClick={() => run('proceeds', act('withdrawProceeds', [BigInt(note.id)]), 'The subscriptions are in your wallet.')}>{busy === 'proceeds' ? 'Taking…' : 'Take the subscriptions'}</button>
                    <button disabled={!!busy || !role.issuer || subscriptionsOpen || note.totalRevealed} onClick={() => run('publish', act('revealTotal', [BigInt(note.id)]), 'The total sold is now public. Individual sizes stay sealed.')}>{note.totalRevealed ? 'Total published' : busy === 'publish' ? 'Publishing…' : 'Publish total sold'}</button>
                  </div>
                  <div className="row">
                    {!note.defaulted && <button disabled={!!busy || !role.issuer || !finalFunded} title={finalFunded ? '' : 'Once the final payment is found funded'} onClick={() => run('release', act('release', [BigInt(note.id)]), 'The collateral, and any escrow cash holders have no claim on, are back in your wallet.')}>{busy === 'release' ? 'Releasing…' : 'Release collateral'}</button>}
                    {note.defaulted && <button disabled={!!busy || !role.issuer || !note.split.settled} onClick={() => run('reclaim', act('reclaim', [BigInt(note.id)]), 'What the holders are not owed is back in your wallet.')}>{busy === 'reclaim' ? 'Taking…' : 'Take back the rest'}</button>}
                  </div>
                  <p className="muted small">The subscriptions are yours once the book has closed. In return you pledge collateral and fund each payment into escrow before its payment date; nothing leaves escrow except to holders, until the final payment is funded.</p>
                  {role.issuer && !operator.cash && <p className="muted small">Use “Allow” in the Invest panel once, so the note can take cash you fund.</p>}
                  <h3>Sealed pool <span className="hint">test depth</span></h3>
                  <p className="muted small">Swaps confidential USDC and {STOCK_SYMBOL} at the keeper’s price{stockPrice ? ` (${price(stockPrice)})` : ''} less 0.30%. The amounts and the pool’s depth are encrypted; a swap the pool cannot fill in full does not happen. A note with delivery buys here when its pledged stock is short.</p>
                  <div className="row">
                    <input className="num" aria-label="USDC to spend" value={swap.buy} onChange={(e) => setSwap({ ...swap, buy: e.target.value })} inputMode="decimal" />
                    <button disabled={!!busy || !wallet} onClick={() => run('buy', (w) => poolSwap(w, true, units(swap.buy)), `Swapped USDC for ${STOCK_SYMBOL}, if the pool could fill it. Open your balances to see.`)}>{busy === 'buy' ? 'Encrypting…' : `Buy ${STOCK_SYMBOL} with USDC`}</button>
                  </div>
                  <div className="row">
                    <input className="num" aria-label={`${STOCK_SYMBOL} to sell`} value={swap.sell} onChange={(e) => setSwap({ ...swap, sell: e.target.value })} inputMode="decimal" />
                    <button disabled={!!busy || !wallet} onClick={() => run('sell', (w) => poolSwap(w, false, units(swap.sell)), `Swapped ${STOCK_SYMBOL} for USDC, if the pool could fill it. Open your balances to see.`)}>{busy === 'sell' ? 'Encrypting…' : `Sell ${STOCK_SYMBOL}`}</button>
                    <span className="inline">{STOCK_SYMBOL} <Sealed seal={seal('sbal2')} onOpen={() => openWith('sbal2', async (w) => (await reveal(w, [await stockBalanceHandle(w.address)], STOCK))[0])} /></span>
                  </div>
                  <h3>Auditor</h3>
                  <p className="muted small">{same(note.auditor, NO_AUDITOR) ? 'This note has no auditor.' : role.auditor ? 'You are the auditor: every “Reveal” above opens for you.' : `Named at issuance: ${short(note.auditor)}. Connected as that address, every “Reveal” above opens.`}</p>
                </section>
              </div>
            </>
          )}
        </main>
      </div>

      <footer>
        Contract <a href={`${EXPLORER}/address/${SEALED}`} target="_blank" rel="noreferrer">{short(SEALED)}</a> and pool <a href={`${EXPLORER}/address/${POOL}`} target="_blank" rel="noreferrer">{short(POOL)}</a> on BNB Chain testnet · prices: Atlas on BNB Chain, confirmed by CoinMarketCap · confidential USDC by Zama (test) ·
        {' '}{STOCK_SYMBOL} is a test token (feed {STOCK_FEED}) · not audited, testnet only · <a href="https://notes.markets" target="_blank" rel="noreferrer">notes.markets</a>
      </footer>
    </div>
  );
}
