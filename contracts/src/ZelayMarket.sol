// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ZcashHeaderChain} from "./ZcashHeaderChain.sol";
import {ZcashTx} from "./ZcashTx.sol";

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

/// @title Zelay: pay any BNB Chain address from shielded ZEC
/// @notice A seller locks BNB or a BEP-20 token at a fixed ZEC price. A buyer reserves part of it for
///         any recipient. The reservation has its own Zcash address: a P2SH script that commits to the
///         order and that only the seller can spend. The buyer sends ZEC there from a shielded balance
///         with an ordinary wallet. Anyone can then prove the payment against ZcashHeaderChain, and the
///         contract pays the recipient. Nobody signs off on it and nobody can redirect it.
contract ZelayMarket {
    struct Offer {
        address seller;
        address token; // zero for native BNB
        bytes20 zecKeyHash; // hash160 of the seller's Zcash public key
        uint256 available; // unreserved token amount
        uint256 price; // token base units per 1 ZEC (1e8 zatoshi)
        uint64 minZat;
        uint64 maxZat;
        uint32 confirmations; // Zcash blocks required, the payment's block included
        uint96 bond; // BNB wei a reservation must post, returned on settlement
        bool closed;
    }

    enum Status {
        None,
        Open,
        Released,
        Settled
    }

    struct Order {
        uint256 offerId;
        address recipient;
        address payer; // posted the bond, gets it back
        uint256 amount; // tokens reserved
        uint256 paidOut; // part of `amount` already paid
        uint256 tip; // part of `amount` for whoever submits the proof
        uint64 zat; // ZEC due
        uint64 paidZat; // ZEC proven so far, capped at `zat`
        uint40 payBy; // pay before this time
        uint96 bond;
        Status status;
        bytes20 scriptHash; // hash160 of the redeem script: the order's Zcash address
    }

    uint256 public constant PAY_WINDOW = 2 hours;
    /// @notice Extra time for confirmations and the proof before a reservation can be released.
    uint256 public constant PROOF_WINDOW = 4 hours;
    /// @notice Most confirmations a seller may ask for, about 40 minutes. Without a limit a seller could
    ///         ask for more than fit in the proof window, collect the ZEC and take the tokens back.
    uint32 public constant MAX_CONFIRMATIONS = 100;
    uint256 internal constant ZAT = 1e8;

    ZcashHeaderChain public immutable chain;

    Offer[] internal _offers;
    Order[] internal _orders;
    uint256 private _lock = 1;

    event OfferCreated(uint256 indexed offerId, address indexed seller, address token, uint256 amount, uint256 price);
    event OfferToppedUp(uint256 indexed offerId, uint256 amount);
    event OfferClosed(uint256 indexed offerId, uint256 returned);
    event OrderReserved(
        uint256 indexed orderId, uint256 indexed offerId, address indexed recipient, uint64 zat, uint256 amount, bytes20 scriptHash
    );
    event OrderReleased(uint256 indexed orderId);
    /// @param shieldedSource true when the ZEC transaction spent no transparent output
    event OrderPaid(
        uint256 indexed orderId, bytes32 indexed zcashTxid, uint256 zat, uint256 paid, bool shieldedSource, bool complete
    );

    error BadParams();
    error NotSeller();
    error OfferIsClosed();
    error OutOfRange();
    error NotEnoughLiquidity();
    error WrongBond();
    error WrongStatus();
    error TooEarly();
    error NotConfirmed(uint256 have, uint256 need);
    error NotInBlock();
    error NoPayment();
    error AlreadyUsed();
    error TransferFailed();
    error Reentrancy();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(ZcashHeaderChain chain_) {
        chain = chain_;
    }

    // --- seller ---

    /// @param amount ignored for native BNB, where msg.value is used
    function createOffer(
        address token,
        uint256 amount,
        bytes20 zecKeyHash,
        uint256 price,
        uint64 minZat,
        uint64 maxZat,
        uint32 confirmations_,
        uint96 bond
    ) external payable nonReentrant returns (uint256 offerId) {
        if (
            zecKeyHash == 0 || price == 0 || minZat == 0 || maxZat < minZat || confirmations_ == 0
                || confirmations_ > MAX_CONFIRMATIONS
        ) revert BadParams();
        amount = _pull(token, amount);
        offerId = _offers.length;
        _offers.push(
            Offer(msg.sender, token, zecKeyHash, amount, price, minZat, maxZat, confirmations_, bond, false)
        );
        emit OfferCreated(offerId, msg.sender, token, amount, price);
    }

    function topUp(uint256 offerId, uint256 amount) external payable nonReentrant {
        Offer storage f = _offers[offerId];
        if (f.closed) revert OfferIsClosed();
        amount = _pull(f.token, amount);
        f.available += amount;
        emit OfferToppedUp(offerId, amount);
    }

    /// @notice Stop new reservations and take back what is not reserved. Open orders stay payable.
    ///         Call again later to collect amounts that were released since.
    function closeOffer(uint256 offerId) external nonReentrant {
        Offer storage f = _offers[offerId];
        if (msg.sender != f.seller) revert NotSeller();
        uint256 amount = f.available;
        f.closed = true;
        f.available = 0;
        emit OfferClosed(offerId, amount);
        _push(f.token, f.seller, amount);
    }

    // --- buyer ---

    /// @notice Reserve tokens for `recipient`. Anyone can call this for anyone, so the recipient can be
    ///         a fresh address that holds no BNB.
    function reserve(uint256 offerId, uint64 zat, address recipient, uint256 tip)
        external
        payable
        nonReentrant
        returns (uint256 orderId)
    {
        Offer storage f = _offers[offerId];
        if (f.closed) revert OfferIsClosed();
        if (zat < f.minZat || zat > f.maxZat) revert OutOfRange();
        if (msg.value != f.bond) revert WrongBond();
        uint256 amount = f.price * zat / ZAT;
        if (recipient == address(0) || amount == 0 || tip > amount / 10) revert BadParams();
        if (amount > f.available) revert NotEnoughLiquidity();
        f.available -= amount;

        orderId = _orders.length;
        bytes20 scriptHash = _hash160(_redeemScript(orderId, recipient, f.zecKeyHash));
        _orders.push(
            Order(
                offerId,
                recipient,
                msg.sender,
                amount,
                0,
                tip,
                zat,
                0,
                uint40(block.timestamp + PAY_WINDOW),
                uint96(msg.value),
                Status.Open,
                scriptHash
            )
        );
        emit OrderReserved(orderId, offerId, recipient, zat, amount, scriptHash);
    }

    /// @notice Prove a ZEC payment and pay the recipient. Permissionless.
    /// @dev Each payment settles pro rata until the order is full, so sending dust to an order's address
    ///      cannot close it. ZEC beyond the agreed amount buys nothing. A payment that arrives after
    ///      release still settles while the offer has funds.
    function settle(uint256 orderId, ZcashTx.Proof calldata p) external nonReentrant {
        Order storage o = _orders[orderId];
        if (o.status != Status.Open && o.status != Status.Released) revert WrongStatus();
        Offer storage f = _offers[o.offerId];

        (bytes32 id, uint256 zat, bool shielded) = _verify(p, o.scriptHash, f.confirmations);
        if (usedTx[orderId][id]) revert AlreadyUsed();
        usedTx[orderId][id] = true;

        uint256 paidZat = o.paidZat + zat;
        if (paidZat > o.zat) paidZat = o.zat;
        uint256 paidOut = o.amount * paidZat / o.zat;
        uint256 paid = paidOut - o.paidOut;
        uint256 tip = o.tip * paid / o.amount;
        o.paidZat = uint64(paidZat);
        o.paidOut = paidOut;

        if (o.status == Status.Released) {
            if (paid > f.available) revert NotEnoughLiquidity();
            f.available -= paid;
        }
        bool complete = paidZat == o.zat;
        uint256 bond;
        if (complete) {
            bond = o.bond;
            o.bond = 0;
            o.status = Status.Settled;
        }
        emit OrderPaid(orderId, id, zat, paid, shielded, complete);

        address token = f.token;
        _push(token, o.recipient, paid - tip);
        _push(token, msg.sender, tip);
        _returnBond(o.payer, bond);
    }

    /// @notice Return the unpaid part of an expired reservation to the offer. The seller keeps the same
    ///         share of the bond.
    function release(uint256 orderId) external nonReentrant {
        Order storage o = _orders[orderId];
        if (o.status != Status.Open) revert WrongStatus();
        if (block.timestamp <= uint256(o.payBy) + PROOF_WINDOW) revert TooEarly();
        Offer storage f = _offers[o.offerId];
        o.status = Status.Released;
        f.available += o.amount - o.paidOut;
        uint256 bond = o.bond;
        o.bond = 0;
        emit OrderReleased(orderId);
        uint256 back = bond * o.paidZat / o.zat;
        _returnBond(o.payer, back);
        _returnBond(f.seller, bond - back);
    }

    /// @notice Zcash transactions already counted for an order.
    mapping(uint256 orderId => mapping(bytes32 zcashTxid => bool)) public usedTx;

    /// @notice Bonds that could not be delivered, claimable to any address by their owner.
    mapping(address => uint256) public bondCredit;

    function withdrawBond(address to) external nonReentrant {
        uint256 amount = bondCredit[msg.sender];
        bondCredit[msg.sender] = 0;
        if (!_sendBNB(to, amount)) revert TransferFailed();
    }

    // --- views ---

    function offerCount() external view returns (uint256) {
        return _offers.length;
    }

    function orderCount() external view returns (uint256) {
        return _orders.length;
    }

    function offers(uint256 id) external view returns (Offer memory) {
        return _offers[id];
    }

    function orders(uint256 id) external view returns (Order memory) {
        return _orders[id];
    }

    /// @notice The script the seller needs, with their Zcash key, to spend the ZEC of an order.
    function redeemScript(uint256 orderId) external view returns (bytes memory) {
        Order storage o = _orders[orderId];
        return _redeemScript(orderId, o.recipient, _offers[o.offerId].zecKeyHash);
    }

    /// @notice Dry run of a proof. Reverts for the same reasons `settle` would.
    function checkPayment(uint256 orderId, ZcashTx.Proof calldata p)
        external
        view
        returns (bytes32 zcashTxid, uint256 zat, bool shieldedSource)
    {
        Order storage o = _orders[orderId];
        return _verify(p, o.scriptHash, _offers[o.offerId].confirmations);
    }

    // --- internals ---

    function _verify(ZcashTx.Proof calldata p, bytes20 scriptHash, uint256 need)
        internal
        view
        returns (bytes32 id, uint256 zat, bool shielded)
    {
        // The hash commits to the whole header, so a match with the light client makes it authentic.
        uint256 have = chain.confirmations(chain.hashHeader(p.blockHeader));
        if (have < need || have == 0) revert NotConfirmed(have, need);
        id = ZcashTx.txid(p);
        if (ZcashTx.merkleRoot(id, p.txIndex, p.merklePath) != bytes32(p.blockHeader[36:68])) revert NotInBlock();
        zat = ZcashTx.valueToP2SH(p.outputs, scriptHash);
        if (zat == 0) revert NoPayment();
        shielded = ZcashTx.fromShieldedPool(p);
    }

    /// @dev <32-byte order commitment> OP_DROP OP_DUP OP_HASH160 <key hash> OP_EQUALVERIFY OP_CHECKSIG
    function _redeemScript(uint256 orderId, address recipient, bytes20 keyHash) internal view returns (bytes memory) {
        bytes32 commitment = keccak256(abi.encode(block.chainid, address(this), orderId, recipient));
        return abi.encodePacked(hex"20", commitment, hex"7576a914", keyHash, hex"88ac");
    }

    function _hash160(bytes memory b) internal pure returns (bytes20) {
        return ripemd160(abi.encodePacked(sha256(b)));
    }

    function _pull(address token, uint256 amount) internal returns (uint256) {
        if (token == address(0)) {
            if (msg.value == 0) revert BadParams();
            return msg.value;
        }
        if (msg.value != 0 || token.code.length == 0) revert BadParams();
        uint256 before = IERC20(token).balanceOf(address(this));
        _callToken(token, abi.encodeCall(IERC20.transferFrom, (msg.sender, address(this), amount)));
        amount = IERC20(token).balanceOf(address(this)) - before; // fee-on-transfer safe
        if (amount == 0) revert BadParams();
        return amount;
    }

    function _push(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (token == address(0)) {
            if (!_sendBNB(to, amount)) revert TransferFailed();
        } else {
            _callToken(token, abi.encodeCall(IERC20.transfer, (to, amount)));
        }
    }

    function _callToken(address token, bytes memory data) internal {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _sendBNB(address to, uint256 amount) internal returns (bool ok) {
        (ok,) = to.call{value: amount}("");
    }

    /// @dev Nobody can block a settlement or a release by refusing a bond: it is kept as a credit.
    function _returnBond(address who, uint256 amount) internal {
        if (amount != 0 && !_sendBNB(who, amount)) bondCredit[who] += amount;
    }
}
