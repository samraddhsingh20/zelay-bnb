// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ZcashTx} from "../src/ZcashTx.sol";
import {Blake2b} from "../src/Blake2b.sol";

contract TxHarness {
    function txid(ZcashTx.Proof calldata p) external view returns (bytes32) {
        return ZcashTx.txid(p);
    }

    function value(bytes calldata outputs, bytes20 h) external pure returns (uint256) {
        return ZcashTx.valueToP2SH(outputs, h);
    }

    function blake(bytes16 personal, bytes calldata data) external view returns (bytes32) {
        return Blake2b.hash(personal, data);
    }

    function constants() external view returns (bool) {
        return ZcashTx.NO_INPUTS == Blake2b.hash("ZTxIdPrevoutHash", "")
            && ZcashTx.NO_PQ == Blake2b.hash("ZTxIdPqTrnspHash", hex"0000");
    }
}

contract ZcashTxTest is Test {
    TxHarness h = new TxHarness();

    /// Every official ZIP 244, ZIP 229 and ZIP 248 vector that has a transparent part.
    function test_officialVectors() public view {
        string memory j = vm.readFile("test/fixtures/tx_vectors.json");
        bytes[] memory txHeader = vm.parseJsonBytesArray(j, ".txHeader");
        bytes32[] memory prevouts = vm.parseJsonBytes32Array(j, ".prevoutsDigest");
        bytes32[] memory sequence = vm.parseJsonBytes32Array(j, ".sequenceDigest");
        bytes[] memory outputs = vm.parseJsonBytesArray(j, ".outputs");
        bytes[] memory tail = vm.parseJsonBytesArray(j, ".transparentTail");
        bytes[] memory rest = vm.parseJsonBytesArray(j, ".rest");
        bytes32[] memory expected = vm.parseJsonBytes32Array(j, ".txid");
        uint256[8] memory seen;
        for (uint256 i; i < expected.length; i++) {
            ZcashTx.Proof memory p;
            p.txHeader = txHeader[i];
            p.prevoutsDigest = prevouts[i];
            p.sequenceDigest = sequence[i];
            p.outputs = outputs[i];
            p.transparentTail = tail[i];
            p.rest = rest[i];
            assertEq(h.txid(p), expected[i]);
            seen[uint8(txHeader[i][0])]++;
        }
        assertGt(seen[5], 0);
        assertGt(seen[6], 0);
        assertGt(seen[7], 0);
    }

    function test_constants() public view {
        assertTrue(h.constants());
    }

    function test_sumsOnlyMatchingOutputs() public view {
        bytes20 a = bytes20(uint160(1));
        bytes memory toA = abi.encodePacked(hex"a914", a, hex"87");
        bytes memory outs = abi.encodePacked(
            hex"0100000000000000", hex"17", toA, // 1 zat to us
            hex"0002000000000000", hex"17", hex"a914", bytes20(uint160(2)), hex"87", // someone else
            hex"0000010000000000", hex"17", toA // 65536 zat to us
        );
        assertEq(h.value(outs, a), 65537);
    }

    function test_rejectsMalformedOutputs() public {
        vm.expectRevert(ZcashTx.BadOutputs.selector);
        h.value(hex"01000000", 0);
        vm.expectRevert(ZcashTx.BadOutputs.selector);
        h.value(hex"010000000000000017a914", 0);
        vm.expectRevert(ZcashTx.BadOutputs.selector);
        h.value(hex"0100000000000000fe00000000", 0);
    }
}
