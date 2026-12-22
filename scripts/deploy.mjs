// Deploy SealedNotes to BSC testnet and record the address.
import fs from 'node:fs';
import { account, artifact, pub, wallet, DEPLOYMENT } from './lib.mjs';

const deployer = account('deployer');
const art = artifact();
const hash = await wallet(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode.object });
const receipt = await pub.waitForTransactionReceipt({ hash });
if (receipt.status !== 'success') throw new Error(`deployment reverted ${hash}`);
const out = { chainId: 97, sealedNotes: receipt.contractAddress, deployTx: hash, block: Number(receipt.blockNumber), deployer: deployer.address };
fs.writeFileSync(DEPLOYMENT, JSON.stringify(out, null, 2) + '\n');
console.log(out);
process.exit(0);
