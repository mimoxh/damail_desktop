//! Desktop platform adapter over `damail_core::cookie_jar`:
//! - Windows: DPAPI (`CryptProtectData` / `CryptUnprotectData`, `DMCOOK1\0`) + Win32 `MoveFileExW`.
//! - macOS: Keychain-wrapped 32B master key + AES-256-GCM (`DMCOOK2\0`) + `0600` atomic write.

use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use damail_core::cookie_jar::{
    parse_http_date_unix, parse_set_cookie, CipherBackend, ProfileCookieStore, StoredCookie,
};

const DPAPI_MAGIC: &[u8; 8] = b"DMCOOK1\0";
#[cfg(target_os = "macos")]
pub const MAGIC_V2: &[u8; 8] = crate::macos::COOKIE_MAGIC_V2;

#[cfg(target_os = "windows")]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|e| format!("[dm:cred_encrypt_failed|{e}] Failed to encrypt local credentials: {e}"))?;

        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let mut out = Vec::with_capacity(DPAPI_MAGIC.len() + slice.len());
        out.extend_from_slice(DPAPI_MAGIC);
        out.extend_from_slice(slice);
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
            output.pbData as *mut core::ffi::c_void,
        )));
        Ok(out)
    }
}

#[cfg(target_os = "windows")]
pub fn dpapi_decrypt(blob: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let ciphertext = blob
        .strip_prefix(DPAPI_MAGIC)
        .ok_or_else(|| "[dm:cred_invalid_header] Invalid encrypted credential header".to_string())?;
    let input = CRYPT_INTEGER_BLOB {
        cbData: ciphertext.len() as u32,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|e| format!("[dm:cred_decrypt_failed|{e}] Failed to decrypt local credentials: {e}"))?;

        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let plain = slice.to_vec();
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
            output.pbData as *mut core::ffi::c_void,
        )));
        Ok(plain)
    }
}

#[cfg(target_os = "macos")]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    crate::macos::encrypt_cookie_jar_bytes(plaintext, None)
}

#[cfg(target_os = "macos")]
pub fn dpapi_decrypt(blob: &[u8]) -> Result<Vec<u8>, String> {
    crate::macos::decrypt_cookie_jar_bytes(blob, None)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(DPAPI_MAGIC.len() + plaintext.len());
    out.extend_from_slice(DPAPI_MAGIC);
    out.extend_from_slice(plaintext);
    Ok(out)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn dpapi_decrypt(blob: &[u8]) -> Result<Vec<u8>, String> {
    blob.strip_prefix(DPAPI_MAGIC)
        .map(|s| s.to_vec())
        .ok_or_else(|| "invalid cookie file header".into())
}

struct DesktopCipherBackend {
    key_dir_hint: Option<PathBuf>,
}

impl CipherBackend for DesktopCipherBackend {
    fn encrypt(&self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "macos")]
        {
            crate::macos::encrypt_cookie_jar_bytes(plaintext, self.key_dir_hint.as_deref())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = &self.key_dir_hint;
            dpapi_encrypt(plaintext)
        }
    }

    fn decrypt(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "macos")]
        {
            crate::macos::decrypt_cookie_jar_bytes(blob, self.key_dir_hint.as_deref())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = &self.key_dir_hint;
            dpapi_decrypt(blob)
        }
    }

    fn write_atomic(&self, dst: &Path, tmp: &Path, bytes: &[u8]) -> Result<(), String> {
        crate::win::write_secret_file_atomic(dst, tmp, bytes)
    }
}

/// Load a desktop `ProfileCookieStore` backed by Windows DPAPI or macOS Keychain AES-256-GCM.
pub fn load_desktop_store(path: PathBuf) -> ProfileCookieStore {
    let key_dir_hint = path.parent().map(Path::to_path_buf);
    let backend = Arc::new(DesktopCipherBackend { key_dir_hint });
    ProfileCookieStore::load_with_cipher(path, backend)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn dpapi_roundtrip_encrypts_and_decrypts_payload() {
        let secret = b"dm_session=super-secret-token-value";
        let encrypted = dpapi_encrypt(secret).unwrap();
        #[cfg(target_os = "macos")]
        assert!(encrypted.starts_with(MAGIC_V2));
        #[cfg(not(target_os = "macos"))]
        assert!(encrypted.starts_with(DPAPI_MAGIC));
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        assert!(
            !encrypted.windows(secret.len()).any(|w| w == secret),
            "Encrypted cookie ciphertext must not contain plaintext"
        );
        let decrypted = dpapi_decrypt(&encrypted).unwrap();
        assert_eq!(decrypted, secret);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_cookie_store_uses_dmcook2_0600_and_recovers_safely_from_corrupt_files() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let path = dir.path().join("cookies.dat");
        {
            let store = load_desktop_store(path.clone());
            store
                .apply_set_cookies_for_url(
                    "srv-mac",
                    "https://mail-a.example/api/v1/auth/login",
                    ["dm_session=secret_token_macos_999; Path=/; HttpOnly; Secure; Max-Age=3600"],
                )
                .unwrap();
        }

        let raw = fs::read(&path).unwrap();
        assert!(raw.starts_with(MAGIC_V2));
        assert!(!raw
            .windows(b"secret_token_macos_999".len())
            .any(|w| w == b"secret_token_macos_999"));
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let reloaded = load_desktop_store(path.clone());
        assert_eq!(
            reloaded
                .cookie_header_for_url("srv-mac", "https://mail-a.example/api/v1/auth/me")
                .as_deref(),
            Some("dm_session=secret_token_macos_999")
        );
        assert!(reloaded
            .cookie_header_for_url("srv-mac", "https://mail-b.example/api/v1/auth/me")
            .is_none());

        for bad in [
            b"DMCOOK1\0windows-legacy-blob".as_slice(),
            b"{\"profiles\":{}}".as_slice(),
            b"DMCOOK2\0corrupted-short".as_slice(),
        ] {
            fs::write(&path, bad).unwrap();
            let recovered = load_desktop_store(path.clone());
            assert!(recovered.cookie_header_for("srv-mac").is_none());
        }
    }

    #[test]
    fn cookie_store_isolates_profiles_and_persists_encrypted() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("cookies.dpapi");

        {
            let store = load_desktop_store(path.clone());
            store
                .apply_set_cookies(
                    "srv-a",
                    ["dm_session=tokenA; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"],
                )
                .unwrap();
            store
                .apply_set_cookies(
                    "srv-b",
                    ["dm_session=tokenB; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"],
                )
                .unwrap();

            assert_eq!(store.cookie_header_for("srv-a").as_deref(), Some("dm_session=tokenA"));
            assert_eq!(store.cookie_header_for("srv-b").as_deref(), Some("dm_session=tokenB"));
        }

        let reloaded = load_desktop_store(path.clone());
        assert_eq!(reloaded.cookie_header_for("srv-a").as_deref(), Some("dm_session=tokenA"));
        assert_eq!(reloaded.cookie_header_for("srv-b").as_deref(), Some("dm_session=tokenB"));

        reloaded
            .apply_set_cookies("srv-a", ["dm_session=; Path=/; Max-Age=0"])
            .unwrap();
        assert!(reloaded.cookie_header_for("srv-a").is_none());
        assert_eq!(reloaded.cookie_header_for("srv-b").as_deref(), Some("dm_session=tokenB"));
    }

    #[test]
    fn secure_cookies_are_filtered_on_http_and_enforced_by_origin() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("cookies.dpapi");
        let store = load_desktop_store(path);

        store
            .apply_set_cookies_for_url(
                "p1",
                "https://mail.example.com/api/auth/login",
                [
                    "dm_session=secret_tok; Path=/; HttpOnly; Secure; Max-Age=3600",
                    "theme=dark; Path=/; Max-Age=3600",
                ],
            )
            .unwrap();

        assert_eq!(
            store
                .cookie_header_for_url("p1", "https://mail.example.com/api/v1/stats")
                .as_deref(),
            Some("dm_session=secret_tok; theme=dark")
        );
        assert!(store
            .cookie_header_for_url("p1", "https://other.example.com/api/v1/stats")
            .is_none());
        assert!(store
            .cookie_header_for_url("p1", "http://mail.example.com/api/v1/stats")
            .is_none());

        store
            .apply_set_cookies_for_url(
                "p2",
                "http://192.168.1.10:8787/api/auth/login",
                [
                    "dm_session=should_not_send_http; Path=/; Secure; Max-Age=3600",
                    "plain_pref=1; Path=/; Max-Age=3600",
                ],
            )
            .unwrap();
        assert_eq!(
            store
                .cookie_header_for_url("p2", "http://192.168.1.10:8787/api/v1/stats")
                .as_deref(),
            Some("plain_pref=1")
        );
        let oauth_cookies =
            store.cookies_for_url("p2", "http://192.168.1.10:8787/api/oauth/google/start");
        assert_eq!(oauth_cookies.len(), 1);
        assert_eq!(oauth_cookies[0].name, "plain_pref");
    }

    #[test]
    fn rfc6265_max_age_and_expires_date_parsing_handles_all_formats() {
        let now = 1_760_000_000i64;
        let (_, del1) =
            parse_set_cookie("dm_session=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT", now).unwrap();
        assert!(del1.is_none());
        let (_, del2) =
            parse_set_cookie("dm_session=abc; Expires=Sunday, 06-Nov-94 08:49:37 GMT", now).unwrap();
        assert!(del2.is_none());
        let (_, del3) =
            parse_set_cookie("dm_session=abc; Expires=Sun Nov  6 08:49:37 1994", now).unwrap();
        assert!(del3.is_none());

        let (_, kept) =
            parse_set_cookie("dm_session=abc; Expires=Fri, 31 Dec 2038 23:59:59 GMT; Secure", now)
                .unwrap();
        let kept = kept.expect("future Expires cookie should be kept");
        assert!(kept.secure);
        assert!(kept.expires_at_unix.unwrap() > now);

        let (_, del_ma0) = parse_set_cookie(
            "dm_session=abc; Max-Age=0; Expires=Fri, 31 Dec 2038 23:59:59 GMT",
            now,
        )
        .unwrap();
        assert!(del_ma0.is_none());
        let (_, del_neg) = parse_set_cookie("dm_session=abc; Max-Age=-10", now).unwrap();
        assert!(del_neg.is_none());

        let (_, kept_ma) = parse_set_cookie(
            "dm_session=abc; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=120",
            now,
        )
        .unwrap();
        assert_eq!(kept_ma.unwrap().expires_at_unix, Some(now + 120));
    }
}
