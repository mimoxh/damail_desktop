//! Credential-at-rest cipher backed exclusively by the 32-byte master key held in HarmonyOS
//! Asset Store Kit (`@ohos.security.asset`).
//!
//! The key is obtained by ArkTS at startup (non-interactive `AUTH_TYPE.NONE`,
//! `DEVICE_FIRST_UNLOCKED`, `querySync` with `Tag.RETURN_TYPE = ReturnType.ALL`) and passed
//! into Rust as 64 lowercase hex characters. Rust NEVER reads or creates a sandbox key file
//! (`.cookie-master-key`) and never stores credentials in plaintext: if the key is missing or
//! malformed, startup fails loudly and the caller must surface the error to the user.

use std::sync::Arc;

use damail_core::cookie_jar::{
    open_dmcook2, seal_dmcook2, CipherBackend, COOKIE_KEY_LEN,
};

/// AES-256-GCM (`DMCOOK2\0`) cipher whose 256-bit key is supplied by HarmonyOS Asset Store Kit.
#[derive(Clone)]
pub struct AssetKeyCipher {
    key: [u8; COOKIE_KEY_LEN],
}

impl AssetKeyCipher {
    /// Parse a 64-char hex 32-byte key. Rejects empty/short/zero keys so a failed Asset read can
    /// never silently degrade into "no encryption" or a generated fallback key.
    pub fn from_hex(hex: &str) -> Result<Self, String> {
        let trimmed = hex.trim();
        if trimmed.len() != COOKIE_KEY_LEN * 2 {
            return Err(format!(
                "[dm:asset_key_invalid] Master key must be {COOKIE_KEY_LEN} bytes ({} hex chars), got {} chars",
                COOKIE_KEY_LEN * 2,
                trimmed.len()
            ));
        }
        let mut bytes = [0u8; COOKIE_KEY_LEN];
        for (i, chunk) in trimmed.as_bytes().chunks_exact(2).enumerate() {
            let hi = hex_val(chunk[0])?;
            let lo = hex_val(chunk[1])?;
            bytes[i] = (hi << 4) | lo;
        }
        if bytes.iter().all(|b| *b == 0) {
            return Err("[dm:asset_key_invalid] Master key must not be all-zero".into());
        }
        Ok(Self { key: bytes })
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() != COOKIE_KEY_LEN {
            return Err(format!(
                "[dm:asset_key_invalid] Master key must be {COOKIE_KEY_LEN} bytes, got {}",
                bytes.len()
            ));
        }
        if bytes.iter().all(|b| *b == 0) {
            return Err("[dm:asset_key_invalid] Master key must not be all-zero".into());
        }
        let mut key = [0u8; COOKIE_KEY_LEN];
        key.copy_from_slice(bytes);
        Ok(Self { key })
    }
}

fn hex_val(c: u8) -> Result<u8, String> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err("[dm:asset_key_invalid] Master key must be hexadecimal".into()),
    }
}

impl CipherBackend for AssetKeyCipher {
    fn encrypt(&self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        seal_dmcook2(&self.key, plaintext)
    }

    fn decrypt(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
        open_dmcook2(&self.key, blob)
    }
}

/// Build the shared cipher handle from the Asset-issued master key hex string.
pub fn cipher_from_asset_hex(hex: &str) -> Result<Arc<dyn CipherBackend>, String> {
    Ok(Arc::new(AssetKeyCipher::from_hex(hex)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY_HEX: &str = "0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff0";

    #[test]
    fn rejects_missing_short_and_zero_keys() {
        assert!(AssetKeyCipher::from_hex("").is_err());
        assert!(AssetKeyCipher::from_hex("abcd").is_err());
        assert!(AssetKeyCipher::from_hex(&"zz".repeat(32)).is_err());
        assert!(AssetKeyCipher::from_hex(&"00".repeat(32)).is_err());
        assert!(AssetKeyCipher::from_bytes(&[0u8; 31]).is_err());
        assert!(AssetKeyCipher::from_bytes(&[0u8; 32]).is_err());
        assert!(AssetKeyCipher::from_bytes(&[1u8; 32]).is_ok());
    }

    #[test]
    fn dmcook2_roundtrip_and_wrong_key_rejection() {
        let cipher = AssetKeyCipher::from_hex(KEY_HEX).unwrap();
        let plain = br#"{"profiles":{"srv-1":{"dm_session":"secret"}}}"#;
        let sealed = cipher.encrypt(plain).unwrap();
        assert!(sealed.starts_with(b"DMCOOK2\0"));
        assert_ne!(&sealed[..], &plain[..]);
        assert_eq!(cipher.decrypt(&sealed).unwrap(), plain);

        let other = AssetKeyCipher::from_hex(&"11".repeat(32)).unwrap();
        assert!(other.decrypt(&sealed).is_err());
    }
}
