// What every page shares: the wallet, the notes, the clock, sealed figures opened so far, and how an action runs.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Address, Hex } from 'viem';
import { CUSDC, SEALED, STOCK, NotEntitled, abi, allowNotes, connect as connectWallet, encryptAmount, isOperator, poolPrice, read, reveal, units, write, type Wallet } from './chain';
import { loadNote, type Note, type Seal } from './notes';

export type Message = { text: string; tx?: string; bad?: boolean } | null;
/** One step of an action; `say` updates the label on the button while it runs. */
export type Action = (w: Wallet, say: (label: string) => void) => Promise<Hex | void>;
export type Route = { page: 'market' | 'note' | 'issue' | 'portfolio' | 'swap' | 'alerts'; id?: number };

const parse = (hash: string): Route => {
  const [, page, id] = hash.replace(/^#/, '').split('/');
  if (page === 'note' && /^\d+$/.test(id ?? '')) return { page: 'note', id: Number(id) };
  return { page: page === 'issue' || page === 'portfolio' || page === 'swap' || page === 'alerts' ? page : 'market' };
};

function useStore() {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [seals, setSeals] = useState<Record<string, Seal>>({});
  const [busy, setBusy] = useState('');
  const [busyLabel, setBusyLabel] = useState('');
  const [message, setMessage] = useState<Message>(null);
  const [now, setNow] = useState(Math.floor(Date.now() / 1000));
  const [operator, setOperator] = useState({ cash: false, stock: false });
  const [stockPrice, setStockPrice] = useState(0);
  const [route, setRoute] = useState<Route>(parse(location.hash));

  useEffect(() => {
    const on = () => { setRoute(parse(location.hash)); setMessage(null); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const go = (to: string) => { location.hash = to; };

  const refresh = useCallback(async () => {
    const count = Number(await read('noteCount'));
    const all = await Promise.all(Array.from({ length: count }, (_, i) => loadNote(i)));
    setNotes(all.reverse());
    setStockPrice(Number(await poolPrice()) / 1e6);
  }, []);
  useEffect(() => { refresh().catch((e) => setMessage({ text: `Could not load notes: ${e.message}`, bad: true })); }, [refresh]);
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000); return () => clearInterval(t); }, []);
  // Public state moves without this visitor (the keeper writes prices): reload it every 20 s.
  useEffect(() => { const t = setInterval(() => { if (!busy) refresh().catch(() => {}); }, 20_000); return () => clearInterval(t); }, [refresh, busy]);
  useEffect(() => {
    if (wallet) Promise.all([isOperator(wallet.address), isOperator(wallet.address, STOCK)]).then(([cash, stock]) => setOperator({ cash, stock }));
  }, [wallet, notes]);
  // A figure belongs to a wallet and a page: what was opened is sealed again when either changes.
  useEffect(() => { setSeals({}); }, [wallet?.address, route.page, route.id]);

  const seal = (key: string): Seal => seals[key] ?? { state: 'sealed' };
  const needWallet = () => { setMessage({ text: 'Connect a wallet first: opening a sealed figure or sending a transaction needs your signature.', bad: true }); };
  /** Open encrypted figures as the connected wallet. The network refuses if the wallet was not given read access. */
  const open = async (keys: string[], handles: Hex[], contract?: Address) => {
    if (!wallet) return needWallet();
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
    if (!wallet) return needWallet();
    setSeals((s) => ({ ...s, [key]: { state: 'busy' } }));
    try { const value = await reader(wallet); setSeals((s) => ({ ...s, [key]: { state: 'open', value } })); }
    catch (e: any) { setSeals((s) => ({ ...s, [key]: { state: 'sealed' } })); setMessage({ text: String(e?.message ?? e).slice(0, 200), bad: true }); }
  };

  /** Run one action: show progress on its button, send, refresh, report. Returns whether it went through. */
  const run = async (label: string, action: Action, done: string): Promise<boolean> => {
    if (!wallet) { needWallet(); return false; }
    setBusy(label); setBusyLabel(''); setMessage(null);
    try {
      const tx = await action(wallet, setBusyLabel);
      setSeals({});
      await refresh();
      setMessage({ text: done, tx: tx || undefined });
      return true;
    } catch (e: any) {
      setMessage({ text: String(e?.shortMessage ?? e?.message ?? e).slice(0, 240), bad: true });
      return false;
    } finally { setBusy(''); setBusyLabel(''); }
  };
  const act = (fn: string, args: unknown[]): Action => (w) => write(w, { address: SEALED, abi, functionName: fn, args });
  /** A call that carries an encrypted amount. It first lets the contract move the token, if it may not yet. */
  const sealedAct = (fn: string, id: number, value: string, token: 'cash' | 'stock' | null = null, extra: unknown[] = []): Action => async (w, say) => {
    if (token && !operator[token]) { say('Allowing…'); await allowNotes(w, token === 'cash' ? CUSDC : STOCK); }
    say('Encrypting…');
    const sealed = await encryptAmount(w, units(value));
    say('Sending…');
    return write(w, { address: SEALED, abi, functionName: fn, args: [BigInt(id), ...extra, ...sealed] });
  };

  const connect = async () => {
    setBusy('connect');
    try { setWallet(await connectWallet()); setMessage(null); } catch (e: any) { setMessage({ text: e.message, bad: true }); } finally { setBusy(''); }
  };
  /** The label a button shows: its progress while its action runs, its name otherwise. */
  const label = (key: string, idle: string, working = 'Working…') => (busy === key ? busyLabel || working : idle);

  return { wallet, notes: notes ?? [], loaded: notes !== null, seals, seal, open, openWith, busy, label, message, setMessage, now, operator, stockPrice, route, go, refresh, run, act, sealedAct, connect };
}

type Store = ReturnType<typeof useStore>;
const Ctx = createContext<Store | null>(null);
export function StoreProvider({ children }: { children: ReactNode }) {
  const store = useStore();
  const value = useMemo(() => store, [store]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
export const useApp = () => useContext(Ctx)!;
