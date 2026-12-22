// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Zcash difficulty arithmetic (protocol specification section 7.7, ZIP 208 and ZIP 218)
library Difficulty {
    uint256 internal constant MEDIAN_SPAN = 11;

    /// @notice nBits to target. Returns 0 for encodings that Zcash rejects (negative, zero, overflow).
    function toTarget(uint32 bits) internal pure returns (uint256 target) {
        uint256 size = bits >> 24;
        uint256 word = bits & 0x7fffff;
        if (bits & 0x800000 != 0 || word == 0) return 0;
        if (size <= 3) return word >> (8 * (3 - size));
        if (size > 34 || (size > 33 && word > 0xff) || (size > 32 && word > 0xffff)) return 0;
        return word << (8 * (size - 3));
    }

    /// @notice target to nBits, rounding down the way Bitcoin and Zcash do.
    function toCompact(uint256 target) internal pure returns (uint32) {
        uint256 size;
        uint256 v = target;
        while (v != 0) {
            v >>= 8;
            size++;
        }
        uint256 word = size <= 3 ? target << (8 * (3 - size)) : target >> (8 * (size - 3));
        if (word & 0x800000 != 0) {
            word >>= 8;
            size++;
        }
        return uint32((size << 24) | word);
    }

    /// @notice Expected work of a block: floor(2^256 / (target + 1)).
    function work(uint256 target) internal pure returns (uint256) {
        return (~target / (target + 1)) + 1;
    }

    /// @notice Median of 11 consecutive values of `times`, starting at `from`.
    function median11(uint256[] memory times, uint256 from) internal pure returns (uint256) {
        uint256[11] memory s;
        unchecked {
            for (uint256 i; i < 11; i++) {
                uint256 v = times[from + i];
                uint256 j = i;
                while (j != 0 && s[j - 1] > v) {
                    s[j] = s[j - 1];
                    j--;
                }
                s[j] = v;
            }
        }
        return s[5];
    }

    /// @notice ThresholdBits(height) from the specification.
    /// @param mean floor of the mean target over the averaging window
    /// @param newer median time of the 11 blocks before the candidate
    /// @param older median time of the 11 blocks before those of the averaging window
    function nextBits(uint256 mean, uint256 newer, uint256 older, uint256 windowTimespan, uint256 powLimit)
        internal
        pure
        returns (uint32)
    {
        int256 target = int256(windowTimespan);
        // Solidity division truncates toward zero, as the specification requires here.
        int256 actual = target + (int256(newer) - int256(older) - target) / 4;
        int256 lo = target * 84 / 100;
        int256 hi = target * 132 / 100;
        if (actual < lo) actual = lo;
        if (actual > hi) actual = hi;
        uint256 perSecond = mean / windowTimespan;
        // perSecond * actual can only exceed 2^256 when it is far above powLimit
        if (perSecond > powLimit / uint256(actual)) return toCompact(powLimit);
        return toCompact(perSecond * uint256(actual));
    }
}
