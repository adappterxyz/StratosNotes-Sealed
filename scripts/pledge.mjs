// Pledge test stock into a note's escrow as its issuer (the deployer key).
//   node scripts/pledge.mjs <note id> [tokens, default 1]
import { account, deployment, abi as loadAbi, pub, sdkFor, send, tokenAbi } from './lib.mjs';
const d = deployment(), SEALED = d.sealedNotes, STOCK = d.stock ?? d.sealedStock ?? d.stockToken, abi = loadAbi();
const issuer = account('deployer'), id = BigInt(process.argv[2]), amount = BigInt(Math.round(Number(process.argv[3] ?? 1) * 1e6));
await send(issuer, { address: STOCK, abi: tokenAbi, functionName: 'mint', args: [amount] });
if (!(await pub.readContract({ address: STOCK, abi: tokenAbi, functionName: 'isOperator', args: [issuer.address, SEALED] })))
  await send(issuer, { address: STOCK, abi: tokenAbi, functionName: 'setOperator', args: [SEALED, Math.floor(Date.now() / 1000) + 30 * 86400] });
const r = await sdkFor(issuer).encrypt({ values: [{ type: 'euint64', value: amount }], contractAddress: SEALED, userAddress: issuer.address });
await send(issuer, { address: SEALED, abi, functionName: 'pledgeStock', args: [id, r.encryptedValues[0], r.inputProof] });
console.log(`pledged ${Number(amount) / 1e6} to note ${id}`);
process.exit(0);
