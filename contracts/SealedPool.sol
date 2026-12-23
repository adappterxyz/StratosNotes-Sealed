// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IConfidentialToken} from "./SealedNotes.sol";

/**
 * A sealed pool for one stock token against the stablecoin, priced by the oracle.
 *
 * It swaps at the price the keeper writes (Atlas, confirmed by CoinMarketCap) less a public fee, not at a price
 * worked out from its own reserves: a reserve-priced pool has to divide by an encrypted reserve, which encrypted
 * arithmetic cannot do. Every amount is encrypted: what a trader puts in, what they get, and what the pool holds.
 * A trade the pool cannot fill in full does not happen at all.
 *
 * This is a test pool: its depth is whatever its owner put in, and only the owner can add or remove it. It is here
 * so a note can deliver stock it does not hold, and so anyone can swap between the two test tokens.
 */
contract SealedPool is ZamaBscConfig {
    uint256 private constant ONE = 10_000;
    /// Taken from every swap and left in the pool.
    uint16 public constant FEE_BPS = 30;
    /// No swap on a price older than this, seconds.
    uint32 public constant MAX_PRICE_AGE = 1 hours;

    address public immutable owner;
    /// The only address that may write the price (the keeper).
    address public immutable reporter;
    IConfidentialToken public immutable cash;
    IConfidentialToken public immutable stock;

    uint64 public price; // of one stock token, 6 decimals
    uint48 public priceAt;

    euint64 private _cash;
    euint64 private _stock;

    event Price(uint64 price);
    event Liquidity(bool indexed isStock, bool indexed added);
    event Swapped(address indexed trader, address indexed to, bool indexed buyStock);

    error NotOwner();
    error NotReporter();
    error BadPrice();
    error StalePrice();
    error NotOperator();
    error NotAllowed();

    constructor(address reporter_, IConfidentialToken cash_, IConfidentialToken stock_) {
        owner = msg.sender;
        reporter = reporter_;
        cash = cash_;
        stock = stock_;
        _cash = _keep(FHE.asEuint64(0));
        _stock = _keep(FHE.asEuint64(0));
    }

    function reportPrice(uint64 price_) external {
        if (msg.sender != reporter) revert NotReporter();
        if (price_ < 10_000) revert BadPrice();
        price = price_;
        priceAt = uint48(block.timestamp);
        emit Price(price_);
    }

    // ---------------------------------------------------------------- depth

    /// The owner adds depth on one side.
    function add(bool isStock, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        if (msg.sender != owner) revert NotOwner();
        IConfidentialToken token = isStock ? stock : cash;
        if (!token.isOperator(msg.sender, address(this))) revert NotOperator();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(token));
        euint64 moved = token.confidentialTransferFrom(msg.sender, address(this), amount);
        if (isStock) _stock = _keep(FHE.add(_stock, moved));
        else _cash = _keep(FHE.add(_cash, moved));
        emit Liquidity(isStock, true);
    }

    /// The owner takes depth out. More than the pool holds moves nothing.
    function remove(bool isStock, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        if (msg.sender != owner) revert NotOwner();
        IConfidentialToken token = isStock ? stock : cash;
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 take = FHE.select(FHE.le(amount, isStock ? _stock : _cash), amount, FHE.asEuint64(0));
        FHE.allowTransient(take, address(token));
        euint64 moved = token.confidentialTransfer(msg.sender, take);
        if (isStock) _stock = _keep(FHE.sub(_stock, moved));
        else _cash = _keep(FHE.sub(_cash, moved));
        emit Liquidity(isStock, false);
    }

    /// What the pool holds, encrypted: readable by the owner only.
    function reserves() external view returns (euint64 cashHeld, euint64 stockHeld) {
        return (_cash, _stock);
    }

    // ---------------------------------------------------------------- swaps

    /// Buy stock with an encrypted amount of the stablecoin. The trader must have made the pool an operator.
    function buy(externalEuint64 encryptedCash, bytes calldata inputProof) external {
        _buy(msg.sender, msg.sender, FHE.fromExternal(encryptedCash, inputProof));
    }

    /// The same for a contract that already holds the encrypted amount (a note delivering stock): the stock goes
    /// to `to`, and the caller learns what was spent and bought, still encrypted.
    function buyFor(address to, euint64 cashIn) external returns (euint64 spent, euint64 bought) {
        if (!FHE.isSenderAllowed(cashIn)) revert NotAllowed();
        (spent, bought) = _buy(msg.sender, to, cashIn);
        FHE.allowTransient(spent, msg.sender);
        FHE.allowTransient(bought, msg.sender);
    }

    /// Sell an encrypted amount of stock for the stablecoin.
    function sell(externalEuint64 encryptedStock, bytes calldata inputProof) external {
        uint64 cents = _cents();
        if (!stock.isOperator(msg.sender, address(this))) revert NotOperator();
        euint64 stockIn = FHE.fromExternal(encryptedStock, inputProof);
        // Nothing is taken unless the pool can pay for all of it.
        euint64 take = FHE.select(FHE.le(_cashFor(stockIn, cents), _cash), stockIn, FHE.asEuint64(0));
        FHE.allowTransient(take, address(stock));
        euint64 moved = stock.confidentialTransferFrom(msg.sender, address(this), take);
        euint64 out = _cashFor(moved, cents);
        FHE.allowTransient(out, address(cash));
        cash.confidentialTransfer(msg.sender, out);
        _stock = _keep(FHE.add(_stock, moved));
        _cash = _keep(FHE.sub(_cash, out));
        emit Swapped(msg.sender, msg.sender, false);
    }

    function _buy(address from, address to, euint64 cashIn) private returns (euint64 moved, euint64 out) {
        uint64 cents = _cents();
        if (!cash.isOperator(from, address(this))) revert NotOperator();
        euint64 wanted = _stockFor(cashIn, cents);
        euint64 take = FHE.select(FHE.le(wanted, _stock), cashIn, FHE.asEuint64(0));
        FHE.allowTransient(take, address(cash));
        // What actually arrived: zero if the trader's balance was short, and then nothing is given either.
        moved = cash.confidentialTransferFrom(from, address(this), take);
        out = FHE.select(FHE.eq(moved, cashIn), wanted, FHE.asEuint64(0));
        FHE.allowTransient(out, address(stock));
        stock.confidentialTransfer(to, out);
        _cash = _keep(FHE.add(_cash, moved));
        _stock = _keep(FHE.sub(_stock, out));
        emit Swapped(from, to, true);
    }

    /// The price in cents, refused when missing or stale.
    function _cents() private view returns (uint64) {
        if (price == 0 || block.timestamp - priceAt > MAX_PRICE_AGE) revert StalePrice();
        return price / 10_000;
    }

    /// Stock tokens (6 decimals) for a stablecoin amount (6 decimals), after the fee.
    function _stockFor(euint64 cashIn, uint64 cents) private returns (euint64) {
        return FHE.div(FHE.mul(cashIn, uint64(100 * (ONE - FEE_BPS))), uint64(cents * ONE));
    }

    /// Stablecoin for a stock amount, after the fee.
    function _cashFor(euint64 stockIn, uint64 cents) private returns (euint64) {
        return FHE.div(FHE.mul(stockIn, uint64(cents * (ONE - FEE_BPS))), uint64(100 * ONE));
    }

    function _keep(euint64 v) private returns (euint64) {
        FHE.allowThis(v);
        FHE.allow(v, owner);
        return v;
    }
}
