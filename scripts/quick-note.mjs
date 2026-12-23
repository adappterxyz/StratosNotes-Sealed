// Issue a short note and subscribe to it, then leave it to the live keeper: a check that real prices arrive.
//   node scripts/quick-note.mjs   (issuer = deployer, investor = investor1; on TSLAB alone, with delivery and email
//   alerts; window 120 s, 2 checks 60 s apart, payment 10 s after a check, 30 s of grace, escrow to cover 50%)
import { account, deployment, abi as loadAbi, pub, sdkFor, send, tokenAbi, CUSDC } from './lib.mjs';
const SEALED = deployment().sealedNotes, abi = loadAbi();
const issuer = account('deployer'), inv = account('investor1');
const subscribeUntil = Number((await pub.getBlock()).timestamp) + Number(process.env.WINDOW ?? 120);
const id = await pub.readContract({ address: SEALED, abi, functionName: 'noteCount' });
await send(issuer, { address: SEALED, abi, functionName: 'issue', args: [{ token: CUSDC, auditor: '0x0000000000000000000000000000000000000000', cap: 1000_000000n, feeds: [933], couponBps: 250, couponBarrierBps: 7000, autocallBps: 0, autocallFrom: 1, knockInBps: 6000, memoryCoupon: true, periods: 2, subscribeUntil, periodSeconds: Number(process.env.PERIOD ?? 60), stockHaircutBps: 6000, collateralRatioBps: 5000, settlementLag: 10, grace: 30, notifier: deployment().notifier, stockDelivery: true }] });
if (!(await pub.readContract({ address: CUSDC, abi: tokenAbi, functionName: 'isOperator', args: [inv.address, SEALED] })))
  await send(inv, { address: CUSDC, abi: tokenAbi, functionName: 'setOperator', args: [SEALED, Math.floor(Date.now() / 1000) + 30 * 86400] });
const r = await sdkFor(inv).encrypt({ values: [{ type: 'euint64', value: 40_000000n }], contractAddress: SEALED, userAddress: inv.address });
await send(inv, { address: SEALED, abi, functionName: 'subscribe', args: [id, r.encryptedValues[0], r.inputProof] });
console.log(`note ${id} issued and subscribed; closes at ${subscribeUntil}`);
process.exit(0);
