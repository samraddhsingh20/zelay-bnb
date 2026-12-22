// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {Equihash} from "../src/Equihash.sol";

contract EquihashHarness {
    function verify(bytes calldata h) external view returns (bool ok, uint256 gasUsed) {
        gasUsed = gasleft();
        ok = Equihash.verify(h);
        gasUsed -= gasleft();
    }
}

/// Real Zcash mainnet and testnet headers, from the Zebra test vectors.
contract EquihashTest is Test {
    EquihashHarness h = new EquihashHarness();
    bytes[] headers;
    string[] names;

    function setUp() public {
        string memory j = vm.readFile("test/fixtures/real_headers.json");
        headers = vm.parseJsonBytesArray(j, ".headers");
        names = vm.parseJsonStringArray(j, ".names");
    }

    function test_acceptsRealHeaders() public view {
        uint256 max;
        for (uint256 i; i < headers.length; i++) {
            (bool ok, uint256 g) = h.verify(headers[i]);
            assertTrue(ok, names[i]);
            if (g > max) max = g;
        }
        console2.log("headers", headers.length, "max gas", max);
    }

    /// Any single changed byte (header, nonce or solution) breaks the proof of work.
    function testFuzz_rejectsTampering(uint256 which, uint256 pos, uint8 flip) public view {
        bytes memory b = headers[which % headers.length];
        vm.assume(flip != 0);
        pos = pos % b.length;
        b[pos] = bytes1(uint8(b[pos]) ^ flip);
        (bool ok,) = h.verify(b);
        assertFalse(ok);
    }

    /// Swapping the two halves keeps every XOR intact and must fail on index order alone.
    function test_rejectsSwappedHalves() public view {
        bytes memory b = headers[headers.length - 1];
        bytes memory c = bytes.concat(b);
        for (uint256 i; i < 672; i++) {
            c[143 + i] = b[143 + 672 + i];
            c[143 + 672 + i] = b[143 + i];
        }
        (bool ok,) = h.verify(c);
        assertFalse(ok);
    }

    /// All-equal indices XOR to zero everywhere. Only the order and distinctness rules stop them.
    function test_rejectsTrivialSolutions() public view {
        bytes memory b = headers[0];
        for (uint256 i; i < 1344; i++) b[143 + i] = 0;
        (bool ok,) = h.verify(b);
        assertFalse(ok);
    }

    function test_rejectsWrongLength() public view {
        (bool ok,) = h.verify(hex"00");
        assertFalse(ok);
        (ok,) = h.verify(bytes.concat(headers[0], hex"00"));
        assertFalse(ok);
    }
}
