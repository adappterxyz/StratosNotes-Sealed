// Shared set-up for the scripts: BSC testnet clients, Zama SDK instances and the contract's ABI.
import fs from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemChain } from 'viem/chains';
import { ZamaSDK } from '@zama-fhe/sdk';
import { node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';
import { bscTestnet as zamaChain } from '@zama-fhe/sdk/chains';

export const RPC = process.env.BSC_TESTNET_RPC ?? 'https://bsc-testnet-rpc.publicnode.com';
/** Zama's confidential test stablecoin on BSC testnet (protocol-registry token list) and the plain token it wraps. */
export const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78';
export const USDC = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';
export const KEYS = process.env.KEYS_DIR ?? '/root/Apps/notes-markets/bnb/.keys/';
// DEPLOYMENT_FILE points the scripts at another deployment (the lifecycle test needs one the live keeper does not price).
export const DEPLOYMENT = process.env.DEPLOYMENT_FILE ?? new URL('../deployments/bsc-testnet.json', import.meta.url).pathname;
export const ARTIFACT = process.env.ARTIFACT ?? '/data/sealed/out/SealedNotes.sol/SealedNotes.json';

export const chain = { ...zamaChain, network: RPC };
export const pub = createPublicClient({ chain: viemChain, transport: http(RPC) });

/** An account from a key file; the key is read here and never printed. */
export function account(name) {
  const k = JSON.parse(fs.readFileSync(`${KEYS}${name}.json`, 'utf8'))[0].private_key;
  return privateKeyToAccount(k.startsWith('0x') ? k : `0x${k}`);
}
/** This project's own keys (.keys/, never committed): the price reporter and the alert service. */
export const LOCAL_KEYS = new URL('../.keys/', import.meta.url).pathname;
export function localAccount(name) {
  const k = JSON.parse(fs.readFileSync(`${LOCAL_KEYS}${name}.json`, 'utf8'))[0].private_key;
  return privateKeyToAccount(k.startsWith('0x') ? k : `0x${k}`);
}
export const wallet = (acct) => createWalletClient({ account: acct, chain: viemChain, transport: http(RPC) });
export const sdkFor = (acct) =>
  new ZamaSDK(createConfig({ chains: [chain], publicClient: pub, walletClient: wallet(acct), relayers: { [chain.id]: node({ timeout: 180_000 }) } }));

export const artifact = (name) => JSON.parse(fs.readFileSync(name ? `/data/sealed/out/${name}.sol/${name}.json` : ARTIFACT, 'utf8'));
export const deployment = () => JSON.parse(fs.readFileSync(DEPLOYMENT, 'utf8'));
/** The notes contract's ABI, with the errors of its linked library (they surface through the contract). */
export const abi = () => {
  const main = artifact().abi, names = new Set(main.map((x) => `${x.type}:${x.name}`));
  return [...main, ...artifact('SealedCycle').abi.filter((x) => (x.type === 'error' || x.type === 'event') && !names.has(`${x.type}:${x.name}`))];
};
/** Compiled bytecode with its library addresses filled in. `libraries`: { name: address }. */
export function linked(art, libraries = {}) {
  let code = art.bytecode.object;
  for (const refs of Object.values(art.bytecode.linkReferences ?? {}))
    for (const [name, spots] of Object.entries(refs)) {
      const address = libraries[name];
      if (!address) throw new Error(`no address for library ${name}`);
      for (const { start, length } of spots) code = code.slice(0, 2 + start * 2) + address.slice(2).toLowerCase() + code.slice(2 + (start + length) * 2);
    }
  return code;
}
/** A public decryption with the key service's proof, for the contract to check. Retries while still computing. */
export async function proven(acct, handles, tries = 10) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await sdkFor(acct).decryption.decryptPublicValues(handles);
      return { values: handles.map((h) => r.clearValues[h]), proof: r.decryptionProof };
    } catch (e) { last = e; await new Promise((r) => setTimeout(r, 4000)); }
  }
  throw last;
}
export const tokenAbi = parseAbi([
  'function setOperator(address operator, uint48 until)',
  'function isOperator(address holder, address spender) view returns (bool)',
  'function confidentialBalanceOf(address) view returns (bytes32)',
  'function mint(uint64 amount)',
]);
export const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function mint(address,uint256)']);

/** The gas price to pay: the node's, never below 0.1 gwei (a node that answers 0 leaves the transaction stuck). */
export const gasPrice = async () => { const p = await pub.getGasPrice().catch(() => 0n); return p > 100_000_000n ? p : 100_000_000n; };

/** Send a transaction and wait for it; throws if it reverted. */
export async function send(acct, request) {
  const hash = await wallet(acct).writeContract({ ...request, gasPrice: await gasPrice() });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`reverted: ${request.functionName} ${hash}`);
  return { hash, receipt };
}

/** Decrypt encrypted values as `acct`. Retries while the network is still computing them. */
export async function reveal(acct, contractAddress, handles, tries = 6) {
  const sdk = sdkFor(acct);
  const inputs = handles.map((h) => ({ encryptedValue: h, contractAddress }));
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const out = await sdk.decryption.decryptValues(inputs);
      return handles.map((h) => out[h]);
    } catch (e) {
      last = e;
      if (/not allowed|not authorized|unauthori|permission|acl/i.test(`${e?.name} ${e?.message} ${e?.cause?.message}`)) throw e;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
  throw last;
}

export const usd = (v) => (Number(v) / 1e6).toFixed(2);
export const pause = (ms) => new Promise((r) => setTimeout(r, ms));
