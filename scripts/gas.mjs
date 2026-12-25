// Test wallets' gas on BSC testnet; tops one up from the deployer.  node scripts/gas.mjs [name] [tBNB]
import { formatEther, parseEther } from 'viem';
import { account, wallet, pub } from './lib.mjs';
const names = ['deployer', 'investor1', 'investor2'];
for (const n of names) console.log(n, formatEther(await pub.getBalance({ address: account(n).address })));
const [to, amount] = process.argv.slice(2);
if (to && amount) {
  const hash = await wallet(account('deployer')).sendTransaction({ to: account(to).address, value: parseEther(amount) });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`sent ${amount} tBNB to ${to}:`, formatEther(await pub.getBalance({ address: account(to).address })));
}
