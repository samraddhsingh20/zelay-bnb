// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {console2} from "forge-std/Test.sol";
import {ZelayMarket} from "../src/ZelayMarket.sol";
import {ZcashHeaderChain} from "../src/ZcashHeaderChain.sol";
import {ZcashTx} from "../src/ZcashTx.sol";

contract Token {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    // Returns nothing, like USDT on some chains.
    function transfer(address to, uint256 a) external {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
    }

    function transferFrom(address f, address to, uint256 a) external {
        allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[to] += a;
    }
}

/// Lets tests point an order at the script hash used in the mined fixtures. Nothing else changes.
contract MarketHarness is ZelayMarket {
    constructor(ZcashHeaderChain c) ZelayMarket(c) {}

    function setScriptHash(uint256 id, bytes20 h) external {
        _orders[id].scriptHash = h;
    }
}

contract Refuser {
    function reserve(ZelayMarket m, uint256 offer, uint64 zat, address to) external payable returns (uint256) {
        return m.reserve{value: msg.value}(offer, zat, to, 0);
    }
}

contract Reenter {
    MarketHarness m;
    ZcashTx.Proof p;
    bool public blocked;

    constructor(MarketHarness m_) {
        m = m_;
    }

    function arm(ZcashTx.Proof memory p_) external {
        p = p_;
    }

    receive() external payable {
        try m.settle(0, p) {} catch (bytes memory e) {
            blocked = bytes4(e) == ZelayMarket.Reentrancy.selector;
        }
    }
}

contract ZelayMarketTest is Base {
    MarketHarness m;
    Token usd;
    address seller = makeAddr("seller");
    address buyer = makeAddr("buyer");
    address fresh = makeAddr("fresh recipient");
    address relayer = makeAddr("relayer");
    bytes20 constant KEY = bytes20(uint160(0x1234));
    bytes20 scriptHash;
    uint96 constant BOND = 0.001 ether;

    function setUp() public override {
        super.setUp();
        scriptHash = bytes20(vm.parseJsonBytes(j, ".scriptHash"));
        m = new MarketHarness(chain);
        usd = new Token();
        vm.deal(seller, 100 ether);
        vm.deal(buyer, 1 ether);
        vm.prank(seller);
        // 0.5 BNB per ZEC, 6 confirmations
        m.createOffer{value: 10 ether}(address(0), 0, KEY, 0.5 ether, 1e6, 20e8, 6, BOND);
    }

    function reserve(uint64 zat, uint256 tip) internal returns (uint256 id) {
        vm.prank(buyer);
        id = m.reserve{value: BOND}(0, zat, fresh, tip);
        m.setScriptHash(id, scriptHash);
    }

    function test_shieldedPaymentPaysFreshAddress() public {
        uint256 id = reserve(0.5e8, 0.01 ether);
        chain.submit(main); // payment in block 3 of 12: 10 confirmations
        ZcashTx.Proof memory p = proof("pay");
        vm.expectEmit();
        emit ZelayMarket.OrderPaid(id, vm.parseJsonBytes32(j, ".pay.txid"), 0.5e8, 0.25 ether, true, true);
        vm.prank(relayer);
        uint256 g = gasleft();
        m.settle(id, p);
        console2.log("settle gas", g - gasleft());
        assertEq(fresh.balance, 0.24 ether);
        assertEq(relayer.balance, 0.01 ether);
        assertEq(buyer.balance, 1 ether); // bond is back
        assertEq(m.offers(0).available, 9.75 ether);
        assertEq(address(m).balance, 9.75 ether);
    }

    function test_reportsTransparentSource() public {
        uint256 id = reserve(0.7e8, 0);
        chain.submit(main);
        (bytes32 txid, uint256 zat, bool shielded) = m.checkPayment(id, proof("payTransparent"));
        assertEq(txid, vm.parseJsonBytes32(j, ".payTransparent.txid"));
        assertEq(zat, 0.7e8);
        assertFalse(shielded);
        (,, shielded) = m.checkPayment(id, proof("pay"));
        assertTrue(shielded);
    }

    function test_sellerCannotAskForUnreachableConfirmations() public {
        uint32 most = m.MAX_CONFIRMATIONS();
        m.createOffer{value: 1 ether}(address(0), 0, KEY, 1, 1, 1, most, 0);
        vm.expectRevert(ZelayMarket.BadParams.selector);
        m.createOffer{value: 1 ether}(address(0), 0, KEY, 1, 1, 1, most + 1, 0);
        // the longest wait leaves most of the proof window to a buyer who paid at the last moment
        assertLt(uint256(most) * 25 seconds, m.PROOF_WINDOW() / 4);
    }

    function test_needsConfirmations() public {
        uint256 id = reserve(0.5e8, 0);
        ZcashTx.Proof memory p = proof("pay");
        vm.expectRevert(abi.encodeWithSelector(ZelayMarket.NotConfirmed.selector, 0, 6));
        m.settle(id, p);
        chain.submit(cut(main, 0, 7));
        vm.expectRevert(abi.encodeWithSelector(ZelayMarket.NotConfirmed.selector, 5, 6));
        m.settle(id, p);
        chain.submit(cut(main, 7, 8));
        m.settle(id, p);
    }

    function test_reorgedPaymentDoesNotCount() public {
        uint256 id = reserve(0.5e8, 0);
        chain.submit(cut(main, 0, 6));
        chain.submit(fork_);
        ZcashTx.Proof memory p = proof("pay");
        vm.expectRevert(abi.encodeWithSelector(ZelayMarket.NotConfirmed.selector, 0, 6));
        m.settle(id, p);
    }

    function test_partialPaymentsAddUpAndDustCannotCloseAnOrder() public {
        uint256 id = reserve(1e8, 0); // 0.5 BNB, paid as 0.5 + 0.7 ZEC
        chain.submit(main);
        ZcashTx.Proof memory a = proof("pay");
        ZcashTx.Proof memory b = proof("payTransparent");
        m.settle(id, a);
        assertEq(fresh.balance, 0.25 ether);
        assertEq(uint8(m.orders(id).status), uint8(ZelayMarket.Status.Open));
        vm.expectRevert(ZelayMarket.AlreadyUsed.selector);
        m.settle(id, a);
        m.settle(id, b);
        assertEq(fresh.balance, 0.5 ether); // capped at the reserved amount
        assertEq(buyer.balance, 1 ether);
        vm.expectRevert(ZelayMarket.WrongStatus.selector);
        m.settle(id, b);
    }

    function test_releaseSplitsBondAndLatePaymentStillSettles() public {
        uint256 id = reserve(1e8, 0);
        chain.submit(main);
        m.settle(id, proof("pay"));
        vm.expectRevert(ZelayMarket.TooEarly.selector);
        m.release(id);
        vm.warp(block.timestamp + 6 hours + 1);
        uint256 before = seller.balance;
        m.release(id);
        assertEq(seller.balance - before, BOND / 2);
        assertEq(buyer.balance, 1 ether - BOND / 2);
        assertEq(m.offers(0).available, 9.75 ether);
        m.settle(id, proof("payTransparent"));
        assertEq(fresh.balance, 0.5 ether);
        assertEq(m.offers(0).available, 9.5 ether);
    }

    function test_closedOfferKeepsOpenOrdersFunded() public {
        uint256 id = reserve(0.5e8, 0);
        vm.expectRevert(ZelayMarket.NotSeller.selector);
        m.closeOffer(0);
        vm.prank(seller);
        m.closeOffer(0);
        assertEq(address(m).balance, 0.25 ether + BOND);
        chain.submit(main);
        m.settle(id, proof("pay"));
        assertEq(fresh.balance, 0.25 ether);
        assertEq(address(m).balance, 0);
        vm.expectRevert(ZelayMarket.OfferIsClosed.selector);
        this.reserveExternal();
    }

    function reserveExternal() external {
        reserve(0.5e8, 0);
    }

    function test_rejectsForgedProofs() public {
        uint256 id = reserve(0.5e8, 0);
        chain.submit(main);

        ZcashTx.Proof memory p = proof("pay");
        p.outputs[0] = 0xff; // claim more ZEC
        vm.expectRevert(ZelayMarket.NotInBlock.selector);
        m.settle(id, p);

        p = proof("pay");
        p.prevoutsDigest = bytes32(uint256(1)); // lie about the source
        vm.expectRevert(ZelayMarket.NotInBlock.selector);
        m.settle(id, p);

        p = proof("pay");
        p.txIndex = 1 + (1 << 60); // index beyond the tree
        vm.expectRevert(ZcashTx.BadMerklePath.selector);
        m.settle(id, p);

        p = proof("pay");
        p.txHeader[0] = 0x08; // unknown version
        vm.expectRevert(ZcashTx.UnsupportedVersion.selector);
        m.settle(id, p);

        p = proof("pay");
        p.blockHeader = cut(main, 3, 4); // a different real block
        vm.expectRevert(ZelayMarket.NotInBlock.selector);
        m.settle(id, p);

        p = proof("filler"); // in the block, but pays someone else
        vm.expectRevert(ZelayMarket.NoPayment.selector);
        m.settle(id, p);
    }

    function test_eachOrderHasItsOwnAddress() public {
        vm.startPrank(buyer);
        uint256 a = m.reserve{value: BOND}(0, 1e8, fresh, 0);
        uint256 b = m.reserve{value: BOND}(0, 1e8, fresh, 0);
        vm.stopPrank();
        assertTrue(m.orders(a).scriptHash != m.orders(b).scriptHash);
        bytes memory s = m.redeemScript(a);
        assertEq(s.length, 59);
        assertEq(ripemd160(abi.encodePacked(sha256(s))), m.orders(a).scriptHash);
    }

    function test_tokenOffers() public {
        usd.mint(seller, 1000e18);
        vm.startPrank(seller);
        usd.approve(address(m), 1000e18);
        uint256 f = m.createOffer(address(usd), 600e18, KEY, 400e18, 1e6, 20e8, 6, 0);
        m.topUp(f, 400e18);
        vm.stopPrank();
        uint256 id = m.reserve(f, 0.5e8, fresh, 2e18);
        m.setScriptHash(id, scriptHash);
        chain.submit(main);
        vm.prank(relayer);
        m.settle(id, proof("pay"));
        assertEq(usd.balanceOf(fresh), 198e18);
        assertEq(usd.balanceOf(relayer), 2e18);
    }

    function test_limits() public {
        vm.startPrank(buyer);
        vm.expectRevert(ZelayMarket.WrongBond.selector);
        m.reserve(0, 1e8, fresh, 0);
        vm.expectRevert(ZelayMarket.OutOfRange.selector);
        m.reserve{value: BOND}(0, 1, fresh, 0);
        vm.expectRevert(ZelayMarket.BadParams.selector);
        m.reserve{value: BOND}(0, 1e8, fresh, 0.06 ether);
        m.reserve{value: BOND}(0, 20e8, fresh, 0);
        vm.expectRevert(ZelayMarket.NotEnoughLiquidity.selector);
        m.reserve{value: BOND}(0, 1e8, fresh, 0);
    }

    function test_payerThatRefusesBnbCannotBlockSettlement() public {
        Refuser r = new Refuser();
        vm.deal(address(this), BOND);
        uint256 id = r.reserve{value: BOND}(m, 0, 0.5e8, fresh);
        m.setScriptHash(id, scriptHash);
        chain.submit(main);
        m.settle(id, proof("pay"));
        assertEq(m.bondCredit(address(r)), BOND);
        vm.prank(address(r));
        m.withdrawBond(buyer);
        assertEq(buyer.balance, 1 ether + BOND);
    }

    function test_recipientCannotReenter() public {
        Reenter r = new Reenter(m);
        vm.prank(buyer);
        m.reserve{value: BOND}(0, 1e8, address(r), 0);
        m.setScriptHash(0, scriptHash);
        r.arm(proof("payTransparent"));
        chain.submit(main);
        m.settle(0, proof("pay"));
        assertTrue(r.blocked());
        assertEq(address(r).balance, 0.25 ether);
    }

    // --- attacks on the order flow ---

    /// A payment made for one order is worthless for another, even one with the same recipient, amount and offer.
    function test_proofCannotSettleAnotherOrder() public {
        vm.prank(buyer);
        uint256 other = m.reserve{value: BOND}(0, 0.5e8, fresh, 0); // keeps its own address
        uint256 id = reserve(0.5e8, 0);
        chain.submit(main);
        ZcashTx.Proof memory p = proof("pay");
        vm.expectRevert(ZelayMarket.NoPayment.selector);
        m.settle(other, p);
        m.settle(id, p);
        vm.expectRevert(ZelayMarket.NoPayment.selector);
        m.settle(other, p);
        vm.expectRevert(ZelayMarket.WrongStatus.selector);
        m.settle(id, p);
        assertEq(fresh.balance, 0.25 ether);
    }

    /// The same payment again, presented with another path or index, still has the same transaction id.
    function test_replayWithAnotherIndexOrPathFails() public {
        uint256 id = reserve(1e8, 0);
        chain.submit(main);
        ZcashTx.Proof memory p = proof("pay");
        m.settle(id, p);
        for (uint256 i; i < 4; i++) {
            ZcashTx.Proof memory q = proof("pay");
            q.txIndex = i;
            vm.expectRevert(i == p.txIndex ? ZelayMarket.AlreadyUsed.selector : ZelayMarket.NotInBlock.selector);
            m.settle(id, q);
        }
        ZcashTx.Proof memory longer = proof("pay");
        longer.merklePath = new bytes32[](p.merklePath.length + 1);
        for (uint256 i; i < p.merklePath.length; i++) longer.merklePath[i] = p.merklePath[i];
        vm.expectRevert(ZelayMarket.NotInBlock.selector);
        m.settle(id, longer);
        assertEq(fresh.balance, 0.25 ether);
    }

    function test_wrongAmounts() public {
        // too much ZEC: the recipient gets what was reserved and no more
        uint256 small = reserve(0.1e8, 0);
        chain.submit(main);
        m.settle(small, proof("pay"));
        assertEq(fresh.balance, 0.05 ether);
        // too little: a share, and the reservation stays open for the rest
        uint256 large = reserve(2e8, 0);
        m.settle(large, proof("pay"));
        assertEq(fresh.balance, 0.05 ether + 0.25 ether);
        assertEq(uint8(m.orders(large).status), uint8(ZelayMarket.Status.Open));
        assertEq(m.orders(large).paidZat, 0.5e8);
    }

    function test_releaseExactlyWhenTheTimeIsUp() public {
        uint256 id = reserve(0.5e8, 0);
        vm.warp(uint256(m.orders(id).payBy) + m.PROOF_WINDOW());
        vm.expectRevert(ZelayMarket.TooEarly.selector);
        m.release(id);
        skip(1);
        uint256 before = seller.balance;
        m.release(id);
        assertEq(seller.balance - before, BOND); // nothing was paid, so the seller keeps the whole bond
        assertEq(m.offers(0).available, 10 ether);
        vm.expectRevert(ZelayMarket.WrongStatus.selector);
        m.release(id);
    }

    /// Until the deadline passes the seller cannot get reserved tokens out in any way.
    function test_sellerCannotTakeReservedTokens() public {
        uint256 id = reserve(0.5e8, 0);
        vm.startPrank(seller);
        m.closeOffer(0);
        m.closeOffer(0);
        vm.expectRevert(ZelayMarket.TooEarly.selector);
        m.release(id);
        m.withdrawBond(seller);
        vm.stopPrank();
        assertEq(address(m).balance, 0.25 ether + BOND);
    }

    /// A late payment never takes tokens that another buyer has reserved.
    function test_latePaymentCannotTakeAnotherBuyersTokens() public {
        uint256 late = reserve(0.5e8, 0);
        vm.warp(block.timestamp + 6 hours + 1);
        m.release(late);
        vm.prank(buyer);
        m.reserve{value: BOND}(0, 20e8, makeAddr("other"), 0); // the whole offer
        assertEq(m.offers(0).available, 0);
        chain.submit(main);
        ZcashTx.Proof memory p = proof("pay");
        vm.expectRevert(ZelayMarket.NotEnoughLiquidity.selector);
        m.settle(late, p);
        // once the offer has funds again, the same proof still works
        vm.deal(address(this), 1 ether);
        m.topUp{value: 1 ether}(0, 0);
        m.settle(late, p);
        assertEq(fresh.balance, 0.25 ether);
        assertEq(m.offers(0).available, 0.75 ether);
    }

    function test_unknownOrdersAndOffers() public {
        vm.expectRevert();
        m.reserve{value: 0}(7, 1e8, fresh, 0);
        vm.expectRevert();
        m.release(7);
        ZcashTx.Proof memory p = proof("pay");
        vm.expectRevert();
        m.settle(7, p);
        vm.expectRevert(ZelayMarket.BadParams.selector);
        m.reserve{value: BOND}(0, 1e8, address(0), 0);
    }

    receive() external payable {}
}
