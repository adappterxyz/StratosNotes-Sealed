// End-to-end run on BSC testnet: three notes through the cycle of the main product (proceeds to the issuer, pledged
// collateral and margin calls, payments funded before they fall due, a missed payment, a default), checking at each
// step the payoff, the escrow and who can read what. Prices are written by the reporter with chosen values, so every branch
// is reached; scripts/keeper.mjs is what writes real prices.
//   issuer = deployer, investors = investor1 + investor2, auditor = verifier, outsider = keeper
import fs from 'node:fs';
import { parseEther } from 'viem';
import { account, localAccount, deployment, artifact, gasPrice, abi as loadAbi, pub, wallet, sdkFor, send, reveal, proven, usd, pause, CUSDC, USDC, tokenAbi, erc20Abi } from './lib.mjs';

const D = deployment(), SEALED = D.sealedNotes, STOCK = D.stockToken, POOL = D.pool;
const reporter = localAccount(D.reporterKey ?? 'reporter'), notifier = localAccount('notifier');
const poolAbi = artifact('SealedPool').abi;
const abi = loadAbi();
const issuer = account('deployer'), inv1 = account('investor1'), inv2 = account('investor2'), auditor = account('verifier'), outsider = account('keeper');
const U = (n) => BigInt(Math.round(n * 1e6));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };
const read = (functionName, args) => pub.readContract({ address: SEALED, abi, functionName, args });
const call = (acct, functionName, args) => send(acct, { address: SEALED, abi, functionName, args });
const canRead = async (acct, handles) => { try { return { ok: true, v: await reveal(acct, SEALED, handles, 2) }; } catch (e) { return { ok: false, why: `${e?.name}: ${String(e?.message).slice(0, 90)}` }; } };

async function encrypted(acct, amount, contractAddress = SEALED) {
  const r = await sdkFor(acct).encrypt({ values: [{ type: 'euint64', value: amount }], contractAddress, userAddress: acct.address });
  return [r.encryptedValues[0], r.inputProof];
}
async function prepare(acct, amount) {
  if ((await pub.getBalance({ address: acct.address })) < parseEther('0.004')) {
    const hash = await wallet(issuer).sendTransaction({ to: acct.address, value: parseEther('0.006'), gasPrice: await gasPrice() });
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
await prepare(inv1, U(1700)); await prepare(inv2, U(2200)); await prepare(issuer, U(600));
const setPrice = (v) => send(reporter, { address: POOL, abi: poolAbi, functionName: 'reportPrice', args: [U(v)] });
const allow = async (acct, token, spender) => { if (!(await pub.readContract({ address: token, abi: tokenAbi, functionName: 'isOperator', args: [acct.address, spender] }))) await send(acct, { address: token, abi: tokenAbi, functionName: 'setOperator', args: [spender, Math.floor(Date.now() / 1000) + 30 * 86400] }); };
const stockBalance = async (acct) => { const h = await pub.readContract({ address: STOCK, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [acct.address] }); return /^0x0+$/.test(h) ? 0n : (await reveal(acct, STOCK, [h]))[0]; };
const cashBalance = (acct) => sdkFor(acct).createToken(CUSDC).balanceOf(acct.address);
const holding = (a, note = id) => read('holdingOf', [note, a.address]);

const ZERO = '0x0000000000000000000000000000000000000000';
const milestones = async (note) => (await pub.getContractEvents({ address: SEALED, abi, eventName: 'Milestone', args: { id: note }, fromBlock: BigInt(D.block) })).map((e) => Number(e.args.code));
// Anyone asks the yes/no, fetches the key service's answer with its proof, and posts it.
const funded = async (note) => { await call(outsider, 'checkFunded', [note]); const c = await read('checks', [note]); const r = await proven(outsider, [c.funded]); await call(outsider, 'confirmFunded', [note, r.values[0], r.proof]); return r.values[0]; };
const margin = async (note) => { await call(outsider, 'checkMargin', [note]); const c = await read('checks', [note]); const r = await proven(outsider, [c.margin]); await call(outsider, 'confirmMargin', [note, r.values[0], r.proof]); return r.values[0]; };
const refuses = (acct, fn, args) => call(acct, fn, args).then(() => false, () => true);

// --- three notes. All: checks PERIOD apart, payment LAG after a check, GRACE to cure, stock collateral counted at 60%.
//   A: worst of TSLAB and NVDAB; 2.5% a check while the worst holds 70%, missed coupons made up; 3 checks; escrow
//      must cover 50% of the amount sold.
//   B: TSLAB alone, one check, 70% barrier, delivery in stock, alert service named.
//   C: TSLAB alone, two checks; the issuer will not fund its first coupon.
const WINDOW = Number(process.env.WINDOW ?? 420), PERIOD = 300, LAG = 40, GRACE = 150;
const subscribeUntil = Number((await pub.getBlock()).timestamp) + WINDOW;
const base = { token: CUSDC, auditor: ZERO, cap: U(1000), feeds: [933], couponBps: 250, couponBarrierBps: 7000, autocallBps: 0, autocallFrom: 0, knockInBps: 7000, memoryCoupon: false, periods: 1, subscribeUntil, periodSeconds: PERIOD, stockHaircutBps: 6000, collateralRatioBps: 0, settlementLag: LAG, grace: GRACE, notifier: ZERO, stockDelivery: false };
const id = await read('noteCount', []), idB = id + 1n, idC = id + 2n;
await call(issuer, 'issue', [{ ...base, auditor: auditor.address, feeds: [933, 934], autocallBps: 10000, autocallFrom: 2, knockInBps: 6000, memoryCoupon: true, periods: 3, collateralRatioBps: 5000 }]);
await call(issuer, 'issue', [{ ...base, notifier: notifier.address, stockDelivery: true }]);
await call(issuer, 'issue', [{ ...base, periods: 2 }]);
check('delivery in stock is refused for a note not on the stock token alone', await refuses(issuer, 'issue', [{ ...base, feeds: [933, 934], stockDelivery: true }]));
check('a payment deadline after the next check is refused', await refuses(issuer, 'issue', [{ ...base, settlementLag: 200, grace: 100 }]));
console.log(`notes ${id}, ${idB}, ${idC} issued`);

// --- subscribe. A: 300, then 800 (over the limit: refused in full), then 500. B: 200 + 400. C: 150 + 250.
await call(inv1, 'subscribe', [id, ...(await encrypted(inv1, U(300)))]);
await call(inv2, 'subscribe', [id, ...(await encrypted(inv2, U(800)))]);
const refused = await holding(inv2);
await call(inv2, 'subscribe', [id, ...(await encrypted(inv2, U(500)))]);
check('over-limit subscription is refused in full', (await reveal(inv2, SEALED, [refused.units]))[0] === 0n);
await call(inv1, 'subscribe', [idB, ...(await encrypted(inv1, U(200)))]);
await call(inv2, 'subscribe', [idB, ...(await encrypted(inv2, U(400)))]);
await call(inv1, 'subscribe', [idC, ...(await encrypted(inv1, U(150)))]);
await call(inv2, 'subscribe', [idC, ...(await encrypted(inv2, U(250)))]);

let h1 = await holding(inv1), h2 = await holding(inv2), t = await read('totals', [id]);
check('investor 1 reads own holding', (await reveal(inv1, SEALED, [h1.units]))[0] === U(300));
check('investor 2 reads own holding', (await reveal(inv2, SEALED, [h2.units]))[0] === U(500));
let r = await canRead(issuer, [t.raised]); check('issuer CANNOT read the total while the book is open', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(issuer, [h1.units]); check('issuer CANNOT read one investor\'s holding', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(inv2, [h1.units]); check('investor 2 CANNOT read investor 1', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(outsider, [t.raised]); check('outsider CANNOT read the total', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(auditor, [h1.units, h2.units, t.raised]); check('auditor reads both holdings and the total', r.ok && r.v[0] === U(300) && r.v[1] === U(500) && r.v[2] === U(800), r.why ?? r.v.map(usd).join(' / '));

// --- a hidden-size transfer: 100 units from investor 1 to investor 2; then far too many, which must move nothing
await call(inv1, 'transferUnits', [id, inv2.address, ...(await encrypted(inv1, U(100)))]);
await call(inv1, 'transferUnits', [id, inv2.address, ...(await encrypted(inv1, U(999)))]);
h1 = await holding(inv1); h2 = await holding(inv2);
check('transfer of 100 units; an over-size transfer moves nothing', (await reveal(inv1, SEALED, [h1.units]))[0] === U(200) && (await reveal(inv2, SEALED, [h2.units]))[0] === U(600));

// --- collateral. A: 1 stock token for now (240 of cover at 400 a token counted at 60%; 400 is required).
//     B: 0.5 token. C: 1.5 tokens.
await send(issuer, { address: STOCK, abi: tokenAbi, functionName: 'mint', args: [U(10)] });
await allow(issuer, STOCK, SEALED);
const stock0 = await stockBalance(issuer);
await call(issuer, 'pledgeStock', [id, ...(await encrypted(issuer, U(1)))]);
await call(issuer, 'pledgeStock', [idB, ...(await encrypted(issuer, U(0.5)))]);
await call(issuer, 'pledgeStock', [idC, ...(await encrypted(issuer, U(1.5)))]);
await setPrice(400);

// --- the alert service reads investors' figures on the note that named it, and nothing else
let hb1 = await holding(inv1, idB);
r = await canRead(notifier, [hb1.units]); check('alert service reads an investor\'s holding on its note', r.ok && r.v[0] === U(200), r.why ?? usd(r.v[0]));
r = await canRead(notifier, [(await read('totals', [idB])).cash]); check('alert service CANNOT read the note\'s totals', !r.ok, r.why ?? `read ${r.v}`);
r = await canRead(notifier, [(await holding(inv1)).units]); check('alert service CANNOT read a note that did not name it', !r.ok, r.why ?? `read ${r.v}`);

// --- the sealed pool: investor 1 buys stock with 80 at 400 less 0.3% (0.1994), sells 0.1 back (39.88); a buy the
//     pool cannot fill moves nothing
await allow(inv1, CUSDC, POOL); await allow(inv1, STOCK, POOL);
const c0 = await cashBalance(inv1), s0 = await stockBalance(inv1);
await send(inv1, { address: POOL, abi: poolAbi, functionName: 'buy', args: await encrypted(inv1, U(80), POOL) });
await pause(6000);
const s1 = await stockBalance(inv1), c1 = await cashBalance(inv1);
check('pool: 80 buys 0.1994 stock at the reported price less the fee', c0 - c1 === U(80) && s1 - s0 === U(0.1994), `paid ${usd(c0 - c1)} got ${Number(s1 - s0) / 1e6}`);
await send(inv1, { address: POOL, abi: poolAbi, functionName: 'sell', args: await encrypted(inv1, U(0.1), POOL) });
await pause(6000);
const c2 = await cashBalance(inv1);
check('pool: 0.1 stock sells for 39.88', c2 - c1 === U(39.88), usd(c2 - c1));
await send(inv1, { address: POOL, abi: poolAbi, functionName: 'buy', args: await encrypted(inv1, U(800), POOL) });
await pause(6000);
check('pool: a buy larger than the pool can fill moves nothing', (await cashBalance(inv1)) === c2, usd(c2 - (await cashBalance(inv1))));
r = await canRead(inv1, [...(await pub.readContract({ address: POOL, abi: poolAbi, functionName: 'reserves' }))]); check('a trader CANNOT read what the pool holds', !r.ok, r.why ?? `read ${r.v}`);

// --- close; start prices; the subscriptions are the issuer's: 800 + 600 + 400
check('the issuer cannot take the subscriptions while the book is open', await refuses(issuer, 'withdrawProceeds', [id]));
await waitUntil(subscribeUntil, 'subscriptions to close');
r = await call(reporter, 'report', [id, [U(400), U(140)]]).then(() => true, () => false);
await call(reporter, 'report', [idB, [U(400)]]);
await call(reporter, 'report', [idC, [U(400)]]);
check('start prices written by the reporter', r && (await read('progress', [id])).strikes.length === 2);
check('only the reporter can write prices', await refuses(outsider, 'report', [id, [U(1), U(1)]]));
const cash0 = await cashBalance(issuer);
for (const n of [id, idB, idC]) await call(issuer, 'withdrawProceeds', [n]);
await pause(8000);
check('issuer took the subscriptions of all three notes (1,800)', (await cashBalance(issuer)) - cash0 === U(1800), usd((await cashBalance(issuer)) - cash0));
t = await read('totals', [id]);
r = await canRead(issuer, [t.raised, t.proceeds]); check('issuer reads the total once the book has closed: sold 800, nothing left to take', r.ok && r.v[0] === U(800) && r.v[1] === 0n, r.why ?? r.v.map(usd).join(' / '));
r = await canRead(outsider, [t.cash, t.stock]); check('outsider CANNOT read the escrow', !r.ok, r.why ?? `read ${r.v}`);

// --- margin on A: 240 of cover against 400 required opens a margin call; two more tokens (720) cure it
await call(outsider, 'checkMargin', [id]);
check('a test cannot be asked again while its answer is waiting to be posted', await refuses(issuer, 'checkMargin', [id]));
const m0 = await proven(outsider, [(await read('checks', [id])).margin]);
check('a made-up answer is refused: the key service\'s proof is checked', await refuses(outsider, 'confirmMargin', [id, !m0.values[0], m0.proof]));
await call(outsider, 'confirmMargin', [id, m0.values[0], m0.proof]);
check('margin test: NOT enough, published as a yes/no only', m0.values[0] === false);
let p = await read('progress', [id]);
check('a margin call is open', p.marginCallAt > 0 && !p.defaulted);
await call(issuer, 'pledgeStock', [id, ...(await encrypted(issuer, U(2)))]);
check('margin test after the top-up: enough', (await margin(id)) === true);
check('the margin call is cured', (await read('progress', [id])).marginCallAt === 0);

// --- check 1. A: worst at 65%, no coupon. B: ends at 60%, below its 70% barrier. C: 90%, coupon 2.5%.
await waitUntil(subscribeUntil + PERIOD, 'check 1');
await call(reporter, 'report', [id, [U(260), U(150)]]);
await call(reporter, 'report', [idB, [U(240)]]);
await call(reporter, 'report', [idC, [U(360)]]);
p = await read('progress', [id]);
check('A check 1: level 65%, no coupon, one missed', p.levels[0] === 6500 && p.cumCouponBps[1] === 0 && p.missed === 1);
let pb = await read('progress', [idB]);
check('B ended at 60%, final price recorded', pb.ended && pb.redemptionBps === 6000 && pb.finalPrice === U(240));
check('"is it funded?" cannot be asked before the payment date', await refuses(outsider, 'checkFunded', [idC]));
check('B cannot be redeemed before its final payment is found funded', await refuses(inv1, 'redeemInStock', [idB]));

// --- B is funded: 600 units at 60% = 360. C is not.
await call(issuer, 'addCash', [idB, ...(await encrypted(issuer, U(360)))]);
await waitUntil(subscribeUntil + PERIOD + LAG, 'the payment date of check 1');
check('C: NOT funded on its payment date', (await funded(idC)) === false);
check('B: funded, published as a yes/no only', (await funded(idB)) === true);
check('A: nothing was due at check 1, so it counts as funded', (await funded(id)) === true);
let pc = await read('progress', [idC]);
check('C: the payment is marked missed, the note runs on through the grace period', pc.missedCheck === 1 && !pc.defaulted);
check('C: nothing can be collected for an unfunded payment', await refuses(inv1, 'claimCoupons', [idC]));

// --- B delivers. Investor 1 (200 units, worth 120): 0.5 shares = 200 / 400, from the pledged stock.
//     Investor 2 (400 units, worth 240): the note has no stock left, so it buys at the pool with its escrow cash:
//     240 at the pool's price of 400 less 0.3% = 0.5982 shares.
const sb1 = await stockBalance(inv1), sb2 = await stockBalance(inv2);
await call(inv1, 'redeemInStock', [idB]);
await call(inv2, 'redeemInStock', [idB]);
await pause(8000);
hb1 = await holding(inv1, idB); const hb2 = await holding(inv2, idB);
let v0 = await reveal(inv1, SEALED, [hb1.stockReceived, hb1.owed, hb1.received]);
check('B: investor 1 was delivered 0.5 shares from the pledged stock', v0[0] === U(0.5) && v0[1] === 0n && v0[2] === 0n && (await stockBalance(inv1)) - sb1 === U(0.5), `shares ${Number(v0[0]) / 1e6} owed ${usd(v0[1])}`);
v0 = await reveal(inv2, SEALED, [hb2.stockReceived, hb2.owed]);
check('B: investor 2 was delivered 0.5982 shares bought at the pool', v0[0] === U(0.5982) && v0[1] === 0n && (await stockBalance(inv2)) - sb2 === U(0.5982), `shares ${Number(v0[0]) / 1e6} owed ${usd(v0[1])}`);
let tb = await read('totals', [idB]);
v0 = await reveal(issuer, SEALED, [tb.cash, tb.stock, tb.outstanding, tb.due]);
check('B: escrow holds 120 (360 - 240 spent at the pool), no stock; nothing outstanding or due', v0[0] === U(120) && v0[1] === 0n && v0[2] === 0n && v0[3] === 0n, v0.map(usd).join(' / '));
r = await canRead(notifier, [hb2.stockReceived]); check('alert service reads what was delivered', r.ok && r.v[0] === U(0.5982), r.why ?? '');
const cashB = await cashBalance(issuer);
await call(issuer, 'release', [idB]); await pause(8000);
check('B: the issuer takes back the 120 the delivery from stock left in escrow', (await cashBalance(issuer)) - cashB === U(120), usd((await cashBalance(issuer)) - cashB));
check('delivery in stock is refused on a note that does not offer it', await refuses(inv1, 'redeemInStock', [id]));

// --- C defaults: still unfunded after the grace period. Escrow: 4 cash (a part payment: 10 is due) and 1.5 stock
//     tokens. Owed: the missed coupon (2.5% of 400 = 10) and every unit in full (400) = 410. Paid pro rata, cash
//     first (4 / 410 = 0.97%), the rest in stock at its market price of 400 (99.03%); what is left is the issuer's.
await call(issuer, 'addCash', [idC, ...(await encrypted(issuer, U(4)))]);
await waitUntil(subscribeUntil + PERIOD + LAG + GRACE + 1, 'the end of the grace period');
check('C: still NOT funded after the grace period', (await funded(idC)) === false);
pc = await read('progress', [idC]);
check('C: defaulted', pc.defaulted);
check('C: milestones as in the main product: pledged 1, funded 3, missed 7, defaulted 8', JSON.stringify(await milestones(idC)) === '[1,7,3,8]', JSON.stringify(await milestones(idC)));
let tc = await read('totals', [idC]), cc = await read('checks', [idC]);
const d0 = await proven(outsider, [tc.cash, tc.stock, cc.owed]);
check('C: after the default anyone can read the escrow and the total owed: 4, 1.5 tokens, 410', d0.values[0] === U(4) && d0.values[1] === U(1.5) && d0.values[2] === U(410), d0.values.map(usd).join(' / '));
await call(outsider, 'settleDefault', [idC, ...d0.values, d0.proof]);
const dp = await read('defaultPay', [idC]);
check('C: the split is fixed in the open: 0.97% cash, 99.03% stock at 400', dp.settled && dp.cashBps === 97 && dp.stockBps === 9903 && dp.cents === 40000n, `${dp.cashBps} / ${dp.stockBps} at ${dp.cents}`);
const cs1 = await stockBalance(inv1), cc1 = await cashBalance(inv1);
await call(inv1, 'claimDefault', [idC]);
await call(inv2, 'claimDefault', [idC]);
await pause(8000);
// investor 1: 150 units owed 102.5% each = 153.75: cash 150 x 0.99% (102.5% x 0.97%, rounded down to 0.01%) = 1.485;
// stock 150 x 102.5% x 99.03% / 400 = 0.380646 tokens
const hc1 = await holding(inv1, idC), hc2 = await holding(inv2, idC);
v0 = await reveal(inv1, SEALED, [hc1.received, hc1.stockReceived, hc1.units]);
const bps = 10250n, wantCash = (U(150) * ((bps * 97n) / 10000n)) / 10000n, wantStock = (U(150) * ((bps * 9903n * 100n) / 10000n)) / (40000n * 10000n);
check('C: investor 1 took their share in cash and stock', v0[0] === wantCash && v0[1] === wantStock && v0[2] === 0n && (await cashBalance(inv1)) - cc1 === wantCash && (await stockBalance(inv1)) - cs1 === wantStock, `cash ${usd(v0[0])} (want ${usd(wantCash)}) stock ${Number(v0[1]) / 1e6} (want ${Number(wantStock) / 1e6})`);
r = await canRead(inv2, [hc2.received, hc2.stockReceived]);
check('C: investor 2 took theirs; the holders together got what they were owed, to the rounding', r.ok && Number(v0[0] + r.v[0]) / 1e6 + (Number(v0[1] + r.v[1]) / 1e6) * 400 > 409.5, r.why ?? `${usd(r.v[0])} + ${Number(r.v[1]) / 1e6} tokens`);
const cashC = await cashBalance(issuer), stockC = await stockBalance(issuer);
await call(issuer, 'reclaim', [idC]); await pause(8000);
check('C: the rest goes back to the issuer', (await cashBalance(issuer)) - cashC === BigInt(dp.leftCash) && (await stockBalance(issuer)) - stockC === BigInt(dp.leftStock) && dp.leftStock > U(0.48), `cash ${usd(dp.leftCash)} stock ${Number(dp.leftStock) / 1e6}`);
check('a defaulted note takes no more prices', await refuses(reporter, 'report', [idC, [U(400)]]));

// --- A check 2: worst at 90%: the coupon and the missed one (5%). The issuer funds 40 (800 units).
await waitUntil(subscribeUntil + 2 * PERIOD, 'check 2');
await call(reporter, 'report', [id, [U(360), U(141)]]);
p = await read('progress', [id]);
check('A check 2: 5% with the missed coupon; the note runs on', p.cumCouponBps[2] === 500 && !p.ended, `level ${p.levels[1]}`);
await call(issuer, 'addCash', [id, ...(await encrypted(issuer, U(40)))]);
await waitUntil(subscribeUntil + 2 * PERIOD + LAG, 'the payment date of check 2');
check('A: check 2 funded', (await funded(id)) === true);
await call(inv2, 'claimCoupons', [id]); await pause(6000);
h2 = await holding(inv2);
check('A: investor 2 collected the coupon (30) from escrow', (await reveal(inv2, SEALED, [h2.received]))[0] === U(30));
check('A: units cannot move until both sides have collected the coupons paid so far', await refuses(inv1, 'transferUnits', [id, inv2.address, ...(await encrypted(inv1, U(1)))]));

// --- A check 3 (the last): worst at 101%: 2.5% and redemption in full. Due: investor 1's uncollected 10, plus
//     800 x 102.5% = 820, less the 10 already in escrow. The issuer funds 820.
await waitUntil(subscribeUntil + 3 * PERIOD, 'check 3');
await call(reporter, 'report', [id, [U(404), U(142)]]);
p = await read('progress', [id]);
check('A check 3: note ended at 100% with a last coupon', p.ended && p.redemptionBps === 10000 && p.cumCouponBps[3] === 750);
check('the collateral cannot be released before the final payment is funded', await refuses(issuer, 'release', [id]));
await call(issuer, 'addCash', [id, ...(await encrypted(issuer, U(820)))]);
await waitUntil(subscribeUntil + 3 * PERIOD + LAG, 'the final payment date');
check('A: final payment funded', (await funded(id)) === true);
await call(inv1, 'redeem', [id]);
await call(inv2, 'redeem', [id]);
await pause(8000);
h1 = await holding(inv1); h2 = await holding(inv2);
let v = await reveal(inv1, SEALED, [h1.units, h1.received, h1.owed]);
check('A: investor 1 redeemed: holding 0, received 215 (200 + 7.5%)', v[0] === 0n && v[1] === U(215) && v[2] === 0n, `received ${usd(v[1])} owed ${usd(v[2])}`);
v = await reveal(inv2, SEALED, [h2.received, h2.owed]);
check('A: investor 2 received 645 in all (600 + 7.5%)', v[0] === U(645) && v[1] === 0n, `received ${usd(v[0])} owed ${usd(v[1])}`);
r = await canRead(auditor, [h1.received, h2.received]); check('auditor sees both payments', r.ok && r.v[0] === U(215) && r.v[1] === U(645), r.why ?? r.v.map(usd).join(' / '));
check('issuer CANNOT read what one investor was paid', !(await canRead(issuer, [h1.received])).ok);
const stockA = await stockBalance(issuer);
await call(issuer, 'release', [id]); await pause(8000);
t = await read('totals', [id]);
v = await reveal(issuer, SEALED, [t.cash, t.stock, t.due, t.outstanding]);
check('A: the collateral (3 tokens) is back with the issuer; escrow is empty', (await stockBalance(issuer)) - stockA === U(3) && v.every((x) => x === 0n), v.map(usd).join(' / '));
check('A: milestones: pledged, margin call, pledged, cured, funded and paid three times, released', JSON.stringify(await milestones(id)) === '[1,4,1,5,6,3,6,3,6,2]', JSON.stringify(await milestones(id)));
check('holder list is public', (await read('investorsOf', [id])).length === 2);

// --- investor-chosen disclosure, then the issuer publishes the total
r = await canRead(outsider, [h1.received]); check('outsider cannot read investor 1 before disclosure', !r.ok, r.why ?? '');
await call(inv1, 'discloseTo', [id, outsider.address]); await pause(8000);
r = await canRead(outsider, [h1.received]); check('after discloseTo, the chosen viewer can', r.ok && r.v[0] === U(215), r.why ?? usd(r.v[0]));
await call(issuer, 'revealTotal', [id]); await pause(8000);
t = await read('totals', [id]);
try { const pv = (await proven(outsider, [t.raised])).values[0]; check('anyone can read the total once revealed', pv === U(800), usd(pv)); }
catch (e) { check('anyone can read the total once revealed', false, `${e?.name}: ${String(e?.message).slice(0, 120)}`); }

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed · notes ${id}-${idC} on ${SEALED}`);
process.exit(failed ? 1 : 0);
