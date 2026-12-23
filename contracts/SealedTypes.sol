// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";

/// The part of an ERC-7984 confidential token this contract uses.
interface IConfidentialToken {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred);
    function isOperator(address holder, address spender) external view returns (bool);
    function setOperator(address operator, uint48 until) external;
}

/// The stock token's market (SealedPool): its price, and a swap of the stablecoin for the stock token.
interface IStockPool {
    function cash() external view returns (IConfidentialToken);
    function price() external view returns (uint64);
    function priceAt() external view returns (uint48);
    function buyFor(address to, euint64 cashIn) external returns (euint64 spent, euint64 bought);
}

/// The public terms of a note, fixed at issuance.
struct Terms {
    IConfidentialToken token; // the confidential stablecoin the note is paid in
    address auditor; // may be address(0): no auditor
    uint64 cap; // most the note may raise, token units
    uint32[] feeds; // 1 to 3 price feed numbers (Atlas): the stock tokens the note is written on
    uint16 couponBps;
    uint16 couponBarrierBps;
    uint16 autocallBps;
    uint8 autocallFrom;
    uint16 knockInBps;
    bool memoryCoupon;
    uint8 periods;
    uint48 subscribeUntil; // subscriptions close; start prices are taken
    uint32 periodSeconds; // time between checks
    uint16 stockHaircutBps; // share of pledged stock's value that counts as cover; 0 = cash collateral only
    uint16 collateralRatioBps; // escrow must cover this share of the amount sold; 0 = no requirement
    uint32 settlementLag; // seconds from a check to its payment date
    uint32 grace; // seconds the issuer has to cure a missed payment or a margin call (at most 7 days)
    address notifier; // may be address(0): the alert service allowed to read each investor's figures
    bool stockDelivery; // below the barrier, investors may take the redemption in the stock token
}

/// The public state of a note.
struct Progress {
    address issuer;
    uint32 subscribers;
    uint64[] strikes; // start prices, 6 decimals; empty until taken
    uint32[] levels; // worst performer's level at each check done
    uint32[] cumCouponBps; // coupons per unit paid up to each check; [0] = 0
    uint8 missed; // coupons missed and not yet made up (memory)
    bool ended;
    uint16 redemptionBps; // what each unit is redeemed at, once ended
    uint48 endedAt;
    bool totalRevealed;
    uint64 finalPrice; // the stock token's price at the last check, for delivery in stock
    uint8 paidThrough; // checks whose payment was found funded: holders may collect up to here
    uint8 missedCheck; // the latest check whose payment was found unfunded on its payment date
    uint48 marginCallAt; // when the open margin call was found; 0 = none
    bool defaulted;
    bool released; // collateral back with the issuer
}

struct Sealed {
    euint64 raised; // sold
    euint64 proceeds; // subscriptions the issuer has not taken yet
    euint64 cash; // escrow: what the issuer funded for payments, or added as cash collateral
    euint64 outstanding; // units not yet redeemed
    euint64 due; // fixed by the checks so far and not yet collected
    euint64 stock; // escrow: stock token pledged as collateral
}

/// The yes/no tests waiting for their public answer, and the total owed once a note has defaulted.
struct Checks {
    ebool funded;
    uint8 fundedObs; // the checks covered by `funded`
    uint48 fundedAt;
    ebool margin;
    uint48 marginAt;
    euint64 owed;
}

/// How a defaulted note pays, public once settled: per unit of what a holder is owed.
struct DefaultPay {
    bool settled;
    uint16 cashBps; // share paid in cash
    uint16 stockBps; // share paid in stock, at `cents`
    uint64 cents; // the stock token's price used, in cents
    uint64 leftCash; // back to the issuer
    uint64 leftStock;
}

struct Holding {
    euint64 units;
    euint64 received; // cash paid so far
    euint64 owed; // a delivery in stock that could not be made, still due in cash
    euint64 stockReceived; // stock delivered, or taken on a default
    uint8 claimedObs; // coupons collected up to this check
    bool subscribed;
    bool redeemed;
}

error NotIssuer();
error NotReporter();
error BadTerms();
error BadPrices();
error SubscriptionClosed();
error SubscriptionOpen();
error NotOperator();
error NothingDue();
error NotEnded();
error Ended();
error NoHolding();
error AlreadyRedeemed();
error CollectCouponsFirst();
error NoStockCollateral();
error TooEarly();
error NoStockDelivery();
error NotFunded();
error Defaulted();
error NotDefaulted();
error AnswerPending();


/// What SealedNotes and its cycle library both use.
library SealedLib {
    uint256 internal constant ONE = 10_000; // 100%, in 1/100 of a percent

    function zero() internal returns (euint64) {
        return FHE.asEuint64(0);
    }

    /// x * mul / div, on an encrypted x.
    function scale(euint64 x, uint256 mul, uint256 div) internal returns (euint64) {
        return FHE.div(FHE.mul(x, uint64(mul)), uint64(div));
    }

    /// Send `amount` of a token this contract holds; returns what moved.
    function send(IConfidentialToken token, address to, euint64 amount) internal returns (euint64) {
        FHE.allowTransient(amount, address(token));
        return token.confidentialTransfer(to, amount);
    }

    // An encrypted value is a new value after every change, so read access is granted again each time.

    /// A total while the book is open: for the auditor only.
    function book(euint64 v, Terms storage t) internal returns (euint64) {
        FHE.allowThis(v);
        if (t.auditor != address(0)) FHE.allow(v, t.auditor);
        return v;
    }

    /// A note total: for the issuer and the auditor.
    function total(euint64 v, Terms storage t, Progress storage p) internal returns (euint64) {
        FHE.allow(v, p.issuer);
        return book(v, t);
    }

    /// One investor's figure: for that investor, the auditor and the note's alert service.
    function mine(euint64 v, Terms storage t, address investor) internal returns (euint64) {
        FHE.allowThis(v);
        FHE.allow(v, investor);
        if (t.auditor != address(0)) FHE.allow(v, t.auditor);
        if (t.notifier != address(0)) FHE.allow(v, t.notifier);
        return v;
    }

    /// Pledged stock counted as cover, in the note's currency: tokens x price x haircut.
    function stockValue(euint64 stock, uint64 price, uint16 haircutBps) internal returns (euint64) {
        uint64 centsCounted = uint64((uint256(price / 10_000) * haircutBps) / ONE);
        if (centsCounted == 0) return zero();
        return scale(stock, centsCounted, 100);
    }

    /// When the payment of check `k` falls due: the check plus the settlement lag.
    function paymentTime(Terms storage t, uint8 k) internal view returns (uint256) {
        return uint256(t.subscribeUntil) + uint256(k) * t.periodSeconds + t.settlementLag;
    }
}
