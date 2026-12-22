// End-to-end run on BSC testnet: one note from issuance to redemption, checking at each step who can read what.
//   issuer = deployer, investors = investor1 + investor2, auditor = verifier, outsider = keeper
import fs from 'node:fs';
import { parseEther } from 'viem';
import { account, abi as loadAbi, pub, wallet, sdkFor, send, reveal, usd, pause, CUSDC, USDC, tokenAbi, erc20Abi, DEPLOYMENT } from './lib.mjs';

const SEALED = JSON.parse(fs.readFileSync(DEPLOYMENT, 'utf8')).sealedNotes;
const abi = loadAbi();
const issuer = account('deployer'), inv1 = account('investor1'), inv2 = account('investor2'), auditor = account('verifier'), outsider = account('keeper');
const U = (n) => BigInt(Math.round(n * 1e6));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };
const read = (functionName, args) => pub.readContract({ address: SEALED, abi, functionName, args });
const call = (acct, functionName, args) => send(acct, { address: SEALED, abi, functionName, args });
const canRead = async (acct, handles) => { try { return { ok: true, v: await reveal(acct, SEALED, handles, 2) }; } catch (e) { return { ok: false, why: `${e?.name}: ${String(e?.message).slice(0, 90)}` }; } };

async function encrypted(acct, amount) {
  const r = await sdkFor(acct).encrypt({ values: [{ type: 'euint64', value: amount }], contractAddress: SEALED, userAddress: acct.address });
  return [r.encryptedValues[0], r.inputProof];
}
async function prepare(acct, amount) {
  if ((await pub.getBalance({ address: acct.address })) < parseEther('0.008')) {
    const hash = await wallet(issuer).sendTransaction({ to: acct.address, value: parseEther('0.01') });
    await pub.waitForTransactionReceipt({ hash });
  }
  await send(acct, { address: USDC, abi: erc20Abi, functionName: 'mint', args: [acct.address, amount] });
  await sdkFor(acct).createWrappedToken(CUSDC).shield(amount);
  if (!(await pub.readContract({ address: CUSDC, abi: tokenAbi, functionName: 'isOperator', args: [acct.address, SEALED] })))
    await send(acct, { address: CUSDC, abi: tokenAbi, functionName: 'setOperator', args: [SEALED, Math.floor(Date.now() / 1000) + 30 * 86400] });
}
const waitUntil = async (ts, label) => { for (;;) { const now = Number((await pub.getBlock()).timestamp); if (now >= ts) return; console.log(`  waiting ${ts - now}s for ${label}`); await pause(Math.min(ts - now + 3, 30) * 1000); } };

console.log('SealedNotes', SEALED);
console.log('funding the three wallets with confidential test USDC…');
await prepare(inv1, U(500)); await prepare(inv2, U(1500)); await prepare(issuer, U(400));

// --- issue: limit 1,000, coupon 2.5% a period, 2 periods of 60 s, subscriptions open ~170 s
const subscribeUntil = Number((await pub.getBlock()).timestamp) + Number(process.env.WINDOW ?? 170), PERIOD = 60;
const id = await read('noteCount', []);
await call(issuer, 'issue', [CUSDC, auditor.address, U(1000), 250, 2, subscribeUntil, PERIOD]);
console.log(`note ${id} issued`);

// --- subscribe: 300, then 800 (over the limit: must be refused in full), then 500
await call(inv1, 'subscribe', [id, ...(await encrypted(inv1, U(300)))]);
await call(inv2, 'subscribe', [id, ...(await encrypted(inv2, U(800)))]);
let h2 = await read('holdingOf', [id, inv2.address]);
check('over-limit subscription is refused in full', (await reveal(inv2, SEALED, [h2[0]]))[0] === 0n);
await call(inv2, 'subscribe', [id, ...(await encrypted(inv2, U(500)))]);

let h1 = await read('holdingOf', [id, inv1.address]); h2 = await read('holdingOf', [id, inv2.address]);
let t = await read('totals', [id]);
check('investor 1 reads own holding', (await reveal(inv1, SEALED, [h1[0]]))[0] === U(300));
check('investor 2 reads own holding', (await reveal(inv2, SEALED, [h2[0]]))[0] === U(500));
check('issuer reads the total raised', (await reveal(issuer, SEALED, [t[0]]))[0] === U(800));
let r = await canRead(issuer, [h1[0]]); check('issuer CANNOT read one investor\'s holding', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(inv2, [h1[0]]); check('investor 2 CANNOT read investor 1', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(outsider, [t[0]]); check('outsider CANNOT read the total', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(auditor, [h1[0], h2[0], t[0]]); check('auditor reads both holdings and the total', r.ok && r.v[0] === U(300) && r.v[1] === U(500) && r.v[2] === U(800), r.why ?? r.v.map(usd).join(' / '));

// --- close, withdraw the total, fund only the first coupon (300 + 500) x 2.5% = 20
await waitUntil(subscribeUntil, 'subscriptions to close');
const before = await sdkFor(issuer).createToken(CUSDC).balanceOf(issuer.address);
await call(issuer, 'withdrawProceeds', [id]);
await call(issuer, 'fund', [id, ...(await encrypted(issuer, U(20)))]);
await pause(6000);
const after = await sdkFor(issuer).createToken(CUSDC).balanceOf(issuer.address);
check('issuer received the total (800) and set 20 aside', after - before === U(780), `balance change ${usd(after - before)}`);

// --- coupon 1: paid; coupon 2: pool is empty, so nothing moves and it is recorded as owed
await waitUntil(subscribeUntil + PERIOD, 'coupon 1');
await call(inv1, 'claimCoupon', [id]); await call(inv2, 'claimCoupon', [id]);
await waitUntil(subscribeUntil + 2 * PERIOD, 'coupon 2 and maturity');
await call(inv1, 'claimCoupon', [id]);
h1 = await read('holdingOf', [id, inv1.address]); h2 = await read('holdingOf', [id, inv2.address]);
let v = await reveal(inv1, SEALED, [h1[1], h1[2]]);
check('investor 1: coupon 1 paid (7.50), coupon 2 owed (7.50)', v[0] === U(7.5) && v[1] === U(7.5), `received ${usd(v[0])} owed ${usd(v[1])}`);
check('investor 2: coupon 1 paid (12.50)', (await reveal(inv2, SEALED, [h2[1]]))[0] === U(12.5));
r = await canRead(auditor, [h1[2]]); check('auditor sees the missed payment', r.ok && r.v[0] === U(7.5), r.why ?? `owed ${usd(r.v[0])}`);

// --- redemption: issuer funds 300, investor 1 redeems in full
await call(issuer, 'fund', [id, ...(await encrypted(issuer, U(300)))]);
await call(inv1, 'redeem', [id]);
h1 = await read('holdingOf', [id, inv1.address]);
v = await reveal(inv1, SEALED, [h1[0], h1[1]]);
check('investor 1 redeemed: holding 0, received 307.50', v[0] === 0n && v[1] === U(307.5), `holding ${usd(v[0])} received ${usd(v[1])}`);

// --- the issuer refills the pool; investor 1 collects the missed coupon
await call(issuer, 'fund', [id, ...(await encrypted(issuer, U(7.5)))]);
await call(inv1, 'settleOwed', [id]);
h1 = await read('holdingOf', [id, inv1.address]);
v = await reveal(inv1, SEALED, [h1[1], h1[2]]);
check('missed coupon collected later: received 315.00, owed 0', v[0] === U(315) && v[1] === 0n, `received ${usd(v[0])} owed ${usd(v[1])}`);
check('subscriber list is public', (await read('investorsOf', [id])).length === 2);

// --- investor-chosen disclosure, then the issuer publishes the total
r = await canRead(outsider, [h1[1]]); check('outsider cannot read investor 1 before disclosure', !r.ok, r.why ?? '');
await call(inv1, 'discloseTo', [id, outsider.address]); await pause(8000);
r = await canRead(outsider, [h1[1]]); check('after discloseTo, the chosen viewer can', r.ok && r.v[0] === U(315), r.why ?? usd(r.v[0]));
await call(issuer, 'revealTotal', [id]); await pause(8000);
t = await read('totals', [id]);
try { const p = await sdkFor(outsider).decryption.decryptPublicValues([t[0]]); const pv = (p.clearValues ?? p)[t[0]]; check('anyone can read the total once revealed', pv === U(800), usd(pv)); }
catch (e) { check('anyone can read the total once revealed', false, `${e?.name}: ${String(e?.message).slice(0, 120)}`); }

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed · note ${id} on ${SEALED}`);
process.exit(failed ? 1 : 0);
