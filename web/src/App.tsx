// The shell: the main product's bar and sections, with one page showing at a time.
import { CUSDC, EXPLORER, POOL, SEALED, hasWallet, short } from './chain';
import { StoreProvider, useApp } from './store';
import { Market } from './Market';
import { NotePage } from './NotePage';
import { Issue } from './Issue';
import { Alerts, Portfolio, Swap } from './Account';

const SECTIONS = [['market', '', 'Marketplace'], ['issue', 'issue', 'Issue'], ['portfolio', 'portfolio', 'Portfolio'], ['swap', 'swap', 'Swap'], ['alerts', 'alerts', 'Alerts']] as const;

function Shell() {
  const { wallet, route, go, connect, busy, message, setMessage } = useApp();
  return (
    <>
      <header className="appbar">
        <a className="brand" href="#/" aria-label="notes.markets marketplace">
          <span className="wordmark"><img className="wm-mark" src="/brand/mark.svg" alt="" /><span className="wm-text"><b>notes</b><i /><span>markets</span></span></span>
        </a>
        <nav className="seg main-nav" aria-label="Sections">
          {SECTIONS.map(([page, path, name]) => <a key={page} href={`#/${path}`} className={route.page === page || (page === 'market' && route.page === 'note') ? 'active' : ''}>{name}</a>)}
        </nav>
        <div className="right">
          <span className="net"><i />BNB Chain testnet · sealed with Zama FHE</span>
          {wallet ? <span className="addr">{short(wallet.address)}</span> : <button className="btn primary" onClick={connect} disabled={busy === 'connect'}>{busy === 'connect' ? 'Connecting…' : 'Connect Wallet'}</button>}
        </div>
      </header>
      <main className="page">
        {message && (
          <div className={`notice toast ${message.bad ? 'err' : 'ok'}`} role="status">
            <span>{message.text}{message.tx && <> <a href={`${EXPLORER}/tx/${message.tx}`} target="_blank" rel="noreferrer">View transaction</a></>}</span>
            <button className="btn link" aria-label="Dismiss" onClick={() => setMessage(null)}>×</button>
          </div>
        )}
        {!hasWallet() && route.page !== 'market' && <div className="notice info">Reading is open to everyone. To buy, issue or open a sealed figure you need a wallet on BNB Chain testnet with a little test BNB for fees (<a href="https://www.bnbchain.org/en/testnet-faucet" target="_blank" rel="noreferrer">faucet</a>).</div>}
        {route.page === 'market' && <Market />}
        {route.page === 'note' && <NotePage id={route.id!} />}
        {route.page === 'issue' && <Issue />}
        {route.page === 'portfolio' && <Portfolio />}
        {route.page === 'swap' && <Swap />}
        {route.page === 'alerts' && <Alerts />}
      </main>
      <footer className="foot">
        <span>notes.markets sealed runs on BNB Chain testnet: test tokens only, and the contracts are not audited.</span>
        <a href={`${EXPLORER}/address/${SEALED}`} target="_blank" rel="noreferrer">Notes contract</a>
        <a href={`${EXPLORER}/address/${POOL}`} target="_blank" rel="noreferrer">Sealed pool</a>
        <a href={`${EXPLORER}/address/${CUSDC}`} target="_blank" rel="noreferrer">Confidential USDC by Zama</a>
        <a href="https://notes.markets">notes.markets</a>
      </footer>
    </>
  );
}

export function App() {
  return <StoreProvider><Shell /></StoreProvider>;
}
