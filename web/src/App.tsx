import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Address, Hex } from 'viem';
import {
  CUSDC, EXPLORER, SEALED, NotEntitled, abi, allowNotes, balanceOf, connect, encryptAmount, getTestMoney, hasWallet,
  isOperator, read, reveal, revealPublic, short, units, usd, write, type Wallet,
} from './chain';

type Note = {
  id: number; issuer: Address; auditor: Address; cap: bigint; couponBps: number; periods: number;
  subscribeUntil: number; periodSeconds: number; subscribers: number; totalRevealed: boolean;
  raised: Hex; withdrawn: Hex; pool: Hex; elapsed: number; investors: Address[];
};
type Holding = { units: Hex; received: Hex; owed: Hex; couponsClaimed: number; subscribed: boolean };
/** A sealed figure on screen: still sealed, opened to a value, or refused. */
type Seal = { state: 'sealed' } | { state: 'busy' } | { state: 'open'; value: bigint } | { state: 'refused' };

const NO_AUDITOR = '0x0000000000000000000000000000000000000000';
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

async function loadNote(id: number): Promise<Note> {
  const [t, totals, elapsed, investors] = await Promise.all([read('terms', [BigInt(id)]), read('totals', [BigInt(id)]), read('periodsElapsed', [BigInt(id)]), read('investorsOf', [BigInt(id)])]);
  return {
    id, issuer: t[0], auditor: t[1], cap: t[3], couponBps: Number(t[4]), periods: Number(t[5]), subscribeUntil: Number(t[6]),
    periodSeconds: Number(t[7]), subscribers: Number(t[8]), totalRevealed: t[9], raised: totals[0], withdrawn: totals[1], pool: totals[2],
    elapsed: Number(elapsed), investors,
  };
}

function duration(s: number) {
  if (s % 86400 === 0) return `${s / 86400} day${s === 86400 ? '' : 's'}`;
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} h`;
  return s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;
}
const when = (ts: number) => new Date(ts * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function Sealed({ seal, onOpen, disabled }: { seal: Seal; onOpen?: () => void; disabled?: boolean }) {
  if (seal.state === 'open') return <span className="fig open">{usd(seal.value)}</span>;
  if (seal.state === 'refused') return <span className="fig refused" title="This wallet has no read access to this figure">no access</span>;
  if (seal.state === 'busy') return <span className="fig busy">opening…</span>;
  return (
    <span className="fig sealed">
      <span aria-hidden="true">●●●●●</span>
      {onOpen && <button className="link" onClick={onOpen} disabled={disabled}>Reveal</button>}
    </span>
  );
}

export function App() {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [holdings, setHoldings] = useState<Record<string, Holding>>({});
  const [seals, setSeals] = useState<Record<string, Seal>>({});
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<{ text: string; tx?: string; bad?: boolean } | null>(null);
  const [now, setNow] = useState(Math.floor(Date.now() / 1000));
  const [operator, setOperator] = useState(false);
  const [amount, setAmount] = useState('250');
  const [fundAmount, setFundAmount] = useState('25');
  const [viewer, setViewer] = useState('');
  const [form, setForm] = useState({ cap: '10000', coupon: '2.5', periods: '2', periodMin: '5', windowMin: '10', auditor: '' });

  const note = useMemo(() => notes.find((n) => n.id === selected) ?? null, [notes, selected]);
  const role = { issuer: same(wallet?.address, note?.issuer), auditor: same(wallet?.address, note?.auditor) };
  const mine = wallet && note ? holdings[wallet.address.toLowerCase()] : undefined;

  const refresh = useCallback(async () => {
    const count = Number(await read('noteCount'));
    const all = await Promise.all(Array.from({ length: count }, (_, i) => loadNote(i)));
    setNotes(all.reverse());
    setSelected((s) => (s === null && count ? count - 1 : s));
  }, []);

  useEffect(() => { refresh().catch((e) => setMessage({ text: `Could not load notes: ${e.message}`, bad: true })); }, [refresh]);
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000); return () => clearInterval(t); }, []);

  // Holdings of the selected note (the encrypted handles are public; their contents are not).
  useEffect(() => {
    if (!note) return;
    const who = [...note.investors];
    if (wallet && !who.some((a) => same(a, wallet.address))) who.push(wallet.address);
    Promise.all(who.map((a) => read('holdingOf', [BigInt(note.id), a]))).then((rows) => {
      const next: Record<string, Holding> = {};
      rows.forEach((r, i) => { next[who[i].toLowerCase()] = { units: r[0], received: r[1], owed: r[2], couponsClaimed: Number(r[3]), subscribed: r[4] }; });
      setHoldings(next);
    });
  }, [note, wallet]);
  useEffect(() => { if (wallet) isOperator(wallet.address).then(setOperator); }, [wallet, notes]);
  // A figure that changed on-chain is a new encrypted value: anything opened earlier is sealed again.
  useEffect(() => setSeals({}), [wallet?.address, selected]);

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

  const onConnect = async () => {
    setBusy('connect');
    try { setWallet(await connect()); setMessage(null); } catch (e: any) { setMessage({ text: e.message, bad: true }); } finally { setBusy(''); }
  };

  const subscriptionsOpen = note ? now < note.subscribeUntil : false;
  const maturity = note ? note.subscribeUntil + note.periods * note.periodSeconds : 0;
  const matured = note ? now >= maturity : false;
  const couponDue = !!(note && mine?.subscribed && mine.couponsClaimed < Math.min(note.periods, Math.max(0, Math.floor((now - note.subscribeUntil) / note.periodSeconds))));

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
        <h1>A structured note with a sealed book.</h1>
        <p>The terms and every rule are public. How much each investor holds, and what each is paid, stays encrypted on-chain with Zama FHE.</p>
        <div className="see">
          <div><span className="k">An investor sees</span>Their own holding, payments received, and anything still owed to them.</div>
          <div><span className="k">The issuer sees</span>Totals only: raised, withdrawn, set aside. Never one investor’s size.</div>
          <div><span className="k">The auditor sees</span>Every figure of the note they were named on at issuance.</div>
          <div><span className="k">Everyone sees</span>Terms, dates, who subscribed, which coupons were claimed, and the code.</div>
        </div>
      </section>

      {message && (
        <div className={`notice ${message.bad ? 'bad' : ''}`} role="status">
          {message.text} {message.tx && <a href={`${EXPLORER}/tx/${message.tx}`} target="_blank" rel="noreferrer">View transaction</a>}
        </div>
      )}
      {!hasWallet() && <div className="notice">Reading is open to everyone. To subscribe or open a sealed figure you need a wallet on BNB Chain testnet, with a little test BNB for fees.</div>}

      <div className="cols">
        <aside>
          <h2>Notes</h2>
          {notes.length === 0 && <p className="muted">No notes yet. Issue the first one below.</p>}
          <ul className="list">
            {notes.map((n) => (
              <li key={n.id}>
                <button className={`card ${n.id === selected ? 'on' : ''}`} onClick={() => setSelected(n.id)}>
                  <span className="k">Note {n.id} · {now < n.subscribeUntil ? 'open' : now >= n.subscribeUntil + n.periods * n.periodSeconds ? 'matured' : 'running'}</span>
                  <b>{(n.couponBps / 100).toFixed(2)}% × {n.periods}</b>
                  <span className="muted">{n.subscribers} investor{n.subscribers === 1 ? '' : 's'} · limit {usd(n.cap)}</span>
                </button>
              </li>
            ))}
          </ul>

          <h2>Issue a note</h2>
          <form className="form" onSubmit={(e) => {
            e.preventDefault();
            const until = Math.floor(Date.now() / 1000) + Math.round(Number(form.windowMin) * 60);
            run('issue', act('issue', [CUSDC, form.auditor || NO_AUDITOR, units(form.cap), Math.round(Number(form.coupon) * 100), Number(form.periods), until, Math.round(Number(form.periodMin) * 60)]), 'Note issued. Its terms are public; its book is sealed.')
              .then(async () => setSelected(Number(await read('noteCount')) - 1));
          }}>
            <label>Size limit (USDC)<input value={form.cap} onChange={(e) => setForm({ ...form, cap: e.target.value })} inputMode="decimal" /></label>
            <label>Coupon per period (%)<input value={form.coupon} onChange={(e) => setForm({ ...form, coupon: e.target.value })} inputMode="decimal" /></label>
            <label>Periods<input value={form.periods} onChange={(e) => setForm({ ...form, periods: e.target.value })} inputMode="numeric" /></label>
            <label>Period length (minutes)<input value={form.periodMin} onChange={(e) => setForm({ ...form, periodMin: e.target.value })} inputMode="decimal" /></label>
            <label>Subscriptions open for (minutes)<input value={form.windowMin} onChange={(e) => setForm({ ...form, windowMin: e.target.value })} inputMode="decimal" /></label>
            <label>Auditor address (optional)<input value={form.auditor} onChange={(e) => setForm({ ...form, auditor: e.target.value.trim() })} placeholder="0x…" /></label>
            <button className="primary" disabled={!!busy}>{busy === 'issue' ? 'Issuing…' : 'Issue note'}</button>
          </form>
        </aside>

        <main>
          {!note ? <p className="muted">Select a note.</p> : (
            <>
              <div className="head">
                <h2>Note {note.id}</h2>
                <span className={`status ${subscriptionsOpen ? 'open' : matured ? 'done' : 'live'}`}>
                  {subscriptionsOpen ? `Subscriptions close in ${duration(Math.max(1, note.subscribeUntil - now))}` : matured ? 'Matured' : `Coupon ${Math.min(note.periods, note.elapsed + 1)} of ${note.periods} running`}
                </span>
              </div>

              <h3>Public terms</h3>
              <dl className="terms">
                <div><dt>Coupon</dt><dd>{(note.couponBps / 100).toFixed(2)}% per period</dd></div>
                <div><dt>Periods</dt><dd>{note.periods} × {duration(note.periodSeconds)}</dd></div>
                <div><dt>Size limit</dt><dd>{usd(note.cap)} USDC</dd></div>
                <div><dt>Subscriptions close</dt><dd>{when(note.subscribeUntil)}</dd></div>
                <div><dt>Maturity</dt><dd>{when(maturity)}</dd></div>
                <div><dt>Issuer</dt><dd><a href={`${EXPLORER}/address/${note.issuer}`} target="_blank" rel="noreferrer">{short(note.issuer)}</a></dd></div>
                <div><dt>Auditor</dt><dd>{same(note.auditor, NO_AUDITOR) ? 'None' : <a href={`${EXPLORER}/address/${note.auditor}`} target="_blank" rel="noreferrer">{short(note.auditor)}</a>}</dd></div>
                <div><dt>Paid in</dt><dd>Confidential USDC (test)</dd></div>
              </dl>

              <h3>Sealed totals <span className="hint">readable by the issuer and the auditor</span></h3>
              <table className="book">
                <thead><tr><th>Raised</th><th>Withdrawn by issuer</th><th>Set aside for payments</th><th></th></tr></thead>
                <tbody><tr>
                  <td>{note.totalRevealed && seal('raised').state !== 'open' && seal('raised').state !== 'busy'
                    ? <span className="fig sealed"><span className="pub">published</span><button className="link" onClick={async () => { if (!wallet) return setMessage({ text: 'Connect a wallet to read the published total.', bad: true }); setSeals((s) => ({ ...s, raised: { state: 'busy' } })); try { const v = await revealPublic(wallet, note.raised); setSeals((s) => ({ ...s, raised: { state: 'open', value: v } })); } catch (e: any) { setSeals((s) => ({ ...s, raised: { state: 'sealed' } })); setMessage({ text: e.message, bad: true }); } }}>Read</button></span>
                    : <Sealed seal={seal('raised')} />}</td>
                  <td><Sealed seal={seal('withdrawn')} /></td>
                  <td><Sealed seal={seal('pool')} /></td>
                  <td><button className="link" onClick={() => open(['raised', 'withdrawn', 'pool'], [note.raised, note.withdrawn, note.pool])}>Reveal totals</button></td>
                </tr></tbody>
              </table>

              <h3>The book <span className="hint">who subscribed is public; how much is not</span></h3>
              {note.investors.length === 0 ? <p className="muted">No subscriptions yet.</p> : (
                <table className="book">
                  <thead><tr><th>Investor</th><th>Holding</th><th>Received</th><th>Owed</th><th>Coupons claimed</th><th></th></tr></thead>
                  <tbody>
                    {note.investors.map((a) => {
                      const h = holdings[a.toLowerCase()]; const k = a.toLowerCase();
                      return (
                        <tr key={a} className={same(a, wallet?.address) ? 'me' : ''}>
                          <td>{short(a)}{same(a, wallet?.address) && <span className="you">you</span>}</td>
                          <td><Sealed seal={seal(`${k}:u`)} /></td><td><Sealed seal={seal(`${k}:r`)} /></td><td><Sealed seal={seal(`${k}:o`)} /></td>
                          <td>{h ? `${h.couponsClaimed} of ${note.periods}` : '…'}</td>
                          <td>{h && <button className="link" onClick={() => open([`${k}:u`, `${k}:r`, `${k}:o`], [h.units, h.received, h.owed])}>Reveal</button>}</td>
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
                      <span className="inline">Balance <Sealed seal={seal('bal')} onOpen={async () => { if (!wallet) return setMessage({ text: 'Connect a wallet first.', bad: true }); setSeals((s) => ({ ...s, bal: { state: 'busy' } })); try { const v = await balanceOf(wallet); setSeals((s) => ({ ...s, bal: { state: 'open', value: v } })); } catch (e: any) { setSeals((s) => ({ ...s, bal: { state: 'sealed' } })); setMessage({ text: e.message, bad: true }); } }} /></span>
                    </li>
                    <li>
                      <span>Let the note take your payment</span>
                      {operator ? <span className="ok">Allowed</span> : <button onClick={() => run('allow', (w) => allowNotes(w), 'The note contract may now move confidential USDC you subscribe with.')} disabled={!!busy}>{busy === 'allow' ? 'Allowing…' : 'Allow'}</button>}
                    </li>
                    <li>
                      <span>Subscribe an encrypted amount</span>
                      <input aria-label="Amount to subscribe" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
                      <button className="primary" disabled={!!busy || !subscriptionsOpen || !operator} onClick={() => run('subscribe', async (w) => act('subscribe', [BigInt(note.id), ...(await encryptAmount(w, units(amount)))])(w), 'Subscribed. The amount was encrypted in your browser and is not visible on-chain.')}>{busy === 'subscribe' ? 'Encrypting…' : 'Subscribe'}</button>
                    </li>
                  </ol>
                  {!subscriptionsOpen && <p className="muted small">Subscriptions are closed for this note.</p>}
                  <div className="row">
                    <button disabled={!!busy || !couponDue} onClick={() => run('coupon', act('claimCoupon', [BigInt(note.id)]), 'Coupon claimed. If the pool was short, it is recorded as owed to you.')}>{busy === 'coupon' ? 'Claiming…' : 'Claim coupon'}</button>
                    <button disabled={!!busy || !mine?.subscribed} onClick={() => run('owed', act('settleOwed', [BigInt(note.id)]), 'Collected what the pool could cover.')}>{busy === 'owed' ? 'Collecting…' : 'Collect owed'}</button>
                    <button disabled={!!busy || !mine?.subscribed || !matured} onClick={() => run('redeem', act('redeem', [BigInt(note.id)]), 'Redemption requested: principal is paid if the pool covers it, else recorded as owed.')}>{busy === 'redeem' ? 'Redeeming…' : 'Redeem'}</button>
                  </div>
                  <div className="row">
                    <input aria-label="Address to disclose to" value={viewer} onChange={(e) => setViewer(e.target.value.trim())} placeholder="Show my figures to 0x…" />
                    <button disabled={!!busy || !mine?.subscribed || !/^0x[0-9a-fA-F]{40}$/.test(viewer)} onClick={() => run('disclose', act('discloseTo', [BigInt(note.id), viewer]), 'Disclosed: that address can now open your current figures for this note.')}>{busy === 'disclose' ? 'Disclosing…' : 'Disclose'}</button>
                  </div>
                </section>

                <section className="panel">
                  <h3>Issuer</h3>
                  {!role.issuer ? <p className="muted small">Connect as this note’s issuer ({short(note.issuer)}) to use these.</p> : null}
                  <div className="row">
                    <button disabled={!!busy || !role.issuer || subscriptionsOpen} onClick={() => run('withdraw', act('withdrawProceeds', [BigInt(note.id)]), 'Proceeds withdrawn as one total.')}>{busy === 'withdraw' ? 'Withdrawing…' : 'Withdraw proceeds'}</button>
                    <button disabled={!!busy || !role.issuer || subscriptionsOpen || note.totalRevealed} onClick={() => run('publish', act('revealTotal', [BigInt(note.id)]), 'The total raised is now public. Individual sizes stay sealed.')}>{note.totalRevealed ? 'Total published' : busy === 'publish' ? 'Publishing…' : 'Publish total raised'}</button>
                  </div>
                  <div className="row">
                    <input aria-label="Amount to set aside" value={fundAmount} onChange={(e) => setFundAmount(e.target.value)} inputMode="decimal" />
                    <button disabled={!!busy || !role.issuer || !operator} onClick={() => run('fund', async (w) => act('fund', [BigInt(note.id), ...(await encryptAmount(w, units(fundAmount)))])(w), 'Set aside for coupons and redemption.')}>{busy === 'fund' ? 'Encrypting…' : 'Set aside for payments'}</button>
                  </div>
                  {role.issuer && !operator && <p className="muted small">Use “Allow” in the Invest panel once, so the note can take what you set aside.</p>}
                  <h3>Auditor</h3>
                  <p className="muted small">{same(note.auditor, NO_AUDITOR) ? 'This note has no auditor.' : role.auditor ? 'You are the auditor: every “Reveal” above opens for you, including missed payments in the Owed column.' : `Named at issuance: ${short(note.auditor)}. Connected as that address, every “Reveal” above opens.`}</p>
                </section>
              </div>
            </>
          )}
        </main>
      </div>

      <footer>
        Contract <a href={`${EXPLORER}/address/${SEALED}`} target="_blank" rel="noreferrer">{short(SEALED)}</a> on BNB Chain testnet · confidential USDC by Zama (test) · not audited, testnet only ·{' '}
        <a href="https://notes.markets" target="_blank" rel="noreferrer">notes.markets</a>
      </footer>
    </div>
  );
}
