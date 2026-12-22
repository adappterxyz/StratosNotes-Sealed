# notes.markets, sealed

**Structured notes on Binance's stock tokens, with a sealed book.** BNB Chain testnet, Zama FHE.

Live: https://bnb.notes.markets

A structured note pays a coupon while a stock holds above a line, and passes on the loss if it ends below a barrier.
[notes.markets](https://notes.markets) puts these on-chain. On a public chain that also publishes every investor's
position, every payout and the issuer's collateral. This build keeps those encrypted, and keeps everything a holder
needs to check the note in the open.

## What is public, what is private

| Public | Private (encrypted on-chain) |
| --- | --- |
| The terms: stock tokens, coupon, barriers, dates, size limit | How much each investor holds |
| Every price the note was checked on, and what each check paid **per unit** | What each investor was paid, and what each is still owed |
| Who holds the note | The total raised (until the issuer publishes it) |
| One yes/no: "is this note fully covered?" | How much cash and stock collateral the issuer has locked |
| The code that computes every payment | The size of a transfer between holders |

## Who can read what

| Who | Reads |
| --- | --- |
| An investor | Their own holding, payments received, anything owed to them |
| The issuer | Totals only: raised, cash, collateral, total owed. Never one investor's size |
| The note's auditor (named at issuance) | Every figure of that note |
| Anyone an investor chooses (`discloseTo`) | That investor's current figures |
| Everyone | The public column above, and the cover check's yes/no |

A read grant covers one encrypted value. Every change makes a new value, so the contract grants access again each
time, to exactly the list above.

## How the rules are verified without showing the numbers

- **Size limit.** A subscription that would pass the note's limit is not taken at all. The comparison runs on the
  encrypted total.
- **Payments are in full or nothing.** If the note's cash cannot cover a payment, nothing moves and the amount is
  added to the investor's encrypted `owed` figure. The investor and the auditor can read it, so a missed payment can
  be proved without publishing anyone's size.
- **Collateral.** Subscriptions stay in the note. The issuer can lock a confidential stock token as collateral,
  counted at its latest price less a public haircut, and can take cash out (or stock back) only while
  cash + counted stock still covers what investors are due. The contract checks that on the encrypted figures and
  moves nothing otherwise.
- **Cover check.** Anyone can ask the contract whether the note is covered. Only the yes or no becomes public.
- **Default.** Once a note has ended and one more period has passed, an investor still owed money can take locked
  stock for it at the latest price.

## The payoff

A worst-of barrier note with an optional memory coupon and early redemption. A fixed-coupon note and a reverse
convertible are settings of it.

- At each check: if the worst performer is at or above the coupon line, the coupon is paid (with any missed ones, if
  the note has memory).
- From a chosen check on: at or above the early-redemption level, the note ends and repays in full.
- At the last check: repaid in full at or above the barrier; below it, repaid at the worst performer's level.

The rule is public arithmetic on public prices (`contracts/Payoff.sol`). An investor's payment is their encrypted
holding times the public per-unit result, computed under encryption.

## Prices

The same pipeline as the notes.markets BNB build:

1. **Atlas** sets the price: its on-chain feed of each stock token on BNB Chain mainnet (14 tokens: TSLAB, NVDAB,
   AAPLB, MSFTB, AMZNB, GOOGLB, METAB, SPYB, QQQB, COINB, MSTRB, AMDB, PLTRB, NFLXB).
2. **CoinMarketCap must agree:** within 3% while the US market is open, 2% while it is closed. Otherwise the note waits.
3. A stale price, a price outside its bounds, or Atlas rating its own sources critical or split also makes the note wait.

The keeper (`keeper/keeper.ts`) runs every minute on the site's Worker and writes prices to the note. The note page
shows why a note is waiting. The page also shows Atlas's live signed price against the note's lines, and replays any
terms on CoinMarketCap's daily history before you issue.

## Compared with the public BNB build

| Capability | Public build | This build |
| --- | --- | --- |
| Notes on Binance's stock tokens, worst-of baskets | Yes | Yes |
| Coupon line, memory, early redemption, barrier | Yes | Yes |
| Atlas price, CoinMarketCap second source, Atlas quality stop | Yes | Yes |
| Live price on the note page, replay on history | Yes | Yes |
| Issuer collateral in stock tokens with a haircut | Yes | Yes, amounts encrypted, one collateral token (cTSLAB) |
| Holdings transferable | Yes (ERC-20) | Yes, size encrypted |
| Positions, payouts, collateral private | No | Yes |
| Physical delivery of the stock below the barrier | Yes | No (cash; stock only on default) |
| 15-minute median price and postponement in a violent move | Yes | No |
| Collateral sizing from DEX liquidity | Yes | No |
| Workflow builder, email alerts, assistant, cross-chain collateral | Yes | No |

## Addresses (BNB Chain testnet, chain 97)

See `deployments/bsc-testnet.json`. Payments are in Zama's confidential test USDC
(`0xbD875FBC6048461f703691793049Da082CeF9e78`). The collateral token cTSLAB is this project's confidential test
stand-in for a wrapped Tesla stock token; anyone can mint a test amount.

## Run it

Needs Node 22+ and Foundry.

```bash
npm install
npm test                    # payoff rule (Solidity and TypeScript), second-source rule, types
npm run build:contracts
npm run deploy              # deploys the stock token and the notes contract; needs a funded testnet key
npm run e2e                 # one note from issuance to the end on testnet: payoff, collateral, who can read what
npm run keeper -- --dry     # what the keeper would write right now
npm run dev                 # the app
```

Keys are read from files at run time and are never committed or printed.

## Limits

Testnet only, not audited. Amounts are 64-bit with 6 decimals. Encrypted arithmetic cannot revert on a shortfall, so
the contract uses "in full or nothing" and records what is owed. Who holds a note and when they act is public; only
amounts are hidden. The cover check publishes one bit each time it is run. cTSLAB is a test token, not a wrapper of
the real one, which exists on mainnet only.
