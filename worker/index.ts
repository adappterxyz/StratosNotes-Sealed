// The Worker behind bnb.notes.markets: serves the app, forwards market-data reads, runs the price keeper every
// minute, and keeps the email address each wallet registered for alerts. It cannot read any encrypted amount.
import deployment from '../deployments/bsc-testnet.json';
import { runKeeper, type KeeperEnv, type KeeperRun } from '../keeper/keeper.ts';
import { handleAlerts, type AlertsEnv } from './alerts.ts';

interface Env extends AlertsEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Secrets: the price reporter's key (testnet) and the CoinMarketCap key. */
  REPORTER_KEY?: string;
  CMC_API_KEY?: string;
  BSC_TESTNET_RPC?: string;
}

/** notes.markets serves Atlas's signed prices (signature checked there) and CoinMarketCap's daily history. */
const MARKET_ORIGIN = 'https://notes.markets';
const MARKET_PATHS = ['/api/market/atlas', '/api/market/history', '/api/market/liquidity'];

const keeperEnv = (env: Env, write: boolean): KeeperEnv => ({
  contract: deployment.sealedNotes as `0x${string}`,
  pool: deployment.pool as `0x${string}`,
  stockFeed: deployment.stockFeed,
  testnetRpc: env.BSC_TESTNET_RPC || 'https://bsc-testnet-rpc.publicnode.com',
  cmcApiKey: env.CMC_API_KEY,
  reporterKey: write && env.REPORTER_KEY ? (env.REPORTER_KEY as `0x${string}`) : undefined,
  atlasStatusUrl: `${MARKET_ORIGIN}/api/market/atlas`,
});

// What the keeper would do right now, for the note page ("why is this note waiting?"). Kept 30 s per isolate so a
// visitor cannot spend the CoinMarketCap key's credits.
let preview: { at: number; run: KeeperRun } | undefined;

const json = (body: unknown, status = 200, cache = 'no-store') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': cache } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (MARKET_PATHS.includes(url.pathname)) {
      if (request.method !== 'GET') return json({ error: 'GET only' }, 405);
      const res = await fetch(`${MARKET_ORIGIN}${url.pathname}${url.search}`, { headers: { Accept: 'application/json' } });
      return new Response(res.body, {
        status: res.status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': res.headers.get('Cache-Control') ?? 'no-store' },
      });
    }
    if (url.pathname === '/api/keeper') {
      const now = Math.floor(Date.now() / 1000);
      if (!preview || now - preview.at > 30) {
        try {
          preview = { at: now, run: await runKeeper(keeperEnv(env, false), now) };
        } catch (e) {
          return json({ error: (e as Error).message.slice(0, 200) }, 502);
        }
      }
      return json({ ...preview.run, configured: { reporter: !!env.REPORTER_KEY, coinMarketCap: !!env.CMC_API_KEY } });
    }
    if (url.pathname === '/api/alerts' || url.pathname === '/internal/alerts') return handleAlerts(request, env, url);
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/internal/')) return json({ error: 'Not found' }, 404);
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event: unknown, env: Env): Promise<void> {
    try {
      const run = await runKeeper(keeperEnv(env, true));
      if (run.notes.length || run.stockPrice) console.log(JSON.stringify(run));
    } catch (e) {
      console.error(`keeper: ${(e as Error).message}`);
    }
  },
};
