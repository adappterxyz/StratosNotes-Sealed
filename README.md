# Sealed notes

Structured notes with a sealed book, on BNB Chain with Zama FHE. Part of [notes.markets](https://notes.markets).

A note's terms and rules are public. How much each investor holds, and what each is paid, stays encrypted on-chain.

| Who | Can read |
|---|---|
| An investor | Their own holding, payments received, anything still owed to them |
| The issuer | Totals only: raised, withdrawn, set aside for payments |
| The auditor (named at issuance) | Every figure of that note |
| Anyone the investor chooses | That investor's current figures (`discloseTo`) |
| Everyone | Terms, dates, who subscribed, which coupons were claimed, the code |

How the rules stay checkable while the amounts stay private:

- Subscriptions are paid to the contract, not the issuer, so the issuer only ever withdraws a total.
- An amount that would pass the note's size limit is refused in full, decided on encrypted values.
- Every payment is made in full or not at all. A payment the pool cannot cover is added to the investor's encrypted
  `owed` figure, which the investor and the auditor can read: a missed payment is provable without publishing sizes.
- The issuer can publish the total raised after subscriptions close. Individual sizes stay sealed.

## Status

BNB Chain testnet only. Not audited. Payments use Zama's confidential test stablecoin (`cUSDCMock`).

- Contract: `contracts/SealedNotes.sol`, address in `deployments/bsc-testnet.json`
- App: `web/` (React, viem, `@zama-fhe/sdk`)

## Run it

Needs Node 22+ and Foundry.

```bash
npm install
npm run build:contracts   # forge build
npm run deploy            # deploys to BSC testnet, writes deployments/bsc-testnet.json
npm run e2e               # one note from issuance to redemption, 18 checks of who can read what
npm run dev               # the app, locally
npm run check:browser     # drives the built app in a headless browser with a test wallet
```

The scripts read test keys from `KEYS_DIR` (one JSON file per role: `deployer`, `investor1`, `investor2`,
`verifier`, `keeper`, each `[{"address": "...", "private_key": "..."}]`). Keys are never written to this repository.
