// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {console2} from "forge-std/Test.sol";
import {ZcashHeaderChain} from "../src/ZcashHeaderChain.sol";
import {Difficulty} from "../src/Difficulty.sol";

contract DifficultyHarness {
    /// Same steps as ZcashHeaderChain for one candidate block.
    function next(uint256[] memory times, uint256[] memory bits, uint256 w, uint256 spacing, uint256 limit)
        external
        pure
        returns (uint32)
    {
        uint256 q;
        uint256 r;
        for (uint256 i = times.length - w; i < times.length; i++) {
            uint256 t = Difficulty.toTarget(uint32(bits[i]));
            q += t / w;
            r += t % w;
        }
        uint256 newer = Difficulty.median11(times, times.length - 11);
        uint256 older = Difficulty.median11(times, times.length - w - 11);
        return Difficulty.nextBits(q + r / w, newer, older, w * spacing, limit);
    }

    function compactRoundTrip(uint256 t) external pure returns (uint256) {
        return Difficulty.toTarget(Difficulty.toCompact(t));
    }
}

contract ZcashHeaderChainTest is Base {
    DifficultyHarness d = new DifficultyHarness();

    function test_followsChain() public {
        assertEq(chain.submit(cut(main, 0, 5)), 5);
        assertEq(chain.tipHeight(), 1005);
        assertEq(chain.tip(), hashOf(main, 4));
        assertEq(chain.submit(cut(main, 5, 12)), 7);
        assertEq(chain.tipHeight(), 1012);
        assertEq(chain.confirmations(hashOf(main, 0)), 12);
        assertEq(chain.confirmations(hashOf(main, 11)), 1);
        assertEq(chain.canonical(1003), hashOf(main, 2));
    }

    /// The result must not depend on how relayers batch headers.
    function testFuzz_batchingDoesNotMatter(uint256 a, uint256 b) public {
        a = bound(a, 1, 10);
        b = bound(b, a + 1, 11);
        chain.submit(cut(main, 0, a));
        chain.submit(cut(main, a, b));
        chain.submit(cut(main, b, 12));
        assertEq(chain.tip(), hashOf(main, 11));
    }

    function test_skipsKnownHeaders() public {
        chain.submit(cut(main, 0, 5));
        assertEq(chain.submit(cut(main, 0, 5)), 0);
        assertEq(chain.submit(cut(main, 2, 8)), 3);
        assertEq(chain.tipHeight(), 1008);
    }

    function test_reorgToMoreWork() public {
        chain.submit(cut(main, 0, 6));
        bytes32 orphan = hashOf(main, 4);
        assertEq(chain.confirmations(orphan), 2);
        chain.submit(cut(fork_, 0, 3)); // less work so far
        assertEq(chain.tip(), hashOf(main, 5));
        chain.submit(cut(fork_, 3, 6));
        assertEq(chain.tip(), hashOf(fork_, 5));
        assertEq(chain.tipHeight(), 1008);
        assertEq(chain.confirmations(orphan), 0);
        assertEq(chain.confirmations(hashOf(main, 1)), 7); // shared part stays
        // and back again
        chain.submit(cut(main, 6, 12));
        assertEq(chain.tip(), hashOf(main, 11));
        assertEq(chain.confirmations(orphan), 8);
        assertEq(chain.confirmations(hashOf(fork_, 5)), 0);
    }

    function test_rejectsUnknownParentAndGaps() public {
        vm.expectRevert(abi.encodeWithSelector(ZcashHeaderChain.UnknownParent.selector, hashOf(main, 0)));
        chain.submit(cut(main, 1, 3));
        vm.expectRevert(ZcashHeaderChain.NotConsecutive.selector);
        chain.submit(bytes.concat(cut(main, 0, 1), cut(main, 2, 3)));
        vm.expectRevert(ZcashHeaderChain.BadLength.selector);
        chain.submit(hex"00");
    }

    function test_rejectsWrongDifficulty() public {
        bytes memory easy = vm.parseJsonBytes(j, ".easy");
        vm.expectPartialRevert(ZcashHeaderChain.WrongDifficulty.selector);
        chain.submit(easy);
    }

    function test_rejectsFutureBlocks() public {
        vm.warp(1_800_000_000 - 3 hours);
        vm.expectRevert(ZcashHeaderChain.BadTime.selector);
        chain.submit(cut(main, 0, 1));
    }

    /// Whatever byte of a header is changed, the contract refuses it.
    function testFuzz_rejectsTampering(uint256 pos, uint8 flip) public {
        vm.assume(flip != 0);
        bytes memory h = cut(main, 0, 1);
        pos = pos % L;
        h[pos] = bytes1(uint8(h[pos]) ^ flip);
        vm.expectRevert();
        chain.submit(h);
    }

    /// Random histories against an independent implementation in TypeScript, with post-NU7 parameters.
    function test_difficultyMatchesReference() public view {
        string memory f = vm.readFile("test/fixtures/difficulty.json");
        uint256 limit = vm.parseJsonUint(f, ".powLimit");
        uint256[] memory expected = vm.parseJsonUintArray(f, ".expected");
        for (uint256 i; i < expected.length; i++) {
            string memory n = vm.toString(i);
            uint256[] memory times = vm.parseJsonUintArray(f, string.concat(".times[", n, "]"));
            uint256[] memory bits = vm.parseJsonUintArray(f, string.concat(".bits[", n, "]"));
            assertEq(d.next(times, bits, 102, 25, limit), expected[i]);
        }
    }

    function testFuzz_compactIsStableAndRoundsDown(uint256 t) public view {
        t = bound(t, 1, type(uint256).max >> 5);
        uint256 once = d.compactRoundTrip(t);
        assertLe(once, t);
        assertGt(once, t - t / 2 ** 15 - 1);
        assertEq(d.compactRoundTrip(once), once);
    }

    function test_gas() public {
        bytes memory one = cut(main, 0, 1);
        bytes memory ten = cut(main, 1, 11);
        uint256 g = gasleft();
        chain.submit(one);
        console2.log("1 header ", g - gasleft());
        g = gasleft();
        chain.submit(ten);
        console2.log("10 headers", g - gasleft());
    }
}
