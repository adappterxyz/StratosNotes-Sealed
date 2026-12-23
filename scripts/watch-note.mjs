// Poll a note until it has ended (or the time runs out), printing each change of its public state.
import { artifact, deployment, abi as loadAbi, pub, pause } from './lib.mjs';
const SEALED = deployment().sealedNotes, abi = loadAbi(), id = BigInt(process.argv[2]);
const until = Date.now() + Number(process.argv[3] ?? 300) * 1000;
let last = '';
while (Date.now() < until) {
  const p = await pub.readContract({ address: SEALED, abi, functionName: 'progress', args: [id] });
  const s = JSON.stringify({ strikes: p.strikes.map((x) => Number(x) / 1e6), levels: p.levels, cum: p.cumCouponBps, ended: p.ended, redemption: p.redemptionBps, paidThrough: p.paidThrough, missedCheck: p.missedCheck, marginCall: Number(p.marginCallAt) > 0, defaulted: p.defaulted });
  if (s !== last) { console.log(new Date().toISOString().slice(11, 19), s); last = s; }
  if ((p.ended && p.paidThrough === p.levels.length) || p.defaulted) break;
  await pause(10000);
}
console.log('stock price', Number(await pub.readContract({ address: deployment().pool, abi: artifact('SealedPool').abi, functionName: 'price' })) / 1e6);
process.exit(0);
