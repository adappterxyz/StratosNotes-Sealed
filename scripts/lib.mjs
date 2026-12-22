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
/** This project's own keys (.keys/, never committed): the price reporter. */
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
export const abi = () => artifact().abi;
export const tokenAbi = parseAbi([
  'function setOperator(address operator, uint48 until)',
  'function isOperator(address holder, address spender) view returns (bool)',
  'function confidentialBalanceOf(address) view returns (bytes32)',
  'function mint(uint64 amount)',
]);
export const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function mint(address,uint256)']);

/** Send a transaction and wait for it; throws if it reverted. */
export async function send(acct, request) {
  const hash = await wallet(acct).writeContract(request);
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
