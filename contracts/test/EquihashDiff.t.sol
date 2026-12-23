// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Equihash} from "../src/Equihash.sol";
import {EquihashReference} from "./reference/EquihashReference.sol";

contract Both {
    function run(bytes calldata h) external view returns (bool fast, bool simple) {
        fast = Equihash.verify(h);
        simple = EquihashReference.verify(h);
    }
}

/// The optimized verifier must agree with the simple one, above all on solutions that are nearly right.
contract EquihashDiffTest is Test {
    Both both = new Both();
    bytes[] headers;

    function setUp() public {
        headers = vm.parseJsonBytesArray(vm.readFile("test/fixtures/real_headers.json"), ".headers");
    }

    function same(bytes memory b, bool expected) internal view {
        (bool fast, bool simple) = both.run(b);
        assertEq(fast, simple);
        assertEq(fast, expected);
    }

    function test_realHeaders() public view {
        for (uint256 i; i < headers.length; i++) same(headers[i], true);
    }

    /// Swapping two sibling subtrees of 2^level leaves keeps every XOR. Only the order rule rejects it.
    function testFuzz_swappedSubtrees(uint256 which, uint256 level, uint256 at) public view {
        bytes memory b = headers[which % headers.length];
        uint256 n = 1 << (level % 9);
        at = (at % (256 / n)) * 2 * n;
        uint256[] memory idx = unpack(b);
        for (uint256 i; i < n; i++) (idx[at + i], idx[at + n + i]) = (idx[at + n + i], idx[at + i]);
        same(pack(b, idx), false);
    }

    /// Copying a subtree over its sibling makes the XORs vanish. Only order and distinctness reject it.
    function testFuzz_copiedSubtree(uint256 which, uint256 level, uint256 at) public view {
        bytes memory b = headers[which % headers.length];
        uint256 n = 1 << (level % 9);
        at = (at % (256 / n)) * 2 * n;
        uint256[] memory idx = unpack(b);
        for (uint256 i; i < n; i++) idx[at + n + i] = idx[at + i];
        same(pack(b, idx), false);
    }

    function testFuzz_changedIndex(uint256 which, uint256 at, uint256 to) public view {
        bytes memory b = headers[which % headers.length];
        uint256[] memory idx = unpack(b);
        to %= 1 << 21;
        vm.assume(idx[at % 512] != to);
        idx[at % 512] = to;
        same(pack(b, idx), false);
    }

    function test_packing() public view {
        assertEq(keccak256(pack(headers[0], unpack(headers[0]))), keccak256(headers[0]));
    }

    function unpack(bytes memory b) internal pure returns (uint256[] memory idx) {
        idx = new uint256[](512);
        for (uint256 i; i < 512 * 21; i++) {
            idx[i / 21] = (idx[i / 21] << 1) | ((uint8(b[143 + i / 8]) >> (7 - i % 8)) & 1);
        }
    }

    function pack(bytes memory b, uint256[] memory idx) internal pure returns (bytes memory c) {
        c = bytes.concat(b);
        for (uint256 i; i < 1344; i++) c[143 + i] = 0;
        for (uint256 i; i < 512 * 21; i++) {
            if ((idx[i / 21] >> (20 - i % 21)) & 1 != 0) c[143 + i / 8] |= bytes1(uint8(1 << (7 - i % 8)));
        }
    }
}
