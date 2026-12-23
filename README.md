# notes.markets, sealed

**Structured notes on Binance's stock tokens, with a sealed book.** BNB Chain testnet, Zama FHE.

Live: https://bnb.notes.markets

A structured note pays a coupon while a stock holds above a line, and passes on the loss if it ends below a barrier.
[notes.markets](https://notes.markets) puts these on-chain. On a public chain that also publishes every investor's
position, every payout and the issuer's collateral. This build keeps those encrypted, and keeps everything a holder
needs to check the note in the open.

It runs the **same cycle as the main product**: the issuer takes the subscriptions, pledges collateral, and funds
each payment before it falls due; a missed payment or a margin call not cured within the grace period is a default.
It is meant to become the private way to issue on notes.markets, so it keeps the main product's terms, milestones and
default rule. What is not carried over yet is listed under "Compared with the main product".

## What is public, what is private

| Public | Private (encrypted on-chain) |
| --- | --- |
| The terms: stock tokens, coupon, barriers, dates, size limit | How much each investor holds |
| Every price the note was checked on, and what each check owes **per unit** | What each investor was paid |
| Who holds the note | The total sold (until the issuer publishes it) |
| Yes/no answers: "is the collateral enough?", "is this payment funded?" | How much cash and stock is in escrow, and how much is due |
| Each milestone: collateral pledged, payment funded, missed, margin call, default | The amounts behind every milestone |
| After a default only: the escrow's cash and stock, and the total owed | Each holder's share of them |
| The code that computes every payment | The size of a transfer between holders |

## Who can read what

| Who | Reads |
| --- | --- |
| An investor | Their own holding and what they have been paid |
| The issuer | Totals only, and only once the book has closed: sold, escrow, due. Never one investor's size |
| The note's auditor (named at issuance) | Every figure of that note |
| The note's alert service, if the issuer named one | Each investor's figures on that note, so payment emails can state the amounts. Not the totals |
| Anyone an investor chooses (`discloseTo`) | That investor's current figures |
| Everyone | The public column above |

A read grant covers one encrypted value. Every change makes a new value, so the contract grants access again each
time, to exactly the list above.

## The cycle

The one notes.markets runs for every note (`docs/NOTE-ECONOMICS.md` in the main repo), on encrypted amounts.

| When | What happens | In the open |
| --- | --- | --- |
| Before the book closes | The issuer sets the terms, including the **settlement lag**, the **grace period** (7 days at most), the **collateral ratio** and the **haircut**, and pledges the stock token into escrow | Terms; that collateral was pledged |
| Book open | Investors subscribe encrypted amounts. A subscription past the size limit is not taken at all | Who subscribed |
| Book closed | Start prices are written. **The subscriptions are the issuer's**, to take at once. The issuer can read the totals from here, not before, so no single subscription can be told from a change in the total | Start prices |
| Margin | Escrow (stock at its haircut, plus cash) must cover the ratio times the amount sold. Anyone can ask. Not enough: a **margin call**; the issuer adds collateral within the grace period, or the note defaults | The yes or no |
| Each check | The public rule fixes what the period owes per unit; the note's encrypted dues grow by that times the units outstanding | Prices, level, coupon per unit |
| Payment date (check + lag) | The issuer must have funded the dues into escrow. Anyone can ask "is it funded?". Funded: holders collect from escrow | The yes or no |
| Grace | Not funded: the payment is **missed**. Funded within the grace period: holders collect | Missed; later, funded |
| Default | Still unfunded after grace (or a margin call not cured). Holders are paid **what they are owed and no more**, pro rata: escrow cash first, then the stock at its market price; the rest goes back to the issuer | The escrow totals and the split |
| After the final payment is funded | The issuer takes the collateral back, with any escrow cash holders have no claim on | Collateral released |

The contract emits the main product's milestone codes (1 collateral pledged, 2 released, 3 funding deposited,
4 margin call, 5 cured, 6 payment made, 7 payment missed, 8 defaulted), so one reader can follow both.

## How the rules are verified without showing the numbers

- **A yes/no on encrypted figures.** "Is the collateral enough?" and "is this payment funded?" are comparisons run on
  the encrypted escrow, sold and due figures. Only the answer is decrypted, by Zama's key service. Anyone can post
  the answer to the contract, which checks the key service's signatures before acting on it, so nobody can post a
  made-up one. A test whose answer is waiting cannot be asked again for ten minutes, so nobody can hold off a default
  by replacing the question.
- **Size limit.** A subscription that would pass the note's limit is not taken at all. The comparison runs on the
  encrypted total.
- **Payments come from escrow.** A holder can collect a payment only after it was found funded, and escrow cash leaves
  only to holders until the final payment is funded.
- **Default, pro rata.** Dividing by an encrypted total is not possible, so on a default the escrow's cash and stock
  and the total owed are made public. The split is then plain arithmetic anyone can check, and each holder's share is
  computed on their encrypted holding.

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
4. **The price written is a median**, not one reading: Atlas's price together with CoinMarketCap's five-minute prices
   over the last 15 minutes. A spike shorter than that does not set a payment.
5. **A violent move postpones the check:** if those readings are more than 5% apart, the check waits, for at most 30
   minutes past its due time, and is then taken regardless.

The keeper (`keeper/keeper.ts`) runs every minute on the site's Worker and writes prices to the note. The note page
shows why a note is waiting. The page also shows Atlas's live signed price against the note's lines, and replays any
terms on CoinMarketCap's daily history before you issue.

## Compared with the main product

| Capability | notes.markets | This build |
| --- | --- | --- |
| Subscriptions go to the issuer; collateral pledged at a ratio and haircut | Yes | Yes, amounts encrypted |
| Payments funded before the payment date; settlement lag and grace period | Yes | Yes; "funded?" answered as a public yes/no |
| Margin calls, cure within grace | Yes | Yes; the test runs when someone asks, not inside each check |
| Default pays holders what they are owed, cash first then collateral at market, rest to the issuer | Yes | Yes; the escrow totals become public at that point |
| Milestone events with the same codes | Yes | Yes |
| Note types | Any workflow the engine runs (Phoenix, fixed coupon, snowball, protected, step-down, fees) | One family: worst-of barrier note with memory coupon and early redemption |
| Checks run by | Chainlink CRE | A keeper with one key (CRE to follow) |
| Underlyings | 141 Chainlink feeds, and Atlas for Binance's stock tokens | Atlas's 14 Binance stock tokens |
| Notes on Binance's stock tokens, worst-of baskets | Yes | Yes |
| Coupon line, memory, early redemption, barrier | Yes | Yes |
| Atlas price, CoinMarketCap second source, Atlas quality stop | Yes | Yes |
| Live price on the note page, replay on history | Yes | Yes |
| Collateral tokens | Any stock token, on any supported chain | One confidential token (cTSLAB), on BNB Chain |
| Holdings transferable | Yes (ERC-20) | Yes, size encrypted; not an ERC-20 |
| Positions, payouts, collateral private | No | Yes |
| Physical delivery of the stock below the barrier | Yes | Yes, for a note on TSLAB alone; shares encrypted |
| 15-minute median price and postponement in a violent move | Yes | Yes |
| Collateral sizing from DEX liquidity | Yes | Guidance in the issue form, not enforced |
| Email alerts | Yes | Yes, with amounts, where the issuer names the alert service |
| A market for the stock token against the stablecoin | Public DEX | Sealed test pool, amounts encrypted |
| Chains | Robinhood Chain, Base, BNB Chain, Solana | BNB Chain testnet |
| Issue wizard, workflow builder, assistant, cross-chain collateral | Yes | No: its own one-page app |

## Delivery in stock, and the sealed pool

A note written on the collateral stock token alone can offer delivery. When it ends below its barrier, an investor
may take the redemption as stock at the final price (holding / start price shares) instead of cash. The shares come
from the note's pledged stock. If that is short, the note buys them with its escrow cash at the **sealed pool**
(`contracts/SealedPool.sol`) and they go straight to the investor.

The pool swaps confidential USDC and cTSLAB at the keeper's price less 0.30%. It is priced by the oracle, not by its
reserves: a reserve-priced pool has to divide by an encrypted reserve, which encrypted arithmetic cannot do. What a
trader puts in, what they get and what the pool holds are all encrypted, and a swap the pool cannot fill in full does
not happen. It is a test pool: its depth is whatever its owner put in.

## Email alerts

An issuer can name the site's alert service on a note. The contract then grants that one address read access to each
investor's figures on that note (not to the totals), and investors who registered an email address are told of each
funded payment, a missed payment, the end of the note, a default and their redemption, with their amounts.

Two halves, kept apart: the alert service (`alerts/run.mjs`) holds the key, so it knows wallets and amounts but never
an email address; the site's Worker holds the email addresses and sends the email, but cannot read an amount. An
investor registers by signing a message with their wallet. Email is not encrypted: an amount in an email is as
private as the mailbox it lands in.

## The cycle service

`keeper/cycle.mjs` asks the yes/no tests when they fall due and posts each answer with its proof; after a default it
posts the escrow totals. It has no special rights: every one of those transactions is open to anyone, and the note
page has a button for each. It needs Zama's SDK, which does not run in the site's Worker, so it runs as a process
beside the alert service.

## Sizing guidance

The issue form reads the real tokens' DEX liquidity and suggests a size limit (5% of the thinnest token's liquidity)
and a ceiling for the collateral haircut (100% less three times TSLAB's 24-hour range, 80% at most). It is guidance,
not enforced by the contract.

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
npm run deploy              # deploys the stock token, the pool, the cycle library and the notes contract; needs a
                            # funded testnet key
node scripts/seed-pool.mjs  # test depth for the pool
npm run e2e                 # three notes through the cycle on testnet: proceeds, margin call and cure, funded
                            # payments, delivery, a missed payment and a default, who can read what. Use a
                            # deployment of its own (DEPLOYMENT_FILE=...): the hosted keeper writes real prices
                            # to the main one.
npm run keeper -- --dry     # what the keeper would write right now
npm run cycle -- --dry      # the tests the cycle service would ask or answer right now
npm run alerts -- --dry     # the emails the alert service would send right now
npm run dev                 # the app
```

Keys are read from files at run time and are never committed or printed.

## Limits

Testnet only, not audited. Amounts are 64-bit with 6 decimals. Who holds a note and when they act is public; only
amounts are hidden. Each margin or funding test publishes one bit, and a default publishes the escrow totals. The
margin test runs when someone asks for it, so a note nobody watches is not tested. On a default, shares are rounded
down to 0.01% of what a holder is owed; the remainder goes back to the issuer. The notes contract is at the chain's
size limit, so part of its logic is a linked library. cTSLAB is a test token, not a wrapper of the real one, which
exists on mainnet only. The pool's depth is test depth. The cycle and alert services are processes that have to be
running; the alert service is one more key that can read investors' figures on the notes that name it.
