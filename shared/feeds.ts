// Binance's stock tokens on BNB Chain that a note can be written on: each one's Atlas feed number (also its 4-byte
// id in Atlas's Multi-Feed contract on BNB Chain mainnet), CoinMarketCap's id of the same token, and the bounds a
// price must sit in to be accepted (a tenth to ten times its price on 25 Nov 2026).
export interface Feed {
  symbol: string;
  name: string;
  atlasId: number;
  cmcId: number;
  minPrice: number;
  maxPrice: number;
}

export const FEEDS: readonly Feed[] = [
  { symbol: 'TSLAB', name: 'Tesla', atlasId: 933, cmcId: 40214, minPrice: 36, maxPrice: 3_600 },
  { symbol: 'NVDAB', name: 'NVIDIA', atlasId: 934, cmcId: 40215, minPrice: 14, maxPrice: 1_400 },
  { symbol: 'AAPLB', name: 'Apple', atlasId: 979, cmcId: 40927, minPrice: 35, maxPrice: 3_500 },
  { symbol: 'MSFTB', name: 'Microsoft', atlasId: 943, cmcId: 40589, minPrice: 48, maxPrice: 4_800 },
  { symbol: 'AMZNB', name: 'Amazon', atlasId: 981, cmcId: 40929, minPrice: 24, maxPrice: 2_400 },
  { symbol: 'GOOGLB', name: 'Alphabet (Google)', atlasId: 952, cmcId: 40793, minPrice: 27, maxPrice: 2_700 },
  { symbol: 'METAB', name: 'Meta Platforms', atlasId: 944, cmcId: 40592, minPrice: 58, maxPrice: 5_800 },
  { symbol: 'SPYB', name: 'S&P 500 ETF (SPY)', atlasId: 956, cmcId: 40790, minPrice: 71, maxPrice: 7_100 },
  { symbol: 'QQQB', name: 'Nasdaq-100 ETF (QQQ)', atlasId: 947, cmcId: 40593, minPrice: 62, maxPrice: 6_200 },
  { symbol: 'COINB', name: 'Coinbase', atlasId: 949, cmcId: 40789, minPrice: 10, maxPrice: 1_000 },
  { symbol: 'MSTRB', name: 'Strategy', atlasId: 939, cmcId: 40536, minPrice: 7.4, maxPrice: 740 },
  { symbol: 'AMDB', name: 'AMD', atlasId: 942, cmcId: 40538, minPrice: 39, maxPrice: 3_900 },
  { symbol: 'PLTRB', name: 'Palantir', atlasId: 945, cmcId: 40590, minPrice: 16, maxPrice: 1_600 },
  { symbol: 'NFLXB', name: 'Netflix', atlasId: 996, cmcId: 40973, minPrice: 5.8, maxPrice: 580 },
];

export const feedById = (atlasId: number): Feed | undefined => FEEDS.find((f) => f.atlasId === atlasId);
export const feedBySymbol = (symbol: string): Feed | undefined => FEEDS.find((f) => f.symbol === symbol);

/** Atlas's Multi-Feed contract on BNB Chain mainnet: fetch(bytes4 id) gives one feed's latest price, 18 decimals. */
export const ATLAS_MULTI_FEED = '0xeace519ebb14fb8404fa6ddd23c3b34abade44aa';
export const BSC_MAINNET_RPC = 'https://bsc-dataseed.bnbchain.org';
/** Oldest Atlas price a check accepts, seconds (15 of its 60-second heartbeats). */
export const ATLAS_STALENESS = 900;
