// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/**
 * The public payoff rule of a note: a worst-of barrier note with an optional memory coupon and early redemption
 * (the "Phoenix" family; a fixed-coupon note and a reverse convertible are settings of it).
 *
 * Everything here is in the open: prices, levels and the per-unit result of every check. What stays private is how
 * many units each investor holds, so a public "2.5% per unit" never tells anyone what an investor was paid.
 */
library Payoff {
    uint256 internal constant ONE = 10_000; // 100%, in 1/100 of a percent

    struct Rule {
        uint16 couponBps; // coupon per check, of the holding
        uint16 couponBarrierBps; // worst performer at or above this level of its start price: coupon paid
        uint16 autocallBps; // at or above this level the note ends early at 100%; 0 = never
        uint8 autocallFrom; // first check that can end the note early
        uint16 knockInBps; // at the last check, below this level the holder takes the worst performer's loss
        bool memoryCoupon; // a missed coupon is paid with the next one that is earned
        uint8 periods; // number of checks; the last one is maturity
    }

    /// The worst performer's level against its start price, in 1/100 of a percent (10,000 = unchanged).
    function worstLevel(uint64[] memory strikes, uint64[] memory prices) internal pure returns (uint32 worst) {
        uint256 w = type(uint32).max;
        for (uint256 i = 0; i < strikes.length; i++) {
            uint256 level = (uint256(prices[i]) * ONE) / strikes[i];
            if (level < w) w = level;
        }
        worst = uint32(w);
    }

    /**
     * One check. `k` is the check's number (1 = first), `missed` the coupons missed so far and not made up.
     * Returns the coupon this check pays per unit, the new count of missed coupons, whether the note ends here
     * and, if it does, what each unit is redeemed at (10,000 = in full).
     */
    function observe(
        Rule memory r,
        uint8 k,
        uint8 missed,
        uint32 worst
    ) internal pure returns (uint32 coupon, uint8 missedAfter, bool ended, uint16 redemptionBps) {
        if (worst >= r.couponBarrierBps) {
            coupon = uint32(r.couponBps) * (r.memoryCoupon ? uint32(missed) + 1 : 1);
            missedAfter = 0;
        } else {
            missedAfter = missed + 1;
        }
        if (k < r.periods) {
            if (r.autocallBps != 0 && k >= r.autocallFrom && worst >= r.autocallBps) {
                ended = true;
                redemptionBps = uint16(ONE);
            }
        } else {
            ended = true;
            redemptionBps = worst >= r.knockInBps ? uint16(ONE) : uint16(worst < ONE ? worst : ONE);
        }
    }
}
