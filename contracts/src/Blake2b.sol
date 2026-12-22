// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BLAKE2b-256 with a 16-byte personalization, built on the EIP-152 precompile
library Blake2b {
    error Blake2fFailed();

    function hash(bytes16 personal, bytes memory data) internal view returns (bytes32 digest) {
        bool ok;
        assembly ("memory-safe") {
            let inp := mload(0x40) // 213 bytes used, scratch only
            mstore(inp, shl(224, 12))
            // IV, with h[0] ^= 0x01010020 (digest 32, fanout 1, depth 1)
            mstore(add(inp, 4), 0x28c9bdf267e6096a3ba7ca8485ae67bb2bf894fe72f36e3cf1361d5f3af54fa5)
            mstore(
                add(inp, 36),
                xor(0xd182e6ad7f520e511f6c3e2b8c68059b6bbd41fbabd9831f79217e1319cde05b, shr(128, personal))
            )
            let len := mload(data)
            let src := add(data, 0x20)
            let done := 0
            ok := 1
            for {} 1 {} {
                let left := sub(len, done)
                let last := lt(left, 129)
                let n := 128
                if last { n := left }
                mstore(add(inp, 68), 0)
                mstore(add(inp, 100), 0)
                mstore(add(inp, 132), 0)
                mstore(add(inp, 164), 0)
                mcopy(add(inp, 68), add(src, done), n)
                done := add(done, n)
                // t as little endian u128 (data is far below 2^32 bytes)
                let le := or(
                    or(shl(24, and(done, 0xff)), shl(8, and(done, 0xff00))),
                    or(shr(8, and(done, 0xff0000)), shr(24, and(done, 0xff000000)))
                )
                mstore(add(inp, 196), shl(224, le))
                mstore8(add(inp, 212), last)
                ok := and(ok, staticcall(gas(), 9, inp, 213, add(inp, 4), 64))
                if last { break }
            }
            digest := mload(add(inp, 4))
        }
        if (!ok) revert Blake2fFailed();
    }
}
