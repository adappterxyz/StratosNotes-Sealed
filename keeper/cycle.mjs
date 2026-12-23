// The cycle service. It keeps each note's cycle moving by asking the contract's yes/no tests when they fall due and
// posting each answer with the proof of Zama's key service:
//   - "is this payment funded?" on each payment date, and again through a missed payment's grace period;
//   - "is the collateral enough?" after each check, and again while a margin call is open;
//   - after a default, the escrow totals that fix how holders are paid.
// It has no special rights: anyone may send these transactions, and the note page has a button for each. It needs a
// process with Zama's SDK (which does not run in the site's Worker), so it runs here beside the alert service.
//   node keeper/cycle.mjs [--loop] [--dry]
//   The key is read from .keys/ at run time and never printed; it only pays the fees.
import fs from 'node:fs';
import { abi as loadAbi, deployment, localAccount, proven, pub, send } from '../scripts/lib.mjs';

const STATE = process.env.CYCLE_STATE ?? '/data/sealed/cycle-state.json';
const dry = process.argv.includes('--dry'), loop = process.argv.includes('--loop');
const D = deployment(), abi = loadAbi();
const sender = localAccount(process.env.CYCLE_KEY_NAME ?? 'notifier');
const ZERO = /^0x0+$/;
const read = (functionName, args = []) => pub.readContract({ address: D.sealedNotes, abi, functionName, args });
const write = (functionName, args) => (dry ? Promise.resolve({ hash: 'dry run' }) : send(sender, { address: D.sealedNotes, abi, functionName, args }));
const loadState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {});

/** One pass over the latest notes. Returns what it did. */
async function pass() {
  const state = loadState(), log = [];
  const count = Number(await read('noteCount'));
  const now = Number((await pub.getBlock()).timestamp);
  for (let n = Math.max(0, count - 60); n < count; n++) {
    const id = BigInt(n), key = `${D.sealedNotes.toLowerCase()}:${n}`;
    const [t, p, c] = await Promise.all([read('terms', [id]), read('progress', [id]), read('checks', [id])]);
    if (!p.strikes.length || p.subscribers === 0) continue;
    const seen = (state[key] ??= { marginAt: 0, marginChecks: -1, fundedAt: 0 });
    // While something is being cured, ask again a few times within the grace period, and once after it.
    const again = Math.max(30, Math.floor(t.grace / 4));
    const done = p.levels.length;
    try {
      if (p.defaulted) {
        const d = await read('defaultPay', [id]);
        if (!d.settled) {
          const s = await read('totals', [id]);
          const r = await proven(sender, [s.cash, s.stock, c.owed]);
          log.push({ note: n, did: 'settled the default', tx: (await write('settleDefault', [id, ...r.values, r.proof])).hash });
        }
        continue;
      }
      // Answers waiting to be posted.
      if (!ZERO.test(c.funded)) {
        const r = await proven(sender, [c.funded]);
        log.push({ note: n, did: `posted: payment ${r.values[0] ? 'funded' : 'NOT funded'}`, tx: (await write('confirmFunded', [id, r.values[0], r.proof])).hash });
        continue;
      }
      if (!ZERO.test(c.margin)) {
        const r = await proven(sender, [c.margin]);
        log.push({ note: n, did: `posted: collateral ${r.values[0] ? 'enough' : 'NOT enough'}`, tx: (await write('confirmMargin', [id, r.values[0], r.proof])).hash });
        continue;
      }
      // A payment that has fallen due.
      const k = p.paidThrough + 1;
      if (done >= k) {
        const payAt = Number(t.subscribeUntil) + k * t.periodSeconds + t.settlementLag;
        const missed = p.missedCheck >= k;
        if (now >= payAt && (!missed || now - seen.fundedAt >= again || (now > payAt + t.grace && seen.fundedAt <= payAt + t.grace))) {
          log.push({ note: n, did: `asked: is the payment of check ${k} funded?`, tx: (await write('checkFunded', [id])).hash });
          seen.fundedAt = now;
          continue;
        }
      }
      // The margin test: after each check, and while a call is open.
      if (t.collateralRatioBps > 0 && !p.ended) {
        const call = Number(p.marginCallAt);
        if (seen.marginChecks !== done || (call && (now - seen.marginAt >= again || (now > call + t.grace && seen.marginAt <= call + t.grace)))) {
          log.push({ note: n, did: 'asked: is the collateral enough?', tx: (await write('checkMargin', [id])).hash });
          seen.marginAt = now;
          seen.marginChecks = done;
        }
      }
    } catch (e) {
      log.push({ note: n, failed: String(e?.shortMessage ?? e?.message).slice(0, 200) });
    }
  }
  if (!dry) fs.writeFileSync(STATE, JSON.stringify(state));
  return log;
}

for (;;) {
  try {
    const log = await pass();
    if (log.length || !loop) console.log(JSON.stringify({ at: new Date().toISOString(), cycle: log }, null, loop ? 0 : 2));
  } catch (e) {
    console.error(`cycle: ${String(e?.message).slice(0, 300)}`);
    if (!loop) process.exit(1);
  }
  if (!loop) break;
  await new Promise((r) => setTimeout(r, 20_000));
}
process.exit(0);
