//! Runs the Zcash script engine on lines of `<scriptSig> <scriptPubKey> <sighash>` in hex, with the strict
//! relay rules that nodes apply. Exits with 1 when any line fails.
use std::io::{stdin, BufRead};

use zcash_script::{
    interpreter::{CallbackTransactionSignatureChecker, Flags},
    script::{Code, Raw},
    signature::HashType,
};

fn main() {
    let flags = Flags::P2SH
        | Flags::StrictEnc
        | Flags::LowS
        | Flags::SigPushOnly
        | Flags::MinimalData
        | Flags::DiscourageUpgradableNOPs
        | Flags::CleanStack
        | Flags::CHECKLOCKTIMEVERIFY;
    let mut lines = 0;
    for line in stdin().lock().lines().map(|l| l.expect("read a line")).filter(|l| !l.is_empty()) {
        let parts: Vec<Vec<u8>> = line.split(' ').map(|p| hex::decode(p).expect("hex")).collect();
        let [sig, pub_key, sighash] = <[Vec<u8>; 3]>::try_from(parts).expect("three fields");
        let sighash: [u8; 32] = sighash.try_into().expect("32-byte sighash");
        let calculate = |_: &Code, _: &HashType| Some(sighash);
        let checker = CallbackTransactionSignatureChecker { sighash: &calculate, lock_time: 0, is_final: true };
        let result = Raw::from_raw_parts(sig, pub_key).eval(flags, &checker);
        if result != Ok(true) {
            println!("input {lines}: {result:?}");
            std::process::exit(1);
        }
        lines += 1;
    }
    println!("{lines} inputs valid");
}
