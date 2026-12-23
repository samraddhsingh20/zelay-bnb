// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title The first, simpler Equihash verifier, kept to compare the optimized one with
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
library EquihashReference {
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
            let blockWord := mload(add(inp, 68)) // le32(g) goes to bytes 12..15
            mstore(add(inp, 196), 0x9000000000000000000000000000000000000000000000000000000000000000) // t = 144
            mstore8(add(inp, 212), 1)

            let sol := add(header.offset, 143)
            let sp := stk
            for { let j := 0 } lt(j, 512) { j := add(j, 1) } {
                // 21-bit big endian index j
                let bitpos := mul(j, 21)
                let idx := and(shr(sub(235, and(bitpos, 7)), calldataload(add(sol, shr(3, bitpos)))), 0x1fffff)

                // distinctness
                {
                    let slot := add(tab, shl(5, and(idx, 2047)))
                    let v := mload(slot)
                    for {} v {} {
                        if eq(v, add(idx, 1)) {
                            ok := 0
                            break
                        }
                        slot := add(tab, and(add(sub(slot, tab), 0x20), 0xffff))
                        v := mload(slot)
                    }
                    mstore(slot, add(idx, 1))
                }

                // leaf hash
                let g := shr(1, idx)
                // le32(g), g < 2^20
                let le := or(or(shl(24, and(g, 0xff)), shl(8, and(g, 0xff00))), shr(8, and(g, 0xff0000)))
                mstore(add(inp, 68), or(blockWord, shl(128, le)))
                if iszero(staticcall(gas(), 9, inp, 213, out, 64)) { ok := 0 }
                let x := shr(56, mload(add(out, mul(25, and(idx, 1)))))

                // merge with completed siblings
                let first := idx
                let t := add(j, 1)
                let keep := 180 // bits that may still be non-zero after this merge
                for {} iszero(and(t, 1)) { t := shr(1, t) } {
                    sp := sub(sp, 0x40)
                    let lfirst := mload(add(sp, 0x20))
                    if iszero(lt(lfirst, first)) { ok := 0 }
                    first := lfirst
                    x := xor(x, mload(sp))
                    if shr(keep, x) { ok := 0 }
                    keep := sub(keep, 20)
                }
                mstore(sp, x)
                mstore(add(sp, 0x20), first)
                sp := add(sp, 0x40)
                if iszero(ok) { break }
            }
            // the root XOR must vanish completely
            if mload(stk) { ok := 0 }
        }
    }
}
