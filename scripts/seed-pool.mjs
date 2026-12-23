// Put test depth into the sealed pool: confidential test USDC and the test stock token, from the deployer.
//   node scripts/seed-pool.mjs [usdc=100000] [stock=500]
import { account, artifact, deployment, pub, sdkFor, send, CUSDC, USDC, tokenAbi, erc20Abi } from './lib.mjs';

const D = deployment();
const owner = account('deployer');
const poolAbi = artifact('SealedPool').abi;
const U = (n) => BigInt(Math.round(n * 1e6));
const cash = U(Number(process.argv[2] ?? 100_000)), stock = U(Number(process.argv[3] ?? 500));
const until = Math.floor(Date.now() / 1000) + 365 * 86400;

async function add(isStock, token, amount) {
  if (!(await pub.readContract({ address: token, abi: tokenAbi, functionName: 'isOperator', args: [owner.address, D.pool] })))
    await send(owner, { address: token, abi: tokenAbi, functionName: 'setOperator', args: [D.pool, until] });
  const r = await sdkFor(owner).encrypt({ values: [{ type: 'euint64', value: amount }], contractAddress: D.pool, userAddress: owner.address });
  await send(owner, { address: D.pool, abi: poolAbi, functionName: 'add', args: [isStock, r.encryptedValues[0], r.inputProof] });
}

await send(owner, { address: USDC, abi: erc20Abi, functionName: 'mint', args: [owner.address, cash] });
await sdkFor(owner).createWrappedToken(CUSDC).shield(cash);
await add(false, CUSDC, cash);
for (let left = stock; left > 0n; left -= U(1000)) await send(owner, { address: D.stockToken, abi: tokenAbi, functionName: 'mint', args: [left > U(1000) ? U(1000) : left] });
await add(true, D.stockToken, stock);
console.log(`pool ${D.pool} seeded: ${Number(cash) / 1e6} cUSDC, ${Number(stock) / 1e6} cTSLAB`);
process.exit(0);
