// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/**
 * A confidential test stock token for BNB Chain testnet: balances and transfer amounts are encrypted (the ERC-7984
 * transfer interface). It stands in for a confidential wrapper of one of Binance's stock tokens, which exist on
 * mainnet only. Anyone can mint a limited test amount. It has no value.
 */
contract SealedStock is ZamaBscConfig {
    string public name;
    string public symbol;
    uint8 public constant decimals = 6;
    uint64 public constant MINT_LIMIT = 1_000 * 1e6; // per call

    mapping(address => euint64) private _balances;
    mapping(address => mapping(address => uint48)) private _operators;

    event OperatorSet(address indexed holder, address indexed operator, uint48 until);
    event ConfidentialTransfer(address indexed from, address indexed to, euint64 indexed amount);

    error MintTooLarge();
    error NotAllowedOnAmount();
    error NotOperator();
    error BadReceiver();

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
    }

    /// Test mint: the amount is public here (it is a faucet); what the holder does with it afterwards is not.
    function mint(uint64 amount) external {
        if (amount > MINT_LIMIT) revert MintTooLarge();
        _set(msg.sender, FHE.add(_balances[msg.sender], amount));
    }

    function confidentialBalanceOf(address holder) external view returns (euint64) {
        return _balances[holder];
    }

    function setOperator(address operator, uint48 until) external {
        _operators[msg.sender][operator] = until;
        emit OperatorSet(msg.sender, operator, until);
    }

    function isOperator(address holder, address spender) public view returns (bool) {
        return holder == spender || block.timestamp <= _operators[holder][spender];
    }

    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64) {
        return _move(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof));
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64) {
        if (!FHE.isSenderAllowed(amount)) revert NotAllowedOnAmount();
        return _move(msg.sender, to, amount);
    }

    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64) {
        if (!FHE.isSenderAllowed(amount)) revert NotAllowedOnAmount();
        if (!isOperator(from, msg.sender)) revert NotOperator();
        return _move(from, to, amount);
    }

    /// Moves `amount` if the sender has it, nothing otherwise; returns what moved.
    function _move(address from, address to, euint64 amount) private returns (euint64 moved) {
        if (to == address(0)) revert BadReceiver();
        euint64 balance = _balances[from];
        moved = FHE.select(FHE.le(amount, balance), amount, FHE.asEuint64(0));
        _set(from, FHE.sub(balance, moved));
        _set(to, FHE.add(_balances[to], moved));
        FHE.allowThis(moved);
        FHE.allow(moved, from);
        FHE.allow(moved, to);
        FHE.allowTransient(moved, msg.sender);
        emit ConfidentialTransfer(from, to, moved);
    }

    function _set(address holder, euint64 balance) private {
        _balances[holder] = balance;
        FHE.allowThis(balance);
        FHE.allow(balance, holder);
    }
}
