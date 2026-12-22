// Issue a short note and subscribe to it, then leave it to the live keeper: a check that real prices arrive.
//   node scripts/quick-note.mjs   (issuer = deployer, investor = investor1; window 120 s, 2 checks 60 s apart)
import { account, deployment, abi as loadAbi, pub, sdkFor, send, CUSDC } from './lib.mjs';
const SEALED = deployment().sealedNotes, abi = loadAbi();
const issuer = account('deployer'), inv = account('investor1');
const subscribeUntil = Number((await pub.getBlock()).timestamp) + Number(process.env.WINDOW ?? 120);
const id = await pub.readContract({ address: SEALED, abi, functionName: 'noteCount' });
await send(issuer, { address: SEALED, abi, functionName: 'issue', args: [{ token: CUSDC, auditor: '0x0000000000000000000000000000000000000000', cap: 1000_000000n, feeds: [933, 934], couponBps: 250, couponBarrierBps: 7000, autocallBps: 0, autocallFrom: 1, knockInBps: 6000, memoryCoupon: true, periods: 2, subscribeUntil, periodSeconds: 60, stockHaircutBps: 6000 }] });
const r = await sdkFor(inv).encrypt({ values: [{ type: 'euint64', value: 40_000000n }], contractAddress: SEALED, userAddress: inv.address });
await send(inv, { address: SEALED, abi, functionName: 'subscribe', args: [id, r.encryptedValues[0], r.inputProof] });
console.log(`note ${id} issued and subscribed; closes at ${subscribeUntil}`);
process.exit(0);
