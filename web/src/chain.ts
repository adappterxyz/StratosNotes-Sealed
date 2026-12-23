// Chain access for the app: public reads over RPC, writes through the visitor's wallet, encryption and
// decryption through Zama's SDK.
import { createPublicClient, createWalletClient, custom, http, parseAbi, type Address, type Hex } from 'viem';
import { bscTestnet } from 'viem/chains';
import { ZamaSDK } from '@zama-fhe/sdk';
import { web } from '@zama-fhe/sdk/web';
import { createConfig } from '@zama-fhe/sdk/viem';
import { bscTestnet as zamaBscTestnet } from '@zama-fhe/sdk/chains';
import abiJson from './abi.json';
import poolAbiJson from './pool-abi.json';
import deployment from '../../deployments/bsc-testnet.json';

export const RPC = 'https://bsc-testnet-rpc.publicnode.com';
export const SEALED = deployment.sealedNotes as Address;
/** Zama's confidential test stablecoin on BSC testnet and the plain test token it wraps (anyone can mint it). */
export const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78' as Address;
export const USDC = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC' as Address;
/** The confidential test stock token the contract accepts as collateral. */
export const STOCK = deployment.stockToken as Address;
export const STOCK_SYMBOL = deployment.stockSymbol;
export const STOCK_FEED = deployment.stockFeed;
export const REPORTER = deployment.reporter as Address;
/** The sealed pool for the stock token, and the alert service an issuer can name on a note. */
export const POOL = deployment.pool as Address;
export const NOTIFIER = deployment.notifier as Address;
export const poolAbi = poolAbiJson as any;
export const EXPLORER = 'https://testnet.bscscan.com';
export const abi = abiJson as any;
export const tokenAbi = parseAbi([
  'function setOperator(address operator, uint48 until)',
  'function isOperator(address holder, address spender) view returns (bool)',
  'function confidentialBalanceOf(address holder) view returns (bytes32)',
  'function mint(uint64 amount)',
]);
export const erc20Abi = parseAbi(['function mint(address,uint256)']);

export const pub = createPublicClient({ chain: bscTestnet, transport: http(RPC) });
const zamaChain = { ...zamaBscTestnet, network: RPC };
const ZERO = `0x${'0'.repeat(64)}`;

export type Wallet = { address: Address; client: ReturnType<typeof createWalletClient>; sdk: ZamaSDK };

/** The injected wallet (MetaMask or similar), or a test wallet a page script has placed on window. */
const provider = () => (window as any).ethereum;
export const hasWallet = () => !!provider();

export async function connect(): Promise<Wallet> {
  const eth = provider();
  if (!eth) throw new Error('No wallet found. Install MetaMask or open this page in a wallet browser.');
  const [address] = (await eth.request({ method: 'eth_requestAccounts' })) as Address[];
  const chainHex = `0x${bscTestnet.id.toString(16)}`;
  if ((await eth.request({ method: 'eth_chainId' })) !== chainHex) {
    try {
      await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chainHex }] });
    } catch {
      await eth.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId: chainHex, chainName: 'BNB Smart Chain Testnet', rpcUrls: [RPC], nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 }, blockExplorerUrls: [EXPLORER] }],
      });
    }
  }
  const client = createWalletClient({ account: address, chain: bscTestnet, transport: custom(eth) });
  const sdk = new ZamaSDK(createConfig({ chains: [zamaChain], publicClient: pub, walletClient: client, relayers: { [zamaChain.id]: web() } } as any));
  return { address, client, sdk };
}

export const read = (functionName: string, args: unknown[] = []) => pub.readContract({ address: SEALED, abi, functionName, args }) as Promise<any>;

/** Send a transaction from the wallet and wait until it is mined. */
export async function write(w: Wallet, request: { address: Address; abi: any; functionName: string; args: unknown[] }): Promise<Hex> {
  const hash = await (w.client as any).writeContract({ ...request, account: w.address, chain: bscTestnet });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`The transaction was rejected by the contract (${request.functionName}).`);
  return hash;
}

/** Encrypt an amount for a contract (the notes contract unless said otherwise), bound to this wallet. */
export async function encryptAmount(w: Wallet, amount: bigint, contractAddress: Address = SEALED): Promise<[Hex, Hex]> {
  const r = await w.sdk.encrypt({ values: [{ type: 'euint64', value: amount }], contractAddress, userAddress: w.address });
  return [r.encryptedValues[0] as Hex, r.inputProof];
}

export class NotEntitled extends Error {}

/** Decrypt encrypted values as the connected wallet. Throws NotEntitled when the wallet has no read access. */
export async function reveal(w: Wallet, handles: Hex[], contractAddress: Address = SEALED): Promise<bigint[]> {
  const live = handles.filter((h) => h !== ZERO);
  let out: Record<string, unknown> = {};
  if (live.length) {
    for (let attempt = 0; ; attempt++) {
      try {
        out = (await w.sdk.decryption.decryptValues(live.map((h) => ({ encryptedValue: h, contractAddress })))) as any;
        break;
      } catch (e: any) {
        if (e?.name === 'NotEntitledError' || /not entitled/i.test(String(e?.message))) throw new NotEntitled('This wallet has no read access to that figure.');
        if (attempt >= 3 || /reject|denied/i.test(String(e?.message))) throw e;
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }
  return handles.map((h) => (h === ZERO ? 0n : BigInt(out[h] as any)));
}

/** Read a value that was made public (the published total). */
export async function revealPublic(w: Wallet, handle: Hex): Promise<bigint> {
  for (let attempt = 0; ; attempt++) {
    try {
      const r: any = await w.sdk.decryption.decryptPublicValues([handle]);
      return BigInt((r.clearValues ?? r)[handle]);
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

/** A public decryption with the key service's proof, in the order asked, for the contract to check. */
export async function proven(w: Wallet, handles: Hex[]): Promise<{ values: Array<bigint | boolean>; proof: Hex }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const r: any = await w.sdk.decryption.decryptPublicValues(handles);
      return { values: handles.map((h) => r.clearValues[h]), proof: r.decryptionProof };
    } catch (e) {
      if (attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}
/** The stock token's latest price at the pool (the keeper's), 6 decimals. */
export const poolPrice = () => pub.readContract({ address: POOL, abi: poolAbi, functionName: 'price' }) as Promise<bigint>;

export const balanceOf = (w: Wallet) => w.sdk.createToken(CUSDC).balanceOf(w.address);

/** Mint plain test USDC and convert it into the confidential form. */
export async function getTestMoney(w: Wallet, amount: bigint) {
  await write(w, { address: USDC, abi: erc20Abi, functionName: 'mint', args: [w.address, amount] });
  await w.sdk.createWrappedToken(CUSDC).shield(amount);
}

export const isOperator = (holder: Address, token: Address = CUSDC, spender: Address = SEALED) => pub.readContract({ address: token, abi: tokenAbi, functionName: 'isOperator', args: [holder, spender] });
export const allowNotes = (w: Wallet, token: Address = CUSDC, spender: Address = SEALED) =>
  write(w, { address: token, abi: tokenAbi, functionName: 'setOperator', args: [spender, Math.floor(Date.now() / 1000) + 30 * 86400] });

/** Swap at the sealed pool: an encrypted amount of USDC for the stock token, or the other way. */
export async function poolSwap(w: Wallet, buyStock: boolean, amount: bigint): Promise<Hex> {
  const token = buyStock ? CUSDC : STOCK;
  const priceAt = Number(await pub.readContract({ address: POOL, abi: poolAbi, functionName: 'priceAt' }));
  if (Date.now() / 1000 - priceAt > 3600) throw new Error('The pool has no fresh price right now, so it will not swap. The keeper writes one about every 10 minutes; try again shortly.');
  if (!(await isOperator(w.address, token, POOL))) await allowNotes(w, token, POOL);
  return write(w, { address: POOL, abi: poolAbi, functionName: buyStock ? 'buy' : 'sell', args: await encryptAmount(w, amount, POOL) });
}

/** The text a wallet signs to set (or, with an empty email, remove) its alert address; the server checks the same text. */
export const alertMessage = (address: string, email: string, issuedAt: number): string =>
  `bnb.notes.markets email alerts\n${email ? `Send payment alerts for ${address.toLowerCase()} to ${email}` : `Stop payment alerts for ${address.toLowerCase()}`}\nSigned at ${issuedAt}`;

export async function setAlertEmail(w: Wallet, email: string): Promise<{ registered: boolean; email?: string; confirmationSent?: boolean }> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await (w.client as any).signMessage({ account: w.address, message: alertMessage(w.address, email, issuedAt) });
  const res = await fetch('/api/alerts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: w.address, email, issuedAt, signature }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? 'The alert address could not be saved.');
  return body;
}
export const alertStatus = (address: Address): Promise<{ registered: boolean; email: string | null; sending: boolean } | null> =>
  fetch(`/api/alerts?address=${address}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);

/** Mint test stock tokens (the token's public test mint). */
export const getTestStock = (w: Wallet, amount: bigint) => write(w, { address: STOCK, abi: tokenAbi, functionName: 'mint', args: [amount] });
export const stockBalanceHandle = (holder: Address) => pub.readContract({ address: STOCK, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [holder] }) as Promise<Hex>;

export const units = (v: string) => BigInt(Math.round(Number(v) * 1e6));
export const usd = (v: bigint) => (Number(v) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
