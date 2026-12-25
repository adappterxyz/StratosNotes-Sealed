// The pages about the connected wallet: its notes and balances, the sealed pool, and email alerts.
import { useEffect, useState } from 'react';
import { STOCK, STOCK_SYMBOL, alertStatus, balanceOf, getTestMoney, getTestStock, poolSwap, reveal, setAlertEmail, short, stockBalanceHandle, units } from './chain';
import { useApp } from './store';
import { Field, Lock, Sealed } from './ui';
import { NoteCard } from './Market';
import { price, same } from './notes';

function NeedWallet({ what }: { what: string }) {
  const { connect } = useApp();
  return <div className="empty">Connect a wallet to {what}.<button className="btn primary" onClick={connect}>Connect Wallet</button></div>;
}

function Balances() {
  const { seal, openWith, busy, label, run } = useApp();
  return (
    <section className="card">
      <div className="card-head"><h2><Lock /> Balances</h2><span className="muted small">Confidential tokens: the balance is encrypted on-chain and opens only for you.</span></div>
      <dl className="rows">
        <div><dt>Confidential USDC (test)</dt><dd><Sealed seal={seal('bal')} onOpen={() => openWith('bal', (w) => balanceOf(w))} unit="USDC" /></dd>
          <dd><button className="btn" disabled={!!busy} onClick={() => run('money', (w) => getTestMoney(w, units('1000')), '1,000 test USDC is in your wallet in confidential form.')}>{label('money', 'Get 1,000', 'Minting…')}</button></dd></div>
        <div><dt>{STOCK_SYMBOL} (test stock token)</dt><dd><Sealed seal={seal('sbal')} onOpen={() => openWith('sbal', async (w) => (await reveal(w, [await stockBalanceHandle(w.address)], STOCK))[0])} unit={STOCK_SYMBOL} /></dd>
          <dd><button className="btn" disabled={!!busy} onClick={() => run('stock', (w) => getTestStock(w, units('10')), `10 test ${STOCK_SYMBOL} is in your wallet.`)}>{label('stock', 'Get 10', 'Minting…')}</button></dd></div>
      </dl>
    </section>
  );
}

export function Portfolio() {
  const { wallet, notes, go } = useApp();
  if (!wallet) return <><div className="page-head"><div><h1>Portfolio</h1><p className="lede">The notes you hold and the notes you issued.</p></div></div><NeedWallet what="see your notes and balances" /></>;
  const held = notes.filter((n) => n.investors.some((a) => same(a, wallet.address)));
  const issued = notes.filter((n) => same(n.issuer, wallet.address) || same(n.auditor, wallet.address));
  return (
    <>
      <div className="page-head"><div><h1>Portfolio</h1><p className="lede">The notes you hold and the notes you issued. Open a note to reveal your figures on it.</p></div></div>
      <Balances />
      <h2 className="section-title">Notes you hold</h2>
      {held.length ? <div className="grid">{held.map((n) => <NoteCard key={n.id} note={n} />)}</div> : <div className="empty">You do not hold a note yet.<button className="btn" onClick={() => go('/')}>Browse notes</button></div>}
      <h2 className="section-title">Notes you issued or audit</h2>
      {issued.length ? <div className="grid">{issued.map((n) => <NoteCard key={n.id} note={n} />)}</div> : <div className="empty">You have not issued a note.<button className="btn" onClick={() => go('/issue')}>Issue a note</button></div>}
    </>
  );
}

export function Swap() {
  const { wallet, busy, label, run, stockPrice } = useApp();
  const [buy, setBuy] = useState('100');
  const [sell, setSell] = useState('0.1');
  return (
    <>
      <div className="page-head"><div><h1>Swap</h1><p className="lede">A sealed pool for confidential USDC and {STOCK_SYMBOL}, at the keeper’s price{stockPrice ? ` (${price(stockPrice)})` : ''} less 0.30%. The amounts you swap and the pool’s depth are encrypted. A note that repays in stock buys here when its pledged stock is short.</p></div></div>
      {!wallet ? <NeedWallet what="swap" /> : (
        <>
          <div className="grid">
            <section className="card">
              <h2>Buy {STOCK_SYMBOL}</h2>
              <Field label="Confidential USDC to spend"><input aria-label="USDC to spend" value={buy} onChange={(e) => setBuy(e.target.value)} inputMode="decimal" /></Field>
              <button className="btn primary" disabled={!!busy} onClick={() => run('buyStock', (w) => poolSwap(w, true, units(buy)), `Swapped USDC for ${STOCK_SYMBOL}, if the pool could fill it. Reveal your balances to see.`)}>{label('buyStock', `Buy ${STOCK_SYMBOL}`, 'Encrypting…')}</button>
            </section>
            <section className="card">
              <h2>Sell {STOCK_SYMBOL}</h2>
              <Field label={`${STOCK_SYMBOL} to sell`}><input aria-label={`${STOCK_SYMBOL} to sell`} value={sell} onChange={(e) => setSell(e.target.value)} inputMode="decimal" /></Field>
              <button className="btn primary" disabled={!!busy} onClick={() => run('sellStock', (w) => poolSwap(w, false, units(sell)), `Swapped ${STOCK_SYMBOL} for USDC, if the pool could fill it. Reveal your balances to see.`)}>{label('sellStock', `Sell ${STOCK_SYMBOL}`, 'Encrypting…')}</button>
            </section>
          </div>
          <p className="muted small">A swap the pool cannot fill in full does not happen, and nothing about its size is revealed either way.</p>
          <Balances />
        </>
      )}
    </>
  );
}

export function Alerts() {
  const { wallet, busy, label, run } = useApp();
  const [status, setStatus] = useState<{ registered: boolean; email: string | null; sending: boolean } | null>(null);
  const [email, setEmail] = useState('');
  useEffect(() => { setStatus(null); if (wallet) alertStatus(wallet.address).then(setStatus); }, [wallet?.address]);
  return (
    <>
      <div className="page-head"><div><h1>Alerts</h1><p className="lede">Get an email for each funded payment, a missed payment, a default and your redemption, with your amounts in it.</p></div></div>
      {!wallet ? <NeedWallet what="set your alert address" /> : (
        <section className="card narrow">
          <h2>Email for {short(wallet.address)}</h2>
          {status?.registered && <p className="notice ok">Alerts for this wallet go to {status.email}.</p>}
          <Field label="Email address"><input aria-label="Email address for alerts" type="email" value={email} onChange={(e) => setEmail(e.target.value.trim())} placeholder="you@example.com" /></Field>
          <div className="inline">
            <button className="btn primary" disabled={!!busy || !/^\S+@\S+\.\S+$/.test(email)} onClick={() => run('alerts', async (w) => { await setAlertEmail(w, email); setStatus(await alertStatus(w.address)); setEmail(''); }, 'Alerts are on. A confirmation email is on its way.')}>{label('alerts', status?.registered ? 'Change address' : 'Turn on', 'Signing…')}</button>
            {status?.registered && <button className="btn" disabled={!!busy} onClick={() => run('alertsOff', async (w) => { await setAlertEmail(w, ''); setStatus(await alertStatus(w.address)); }, 'Alerts are off for this wallet.')}>{label('alertsOff', 'Turn off', 'Signing…')}</button>}
          </div>
          <div className="who-sees">
            <div><b>How the amounts get into the email</b>An issuer can name the site’s alert service on a note. The contract then lets that service read each investor’s own figures on that note, and nothing else.</div>
            <div><b>Who knows what</b>The alert service knows wallets and amounts, not email addresses. The site knows your email address, not your amounts. Your address is kept by the site and is not on-chain.</div>
          </div>
        </section>
      )}
    </>
  );
}
