// Clear a wallet's stuck transactions: replace every pending nonce with a zero-value transfer to itself at 1 gwei.
//   node scripts/unstick.mjs <local key name>      (e.g. reporter)
import { localAccount, pub, wallet } from './lib.mjs';
const a = localAccount(process.argv[2] ?? 'reporter');
const from = await pub.getTransactionCount({ address: a.address });
const to = await pub.getTransactionCount({ address: a.address, blockTag: 'pending' });
console.log(`${a.address}: ${to - from} pending (nonces ${from} to ${to - 1})`);
let last;
// Replacing the first one can let those queued behind it go through: a nonce that is no longer pending is skipped.
for (let nonce = from; nonce < to; nonce++) last = await wallet(a).sendTransaction({ to: a.address, value: 0n, nonce, gas: 21000n, gasPrice: 1_000_000_000n }).catch((e) => { if (!/nonce/i.test(String(e?.message))) throw e; return last; });
if (last) await pub.waitForTransactionReceipt({ hash: last, timeout: 120_000 });
console.log('now', await pub.getTransactionCount({ address: a.address }), await pub.getTransactionCount({ address: a.address, blockTag: 'pending' }));
process.exit(0);
