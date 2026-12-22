// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Equihash} from "./Equihash.sol";
import {Difficulty} from "./Difficulty.sol";

/// @title A Zcash light client that runs on BNB Chain
/// @notice Anyone may submit Zcash block headers. The contract checks each one the way a Zcash node
///         checks headers (Equihash solution, difficulty adjustment, median time, future time limit)
///         and follows the chain with the most work. There is no owner, no oracle and no signer.
/// @dev Starts from a checkpoint fixed at deployment, at or after NU7 so that one averaging window
///      applies to every later block. Like every SPV client it trusts miners not to extend a chain
///      that contains invalid transactions.
contract ZcashHeaderChain {
    struct Header {
        uint128 chainWork; // cumulative, counted from the checkpoint
        uint32 height;
        uint32 time;
        uint32 bits;
    }

    struct Params {
        uint256 powLimit; // largest allowed target
        uint32 window; // averaging window in blocks (102 since NU7)
        uint32 spacing; // target spacing in seconds (25 since NU7)
        uint32 minDifficultyGap; // testnet rule: gap in seconds that allows a powLimit block, 0 = off
    }

    uint256 internal constant MAX_TIME_SINCE_MEDIAN = 90 minutes;
    uint256 internal constant MAX_FUTURE_TIME = 2 hours;

    uint256 public immutable powLimit;
    uint32 public immutable window;
    uint32 public immutable spacing;
    uint32 public immutable minDifficultyGap;
    uint32 public immutable checkpointHeight;

    bytes32 public tip;
    /// @dev Block hashes are in internal byte order (as hashed). Explorers show them reversed.
    mapping(bytes32 blockHash => Header) public headers;
    mapping(bytes32 blockHash => bytes32) public parentOf;
    /// @notice Hash of the best-chain block at a height (zero before the checkpoint).
    mapping(uint256 height => bytes32) public canonical;

    event HeaderAccepted(uint256 indexed height, bytes32 indexed blockHash);
    event TipChanged(uint256 indexed height, bytes32 indexed blockHash, bytes32 previousTip);

    error BadCheckpoint();
    error BadLength();
    error UnknownParent(bytes32 parent);
    error BeforeCheckpoint();
    error NotConsecutive();
    error BadVersion();
    error WrongDifficulty(uint32 expected, uint32 got);
    error InsufficientWork();
    error InvalidEquihash();
    error BadTime();

    /// @param hashes the last `window + 11` block hashes up to the checkpoint, oldest first
    /// @param timeBits for each of them, time << 32 | bits
    constructor(Params memory p, uint32 tipHeight_, bytes32[] memory hashes, uint64[] memory timeBits) {
        uint256 span = p.window + Difficulty.MEDIAN_SPAN;
        if (
            hashes.length != span || timeBits.length != span || tipHeight_ < span || p.window < Difficulty.MEDIAN_SPAN
                || p.spacing == 0
        ) revert BadCheckpoint();
        powLimit = p.powLimit;
        window = p.window;
        spacing = p.spacing;
        minDifficultyGap = p.minDifficultyGap;
        checkpointHeight = tipHeight_;
        for (uint256 i; i < span; i++) {
            uint32 bits = uint32(timeBits[i]);
            uint256 target = Difficulty.toTarget(bits);
            if (target == 0 || target > p.powLimit || headers[hashes[i]].time != 0) revert BadCheckpoint();
            headers[hashes[i]] = Header(0, uint32(tipHeight_ + 1 - span + i), uint32(timeBits[i] >> 32), bits);
            if (i != 0) parentOf[hashes[i]] = hashes[i - 1];
        }
        tip = hashes[span - 1];
        canonical[tipHeight_] = tip;
        emit TipChanged(tipHeight_, tip, 0);
    }

    /// @notice Submit consecutive serialized headers (1487 bytes each), oldest first.
    /// @dev Headers that are already known are skipped, so racing relayers do not break each other.
    function submit(bytes calldata raw) external returns (uint256 added) {
        uint256 total = raw.length / Equihash.HEADER_LENGTH;
        if (total == 0 || raw.length % Equihash.HEADER_LENGTH != 0) revert BadLength();

        uint256 i;
        bytes32 h;
        for (; i < total; i++) {
            h = hashHeader(_at(raw, i));
            if (headers[h].time == 0) break;
        }
        if (i == total) return 0;
        added = total - i;

        bytes32 parent = bytes32(_at(raw, i)[4:36]);
        Header memory prev = headers[parent];
        if (prev.time == 0) revert UnknownParent(parent);
        if (prev.height < checkpointHeight) revert BeforeCheckpoint();

        Context memory c = _loadContext(parent, added);
        for (; i < total; i++) {
            bytes calldata hd = _at(raw, i);
            if (bytes32(hd[4:36]) != parent) revert NotConsecutive();
            h = hashHeader(hd);
            // a fork block may be known even when an earlier one in the batch was not: impossible, since a
            // known block has a known parent. So h is new here.
            prev = _accept(c, prev, hd, h);
            headers[h] = prev;
            parentOf[h] = parent;
            emit HeaderAccepted(prev.height, h);
            parent = h;
        }

        bytes32 oldTip = tip;
        if (prev.chainWork > headers[oldTip].chainWork) _setTip(h, prev.height, oldTip);
    }

    /// @notice Number of best-chain blocks from `blockHash` to the tip, inclusive. Zero if the block is
    ///         unknown or was reorganized away.
    function confirmations(bytes32 blockHash) public view returns (uint256) {
        Header storage hd = headers[blockHash];
        uint256 height = hd.height;
        if (hd.time == 0 || canonical[height] != blockHash) return 0;
        return headers[tip].height - height + 1;
    }

    function tipHeight() external view returns (uint256) {
        return headers[tip].height;
    }

    /// @notice Stateless check that a header's Equihash solution is valid and meets its own nBits.
    /// @dev For demos and other contracts. It says nothing about whether the block is in the chain.
    function checkProofOfWork(bytes calldata header) external view returns (bool) {
        if (header.length != Equihash.HEADER_LENGTH) return false;
        uint256 target = Difficulty.toTarget(_le32(header, 104));
        return uint256(_reverse(hashHeader(header))) <= target && target <= powLimit && Equihash.verify(header);
    }

    /// @notice Double SHA-256 of a serialized header, in internal byte order.
    function hashHeader(bytes calldata header) public pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(header)));
    }

    // --- internals ---

    /// @dev The last `span` blocks before the candidate, plus room for the batch.
    struct Context {
        uint256[] times;
        uint256[] targets;
        uint256 next; // index of the candidate
        uint256 quotients; // sum over the window of target / window
        uint256 remainders; // sum over the window of target % window
    }

    function _loadContext(bytes32 h, uint256 extra) internal view returns (Context memory c) {
        uint256 w = window;
        uint256 span = w + Difficulty.MEDIAN_SPAN;
        c.times = new uint256[](span + extra);
        c.targets = new uint256[](span + extra);
        c.next = span;
        for (uint256 i = span; i != 0;) {
            i--;
            Header storage hd = headers[h];
            c.times[i] = hd.time;
            // targets older than the averaging window are never read
            if (i >= Difficulty.MEDIAN_SPAN) {
                uint256 t = Difficulty.toTarget(hd.bits);
                c.targets[i] = t;
                c.quotients += t / w;
                c.remainders += t % w;
            }
            h = parentOf[h];
        }
    }

    function _accept(Context memory c, Header memory prev, bytes calldata hd, bytes32 h)
        internal
        view
        returns (Header memory)
    {
        uint256 w = window;
        uint256 n = c.next;
        uint32 bits = _le32(hd, 104);
        uint256 time = _le32(hd, 100);

        // version is a signed int32 that must be at least 4
        uint32 version = _le32(hd, 0);
        if (version < 4 || version >> 31 != 0) revert BadVersion();

        uint256 newer = Difficulty.median11(c.times, n - 11);
        if (time <= newer || time > newer + MAX_TIME_SINCE_MEDIAN || time > block.timestamp + MAX_FUTURE_TIME) {
            revert BadTime();
        }

        uint32 expected;
        if (minDifficultyGap != 0 && time > uint256(prev.time) + minDifficultyGap) {
            expected = Difficulty.toCompact(powLimit);
        } else {
            expected = Difficulty.nextBits(
                c.quotients + c.remainders / w,
                newer,
                Difficulty.median11(c.times, n - w - 11),
                w * spacing,
                powLimit
            );
        }
        if (bits != expected) revert WrongDifficulty(expected, bits);

        uint256 target = Difficulty.toTarget(bits);
        if (uint256(_reverse(h)) > target) revert InsufficientWork();
        if (!Equihash.verify(hd)) revert InvalidEquihash();

        // slide the window
        uint256 old = c.targets[n - w];
        c.quotients = c.quotients + target / w - old / w;
        c.remainders = c.remainders + target % w - old % w;
        c.targets[n] = target;
        c.times[n] = time;
        c.next = n + 1;

        return Header(prev.chainWork + uint128(Difficulty.work(target)), prev.height + 1, uint32(time), bits);
    }

    function _setTip(bytes32 h, uint256 height, bytes32 oldTip) internal {
        uint256 oldHeight = headers[oldTip].height;
        tip = h;
        emit TipChanged(height, h, oldTip);
        // A heavier chain can be shorter: clear the heights above it.
        for (uint256 k = oldHeight; k > height; k--) {
            delete canonical[k];
        }
        while (canonical[height] != h) {
            canonical[height] = h;
            h = parentOf[h];
            height--;
        }
    }

    function _at(bytes calldata raw, uint256 i) internal pure returns (bytes calldata) {
        return raw[i * Equihash.HEADER_LENGTH:(i + 1) * Equihash.HEADER_LENGTH];
    }

    function _le32(bytes calldata b, uint256 o) internal pure returns (uint32) {
        uint32 v = uint32(bytes4(b[o:o + 4]));
        return (v >> 24) | ((v >> 8) & 0xff00) | ((v << 8) & 0xff0000) | (v << 24);
    }

    function _reverse(bytes32 b) internal pure returns (bytes32 r) {
        uint256 v = uint256(b);
        v = ((v >> 8) & 0x00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF)
            | ((v & 0x00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF) << 8);
        v = ((v >> 16) & 0x0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF)
            | ((v & 0x0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF) << 16);
        v = ((v >> 32) & 0x00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF)
            | ((v & 0x00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF) << 32);
        v = ((v >> 64) & 0x0000000000000000FFFFFFFFFFFFFFFF0000000000000000FFFFFFFFFFFFFFFF)
            | ((v & 0x0000000000000000FFFFFFFFFFFFFFFF0000000000000000FFFFFFFFFFFFFFFF) << 64);
        r = bytes32((v >> 128) | (v << 128));
    }
}
