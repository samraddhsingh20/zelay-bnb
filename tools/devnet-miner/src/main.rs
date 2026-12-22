//! Reads 140-byte header prefixes (hex, one per line) on stdin: version to nBits, then the starting
//! nonce. Writes each solved 1487-byte header (hex) to stdout. A header is solved when its Equihash
//! solution is valid and its hash is at or below the target in nBits.
use std::io::{BufRead, Write};

fn target(bits: u32) -> [u8; 32] {
    let (size, word) = ((bits >> 24) as usize, bits & 0x7fffff);
    let mut t = [0u8; 32];
    for i in 0..3usize {
        let byte = (word >> (8 * (2 - i))) as u8;
        // big endian position of this byte
        if let Some(p) = (32 + i).checked_sub(size) {
            if p < 32 { t[p] = byte }
        }
    }
    t
}

fn main() {
    for line in std::io::stdin().lock().lines() {
        let prefix = hex::decode(line.expect("stdin").trim()).expect("hex");
        assert_eq!(prefix.len(), 140);
        let goal = target(u32::from_le_bytes(prefix[104..108].try_into().unwrap()));
        let mut nonce: [u8; 32] = prefix[108..140].try_into().unwrap();
        let solved = loop {
            let mut used = [0u8; 32];
            let solutions = equihash::tromp::solve_200_9(&prefix[..108], || {
                for b in nonce.iter_mut() {
                    *b = b.wrapping_add(1);
                    if *b != 0 { break }
                }
                used = nonce;
                Some(nonce)
            });
            let found = solutions.into_iter().find_map(|s| {
                let mut h = prefix[..108].to_vec();
                h.extend_from_slice(&used);
                h.extend_from_slice(&[0xfd, 0x40, 0x05]);
                h.extend_from_slice(&s);
                equihash::is_valid_solution(200, 9, &prefix[..108], &used, &s).ok()?;
                let mut id = sha256(&sha256(&h));
                id.reverse();
                (id <= goal).then_some(h)
            });
            if let Some(h) = found { break h }
        };
        let mut out = std::io::stdout().lock();
        writeln!(out, "{}", hex::encode(solved)).unwrap();
        out.flush().unwrap();
    }
}

fn sha256(d: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(d).into()
}
