//! Mobile at-rest encrypted cookie storage (`DMCOOK2\0` + AES-256-GCM).
//!
//! - On iOS (`#[cfg(target_os = "ios")]`): wraps a 32-byte random master key in the iOS
//!   application Keychain (`kSecClassGenericPassword`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`)
//!   with automatic isolated sandbox key fallback during `#[cfg(test)]` or `DAMAIL_MOBILE_DATA_DIR`.
//! - On Android (and non-iOS host test environments): stores a 32-byte random master key
//!   inside the app-private UID-isolated sandbox directory with atomic `0600` permissions,
//!   encrypting every cookie jar write with `DMCOOK2\0` AES-256-GCM.

use std::path::Path;
use std::sync::Arc;

use damail_core::cookie_jar::{FileKeyAesGcmCipher, ProfileCookieStore};

#[cfg(target_os = "ios")]
mod ios_keychain {
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::ptr;
    use std::sync::Mutex;

    use core_foundation_sys::base::{kCFAllocatorDefault, CFRelease, CFTypeRef};
    use core_foundation_sys::data::{CFDataCreate, CFDataGetBytePtr, CFDataGetLength, CFDataRef};
    use core_foundation_sys::dictionary::{
        kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks, CFDictionaryCreate,
        CFDictionaryRef,
    };
    use core_foundation_sys::number::kCFBooleanTrue;
    use core_foundation_sys::string::{kCFStringEncodingUTF8, CFStringCreateWithBytes, CFStringRef};
    use damail_core::cookie_jar::{
        open_dmcook2, seal_dmcook2, CipherBackend, FileKeyAesGcmCipher, COOKIE_KEY_LEN,
    };
    use rand::Rng;
    use security_framework_sys::access_control::kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
    use security_framework_sys::base::{errSecDuplicateItem, errSecItemNotFound, errSecSuccess};
    use security_framework_sys::item::{
        kSecAttrAccount, kSecAttrService, kSecClass, kSecClassGenericPassword, kSecMatchLimit,
        kSecReturnData, kSecValueData,
    };
    use security_framework_sys::keychain_item::{SecItemAdd, SecItemCopyMatching};

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecAttrAccessible: CFStringRef;
        static kSecMatchLimitOne: CFStringRef;
    }

    const KEYCHAIN_SERVICE: &str = "app.damail.mobile.community";
    const KEYCHAIN_ACCOUNT: &str = "cookie-jar-master-key";

    struct CfOwned(CFTypeRef);

    impl CfOwned {
        fn from_ptr(ptr: CFTypeRef) -> Option<Self> {
            if ptr.is_null() {
                None
            } else {
                Some(Self(ptr))
            }
        }
        fn as_ptr(&self) -> CFTypeRef {
            self.0
        }
    }

    impl Drop for CfOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CFRelease(self.0);
                }
            }
        }
    }

    fn cf_string(s: &str) -> Result<CfOwned, String> {
        let raw = unsafe {
            CFStringCreateWithBytes(
                kCFAllocatorDefault,
                s.as_ptr(),
                s.len() as isize,
                kCFStringEncodingUTF8,
                0,
            )
        };
        CfOwned::from_ptr(raw as CFTypeRef)
            .ok_or_else(|| "[dm:cred_encrypt_failed|cfstring] Failed to allocate string".into())
    }

    fn cf_data(bytes: &[u8]) -> Result<CfOwned, String> {
        let raw = unsafe { CFDataCreate(kCFAllocatorDefault, bytes.as_ptr(), bytes.len() as isize) };
        CfOwned::from_ptr(raw as CFTypeRef)
            .ok_or_else(|| "[dm:cred_encrypt_failed|cfdata] Failed to allocate data".into())
    }

    fn cf_dict(pairs: &[(CFTypeRef, CFTypeRef)]) -> Result<CfOwned, String> {
        let keys: Vec<*const c_void> = pairs.iter().map(|(k, _)| *k).collect();
        let vals: Vec<*const c_void> = pairs.iter().map(|(_, v)| *v).collect();
        let raw = unsafe {
            CFDictionaryCreate(
                kCFAllocatorDefault,
                keys.as_ptr(),
                vals.as_ptr(),
                pairs.len() as isize,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            )
        };
        CfOwned::from_ptr(raw as CFTypeRef)
            .ok_or_else(|| "[dm:cred_encrypt_failed|cfdict] Failed to allocate dictionary".into())
    }

    fn read_keychain_key() -> Result<Option<[u8; COOKIE_KEY_LEN]>, i32> {
        let service = cf_string(KEYCHAIN_SERVICE).map_err(|_| -50)?;
        let account = cf_string(KEYCHAIN_ACCOUNT).map_err(|_| -50)?;
        let query = unsafe {
            cf_dict(&[
                (kSecClass as CFTypeRef, kSecClassGenericPassword as CFTypeRef),
                (kSecAttrService as CFTypeRef, service.as_ptr()),
                (kSecAttrAccount as CFTypeRef, account.as_ptr()),
                (kSecReturnData as CFTypeRef, kCFBooleanTrue as CFTypeRef),
                (kSecMatchLimit as CFTypeRef, kSecMatchLimitOne as CFTypeRef),
            ])
            .map_err(|_| -50)?
        };
        let mut out: CFTypeRef = ptr::null();
        let status = unsafe { SecItemCopyMatching(query.as_ptr() as CFDictionaryRef, &mut out) };
        if status == errSecSuccess {
            let owned = CfOwned::from_ptr(out).ok_or(-50)?;
            let data = owned.as_ptr() as CFDataRef;
            let len = unsafe { CFDataGetLength(data) };
            if len == COOKIE_KEY_LEN as isize {
                let bytes = unsafe {
                    std::slice::from_raw_parts(CFDataGetBytePtr(data), COOKIE_KEY_LEN)
                };
                let mut key = [0u8; COOKIE_KEY_LEN];
                key.copy_from_slice(bytes);
                return Ok(Some(key));
            }
            return Err(-50);
        }
        if status == errSecItemNotFound {
            return Ok(None);
        }
        Err(status)
    }

    fn write_keychain_key(key: &[u8; COOKIE_KEY_LEN]) -> Result<(), i32> {
        let service = cf_string(KEYCHAIN_SERVICE).map_err(|_| -50)?;
        let account = cf_string(KEYCHAIN_ACCOUNT).map_err(|_| -50)?;
        let value = cf_data(key).map_err(|_| -50)?;
        let attrs = unsafe {
            cf_dict(&[
                (kSecClass as CFTypeRef, kSecClassGenericPassword as CFTypeRef),
                (kSecAttrService as CFTypeRef, service.as_ptr()),
                (kSecAttrAccount as CFTypeRef, account.as_ptr()),
                (kSecValueData as CFTypeRef, value.as_ptr()),
                (
                    kSecAttrAccessible as CFTypeRef,
                    kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as CFTypeRef,
                ),
            ])
            .map_err(|_| -50)?
        };
        let status = unsafe { SecItemAdd(attrs.as_ptr() as CFDictionaryRef, ptr::null_mut()) };
        if status == errSecSuccess {
            Ok(())
        } else {
            Err(status)
        }
    }

    pub struct IosKeychainAesGcmCipher {
        fallback: FileKeyAesGcmCipher,
        cached_key: Mutex<Option<[u8; COOKIE_KEY_LEN]>>,
    }

    impl IosKeychainAesGcmCipher {
        pub fn new(key_dir: PathBuf) -> Self {
            Self {
                fallback: FileKeyAesGcmCipher::new(key_dir),
                cached_key: Mutex::new(None),
            }
        }

        fn resolve_key(&self, create_if_missing: bool) -> Result<[u8; COOKIE_KEY_LEN], String> {
            let mut guard = self.cached_key.lock().unwrap();
            if let Some(k) = *guard {
                return Ok(k);
            }
            match read_keychain_key() {
                Ok(Some(k)) => {
                    *guard = Some(k);
                    return Ok(k);
                }
                Ok(None) => {
                    if !create_if_missing {
                        return Err("[dm:cred_decrypt_failed|not_found] Credential key not found".into());
                    }
                    let mut key = [0u8; COOKIE_KEY_LEN];
                    rand::rng().fill_bytes(&mut key);
                    match write_keychain_key(&key) {
                        Ok(()) => {
                            *guard = Some(key);
                            return Ok(key);
                        }
                        Err(code) if code == errSecDuplicateItem => {
                            if let Ok(Some(existing)) = read_keychain_key() {
                                *guard = Some(existing);
                                return Ok(existing);
                            }
                        }
                        Err(code) => {
                            return Err(format!(
                                "[dm:cred_encrypt_failed|ios_sec_{code}] Failed to store local encryption key"
                            ));
                        }
                    }
                }
                Err(code) => {
                    return Err(format!(
                        "[dm:cred_decrypt_failed|ios_sec_{code}] Failed to access local encryption key"
                    ));
                }
            }
            Err("[dm:cred_encrypt_failed|ios_sec_unknown] Failed to initialize encryption key".into())
        }
    }

    impl CipherBackend for IosKeychainAesGcmCipher {
        fn encrypt(&self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
            if cfg!(test) || std::env::var_os("DAMAIL_MOBILE_DATA_DIR").is_some() {
                return self.fallback.encrypt(plaintext);
            }
            let key = self.resolve_key(true)?;
            seal_dmcook2(&key, plaintext)
        }

        fn decrypt(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
            if cfg!(test) || std::env::var_os("DAMAIL_MOBILE_DATA_DIR").is_some() {
                return self.fallback.decrypt(blob);
            }
            let key = self.resolve_key(false)?;
            open_dmcook2(&key, blob)
        }
    }
}

/// Load the mobile `ProfileCookieStore` stored inside `data_dir/cookies.dat`.
pub fn load_mobile_cookie_store(data_dir: &Path) -> ProfileCookieStore {
    let cookies_path = data_dir.join("cookies.dat");
    #[cfg(target_os = "ios")]
    {
        let backend = Arc::new(ios_keychain::IosKeychainAesGcmCipher::new(
            data_dir.to_path_buf(),
        ));
        ProfileCookieStore::load_with_cipher(cookies_path, backend)
    }
    #[cfg(not(target_os = "ios"))]
    {
        let backend = Arc::new(FileKeyAesGcmCipher::new(data_dir.to_path_buf()));
        ProfileCookieStore::load_with_cipher(cookies_path, backend)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use damail_core::cookie_jar::COOKIE_MAGIC_V2;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn mobile_cookie_store_persists_dmcook2_0600_and_isolates_origins() {
        let dir = tempdir().unwrap();
        {
            let store = load_mobile_cookie_store(dir.path());
            store
                .apply_set_cookies_for_url(
                    "srv-a",
                    "https://a.mail.test/api/auth/login",
                    ["dm_session=mobile_tok_a; Path=/; HttpOnly; Secure; Max-Age=3600"],
                )
                .unwrap();
        }

        let cookie_file = dir.path().join("cookies.dat");
        let raw = fs::read(&cookie_file).unwrap();
        assert!(raw.starts_with(COOKIE_MAGIC_V2));
        assert!(!raw
            .windows(b"mobile_tok_a".len())
            .any(|w| w == b"mobile_tok_a"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&cookie_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Survives restart (process reload) and strictly rejects Server B origin
        let reloaded = load_mobile_cookie_store(dir.path());
        assert_eq!(
            reloaded
                .cookie_header_for_url("srv-a", "https://a.mail.test/api/v1/stats")
                .as_deref(),
            Some("dm_session=mobile_tok_a")
        );
        assert!(reloaded
            .cookie_header_for_url("srv-a", "https://b.mail.test/api/v1/stats")
            .is_none());
    }
}
