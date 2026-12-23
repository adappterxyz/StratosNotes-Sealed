// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {IConfidentialToken, IStockPool, Terms, Progress, Sealed, Checks, DefaultPay, Holding, SealedLib, BadPrices, SubscriptionOpen, NothingDue, Ended, AlreadyRedeemed, TooEarly, NotFunded, Defaulted, NotDefaulted, AnswerPending} from "./SealedTypes.sol";

/**
 * The part of a sealed note's cycle that turns on a yes/no about encrypted figures: the margin test, the "is this
 * payment funded?" test, and what follows a default. It is the cycle notes.markets runs for every note, with its
 * milestone codes; here the amounts stay encrypted and only each answer is decrypted, by Zama's key service, whose
 * signatures are checked before the note acts on it.
 *
 * A linked library of SealedNotes: it runs in that contract's storage and under its address.
 */
library SealedCycle {
    uint256 private constant ONE = 10_000;

    event Milestone(uint256 indexed id, uint8 indexed code, uint8 check, address actor);
    event FundedAsked(uint256 indexed id, uint8 upToCheck);
    event MarginAsked(uint256 indexed id);
    event DefaultSettled(uint256 indexed id, uint16 cashBps, uint16 stockBps, uint64 cents);
    event Redeemed(uint256 indexed id, address indexed investor);
    event ProceedsTaken(uint256 indexed id);
    event OwedSettled(uint256 indexed id, address indexed investor);

    // ---------------------------------------------------------------- issuer

    function withdrawProceeds(uint256 id, Terms storage t, Progress storage p, Sealed storage s) external {
        if (block.timestamp < t.subscribeUntil) revert SubscriptionOpen();
        euint64 moved = SealedLib.send(t.token, msg.sender, s.proceeds);
        s.proceeds = SealedLib.total(FHE.sub(s.proceeds, moved), t, p);
        emit ProceedsTaken(id);
    }

    function release(uint256 id, Terms storage t, Progress storage p, Sealed storage s, IConfidentialToken stockToken) external {
        if (p.defaulted) revert Defaulted();
        if (!p.ended || p.paidThrough != p.levels.length) revert NotFunded();
        euint64 stockBack = SealedLib.send(stockToken, msg.sender, s.stock);
        s.stock = SealedLib.total(FHE.sub(s.stock, stockBack), t, p);
        euint64 spare = FHE.select(FHE.ge(s.cash, s.due), FHE.sub(s.cash, s.due), SealedLib.zero());
        euint64 cashBack = SealedLib.send(t.token, msg.sender, spare);
        s.cash = SealedLib.total(FHE.sub(s.cash, cashBack), t, p);
        p.released = true;
        emit Milestone(id, 2, p.paidThrough, msg.sender);
    }

    function settleOwed(uint256 id, Terms storage t, Progress storage p, Sealed storage s, Holding storage h) external {
        euint64 due = h.owed;
        euint64 paid = SealedLib.send(t.token, msg.sender, FHE.select(FHE.le(due, s.cash), due, SealedLib.zero()));
        s.cash = SealedLib.total(FHE.sub(s.cash, paid), t, p);
        s.due = SealedLib.total(FHE.sub(s.due, paid), t, p);
        h.received = SealedLib.mine(FHE.add(h.received, paid), t, msg.sender);
        h.owed = SealedLib.mine(FHE.sub(due, paid), t, msg.sender);
        emit OwedSettled(id, msg.sender);
    }

    // -------------------------------------------------------------- delivery

    /// Deliver the redemption of `units` as stock at the final price: from the note's pledged stock if it has
    /// enough, otherwise bought from the pool with the note's cash and sent straight to the investor. If neither
    /// can be done in full, nothing moves and the redemption's value stays owed to the investor in cash (settleOwed).
    function deliver(
        Terms storage t,
        Progress storage p,
        Sealed storage s,
        Holding storage h,
        euint64 units,
        IConfidentialToken stockToken,
        IStockPool pool
    ) external {
        // Value and shares are both worked out from the holding directly: encrypted operations chained in one
        // transaction are limited.
        euint64 value = SealedLib.scale(units, p.redemptionBps, ONE);
        (ebool locked, euint64 give) = _fromStock(t, p, s, units, stockToken);

        euint64 spend = FHE.select(FHE.and(FHE.not(locked), FHE.le(value, s.cash)), value, SealedLib.zero());
        FHE.allowTransient(spend, address(pool));
        (euint64 spent, euint64 bought) = pool.buyFor(msg.sender, spend);
        s.cash = SealedLib.total(FHE.sub(s.cash, spent), t, p);
        h.stockReceived = SealedLib.mine(FHE.add(h.stockReceived, FHE.add(give, bought)), t, msg.sender);

        // No longer due: the redemption, unless neither route could deliver it (then it stays due, in cash).
        s.due = SealedLib.total(FHE.sub(s.due, FHE.select(locked, value, spent)), t, p);
        h.owed = SealedLib.mine(FHE.add(h.owed, FHE.select(locked, SealedLib.zero(), FHE.sub(value, spent))), t, msg.sender);
    }

    /// The shares for `units` out of the note's pledged stock, if it holds them all.
    function _fromStock(
        Terms storage t,
        Progress storage p,
        Sealed storage s,
        euint64 units,
        IConfidentialToken stockToken
    ) private returns (ebool locked, euint64 give) {
        euint64 tokens = SealedLib.scale(units, uint256(p.redemptionBps) * 100, (p.finalPrice / 10_000) * ONE);
        locked = FHE.le(tokens, s.stock);
        give = FHE.select(locked, tokens, SealedLib.zero());
        SealedLib.send(stockToken, msg.sender, give);
        s.stock = SealedLib.total(FHE.sub(s.stock, give), t, p);
    }

    // ---------------------------------------------------------------- margin

    function checkMargin(
        uint256 id,
        Terms storage t,
        Progress storage p,
        Sealed storage s,
        Checks storage c,
        uint64 price
    ) external {
        if (p.strikes.length == 0) revert SubscriptionOpen();
        if (p.ended || p.defaulted) revert Ended();
        _notPending(c.margin, c.marginAt);
        euint64 needed = SealedLib.scale(s.raised, t.collateralRatioBps, ONE);
        c.margin = _public(FHE.ge(FHE.add(s.cash, SealedLib.stockValue(s.stock, price, t.stockHaircutBps)), needed));
        c.marginAt = uint48(block.timestamp);
        emit MarginAsked(id);
    }

    function confirmMargin(
        uint256 id,
        Terms storage t,
        Progress storage p,
        Sealed storage s,
        Checks storage c,
        bool enough,
        bytes calldata proof
    ) external {
        _proven(c.margin, enough, proof);
        c.margin = ebool.wrap(0);
        if (p.ended || p.defaulted) return;
        uint8 k = uint8(p.levels.length);
        if (enough) {
            if (p.marginCallAt != 0) {
                p.marginCallAt = 0;
                emit Milestone(id, 5, k, msg.sender);
            }
        } else if (p.marginCallAt == 0) {
            p.marginCallAt = c.marginAt;
            emit Milestone(id, 4, k, msg.sender);
        } else if (c.marginAt > uint256(p.marginCallAt) + t.grace) {
            _default(id, t, p, s, c, k);
        }
    }

    // --------------------------------------------------------------- funding

    function checkFunded(uint256 id, Terms storage t, Progress storage p, Sealed storage s, Checks storage c) external {
        uint8 k = p.paidThrough + 1;
        if (p.defaulted || p.levels.length < k) revert NothingDue();
        if (block.timestamp < SealedLib.paymentTime(t, k)) revert TooEarly();
        _notPending(c.funded, c.fundedAt);
        c.funded = _public(FHE.ge(s.cash, s.due));
        c.fundedObs = uint8(p.levels.length);
        c.fundedAt = uint48(block.timestamp);
        emit FundedAsked(id, c.fundedObs);
    }

    function confirmFunded(
        uint256 id,
        Terms storage t,
        Progress storage p,
        Sealed storage s,
        Checks storage c,
        bool funded,
        bytes calldata proof
    ) external {
        _proven(c.funded, funded, proof);
        c.funded = ebool.wrap(0);
        if (p.defaulted) return;
        uint8 k = p.paidThrough + 1;
        if (funded) {
            p.paidThrough = c.fundedObs;
            emit Milestone(id, 6, c.fundedObs, msg.sender);
            return;
        }
        if (p.missedCheck < k) {
            p.missedCheck = k;
            emit Milestone(id, 7, k, msg.sender);
        }
        if (c.fundedAt > SealedLib.paymentTime(t, k) + t.grace) _default(id, t, p, s, c, k);
    }

    // --------------------------------------------------------------- default

    /// The note defaults. Holders are owed everything the checks fixed and, if the note had not ended, their units
    /// in full. That total and the escrow's cash and stock become public, so the split can be settled in the open.
    function _default(uint256 id, Terms storage t, Progress storage p, Sealed storage s, Checks storage c, uint8 k) private {
        p.defaulted = true;
        euint64 owed = p.ended ? s.due : FHE.add(s.due, s.outstanding);
        c.owed = SealedLib.total(owed, t, p);
        FHE.makePubliclyDecryptable(owed);
        FHE.makePubliclyDecryptable(s.cash);
        FHE.makePubliclyDecryptable(s.stock);
        emit Milestone(id, 8, k, msg.sender);
    }

    function settleDefault(
        uint256 id,
        Progress storage p,
        Sealed storage s,
        Checks storage c,
        DefaultPay storage d,
        uint64 cash,
        uint64 stock,
        uint64 owed,
        bytes calldata proof,
        uint64 price
    ) external {
        if (!p.defaulted) revert NotDefaulted();
        if (d.settled) revert Ended();
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = FHE.toBytes32(s.cash);
        handles[1] = FHE.toBytes32(s.stock);
        handles[2] = FHE.toBytes32(c.owed);
        FHE.checkSignatures(handles, abi.encode(cash, stock, owed), proof);

        uint256 cents = price / 10_000;
        if (stock > 0 && cents == 0) revert BadPrices();
        uint256 cashBps = owed == 0 ? 0 : (uint256(cash) * ONE) / owed;
        if (cashBps > ONE) cashBps = ONE;
        uint256 stockBps = owed == 0 ? 0 : (uint256(stock) * cents * ONE) / 100 / owed;
        if (stockBps > ONE - cashBps) stockBps = ONE - cashBps;
        uint256 stockOut = cents == 0 ? 0 : (uint256(owed) * stockBps * 100) / (ONE * cents);
        d.settled = true;
        d.cashBps = uint16(cashBps);
        d.stockBps = uint16(stockBps);
        d.cents = uint64(cents);
        d.leftCash = cash - uint64((uint256(owed) * cashBps) / ONE);
        d.leftStock = stockOut >= stock ? 0 : stock - uint64(stockOut);
        emit DefaultSettled(id, d.cashBps, d.stockBps, d.cents);
    }

    function claimDefault(
        uint256 id,
        Terms storage t,
        Progress storage p,
        Sealed storage s,
        DefaultPay storage d,
        Holding storage h,
        IConfidentialToken stockToken
    ) external {
        if (!d.settled) revert NotDefaulted();
        if (h.redeemed) revert AlreadyRedeemed();
        uint8 done = uint8(p.levels.length);
        // owed per unit: the coupons not collected, plus the redemption (in full if the note had not ended)
        uint256 bps = p.cumCouponBps[done] - p.cumCouponBps[h.claimedObs] + (p.ended ? p.redemptionBps : ONE);
        h.claimedObs = done;
        h.redeemed = true;

        euint64 units = h.units;
        s.outstanding = SealedLib.total(FHE.sub(s.outstanding, units), t, p);
        h.units = SealedLib.mine(SealedLib.zero(), t, msg.sender);
        euint64 paid = SealedLib.send(t.token, msg.sender, SealedLib.scale(units, (bps * d.cashBps) / ONE, ONE));
        s.cash = SealedLib.total(FHE.sub(s.cash, paid), t, p);
        h.received = SealedLib.mine(FHE.add(h.received, paid), t, msg.sender);
        if (d.stockBps > 0) {
            euint64 tokens = SealedLib.scale(units, (bps * d.stockBps * 100) / ONE, d.cents * ONE);
            euint64 given = SealedLib.send(stockToken, msg.sender, tokens);
            s.stock = SealedLib.total(FHE.sub(s.stock, given), t, p);
            h.stockReceived = SealedLib.mine(FHE.add(h.stockReceived, given), t, msg.sender);
        }
        emit Redeemed(id, msg.sender);
    }

    function reclaim(
        uint256 id,
        Terms storage t,
        Progress storage p,
        Sealed storage s,
        DefaultPay storage d,
        IConfidentialToken stockToken
    ) external {
        if (!d.settled) revert NotDefaulted();
        (uint64 cash, uint64 stock) = (d.leftCash, d.leftStock);
        (d.leftCash, d.leftStock) = (0, 0);
        s.cash = SealedLib.total(FHE.sub(s.cash, SealedLib.send(t.token, msg.sender, FHE.asEuint64(cash))), t, p);
        s.stock = SealedLib.total(FHE.sub(s.stock, SealedLib.send(stockToken, msg.sender, FHE.asEuint64(stock))), t, p);
        p.released = true;
        emit Milestone(id, 2, uint8(p.levels.length), msg.sender);
    }

    // -------------------------------------------------------------- internal

    /// A test whose answer has not been posted cannot be asked again for ten minutes. Otherwise asking again and
    /// again would replace the question before its answer could be posted, and hold off a default for ever.
    function _notPending(ebool asked, uint48 at) private view {
        if (FHE.isInitialized(asked) && block.timestamp < uint256(at) + 10 minutes) revert AnswerPending();
    }

    /// A yes/no anyone may decrypt.
    function _public(ebool v) private returns (ebool) {
        FHE.allowThis(v);
        FHE.makePubliclyDecryptable(v);
        return v;
    }

    /// Reverts unless `value` is what the key service decrypted `handle` to.
    function _proven(ebool handle, bool value, bytes calldata proof) private {
        if (!FHE.isInitialized(handle)) revert NothingDue();
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(handle);
        FHE.checkSignatures(handles, abi.encode(value), proof);
    }
}
