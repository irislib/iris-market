//! Twelve words that bring a profile and its money back on another device. The profile's key follows
//! NIP-06 and the first wallet is the words' own BIP-39 seed, so other apps can open both too.
//! Neither key leads to the other, or to the words. The website does the same, see `web/src/recovery-words.ts`.
use anyhow::{Context, Result, bail};
use bip39::{Language, Mnemonic};
use hkdf::Hkdf;
use nostr::{Keys, PublicKey, nips::nip06::FromMnemonic};
use rand::{RngCore, rngs::OsRng};
use sha2::Sha256;

const WALLET: &[u8] = b"iris-market/recovery/wallet/v1";
const COPY_NAME: &[u8] = b"iris-market/recovery/copy-name/v1";
const COPY_ENTRY: &[u8] = b"iris-market/recovery/copy-entry/v1";

/// New words, for a profile that does not exist yet.
pub fn generate() -> Result<String> {
    let mut entropy = [0u8; 16];
    OsRng.fill_bytes(&mut entropy);
    let words = Mnemonic::from_entropy(&entropy).map(|words| words.to_string());
    entropy.fill(0);
    Ok(words?)
}

/// The words in a text, whatever stands between them: spaces, lines, commas or the numbers of a list.
fn split(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphabetic())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}

/// Whether somebody is writing words here, and not a key.
pub fn looks_like_words(text: &str) -> bool {
    text.split_whitespace().count() > 1 && !text.trim_start().to_lowercase().starts_with("nsec1")
}

/// The words as they are kept. The message says what to look at, and repeats at most one word.
pub fn read(text: &str) -> Result<String> {
    let words = split(text);
    if let Some(wrong) = words
        .iter()
        .find(|word| Language::English.find_word(word).is_none())
    {
        let shown: String = wrong.chars().take(20).collect();
        bail!("“{shown}” isn’t a recovery word. Check its spelling.");
    }
    if ![12, 24].contains(&words.len()) {
        let count = words.len();
        bail!(
            "That’s {count} {}. There should be 12.",
            if count == 1 { "word" } else { "words" }
        );
    }
    Mnemonic::parse_in(Language::English, words.join(" "))
        .map(|words| words.to_string())
        .map_err(|_| {
            anyhow::anyhow!("These words don’t fit together. Check each word and their order.")
        })
}

fn seed(words: &str) -> Result<[u8; 64]> {
    Ok(Mnemonic::parse_in(Language::English, words)
        .map_err(|_| anyhow::anyhow!("Invalid recovery words"))?
        .to_seed(""))
}
fn derive<const N: usize>(words: &str, purpose: &[u8], about: &str) -> Result<[u8; N]> {
    let mut info = purpose.to_vec();
    if !about.is_empty() {
        info.push(b'\n');
        info.extend_from_slice(about.as_bytes());
    }
    let mut out = [0u8; N];
    Hkdf::<Sha256>::new(None, &seed(words)?)
        .expand(&info, &mut out)
        .map_err(|_| anyhow::anyhow!("Invalid recovery key"))?;
    Ok(out)
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The secret key of the profile that belongs to these words.
pub fn profile_secret(words: &str) -> Result<String> {
    let keys =
        Keys::from_mnemonic(words, None).map_err(|_| anyhow::anyhow!("Invalid recovery words"))?;
    Ok(keys.secret_key().to_secret_hex())
}

/// The wallet seed of the device that made the words. Any Cashu wallet restores the same from the words.
pub fn first_wallet_seed(words: &str) -> Result<String> {
    Ok(hex(&seed(words)?))
}

/// The wallet seed of another device. Two devices that count coins in the same wallet would trip over each other.
pub fn device_wallet_seed(words: &str, device: &str) -> Result<String> {
    let device = PublicKey::from_hex(device).context("Invalid wallet device")?;
    Ok(hex(&derive::<64>(words, WALLET, &device.to_hex())?))
}

/// Signs the entries of the optional copy. Nothing links this key to the profile.
pub fn copy_keys(words: &str) -> Result<Keys> {
    Ok(Keys::new(nostr::SecretKey::from_slice(&derive::<32>(
        words, COPY_NAME, "",
    )?)?))
}
/// Under which name a device keeps its entry. It does not say which device that is.
pub fn copy_entry(words: &str, device: &str) -> Result<String> {
    let device = PublicKey::from_hex(device).context("Invalid device")?;
    Ok(hex(&derive::<16>(words, COPY_ENTRY, &device.to_hex())?))
}

/// Which two words a person types back, so that a missing or swapped word shows before it matters.
pub fn words_to_check() -> (u32, u32) {
    let pick = || OsRng.next_u32() % 12;
    let first = pick();
    loop {
        let second = pick();
        if second != first {
            return (first.min(second), first.max(second));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_vectors_match_the_website() {
        let shared: Value =
            serde_json::from_str(include_str!("../../../shared/recovery-words.json")).unwrap();
        for row in shared["profiles"].as_array().unwrap() {
            let words = row["words"].as_str().unwrap();
            assert_eq!(read(words).unwrap(), words);
            assert_eq!(profile_secret(words).unwrap(), row["profile"]);
            assert_eq!(first_wallet_seed(words).unwrap(), row["firstWallet"]);
            let device = row["device"].as_str().unwrap();
            assert_eq!(
                device_wallet_seed(words, device).unwrap(),
                row["deviceWallet"]
            );
            assert_eq!(
                copy_keys(words).unwrap().public_key().to_hex(),
                row["copyName"]
            );
            assert_eq!(copy_entry(words, device).unwrap(), row["copyEntry"]);
        }
        for row in shared["typed"].as_array().unwrap() {
            let read = read(row["text"].as_str().unwrap());
            match row["words"].as_str() {
                Some(words) => assert_eq!(read.unwrap(), words),
                None => assert_eq!(read.unwrap_err().to_string(), row["problem"]),
            }
        }
    }

    #[test]
    fn new_words_open_a_profile_and_two_wallets_that_differ() {
        let words = generate().unwrap();
        assert_eq!(words.split(' ').count(), 12);
        assert_ne!(words, generate().unwrap());
        assert_eq!(read(&words).unwrap(), words);
        let secret = profile_secret(&words).unwrap();
        let first = first_wallet_seed(&words).unwrap();
        let device = Keys::generate().public_key().to_hex();
        let other = device_wallet_seed(&words, &device).unwrap();
        assert!(first != other && !first.contains(&secret) && !other.contains(&secret));
        assert!(device_wallet_seed(&words, "not a device").is_err());
    }

    #[test]
    fn a_backup_key_is_not_taken_for_words() {
        assert!(!looks_like_words("nsec1abc"));
        assert!(!looks_like_words("  nsec1abc \n"));
        assert!(looks_like_words("leader monkey"));
    }

    #[test]
    fn two_different_words_are_asked_for() {
        for _ in 0..200 {
            let (first, second) = words_to_check();
            assert!(first < second && second < 12);
        }
    }
}
