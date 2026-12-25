// Issue a note: the main product's numbered steps on one page, with the review alongside.
import { useEffect, useState } from 'react';
import { CUSDC, NOTIFIER, STOCK_FEED, STOCK_SYMBOL, read } from './chain';
import { useApp } from './store';
import { Field, LevelBar, Lock, Replay } from './ui';
import { NO_ADDRESS, describe, pct, subjectOf, titleOf } from './notes';
import { FEEDS } from '../../shared/feeds';

type Market = Record<string, { liquidityUsd: number; volume24hUsd: number; low24h: number; high24h: number }>;
const FORM = {
  symbols: ['TSLAB'], cap: '10000', coupon: '2.5', couponBarrier: '70', autocall: '0', autocallFrom: '2', knockIn: '60', memory: true,
  periods: '2', periodMin: '5', windowMin: '6', haircut: '60', ratio: '50', lagMin: '1', graceMin: '2', auditor: '', alerts: true, delivery: true,
};
const SCHEDULES = [
  { name: '10-minute demo', periods: '2', periodMin: '5', windowMin: '6', lagMin: '1', graceMin: '2' },
  { name: '1-hour demo', periods: '3', periodMin: '20', windowMin: '10', lagMin: '2', graceMin: '5' },
  { name: 'Quarterly, 1 year', periods: '4', periodMin: String(91 * 1440), windowMin: String(3 * 1440), lagMin: String(2 * 1440), graceMin: String(5 * 1440) },
];
const big = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}m` : `$${Math.round(v / 1e3)}k`);
const span = (min: number) => (min >= 1440 ? `${+(min / 1440).toFixed(1)} days` : min >= 60 ? `${+(min / 60).toFixed(1)} h` : `${min} min`);

export function Issue() {
  const { wallet, connect, busy, label, run, act, go } = useApp();
  const [form, setForm] = useState(FORM);
  const [market, setMarket] = useState<Market>({});
  const [showReplay, setShowReplay] = useState(false);
  const set = (patch: Partial<typeof FORM>) => setForm((f) => ({ ...f, ...patch }));
  const num = (k: keyof typeof FORM) => ({ value: form[k] as string, onChange: (e: React.ChangeEvent<HTMLInputElement>) => set({ [k]: e.target.value } as any), inputMode: 'decimal' as const });

  const formSymbols = [...new Set([...form.symbols, 'TSLAB'])].sort().join(',');
  useEffect(() => {
    let stop = false;
    fetch(`/api/market/liquidity?symbols=${formSymbols}`).then((r) => (r.ok ? r.json() : null)).then((b) => { if (!stop && b?.markets) setMarket(b.markets); }).catch(() => {});
    return () => { stop = true; };
  }, [formSymbols]);

  const feeds = form.symbols.map((s) => FEEDS.find((f) => f.symbol === s)!.atlasId);
  const draft = {
    couponBps: Math.round(Number(form.coupon) * 100), couponBarrierBps: Math.round(Number(form.couponBarrier) * 100),
    autocallBps: Math.round(Number(form.autocall || 0) * 100), autocallFrom: Number(form.autocallFrom || 1),
    knockInBps: Math.round(Number(form.knockIn) * 100), memoryCoupon: form.memory, periods: Number(form.periods),
  };
  const timingOk = Number(form.lagMin) + Number(form.graceMin) < Number(form.periodMin);
  const ok = form.symbols.length >= 1 && form.symbols.length <= 3 && draft.couponBps > 0 && draft.couponBarrierBps > 0 && draft.knockInBps > 0 &&
    draft.knockInBps <= 10000 && draft.periods >= 1 && draft.periods <= 24 && Number(form.cap) > 0 && Number(form.periodMin) > 0 && Number(form.windowMin) > 0 &&
    Number(form.haircut) >= 0 && Number(form.haircut) <= 100 && Number(form.ratio) >= 0 && Number(form.ratio) <= 300 &&
    Number(form.lagMin) >= 0 && Number(form.graceMin) >= 0 && Number(form.graceMin) <= 7 * 1440 && timingOk && (!form.auditor || /^0x[0-9a-fA-F]{40}$/.test(form.auditor));
  // Guidance from the tokens' real DEX market: a note no larger than 5% of the thinnest token's liquidity, and
  // collateral counted at no more than 100% less three times its 24-hour range (and never above 80%).
  const thinnest = form.symbols.map((s) => market[s]).filter(Boolean).sort((a, b) => a.liquidityUsd - b.liquidityUsd)[0];
  const suggestedCap = thinnest && form.symbols.every((s) => market[s]) ? Math.floor((thinnest.liquidityUsd * 0.05) / 1000) * 1000 : 0;
  const tsla = market.TSLAB;
  const suggestedHaircut = tsla ? Math.max(0, Math.min(80, Math.floor(100 - 3 * ((tsla.high24h - tsla.low24h) / tsla.low24h) * 100))) : 0;
  const canDeliver = form.symbols.length === 1 && FEEDS.find((f) => f.symbol === form.symbols[0])?.atlasId === STOCK_FEED;
  const toggle = (s: string) => set({ symbols: form.symbols.includes(s) ? form.symbols.filter((x) => x !== s) : form.symbols.length < 3 ? [...form.symbols, s] : form.symbols });

  const issue = async () => {
    const terms = {
      token: CUSDC, auditor: form.auditor || NO_ADDRESS, cap: BigInt(Math.round(Number(form.cap) * 1e6)), feeds, ...draft,
      subscribeUntil: BigInt(Math.floor(Date.now() / 1000) + Math.round(Number(form.windowMin) * 60)), periodSeconds: Math.round(Number(form.periodMin) * 60),
      stockHaircutBps: Math.round(Number(form.haircut) * 100), collateralRatioBps: Math.round(Number(form.ratio) * 100),
      settlementLag: Math.round(Number(form.lagMin) * 60), grace: Math.round(Number(form.graceMin) * 60),
      notifier: form.alerts ? NOTIFIER : NO_ADDRESS, stockDelivery: form.delivery && canDeliver,
    };
    if (await run('issue', act('issue', [terms]), 'Note issued. Its terms are public; its book is sealed.')) go(`/note/${Number(await read('noteCount')) - 1}`);
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Issue a note</h1>
          <p className="lede">Raise money from investors against stock tokens you keep. You pledge the stock, pay a coupon, and repay at the end. Investors see the terms before anything goes on-chain; nobody sees who bought how much.</p>
        </div>
      </div>
      <div className="issue-layout">
        <div className="steps">
          <section className="card step">
            <h2><i>1</i>What is it on?</h2>
            <p className="muted small">One to three of Binance’s stock tokens. With more than one, the note follows the weakest.</p>
            <div className="picks">
              {FEEDS.map((f) => <button type="button" key={f.symbol} className={`pick ${form.symbols.includes(f.symbol) ? 'on' : ''}`} aria-pressed={form.symbols.includes(f.symbol)} onClick={() => toggle(f.symbol)}>{f.name} <span>{f.symbol}</span></button>)}
            </div>
          </section>

          <section className="card step">
            <h2><i>2</i>What does it pay?</h2>
            <div className="fields">
              <Field label="Coupon per check (%)"><input aria-label="Coupon per check" {...num('coupon')} /></Field>
              <Field label="Coupon paid at or above (% of start)"><input aria-label="Coupon line" {...num('couponBarrier')} /></Field>
              <Field label="Money back at or above (% of start)" hint="Below it at the end, holders share the fall."><input aria-label="Money-back line" {...num('knockIn')} /></Field>
              <Field label="Repaid early at or above (% of start)" hint="0 = never"><input aria-label="Early repayment line" {...num('autocall')} /></Field>
              {Number(form.autocall) > 0 && <Field label="…from check"><input aria-label="Early repayment from check" {...num('autocallFrom')} /></Field>}
            </div>
            <label className="check"><input type="checkbox" checked={form.memory} onChange={(e) => set({ memory: e.target.checked })} />A missed coupon is paid with the next one earned</label>
          </section>

          <section className="card step">
            <h2><i>3</i>When are the checks?</h2>
            <div className="chips">
              {SCHEDULES.map((s) => { const { name, ...v } = s; const on = (Object.keys(v) as Array<keyof typeof v>).every((k) => form[k] === v[k]); return <button type="button" key={name} className={`pick ${on ? 'on' : ''}`} onClick={() => set(v)}>{name}</button>; })}
            </div>
            <div className="fields">
              <Field label="Number of checks"><input aria-label="Number of checks" {...num('periods')} inputMode="numeric" /></Field>
              <Field label="Minutes between checks" hint={span(Number(form.periodMin) || 0)}><input aria-label="Minutes between checks" {...num('periodMin')} /></Field>
              <Field label="Open to buy for (minutes)" hint={span(Number(form.windowMin) || 0)}><input aria-label="Minutes open to buy" {...num('windowMin')} /></Field>
            </div>
          </section>

          <section className="card step">
            <h2><i>4</i>Collateral and payments</h2>
            <p className="muted small">You take the subscriptions once the book closes. In return you keep collateral in escrow and fund each payment before its date; a payment or margin call not cured within the grace period is a default.</p>
            <div className="fields">
              <Field label="Size limit (USDC)" hint={suggestedCap > 0 ? `Market depth suggests up to ${suggestedCap.toLocaleString('en-US')}${Number(form.cap) > suggestedCap ? '; yours is above it' : ''}` : undefined}><input aria-label="Size limit" {...num('cap')} /></Field>
              <Field label="Escrow must cover (% of amount sold)" hint="0 = no requirement"><input aria-label="Escrow cover" {...num('ratio')} /></Field>
              <Field label={`${STOCK_SYMBOL} collateral counts at (%)`} hint={tsla && Number(form.haircut) > 0 ? `TSLAB moved ${(((tsla.high24h - tsla.low24h) / tsla.low24h) * 100).toFixed(1)}% in 24 h: ${suggestedHaircut}% or less${Number(form.haircut) > suggestedHaircut ? '; yours is above it' : ''}` : '0 = cash only'}><input aria-label="Collateral haircut" {...num('haircut')} /></Field>
              <Field label="Payment date (minutes after a check)"><input aria-label="Payment lag" {...num('lagMin')} /></Field>
              <Field label="Grace period (minutes)"><input aria-label="Grace period" {...num('graceMin')} /></Field>
            </div>
            {!timingOk && <p className="notice warn">A payment’s deadline (payment date plus grace) must fall before the next check.</p>}
            {suggestedCap > 0 && <p className="muted small">DEX liquidity: {form.symbols.filter((s) => market[s]).map((s) => `${s} ${big(market[s].liquidityUsd)}`).join(', ')}. Guidance from the real tokens’ market, not enforced.</p>}
          </section>

          <section className="card step">
            <h2><i>5</i>Who can see what</h2>
            <div className="who-sees">
              <div><b>Always public</b>These terms, every price, the yes/no cover answers, and which wallets hold the note.</div>
              <div><b>Always sealed</b>How much each investor holds and is paid. Each investor opens only their own.</div>
              <div><b>You, the issuer</b>Totals only, once the book has closed.</div>
            </div>
            <label className="check"><input type="checkbox" checked={form.alerts} onChange={(e) => set({ alerts: e.target.checked })} />Email alerts with amounts: let the site’s alert service read each investor’s own figures on this note</label>
            <label className="check"><input type="checkbox" checked={form.delivery && canDeliver} disabled={!canDeliver} onChange={(e) => set({ delivery: e.target.checked })} />Below the money-back line, investors may take {STOCK_SYMBOL} instead of cash{canDeliver ? '' : ' (for a note on Tesla alone)'}</label>
            <Field label="Auditor address (optional)" hint="An auditor can open every figure of this note."><input aria-label="Auditor address" value={form.auditor} onChange={(e) => set({ auditor: e.target.value.trim() })} placeholder="0x…" /></Field>
          </section>
        </div>

        <aside className="card action review">
          <span className="kicker">Review</span>
          {ok ? (
            <>
              <h2>{titleOf(feeds, draft.couponBarrierBps)}</h2>
              <div className="chips"><span className="chip">Phoenix{feeds.length > 1 ? ' · worst-of' : ''}</span><span className="chip">BNB Chain · cUSDC</span><span className="chip seal"><Lock />Sealed book</span></div>
              <div className="headline"><span className="rate">{pct(draft.couponBps)}</span><span>per check, {draft.periods} checks {span(Number(form.periodMin))} apart, if {subjectOf(feeds)} stays above {pct(draft.couponBarrierBps)}</span></div>
              <LevelBar note={{ ...draft, feeds }} levels={feeds.map(() => null)} />
              <p className="muted small">{describe(draft, feeds.length > 1 ? `the weakest of ${form.symbols.join(', ')}` : form.symbols[0])}</p>
              <p className="muted small">Open to buy for {span(Number(form.windowMin))}, up to {Number(form.cap).toLocaleString('en-US')} USDC. Escrow covers {pct(Math.round(Number(form.ratio) * 100))} of the amount sold; payments {span(Number(form.lagMin))} after each check, {span(Number(form.graceMin))} of grace.</p>
            </>
          ) : <p className="muted">Complete the steps to see the note investors will see.</p>}
          {wallet ? <button className="btn primary lg block" disabled={!!busy || !ok} onClick={issue}>{label('issue', 'Issue note', 'Issuing…')}</button>
            : <button className="btn primary lg block" onClick={connect}>Connect Wallet to issue</button>}
          {ok && <button className="btn link" onClick={() => setShowReplay((v) => !v)}>{showReplay ? 'Hide the replay' : 'How would these terms have done?'}</button>}
          {ok && showReplay && <Replay rule={draft} feeds={feeds} />}
        </aside>
      </div>
    </>
  );
}
