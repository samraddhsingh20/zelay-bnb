// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ZcashHeaderChain} from "../src/ZcashHeaderChain.sol";
import {ZcashTx} from "../src/ZcashTx.sol";

contract ProofHarness {
    function check(ZcashTx.Proof calldata p) external view returns (bytes32 id, bytes32 root) {
        id = ZcashTx.txid(p);
        root = ZcashTx.merkleRoot(id, p.txIndex, p.merklePath);
    }
}

/// Follows 60 real blocks of each public Zcash network with the parameters used in deployment.
/// The data comes from public nodes: tools/fetch-live.ts and tools/make-live-fixtures.ts.
contract LiveTest is Test {
    ProofHarness h = new ProofHarness();

    function test_mainnet() public {
        follow(vm.readFile("test/fixtures/live_mainnet.json"));
    }

    function test_testnet() public {
        follow(vm.readFile("test/fixtures/live_testnet.json"));
    }

    function follow(string memory j) internal {
        uint256[] memory tb = vm.parseJsonUintArray(j, ".checkpointTimeBits");
        uint64[] memory timeBits = new uint64[](tb.length);
        for (uint256 i; i < tb.length; i++) timeBits[i] = uint64(tb[i]);
        ZcashHeaderChain chain = new ZcashHeaderChain(
            ZcashHeaderChain.Params(
                vm.parseJsonUint(j, ".powLimit"),
                uint32(vm.parseJsonUint(j, ".window")),
                uint32(vm.parseJsonUint(j, ".spacing")),
                uint32(vm.parseJsonUint(j, ".minDifficultyGap"))
            ),
            uint32(vm.parseJsonUint(j, ".checkpointHeight")),
            vm.parseJsonBytes32Array(j, ".checkpointHashes"),
            timeBits
        );
        vm.warp(vm.parseJsonUint(j, ".tipTime"));
        assertEq(chain.submit(vm.parseJsonBytes(j, ".headers")), 60);
        assertEq(chain.tip(), vm.parseJsonBytes32(j, ".tip"));

        uint256 proofs;
        for (; vm.keyExistsJson(j, string.concat(".proofs[", vm.toString(proofs), "]")); proofs++) {
            string memory k = string.concat(".proofs[", vm.toString(proofs), "].");
            ZcashTx.Proof memory p;
            p.blockHeader = vm.parseJsonBytes(j, string.concat(k, "blockHeader"));
            p.txIndex = vm.parseJsonUint(j, string.concat(k, "txIndex"));
            p.merklePath = vm.parseJsonBytes32Array(j, string.concat(k, "merklePath"));
            p.txHeader = vm.parseJsonBytes(j, string.concat(k, "txHeader"));
            p.prevoutsDigest = vm.parseJsonBytes32(j, string.concat(k, "prevoutsDigest"));
            p.sequenceDigest = vm.parseJsonBytes32(j, string.concat(k, "sequenceDigest"));
            p.outputs = vm.parseJsonBytes(j, string.concat(k, "outputs"));
            p.transparentTail = vm.parseJsonBytes(j, string.concat(k, "transparentTail"));
            p.rest = vm.parseJsonBytes(j, string.concat(k, "rest"));
            (bytes32 id, bytes32 root) = h.check(p);
            assertEq(id, vm.parseJsonBytes32(j, string.concat(k, "txid")));
            assertEq(root, this.rootOf(p.blockHeader));
            assertGt(chain.confirmations(chain.hashHeader(p.blockHeader)), 0);
        }
        assertGt(proofs, 0);
    }

    function rootOf(bytes calldata header) external pure returns (bytes32) {
        return bytes32(header[36:68]);
    }
}
