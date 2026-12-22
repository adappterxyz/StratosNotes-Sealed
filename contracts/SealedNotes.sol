// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Payoff} from "./Payoff.sol";

/// The part of an ERC-7984 confidential token this contract uses.
interface IConfidentialToken {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred);
    function isOperator(address holder, address spender) external view returns (bool);
}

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
 *   - the issuer: the totals only (raised, cash, collateral, total owed), never one investor's size;
 *   - the note's auditor, named at issuance: everything above, for that note;
 *   - anyone an investor chooses to show their own figures to (discloseTo);
 *   - everyone: one yes/no answer, "is this note fully covered?", computed on the encrypted figures (checkCover).
 *
 * COLLATERAL. Subscriptions are held by the note, not sent to the issuer. The issuer may lock a confidential stock
 * token as collateral, counted at its latest price less a public haircut. The issuer can take cash out (or take
 * stock back) only while cash + counted stock still covers what investors are due; the contract checks that on the
 * encrypted figures and moves nothing if it would not hold.
 *
 * PAYMENTS are "in full or nothing": if the note's cash cannot cover one, nothing moves and the amount is added to
 * the investor's encrypted `owed` figure. After the note has ended, an investor still owed money can take locked
 * stock for it at the latest price.
 */
contract SealedNotes is ZamaBscConfig {
    uint256 private constant ONE = 10_000;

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
        uint48 coverCheckedAt;
    }

    struct Sealed {
        euint64 raised;
        euint64 cash; // held by the note: subscriptions and whatever the issuer added
        euint64 outstanding; // units not yet redeemed
        euint64 owedTotal; // due to investors and not paid
        euint64 stock; // stock token locked as collateral
        euint64 withdrawn; // cash the issuer has taken
        ebool covered; // result of the last cover check (public once checked)
    }

    struct Holding {
        euint64 units;
        euint64 received; // cash paid so far
        euint64 owed; // due but not paid, because the note's cash was short
        euint64 stockReceived; // collateral stock taken for owed amounts
        uint8 claimedObs; // coupons collected up to this check
        bool subscribed;
        bool redeemed;
    }

    /// The only address that may write prices (the keeper: Atlas price, confirmed by CoinMarketCap).
    address public immutable reporter;
    /// The confidential stock token accepted as collateral, and the price feed that values it.
    IConfidentialToken public immutable stockToken;
    uint32 public immutable stockFeed;
    uint64 public stockPrice; // 6 decimals
    uint48 public stockPriceAt;

    Terms[] private _terms;
    Progress[] private _progress;
    Sealed[] private _sealed;
    mapping(uint256 => mapping(address => Holding)) private _holdings;
    mapping(uint256 => address[]) private _investors;

    event Issued(uint256 indexed id, address indexed issuer, address indexed auditor);
    event Subscribed(uint256 indexed id, address indexed investor);
    event StartPrices(uint256 indexed id, uint64[] prices);
    event Checked(uint256 indexed id, uint8 indexed check, uint64[] prices, uint32 level, uint32 couponBps, bool ended);
    event StockPrice(uint64 price);
    event CashAdded(uint256 indexed id);
    event StockPledged(uint256 indexed id);
    event CashWithdrawn(uint256 indexed id);
    event StockReleased(uint256 indexed id);
    event CoverChecked(uint256 indexed id);
    event CouponsClaimed(uint256 indexed id, address indexed investor, uint8 upToCheck);
    event Redeemed(uint256 indexed id, address indexed investor);
    event OwedSettled(uint256 indexed id, address indexed investor);
    event StockTaken(uint256 indexed id, address indexed investor);
    event UnitsTransferred(uint256 indexed id, address indexed from, address indexed to);
    event Disclosed(uint256 indexed id, address indexed investor, address indexed viewer);
    event TotalRevealed(uint256 indexed id);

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

    modifier onlyIssuer(uint256 id) {
        if (msg.sender != _progress[id].issuer) revert NotIssuer();
        _;
    }

    modifier onlyReporter() {
        if (msg.sender != reporter) revert NotReporter();
        _;
    }

    constructor(address reporter_, IConfidentialToken stockToken_, uint32 stockFeed_) {
        reporter = reporter_;
        stockToken = stockToken_;
        stockFeed = stockFeed_;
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
            // every payment is units x (at most 100% + all coupons): it must fit 64 bits
            uint256(t.cap) * (ONE + maxCoupons) > type(uint64).max
        ) revert BadTerms();

        id = _terms.length;
        _terms.push(t);
        Progress storage p = _progress.push();
        p.issuer = msg.sender;
        p.cumCouponBps.push(0);
        Sealed storage s = _sealed.push();
        s.raised = FHE.asEuint64(0);
        s.cash = s.raised;
        s.outstanding = s.raised;
        s.owedTotal = s.raised;
        s.stock = s.raised;
        s.withdrawn = s.raised;
        _total(id, s.raised);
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
        euint64 accepted = FHE.select(FHE.le(FHE.add(s.raised, amount), t.cap), amount, FHE.asEuint64(0));
        FHE.allowTransient(accepted, address(t.token));
        // What actually moved: zero if the investor's balance was short.
        euint64 moved = t.token.confidentialTransferFrom(msg.sender, address(this), accepted);

        Holding storage h = _open(id, msg.sender);
        h.units = FHE.add(h.units, moved);
        _mine(id, h.units, msg.sender);

        s.raised = _total(id, FHE.add(s.raised, moved));
        s.cash = _total(id, FHE.add(s.cash, moved));
        s.outstanding = _total(id, FHE.add(s.outstanding, moved));
        if (_progress[id].totalRevealed) FHE.makePubliclyDecryptable(s.raised);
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
        if (p.ended) revert Ended();
        if (prices.length != t.feeds.length) revert BadPrices();
        for (uint256 i = 0; i < prices.length; i++) if (prices[i] == 0) revert BadPrices();
        if (block.timestamp < t.subscribeUntil) revert TooEarly();

        if (p.strikes.length == 0) {
            p.strikes = prices;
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
        }
        emit Checked(id, k, prices, level, coupon, ended);
    }

    /// The keeper writes the collateral stock token's price (6 decimals).
    function reportStockPrice(uint64 price) external onlyReporter {
        if (price == 0) revert BadPrices();
        stockPrice = price;
        stockPriceAt = uint48(block.timestamp);
        emit StockPrice(price);
    }

    // --------------------------------------------------------------- issuer

    /// The issuer adds cash to the note (for coupons, or as cash collateral).
    function addCash(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyIssuer(id) {
        Terms storage t = _terms[id];
        Sealed storage s = _sealed[id];
        if (!t.token.isOperator(msg.sender, address(this))) revert NotOperator();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(t.token));
        euint64 moved = t.token.confidentialTransferFrom(msg.sender, address(this), amount);
        s.cash = _total(id, FHE.add(s.cash, moved));
        emit CashAdded(id);
    }

    /// The issuer locks stock tokens as collateral.
    function pledgeStock(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyIssuer(id) {
        Sealed storage s = _sealed[id];
        if (_terms[id].stockHaircutBps == 0) revert NoStockCollateral();
        if (!stockToken.isOperator(msg.sender, address(this))) revert NotOperator();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(stockToken));
        euint64 moved = stockToken.confidentialTransferFrom(msg.sender, address(this), amount);
        s.stock = _total(id, FHE.add(s.stock, moved));
        emit StockPledged(id);
    }

    /// The issuer takes all the cash the note does not need: whatever is above what investors are due, counting
    /// the locked stock at its haircut. Nothing moves if the note would no longer be covered.
    function withdrawCash(uint256 id) external onlyIssuer(id) {
        Terms storage t = _terms[id];
        Sealed storage s = _sealed[id];
        if (block.timestamp < t.subscribeUntil) revert SubscriptionOpen();

        euint64 cover = FHE.add(s.cash, _stockValue(id, s.stock));
        euint64 due = FHE.add(s.outstanding, s.owedTotal);
        euint64 free = FHE.select(FHE.ge(cover, due), FHE.sub(cover, due), FHE.asEuint64(0));
        euint64 amount = FHE.min(free, s.cash);
        FHE.allowTransient(amount, address(t.token));
        euint64 moved = t.token.confidentialTransfer(msg.sender, amount);
        s.cash = _total(id, FHE.sub(s.cash, moved));
        s.withdrawn = _total(id, FHE.add(s.withdrawn, moved));
        emit CashWithdrawn(id);
    }

    /// The issuer takes locked stock back. Nothing moves unless the note stays covered without it.
    function releaseStock(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyIssuer(id) {
        Sealed storage s = _sealed[id];
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        ebool has = FHE.le(amount, s.stock);
        euint64 left = FHE.select(has, FHE.sub(s.stock, amount), s.stock);
        ebool stillCovered = FHE.ge(FHE.add(s.cash, _stockValue(id, left)), FHE.add(s.outstanding, s.owedTotal));
        euint64 release = FHE.select(FHE.and(has, stillCovered), amount, FHE.asEuint64(0));
        FHE.allowTransient(release, address(stockToken));
        euint64 moved = stockToken.confidentialTransfer(msg.sender, release);
        s.stock = _total(id, FHE.sub(s.stock, moved));
        emit StockReleased(id);
    }

    /// The issuer may publish the total raised once subscriptions have closed. Individual sizes stay private.
    function revealTotal(uint256 id) external onlyIssuer(id) {
        if (block.timestamp < _terms[id].subscribeUntil) revert SubscriptionOpen();
        FHE.makePubliclyDecryptable(_sealed[id].raised);
        _progress[id].totalRevealed = true;
        emit TotalRevealed(id);
    }

    // ---------------------------------------------------------- cover check

    /// Anyone may ask, once subscriptions have closed: do the note's cash and counted stock cover what investors
    /// are due? The answer is computed on the encrypted figures and only the yes/no is made public.
    function checkCover(uint256 id) external {
        Sealed storage s = _sealed[id];
        if (block.timestamp < _terms[id].subscribeUntil) revert SubscriptionOpen();
        ebool covered = FHE.ge(FHE.add(s.cash, _stockValue(id, s.stock)), FHE.add(s.outstanding, s.owedTotal));
        FHE.allowThis(covered);
        FHE.makePubliclyDecryptable(covered);
        s.covered = covered;
        _progress[id].coverCheckedAt = uint48(block.timestamp);
        emit CoverChecked(id);
    }

    // ------------------------------------------------------------- investor

    /// Collect every coupon earned since the investor last collected: holding x the public coupons per unit.
    function claimCoupons(uint256 id) external {
        Progress storage p = _progress[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        if (h.redeemed) revert AlreadyRedeemed();
        uint8 done = uint8(p.levels.length);
        uint32 bps = p.cumCouponBps[done] - p.cumCouponBps[h.claimedObs];
        if (bps == 0) revert NothingDue();
        h.claimedObs = done;
        _pay(id, h, msg.sender, FHE.div(FHE.mul(h.units, uint64(bps)), uint64(ONE)));
        emit CouponsClaimed(id, msg.sender, done);
    }

    /// After the note has ended (early or at maturity): any coupons not yet collected plus the redemption amount,
    /// which is the holding in full or, below the barrier, the holding x the worst performer's level.
    function redeem(uint256 id) external {
        Progress storage p = _progress[id];
        Sealed storage s = _sealed[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        if (!p.ended) revert NotEnded();
        if (h.redeemed) revert AlreadyRedeemed();
        uint8 done = uint8(p.levels.length);
        uint32 bps = p.cumCouponBps[done] - p.cumCouponBps[h.claimedObs] + p.redemptionBps;
        h.claimedObs = done;
        h.redeemed = true;

        euint64 units = h.units;
        s.outstanding = _total(id, FHE.sub(s.outstanding, units));
        h.units = FHE.asEuint64(0);
        _mine(id, h.units, msg.sender);
        _pay(id, h, msg.sender, FHE.div(FHE.mul(units, uint64(bps)), uint64(ONE)));
        emit Redeemed(id, msg.sender);
    }

    /// Collect what is owed from earlier short payments, once the note has the cash. In full or not at all.
    function settleOwed(uint256 id) external {
        Terms storage t = _terms[id];
        Sealed storage s = _sealed[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();

        euint64 due = h.owed;
        euint64 payable_ = FHE.select(FHE.le(due, s.cash), due, FHE.asEuint64(0));
        FHE.allowTransient(payable_, address(t.token));
        euint64 paid = t.token.confidentialTransfer(msg.sender, payable_);
        s.cash = _total(id, FHE.sub(s.cash, paid));
        s.owedTotal = _total(id, FHE.sub(s.owedTotal, paid));
        h.received = _mine(id, FHE.add(h.received, paid), msg.sender);
        h.owed = _mine(id, FHE.sub(due, paid), msg.sender);
        emit OwedSettled(id, msg.sender);
    }

    /// Once the note has ended and one more period has passed: an investor still owed money takes locked stock for
    /// it, valued at the latest price. In full or not at all.
    function takeStock(uint256 id) external {
        Terms storage t = _terms[id];
        Progress storage p = _progress[id];
        Sealed storage s = _sealed[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        if (t.stockHaircutBps == 0 || stockPrice == 0) revert NoStockCollateral();
        if (!p.ended) revert NotEnded();
        if (block.timestamp < uint256(p.endedAt) + t.periodSeconds) revert TooEarly();

        // owed (6 decimals of a dollar) / price = tokens (6 decimals): owed x 100 / price in cents.
        euint64 tokens = FHE.div(FHE.mul(h.owed, 100), stockPrice / 10_000);
        ebool can = FHE.le(tokens, s.stock);
        euint64 give = FHE.select(can, tokens, FHE.asEuint64(0));
        euint64 settled = FHE.select(can, h.owed, FHE.asEuint64(0));
        FHE.allowTransient(give, address(stockToken));
        stockToken.confidentialTransfer(msg.sender, give);

        s.stock = _total(id, FHE.sub(s.stock, give));
        s.owedTotal = _total(id, FHE.sub(s.owedTotal, settled));
        h.owed = _mine(id, FHE.sub(h.owed, settled), msg.sender);
        h.stockReceived = _mine(id, FHE.add(h.stockReceived, give), msg.sender);
        emit StockTaken(id, msg.sender);
    }

    /// Move part of a holding to another address; the size stays encrypted. Both sides must have collected the
    /// coupons paid so far, so the units carry the same history. More than the sender holds moves nothing.
    function transferUnits(uint256 id, address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        Holding storage from = _holdings[id][msg.sender];
        if (!from.subscribed) revert NoHolding();
        if (from.redeemed) revert AlreadyRedeemed();
        if (to == address(0) || to == msg.sender) revert BadTerms();
        uint8 done = uint8(_progress[id].levels.length);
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
        euint64 moved = FHE.select(FHE.le(amount, from.units), amount, FHE.asEuint64(0));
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

    /// Encrypted totals: readable by the issuer and the auditor (`raised` by anyone once revealed, `covered` by
    /// anyone once checked).
    function totals(uint256 id) external view returns (Sealed memory) {
        return _sealed[id];
    }

    /// Encrypted figures of one investor: readable by that investor, the auditor and anyone they disclosed to.
    function holdingOf(uint256 id, address investor) external view returns (Holding memory) {
        return _holdings[id][investor];
    }

    /// Who holds or held a note (public; the amounts are not).
    function investorsOf(uint256 id) external view returns (address[] memory) {
        return _investors[id];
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
        h.units = FHE.asEuint64(0);
        h.received = _mine(id, FHE.asEuint64(0), investor);
        h.owed = _mine(id, FHE.asEuint64(0), investor);
        h.stockReceived = _mine(id, FHE.asEuint64(0), investor);
        _progress[id].subscribers += 1;
        _investors[id].push(investor);
    }

    /// Locked stock counted as cover, in the note's currency: tokens x price x haircut.
    function _stockValue(uint256 id, euint64 stock) private returns (euint64) {
        uint64 centsCounted = uint64((uint256(stockPrice / 10_000) * _terms[id].stockHaircutBps) / ONE);
        if (centsCounted == 0) return FHE.asEuint64(0);
        return FHE.div(FHE.mul(stock, centsCounted), 100);
    }

    /// Pay `due` to `to` from the note's cash, in full or not at all; record what was paid and what is still owed.
    function _pay(uint256 id, Holding storage h, address to, euint64 due) private {
        Terms storage t = _terms[id];
        Sealed storage s = _sealed[id];
        euint64 payable_ = FHE.select(FHE.le(due, s.cash), due, FHE.asEuint64(0));
        FHE.allowTransient(payable_, address(t.token));
        euint64 paid = t.token.confidentialTransfer(to, payable_);
        euint64 short_ = FHE.sub(due, paid);

        s.cash = _total(id, FHE.sub(s.cash, paid));
        s.owedTotal = _total(id, FHE.add(s.owedTotal, short_));
        h.received = _mine(id, FHE.add(h.received, paid), to);
        h.owed = _mine(id, FHE.add(h.owed, short_), to);
    }

    // An encrypted value is a new value after every change, so read access is granted again each time.

    /// A note total: for the issuer and the auditor.
    function _total(uint256 id, euint64 v) private returns (euint64) {
        FHE.allowThis(v);
        FHE.allow(v, _progress[id].issuer);
        address auditor = _terms[id].auditor;
        if (auditor != address(0)) FHE.allow(v, auditor);
        return v;
    }

    /// One investor's figure: for that investor and the auditor.
    function _mine(uint256 id, euint64 v, address investor) private returns (euint64) {
        FHE.allowThis(v);
        FHE.allow(v, investor);
        address auditor = _terms[id].auditor;
        if (auditor != address(0)) FHE.allow(v, auditor);
        return v;
    }
}
