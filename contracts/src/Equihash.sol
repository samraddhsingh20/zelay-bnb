// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Equihash(200, 9) verifier for Zcash block headers
/// @notice Checks the proof of work of a Zcash block inside the EVM. Zcash's Equihash hashes with
///         BLAKE2b, and EIP-152 exposes the BLAKE2b compression function as precompile 0x09, so the
///         512 leaf hashes cost only a few hundred gas each.
///
/// A solution is 512 indices of 21 bits. Index i selects 25 bytes of
/// BLAKE2b-400("ZcashPoW" || le32(200) || le32(9), header[0:140] || le32(i / 2)).
/// The solution is valid when
///   1. the XOR over every aligned group of 2^r leaves starts with 20*r zero bits (r = 1..8),
///   2. the XOR over all 512 leaves is zero,
///   3. in every merge, the first index on the left is smaller than the first on the right,
///   4. all 512 indices are different.
library Equihash {
    uint256 internal constant HEADER_LENGTH = 1487; // 140 + compactSize(1344) + 1344

    /// @param header calldata slice holding a full serialized header (1487 bytes)
    function verify(bytes calldata header) internal view returns (bool ok) {
        if (header.length != HEADER_LENGTH) return false;
        // compactSize prefix of the solution must be fd 40 05 (1344, little endian)
        if (uint24(bytes3(header[140:143])) != 0xfd4005) return false;

        assembly ("memory-safe") {
            // Memory layout from the free pointer. The free pointer itself is not moved: everything
            // here is scratch, and each call clears the only part that must start at zero.
            //   inp   224 bytes  BLAKE2F input (213 used), 11 bytes of lead padding
            //   out    64 bytes  BLAKE2F output
            //   stk   10 * 64    merge stack of (xor, first index)
            //   tab 2048 * 32    open-addressing set of seen indices (stores index + 1)
            let base := mload(0x40)
            let inp := base
            let out := add(base, 0xe0)
            let stk := add(out, 0x40)
            let tab := add(stk, 0x280)
            calldatacopy(tab, calldatasize(), 0x10000)

            // --- Midstate: compress the first 128 header bytes once ---
            // rounds = 12 (big endian u32), then h[0..7] in little endian bytes.
            // h = IV, with h[0] ^= 0x01010032 (digest 50, fanout 1, depth 1) and h[6..7] ^= personalization.
            mstore(inp, shl(224, 12))
            mstore(add(inp, 4), 0x08c9bcf367e6096a3ba7ca8485ae67bb2bf894fe72f36e3cf1361d5f3af54fa5)
            mstore(add(inp, 36), 0xd182e6ad7f520e511f6c3e2b8c68059b6bbd41fbabd9831f79217e1319cde05b)
            mstore(add(inp, 4), xor(mload(add(inp, 4)), 0x3200010100000000000000000000000000000000000000000000000000000000))
            mstore(
                add(inp, 36),
                xor(mload(add(inp, 36)), 0x000000000000000000000000000000005a63617368506f57c800000009000000)
            )
            calldatacopy(add(inp, 68), header.offset, 128)
            mstore(add(inp, 196), 0x8000000000000000000000000000000000000000000000000000000000000000) // t = 128
            mstore8(add(inp, 212), 0)
            ok := staticcall(gas(), 9, inp, 213, add(inp, 4), 64)

            // --- Constant part of the second block: header[128:140] || le32(g) || zeros ---
            mstore(add(inp, 68), 0)
            mstore(add(inp, 100), 0)
            mstore(add(inp, 132), 0)
            mstore(add(inp, 164), 0)
            calldatacopy(add(inp, 68), add(header.offset, 128), 12)
            mstore(add(inp, 196), 0x9000000000000000000000000000000000000000000000000000000000000000) // t = 144
            mstore8(add(inp, 212), 1)

            /// Reads the index in the low 21 bits of `w`. Returns it with its 200-bit leaf hash, and a
            /// nonzero `bad` if the index was seen before.
            function leaf(w, inp_) -> idx, x, bad {
                idx := and(w, 0x1fffff)

                // distinctness
                let tab_ := add(inp_, 0x3a0)
                let slot := add(tab_, shl(5, and(w, 2047)))
                for { let v := mload(slot) } v { v := mload(slot) } {
                    if eq(v, add(idx, 1)) {
                        bad := 1
                        break
                    }
                    slot := add(tab_, and(add(sub(slot, tab_), 0x20), 0xffff))
                }
                mstore(slot, add(idx, 1))

                // le32(idx / 2) at bytes 12..15 of the block. The last of them is always zero.
                mstore8(add(inp_, 80), shr(1, idx))
                mstore8(add(inp_, 81), shr(9, idx))
                mstore8(add(inp_, 82), shr(17, idx))
                bad := or(bad, iszero(staticcall(gas(), 9, inp_, 213, add(inp_, 0xe0), 64)))
                x := shr(56, mload(add(add(inp_, 0xe0), mul(25, and(w, 1)))))
            }
            /// Two leaves whose indices are the low 42 bits of `w`, merged.
            function pair(w, inp_) -> first, x, bad {
                let badL, badR, second, y
                first, x, badL := leaf(shr(21, w), inp_)
                second, y, badR := leaf(w, inp_)
                x := xor(x, y)
                bad := or(or(badL, badR), or(gt(first, second), shr(180, x)))
            }

            let sol := add(header.offset, 143)
            let sp := stk
            let bad := iszero(ok)
            // 8 indices fill exactly 21 bytes. Their 7 merges are unrolled, the 63 above them are not.
            for { let j := 1 } lt(j, 65) { j := add(j, 1) } {
                let w := shr(88, calldataload(sol))
                sol := add(sol, 21)

                let first, x, b := pair(shr(126, w), inp)
                bad := or(bad, b)
                {
                    let second, y, c := pair(shr(84, w), inp)
                    x := xor(x, y)
                    bad := or(or(bad, c), or(gt(first, second), shr(160, x)))
                }
                {
                    let third, z, d := pair(shr(42, w), inp)
                    let fourth, y, e := pair(w, inp)
                    z := xor(z, y)
                    x := xor(x, z)
                    bad := or(or(bad, or(d, e)), or(or(gt(third, fourth), shr(160, z)), or(gt(first, third), shr(140, x))))
                }

                // merge with completed siblings
                let keep := 120 // bits that may still be non-zero after this merge
                for { let t := j } iszero(and(t, 1)) { t := shr(1, t) } {
                    sp := sub(sp, 0x40)
                    let left := mload(add(sp, 0x20))
                    x := xor(x, mload(sp))
                    bad := or(bad, or(gt(left, first), shr(keep, x)))
                    first := left
                    keep := sub(keep, 20)
                }
                mstore(sp, x)
                mstore(add(sp, 0x20), first)
                sp := add(sp, 0x40)
                if bad { break }
            }
            // the root XOR must vanish completely
            ok := iszero(or(bad, mload(stk)))
        }
    }
}
