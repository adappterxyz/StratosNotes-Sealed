// One note: what it pays, where it stands, the sealed book, and the one thing the connected wallet can do next.
import { useEffect, useState } from 'react';
import type { Hex } from 'viem';
import { EXPLORER, NOTIFIER, REPORTER, SEALED, STOCK, STOCK_SYMBOL, getTestMoney, getTestStock, proven, read, revealPublic, short, units, usd, type Wallet } from './chain';
import { useApp } from './store';
import { LevelBar, Lock, Replay, Sealed, StagePill } from './ui';
import { NoteChips, NotePills } from './Market';
import { NO_ADDRESS, ZERO, duration, pct, price, same, stageOf, statusLine, subjectOf, symbolsOf, titleOf, when, type Holding, type Note } from './notes';
import { feedById } from '../../shared/feeds';

type Live = Record<string, { price: number; at: number; status?: string }>;
type KeeperNote = { id: number; holds: string[] };

export function NotePage({ id }: { id: number }) {
  const app = useApp();
  const { wallet, notes, loaded, now, seal, open, openWith, busy, label, run, act, sealedAct, go, connect, stockPrice, refresh } = app;
  const note = notes.find((n) => n.id === id);
  const [holdings, setHoldings] = useState<Record<string, Holding>>({});
  const [live, setLive] = useState<Live>({});
  const [keeper, setKeeper] = useState<KeeperNote[]>([]);
  const [tab, setTab] = useState<'terms' | 'replay' | 'contract'>('terms');
  const [amount, setAmount] = useState('250');
  const [cashAmount, setCashAmount] = useState('25');
  const [stockAmount, setStockAmount] = useState('2');
  const [viewer, setViewer] = useState('');
  const [transfer, setTransfer] = useState({ to: '', amount: '50' });

  // Who holds the note is public; the encrypted handles of their figures are too. Their contents are not.
  useEffect(() => {
    if (!note) return;
    const who = [...note.investors];
    if (wallet && !who.some((a) => same(a, wallet.address))) who.push(wallet.address);
    Promise.all(who.map((a) => read('holdingOf', [BigInt(note.id), a]))).then((rows) => setHoldings(Object.fromEntries(rows.map((r, i) => [who[i].toLowerCase(), r]))));
  }, [note, wallet]);

  // A note issued a moment ago is not in the list yet: load again rather than wait for the next reload.
  useEffect(() => { if (loaded && !note) refresh().catch(() => {}); }, [loaded, !note, id]);

  const symbols = note ? symbolsOf(note.feeds) : [];
  const symbolsKey = symbols.join(',');
  useEffect(() => {
    if (!symbolsKey) return;
    let stop = false;
    const load = () => fetch(`/api/market/atlas?symbols=${symbolsKey}`).then((r) => (r.ok ? r.json() : null)).then((b) => { if (!stop && b?.prices) setLive(b.prices); }).catch(() => {});
    load();
    const t = setInterval(load, 20_000);
    return () => { stop = true; clearInterval(t); };
  }, [symbolsKey]);
  const checksDone = note?.levels.length ?? 0;
  const waitingForPrices = !!note && !note.ended && !note.defaulted && now >= note.subscribeUntil && (note.strikes.length === 0 || now >= note.subscribeUntil + (checksDone + 1) * note.periodSeconds);
  useEffect(() => {
    if (!waitingForPrices) return setKeeper([]);
    let stop = false;
    const load = () => fetch('/api/keeper').then((r) => (r.ok ? r.json() : null)).then((b) => { if (!stop && b?.notes) setKeeper(b.notes); }).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => { stop = true; clearInterval(t); };
  }, [waitingForPrices, id]);

  if (!note) return <p className="muted">{loaded ? 'There is no note with this number.' : 'Loading the note…'}</p>;

  const stage = stageOf(note, now);
  const role = { issuer: same(wallet?.address, note.issuer), auditor: same(wallet?.address, note.auditor) };
  const mine = wallet ? holdings[wallet.address.toLowerCase()] : undefined;
  const me = wallet?.address.toLowerCase() ?? '';
  const subject = subjectOf(note.feeds);
  const open_ = stage === 'open';
  const couponsDue = !!(mine?.subscribed && !mine.redeemed && !note.defaulted && note.cumCouponBps[note.paidThrough] > note.cumCouponBps[mine.claimedObs]);
  // The cycle: which payment is next, when it falls due and when its grace period ends.
  const nextPay = note.paidThrough + 1;
  const payDue = !note.defaulted && checksDone >= nextPay;
  const payTime = (k: number) => note.subscribeUntil + k * note.periodSeconds + note.settlementLag;
  const finalFunded = note.ended && !note.defaulted && note.paidThrough === checksDone;
  const marginRuns = note.collateralRatioBps > 0 && note.strikes.length > 0 && !note.ended && !note.defaulted;
  const deliverable = finalFunded && note.stockDelivery && note.redemptionBps < 10000;
  const liveLevels = symbols.map((s, i) => (note.strikes[i] && live[s] ? Math.floor((live[s].price / note.strikes[i]) * 10000) : null));
  const shownLevels = note.ended || note.defaulted || liveLevels.some((l) => l === null) ? symbols.map(() => (checksDone ? note.levels[checksDone - 1] : note.strikes.length ? 10000 : null)) : liveLevels;
  const waiting = keeper.find((k) => k.id === note.id);
  const n = BigInt(note.id);

  // The yes/no tests of the cycle. Anyone may ask one and anyone may post its answer: the answer comes from Zama's
  // key service with a proof the contract checks.
  const post = (fn: string, handles: Hex[]) => async (w: Wallet) => { const r = await proven(w, handles); return act(fn, [n, ...r.values, r.proof])(w, () => {}); };
  const myKeys = [`${me}:u`, `${me}:r`, `${me}:o`, `${me}:s`];
  const openMine = () => mine && open(myKeys, [mine.units, mine.received, mine.owed, mine.stockReceived]);

  const investorCard = (
    <aside className="card action">
      {!wallet ? (
        <>
          <span className="kicker">{open_ ? 'Open to buy' : 'Your position'}</span>
          <h2>{open_ ? 'Buy this note' : 'Connect to see your position'}</h2>
          <p className="muted">{open_ ? `Open for another ${duration(Math.max(1, note.subscribeUntil - now))}. The amount you buy is encrypted in your browser before it is sent.` : 'Your holding and payments are encrypted. Connect the wallet that holds them to open them.'}</p>
          <button className="btn primary lg block" onClick={connect}>Connect Wallet</button>
        </>
      ) : (
        <>
          {open_ && (
            <>
              <span className="kicker">Open for another {duration(Math.max(1, note.subscribeUntil - now))}</span>
              <h2>{mine?.subscribed ? 'Buy more' : 'Buy this note'}</h2>
              <label className="field"><span>Amount in confidential USDC</span><input aria-label="Amount to buy" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" /></label>
              <button className="btn primary lg block" disabled={!!busy || !(Number(amount) > 0)} onClick={() => run('buy', sealedAct('subscribe', note.id, amount, 'cash'), 'Bought. The amount was encrypted in your browser: nobody else can see how much you hold.')}>{label('buy', 'Buy')}</button>
              <p className="private"><Lock />Encrypted in your browser. Other investors and the issuer cannot see your amount.</p>
              <button className="btn link" disabled={!!busy} onClick={() => run('money', (w) => getTestMoney(w, units('1000')), '1,000 test USDC is in your wallet in confidential form.')}>{label('money', 'Need test money? Get 1,000 confidential USDC', 'Minting…')}</button>
            </>
          )}
          {mine?.subscribed && (
            <div className="position">
              <span className="kicker"><Lock />Your position · only you can open it</span>
              <dl className="rows">
                <div><dt>You hold</dt><dd><Sealed seal={seal(myKeys[0])} unit="units" /></dd></div>
                <div><dt>Paid to you so far</dt><dd><Sealed seal={seal(myKeys[1])} unit="USDC" /></dd></div>
                {note.stockDelivery && <div><dt>{STOCK_SYMBOL} delivered</dt><dd><Sealed seal={seal(myKeys[3])} /></dd></div>}
              </dl>
              <button className="btn block" onClick={openMine}>Reveal my figures</button>
              <p className="muted small">{mine.redeemed ? 'You have redeemed this note.' : note.defaulted ? (note.split.settled ? 'The note defaulted. Take your share of the escrow.' : 'The note defaulted. Your share can be taken once the split is settled below.')
                : couponsDue ? 'A coupon is waiting for you in escrow.' : finalFunded ? 'The note has finished and the final payment is funded.' : note.ended ? 'The note has finished. You can redeem once its final payment is found funded.' : `Coupons collected to check ${mine.claimedObs} of ${note.paidThrough} funded.`}</p>
              {couponsDue && <button className="btn primary block" disabled={!!busy} onClick={() => run('coupon', act('claimCoupons', [n]), 'Coupons collected from escrow.')}>{label('coupon', 'Collect coupons', 'Collecting…')}</button>}
              {finalFunded && !mine.redeemed && <button className="btn primary block" disabled={!!busy} onClick={() => run('redeem', act('redeem', [n]), `Redeemed at ${pct(note.redemptionBps)} per unit, with any coupons not yet collected.`)}>{label('redeem', 'Redeem', 'Redeeming…')}</button>}
              {deliverable && !mine.redeemed && <button className="btn block" disabled={!!busy} onClick={() => run('deliver', act('redeemInStock', [n]), `Redeemed in ${STOCK_SYMBOL} at the final price of ${price(note.finalPrice)}.`)}>{label('deliver', `Redeem in ${STOCK_SYMBOL} instead`, 'Redeeming…')}</button>}
              {note.defaulted && !mine.redeemed && <button className="btn primary block" disabled={!!busy || !note.split.settled} onClick={() => run('share', act('claimDefault', [n]), 'You took your share of the escrow.')}>{label('share', 'Take my share', 'Taking…')}</button>}
              {!mine.redeemed && !note.defaulted && (
                <details className="more">
                  <summary>Transfer or disclose</summary>
                  <div className="inline">
                    <input aria-label="Address to transfer units to" value={transfer.to} onChange={(e) => setTransfer({ ...transfer, to: e.target.value.trim() })} placeholder="Transfer units to 0x…" />
                    <input className="num" aria-label="Units to transfer" value={transfer.amount} onChange={(e) => setTransfer({ ...transfer, amount: e.target.value })} inputMode="decimal" />
                    <button className="btn" disabled={!!busy || couponsDue || !/^0x[0-9a-fA-F]{40}$/.test(transfer.to)} title={couponsDue ? 'Collect your coupons first' : ''} onClick={() => run('transfer', sealedAct('transferUnits', note.id, transfer.amount, null, [transfer.to]), 'Transferred. The size is encrypted; only you, the receiver and the auditor can read it.')}>{label('transfer', 'Transfer')}</button>
                  </div>
                  <div className="inline">
                    <input aria-label="Address to disclose to" value={viewer} onChange={(e) => setViewer(e.target.value.trim())} placeholder="Show my figures to 0x…" />
                    <button className="btn" disabled={!!busy || !/^0x[0-9a-fA-F]{40}$/.test(viewer)} onClick={() => run('disclose', act('discloseTo', [n, viewer]), 'Disclosed: that address can now open your current figures for this note.')}>{label('disclose', 'Disclose')}</button>
                  </div>
                  {note.stockDelivery && <button className="btn" disabled={!!busy} onClick={() => run('owed', act('settleOwed', [n]), 'Collected in cash any delivery that could not be made.')}>{label('owed', 'Collect undelivered in cash')}</button>}
                </details>
              )}
            </div>
          )}
          {!open_ && !mine?.subscribed && (
            <>
              <span className="kicker">{stage === 'running' || stage === 'starting' ? 'Subscriptions have closed' : 'This note has finished'}</span>
              <h2>{stage === 'defaulted' ? 'Paid from escrow' : stage === 'running' || stage === 'starting' ? 'Running' : 'Repaid'}</h2>
              <p className="muted">{role.auditor ? 'You are this note’s auditor: every sealed figure below opens for you.' : 'This wallet does not hold this note.'}</p>
              <button className="btn" onClick={() => go('/')}>Browse other notes</button>
            </>
          )}
        </>
      )}
    </aside>
  );

  const issuerCard = (
    <aside className="card action">
      <span className="kicker">You issued this note</span>
      <h2>{note.defaulted ? 'Defaulted' : note.released ? 'Finished' : open_ ? 'Selling' : finalFunded ? 'Final payment funded' : 'What to do next'}</h2>
      <ol className="todo">
        {note.stockHaircutBps > 0 && !note.defaulted && !note.released && (
          <li>
            <b>Pledge collateral</b>
            <span className="muted small">{STOCK_SYMBOL} counts at {pct(note.stockHaircutBps)} of its value{stockPrice ? ` (now ${price(stockPrice)})` : ''}. The escrow must cover {pct(note.collateralRatioBps)} of what you sold.</span>
            <div className="inline">
              <input className="num" aria-label="Stock tokens to pledge" value={stockAmount} onChange={(e) => setStockAmount(e.target.value)} inputMode="decimal" />
              <button className="btn" disabled={!!busy} onClick={() => run('pledge', sealedAct('pledgeStock', note.id, stockAmount, 'stock'), `Pledged. Counted at ${pct(note.stockHaircutBps)} of its value towards the escrow’s cover.`)}>{label('pledge', `Pledge ${STOCK_SYMBOL}`)}</button>
            </div>
            <button className="btn link" disabled={!!busy} onClick={() => run('stock', (w) => getTestStock(w, units('10')), `10 test ${STOCK_SYMBOL} is in your wallet.`)}>{label('stock', `Get 10 test ${STOCK_SYMBOL}`, 'Minting…')}</button>
          </li>
        )}
        {!note.defaulted && !note.released && (
          <li>
            <b>Take the money raised</b>
            <span className="muted small">{open_ ? `Yours once the book closes, in ${duration(Math.max(1, note.subscribeUntil - now))}.` : 'The subscriptions are yours: this is the liquidity raised against your stock.'}</span>
            <button className="btn" disabled={!!busy || open_} onClick={() => run('proceeds', act('withdrawProceeds', [n]), 'The subscriptions are in your wallet.')}>{label('proceeds', 'Take the subscriptions', 'Taking…')}</button>
          </li>
        )}
        {!note.defaulted && !finalFunded && (
          <li>
            <b>Fund each payment before its date</b>
            <span className="muted small">{note.ended || checksDone >= nextPay ? `Payment ${nextPay} is due ${when(payTime(nextPay))}; grace ends ${when(payTime(nextPay) + note.grace)}.` : `The next payment date is ${when(payTime(nextPay))}, ${duration(note.settlementLag)} after check ${nextPay}.`} Due to holders: <Sealed seal={seal('due')} onOpen={() => open(['due'], [note.due])} /></span>
            <div className="inline">
              <input className="num" aria-label="Cash to fund" value={cashAmount} onChange={(e) => setCashAmount(e.target.value)} inputMode="decimal" />
              <button className="btn" disabled={!!busy} onClick={() => run('cash', sealedAct('addCash', note.id, cashAmount, 'cash'), 'Funded into escrow. It leaves escrow only to holders, or back to you when the note is over.')}>{label('cash', 'Fund escrow')}</button>
            </div>
            <button className="btn link" disabled={!!busy} onClick={() => run('money', (w) => getTestMoney(w, units('1000')), '1,000 test USDC is in your wallet in confidential form.')}>{label('money', 'Get 1,000 test USDC', 'Minting…')}</button>
          </li>
        )}
        {!note.defaulted && (
          <li>
            <b>Take your collateral back</b>
            <span className="muted small">{note.released ? 'Done: the collateral is back in your wallet.' : 'Once the final payment is found funded.'}</span>
            {!note.released && <button className="btn" disabled={!!busy || !finalFunded} onClick={() => run('release', act('release', [n]), 'The collateral, and any escrow cash holders have no claim on, are back in your wallet.')}>{label('release', 'Release collateral', 'Releasing…')}</button>}
          </li>
        )}
        {note.defaulted && (
          <li>
            <b>Take back what holders are not owed</b>
            <span className="muted small">Holders are paid first from the escrow. The rest returns to you once the split is settled.</span>
            <button className="btn" disabled={!!busy || !note.split.settled} onClick={() => run('reclaim', act('reclaim', [n]), 'What the holders are not owed is back in your wallet.')}>{label('reclaim', 'Take back the rest', 'Taking…')}</button>
          </li>
        )}
      </ol>
    </aside>
  );

  return (
    <>
      <button className="btn link back" onClick={() => go('/')}>← Marketplace</button>
      <div className="note-layout">
        <section className="card hero">
          <NoteChips note={note} />
          <h1>{titleOf(note.feeds, note.couponBarrierBps)}</h1>
          <p className="muted small">Note {note.id} · issued by <a href={`${EXPLORER}/address/${note.issuer}`} target="_blank" rel="noreferrer">{short(note.issuer)}</a></p>
          <div><StagePill note={note} now={now} /></div>
          <div className="headline">
            <span className="rate">{pct(note.couponBps)}</span>
            <span>per check in confidential USDC, {note.periods} checks {duration(note.periodSeconds)} apart, if {subject} stays above {pct(note.couponBarrierBps)}, not guaranteed</span>
          </div>
          <div className="two">
            <p className="box good"><b>What you get.</b> {pct(note.couponBps)} at each of {note.periods} checks where {subject} is at or above {pct(note.couponBarrierBps)} of its starting price{note.memoryCoupon ? ', and any coupons missed before' : ''}.{note.autocallBps ? ` Repaid early in full if it is at or above ${pct(note.autocallBps)} from check ${note.autocallFrom}.` : ''}</p>
            <p className="box risk"><b>The main risk.</b> If {subject} ends below {pct(note.knockInBps)} of its starting price, you get back only what it is worth then (for example 50 per 100 if it halved).</p>
          </div>
          <p className="box seal"><Lock /><span><b>Sealed book.</b> Everyone can see these terms, the prices and that a wallet holds the note. How much each investor holds and is paid is encrypted on-chain: only that investor can open it. The issuer sees totals only.</span></p>
          <LevelBar note={note} levels={shownLevels} legend />
          <p className="status-line">{statusLine(note, now)}</p>
          <NotePills note={note} />
          <dl className="stats line">
            <div><dt>Size limit</dt><dd>{usd(note.cap)} USDC</dd></div>
            <div><dt>Holders</dt><dd>{note.subscribers}</dd></div>
            <div><dt>Sold</dt><dd>{note.totalRevealed ? <Sealed seal={seal('pub')} onOpen={() => openWith('pub', (w) => revealPublic(w, note.raised))} label="Read" unit="USDC" /> : <span className="fig sealed"><Lock />sealed</span>}</dd></div>
            <div><dt>Prices written by</dt><dd><a href={`${EXPLORER}/address/${REPORTER}`} target="_blank" rel="noreferrer">the keeper</a></dd></div>
          </dl>
        </section>
        {role.issuer ? issuerCard : investorCard}
      </div>

      <section className="card">
        <div className="card-head"><h2>Checks and payments</h2><span className="muted small">Prices from Atlas, confirmed by CoinMarketCap · a 15-minute median · times in your time zone</span></div>
        <ol className="timeline">
          <li className={note.strikes.length ? 'done' : ''}>
            <div><b>Book closes, starting price fixed</b><span className="muted small">{when(note.subscribeUntil)}</span></div>
            <div>{note.strikes.length ? symbols.map((s, i) => `${s} ${price(note.strikes[i])}`).join(' · ') : stage === 'open' ? <span className="muted">Open to buy until then</span> : <span className="muted">{note.subscribers === 0 ? 'Nobody bought, so the note did not start' : 'Being written'}</span>}</div>
            <div />
          </li>
          {Array.from({ length: note.periods }, (_, i) => {
            const k = i + 1, done = k <= checksDone, skipped = (note.ended || note.defaulted) && k > checksDone;
            const coupon = done ? note.cumCouponBps[k] - note.cumCouponBps[k - 1] : 0;
            const last = note.ended && k === checksDone;
            return (
              <li key={k} className={done ? 'done' : skipped ? 'off' : ''}>
                <div><b>Check {k}{k === note.periods ? ' · the end' : ''}</b><span className="muted small">{when(note.subscribeUntil + k * note.periodSeconds)}</span></div>
                <div>{done ? `${note.feeds.length > 1 ? 'Weakest' : symbols[0]} ${pct(note.levels[i], 1)}: ${last ? `repaid at ${pct(note.redemptionBps)}${coupon ? ` with a ${pct(coupon)} coupon` : ''}` : coupon ? `coupon of ${pct(coupon)} earned` : 'below the coupon line, no coupon'}`
                  : skipped ? <span className="muted">Not reached: the note ended {note.defaulted ? 'at the default' : 'early'}</span> : <span className="muted">{k === checksDone + 1 && waitingForPrices ? (waiting?.holds.length ? `Waiting: ${waiting.holds.join('; ')}` : 'Due: the keeper writes the price within about a minute') : 'To come'}</span>}</div>
                <div>{done && (k <= note.paidThrough ? (coupon || last ? <span className="pill book">Funded: holders collect</span> : <span className="pill done">Nothing due</span>)
                  : note.defaulted ? <span className="pill bad">Not paid by the issuer: paid from escrow</span>
                  : k <= note.missedCheck ? <span className="pill warn">Missed · grace to {when(payTime(k) + note.grace)}</span> : <span className="pill done">Payment date {when(payTime(k))}</span>)}</div>
              </li>
            );
          })}
        </ol>
      </section>

      <section className="card">
        <div className="card-head"><h2><Lock /> The sealed book</h2><span className="muted small">Who holds the note is public. How much is not.</span></div>
        <div className="who-sees">
          <div><b>An investor</b>Their own holding and payments. Nobody else’s.</div>
          <div><b>The issuer</b>Totals only, once the book has closed. Never one investor’s size.</div>
          <div><b>The alert service</b>{same(note.notifier, NOTIFIER) ? 'Each investor’s own figures, so payment emails can state amounts. Not the totals.' : 'Not named on this note: it reads nothing.'}</div>
          <div><b>The auditor</b>{same(note.auditor, NO_ADDRESS) ? 'None named on this note.' : `${short(note.auditor)} can open every figure of this note.`}</div>
        </div>
        {note.investors.length === 0 ? <p className="muted">No one has bought yet.</p> : (
          <table className="book holders">
            <thead><tr><th>Investor</th><th>Holds</th><th>Paid so far</th>{note.stockDelivery && <th>{STOCK_SYMBOL} delivered</th>}<th>Coupons</th><th></th></tr></thead>
            <tbody>
              {note.investors.map((a) => {
                const k = a.toLowerCase(), h = holdings[k];
                return (
                  <tr key={a} className={k === me ? 'me' : ''}>
                    <td className="mono">{short(a)}{k === me && <span className="you">you</span>}</td>
                    <td><Sealed seal={seal(`${k}:u`)} /></td><td><Sealed seal={seal(`${k}:r`)} /></td>{note.stockDelivery && <td><Sealed seal={seal(`${k}:s`)} /></td>}
                    <td>{h ? (h.redeemed ? 'redeemed' : `collected to check ${h.claimedObs}`) : '…'}</td>
                    <td>{h && <button className="btn link" onClick={() => open([`${k}:u`, `${k}:r`, `${k}:o`, `${k}:s`], [h.units, h.received, h.owed, h.stockReceived])}>{k === me ? 'Reveal' : 'Try to reveal'}</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <p className="muted small">“Try to reveal” on a row that is not yours: Zama’s network refuses, because the contract never gave your wallet read access to it.</p>
        <div className="totals">
          <div className="card-head"><h3>Note totals</h3><span className="muted small">For the issuer once the book has closed, and the auditor</span></div>
          <dl className="stats">
            <div><dt>Sold</dt><dd><Sealed seal={seal('raised')} /></dd></div>
            <div><dt>Not yet taken by the issuer</dt><dd><Sealed seal={seal('proceeds')} /></dd></div>
            <div><dt>Escrow cash</dt><dd><Sealed seal={seal('cash')} /></dd></div>
            <div><dt>Escrow {STOCK_SYMBOL}</dt><dd><Sealed seal={seal('stock')} /></dd></div>
            <div><dt>Due to holders</dt><dd><Sealed seal={seal('due')} /></dd></div>
          </dl>
          <div className="inline">
            <button className="btn" onClick={() => open(['raised', 'proceeds', 'cash', 'stock', 'due'], [note.raised, note.proceeds, note.cash, note.stock, note.due])}>Reveal totals</button>
            {role.issuer && !open_ && !note.totalRevealed && <button className="btn" disabled={!!busy} onClick={() => run('publish', act('revealTotal', [n]), 'The total sold is now public. Individual sizes stay sealed.')}>{label('publish', 'Publish total sold', 'Publishing…')}</button>}
          </div>
        </div>
      </section>

      <section className="card">
        <div className="card-head"><h2>Is the note covered?</h2><span className="muted small">Yes/no answers computed on the encrypted figures. Only the answer is made public, with a proof the contract checks.</span></div>
        {note.defaulted ? (
          <div className="answer-row bad">
            <div><b>{note.split.settled ? `Holders are paid ${pct(note.split.cashBps)} of what they are owed in cash${note.split.stockBps ? ` and ${pct(note.split.stockBps)} in ${STOCK_SYMBOL} at ${price(note.split.cents / 100)}` : ''}.` : 'This note defaulted. The split has not been settled yet.'}</b>
              <span className="muted small">{note.split.settled ? 'Each holder takes their share; what is left goes back to the issuer.' : 'On a default the escrow’s cash and stock and the total owed become public, so the split can be fixed pro rata. Individual holdings stay sealed.'}</span></div>
            {!note.split.settled && <button className="btn primary" disabled={!!busy} onClick={() => run('settle', post('settleDefault', [note.cash, note.stock, note.owed]), 'Settled. Holders can take their share.')}>{label('settle', 'Settle the split', 'Settling…')}</button>}
          </div>
        ) : (
          <>
            {note.collateralRatioBps > 0 && (
              <div className={`answer-row ${note.marginCallAt ? 'warn' : ''}`}>
                <div><b>{note.marginCallAt ? `Margin call open since ${when(note.marginCallAt)}` : `Does the escrow cover ${pct(note.collateralRatioBps)} of the amount sold?`}</b>
                  <span className="muted small">{note.marginCallAt ? `The issuer has until ${when(note.marginCallAt + note.grace)} to add collateral; still short after that is a default. ` : note.marginAt ? `Last answered ${when(note.marginAt)}: ${note.marginAsk !== ZERO ? 'waiting for the answer' : 'yes, enough'}. ` : ''}Escrow cash, plus {STOCK_SYMBOL} at {pct(note.stockHaircutBps)} of its value.</span></div>
                <div className="inline">
                  {marginRuns && note.marginAsk !== ZERO && <button className="btn primary" disabled={!!busy} onClick={() => run('postMargin', post('confirmMargin', [note.marginAsk]), 'Answer posted. The contract checked the key service’s proof.')}>{label('postMargin', 'Post the answer', 'Posting…')}</button>}
                  <button className="btn" disabled={!!busy || !marginRuns} onClick={() => run('askMargin', act('checkMargin', [n]), 'Asked. The answer can be posted in a few seconds.')}>{label('askMargin', 'Ask now', 'Asking…')}</button>
                </div>
              </div>
            )}
            <div className={`answer-row ${payDue && note.missedCheck >= nextPay ? 'warn' : ''}`}>
              <div><b>{payDue ? `Is the payment of check ${nextPay} funded?` : finalFunded ? 'Yes: the final payment is funded.' : note.paidThrough ? `Yes: payments are funded up to check ${note.paidThrough}.` : 'No payment has fallen due yet.'}</b>
                <span className="muted small">{payDue ? (note.missedCheck >= nextPay ? `Found unfunded on its payment date. The issuer has until ${when(payTime(nextPay) + note.grace)} to fund it; still unfunded after that is a default.` : `Its payment date is ${when(payTime(nextPay))}. From then anyone can ask.`) : 'The issuer funds each payment into escrow before its payment date. Holders collect once it is found funded.'}</span></div>
              <div className="inline">
                {payDue && note.fundedAsk !== ZERO && <button className="btn primary" disabled={!!busy} onClick={() => run('postFunded', post('confirmFunded', [note.fundedAsk]), 'Answer posted. The contract checked the key service’s proof.')}>{label('postFunded', 'Post the answer', 'Posting…')}</button>}
                {payDue && <button className="btn" disabled={!!busy || now < payTime(nextPay)} onClick={() => run('askFunded', act('checkFunded', [n]), 'Asked. The answer can be posted in a few seconds.')}>{label('askFunded', 'Ask now', 'Asking…')}</button>}
              </div>
            </div>
          </>
        )}
        <p className="muted small">A background service asks and posts these on schedule. Anyone else can too: nothing here depends on trusting it.</p>
      </section>

      <section className="card">
        <h2>Details</h2>
        <div className="seg" role="tablist">
          {([['terms', 'Full terms'], ['replay', 'How these terms would have done'], ['contract', 'Contract']] as const).map(([k, text]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{text}</button>)}
        </div>
        {tab === 'terms' && (
          <dl className="stats wide">
            <div><dt>Coupon</dt><dd>{pct(note.couponBps)} per check{note.memoryCoupon ? ', with memory' : ''}</dd></div>
            <div><dt>Coupon paid at or above</dt><dd>{pct(note.couponBarrierBps)} of start</dd></div>
            <div><dt>Ends early</dt><dd>{note.autocallBps ? `${pct(note.autocallBps)} from check ${note.autocallFrom}` : 'Never'}</dd></div>
            <div><dt>Money back above</dt><dd>{pct(note.knockInBps)} of start</dd></div>
            <div><dt>Checks</dt><dd>{note.periods} × {duration(note.periodSeconds)}</dd></div>
            <div><dt>Subscriptions close</dt><dd>{when(note.subscribeUntil)}</dd></div>
            <div><dt>Paid in</dt><dd>Confidential USDC (test)</dd></div>
            <div><dt>Stock collateral</dt><dd>{note.stockHaircutBps ? `${STOCK_SYMBOL}, counted at ${pct(note.stockHaircutBps)}` : 'Cash only'}</dd></div>
            <div><dt>Escrow must cover</dt><dd>{note.collateralRatioBps ? `${pct(note.collateralRatioBps)} of the amount sold` : 'No requirement'}</dd></div>
            <div><dt>Payment date</dt><dd>{duration(note.settlementLag)} after each check</dd></div>
            <div><dt>Grace period</dt><dd>{duration(note.grace)}</dd></div>
            <div><dt>Below the money-back line</dt><dd>{note.stockDelivery ? `Cash, or ${STOCK_SYMBOL} at the final price` : 'Cash'}</dd></div>
            {symbols.map((s, i) => <div key={s}><dt>{s} · {feedById(note.feeds[i])?.name}</dt><dd>{note.strikes[i] ? `start ${price(note.strikes[i])}` : 'start at close'}{live[s] ? ` · now ${price(live[s].price)}` : ''}</dd></div>)}
          </dl>
        )}
        {tab === 'replay' && <Replay rule={note} feeds={note.feeds} />}
        {tab === 'contract' && (
          <dl className="stats wide">
            <div><dt>Notes contract</dt><dd><a href={`${EXPLORER}/address/${SEALED}`} target="_blank" rel="noreferrer">{short(SEALED)}</a></dd></div>
            <div><dt>Issuer</dt><dd><a href={`${EXPLORER}/address/${note.issuer}`} target="_blank" rel="noreferrer">{short(note.issuer)}</a></dd></div>
            <div><dt>Auditor</dt><dd>{same(note.auditor, NO_ADDRESS) ? 'None' : <a href={`${EXPLORER}/address/${note.auditor}`} target="_blank" rel="noreferrer">{short(note.auditor)}</a>}</dd></div>
            <div><dt>Alert service</dt><dd>{same(note.notifier, NO_ADDRESS) ? 'None' : <a href={`${EXPLORER}/address/${note.notifier}`} target="_blank" rel="noreferrer">{short(note.notifier)}</a>}</dd></div>
            <div><dt>Collateral token</dt><dd><a href={`${EXPLORER}/address/${STOCK}`} target="_blank" rel="noreferrer">{STOCK_SYMBOL}</a> (test)</dd></div>
            <div><dt>Encryption</dt><dd>Zama FHE on BNB Chain testnet</dd></div>
          </dl>
        )}
      </section>
    </>
  );
}
