// Small pieces every page uses: a sealed figure, the level bar, a note's chips, the replay result.
import { useEffect, useState, type ReactNode } from 'react';
import { usd } from './chain';
import { pct, stageLabel, stageOf, symbolsOf, when, type Note, type RuleLike, type Seal } from './notes';
import { backtest, type Backtest, type DailySeries } from '../../shared/payoff';
import { ruleOf } from './notes';

export function Lock() {
  return <svg className="lock" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor" /><path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>;
}

/** An encrypted figure: dots until the connected wallet opens it, "no access" if the network refuses. */
export function Sealed({ seal, onOpen, unit, label = 'Reveal' }: { seal: Seal; onOpen?: () => void; unit?: string; label?: string }) {
  if (seal.state === 'open') return <span className="fig open">{usd(seal.value)}{unit ? ` ${unit}` : ''}</span>;
  if (seal.state === 'refused') return <span className="fig refused" title="This wallet has no read access to this figure">no access</span>;
  if (seal.state === 'busy') return <span className="fig busy">opening…</span>;
  return (
    <span className="fig sealed">
      <Lock /><span aria-hidden="true">•••••</span><span className="sr">encrypted</span>
      {onOpen && <button className="btn link" onClick={onOpen}>{label}</button>}
    </span>
  );
}

export function StagePill({ note, now }: { note: Note; now: number }) {
  const s = stageOf(note, now);
  return <span className={`pill ${s === 'open' ? 'book' : s === 'running' || s === 'starting' ? 'live' : s === 'defaulted' ? 'bad' : 'done'}`}>{stageLabel(note, s)}</span>;
}

/** Where each stock stands against the note's lines, as in the main product. */
export function LevelBar({ note, levels, legend }: { note: RuleLike & { feeds: number[] }; levels: Array<number | null>; legend?: boolean }) {
  const lo = Math.max(0, note.knockInBps - 4000), top = Math.max(note.autocallBps || 10000, 10000);
  const hi = Math.max(top + 3000, ...levels.map((l) => (l ?? 0) + 800));
  const at = (bps: number) => `${Math.max(0, Math.min(100, ((bps - lo) / (hi - lo)) * 100))}%`;
  const symbols = symbolsOf(note.feeds);
  const early = note.autocallBps > 0;
  const zones: Array<[string, number, number]> = [['loss', lo, note.knockInBps], ['mid', note.knockInBps, note.couponBarrierBps], ['pay', note.couponBarrierBps, early ? note.autocallBps : hi]];
  if (early) zones.push(['early', note.autocallBps, hi]);
  return (
    <div className="level">
      <div className="track" role="img" aria-label={levels.some((l) => l !== null) ? symbols.map((s, i) => `${s} at ${levels[i] === null ? 'no level yet' : pct(levels[i]!, 1)}`).join(', ') : 'No level yet'}>
        {zones.filter(([, a, b]) => b > a).map(([k, a, b], i, all) => <span key={k} className={`zone ${k} ${i === all.length - 1 ? 'last' : ''}`} style={{ left: at(a), width: `calc(${at(b)} - ${at(a)})` }} />)}
        {levels.map((l, i) => l !== null && <span key={i} className={`marker ${i % 2 ? 'below' : ''}`} style={{ left: at(l) }}><b>{symbols[i]} {pct(l, 1)}</b></span>)}
      </div>
      <div className="ticks">
        <span style={{ left: at(note.knockInBps) }}>{pct(note.knockInBps)}</span>
        {note.couponBarrierBps !== note.knockInBps && <span style={{ left: at(note.couponBarrierBps) }}>{pct(note.couponBarrierBps)}</span>}
        {early && <span style={{ left: at(note.autocallBps) }}>{pct(note.autocallBps)}</span>}
      </div>
      {legend && (
        <div className="legend">
          <span><i className="zone loss" />Below {pct(note.knockInBps)}: at the end you share the fall</span>
          {note.couponBarrierBps > note.knockInBps && <span><i className="zone mid" />{pct(note.knockInBps)}–{pct(note.couponBarrierBps)}: money back, no coupon</span>}
          <span><i className="zone pay" />{early ? `${pct(note.couponBarrierBps)}–${pct(note.autocallBps)}` : `Above ${pct(note.couponBarrierBps)}`}: coupon paid</span>
          {early && <span><i className="zone early" />Above {pct(note.autocallBps)}: repaid early</span>}
        </div>
      )}
    </div>
  );
}

async function history(symbols: string[]): Promise<DailySeries[]> {
  const res = await fetch(`/api/market/history?symbols=${symbols.join(',')}`);
  if (!res.ok) throw new Error('no history');
  const body = (await res.json()) as { series: Record<string, Array<[number, number]>> };
  return symbols.map((s) => body.series[s] ?? []);
}

/** "How these terms would have done": the note's rules replayed from every past start day. */
export function Replay({ rule, feeds, days = 14 }: { rule: RuleLike; feeds: number[]; days?: number }) {
  const [result, setResult] = useState<Backtest | null | 'loading' | 'failed'>('loading');
  const key = JSON.stringify([ruleOf(rule), feeds, days]);
  useEffect(() => {
    let stop = false;
    setResult('loading');
    history(symbolsOf(feeds)).then((series) => { if (!stop) setResult(backtest(ruleOf(rule), series, days)); }).catch(() => { if (!stop) setResult('failed'); });
    return () => { stop = true; };
  }, [key]);
  if (result === 'loading') return <p className="muted small">Replaying on the tokens’ price history…</p>;
  if (result === 'failed') return <p className="muted small">Price history is not available right now.</p>;
  if (!result) return <p className="muted small">The tokens’ history is too short for these terms with checks {days} days apart.</p>;
  const share = (n: number) => `${Math.round((n / result.starts) * 100)}%`;
  return (
    <>
      <p className="muted small">Replayed from each of {result.starts} start days ({when(result.from).split(',')[0]} to {when(result.to).split(',')[0]}) on CoinMarketCap’s daily prices of {symbolsOf(feeds).join(' and ')}, checks {days} days apart.</p>
      <dl className="stats">
        <div><dt>Redeemed early</dt><dd>{share(result.calledEarly)}</dd></div>
        <div><dt>Paid every coupon</dt><dd>{share(result.allCoupons)}</dd></div>
        <div><dt>Ended with a loss</dt><dd>{share(result.loss)}</dd></div>
        <div><dt>Average paid per 1 USDC</dt><dd>{(result.avgTotal / 10000).toFixed(3)}</dd></div>
        <div><dt>Worst start</dt><dd>{(result.worstTotal / 10000).toFixed(3)}</dd></div>
      </dl>
      <p className="muted small">What happened, not what will: {result.starts} overlapping periods of one market.</p>
    </>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}
