// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Payoff} from "./Payoff.sol";
import {IConfidentialToken, IStockPool, Terms, Progress, Sealed, Checks, DefaultPay, Holding, SealedLib, NotIssuer, NotReporter, BadTerms, BadPrices, SubscriptionClosed, SubscriptionOpen, NotOperator, NothingDue, NotEnded, Ended, NoHolding, AlreadyRedeemed, CollectCouponsFirst, NoStockCollateral, TooEarly, NoStockDelivery, NotFunded, Defaulted, NotDefaulted} from "./SealedTypes.sol";
import {SealedCycle} from "./SealedCycle.sol";

/**
 * Sealed-book structured notes on stock tokens.
 *
 * PUBLIC, for anyone to check: each note's terms (the stock tokens it is written on, coupon, barriers, dates, size
 * limit), every price it was checked on, what each check paid per unit, who subscribed, and the code that computes
 * every payment.
 *
 * PRIVATE, kept encrypted on-chain (Zama FHE): how much each investor holds, how much each was paid, the total
 * raised, and how much cash and stock the issuer has locked as collateral.
 *
 * WHO CAN READ WHAT:
 *   - an investor: their own holding, payments received and any amount still owed to them;
 *   - the issuer: the totals only, and only once the book has closed, so no single subscription can be told
 *     from a change in the total;
 *   - the note's auditor, named at issuance: everything above, for that note;
 *   - the note's alert service, if the issuer named one: each investor's figures, to email them their payments;
 *   - anyone an investor chooses to show their own figures to (discloseTo);
 *   - everyone: the yes/no answers "is the collateral enough?" and "is this payment funded?".
 *
 * THE CYCLE is the one notes.markets runs for every note (docs/NOTE-ECONOMICS.md of the main product):
 *   - Subscriptions are the issuer's money: the issuer takes them once the book has closed.
 *   - What keeps the promise is collateral the issuer pledges into the note's escrow: the confidential stock token,
 *     counted at its latest price less a public haircut, plus any cash in escrow. It must cover a public ratio of
 *     the amount sold. Anyone can ask for that test (checkMargin); a failed one opens a margin call, and one still
 *     failing after the grace period is a default.
 *   - Each check fixes what the period owes per unit. The issuer funds it into escrow before the payment date
 *     (the check plus the settlement lag). Anyone can then ask "is it funded?" (checkFunded). Funded: holders
 *     collect from escrow. Not funded: the payment is missed and the grace period runs; still unfunded after it,
 *     the note defaults.
 *   - On a default the holders are paid what they are owed and no more, pro rata: escrow cash first, then the
 *     stock at its market price; the rest goes back to the issuer. Only then do the escrow totals become public.
 *   - After the final payment is funded the issuer takes the collateral back.
 * The yes/no answers are computed on the encrypted figures. Only the answer is decrypted, by Zama's key service,
 * and the contract checks that service's signatures before it acts on it.
 *
 * DELIVERY IN STOCK. A note written on the collateral stock token alone may offer delivery: when it ends below its
 * barrier, an investor can take the redemption as stock at the final price (holding / start price shares) instead
 * of cash. The shares come from the note's locked stock; if that is short, the note buys them from the pool with
 * its cash. Either way the amounts stay encrypted.
 */
contract SealedNotes is ZamaBscConfig {
    uint256 private constant ONE = 10_000;

    /// The only address that may write prices (the keeper: Atlas price, confirmed by CoinMarketCap).
    address public immutable reporter;
    /// The confidential stock token accepted as collateral, and the price feed that values it.
    IConfidentialToken public immutable stockToken;
    uint32 public immutable stockFeed;
    /// The stock token's market: where its price is written, and where a note buys stock it has to deliver.
    IStockPool public immutable pool;

    Terms[] private _terms;
    Progress[] private _progress;
    Sealed[] private _sealed;
    mapping(uint256 => mapping(address => Holding)) private _holdings;
    mapping(uint256 => address[]) private _investors;
    mapping(uint256 => Checks) private _checks;
    mapping(uint256 => DefaultPay) private _defaults;

    event Issued(uint256 indexed id, address indexed issuer, address indexed auditor);
    event Subscribed(uint256 indexed id, address indexed investor);
    event StartPrices(uint256 indexed id, uint64[] prices);
    event Checked(uint256 indexed id, uint8 indexed check, uint64[] prices, uint32 level, uint32 couponBps, bool ended);
    /// The business events of the main product, with its codes: 1 collateral pledged, 2 collateral released,
    /// 3 funding deposited, 4 margin call, 5 margin call cured, 6 payment made, 7 payment missed, 8 defaulted.
    event Milestone(uint256 indexed id, uint8 indexed code, uint8 check, address actor);
    event ProceedsTaken(uint256 indexed id);
    event FundedAsked(uint256 indexed id, uint8 upToCheck);
    event MarginAsked(uint256 indexed id);
    event DefaultSettled(uint256 indexed id, uint16 cashBps, uint16 stockBps, uint64 cents);
    event CouponsClaimed(uint256 indexed id, address indexed investor, uint8 upToCheck);
    event Redeemed(uint256 indexed id, address indexed investor);
    event OwedSettled(uint256 indexed id, address indexed investor);
    event UnitsTransferred(uint256 indexed id, address indexed from, address indexed to);
    event Disclosed(uint256 indexed id, address indexed investor, address indexed viewer);
    event TotalRevealed(uint256 indexed id);

    modifier onlyIssuer(uint256 id) {
        if (msg.sender != _progress[id].issuer) revert NotIssuer();
        _;
    }

    modifier onlyReporter() {
        if (msg.sender != reporter) revert NotReporter();
        _;
    }

    constructor(address reporter_, IConfidentialToken stockToken_, uint32 stockFeed_, IStockPool pool_) {
        reporter = reporter_;
        stockToken = stockToken_;
        stockFeed = stockFeed_;
        pool = pool_;
    }

    // ---------------------------------------------------------------- issue

    function issue(Terms calldata t) external returns (uint256 id) {
        uint256 maxCoupons = uint256(t.couponBps) * t.periods;
        if (
            address(t.token) == address(0) ||
            t.cap == 0 ||
            t.feeds.length == 0 ||
            t.feeds.length > 3 ||
            t.couponBps == 0 ||
            t.couponBarrierBps == 0 ||
            t.knockInBps > ONE ||
            t.periods == 0 ||
            t.periodSeconds == 0 ||
            t.subscribeUntil <= block.timestamp ||
            t.stockHaircutBps > ONE ||
            t.grace > 7 days ||
            // a payment's deadline must fall before the next check
            uint256(t.settlementLag) + t.grace >= t.periodSeconds ||
            uint256(t.cap) * t.collateralRatioBps > type(uint64).max ||
            // delivery in stock: only for a note on the stock token alone, paid in the pool's stablecoin
            (t.stockDelivery && (t.feeds.length != 1 || t.feeds[0] != stockFeed || t.token != pool.cash())) ||
            // a payment is units x (at most 100% + all coupons), and x 100 when it is worked out in stock: both must
            // fit 64 bits
            uint256(t.cap) * (ONE + maxCoupons) * 100 > type(uint64).max
        ) revert BadTerms();

        id = _terms.length;
        _terms.push(t);
        Progress storage p = _progress.push();
        p.issuer = msg.sender;
        p.cumCouponBps.push(0);
        Sealed storage s = _sealed.push();
        s.raised = SealedLib.zero();
        s.proceeds = s.raised;
        s.cash = s.raised;
        s.outstanding = s.raised;
        s.due = s.raised;
        s.stock = s.raised;
        _total(id, s.raised);
        // The pool takes the note's cash only inside buyFor, for an amount this contract names.
        if (t.stockDelivery) t.token.setOperator(address(pool), type(uint48).max);
        emit Issued(id, msg.sender, t.auditor);
    }

    // ------------------------------------------------------------ subscribe

    /// Subscribe an encrypted amount. The investor must first make this contract an operator on the token.
    /// An amount that would take the note past its size limit is not taken at all.
    function subscribe(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        Terms storage t = _terms[id];
        Sealed storage s = _sealed[id];
        if (block.timestamp >= t.subscribeUntil) revert SubscriptionClosed();
        if (!t.token.isOperator(msg.sender, address(this))) revert NotOperator();

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 accepted = FHE.select(FHE.le(FHE.add(s.raised, amount), t.cap), amount, SealedLib.zero());
        FHE.allowTransient(accepted, address(t.token));
        // What actually moved: zero if the investor's balance was short.
        euint64 moved = t.token.confidentialTransferFrom(msg.sender, address(this), accepted);

        Holding storage h = _open(id, msg.sender);
        h.units = FHE.add(h.units, moved);
        _mine(id, h.units, msg.sender);

        // The issuer reads these only once the book has closed (see report).
        s.raised = _book(id, FHE.add(s.raised, moved));
        s.proceeds = _book(id, FHE.add(s.proceeds, moved));
        s.outstanding = _book(id, FHE.add(s.outstanding, moved));
        emit Subscribed(id, msg.sender);
    }

    // --------------------------------------------------------------- prices

    /**
     * The keeper writes the prices of the note's stock tokens (6 decimals), in the order of the note's feeds.
     * The first report after subscriptions close sets the start prices; each later one is the next check, accepted
     * only once that check's time has come. The result per unit is public; nobody's amount is touched here.
     */
    function report(uint256 id, uint64[] calldata prices) external onlyReporter {
        Terms storage t = _terms[id];
        Progress storage p = _progress[id];
        if (p.ended || p.defaulted) revert Ended();
        if (prices.length != t.feeds.length) revert BadPrices();
        for (uint256 i = 0; i < prices.length; i++) if (prices[i] == 0) revert BadPrices();
        if (block.timestamp < t.subscribeUntil) revert TooEarly();

        if (p.strikes.length == 0) {
            p.strikes = prices;
            Sealed storage b = _sealed[id];
            _total(id, b.raised);
            _total(id, b.proceeds);
            _total(id, b.outstanding);
            emit StartPrices(id, prices);
            return;
        }

        uint8 k = uint8(p.levels.length) + 1;
        if (block.timestamp < uint256(t.subscribeUntil) + uint256(k) * t.periodSeconds) revert TooEarly();
        uint32 level = Payoff.worstLevel(p.strikes, prices);
        (uint32 coupon, uint8 missed, bool ended, uint16 redemptionBps) = Payoff.observe(_rule(t), k, p.missed, level);
        p.levels.push(level);
        p.cumCouponBps.push(p.cumCouponBps[k - 1] + coupon);
        p.missed = missed;
        if (ended) {
            p.ended = true;
            p.redemptionBps = redemptionBps;
            p.endedAt = uint48(block.timestamp);
            p.finalPrice = prices[0];
        }
        // What this check owes every unit still outstanding is added to the note's dues.
        uint64 owes = coupon + (ended ? redemptionBps : 0);
        if (owes > 0) {
            Sealed storage s = _sealed[id];
            s.due = _total(id, FHE.add(s.due, SealedLib.scale(s.outstanding, owes, uint64(ONE))));
        }
        emit Checked(id, k, prices, level, coupon, ended);
    }

    // --------------------------------------------------------------- issuer

    /// The issuer takes the subscriptions, once the book has closed.
    function withdrawProceeds(uint256 id) external onlyIssuer(id) {
        SealedCycle.withdrawProceeds(id, _terms[id], _progress[id], _sealed[id]);
    }

    /// The issuer puts cash into escrow: to fund a payment before it falls due, or as cash collateral. It leaves
    /// escrow only to holders, or back to the issuer when the note is over.
    function addCash(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyIssuer(id) {
        Terms storage t = _terms[id];
        Sealed storage s = _sealed[id];
        if (_progress[id].defaulted) revert Defaulted();
        euint64 moved = _pull(t.token, encryptedAmount, inputProof);
        s.cash = _total(id, FHE.add(s.cash, moved));
        emit Milestone(id, 3, uint8(_progress[id].levels.length), msg.sender);
    }

    /// The issuer pledges stock tokens into escrow as collateral.
    function pledgeStock(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyIssuer(id) {
        Sealed storage s = _sealed[id];
        if (_progress[id].defaulted) revert Defaulted();
        if (_terms[id].stockHaircutBps == 0) revert NoStockCollateral();
        euint64 moved = _pull(stockToken, encryptedAmount, inputProof);
        s.stock = _total(id, FHE.add(s.stock, moved));
        emit Milestone(id, 1, uint8(_progress[id].levels.length), msg.sender);
    }

    /// After the final payment is funded: the collateral, and any escrow cash above what holders have still to
    /// collect, go back to the issuer.
    function release(uint256 id) external onlyIssuer(id) {
        SealedCycle.release(id, _terms[id], _progress[id], _sealed[id], stockToken);
    }

    /// The issuer may publish the total raised once subscriptions have closed. Individual sizes stay private.
    function revealTotal(uint256 id) external onlyIssuer(id) {
        if (block.timestamp < _terms[id].subscribeUntil) revert SubscriptionOpen();
        FHE.makePubliclyDecryptable(_sealed[id].raised);
        _progress[id].totalRevealed = true;
        emit TotalRevealed(id);
    }

    // ------------------------------------------------- margin, funding, default
    // The logic is in SealedCycle (a linked library: this contract would otherwise pass the size limit).

    /// Anyone may ask, while the note runs: does the escrow (stock at its haircut, plus cash) cover the required
    /// share of the amount sold? The test runs on the encrypted figures; only its yes/no is decrypted.
    function checkMargin(uint256 id) external {
        SealedCycle.checkMargin(id, _terms[id], _progress[id], _sealed[id], _checks[id], pool.price());
    }

    /// The answer to checkMargin, with the key service's proof. Not enough: a margin call opens, and a test still
    /// failing after the grace period is a default. Enough again: the call is cured.
    function confirmMargin(uint256 id, bool enough, bytes calldata proof) external {
        SealedCycle.confirmMargin(id, _terms[id], _progress[id], _sealed[id], _checks[id], enough, proof);
    }

    /// Anyone may ask, from a payment date on: does the escrow cash cover everything the checks so far have fixed?
    function checkFunded(uint256 id) external {
        SealedCycle.checkFunded(id, _terms[id], _progress[id], _sealed[id], _checks[id]);
    }

    /// The answer to checkFunded, with the key service's proof. Funded: holders may collect. Not funded: the
    /// payment is missed; a test still failing after the grace period is a default.
    function confirmFunded(uint256 id, bool funded, bytes calldata proof) external {
        SealedCycle.confirmFunded(id, _terms[id], _progress[id], _sealed[id], _checks[id], funded, proof);
    }

    /// After a default: the escrow's cash and stock and the total owed, with the key service's proof. Fixes how
    /// every holder is paid: cash first, then stock at its market price (no haircut), never more than owed; the
    /// rest is the issuer's.
    function settleDefault(uint256 id, uint64 cash, uint64 stock, uint64 owed, bytes calldata proof) external {
        SealedCycle.settleDefault(id, _progress[id], _sealed[id], _checks[id], _defaults[id], cash, stock, owed, proof, pool.price());
    }

    /// A holder of a defaulted note takes their share: what they are owed, split as settleDefault fixed.
    function claimDefault(uint256 id) external {
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        SealedCycle.claimDefault(id, _terms[id], _progress[id], _sealed[id], _defaults[id], h, stockToken);
    }

    /// After a default is settled: the issuer takes back what the holders are not owed.
    function reclaim(uint256 id) external onlyIssuer(id) {
        SealedCycle.reclaim(id, _terms[id], _progress[id], _sealed[id], _defaults[id], stockToken);
    }

    // ------------------------------------------------------------- investor

    /// Collect every coupon whose payment was found funded since the investor last collected: holding x the public
    /// coupons per unit, from escrow.
    function claimCoupons(uint256 id) external {
        Progress storage p = _progress[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        if (h.redeemed) revert AlreadyRedeemed();
        if (p.defaulted) revert Defaulted();
        uint8 done = p.paidThrough;
        uint32 bps = p.cumCouponBps[done] - p.cumCouponBps[h.claimedObs];
        if (bps == 0) revert NothingDue();
        h.claimedObs = done;
        _pay(id, h, SealedLib.scale(h.units, uint64(bps), uint64(ONE)));
        emit CouponsClaimed(id, msg.sender, done);
    }

    /// After the note has ended (early or at maturity) and its final payment was found funded: any coupons not yet collected plus the redemption amount,
    /// which is the holding in full or, below the barrier, the holding x the worst performer's level.
    function redeem(uint256 id) external {
        _redeem(id, false);
    }

    /// The same, with the redemption taken as stock at the final price (holding / start price shares). Offered by
    /// notes with delivery, when they end below the barrier. Coupons not yet collected are still paid in cash.
    function redeemInStock(uint256 id) external {
        if (!_terms[id].stockDelivery || _progress[id].redemptionBps >= ONE) revert NoStockDelivery();
        _redeem(id, true);
    }

    function _redeem(uint256 id, bool inStock) private {
        Progress storage p = _progress[id];
        Sealed storage s = _sealed[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        if (!p.ended) revert NotEnded();
        if (p.defaulted) revert Defaulted();
        if (h.redeemed) revert AlreadyRedeemed();
        uint8 done = uint8(p.levels.length);
        if (p.paidThrough != done) revert NotFunded();
        uint32 couponBps = p.cumCouponBps[done] - p.cumCouponBps[h.claimedObs];
        h.claimedObs = done;
        h.redeemed = true;

        euint64 units = h.units;
        s.outstanding = _total(id, FHE.sub(s.outstanding, units));
        h.units = SealedLib.zero();
        _mine(id, h.units, msg.sender);
        if (!inStock) {
            _pay(id, h, SealedLib.scale(units, uint64(couponBps + p.redemptionBps), uint64(ONE)));
        } else {
            if (couponBps > 0) _pay(id, h, SealedLib.scale(units, uint64(couponBps), uint64(ONE)));
            SealedCycle.deliver(_terms[id], p, s, h, units, stockToken, pool);
        }
        emit Redeemed(id, msg.sender);
    }

    /// Collect in cash a delivery in stock that could not be made. In full or not at all.
    function settleOwed(uint256 id) external {
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        SealedCycle.settleOwed(id, _terms[id], _progress[id], _sealed[id], h);
    }

    /// Move part of a holding to another address; the size stays encrypted. Both sides must have collected the
    /// coupons paid so far, so the units carry the same history. More than the sender holds moves nothing.
    function transferUnits(uint256 id, address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        Holding storage from = _holdings[id][msg.sender];
        if (!from.subscribed) revert NoHolding();
        if (from.redeemed) revert AlreadyRedeemed();
        if (to == address(0) || to == msg.sender) revert BadTerms();
        if (_progress[id].defaulted) revert Defaulted();
        uint8 done = _progress[id].paidThrough;
        if (_progress[id].cumCouponBps[done] != _progress[id].cumCouponBps[from.claimedObs]) revert CollectCouponsFirst();

        Holding storage dest = _holdings[id][to];
        if (dest.subscribed) {
            if (dest.redeemed) revert AlreadyRedeemed();
            if (_progress[id].cumCouponBps[done] != _progress[id].cumCouponBps[dest.claimedObs]) revert CollectCouponsFirst();
        } else {
            dest = _open(id, to);
        }
        from.claimedObs = done;
        dest.claimedObs = done;

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 moved = FHE.select(FHE.le(amount, from.units), amount, SealedLib.zero());
        from.units = _mine(id, FHE.sub(from.units, moved), msg.sender);
        dest.units = _mine(id, FHE.add(dest.units, moved), to);
        emit UnitsTransferred(id, msg.sender, to);
    }

    /// An investor shows their own current figures for a note to someone else (a lender, a tax adviser…).
    /// It covers the figures as they stand now; later changes need a new call.
    function discloseTo(uint256 id, address viewer) external {
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        FHE.allow(h.units, viewer);
        FHE.allow(h.received, viewer);
        FHE.allow(h.owed, viewer);
        FHE.allow(h.stockReceived, viewer);
        emit Disclosed(id, msg.sender, viewer);
    }

    // ---------------------------------------------------------------- views

    function noteCount() external view returns (uint256) {
        return _terms.length;
    }

    function terms(uint256 id) external view returns (Terms memory) {
        return _terms[id];
    }

    function progress(uint256 id) external view returns (Progress memory) {
        return _progress[id];
    }

    /// Encrypted totals: readable by the auditor, and by the issuer once the book has closed (`raised` by anyone
    /// once revealed; cash and stock by anyone after a default).
    function totals(uint256 id) external view returns (Sealed memory) {
        return _sealed[id];
    }

    /// Encrypted figures of one investor: readable by that investor, the auditor, the alert service and anyone they
    /// disclosed to.
    function holdingOf(uint256 id, address investor) external view returns (Holding memory) {
        return _holdings[id][investor];
    }

    /// Who holds or held a note (public; the amounts are not).
    function investorsOf(uint256 id) external view returns (address[] memory) {
        return _investors[id];
    }

    /// The yes/no tests waiting for an answer (each readable by anyone), and the total owed after a default.
    function checks(uint256 id) external view returns (Checks memory) {
        return _checks[id];
    }

    function defaultPay(uint256 id) external view returns (DefaultPay memory) {
        return _defaults[id];
    }

    /// When the payment of check `k` falls due: the check plus the settlement lag.
    function paymentTime(uint256 id, uint8 k) external view returns (uint256) {
        return SealedLib.paymentTime(_terms[id], k);
    }

    /// When check `k` (1 = first) falls due.
    function checkTime(uint256 id, uint8 k) external view returns (uint256) {
        return uint256(_terms[id].subscribeUntil) + uint256(k) * _terms[id].periodSeconds;
    }

    // ------------------------------------------------------------- internal

    function _rule(Terms storage t) private view returns (Payoff.Rule memory) {
        return
            Payoff.Rule(
                t.couponBps,
                t.couponBarrierBps,
                t.autocallBps,
                t.autocallFrom,
                t.knockInBps,
                t.memoryCoupon,
                t.periods
            );
    }

    function _open(uint256 id, address investor) private returns (Holding storage h) {
        h = _holdings[id][investor];
        if (h.subscribed) return h;
        h.subscribed = true;
        h.units = SealedLib.zero();
        h.received = _mine(id, SealedLib.zero(), investor);
        h.owed = _mine(id, SealedLib.zero(), investor);
        h.stockReceived = _mine(id, SealedLib.zero(), investor);
        _progress[id].subscribers += 1;
        _investors[id].push(investor);
    }

    /// Pay `due` to the caller from escrow, in full or not at all. Escrow was found to cover every due before this
    /// could be called, so "not at all" is a guard, not an expected outcome.
    function _pay(uint256 id, Holding storage h, euint64 due) private {
        Sealed storage s = _sealed[id];
        euint64 paid = SealedLib.send(_terms[id].token, msg.sender, FHE.select(FHE.le(due, s.cash), due, SealedLib.zero()));
        s.cash = _total(id, FHE.sub(s.cash, paid));
        s.due = _total(id, FHE.sub(s.due, paid));
        h.received = _mine(id, FHE.add(h.received, paid), msg.sender);
        h.owed = _mine(id, FHE.add(h.owed, FHE.sub(due, paid)), msg.sender);
    }

    /// Take an encrypted amount of a token from the caller, who must have made this contract an operator.
    function _pull(IConfidentialToken token, externalEuint64 encryptedAmount, bytes calldata inputProof) private returns (euint64) {
        if (!token.isOperator(msg.sender, address(this))) revert NotOperator();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(token));
        return token.confidentialTransferFrom(msg.sender, address(this), amount);
    }

    // An encrypted value is a new value after every change, so read access is granted again each time.

    function _total(uint256 id, euint64 v) private returns (euint64) {
        return SealedLib.total(v, _terms[id], _progress[id]);
    }

    function _book(uint256 id, euint64 v) private returns (euint64) {
        return SealedLib.book(v, _terms[id]);
    }

    function _mine(uint256 id, euint64 v, address investor) private returns (euint64) {
        return SealedLib.mine(v, _terms[id], investor);
    }
}
