// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ZcashHeaderChain} from "../src/ZcashHeaderChain.sol";
import {ZcashTx} from "../src/ZcashTx.sol";

/// Loads the devnet chain mined by tools/make-fixtures.ts (real Equihash, lowest difficulty).
abstract contract Base is Test {
    uint256 constant L = 1487;
    string j;
    ZcashHeaderChain chain;
    bytes main;
    bytes fork_;

    function setUp() public virtual {
        j = vm.readFile("test/fixtures/devnet.json");
        main = vm.parseJsonBytes(j, ".main");
        fork_ = vm.parseJsonBytes(j, ".fork");
        vm.warp(1_800_001_000);
        chain = deployChain();
    }

    function deployChain() internal returns (ZcashHeaderChain) {
        bytes32[] memory hashes = vm.parseJsonBytes32Array(j, ".checkpointHashes");
        uint256[] memory tb = vm.parseJsonUintArray(j, ".checkpointTimeBits");
        uint64[] memory timeBits = new uint64[](tb.length);
        for (uint256 i; i < tb.length; i++) timeBits[i] = uint64(tb[i]);
        return new ZcashHeaderChain(
            ZcashHeaderChain.Params(vm.parseJsonUint(j, ".powLimit"), 17, 25, 0), 1000, hashes, timeBits
        );
    }

    /// headers [from, to) of a concatenated list
    function cut(bytes memory all, uint256 from, uint256 to) internal pure returns (bytes memory out) {
        out = new bytes((to - from) * L);
        for (uint256 i; i < out.length; i++) out[i] = all[from * L + i];
    }

    function hashOf(bytes memory all, uint256 i) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(cut(all, i, i + 1))));
    }

    function proof(string memory key) internal view returns (ZcashTx.Proof memory p) {
        string memory k = string.concat(".", key, ".");
        p.blockHeader = vm.parseJsonBytes(j, string.concat(k, "blockHeader"));
        p.txIndex = vm.parseJsonUint(j, string.concat(k, "txIndex"));
        p.merklePath = vm.parseJsonBytes32Array(j, string.concat(k, "merklePath"));
        p.txHeader = vm.parseJsonBytes(j, string.concat(k, "txHeader"));
        p.prevoutsDigest = vm.parseJsonBytes32(j, string.concat(k, "prevoutsDigest"));
        p.sequenceDigest = vm.parseJsonBytes32(j, string.concat(k, "sequenceDigest"));
        p.outputs = vm.parseJsonBytes(j, string.concat(k, "outputs"));
        p.transparentTail = vm.parseJsonBytes(j, string.concat(k, "transparentTail"));
        p.rest = vm.parseJsonBytes(j, string.concat(k, "rest"));
    }
}
