// Deploy to BSC testnet: the confidential test stock token (collateral), then SealedNotes. Records the addresses.
//   The price reporter's key is created on first run in .keys/reporter.json (never committed, never printed).
import fs from 'node:fs';
import { parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { account, artifact, localAccount, pub, wallet, DEPLOYMENT, LOCAL_KEYS } from './lib.mjs';

const STOCK_FEED = 933; // Atlas: BNB Chain TSLAB/USD

if (!fs.existsSync(`${LOCAL_KEYS}reporter.json`)) {
  fs.mkdirSync(LOCAL_KEYS, { recursive: true, mode: 0o700 });
  const key = generatePrivateKey();
  fs.writeFileSync(`${LOCAL_KEYS}reporter.json`, JSON.stringify([{ address: privateKeyToAccount(key).address, private_key: key }]), { mode: 0o600 });
}
const deployer = account('deployer');
const reporter = localAccount('reporter');

async function deploy(name, args) {
  const art = artifact(name);
  const hash = await wallet(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode.object, args });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${name}: deployment reverted ${hash}`);
  return { address: receipt.contractAddress, hash, block: Number(receipt.blockNumber) };
}

const stock = await deploy('SealedStock', ['Sealed Tesla stock token (test)', 'cTSLAB']);
const notes = await deploy('SealedNotes', [reporter.address, stock.address, STOCK_FEED]);
if ((await pub.getBalance({ address: reporter.address })) < parseEther('0.02')) {
  const hash = await wallet(deployer).sendTransaction({ to: reporter.address, value: parseEther('0.05') });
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
  reporter: reporter.address,
  deployer: deployer.address,
};
fs.writeFileSync(DEPLOYMENT, JSON.stringify(out, null, 2) + '\n');
console.log(out);
process.exit(0);
