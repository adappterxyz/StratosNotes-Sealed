// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// The part of an ERC-7984 confidential token this contract uses.
interface IConfidentialToken {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred);
    function isOperator(address holder, address spender) external view returns (bool);
}

/**
 * Sealed-book fixed-coupon notes.
 *
 * PUBLIC, for anyone to check: each note's terms (coupon per period, number of periods, dates, size limit), who
 * subscribed and when, which coupons were claimed, and the code that computes every payment.
 *
 * PRIVATE, kept encrypted on-chain (Zama FHE): how much each investor holds, how much each was paid, the total raised
 * and what the issuer has set aside for payments.
 *
 * WHO CAN READ WHAT:
 *   - an investor: their own holding, payments received and any amount still owed to them;
 *   - the issuer: the totals only (raised, withdrawn, payment pool), never one investor's size;
 *   - the note's auditor, named at issuance: everything above, for that note;
 *   - anyone an investor chooses to show their own figures to (discloseTo).
 *
 * Money moves in a confidential stablecoin (ERC-7984). Subscriptions go to this contract, not to the issuer, so the
 * issuer never sees a single subscription amount: they withdraw the total.
 *
 * Every payment is "pay in full or pay nothing": if the pool cannot cover a coupon, nothing moves and the amount is
 * added to the investor's encrypted `owed` figure, which the investor and the auditor can read. A missed payment is
 * therefore provable without publishing anyone's size.
 */
contract SealedNotes is ZamaBscConfig {
    struct Note {
        address issuer;
        address auditor; // may be address(0): no auditor
        IConfidentialToken token;
        uint64 cap; // most the note may raise, token units (public)
        uint16 couponBps; // coupon per period, in 1/100 of a percent of the holding
        uint16 periods;
        uint48 subscribeUntil; // subscriptions close; period 1 starts
        uint32 periodSeconds;
        uint32 subscribers;
        bool totalRevealed;
        euint64 raised;
        euint64 withdrawn;
        euint64 pool; // set aside by the issuer for coupons and redemption
    }

    struct Holding {
        euint64 units; // principal still outstanding
        euint64 received; // coupons and principal paid so far
        euint64 owed; // due but not paid, because the pool was short
        uint16 couponsClaimed;
        bool subscribed;
    }

    Note[] private _notes;
    mapping(uint256 => mapping(address => Holding)) private _holdings;
    mapping(uint256 => address[]) private _investors;

    event Issued(uint256 indexed id, address indexed issuer, address indexed auditor, address token);
    event Subscribed(uint256 indexed id, address indexed investor);
    event Funded(uint256 indexed id);
    event ProceedsWithdrawn(uint256 indexed id);
    event CouponClaimed(uint256 indexed id, address indexed investor, uint16 period);
    event Redeemed(uint256 indexed id, address indexed investor);
    event OwedSettled(uint256 indexed id, address indexed investor);
    event Disclosed(uint256 indexed id, address indexed investor, address indexed viewer);
    event TotalRevealed(uint256 indexed id);

    error NotIssuer();
    error BadTerms();
    error SubscriptionClosed();
    error SubscriptionOpen();
    error NotOperator();
    error NothingDue();
    error NotMatured();
    error NoHolding();

    modifier onlyIssuer(uint256 id) {
        if (msg.sender != _notes[id].issuer) revert NotIssuer();
        _;
    }

    // ---------------------------------------------------------------- issue

    function issue(
        IConfidentialToken token,
        address auditor,
        uint64 cap,
        uint16 couponBps,
        uint16 periods,
        uint48 subscribeUntil,
        uint32 periodSeconds
    ) external returns (uint256 id) {
        if (
            address(token) == address(0) ||
            cap == 0 ||
            couponBps == 0 ||
            couponBps > 10_000 ||
            periods == 0 ||
            periodSeconds == 0 ||
            subscribeUntil <= block.timestamp
        ) revert BadTerms();
        id = _notes.length;
        Note storage n = _notes.push();
        n.issuer = msg.sender;
        n.auditor = auditor;
        n.token = token;
        n.cap = cap;
        n.couponBps = couponBps;
        n.periods = periods;
        n.subscribeUntil = subscribeUntil;
        n.periodSeconds = periodSeconds;
        n.raised = FHE.asEuint64(0);
        n.withdrawn = FHE.asEuint64(0);
        n.pool = FHE.asEuint64(0);
        _shareTotals(n);
        emit Issued(id, msg.sender, auditor, address(token));
    }

    // ------------------------------------------------------------ subscribe

    /// Subscribe an encrypted amount. The investor must first make this contract an operator on the token.
    /// An amount that would take the note past its size limit is not taken at all.
    function subscribe(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        Note storage n = _notes[id];
        if (block.timestamp >= n.subscribeUntil) revert SubscriptionClosed();
        if (!n.token.isOperator(msg.sender, address(this))) revert NotOperator();

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        ebool fits = FHE.le(FHE.add(n.raised, amount), n.cap);
        euint64 accepted = FHE.select(fits, amount, FHE.asEuint64(0));

        FHE.allowTransient(accepted, address(n.token));
        // What actually moved: zero if the investor's balance was short.
        euint64 moved = n.token.confidentialTransferFrom(msg.sender, address(this), accepted);

        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) {
            h.subscribed = true;
            h.received = FHE.asEuint64(0);
            h.owed = FHE.asEuint64(0);
            h.units = moved;
            n.subscribers += 1;
            _investors[id].push(msg.sender);
        } else {
            h.units = FHE.add(h.units, moved);
        }
        n.raised = FHE.add(n.raised, moved);

        _shareHolding(n, h, msg.sender);
        _shareTotals(n);
        emit Subscribed(id, msg.sender);
    }

    // --------------------------------------------------------------- issuer

    /// The issuer sets money aside for coupons and redemption. Needs this contract as operator on the token.
    function fund(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyIssuer(id) {
        Note storage n = _notes[id];
        if (!n.token.isOperator(msg.sender, address(this))) revert NotOperator();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(n.token));
        euint64 moved = n.token.confidentialTransferFrom(msg.sender, address(this), amount);
        n.pool = FHE.add(n.pool, moved);
        _shareTotals(n);
        emit Funded(id);
    }

    /// The issuer takes what was raised and not yet withdrawn, as one total.
    function withdrawProceeds(uint256 id) external onlyIssuer(id) {
        Note storage n = _notes[id];
        if (block.timestamp < n.subscribeUntil) revert SubscriptionOpen();
        euint64 amount = FHE.sub(n.raised, n.withdrawn);
        FHE.allowTransient(amount, address(n.token));
        euint64 moved = n.token.confidentialTransfer(msg.sender, amount);
        n.withdrawn = FHE.add(n.withdrawn, moved);
        _shareTotals(n);
        emit ProceedsWithdrawn(id);
    }

    /// The issuer may publish the total raised once subscriptions have closed. Individual sizes stay private.
    function revealTotal(uint256 id) external onlyIssuer(id) {
        Note storage n = _notes[id];
        if (block.timestamp < n.subscribeUntil) revert SubscriptionOpen();
        FHE.makePubliclyDecryptable(n.raised);
        n.totalRevealed = true;
        emit TotalRevealed(id);
    }

    // ------------------------------------------------------------- investor

    /// Claim the next coupon that has fallen due: holding x couponBps / 10,000, paid from the note's pool.
    function claimCoupon(uint256 id) external {
        Note storage n = _notes[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        if (h.couponsClaimed >= periodsElapsed(id)) revert NothingDue();
        h.couponsClaimed += 1;

        euint64 coupon = FHE.div(FHE.mul(h.units, uint64(n.couponBps)), 10_000);
        _pay(n, h, msg.sender, coupon);
        emit CouponClaimed(id, msg.sender, h.couponsClaimed);
    }

    /// After the last period: take the principal back from the note's pool.
    function redeem(uint256 id) external {
        Note storage n = _notes[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        if (block.timestamp < maturity(id)) revert NotMatured();

        euint64 principal = h.units;
        euint64 paid = _pay(n, h, msg.sender, principal);
        h.units = FHE.sub(principal, paid);
        _shareHolding(n, h, msg.sender);
        emit Redeemed(id, msg.sender);
    }

    /// Collect what is owed from earlier short payments, once the issuer has refilled the pool. In full or not at all.
    function settleOwed(uint256 id) external {
        Note storage n = _notes[id];
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();

        euint64 due = h.owed;
        euint64 payable_ = FHE.select(FHE.le(due, n.pool), due, FHE.asEuint64(0));
        FHE.allowTransient(payable_, address(n.token));
        euint64 paid = n.token.confidentialTransfer(msg.sender, payable_);
        n.pool = FHE.sub(n.pool, paid);
        h.received = FHE.add(h.received, paid);
        h.owed = FHE.sub(due, paid);
        _shareHolding(n, h, msg.sender);
        _shareTotals(n);
        emit OwedSettled(id, msg.sender);
    }

    /// An investor shows their own current figures for a note to someone else (a lender, a tax adviser…).
    /// It covers the figures as they stand now; later changes need a new call.
    function discloseTo(uint256 id, address viewer) external {
        Holding storage h = _holdings[id][msg.sender];
        if (!h.subscribed) revert NoHolding();
        FHE.allow(h.units, viewer);
        FHE.allow(h.received, viewer);
        FHE.allow(h.owed, viewer);
        emit Disclosed(id, msg.sender, viewer);
    }

    // ---------------------------------------------------------------- views

    function noteCount() external view returns (uint256) {
        return _notes.length;
    }

    /// Public terms and public state of a note.
    function terms(
        uint256 id
    )
        external
        view
        returns (
            address issuer,
            address auditor,
            address token,
            uint64 cap,
            uint16 couponBps,
            uint16 periods,
            uint48 subscribeUntil,
            uint32 periodSeconds,
            uint32 subscribers,
            bool totalRevealed
        )
    {
        Note storage n = _notes[id];
        return (
            n.issuer,
            n.auditor,
            address(n.token),
            n.cap,
            n.couponBps,
            n.periods,
            n.subscribeUntil,
            n.periodSeconds,
            n.subscribers,
            n.totalRevealed
        );
    }

    /// Encrypted totals: readable by the issuer and the auditor (`raised` by anyone once revealed).
    function totals(uint256 id) external view returns (euint64 raised, euint64 withdrawn, euint64 pool) {
        Note storage n = _notes[id];
        return (n.raised, n.withdrawn, n.pool);
    }

    /// Encrypted figures of one investor: readable by that investor, the auditor and anyone they disclosed to.
    function holdingOf(
        uint256 id,
        address investor
    ) external view returns (euint64 units, euint64 received, euint64 owed, uint16 couponsClaimed, bool subscribed) {
        Holding storage h = _holdings[id][investor];
        return (h.units, h.received, h.owed, h.couponsClaimed, h.subscribed);
    }

    /// Who subscribed to a note (public; the amounts are not).
    function investorsOf(uint256 id) external view returns (address[] memory) {
        return _investors[id];
    }

    /// Coupon periods that have fallen due so far.
    function periodsElapsed(uint256 id) public view returns (uint16) {
        Note storage n = _notes[id];
        if (block.timestamp < n.subscribeUntil) return 0;
        uint256 e = (block.timestamp - n.subscribeUntil) / n.periodSeconds;
        return e > n.periods ? n.periods : uint16(e);
    }

    function maturity(uint256 id) public view returns (uint256) {
        Note storage n = _notes[id];
        return uint256(n.subscribeUntil) + uint256(n.periods) * n.periodSeconds;
    }

    // ------------------------------------------------------------- internal

    /// Pay `due` to `to` from the note's pool, in full or not at all; record what was paid and what is still owed.
    function _pay(Note storage n, Holding storage h, address to, euint64 due) private returns (euint64 paid) {
        euint64 payable_ = FHE.select(FHE.le(due, n.pool), due, FHE.asEuint64(0));
        FHE.allowTransient(payable_, address(n.token));
        paid = n.token.confidentialTransfer(to, payable_);

        n.pool = FHE.sub(n.pool, paid);
        h.received = FHE.add(h.received, paid);
        h.owed = FHE.add(h.owed, FHE.sub(due, paid));
        _shareHolding(n, h, to);
        _shareTotals(n);
    }

    function _shareHolding(Note storage n, Holding storage h, address investor) private {
        _share(h.units, investor, n.auditor);
        _share(h.received, investor, n.auditor);
        _share(h.owed, investor, n.auditor);
    }

    function _shareTotals(Note storage n) private {
        _share(n.raised, n.issuer, n.auditor);
        _share(n.withdrawn, n.issuer, n.auditor);
        _share(n.pool, n.issuer, n.auditor);
        if (n.totalRevealed) FHE.makePubliclyDecryptable(n.raised);
    }

    /// An encrypted value is a new value after every change, so read access is granted again each time.
    function _share(euint64 v, address reader, address auditor) private {
        FHE.allowThis(v);
        FHE.allow(v, reader);
        if (auditor != address(0)) FHE.allow(v, auditor);
    }
}
