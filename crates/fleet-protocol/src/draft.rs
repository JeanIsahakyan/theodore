//! Composer drafts across a user's devices (protocol 14, docs/fleet.md
//! "Drafts"): what is typed in a space's composer, kept by the cloud as one
//! record per (user, space) that it can't read.
//!
//! ```text
//! "theodore-draft-v1"
//! writer     K random (32), nonce random (24), eph_sk random (32) ─▶ eph_pk
//! content    ciphertext = XChaCha20-Poly1305(K, nonce,
//!                           aad = space ‖ 0x00 ‖ device_id ‖ 0x00 ‖ u64be(updated_ms),
//!                           JSON(DraftContent))
//! recipient  x25519_pk = birational(ed25519 pk)  (every device the writer pins, and itself)
//!            kek = HKDF-SHA256(ikm = X25519(eph_sk, x25519_pk), salt = eph_pk ‖ x25519_pk,
//!                              info = "theodore-draft-v1", 32)
//!            wrapped = XChaCha20-Poly1305(kek, nonce = 0²⁴, aad = "theodore-draft-key", K)
//! record     DraftBody{space, device_id, updated_ms, sealed?} signed by the writer
//!            (Domain::Draft); `sealed: None` clears the draft
//! ```
//!
//! No new key, no new trust: as for blobs, the encryption keys derive from
//! the ed25519 device keys every device already pins. A draft reaches the
//! devices its writer trusts; the cloud orders records by `(updated_ms,
//! device_id)` (last writer wins) and never sees the text.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use specta::Type;
use x25519_dalek::{PublicKey, StaticSecret};

use crate::blob::{x25519_public_from_ed25519, x25519_secret_from_ed25519_seed};
use crate::{DeviceId, DeviceKey, Domain, EnvelopeError, SignedEnvelope, Signer, b64, unb64};

/// The HKDF info and the scheme's name.
pub const INFO: &[u8] = b"theodore-draft-v1";
/// The AAD of every wrapped content key.
pub const KEY_AAD: &[u8] = b"theodore-draft-key";
/// A draft's text, at most (UTF-8 bytes); a longer one stays on its device.
pub const MAX_DRAFT_TEXT_BYTES: usize = 16 * 1024;
/// The JSON of a [`DraftContent`], at most.
pub const MAX_DRAFT_CONTENT_BYTES: usize = 24 * 1024;
/// Devices one draft is sealed for, at most (the user's 20 devices).
pub const MAX_DRAFT_RECIPIENTS: usize = 20;
/// A signed draft record's JSON (the envelope), at most: the cloud refuses
/// a larger one with `fleet.too_large`.
pub const MAX_DRAFT_ENVELOPE_BYTES: usize = 48 * 1024;
/// A draft key, at most.
pub const MAX_DRAFT_KEY_CHARS: usize = 160;
/// A draft (or its clearing) not written for this long is dropped.
pub const DRAFT_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
/// Drafts the cloud keeps per user, at most (the oldest go first).
pub const MAX_DRAFTS_PER_USER: usize = 500;
/// How far ahead of the cloud's clock a record's `updated_ms` may be.
pub const DRAFT_FUTURE_SKEW_MS: u64 = 5 * 60 * 1000;
/// Records in one `drafts` frame, at most (a sync may take several).
pub const MAX_DRAFTS_PER_FRAME: usize = 4;

/// What a draft says, as JSON inside the ciphertext. Only the text crosses
/// devices: attachments stay on the device that picked them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DraftContent {
    pub text: String,
}

/// One device's copy of the content key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DraftKeyWrap {
    pub device_id: DeviceId,
    /// Base64 of the 32-byte content key and its 16-byte tag.
    pub wrapped: String,
}

/// The encrypted part of a draft record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SealedDraft {
    /// Base64, 32 bytes.
    pub eph_pk: String,
    /// Base64, 24 bytes.
    pub nonce: String,
    /// Base64 of the content's JSON and its 16-byte tag.
    pub ciphertext: String,
    /// One per recipient, the writer included.
    pub keys: Vec<DraftKeyWrap>,
}

/// One space's draft as its last writer signed it ([`Domain::Draft`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DraftBody {
    /// The draft key ([`draft_key_ok`]): the space's `rs_` id when it has
    /// one, else `<host device id>/<local space id>`.
    pub space: String,
    /// The writer.
    pub device_id: DeviceId,
    /// Unix ms of the edit at the writer: with `device_id`, the record's
    /// order (last writer wins, [`draft_newer`]).
    pub updated_ms: u64,
    /// `None`: the draft was cleared (sent, or emptied).
    #[serde(default)]
    pub sealed: Option<SealedDraft>,
}

impl Signer for DraftBody {
    fn signer(&self) -> &str {
        &self.device_id
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum DraftError {
    #[error("invalid draft: {0}")]
    Invalid(&'static str),
    #[error("draft too large")]
    TooLarge,
    #[error("no usable recipient")]
    NoRecipient,
    #[error("not sealed for this device")]
    NotForMe,
    #[error("draft doesn't open")]
    Tamper,
    #[error(transparent)]
    Envelope(#[from] EnvelopeError),
    #[error("no randomness")]
    Rng,
}

/// Whether `s` is a draft key: 1 to [`MAX_DRAFT_KEY_CHARS`] of
/// `[A-Za-z0-9_.:/-]`.
pub fn draft_key_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_DRAFT_KEY_CHARS
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'/' | b'-'))
}

/// The draft key of a space that has no fleet id: `<host>/<local id>`.
pub fn local_draft_key(host_device: &str, local_space: &str) -> String {
    format!("{host_device}/{local_space}")
}

/// Last writer wins: `a` is newer than `b` when its `updated_ms` is later,
/// or equal with a greater device id.
pub fn draft_newer(a_ms: u64, a_device: &str, b_ms: u64, b_device: &str) -> bool {
    (a_ms, a_device) > (b_ms, b_device)
}

/// The AAD of a draft's content: `space ‖ 0 ‖ device_id ‖ 0 ‖ u64be(updated_ms)`.
pub fn content_aad(space: &str, device_id: &str, updated_ms: u64) -> Vec<u8> {
    let mut a = Vec::with_capacity(space.len() + device_id.len() + 10);
    a.extend_from_slice(space.as_bytes());
    a.push(0);
    a.extend_from_slice(device_id.as_bytes());
    a.push(0);
    a.extend_from_slice(&updated_ms.to_be_bytes());
    a
}

/// `HKDF-SHA256(ikm = shared, salt = eph_pk ‖ recipient, info = INFO)`.
pub fn kek(shared: &[u8; 32], eph_pk: &[u8; 32], recipient_x25519_pk: &[u8; 32]) -> [u8; 32] {
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(eph_pk);
    salt[32..].copy_from_slice(recipient_x25519_pk);
    let mut key = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&salt), shared)
        .expand(INFO, &mut key)
        .expect("32 bytes is a valid HKDF length");
    key
}

/// What [`seal_draft`] draws at random; fixed for test vectors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftParams {
    pub content_key: [u8; 32],
    /// Clamped on use (X25519 does), so any 32 bytes do.
    pub eph_sk: [u8; 32],
    pub nonce: [u8; 24],
}

impl DraftParams {
    pub fn random() -> Result<Self, DraftError> {
        let rng = SystemRandom::new();
        let mut p = DraftParams {
            content_key: [0; 32],
            eph_sk: [0; 32],
            nonce: [0; 24],
        };
        rng.fill(&mut p.content_key).map_err(|_| DraftError::Rng)?;
        rng.fill(&mut p.eph_sk).map_err(|_| DraftError::Rng)?;
        rng.fill(&mut p.nonce).map_err(|_| DraftError::Rng)?;
        Ok(p)
    }
}

/// A draft record signed by `key` as `device_id`: `content` sealed for every
/// recipient `(device id, base64 ed25519 public key)` (the writer's own
/// should be one), or a clearing when `content` is `None`. Recipients whose
/// key isn't a curve point are skipped; a repeated id counts once.
pub fn seal_draft(
    key: &DeviceKey,
    space: &str,
    device_id: &str,
    updated_ms: u64,
    content: Option<&DraftContent>,
    recipients: &[(String, String)],
) -> Result<SignedEnvelope, DraftError> {
    seal_draft_with(
        &DraftParams::random()?,
        key,
        space,
        device_id,
        updated_ms,
        content,
        recipients,
    )
}

/// [`seal_draft`] with the random parts given.
pub fn seal_draft_with(
    params: &DraftParams,
    key: &DeviceKey,
    space: &str,
    device_id: &str,
    updated_ms: u64,
    content: Option<&DraftContent>,
    recipients: &[(String, String)],
) -> Result<SignedEnvelope, DraftError> {
    let sealed = match content {
        None => None,
        Some(c) => Some(seal_content(
            params, space, device_id, updated_ms, c, recipients,
        )?),
    };
    let body = DraftBody {
        space: space.to_string(),
        device_id: device_id.to_string(),
        updated_ms,
        sealed,
    };
    body.validate()?;
    let env = SignedEnvelope::seal_as(&body, key, Domain::Draft);
    if envelope_len(&env) > MAX_DRAFT_ENVELOPE_BYTES {
        return Err(DraftError::TooLarge);
    }
    Ok(env)
}

fn seal_content(
    params: &DraftParams,
    space: &str,
    device_id: &str,
    updated_ms: u64,
    content: &DraftContent,
    recipients: &[(String, String)],
) -> Result<SealedDraft, DraftError> {
    if content.text.len() > MAX_DRAFT_TEXT_BYTES {
        return Err(DraftError::TooLarge);
    }
    let json = serde_json::to_vec(content).map_err(|_| DraftError::Invalid("content"))?;
    if json.len() > MAX_DRAFT_CONTENT_BYTES {
        return Err(DraftError::TooLarge);
    }
    let sk = StaticSecret::from(params.eph_sk);
    let eph_pk = PublicKey::from(&sk).to_bytes();
    let mut keys: Vec<DraftKeyWrap> = Vec::new();
    for (id, pk) in recipients {
        if keys.iter().any(|k| &k.device_id == id) {
            continue;
        }
        let Some(x) = unb64(pk)
            .and_then(|b| <[u8; 32]>::try_from(b).ok())
            .and_then(|b| x25519_public_from_ed25519(&b))
        else {
            continue;
        };
        let shared = sk.diffie_hellman(&PublicKey::from(x)).to_bytes();
        let k = kek(&shared, &eph_pk, &x);
        let wrapped = XChaCha20Poly1305::new(&k.into())
            .encrypt(
                XNonce::from_slice(&[0u8; 24]),
                Payload {
                    msg: &params.content_key,
                    aad: KEY_AAD,
                },
            )
            .map_err(|_| DraftError::Tamper)?;
        keys.push(DraftKeyWrap {
            device_id: id.clone(),
            wrapped: b64(&wrapped),
        });
        if keys.len() == MAX_DRAFT_RECIPIENTS {
            break;
        }
    }
    if keys.is_empty() {
        return Err(DraftError::NoRecipient);
    }
    let ciphertext = XChaCha20Poly1305::new(&params.content_key.into())
        .encrypt(
            XNonce::from_slice(&params.nonce),
            Payload {
                msg: &json,
                aad: &content_aad(space, device_id, updated_ms),
            },
        )
        .map_err(|_| DraftError::Tamper)?;
    Ok(SealedDraft {
        eph_pk: b64(&eph_pk),
        nonce: b64(&params.nonce),
        ciphertext: b64(&ciphertext),
        keys,
    })
}

/// The JSON length of a signed record, as the cloud measures it.
pub fn envelope_len(env: &SignedEnvelope) -> usize {
    serde_json::to_string(env).map_or(usize::MAX, |s| s.len())
}

/// Opens a record: the signature against `signer_pk` (the writer's key as
/// pinned here, or this device's own), its bounds, then the content with
/// this device's seed. A clearing opens to `None`.
pub fn open_draft(
    env: &SignedEnvelope,
    signer_pk: &str,
    own_device: &str,
    own_seed: &[u8; 32],
) -> Result<(DraftBody, Option<DraftContent>), DraftError> {
    if envelope_len(env) > MAX_DRAFT_ENVELOPE_BYTES {
        return Err(DraftError::TooLarge);
    }
    let body: DraftBody = env.open_as(signer_pk, Domain::Draft)?;
    body.validate()?;
    let Some(sealed) = &body.sealed else {
        return Ok((body, None));
    };
    let wrap = sealed
        .keys
        .iter()
        .find(|k| k.device_id == own_device)
        .ok_or(DraftError::NotForMe)?;
    let eph_pk: [u8; 32] = unb64(&sealed.eph_pk)
        .and_then(|b| b.try_into().ok())
        .ok_or(DraftError::Invalid("eph_pk"))?;
    let nonce: [u8; 24] = unb64(&sealed.nonce)
        .and_then(|b| b.try_into().ok())
        .ok_or(DraftError::Invalid("nonce"))?;
    let sk = StaticSecret::from(x25519_secret_from_ed25519_seed(own_seed));
    let own_pk = PublicKey::from(&sk).to_bytes();
    let shared = sk.diffie_hellman(&PublicKey::from(eph_pk)).to_bytes();
    let k = kek(&shared, &eph_pk, &own_pk);
    let wrapped = unb64(&wrap.wrapped).ok_or(DraftError::Invalid("wrapped"))?;
    let content_key: [u8; 32] = XChaCha20Poly1305::new(&k.into())
        .decrypt(
            XNonce::from_slice(&[0u8; 24]),
            Payload {
                msg: &wrapped,
                aad: KEY_AAD,
            },
        )
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or(DraftError::Tamper)?;
    let ciphertext = unb64(&sealed.ciphertext).ok_or(DraftError::Invalid("ciphertext"))?;
    let json = XChaCha20Poly1305::new(&content_key.into())
        .decrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: &content_aad(&body.space, &body.device_id, body.updated_ms),
            },
        )
        .map_err(|_| DraftError::Tamper)?;
    if json.len() > MAX_DRAFT_CONTENT_BYTES {
        return Err(DraftError::TooLarge);
    }
    let content: DraftContent =
        serde_json::from_slice(&json).map_err(|_| DraftError::Invalid("content"))?;
    if content.text.len() > MAX_DRAFT_TEXT_BYTES {
        return Err(DraftError::TooLarge);
    }
    Ok((body, Some(content)))
}

impl DraftBody {
    /// The key, the writer's id, a non-zero time, and the sealed part's
    /// shape: 1 to [`MAX_DRAFT_RECIPIENTS`] distinct recipients, base64
    /// fields of their lengths.
    pub fn validate(&self) -> Result<(), DraftError> {
        if !draft_key_ok(&self.space) {
            return Err(DraftError::Invalid("space"));
        }
        if self.device_id.is_empty() || self.device_id.len() > 64 {
            return Err(DraftError::Invalid("device_id"));
        }
        if self.updated_ms == 0 {
            return Err(DraftError::Invalid("updated_ms"));
        }
        let Some(s) = &self.sealed else {
            return Ok(());
        };
        let len = |v: &str| unb64(v).map(|b| b.len());
        if len(&s.eph_pk) != Some(32) {
            return Err(DraftError::Invalid("eph_pk"));
        }
        if len(&s.nonce) != Some(24) {
            return Err(DraftError::Invalid("nonce"));
        }
        match len(&s.ciphertext) {
            Some(n) if (16..=MAX_DRAFT_CONTENT_BYTES + 16).contains(&n) => {}
            Some(_) => return Err(DraftError::TooLarge),
            None => return Err(DraftError::Invalid("ciphertext")),
        }
        if s.keys.is_empty() || s.keys.len() > MAX_DRAFT_RECIPIENTS {
            return Err(DraftError::Invalid("keys"));
        }
        let mut ids = std::collections::HashSet::new();
        for k in &s.keys {
            if k.device_id.is_empty() || k.device_id.len() > 64 || !ids.insert(&k.device_id) {
                return Err(DraftError::Invalid("keys"));
            }
            if len(&k.wrapped) != Some(48) {
                return Err(DraftError::Invalid("wrapped"));
            }
        }
        Ok(())
    }
}
