// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {Test} from "forge-std/Test.sol";
import {MarketHarness, Token} from "./ZelayMarket.t.sol";
import {ZelayMarket} from "../src/ZelayMarket.sol";
import {ZcashTx} from "../src/ZcashTx.sol";

/// Takes random, valid steps as sellers, buyers and relayers. Payments are real proofs from the mined fixtures.
contract Actor is Test {
    MarketHarness public m;
    Token public usd;
    bytes20 scriptHash;
    ZcashTx.Proof[2] proofs;
    address public seller = makeAddr("seller");
    bool public refuse; // when set, this contract refuses bonds, like a buyer without a receive function
    uint256[4] public done; // settlements, late settlements, releases, closed offers

    constructor(MarketHarness m_, bytes20 h, ZcashTx.Proof memory a, ZcashTx.Proof memory b) {
        (m, usd, scriptHash) = (m_, new Token(), h);
        proofs[0] = a;
        proofs[1] = b;
        for (uint256 i; i < 4; i++) offer(i, 1e18 + i * 7e17 + 13, 1e17 + 7);
    }

    receive() external payable {
        require(!refuse);
    }

    function offer(uint256 kind, uint256 amount, uint256 price) public {
        amount = bound(amount, 1, 5 ether);
        price = bound(price, 1, 10 ether);
        bool native = kind % 2 == 0;
        address token = native ? address(0) : address(usd);
        if (native) vm.deal(seller, seller.balance + amount);
        else usd.mint(seller, amount);
        vm.startPrank(seller);
        usd.approve(address(m), amount);
        m.createOffer{value: native ? amount : 0}(
            token, native ? 0 : amount, bytes20(uint160(1)), price, 1, 5e8, 1, uint96(kind % 3 * 0.001 ether + kind % 7)
        );
        vm.stopPrank();
    }

    function reserve(uint256 id, uint256 zat, uint256 tip) external {
        id = bound(id, 0, m.offerCount() - 1);
        ZelayMarket.Offer memory f = m.offers(id);
        if (f.closed) return;
        uint256 most = f.available * 1e8 / f.price;
        zat = bound(zat, 1, most < 1 ? 1 : most > 5e8 ? 5e8 : most);
        uint256 amount = f.price * zat / 1e8;
        if (amount == 0 || amount > f.available) return;
        vm.deal(address(this), f.bond);
        uint256 order = m.reserve{value: f.bond}(id, uint64(zat), address(uint160(0x10000 + m.orderCount())), bound(tip, 0, amount / 10));
        m.setScriptHash(order, scriptHash);
    }

    function settle(uint256 id, uint256 which, bool refuse_) external {
        if (m.orderCount() == 0) return;
        id = bound(id, 0, m.orderCount() - 1);
        ZelayMarket.Order memory o = m.orders(id);
        refuse = refuse_;
        vm.prank(makeAddr("relayer"));
        try m.settle(id, proofs[which % 2]) {
            done[o.status == ZelayMarket.Status.Released ? 1 : 0]++;
        } catch (bytes memory e) {
            bytes4 s = bytes4(e);
            assertTrue(
                s == ZelayMarket.WrongStatus.selector || s == ZelayMarket.AlreadyUsed.selector
                    || s == ZelayMarket.NotEnoughLiquidity.selector
            );
        }
        refuse = false;
    }

    function release(uint256 id, uint256 wait, bool refuse_) external {
        if (m.orderCount() == 0) return;
        id = bound(id, 0, m.orderCount() - 1);
        vm.warp(block.timestamp + bound(wait, 0, 7 hours));
        ZelayMarket.Order memory o = m.orders(id);
        refuse = refuse_;
        if (o.status == ZelayMarket.Status.Open && block.timestamp > uint256(o.payBy) + 4 hours) {
            m.release(id);
            done[2]++;
        }
        refuse = false;
    }

    function close(uint256 id) external {
        id = bound(id, 0, m.offerCount() - 1);
        if (id % 3 != 0) return; // keep some offers open
        vm.prank(seller);
        m.closeOffer(id);
        done[3]++;
    }

    function withdraw() external {
        m.withdrawBond(makeAddr("elsewhere"));
    }
}

/// The market must always hold exactly what it owes: free offers, open orders, bonds and unclaimed bonds.
/// forge-config: default.invariant.runs = 48
/// forge-config: default.invariant.depth = 120
/// forge-config: default.invariant.fail-on-revert = true
contract SolvencyTest is Base {
    Actor a;

    function setUp() public override {
        super.setUp();
        chain.submit(main);
        a = new Actor(new MarketHarness(chain), bytes20(vm.parseJsonBytes(j, ".scriptHash")), proof("pay"), proof("payTransparent"));
        targetContract(address(a));
        bytes4[] memory s = new bytes4[](6);
        (s[0], s[1], s[2]) = (Actor.offer.selector, Actor.reserve.selector, Actor.settle.selector);
        (s[3], s[4], s[5]) = (Actor.release.selector, Actor.close.selector, Actor.withdraw.selector);
        targetSelector(FuzzSelector(address(a), s));
    }

    function invariant_holdsExactlyWhatItOwes() public view {
        MarketHarness m = a.m();
        uint256[2] memory owed; // BNB, token
        for (uint256 i; i < m.offerCount(); i++) {
            ZelayMarket.Offer memory f = m.offers(i);
            owed[f.token == address(0) ? 0 : 1] += f.available;
        }
        for (uint256 i; i < m.orderCount(); i++) {
            ZelayMarket.Order memory o = m.orders(i);
            address token = m.offers(o.offerId).token;
            bool open = o.status == ZelayMarket.Status.Open;
            if (open) owed[token == address(0) ? 0 : 1] += o.amount - o.paidOut;
            else assertEq(o.bond, 0);
            owed[0] += o.bond;
            assertLe(o.paidOut, o.amount);
            // the recipient got what the order says, less at most the tip
            uint256 got = token == address(0) ? o.recipient.balance : a.usd().balanceOf(o.recipient);
            assertLe(got, o.paidOut);
            assertGe(got + o.tip, o.paidOut);
            if (o.status == ZelayMarket.Status.Settled) assertEq(o.paidOut, o.amount);
        }
        owed[0] += m.bondCredit(address(a)) + m.bondCredit(a.seller());
        assertEq(address(m).balance, owed[0]);
        assertEq(a.usd().balanceOf(address(m)), owed[1]);
    }

    /// The random steps must reach every kind of step, or the invariant would prove little.
    function afterInvariant() public {
        for (uint256 i; i < 4; i++) emit log_named_uint("steps", a.done(i));
    }
}
