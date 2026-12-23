// Deploy to BSC testnet: the confidential test stock token, its sealed pool, the cycle library, then SealedNotes. Records the addresses.
//   The price reporter's and the alert service's keys are created on first run in .keys/ (never committed, never
//   printed). REUSE_STOCK=1 keeps the stock token of the deployment file being replaced.
import fs from 'node:fs';
import { parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { account, artifact, gasPrice, linked, localAccount, pub, wallet, CUSDC, DEPLOYMENT, LOCAL_KEYS } from './lib.mjs';

const STOCK_FEED = 933; // Atlas: BNB Chain TSLAB/USD

// A test deployment takes a reporter key of its own (REPORTER_KEY_NAME): the hosted keeper sends from the main one
// every minute, and two senders on one key collide.
const REPORTER_KEY_NAME = process.env.REPORTER_KEY_NAME ?? 'reporter';
for (const name of [REPORTER_KEY_NAME, 'notifier']) {
  if (fs.existsSync(`${LOCAL_KEYS}${name}.json`)) continue;
  fs.mkdirSync(LOCAL_KEYS, { recursive: true, mode: 0o700 });
  const key = generatePrivateKey();
  fs.writeFileSync(`${LOCAL_KEYS}${name}.json`, JSON.stringify([{ address: privateKeyToAccount(key).address, private_key: key }]), { mode: 0o600 });
}
const deployer = account('deployer');
const reporter = localAccount(REPORTER_KEY_NAME);
const notifier = localAccount('notifier');

async function deploy(name, args, libraries) {
  const art = artifact(name);
  const hash = await wallet(deployer).deployContract({ abi: art.abi, bytecode: linked(art, libraries), args, gasPrice: await gasPrice() });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${name}: deployment reverted ${hash}`);
  return { address: receipt.contractAddress, hash, block: Number(receipt.blockNumber) };
}

const previous = process.env.REUSE_STOCK && fs.existsSync(DEPLOYMENT) ? JSON.parse(fs.readFileSync(DEPLOYMENT, 'utf8')).stockToken : undefined;
const stock = previous ? { address: previous } : await deploy('SealedStock', ['Sealed Tesla stock token (test)', 'cTSLAB']);
const pool = await deploy('SealedPool', [reporter.address, CUSDC, stock.address]);
// The notes contract's margin, funding and default logic is a linked library (the contract would pass the size limit).
const cycle = await deploy('SealedCycle', []);
const notes = await deploy('SealedNotes', [reporter.address, stock.address, STOCK_FEED, pool.address], { SealedCycle: cycle.address });
if ((await pub.getBalance({ address: reporter.address })) < parseEther('0.004')) {
  const hash = await wallet(deployer).sendTransaction({ to: reporter.address, value: parseEther('0.008'), gasPrice: await gasPrice() });
  await pub.waitForTransactionReceipt({ hash });
}
const out = {
  chainId: 97,
  sealedNotes: notes.address,
  deployTx: notes.hash,
  block: notes.block,
  stockToken: stock.address,
  stockSymbol: 'cTSLAB',
  stockFeed: STOCK_FEED,
  pool: pool.address,
  cycleLibrary: cycle.address,
  reporter: reporter.address,
  reporterKey: REPORTER_KEY_NAME,
  notifier: notifier.address,
  deployer: deployer.address,
};
fs.writeFileSync(DEPLOYMENT, JSON.stringify(out, null, 2) + '\n');
console.log(out);
process.exit(0);
