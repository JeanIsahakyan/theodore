//! A secret value from one device to the host that stores it (docs/fleet.md
//! "Secrets"): sealed for the host's device key, carried inside the signed
//! `answer_secret` request. The cloud relays ciphertext only: it has no key
//! that opens it, and the request body it stores or logs holds nothing else.
//!
//! ```text
//! "theodore-secret-v1"
//! recipient  x25519_pk = birational(ed25519 pk of the host, as pinned)
//! sender     eph_sk random ─▶ eph_pk;  shared = X25519(eph_sk, x25519_pk)
//!            key = HKDF-SHA256(shared, salt = eph_pk ‖ x25519_pk, info = "theodore-secret-v1", 32)
//!            plain = u16be(len) ‖ value ‖ zeros, padded to a multiple of 256 bytes
//!            XChaCha20-Poly1305(key, nonce 24 random, aad = "theodore-secret-v1" ‖ 0 ‖ space ‖ 0 ‖ ask_id, plain)
//! ```
//!
//! The AAD ties the ciphertext to the space and question it answers: lifted
//! into another request it doesn't open. The padding hides the value's
//! length from the relay (all but the bucket).

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use specta::Type;
use x25519_dalek::{PublicKey, StaticSecret};

use crate::blob::{x25519_public_from_ed25519, x25519_secret_from_ed25519_seed};
use crate::{b64, unb64};

/// The HKDF info, the AAD prefix and the scheme's name.
pub const SECRET_INFO: &[u8] = b"theodore-secret-v1";
/// The nonce of XChaCha20-Poly1305.
pub const SECRET_NONCE_BYTES: usize = 24;
/// The longest value, as the host's keychain takes it (`MAX_SECRET_LEN`).
pub const MAX_SECRET_BYTES: usize = 16 * 1024;
/// Plaintexts are padded to a multiple of this.
pub const PAD_BYTES: usize = 256;
/// The longest ciphertext the cloud and the host take: the longest padded
/// plaintext plus the tag.
pub const MAX_SEALED_BYTES: usize = MAX_SECRET_BYTES + 2 + PAD_BYTES + 16;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SecretError {
    #[error("the value is empty")]
    Empty,
    #[error("the value is too long")]
    TooLong,
    #[error("recipient key unusable")]
    BadRecipientKey,
    #[error("malformed sealed secret")]
    Malformed,
    /// Wrong recipient, another question, or altered in transit.
    #[error("the sealed secret doesn't open")]
    Tamper,
    #[error("no randomness")]
    Rng,
}

/// A secret value encrypted for one device. No `Debug` of the plaintext
/// exists; this holds ciphertext only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SealedSecret {
    /// Base64 of the sender's ephemeral X25519 public key (32 bytes).
    pub eph_pk: String,
    /// Base64 of the 24-byte nonce.
    pub nonce: String,
    /// Base64 of the ciphertext with its 16-byte tag.
    pub ciphertext: String,
}

/// The question id a `put_secret`'s value is sealed with: it names the
/// variable, so the ciphertext can't be replayed as another's.
pub fn put_ask_id(name: &str) -> String {
    format!("put:{name}")
}

fn aad(space: &str, ask_id: &str) -> Vec<u8> {
    let mut a = Vec::with_capacity(SECRET_INFO.len() + space.len() + ask_id.len() + 2);
    a.extend_from_slice(SECRET_INFO);
    a.push(0);
    a.extend_from_slice(space.as_bytes());
    a.push(0);
    a.extend_from_slice(ask_id.as_bytes());
    a
}

fn derive(shared: &[u8], eph_pk: &[u8; 32], recipient: &[u8; 32]) -> [u8; 32] {
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(eph_pk);
    salt[32..].copy_from_slice(recipient);
    let mut key = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&salt), shared)
        .expand(SECRET_INFO, &mut key)
        .expect("32 bytes is a valid HKDF length");
    key
}

/// The plaintext as sealed: `u16be(len) ‖ value ‖ zeros` up to a multiple of
/// [`PAD_BYTES`].
fn pad(value: &[u8]) -> Vec<u8> {
    let total = (value.len() + 2).div_ceil(PAD_BYTES) * PAD_BYTES;
    let mut p = Vec::with_capacity(total);
    p.extend_from_slice(&(value.len() as u16).to_be_bytes());
    p.extend_from_slice(value);
    p.resize(total, 0);
    p
}

/// Encrypts `value` for the device whose ed25519 public key (base64, as
/// pinned) is `recipient_ed25519_pk`, bound to `space` and `ask_id`.
pub fn seal_secret(
    recipient_ed25519_pk: &str,
    space: &str,
    ask_id: &str,
    value: &str,
) -> Result<SealedSecret, SecretError> {
    let rng = SystemRandom::new();
    let mut eph_sk = [0u8; 32];
    let mut nonce = [0u8; SECRET_NONCE_BYTES];
    rng.fill(&mut eph_sk).map_err(|_| SecretError::Rng)?;
    rng.fill(&mut nonce).map_err(|_| SecretError::Rng)?;
    seal_secret_with(&eph_sk, &nonce, recipient_ed25519_pk, space, ask_id, value)
}

/// [`seal_secret`] with the random parts given (test vectors).
pub fn seal_secret_with(
    eph_sk: &[u8; 32],
    nonce: &[u8; SECRET_NONCE_BYTES],
    recipient_ed25519_pk: &str,
    space: &str,
    ask_id: &str,
    value: &str,
) -> Result<SealedSecret, SecretError> {
    if value.is_empty() {
        return Err(SecretError::Empty);
    }
    if value.len() > MAX_SECRET_BYTES {
        return Err(SecretError::TooLong);
    }
    let pk: [u8; 32] = unb64(recipient_ed25519_pk)
        .and_then(|b| b.try_into().ok())
        .ok_or(SecretError::BadRecipientKey)?;
    let recipient = x25519_public_from_ed25519(&pk).ok_or(SecretError::BadRecipientKey)?;
    let sk = StaticSecret::from(*eph_sk);
    let eph_pk = PublicKey::from(&sk).to_bytes();
    let shared = sk.diffie_hellman(&PublicKey::from(recipient));
    let key = derive(shared.as_bytes(), &eph_pk, &recipient);
    let ciphertext = XChaCha20Poly1305::new(&key.into())
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: &pad(value.as_bytes()),
                aad: &aad(space, ask_id),
            },
        )
        .map_err(|_| SecretError::Tamper)?;
    Ok(SealedSecret {
        eph_pk: b64(&eph_pk),
        nonce: b64(nonce),
        ciphertext: b64(&ciphertext),
    })
}

impl SealedSecret {
    /// Every field the right size, as the cloud and the host check before
    /// anything is opened.
    pub fn validate(&self) -> Result<(), SecretError> {
        let eph = unb64(&self.eph_pk).ok_or(SecretError::Malformed)?;
        let nonce = unb64(&self.nonce).ok_or(SecretError::Malformed)?;
        let ct = unb64(&self.ciphertext).ok_or(SecretError::Malformed)?;
        if eph.len() != 32 || nonce.len() != SECRET_NONCE_BYTES {
            return Err(SecretError::Malformed);
        }
        if ct.len() < 16 + PAD_BYTES || ct.len() > MAX_SEALED_BYTES {
            return Err(SecretError::Malformed);
        }
        Ok(())
    }
}

/// Decrypts a secret sealed for the device with ed25519 seed `own_seed`, for
/// `space` and `ask_id`. Nothing is returned unless the tag opens.
pub fn open_secret(
    own_seed: &[u8; 32],
    space: &str,
    ask_id: &str,
    sealed: &SealedSecret,
) -> Result<String, SecretError> {
    sealed.validate()?;
    let eph_pk: [u8; 32] = unb64(&sealed.eph_pk)
        .and_then(|b| b.try_into().ok())
        .ok_or(SecretError::Malformed)?;
    let nonce = unb64(&sealed.nonce).ok_or(SecretError::Malformed)?;
    let ct = unb64(&sealed.ciphertext).ok_or(SecretError::Malformed)?;
    let sk = StaticSecret::from(x25519_secret_from_ed25519_seed(own_seed));
    let own_pk = PublicKey::from(&sk).to_bytes();
    let shared = sk.diffie_hellman(&PublicKey::from(eph_pk));
    let key = derive(shared.as_bytes(), &eph_pk, &own_pk);
    let plain = XChaCha20Poly1305::new(&key.into())
        .decrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &ct,
                aad: &aad(space, ask_id),
            },
        )
        .map_err(|_| SecretError::Tamper)?;
    if plain.len() < 2 {
        return Err(SecretError::Malformed);
    }
    let len = u16::from_be_bytes([plain[0], plain[1]]) as usize;
    if len == 0 || len > MAX_SECRET_BYTES || 2 + len > plain.len() {
        return Err(SecretError::Malformed);
    }
    String::from_utf8(plain[2..2 + len].to_vec()).map_err(|_| SecretError::Malformed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DeviceKey;

    #[test]
    fn opens_for_the_recipient_only() {
        let host = DeviceKey::generate().unwrap();
        let other = DeviceKey::generate().unwrap();
        let s = seal_secret(&host.public_key(), "rs_1", "ask_1", "sk-live-abc123").unwrap();
        assert_eq!(
            open_secret(host.seed(), "rs_1", "ask_1", &s).unwrap(),
            "sk-live-abc123"
        );
        assert_eq!(
            open_secret(other.seed(), "rs_1", "ask_1", &s),
            Err(SecretError::Tamper)
        );
    }

    #[test]
    fn bound_to_its_space_and_question() {
        let host = DeviceKey::generate().unwrap();
        let s = seal_secret(&host.public_key(), "rs_1", "ask_1", "v").unwrap();
        assert!(open_secret(host.seed(), "rs_2", "ask_1", &s).is_err());
        assert!(open_secret(host.seed(), "rs_1", "ask_2", &s).is_err());
    }

    #[test]
    fn ciphertext_hides_the_value_and_its_exact_length() {
        let host = DeviceKey::generate().unwrap();
        let a = seal_secret(&host.public_key(), "s", "a", "x").unwrap();
        let b = seal_secret(&host.public_key(), "s", "a", &"y".repeat(200)).unwrap();
        assert_eq!(a.ciphertext.len(), b.ciphertext.len());
        let json = serde_json::to_string(&a).unwrap();
        assert!(!json.contains("\"x\""));
        // Same value twice: different ciphertext (fresh key and nonce).
        let c = seal_secret(&host.public_key(), "s", "a", "x").unwrap();
        assert_ne!(a.ciphertext, c.ciphertext);
    }

    #[test]
    fn altered_or_malformed_is_refused() {
        let host = DeviceKey::generate().unwrap();
        let mut s = seal_secret(&host.public_key(), "s", "a", "value").unwrap();
        let mut ct = unb64(&s.ciphertext).unwrap();
        ct[3] ^= 1;
        s.ciphertext = b64(&ct);
        assert_eq!(
            open_secret(host.seed(), "s", "a", &s),
            Err(SecretError::Tamper)
        );
        s.ciphertext = "!!".into();
        assert_eq!(s.validate(), Err(SecretError::Malformed));
    }

    #[test]
    fn bounds() {
        let host = DeviceKey::generate().unwrap();
        assert_eq!(
            seal_secret(&host.public_key(), "s", "a", "").unwrap_err(),
            SecretError::Empty
        );
        let long = "z".repeat(MAX_SECRET_BYTES + 1);
        assert_eq!(
            seal_secret(&host.public_key(), "s", "a", &long).unwrap_err(),
            SecretError::TooLong
        );
        let max = "z".repeat(MAX_SECRET_BYTES);
        let s = seal_secret(&host.public_key(), "s", "a", &max).unwrap();
        assert!(s.validate().is_ok());
        assert_eq!(open_secret(host.seed(), "s", "a", &s).unwrap(), max);
    }
}
