// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Payoff} from "../contracts/Payoff.sol";

/// Plain checks of the public payoff rule (no test library needed: a failed require fails the test).
contract PayoffTest {
    function _rule(bool mem) private pure returns (Payoff.Rule memory) {
        // 2.5% coupon above 70%, early redemption at 100% from check 2, 60% barrier, 4 checks
        return Payoff.Rule(250, 7000, 10000, 2, 6000, mem, 4);
    }

    function _arr(uint64 a, uint64 b) private pure returns (uint64[] memory x) {
        x = new uint64[](2);
        x[0] = a;
        x[1] = b;
    }

    function testWorstLevelTakesTheLower() public pure {
        require(Payoff.worstLevel(_arr(400e6, 100e6), _arr(380e6, 110e6)) == 9500, "worst");
        require(Payoff.worstLevel(_arr(400e6, 100e6), _arr(440e6, 59e6)) == 5900, "worst2");
    }

    function testCouponPaidAtBarrier() public pure {
        (uint32 c, uint8 m, bool e, ) = Payoff.observe(_rule(true), 1, 0, 7000);
        require(c == 250 && m == 0 && !e, "at barrier");
        (c, m, e, ) = Payoff.observe(_rule(true), 1, 0, 6999);
        require(c == 0 && m == 1 && !e, "below barrier");
    }

    function testMemoryPaysMissedCoupons() public pure {
        (uint32 c, uint8 m, , ) = Payoff.observe(_rule(true), 3, 2, 8000);
        require(c == 750 && m == 0, "memory");
        (c, m, , ) = Payoff.observe(_rule(false), 3, 2, 8000);
        require(c == 250 && m == 0, "no memory");
    }

    function testAutocallOnlyFromItsFirstCheck() public pure {
        (, , bool e, ) = Payoff.observe(_rule(true), 1, 0, 12000);
        require(!e, "check 1 cannot call");
        uint16 r;
        (, , e, r) = Payoff.observe(_rule(true), 2, 0, 10000);
        require(e && r == 10000, "check 2 calls");
        (, , e, ) = Payoff.observe(_rule(true), 2, 0, 9999);
        require(!e, "below level");
    }

    function testMaturity() public pure {
        (uint32 c, , bool e, uint16 r) = Payoff.observe(_rule(true), 4, 1, 6000);
        require(e && r == 10000 && c == 0, "at barrier: in full, no coupon");
        (c, , e, r) = Payoff.observe(_rule(true), 4, 1, 5999);
        require(e && r == 5999 && c == 0, "below barrier: worst level");
        (c, , e, r) = Payoff.observe(_rule(true), 4, 1, 13000);
        require(e && r == 10000 && c == 500, "above: in full, coupon with memory");
    }

    function testNoAutocallWhenOff() public pure {
        Payoff.Rule memory x = Payoff.Rule(250, 7000, 0, 0, 6000, false, 4);
        (, , bool e, ) = Payoff.observe(x, 2, 0, 20000);
        require(!e, "off");
    }
}
