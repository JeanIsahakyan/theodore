//! A device's ed25519 key (docs/fleet.md "Trust"). The private half lives in
//! the keychain as PKCS#8 (base64), never on the wire.

use ring::rand::SystemRandom;
use ring::signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey};
use sha2_free::short_hash;

use crate::{b64, unb64};

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum KeyError {
    #[error("couldn't generate a device key")]
    Generate,
    #[error("stored device key is unreadable")]
    Unreadable,
}

pub struct DeviceKey {
    pair: Ed25519KeyPair,
    pkcs8_b64: String,
    /// The 32-byte ed25519 seed: what the blob key is derived from
    /// (`blob::x25519_secret_from_ed25519_seed`).
    seed: [u8; 32],
}

/// PKCS#8 (RFC 8410): the seed is the OCTET STRING inside the private key's
/// OCTET STRING, `04 22 04 20 <32 bytes>`.
const PKCS8_SEED_MARK: [u8; 4] = [0x04, 0x22, 0x04, 0x20];

impl std::fmt::Debug for DeviceKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceKey")
            .field("public_key", &self.public_key())
            .finish_non_exhaustive()
    }
}

impl DeviceKey {
    pub fn generate() -> Result<Self, KeyError> {
        let doc =
            Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).map_err(|_| KeyError::Generate)?;
        Self::from_pkcs8(doc.as_ref())
    }

    /// A key from a fixed 32-byte seed: only for shared test vectors
    /// (`cloud/src/gen/fleet-vectors.json`), never for a device.
    pub fn from_seed_for_vectors(seed: &[u8; 32]) -> Result<Self, KeyError> {
        let pair = Ed25519KeyPair::from_seed_unchecked(seed).map_err(|_| KeyError::Unreadable)?;
        Ok(DeviceKey {
            pair,
            pkcs8_b64: String::new(),
            seed: *seed,
        })
    }

    /// A device key from its 32-byte ed25519 seed: the cloud device's,
    /// made in the cloud and handed to its container
    /// (`THEODORE_DEVICE_SEED`, docs/cloud-spaces.md "Container env").
    /// Unlike [`DeviceKey::from_seed_for_vectors`] it has a PKCS#8 form, so
    /// it can be stored like any device's ([`DeviceKey::to_secret`]).
    pub fn from_seed(seed: &[u8; 32]) -> Result<Self, KeyError> {
        let pair = Ed25519KeyPair::from_seed_unchecked(seed).map_err(|_| KeyError::Unreadable)?;
        // PKCS#8 v2 (RFC 8410 / 5958) as ring writes it: version 1, the
        // ed25519 OID, the seed, then the public key.
        let mut doc = Vec::with_capacity(85);
        doc.extend_from_slice(&[
            0x30, 0x53, 0x02, 0x01, 0x01, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
        ]);
        doc.extend_from_slice(&PKCS8_SEED_MARK);
        doc.extend_from_slice(seed);
        doc.extend_from_slice(&[0xa1, 0x23, 0x03, 0x21, 0x00]);
        doc.extend_from_slice(pair.public_key().as_ref());
        Self::from_pkcs8(&doc)
    }

    fn from_pkcs8(bytes: &[u8]) -> Result<Self, KeyError> {
        let pair = Ed25519KeyPair::from_pkcs8(bytes).map_err(|_| KeyError::Unreadable)?;
        let seed = seed_of_pkcs8(bytes, pair.public_key().as_ref()).ok_or(KeyError::Unreadable)?;
        Ok(DeviceKey {
            pair,
            pkcs8_b64: b64(bytes),
            seed,
        })
    }

    /// The 32-byte seed the key was made from. Only
    /// [`crate::blob::open_blob`] needs it; never on the wire.
    pub fn seed(&self) -> &[u8; 32] {
        &self.seed
    }

    /// What to store in the keychain.
    pub fn to_secret(&self) -> &str {
        &self.pkcs8_b64
    }

    pub fn from_secret(secret: &str) -> Result<Self, KeyError> {
        let bytes = unb64(secret.trim()).ok_or(KeyError::Unreadable)?;
        Self::from_pkcs8(&bytes)
    }

    /// Base64 of the raw 32-byte public key.
    pub fn public_key(&self) -> String {
        b64(self.pair.public_key().as_ref())
    }

    /// Base64 signature over `msg`.
    pub fn sign(&self, msg: &[u8]) -> String {
        b64(self.pair.sign(msg).as_ref())
    }
}

/// The seed inside a PKCS#8 document, checked against the pair's public
/// key (the document's layout is ring's, but the check makes it exact).
fn seed_of_pkcs8(doc: &[u8], public_key: &[u8]) -> Option<[u8; 32]> {
    let at = doc
        .windows(PKCS8_SEED_MARK.len())
        .position(|w| w == PKCS8_SEED_MARK)?
        + PKCS8_SEED_MARK.len();
    let seed: [u8; 32] = doc.get(at..at + 32)?.try_into().ok()?;
    let again = Ed25519KeyPair::from_seed_unchecked(&seed).ok()?;
    (again.public_key().as_ref() == public_key).then_some(seed)
}

/// Checks a base64 signature over `msg` against a base64 public key.
pub fn verify(public_key: &str, msg: &[u8], signature: &str) -> bool {
    let (Some(pk), Some(sig)) = (unb64(public_key), unb64(signature)) else {
        return false;
    };
    if pk.len() != 32 {
        return false;
    }
    UnparsedPublicKey::new(&ED25519, pk)
        .verify(msg, &sig)
        .is_ok()
}

/// A human-comparable fingerprint of a public key: the first 128 bits of
/// its SHA-256 as 8 groups of 4 hex characters ("a1b2 c3d4 … 0718"), shown
/// on both devices when trust is given.
pub fn fingerprint(public_key: &str) -> String {
    short_hash(public_key)
}

mod sha2_free {
    //! SHA-256 via ring (no extra dependency).
    use ring::digest::{SHA256, digest};

    pub fn short_hash(s: &str) -> String {
        let d = digest(&SHA256, s.as_bytes());
        let hex: String = d.as_ref()[..16]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        hex.as_bytes()
            .chunks(4)
            .map(|c| std::str::from_utf8(c).unwrap_or_default())
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[cfg(test)]
mod seed_tests {
    use super::*;

    #[test]
    fn a_key_from_its_seed_is_the_same_key_and_round_trips_as_a_secret() {
        let made = DeviceKey::generate().unwrap();
        let again = DeviceKey::from_seed(made.seed()).unwrap();
        assert_eq!(again.public_key(), made.public_key());
        assert_eq!(again.seed(), made.seed());
        // Stored like any device's key, read back the same.
        let stored = DeviceKey::from_secret(again.to_secret()).unwrap();
        assert_eq!(stored.public_key(), made.public_key());
        let sig = stored.sign(b"hello");
        assert!(verify(&made.public_key(), b"hello", &sig));
    }

    #[test]
    fn the_vectors_seed_gives_the_vectors_key() {
        let seed = [9u8; 32];
        let a = DeviceKey::from_seed(&seed).unwrap();
        let b = DeviceKey::from_seed_for_vectors(&seed).unwrap();
        assert_eq!(a.public_key(), b.public_key());
        assert!(!a.to_secret().is_empty());
    }
}
