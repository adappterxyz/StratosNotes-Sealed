// End-to-end run on BSC testnet: one price-linked note from issuance to the end, checking at each step the payoff,
// the collateral rules and who can read what. Prices are written by the reporter with chosen values, so every branch
// is reached; scripts/keeper.mjs is what writes real prices.
//   issuer = deployer, investors = investor1 + investor2, auditor = verifier, outsider = keeper
import fs from 'node:fs';
import { parseEther } from 'viem';
import { account, localAccount, deployment, abi as loadAbi, pub, wallet, sdkFor, send, reveal, usd, pause, CUSDC, USDC, tokenAbi, erc20Abi, DEPLOYMENT } from './lib.mjs';

const D = deployment(), SEALED = D.sealedNotes, STOCK = D.stockToken;
const reporter = localAccount('reporter');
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
const stockBalance = async (acct) => (await reveal(acct, STOCK, [await pub.readContract({ address: STOCK, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [acct.address] })]))[0];
const cashBalance = (acct) => sdkFor(acct).createToken(CUSDC).balanceOf(acct.address);
const publicValue = async (handle) => { const p = await sdkFor(outsider).decryption.decryptPublicValues([handle]); return (p.clearValues ?? p)[handle]; };
const holding = (a) => read('holdingOf', [id, a.address]);

// --- issue: on TSLAB and NVDAB (worst of the two); 2.5% a check while the worst holds 70%, missed coupons made up;
//     ends early at 100% from check 2; 60% barrier at maturity; 3 checks 60 s apart; stock collateral counted at 60%.
const WINDOW = Number(process.env.WINDOW ?? 200), PERIOD = 60;
const subscribeUntil = Number((await pub.getBlock()).timestamp) + WINDOW;
const id = await read('noteCount', []);
await call(issuer, 'issue', [{ token: CUSDC, auditor: auditor.address, cap: U(1000), feeds: [933, 934], couponBps: 250, couponBarrierBps: 7000, autocallBps: 10000, autocallFrom: 2, knockInBps: 6000, memoryCoupon: true, periods: 3, subscribeUntil, periodSeconds: PERIOD, stockHaircutBps: 6000 }]);
console.log(`note ${id} issued`);

// --- subscribe: 300, then 800 (over the limit: must be refused in full), then 500
await call(inv1, 'subscribe', [id, ...(await encrypted(inv1, U(300)))]);
await call(inv2, 'subscribe', [id, ...(await encrypted(inv2, U(800)))]);
const refused = await holding(inv2);
await call(inv2, 'subscribe', [id, ...(await encrypted(inv2, U(500)))]);
check('over-limit subscription is refused in full', (await reveal(inv2, SEALED, [refused.units]))[0] === 0n);

let h1 = await holding(inv1), h2 = await holding(inv2), t = await read('totals', [id]);
check('investor 1 reads own holding', (await reveal(inv1, SEALED, [h1.units]))[0] === U(300));
check('investor 2 reads own holding', (await reveal(inv2, SEALED, [h2.units]))[0] === U(500));
check('issuer reads the total raised', (await reveal(issuer, SEALED, [t.raised]))[0] === U(800));
let r = await canRead(issuer, [h1.units]); check('issuer CANNOT read one investor\'s holding', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(inv2, [h1.units]); check('investor 2 CANNOT read investor 1', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(outsider, [t.raised]); check('outsider CANNOT read the total', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(auditor, [h1.units, h2.units, t.raised]); check('auditor reads both holdings and the total', r.ok && r.v[0] === U(300) && r.v[1] === U(500) && r.v[2] === U(800), r.why ?? r.v.map(usd).join(' / '));

// --- a hidden-size transfer: 100 units from investor 1 to investor 2; then far too many, which must move nothing
await call(inv1, 'transferUnits', [id, inv2.address, ...(await encrypted(inv1, U(100)))]);
await call(inv1, 'transferUnits', [id, inv2.address, ...(await encrypted(inv1, U(999)))]);
h1 = await holding(inv1); h2 = await holding(inv2);
check('transfer of 100 units; an over-size transfer moves nothing', (await reveal(inv1, SEALED, [h1.units]))[0] === U(200) && (await reveal(inv2, SEALED, [h2.units]))[0] === U(600));

// --- collateral: the issuer locks 3 stock tokens; at 400 a token counted at 60% that is 720 of cover
await send(issuer, { address: STOCK, abi: tokenAbi, functionName: 'mint', args: [U(10)] });
if (!(await pub.readContract({ address: STOCK, abi: tokenAbi, functionName: 'isOperator', args: [issuer.address, SEALED] })))
  await send(issuer, { address: STOCK, abi: tokenAbi, functionName: 'setOperator', args: [SEALED, Math.floor(Date.now() / 1000) + 30 * 86400] });
const stock0 = await stockBalance(issuer);
await call(issuer, 'pledgeStock', [id, ...(await encrypted(issuer, U(3)))]);
await call(reporter, 'reportStockPrice', [U(400)]);

// --- close; start prices; the issuer takes the cash the note does not need: 800 + 720 - 800 = 720
await waitUntil(subscribeUntil, 'subscriptions to close');
r = await call(reporter, 'report', [id, [U(400), U(140)]]).then(() => true, () => false);
const cash0 = await cashBalance(issuer);
await call(issuer, 'withdrawCash', [id]);
await call(outsider, 'checkCover', [id]);
await call(issuer, 'releaseStock', [id, ...(await encrypted(issuer, U(1)))]);
await pause(8000);
check('start prices written by the reporter', r && (await read('progress', [id])).strikes.length === 2);
check('issuer could take 720: exactly what the collateral frees', (await cashBalance(issuer)) - cash0 === U(720), `balance change ${usd((await cashBalance(issuer)) - cash0)}`);
t = await read('totals', [id]);
check('anyone can read the cover check: covered', (await publicValue(t.covered)) === true);
r = await canRead(outsider, [t.cash, t.stock]); check('outsider CANNOT read the note\'s cash or collateral', !r.ok, r.why ?? `read ${r.v}`);
check('taking stock back is refused while it is needed (3 still locked)', (await reveal(issuer, SEALED, [t.stock]))[0] === U(3));
r = await call(outsider, 'report', [id, [U(1), U(1)]]).then(() => true, () => false);
check('only the reporter can write prices', !r);

// --- check 1: worst at 65%, below the 70% line: no coupon
await waitUntil(subscribeUntil + PERIOD, 'check 1');
await call(reporter, 'report', [id, [U(260), U(150)]]);
let p = await read('progress', [id]);
check('check 1: level 65%, no coupon, one missed', p.levels[0] === 6500 && p.cumCouponBps[1] === 0 && p.missed === 1);
r = await call(inv1, 'claimCoupons', [id]).then(() => true, () => false);
check('nothing to collect after a missed coupon', !r);

// --- check 2: worst at 100.7%: the coupon and the missed one (5%), and the note ends early at 100%
await waitUntil(subscribeUntil + 2 * PERIOD, 'check 2');
r = await call(reporter, 'report', [id, [U(404), U(141)]]).then(() => true, () => false);
p = await read('progress', [id]);
check('check 2: 5% with the missed coupon, note ended early at 100%', r && p.cumCouponBps[2] === 500 && p.ended && p.redemptionBps === 10000, `level ${p.levels[1]}`);

// --- the note holds 80: investor 2's coupon (30) is paid; both redemptions are short and recorded as owed
await call(inv2, 'claimCoupons', [id]);
await call(inv1, 'redeem', [id]);
await call(inv2, 'redeem', [id]);
await call(outsider, 'checkCover', [id]);
h1 = await holding(inv1); h2 = await holding(inv2);
let v = await reveal(inv1, SEALED, [h1.units, h1.received, h1.owed]);
check('investor 1 redeemed with the note short: holding 0, owed 210 (200 + 5%)', v[0] === 0n && v[1] === 0n && v[2] === U(210), `received ${usd(v[1])} owed ${usd(v[2])}`);
v = await reveal(inv2, SEALED, [h2.received, h2.owed]);
check('investor 2: coupon 30 paid, redemption 600 owed', v[0] === U(30) && v[1] === U(600), `received ${usd(v[0])} owed ${usd(v[1])}`);
r = await canRead(auditor, [h1.owed, h2.owed]); check('auditor sees both missed payments', r.ok && r.v[0] === U(210) && r.v[1] === U(600), r.why ?? r.v.map(usd).join(' / '));
t = await read('totals', [id]);
check('issuer sees the total owed (810), not who is owed what', (await reveal(issuer, SEALED, [t.owedTotal]))[0] === U(810) && !(await canRead(issuer, [h1.owed])).ok);
await pause(6000);
check('anyone can read the cover check: NOT covered', (await publicValue(t.covered)) === false);

// --- the issuer adds 200: investor 1 is paid in full; investor 2 takes locked stock instead: 600 / 400 = 1.5 tokens
await call(issuer, 'addCash', [id, ...(await encrypted(issuer, U(200)))]);
await call(inv1, 'settleOwed', [id]);
await waitUntil(Number(p.endedAt) + PERIOD, 'the wait before collateral can be taken');
await call(inv2, 'takeStock', [id]);
await pause(8000);
h1 = await holding(inv1); h2 = await holding(inv2);
v = await reveal(inv1, SEALED, [h1.received, h1.owed]);
check('investor 1 collected what was owed: received 210, owed 0', v[0] === U(210) && v[1] === 0n, `received ${usd(v[0])} owed ${usd(v[1])}`);
v = await reveal(inv2, SEALED, [h2.owed, h2.stockReceived]);
check('investor 2 took 1.5 stock tokens for the 600 owed', v[0] === 0n && v[1] === U(1.5) , `owed ${usd(v[0])} stock ${usd(v[1])}`);

// --- nothing is due any more: the issuer takes back the rest (cash 40, stock 1.5)
const cash1 = await cashBalance(issuer);
await call(issuer, 'withdrawCash', [id]);
await call(issuer, 'releaseStock', [id, ...(await encrypted(issuer, U(1.5)))]);
await pause(8000);
check('issuer takes back the remaining cash (40)', (await cashBalance(issuer)) - cash1 === U(40), usd((await cashBalance(issuer)) - cash1));
check('issuer takes back the remaining stock (10 - 1.5 kept by investor 2)', stock0 - (await stockBalance(issuer)) === U(1.5), usd(stock0 - (await stockBalance(issuer))));
check('holder list is public', (await read('investorsOf', [id])).length === 2);

// --- investor-chosen disclosure, then the issuer publishes the total
r = await canRead(outsider, [h1.received]); check('outsider cannot read investor 1 before disclosure', !r.ok, r.why ?? '');
await call(inv1, 'discloseTo', [id, outsider.address]); await pause(8000);
r = await canRead(outsider, [h1.received]); check('after discloseTo, the chosen viewer can', r.ok && r.v[0] === U(210), r.why ?? usd(r.v[0]));
await call(issuer, 'revealTotal', [id]); await pause(8000);
t = await read('totals', [id]);
try { const pv = await publicValue(t.raised); check('anyone can read the total once revealed', pv === U(800), usd(pv)); }
catch (e) { check('anyone can read the total once revealed', false, `${e?.name}: ${String(e?.message).slice(0, 120)}`); }

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed · note ${id} on ${SEALED}`);
process.exit(failed ? 1 : 0);
