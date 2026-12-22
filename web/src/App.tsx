import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Address, Hex } from 'viem';
import {
  CUSDC, EXPLORER, REPORTER, SEALED, STOCK, STOCK_FEED, STOCK_SYMBOL, NotEntitled, abi, allowNotes, balanceOf, connect,
  encryptAmount, getTestMoney, getTestStock, hasWallet, isOperator, read, reveal, revealPublic, short, stockBalanceHandle,
  units, usd, write, type Wallet,
} from './chain';
import { FEEDS, feedById } from '../../shared/feeds';
import { backtest, type Backtest, type DailySeries, type Rule } from '../../shared/payoff';

type Note = {
  id: number; issuer: Address; auditor: Address; cap: bigint; feeds: number[]; couponBps: number; couponBarrierBps: number;
  autocallBps: number; autocallFrom: number; knockInBps: number; memoryCoupon: boolean; periods: number; subscribeUntil: number;
  periodSeconds: number; stockHaircutBps: number; subscribers: number; strikes: number[]; levels: number[]; cumCouponBps: number[];
  missed: number; ended: boolean; redemptionBps: number; endedAt: number; totalRevealed: boolean; coverCheckedAt: number;
  raised: Hex; cash: Hex; outstanding: Hex; owedTotal: Hex; stock: Hex; withdrawn: Hex; covered: Hex; investors: Address[];
};
type Holding = { units: Hex; received: Hex; owed: Hex; stockReceived: Hex; claimedObs: number; subscribed: boolean; redeemed: boolean };
/** A sealed figure on screen: still sealed, opened to a value, or refused. */
type Seal = { state: 'sealed' } | { state: 'busy' } | { state: 'open'; value: bigint } | { state: 'refused' };
type Live = Record<string, { price: number; at: number; status?: string }>;
type KeeperNote = { id: number; due: string; symbols: string[]; prices?: number[]; holds: string[] };

const NO_AUDITOR = '0x0000000000000000000000000000000000000000';
const ZERO = `0x${'0'.repeat(64)}`;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const pct = (bps: number, digits = 2) => `${(bps / 100).toFixed(digits).replace(/\.?0+$/, '')}%`;
const symbolsOf = (feeds: number[]) => feeds.map((f) => feedById(f)?.symbol ?? `#${f}`);
const price = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function loadNote(id: number): Promise<Note> {
  const [t, p, s, investors] = await Promise.all([read('terms', [BigInt(id)]), read('progress', [BigInt(id)]), read('totals', [BigInt(id)]), read('investorsOf', [BigInt(id)])]);
  return {
    id, issuer: p.issuer, auditor: t.auditor, cap: t.cap, feeds: [...t.feeds], couponBps: t.couponBps, couponBarrierBps: t.couponBarrierBps,
    autocallBps: t.autocallBps, autocallFrom: t.autocallFrom, knockInBps: t.knockInBps, memoryCoupon: t.memoryCoupon, periods: t.periods,
    subscribeUntil: Number(t.subscribeUntil), periodSeconds: t.periodSeconds, stockHaircutBps: t.stockHaircutBps, subscribers: p.subscribers,
    strikes: p.strikes.map((x: bigint) => Number(x) / 1e6), levels: [...p.levels], cumCouponBps: [...p.cumCouponBps], missed: p.missed,
    ended: p.ended, redemptionBps: p.redemptionBps, endedAt: Number(p.endedAt), totalRevealed: p.totalRevealed, coverCheckedAt: Number(p.coverCheckedAt),
    raised: s.raised, cash: s.cash, outstanding: s.outstanding, owedTotal: s.owedTotal, stock: s.stock, withdrawn: s.withdrawn, covered: s.covered, investors,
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
const stage = (n: Note, now: number) => (n.ended ? (n.levels.length < n.periods ? 'ended early' : 'matured') : now < n.subscribeUntil ? 'open' : 'running');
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
  periods: '4', periodMin: '5', windowMin: '10', haircut: '60', auditor: '', days: '14',
};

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
  const [releaseAmount, setReleaseAmount] = useState('1');
  const [viewer, setViewer] = useState('');
  const [transfer, setTransfer] = useState({ to: '', amount: '50' });
  const [form, setForm] = useState(FORM);
  const [live, setLive] = useState<Live>({});
  const [keeper, setKeeper] = useState<KeeperNote[]>([]);
  const [stockPrice, setStockPrice] = useState(0);
  const [cover, setCover] = useState<'yes' | 'no' | 'busy' | null>(null);
  const [replay, setReplay] = useState<{ form?: Backtest | null | 'loading' | 'failed'; note?: Backtest | null | 'loading' | 'failed' }>({});

  const note = useMemo(() => notes.find((n) => n.id === selected) ?? null, [notes, selected]);
  const role = { issuer: same(wallet?.address, note?.issuer), auditor: same(wallet?.address, note?.auditor) };
  const mine = wallet && note ? holdings[wallet.address.toLowerCase()] : undefined;
  const names = note ? symbolsOf(note.feeds) : [];

  const refresh = useCallback(async () => {
    const count = Number(await read('noteCount'));
    const all = await Promise.all(Array.from({ length: count }, (_, i) => loadNote(i)));
    setNotes(all.reverse());
    setSelected((s) => (s === null && count ? count - 1 : s));
    setStockPrice(Number(await read('stockPrice')) / 1e6);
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
  useEffect(() => { setSeals({}); setCover(null); setReplay((r) => ({ form: r.form })); }, [wallet?.address, selected]);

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
  const waitingForPrices = !!note && !note.ended && now >= note.subscribeUntil &&
    (note.strikes.length === 0 || now >= note.subscribeUntil + (note.levels.length + 1) * note.periodSeconds);
  useEffect(() => {
    if (!waitingForPrices) return setKeeper([]);
    let stop = false;
    const load = () => fetch('/api/keeper').then((r) => (r.ok ? r.json() : null)).then((b) => { if (!stop && b?.notes) setKeeper(b.notes); }).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => { stop = true; clearInterval(t); };
  }, [waitingForPrices, selected]);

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
      setSeals({}); setCover(null);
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

  const readCover = async () => {
    if (!wallet || !note) return setMessage({ text: 'Connect a wallet to read the answer.', bad: true });
    setCover('busy');
    try { setCover((await revealPublic(wallet, note.covered)) === 1n ? 'yes' : 'no'); }
    catch (e: any) { setCover(null); setMessage({ text: `Could not read the answer yet: ${String(e?.message ?? e).slice(0, 160)}`, bad: true }); }
  };

  // The issue form as terms.
  const draft = {
    couponBps: Math.round(Number(form.coupon) * 100), couponBarrierBps: Math.round(Number(form.couponBarrier) * 100),
    autocallBps: Math.round(Number(form.autocall || 0) * 100), autocallFrom: Number(form.autocallFrom || 1),
    knockInBps: Math.round(Number(form.knockIn) * 100), memoryCoupon: form.memory, periods: Number(form.periods),
  };
  const draftOk = form.symbols.length >= 1 && form.symbols.length <= 3 && draft.couponBps > 0 && draft.couponBarrierBps > 0 &&
    draft.knockInBps <= 10000 && draft.periods >= 1 && draft.periods <= 24 && Number(form.cap) > 0 && Number(form.periodMin) > 0 && Number(form.windowMin) > 0 &&
    Number(form.haircut) >= 0 && Number(form.haircut) <= 100 && (!form.auditor || /^0x[0-9a-fA-F]{40}$/.test(form.auditor));
  const runReplay = async (which: 'form' | 'note', rule: Rule, symbols: string[], days: number) => {
    setReplay((r) => ({ ...r, [which]: 'loading' }));
    try { const series = await history(symbols); setReplay((r) => ({ ...r, [which]: backtest(rule, series, days) })); }
    catch { setReplay((r) => ({ ...r, [which]: 'failed' })); }
  };
  const toggleSymbol = (s: string) => setForm((f) => ({ ...f, symbols: f.symbols.includes(s) ? f.symbols.filter((x) => x !== s) : f.symbols.length < 3 ? [...f.symbols, s] : f.symbols }));

  const subscriptionsOpen = note ? now < note.subscribeUntil : false;
  const checksDone = note?.levels.length ?? 0;
  const couponsDue = !!(note && mine?.subscribed && !mine.redeemed && note.cumCouponBps[checksDone] > note.cumCouponBps[mine.claimedObs]);
  const canTakeStock = !!(note && note.ended && note.stockHaircutBps > 0 && now >= note.endedAt + note.periodSeconds);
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
        <p>Terms, prices and every rule are public. How much each investor holds, what each is paid and how much collateral the issuer has locked stay encrypted on-chain with Zama FHE.</p>
        <div className="see">
          <div><span className="k">An investor sees</span>Their own holding, payments received, and anything still owed to them.</div>
          <div><span className="k">The issuer sees</span>Totals only: raised, cash, collateral, total owed. Never one investor’s size.</div>
          <div><span className="k">The auditor sees</span>Every figure of the note they were named on at issuance.</div>
          <div><span className="k">Everyone sees</span>Terms, every price and what each check paid per unit, who holds the note, and one yes/no: is it fully covered?</div>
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
            </div>
            <label className="check"><input type="checkbox" checked={form.memory} onChange={(e) => setForm({ ...form, memory: e.target.checked })} />A missed coupon is paid with the next one earned</label>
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
                <span className={`status ${subscriptionsOpen ? 'open' : note.ended ? 'done' : 'live'}`}>
                  {subscriptionsOpen ? `Subscriptions close in ${duration(Math.max(1, note.subscribeUntil - now))}`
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
                <div><dt>Issuer</dt><dd><a href={`${EXPLORER}/address/${note.issuer}`} target="_blank" rel="noreferrer">{short(note.issuer)}</a></dd></div>
                <div><dt>Auditor</dt><dd>{same(note.auditor, NO_AUDITOR) ? 'None' : <a href={`${EXPLORER}/address/${note.auditor}`} target="_blank" rel="noreferrer">{short(note.auditor)}</a>}</dd></div>
                <div><dt>Paid in</dt><dd>Confidential USDC (test)</dd></div>
                <div><dt>Prices written by</dt><dd><a href={`${EXPLORER}/address/${REPORTER}`} target="_blank" rel="noreferrer">the keeper</a></dd></div>
              </dl>

              <h3>Prices and checks <span className="hint">public: Atlas’s price, written only when CoinMarketCap agrees</span></h3>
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
                <thead><tr><th>Check</th><th>Due</th><th>Worst performer</th><th>Coupon per unit</th><th>Result</th></tr></thead>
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
                        <td>{done ? (note.ended && k === checksDone ? `Ended: repaid at ${pct(note.redemptionBps)}` : coupon ? 'Coupon paid' : 'Below the coupon line') : ''}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {waitingForPrices && (
                <p className="muted small">
                  {note.subscribers === 0 ? 'No one subscribed, so the keeper leaves this note alone.'
                    : waiting?.holds.length ? `The keeper is waiting: ${waiting.holds.join('; ')}. It tries again every minute.`
                    : 'Prices are due: the keeper writes them within about a minute, once Atlas and CoinMarketCap agree.'}
                </p>
              )}
              <div className="row tight">
                <button onClick={() => runReplay('note', ruleOf(note), names, days)}>Replay these terms on history</button>
                <span className="muted small">with checks {days} days apart</span>
              </div>
              {replay.note !== undefined && <BacktestResult result={replay.note} days={days} />}

              <h3>Sealed totals <span className="hint">readable by the issuer and the auditor</span></h3>
              <table className="book">
                <thead><tr><th>Raised</th><th>Cash in the note</th><th>{STOCK_SYMBOL} locked</th><th>Units outstanding</th><th>Owed to investors</th><th>Taken by issuer</th><th></th></tr></thead>
                <tbody><tr>
                  <td>{note.totalRevealed && seal('raised').state !== 'open' && seal('raised').state !== 'busy'
                    ? <span className="fig sealed"><span className="pub">published</span><button className="link" onClick={() => openWith('raised', (w) => revealPublic(w, note.raised))}>Read</button></span>
                    : <Sealed seal={seal('raised')} />}</td>
                  <td><Sealed seal={seal('cash')} /></td>
                  <td><Sealed seal={seal('stock')} /></td>
                  <td><Sealed seal={seal('outstanding')} /></td>
                  <td><Sealed seal={seal('owedTotal')} /></td>
                  <td><Sealed seal={seal('withdrawn')} /></td>
                  <td><button className="link" onClick={() => open(['raised', 'cash', 'stock', 'outstanding', 'owedTotal', 'withdrawn'], [note.raised, note.cash, note.stock, note.outstanding, note.owedTotal, note.withdrawn])}>Reveal totals</button></td>
                </tr></tbody>
              </table>
              <div className="cover">
                <div>
                  <span className="k">Cover check · public</span>
                  <b>Do the note’s cash and counted collateral cover what investors are due?</b>
                  <span className="muted small">Computed on the encrypted figures. Only the yes or no is published{stockPrice ? `; ${STOCK_SYMBOL} is valued at ${price(stockPrice)}` : ''}.</span>
                </div>
                <div className="answer">
                  {cover === 'yes' && <span className="yes">Yes, covered</span>}
                  {cover === 'no' && <span className="no">No, short</span>}
                  {cover === 'busy' && <span className="muted">reading…</span>}
                  {cover === null && (note.coverCheckedAt ? <button onClick={readCover}>Read answer of {when(note.coverCheckedAt)}</button> : <span className="muted small">Not checked yet</span>)}
                  <button disabled={!!busy || subscriptionsOpen} onClick={() => run('cover', act('checkCover', [BigInt(note.id)]), 'Checked. Anyone can now read the answer.')}>{busy === 'cover' ? 'Checking…' : 'Check now'}</button>
                </div>
              </div>

              <h3>The book <span className="hint">who holds the note is public; how much is not</span></h3>
              {note.investors.length === 0 ? <p className="muted">No subscriptions yet.</p> : (
                <table className="book holders">
                  <thead><tr><th>Investor</th><th>Holding</th><th>Received</th><th>Owed</th><th>{STOCK_SYMBOL} taken</th><th>Coupons collected</th><th></th></tr></thead>
                  <tbody>
                    {note.investors.map((a) => {
                      const h = holdings[a.toLowerCase()]; const k = a.toLowerCase();
                      return (
                        <tr key={a} className={same(a, wallet?.address) ? 'me' : ''}>
                          <td>{short(a)}{same(a, wallet?.address) && <span className="you">you</span>}</td>
                          <td><Sealed seal={seal(`${k}:u`)} /></td><td><Sealed seal={seal(`${k}:r`)} /></td><td><Sealed seal={seal(`${k}:o`)} /></td><td><Sealed seal={seal(`${k}:s`)} /></td>
                          <td>{h ? (h.redeemed ? 'redeemed' : `to check ${h.claimedObs} of ${checksDone}`) : '…'}</td>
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
                    <button disabled={!!busy || !couponsDue} onClick={() => run('coupon', act('claimCoupons', [BigInt(note.id)]), 'Coupons collected. If the note was short of cash, the amount is recorded as owed to you.')}>{busy === 'coupon' ? 'Collecting…' : 'Collect coupons'}</button>
                    <button disabled={!!busy || !mine?.subscribed || mine.redeemed || !note.ended} onClick={() => run('redeem', act('redeem', [BigInt(note.id)]), `Redeemed at ${pct(note.redemptionBps)} per unit, with any coupons not yet collected. Anything the note could not pay is recorded as owed.`)}>{busy === 'redeem' ? 'Redeeming…' : 'Redeem'}</button>
                    <button disabled={!!busy || !mine?.subscribed} onClick={() => run('owed', act('settleOwed', [BigInt(note.id)]), 'Collected what was owed, if the note had the cash.')}>{busy === 'owed' ? 'Collecting…' : 'Collect owed'}</button>
                    {note.stockHaircutBps > 0 && <button disabled={!!busy || !mine?.subscribed || !canTakeStock} title="Once the note has ended and one more period has passed" onClick={() => run('take', act('takeStock', [BigInt(note.id)]), `Took ${STOCK_SYMBOL} from the collateral for what was owed, if enough was locked.`)}>{busy === 'take' ? 'Taking…' : `Take ${STOCK_SYMBOL} for owed`}</button>}
                  </div>
                  <div className="row">
                    <input aria-label="Address to transfer units to" value={transfer.to} onChange={(e) => setTransfer({ ...transfer, to: e.target.value.trim() })} placeholder="Transfer units to 0x…" />
                    <input className="num" aria-label="Units to transfer" value={transfer.amount} onChange={(e) => setTransfer({ ...transfer, amount: e.target.value })} inputMode="decimal" />
                    <button disabled={!!busy || !mine?.subscribed || mine.redeemed || couponsDue || !/^0x[0-9a-fA-F]{40}$/.test(transfer.to)} title={couponsDue ? 'Collect your coupons first' : ''} onClick={() => run('transfer', sealedAct('transferUnits', note.id, transfer.amount, [transfer.to]), 'Transferred. The size is encrypted; only you, the receiver and the auditor can read it.')}>{busy === 'transfer' ? 'Encrypting…' : 'Transfer'}</button>
                  </div>
                  <div className="row">
                    <input aria-label="Address to disclose to" value={viewer} onChange={(e) => setViewer(e.target.value.trim())} placeholder="Show my figures to 0x…" />
                    <button disabled={!!busy || !mine?.subscribed || !/^0x[0-9a-fA-F]{40}$/.test(viewer)} onClick={() => run('disclose', act('discloseTo', [BigInt(note.id), viewer]), 'Disclosed: that address can now open your current figures for this note.')}>{busy === 'disclose' ? 'Disclosing…' : 'Disclose'}</button>
                  </div>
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
                        <span>Lock an encrypted amount as collateral</span>
                        <input aria-label="Stock tokens to lock" value={stockAmount} onChange={(e) => setStockAmount(e.target.value)} inputMode="decimal" />
                        <button disabled={!!busy || !role.issuer || !operator.stock} onClick={() => run('pledge', sealedAct('pledgeStock', note.id, stockAmount), `Locked. Counted at ${pct(note.stockHaircutBps)} of its value towards the note’s cover.`)}>{busy === 'pledge' ? 'Encrypting…' : 'Lock'}</button>
                      </li>
                    </ol>
                  )}
                  <div className="row">
                    <input aria-label="Cash to add" value={cashAmount} onChange={(e) => setCashAmount(e.target.value)} inputMode="decimal" />
                    <button disabled={!!busy || !role.issuer || !operator.cash} onClick={() => run('cash', sealedAct('addCash', note.id, cashAmount), 'Cash added to the note, for coupons and redemption.')}>{busy === 'cash' ? 'Encrypting…' : 'Add cash'}</button>
                  </div>
                  <div className="row">
                    <button disabled={!!busy || !role.issuer || subscriptionsOpen} onClick={() => run('withdraw', act('withdrawCash', [BigInt(note.id)]), 'Took the cash the note does not need. Nothing moves if the note would no longer be covered.')}>{busy === 'withdraw' ? 'Withdrawing…' : 'Take free cash'}</button>
                    <button disabled={!!busy || !role.issuer || subscriptionsOpen || note.totalRevealed} onClick={() => run('publish', act('revealTotal', [BigInt(note.id)]), 'The total raised is now public. Individual sizes stay sealed.')}>{note.totalRevealed ? 'Total published' : busy === 'publish' ? 'Publishing…' : 'Publish total raised'}</button>
                  </div>
                  {note.stockHaircutBps > 0 && (
                    <div className="row">
                      <input aria-label="Stock tokens to take back" value={releaseAmount} onChange={(e) => setReleaseAmount(e.target.value)} inputMode="decimal" />
                      <button disabled={!!busy || !role.issuer} onClick={() => run('release', sealedAct('releaseStock', note.id, releaseAmount), `Asked for ${STOCK_SYMBOL} back. Nothing moves unless the note stays covered without it.`)}>{busy === 'release' ? 'Encrypting…' : `Take ${STOCK_SYMBOL} back`}</button>
                    </div>
                  )}
                  <p className="muted small">Subscriptions stay in the note. You can take out only what is above what investors are due, counting locked {STOCK_SYMBOL} at its haircut; the contract checks this on the encrypted figures.</p>
                  {role.issuer && !operator.cash && <p className="muted small">Use “Allow” in the Invest panel once, so the note can take cash you add.</p>}
                  <h3>Auditor</h3>
                  <p className="muted small">{same(note.auditor, NO_AUDITOR) ? 'This note has no auditor.' : role.auditor ? 'You are the auditor: every “Reveal” above opens for you, including missed payments in the Owed column.' : `Named at issuance: ${short(note.auditor)}. Connected as that address, every “Reveal” above opens.`}</p>
                </section>
              </div>
            </>
          )}
        </main>
      </div>

      <footer>
        Contract <a href={`${EXPLORER}/address/${SEALED}`} target="_blank" rel="noreferrer">{short(SEALED)}</a> on BNB Chain testnet · prices: Atlas on BNB Chain, confirmed by CoinMarketCap · confidential USDC by Zama (test) ·
        {' '}{STOCK_SYMBOL} is a test token (feed {STOCK_FEED}) · not audited, testnet only · <a href="https://notes.markets" target="_blank" rel="noreferrer">notes.markets</a>
      </footer>
    </div>
  );
}
