// The marketplace: every note as a card, in the main product's layout.
import { useState } from 'react';
import { useApp } from './store';
import { LevelBar, Lock, StagePill } from './ui';
import { duration, finished, pct, stageOf, statusLine, subjectOf, symbolsOf, titleOf, type Note } from './notes';

export function NoteChips({ note }: { note: Note }) {
  return (
    <div className="chips">
      <span className="chip">Phoenix{note.feeds.length > 1 ? ' · worst-of' : ''}</span>
      <span className="chip">BNB Chain · cUSDC</span>
      <span className="chip seal"><Lock />Sealed book</span>
    </div>
  );
}

export function NotePills({ note }: { note: Note }) {
  const total = note.periods * note.periodSeconds;
  return (
    <div className="chips">
      {total < 86400 && <span className="chip strong">{duration(total)} demo</span>}
      <span className="chip">Money back above <b>{pct(note.knockInBps)}</b></span>
      {note.autocallBps > 0 && <span className="chip">Can end early from check {note.autocallFrom}</span>}
      {note.collateralRatioBps > 0 && <span className="chip">Escrow covers <b>{pct(note.collateralRatioBps)}</b></span>}
      {note.stockDelivery && <span className="chip">Can repay in stock</span>}
    </div>
  );
}

export function NoteCard({ note }: { note: Note }) {
  const { now, go } = useApp();
  const done = note.levels.length;
  return (
    <article className="card note-card">
      <header>
        <div>
          <h3>{titleOf(note.feeds, note.couponBarrierBps)}</h3>
          <NoteChips note={note} />
        </div>
        <StagePill note={note} now={now} />
      </header>
      <div className="offer">
        <div>
          <div className="rate">{pct(note.couponBps)}</div>
          <p>per check in confidential USDC, {note.periods} checks {duration(note.periodSeconds)} apart</p>
          <p className="muted small">if {subjectOf(note.feeds)} stays above {pct(note.couponBarrierBps)}, not guaranteed</p>
        </div>
        <NotePills note={note} />
      </div>
      {note.strikes.length > 0 && <LevelBar note={note} levels={note.feeds.map(() => (done ? note.levels[done - 1] : 10000))} />}
      <p className="status-line">{statusLine(note, now)}</p>
      <footer>
        <span className="muted small">Note {note.id} · {note.subscribers} holder{note.subscribers === 1 ? '' : 's'} · checked {done} of {note.periods} · {symbolsOf(note.feeds).join(', ')}</span>
        <button className="btn" onClick={() => go(`/note/${note.id}`)}>See the note →</button>
      </footer>
    </article>
  );
}

export function Market() {
  const { notes, loaded, now, go } = useApp();
  const [filter, setFilter] = useState<'all' | 'open' | 'running' | 'finished'>('all');
  const group = (n: Note) => { const s = stageOf(n, now); return s === 'open' ? 'open' : finished(s) ? 'finished' : 'running'; };
  const count = (f: string) => notes.filter((n) => f === 'all' || group(n) === f).length;
  const shown = notes.filter((n) => filter === 'all' || group(n) === filter).sort((a, b) => Number(group(b) === 'open') - Number(group(a) === 'open') || Number(group(b) === 'running') - Number(group(a) === 'running') || b.id - a.id);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Notes</h1>
          <p className="lede">Earn from how stock tokens move, with the rules set before you buy. Terms, prices and payments per unit are public. How much each investor holds and is paid is encrypted on BNB Chain with Zama FHE: only you can open your own figures.</p>
        </div>
        <button className="btn primary lg" onClick={() => go('/issue')}>+ Issue a note</button>
      </div>
      <div className="seg filters" role="tablist" aria-label="Filter notes">
        {([['all', 'All'], ['open', 'Open to buy'], ['running', 'Running'], ['finished', 'Finished']] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? 'active' : ''} onClick={() => setFilter(k)}>{label} <span className="count">{count(k)}</span></button>
        ))}
      </div>
      {!loaded ? <p className="muted">Loading notes…</p> : shown.length === 0 ? <div className="empty">No notes here yet.<button className="btn" onClick={() => go('/issue')}>Issue the first one</button></div> : (
        <div className="grid">{shown.map((n) => <NoteCard key={n.id} note={n} />)}</div>
      )}
    </>
  );
}
