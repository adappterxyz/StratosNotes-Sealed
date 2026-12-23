// Run the keeper from the command line:  node keeper/run.ts [--dry] [--loop]
//   Keys are read from files at run time and never printed: the reporter's from .keys/reporter.json, CoinMarketCap's
//   from the file named by CMC_KEY_FILE.
import fs from 'node:fs';
import deployment from '../deployments/bsc-testnet.json' with { type: 'json' };
import { runKeeper } from './keeper.ts';

const dry = process.argv.includes('--dry');
const loop = process.argv.includes('--loop');
const cmcFile = process.env.CMC_KEY_FILE ?? '/root/Apps/notes-markets/bnb/.keys/cmc.json';
const env = {
  contract: deployment.sealedNotes as `0x${string}`,
  pool: deployment.pool as `0x${string}`,
  stockFeed: deployment.stockFeed,
  testnetRpc: process.env.BSC_TESTNET_RPC ?? 'https://bsc-testnet-rpc.publicnode.com',
  cmcApiKey: fs.existsSync(cmcFile) ? (JSON.parse(fs.readFileSync(cmcFile, 'utf8')).apiKey as string) : undefined,
  reporterKey: dry
    ? undefined
    : (JSON.parse(fs.readFileSync(new URL('../.keys/reporter.json', import.meta.url), 'utf8'))[0].private_key as `0x${string}`),
  atlasStatusUrl: 'https://notes.markets/api/market/atlas',
};
for (;;) {
  const run = await runKeeper(env);
  console.log(JSON.stringify(run, null, loop ? 0 : 2));
  if (!loop) break;
  await new Promise((r) => setTimeout(r, 30_000));
}
process.exit(0);
