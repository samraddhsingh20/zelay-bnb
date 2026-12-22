// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Blake2b} from "./Blake2b.sol";

/// @title Zcash transaction proofs
/// @notice Rebuilds a v5, v6 or v7 transaction id (ZIP 244, ZIP 229, ZIP 248) from its digest tree. Only the
///         transparent outputs are given in full. Everything else, shielded parts included, stays a
///         32-byte digest, so a proof is about 500 bytes and reveals nothing beyond the outputs.
library ZcashTx {
    struct Proof {
        bytes blockHeader; // 1487 bytes
        uint256 txIndex; // position in the block
        bytes32[] merklePath;
        bytes txHeader; // v5, v6: 20 bytes up to the expiry height. v7: 16 bytes, no lock time
        bytes32 prevoutsDigest;
        bytes32 sequenceDigest;
        bytes outputs; // every tx_out, serialized back to back
        bytes transparentTail; // v7 only: post-quantum effects digest, then the lock time if there are inputs
        bytes rest; // v5: Sapling, Orchard digests. v6: also Ironwood. v7: value pool digest, other bundles
    }

    /// @dev BLAKE2b-256("ZTxIdPrevoutHash", ""): the prevouts digest of a transaction that has
    ///      outputs but no transparent inputs, so all of its ZEC came out of a shielded pool.
    bytes32 internal constant NO_INPUTS = 0xa04b16834dc939ccf632d15dddaa6bcaed253d12068dca169fbd28bc403cf3ba;
    /// @dev BLAKE2b-256("ZTxIdPqTrnspHash", 00 00): no post-quantum inputs or outputs.
    bytes32 internal constant NO_PQ = 0x454212529eb8d49edf5fe3c9fcb451054459502ccf3f5b9cc94a9129ddb33740;

    bytes8 internal constant V5 = 0x050000800a27a726;
    bytes8 internal constant V6 = 0x0600008098b684d8;
    bytes8 internal constant V7 = 0x0700008020a38787;

    error UnsupportedVersion();
    error BadOutputs();
    error BadMerklePath();

    function txid(Proof calldata p) internal view returns (bytes32) {
        bytes calldata hd = p.txHeader;
        if (hd.length < 16) revert UnsupportedVersion();
        bytes8 v = bytes8(hd[0:8]);

        bytes32 transparent = Blake2b.hash(
            v == V7 ? bytes16("ZTxIdTranspaH_v7") : bytes16("ZTxIdTranspaHash"),
            abi.encodePacked(
                p.prevoutsDigest, p.sequenceDigest, Blake2b.hash("ZTxIdOutputsHash", p.outputs), p.transparentTail
            )
        );
        bytes memory root;
        if (v == V7) {
            if (
                hd.length != 16 || (p.transparentTail.length != 32 && p.transparentTail.length != 36)
                    || p.rest.length < 32
            ) revert UnsupportedVersion();
            // bundles are sorted by type, so the transparent bundle (type 0, variant 0) comes first
            bytes32 effects =
                Blake2b.hash("ZTxIdEffBnd_Hash", abi.encodePacked(bytes2(0), transparent, p.rest[32:]));
            root = abi.encodePacked(Blake2b.hash("ZTxIdHeadersH_v7", hd), p.rest[0:32], effects);
        } else {
            if (
                hd.length != 20 || p.transparentTail.length != 0
                    || !((v == V5 && p.rest.length == 64) || (v == V6 && p.rest.length == 96))
            ) revert UnsupportedVersion();
            root = abi.encodePacked(Blake2b.hash("ZTxIdHeadersHash", hd), transparent, p.rest);
        }
        // personalization = "ZcashTxHash_" || consensus branch id (as serialized)
        return Blake2b.hash(bytes16(abi.encodePacked("ZcashTxHash_", hd[8:12])), root);
    }

    /// @notice True when the transaction spends no transparent output of any kind, so that its ZEC came
    ///         out of a shielded pool. Only meaningful for a proof whose txid was checked.
    function fromShieldedPool(Proof calldata p) internal pure returns (bool) {
        if (p.prevoutsDigest != NO_INPUTS) return false;
        if (p.transparentTail.length == 0) return true;
        bool coinbase = p.rest.length > 32 && p.rest[32] == 0x01; // v7 coinbases have no inputs either
        return p.transparentTail.length == 32 && bytes32(p.transparentTail) == NO_PQ && !coinbase;
    }

    /// @notice Merkle root (double SHA-256) of the block's transaction ids.
    function merkleRoot(bytes32 leaf, uint256 index, bytes32[] calldata path) internal pure returns (bytes32 h) {
        h = leaf;
        for (uint256 i; i < path.length; i++) {
            h = index & 1 == 0 ? _dsha(h, path[i]) : _dsha(path[i], h);
            index >>= 1;
        }
        if (index != 0) revert BadMerklePath();
    }

    /// @notice Total value in zatoshi of the outputs that pay the P2SH script of `scriptHash`.
    function valueToP2SH(bytes calldata outputs, bytes20 scriptHash) internal pure returns (uint256 total) {
        uint256 o;
        while (o < outputs.length) {
            if (outputs.length < o + 9) revert BadOutputs();
            uint256 value = _le64(outputs, o);
            uint256 len = uint8(outputs[o + 8]);
            o += 9;
            if (len == 0xfd) {
                if (outputs.length < o + 2) revert BadOutputs();
                len = uint256(uint8(outputs[o])) | (uint256(uint8(outputs[o + 1])) << 8);
                o += 2;
            } else if (len > 0xfd) {
                revert BadOutputs(); // scripts are at most 10,000 bytes
            }
            if (outputs.length < o + len) revert BadOutputs();
            // OP_HASH160 PUSH20 <hash> OP_EQUAL
            if (
                len == 23 && bytes2(outputs[o:o + 2]) == 0xa914 && bytes20(outputs[o + 2:o + 22]) == scriptHash
                    && outputs[o + 22] == 0x87
            ) total += value;
            o += len;
        }
    }

    function _dsha(bytes32 a, bytes32 b) private pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(abi.encodePacked(a, b))));
    }

    function _le64(bytes calldata b, uint256 o) private pure returns (uint256 v) {
        for (uint256 i; i < 8; i++) {
            v |= uint256(uint8(b[o + i])) << (8 * i);
        }
    }
}
