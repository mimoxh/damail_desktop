//! macOS-specific native helpers:
//! - Keychain 32B wrapping master key (non-interactive probe to avoid blocking ad-hoc prompts)
//!   + AES-256-GCM (`DMCOOK2\0`) cookie jar encryption, with isolated `0600` key file fallback
//!   during `#[cfg(test)]` or when `DAMAIL_DESKTOP_DATA_DIR` is explicitly set.
//! - Native `UNUserNotificationCenter` notifications with strict `NSBundle` bundle-identifier
//!   guard (preventing SIGABRT under `cargo test` or bare binaries), foreground presentation
//!   delegate, interactive action buttons (Copy Code / Mark as Read / Open), and click routing.
//! - `WKHTTPCookieStore` cookie seeding & cleanup for isolated OAuth popup windows.
//! - `libc::localtime_r` local timezone timestamp & quiet-hours minute-of-day calculation.
//! - Safe `/usr/bin/open` external browser & Finder folder launch (no shell interpolation).
//! - Standard macOS `$HOME/Library/Application Support/<identifier>` config path resolution.

use std::ffi::c_void;
use std::fs;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicI8, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use block2::RcBlock;
use core_foundation_sys::base::{kCFAllocatorDefault, CFRelease, CFTypeRef};
use core_foundation_sys::data::{CFDataCreate, CFDataGetBytePtr, CFDataGetLength, CFDataRef};
use core_foundation_sys::dictionary::{
    kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks, CFDictionaryCreate,
    CFDictionaryRef,
};
use core_foundation_sys::number::kCFBooleanTrue;
use core_foundation_sys::string::{kCFStringEncodingUTF8, CFStringCreateWithBytes, CFStringRef};
use objc2::rc::Retained;
use objc2::{define_class, msg_send, AnyThread};
use objc2_foundation::{
    NSArray, NSBundle, NSDate, NSDictionary, NSError, NSHTTPCookie, NSHTTPCookieDomain,
    NSHTTPCookieExpires, NSHTTPCookieName, NSHTTPCookiePath, NSHTTPCookiePropertyKey,
    NSHTTPCookieSecure, NSHTTPCookieValue, NSObject, NSObjectProtocol, NSSet, NSString,
    NSURLRequest, NSURL,
};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationAction, UNNotificationActionOptions, UNNotificationCategory,
    UNNotificationCategoryOptions, UNNotificationDefaultActionIdentifier,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use objc2_web_kit::WKWebView;
use rand::Rng;
use security_framework_sys::access_control::kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
#[cfg(not(test))]
use security_framework_sys::base::errSecDuplicateItem;
use security_framework_sys::base::{errSecAuthFailed, errSecItemNotFound, errSecSuccess};
use security_framework_sys::item::{
    kSecAttrAccount, kSecAttrService, kSecClass, kSecClassGenericPassword, kSecMatchLimit,
    kSecReturnData, kSecUseAuthenticationUI, kSecValueData,
};
use security_framework_sys::keychain_item::{SecItemAdd, SecItemCopyMatching, SecItemDelete};

// Standard Apple Security.framework constants (macOS 10.10+) not re-exported by security-framework-sys 2.17
#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecAttrAccessible: CFStringRef;
    static kSecMatchLimitOne: CFStringRef;
    static kSecUseAuthenticationUIFail: CFStringRef;
}

/// Official Apple `SecBase.h` status code (`errSecInteractionNotAllowed = -25308`).
const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

use crate::config::validate_local_data_dir;
use crate::cookie_jar::StoredCookie;
use crate::win::{write_secret_file_atomic, ToastPayload};

pub const COOKIE_MAGIC_V2: &[u8; 8] = b"DMCOOK2\0";
const COOKIE_JAR_AAD: &[u8] = b"damail-cookie-jar-v2";
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;

const KEYCHAIN_SERVICE: &str = "app.damail.desktop.community";
const KEYCHAIN_ACCOUNT: &str = "cookie-jar-master-key";
const ISOLATED_KEY_FILENAME: &str = ".cookie-master-key";

static CACHED_KEYCHAIN_KEY: Mutex<Option<[u8; KEY_LEN]>> = Mutex::new(None);
#[cfg(test)]
static TEST_EPHEMERAL_KEY: OnceLock<[u8; KEY_LEN]> = OnceLock::new();

// ───────────────────────── CoreFoundation RAII Helper ─────────────────────────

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
        .ok_or_else(|| "[dm:cred_encrypt_failed|cfstring] Failed to allocate CFString".into())
}

fn cf_data(bytes: &[u8]) -> Result<CfOwned, String> {
    let raw = unsafe { CFDataCreate(kCFAllocatorDefault, bytes.as_ptr(), bytes.len() as isize) };
    CfOwned::from_ptr(raw as CFTypeRef)
        .ok_or_else(|| "[dm:cred_encrypt_failed|cfdata] Failed to allocate CFData".into())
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
        .ok_or_else(|| "[dm:cred_encrypt_failed|cfdict] Failed to allocate CFDictionary".into())
}

// ───────────────────────── Keychain & Isolated Master Key ─────────────────────────

fn random_master_key() -> [u8; KEY_LEN] {
    let mut key = [0u8; KEY_LEN];
    rand::rng().fill_bytes(&mut key);
    key
}

fn env_isolated_data_dir() -> Option<PathBuf> {
    let raw = std::env::var_os("DAMAIL_DESKTOP_DATA_DIR")?;
    if raw.is_empty() {
        return None;
    }
    validate_local_data_dir(&raw).ok()
}

fn is_non_interactive_env() -> bool {
    std::env::var("DAMAIL_DESKTOP_NON_INTERACTIVE")
        .map(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
        .unwrap_or(false)
}

fn load_or_create_file_master_key(dir: &Path, create_if_missing: bool) -> Result<[u8; KEY_LEN], String> {
    let key_path = dir.join(ISOLATED_KEY_FILENAME);
    if let Ok(raw) = fs::read(&key_path) {
        if raw.len() == KEY_LEN {
            let mut key = [0u8; KEY_LEN];
            key.copy_from_slice(&raw);
            return Ok(key);
        }
    }
    if !create_if_missing {
        return Err("[dm:cred_decrypt_failed|missing_key] Master key not found".into());
    }
    let key = random_master_key();
    let tmp = dir.join(format!("{ISOLATED_KEY_FILENAME}.tmp"));
    write_secret_file_atomic(&key_path, &tmp, &key)?;
    Ok(key)
}

enum KeychainReadResult {
    Found([u8; KEY_LEN]),
    NotFound,
    AuthBlocked(i32),
    Error(i32),
}

fn keychain_read_non_interactive() -> Result<KeychainReadResult, String> {
    let service = cf_string(KEYCHAIN_SERVICE)?;
    let account = cf_string(KEYCHAIN_ACCOUNT)?;
    let query = unsafe {
        cf_dict(&[
            (kSecClass as CFTypeRef, kSecClassGenericPassword as CFTypeRef),
            (kSecAttrService as CFTypeRef, service.as_ptr()),
            (kSecAttrAccount as CFTypeRef, account.as_ptr()),
            (kSecReturnData as CFTypeRef, kCFBooleanTrue as CFTypeRef),
            (kSecMatchLimit as CFTypeRef, kSecMatchLimitOne as CFTypeRef),
            (
                kSecUseAuthenticationUI as CFTypeRef,
                kSecUseAuthenticationUIFail as CFTypeRef,
            ),
        ])?
    };

    let mut result: CFTypeRef = ptr::null();
    let status = unsafe { SecItemCopyMatching(query.as_ptr() as CFDictionaryRef, &mut result) };
    if status == errSecSuccess {
        let Some(owned) = CfOwned::from_ptr(result) else {
            return Ok(KeychainReadResult::Error(status));
        };
        let data_ref = owned.as_ptr() as CFDataRef;
        let len = unsafe { CFDataGetLength(data_ref) };
        if len == KEY_LEN as isize {
            let bytes = unsafe { std::slice::from_raw_parts(CFDataGetBytePtr(data_ref), KEY_LEN) };
            let mut key = [0u8; KEY_LEN];
            key.copy_from_slice(bytes);
            return Ok(KeychainReadResult::Found(key));
        }
        return Ok(KeychainReadResult::Error(-50));
    }
    if status == errSecItemNotFound {
        return Ok(KeychainReadResult::NotFound);
    }
    if status == ERR_SEC_INTERACTION_NOT_ALLOWED || status == errSecAuthFailed {
        return Ok(KeychainReadResult::AuthBlocked(status));
    }
    Ok(KeychainReadResult::Error(status))
}

fn keychain_delete_item() -> i32 {
    let Ok(service) = cf_string(KEYCHAIN_SERVICE) else {
        return -50;
    };
    let Ok(account) = cf_string(KEYCHAIN_ACCOUNT) else {
        return -50;
    };
    let Ok(query) = (unsafe {
        cf_dict(&[
            (kSecClass as CFTypeRef, kSecClassGenericPassword as CFTypeRef),
            (kSecAttrService as CFTypeRef, service.as_ptr()),
            (kSecAttrAccount as CFTypeRef, account.as_ptr()),
        ])
    }) else {
        return -50;
    };
    unsafe { SecItemDelete(query.as_ptr() as CFDictionaryRef) }
}

fn keychain_add_item(key: &[u8; KEY_LEN]) -> Result<(), i32> {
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

fn resolve_master_key(
    key_dir_hint: Option<&Path>,
    create_if_missing: bool,
) -> Result<[u8; KEY_LEN], String> {
    // 1. Unit-test isolation: NEVER touch user Login Keychain during `cargo test`.
    #[cfg(test)]
    {
        if let Some(dir) = key_dir_hint {
            if !dir.as_os_str().is_empty() {
                return load_or_create_file_master_key(dir, create_if_missing);
            }
        }
        return Ok(*TEST_EPHEMERAL_KEY.get_or_init(random_master_key));
    }

    // 2. Explicit `DAMAIL_DESKTOP_DATA_DIR` isolation (automated smoke / portable isolation):
    //    store 32B key in `<data_dir>/.cookie-master-key` with `0600` permissions — zero Keychain prompts.
    #[cfg(not(test))]
    {
        if let Some(isolated_dir) = env_isolated_data_dir() {
            return load_or_create_file_master_key(&isolated_dir, create_if_missing);
        }

        // 3. Process-local memory cache (avoids repeated Keychain IPC on subsequent cookie writes)
        if let Some(cached) = *CACHED_KEYCHAIN_KEY.lock().unwrap() {
            return Ok(cached);
        }

        match keychain_read_non_interactive()? {
            KeychainReadResult::Found(key) => {
                *CACHED_KEYCHAIN_KEY.lock().unwrap() = Some(key);
                return Ok(key);
            }
            KeychainReadResult::NotFound => {
                if !create_if_missing {
                    return Err("[dm:cred_decrypt_failed|not_found] Credential key not found".into());
                }
                let key = random_master_key();
                match keychain_add_item(&key) {
                    Ok(()) => {
                        *CACHED_KEYCHAIN_KEY.lock().unwrap() = Some(key);
                        return Ok(key);
                    }
                    Err(code) if code == errSecDuplicateItem => {
                        if let KeychainReadResult::Found(existing) = keychain_read_non_interactive()? {
                            *CACHED_KEYCHAIN_KEY.lock().unwrap() = Some(existing);
                            return Ok(existing);
                        }
                    }
                    Err(code) => {
                        eprintln!(
                            "[damail-desktop] macOS Keychain add failed (status={code}); checking fallback"
                        );
                        if is_non_interactive_env() {
                            if let Some(dir) = key_dir_hint {
                                let fallback = load_or_create_file_master_key(dir, true)?;
                                *CACHED_KEYCHAIN_KEY.lock().unwrap() = Some(fallback);
                                return Ok(fallback);
                            }
                        }
                        return Err(format!(
                            "[dm:cred_encrypt_failed|keychain_{code}] Failed to store local encryption key"
                        ));
                    }
                }
            }
            KeychainReadResult::AuthBlocked(status) => {
                // Non-blocking recovery for ad-hoc re-signed binaries or locked headless Keychains:
                // never hang waiting on a modal system prompt.
                eprintln!(
                    "[damail-desktop] macOS Keychain non-interactive lookup blocked (status={status}); rotating key without blocking prompt"
                );
                if !create_if_missing {
                    // On load/decrypt: fail cleanly so the store starts empty and asks user to sign in.
                    return Err(format!(
                        "[dm:cred_decrypt_failed|keychain_auth_{status}] Local credential key requires re-initialization"
                    ));
                }
                let _ = keychain_delete_item();
                let fresh = random_master_key();
                match keychain_add_item(&fresh) {
                    Ok(()) => {
                        *CACHED_KEYCHAIN_KEY.lock().unwrap() = Some(fresh);
                        return Ok(fresh);
                    }
                    Err(code) => {
                        if let Some(dir) = key_dir_hint {
                            if is_non_interactive_env() || code == ERR_SEC_INTERACTION_NOT_ALLOWED {
                                let fallback = load_or_create_file_master_key(dir, true)?;
                                *CACHED_KEYCHAIN_KEY.lock().unwrap() = Some(fallback);
                                return Ok(fallback);
                            }
                        }
                        return Err(format!(
                            "[dm:cred_encrypt_failed|keychain_rotate_{code}] Failed to initialize local encryption key"
                        ));
                    }
                }
            }
            KeychainReadResult::Error(status) => {
                eprintln!("[damail-desktop] macOS Keychain read error (status={status})");
                if let Some(dir) = key_dir_hint {
                    if is_non_interactive_env() {
                        let fallback = load_or_create_file_master_key(dir, create_if_missing)?;
                        *CACHED_KEYCHAIN_KEY.lock().unwrap() = Some(fallback);
                        return Ok(fallback);
                    }
                }
                return Err(format!(
                    "[dm:cred_decrypt_failed|keychain_{status}] Unable to access local credential store"
                ));
            }
        }

        Err("[dm:cred_encrypt_failed|keychain] Unable to resolve local encryption key".into())
    }
}

/// Encrypt plaintext bytes using AES-256-GCM wrapped in the `DMCOOK2\0` envelope:
/// `DMCOOK2\0` (8B) || random nonce (12B) || AES-256-GCM ciphertext + tag (AAD=`damail-cookie-jar-v2`).
pub fn encrypt_cookie_jar_bytes(
    plaintext: &[u8],
    key_dir_hint: Option<&Path>,
) -> Result<Vec<u8>, String> {
    let key = resolve_master_key(key_dir_hint, true)?;
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|_| "[dm:cred_encrypt_failed|cipher] Failed to initialize cipher".to_string())?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rand::rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad: COOKIE_JAR_AAD,
            },
        )
        .map_err(|_| "[dm:cred_encrypt_failed|aead] Failed to encrypt local credentials".to_string())?;

    let mut out = Vec::with_capacity(COOKIE_MAGIC_V2.len() + NONCE_LEN + ciphertext.len());
    out.extend_from_slice(COOKIE_MAGIC_V2);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Decrypt a `DMCOOK2\0` AES-256-GCM envelope. Rejects legacy `DMCOOK1\0`, plaintext JSON,
/// truncated blobs, or tampered ciphertext.
pub fn decrypt_cookie_jar_bytes(
    blob: &[u8],
    key_dir_hint: Option<&Path>,
) -> Result<Vec<u8>, String> {
    let rest = blob
        .strip_prefix(COOKIE_MAGIC_V2)
        .ok_or_else(|| "[dm:cred_invalid_header] Invalid encrypted credential header".to_string())?;
    if rest.len() < NONCE_LEN + 16 {
        return Err("[dm:cred_decrypt_failed|truncated] Encrypted credential data is truncated".into());
    }
    let (nonce_bytes, ciphertext) = rest.split_at(NONCE_LEN);
    let key = resolve_master_key(key_dir_hint, false)?;
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|_| "[dm:cred_decrypt_failed|cipher] Failed to initialize cipher".to_string())?;
    let nonce = Nonce::from_slice(nonce_bytes);

    cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad: COOKIE_JAR_AAD,
            },
        )
        .map_err(|_| "[dm:cred_decrypt_failed|aead] Failed to decrypt local credentials".to_string())
}

// ───────────────────────── Local Timezone Helpers (`libc::localtime_r`) ─────────────────────────

fn current_local_tm() -> Option<libc::tm> {
    unsafe {
        let now = libc::time(ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&now, &mut tm).is_null() {
            None
        } else {
            Some(tm)
        }
    }
}

/// Current macOS local timestamp formatted as `YYYY-MM-DD HH:MM:SS`.
pub fn local_timestamp_ymd_hms() -> String {
    if let Some(tm) = current_local_tm() {
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec
        )
    } else {
        "1970-01-01 00:00:00".to_string()
    }
}

/// Current macOS local time as minutes since midnight (`0..1440`) for quiet hours evaluation.
pub fn local_minute_of_day() -> u16 {
    if let Some(tm) = current_local_tm() {
        let h = tm.tm_hour.clamp(0, 23) as u16;
        let m = tm.tm_min.clamp(0, 59) as u16;
        h * 60 + m
    } else {
        0
    }
}

// ───────────────────────── System Open & Config Directory ─────────────────────────

/// Open a pre-validated `http://` or `https://` URL via `/usr/bin/open` (no shell).
pub fn open_external_browser(validated_url: &str) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/open")
        .arg(validated_url)
        .status()
        .map_err(|e| format!("[dm:browser_open_failed|{e}] Unable to open system browser"))?;
    if !status.success() {
        return Err(format!(
            "[dm:browser_open_failed|{:?}] Unable to open system browser",
            status.code()
        ));
    }
    Ok(())
}

/// Open an existing local directory in macOS Finder via `/usr/bin/open` (no shell).
pub fn open_folder_in_finder(dir: &Path) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/open")
        .arg(dir)
        .status()
        .map_err(|e| format!("[dm:explorer_open_failed|{e}] Unable to open Finder"))?;
    if !status.success() {
        return Err(format!(
            "[dm:explorer_open_failed|{:?}] Unable to open Finder",
            status.code()
        ));
    }
    Ok(())
}

/// Resolve `$HOME/Library/Application Support/<identifier>`, matching Tauri v2's `app_config_dir()` on macOS.
pub fn resolve_macos_app_support_dir(identifier: &str) -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join(identifier)
        })
}

// ───────────────────────── WKHTTPCookieStore OAuth Isolation ─────────────────────────

fn normalize_domain_match(cookie_domain: &str, target_domain: &str) -> bool {
    let c = cookie_domain.trim().trim_start_matches('.');
    let t = target_domain.trim().trim_start_matches('.');
    !c.is_empty() && !t.is_empty() && c.eq_ignore_ascii_case(t)
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('.');
    h.eq_ignore_ascii_case("127.0.0.1") || h.eq_ignore_ascii_case("localhost") || h == "::1"
}

fn build_ns_http_cookie(domain: &str, cookie: &StoredCookie) -> Option<Retained<NSHTTPCookie>> {
    let mut keys: Vec<&NSHTTPCookiePropertyKey> = Vec::with_capacity(6);
    let mut vals: Vec<Retained<objc2::runtime::AnyObject>> = Vec::with_capacity(6);

    unsafe {
        keys.push(NSHTTPCookieDomain);
        vals.push(Retained::cast_unchecked(NSString::from_str(domain)));

        keys.push(NSHTTPCookieName);
        vals.push(Retained::cast_unchecked(NSString::from_str(&cookie.name)));

        keys.push(NSHTTPCookieValue);
        vals.push(Retained::cast_unchecked(NSString::from_str(&cookie.value)));

        let path = if cookie.path.is_empty() {
            "/"
        } else {
            &cookie.path
        };
        keys.push(NSHTTPCookiePath);
        vals.push(Retained::cast_unchecked(NSString::from_str(path)));

        if cookie.secure {
            keys.push(NSHTTPCookieSecure);
            vals.push(Retained::cast_unchecked(NSString::from_str("TRUE")));
        }

        if let Some(exp) = cookie.expires_at_unix {
            keys.push(NSHTTPCookieExpires);
            let date = NSDate::dateWithTimeIntervalSince1970(exp as f64);
            vals.push(Retained::cast_unchecked(date));
        }

        let val_refs: Vec<&objc2::runtime::AnyObject> = vals.iter().map(|v| &**v).collect();
        let dict: Retained<NSDictionary<NSHTTPCookiePropertyKey, objc2::runtime::AnyObject>> =
            NSDictionary::from_slices(&keys, &val_refs);
        NSHTTPCookie::cookieWithProperties(&dict)
    }
}

unsafe fn navigate_wkwebview(wk: &WKWebView, url_str: &str) {
    let ns_str = NSString::from_str(url_str);
    if let Some(ns_url) = NSURL::URLWithString(&ns_str) {
        let req = NSURLRequest::requestWithURL(&ns_url);
        let _ = wk.loadRequest(&req);
    }
}

/// Seed remote DaMail session cookies into a macOS `WKWebView`'s `WKHTTPCookieStore` and navigate
/// strictly after all `setCookie:completionHandler:` callbacks finish.
pub fn seed_wkwebview_cookies_and_navigate(
    window: &tauri::WebviewWindow,
    domain: String,
    cookies: Vec<StoredCookie>,
    navigate_url: String,
) {
    let win_fallback = window.clone();
    let nav_fallback = navigate_url.clone();
    let res = window.with_webview(move |webview| unsafe {
        let wk_ptr = webview.inner() as *const WKWebView;
        if wk_ptr.is_null() {
            return;
        }
        let wk: &WKWebView = &*wk_ptr;

        if cookies.is_empty() || domain.is_empty() {
            navigate_wkwebview(wk, &navigate_url);
            return;
        }

        let ns_cookies: Vec<Retained<NSHTTPCookie>> = cookies
            .iter()
            .filter_map(|c| build_ns_http_cookie(&domain, c))
            .collect();

        if ns_cookies.is_empty() {
            navigate_wkwebview(wk, &navigate_url);
            return;
        }

        let store = wk.configuration().websiteDataStore().httpCookieStore();
        let remaining = Arc::new(AtomicUsize::new(ns_cookies.len()));
        let win_for_nav = win_fallback.clone();
        let target_url = navigate_url.clone();

        for ns_cookie in ns_cookies {
            let rem = Arc::clone(&remaining);
            let win_c = win_for_nav.clone();
            let url_c = target_url.clone();
            let block = RcBlock::new(move || {
                if rem.fetch_sub(1, Ordering::SeqCst) == 1 {
                    if let Ok(parsed) = tauri::Url::parse(&url_c) {
                        let _ = win_c.navigate(parsed);
                    }
                }
            });
            store.setCookie_completionHandler(&ns_cookie, Some(&block));
        }
    });

    if res.is_err() {
        if let Ok(parsed) = tauri::Url::parse(&nav_fallback) {
            let _ = window.navigate(parsed);
        }
    }
}

/// Remove temporarily seeded OAuth cookies for `(domain, name, path)` from `WKHTTPCookieStore`.
pub fn clear_wkwebview_cookies_for_domain(
    window: &tauri::WebviewWindow,
    domain: String,
    cookies: Vec<(String, String)>,
) {
    if domain.trim().is_empty() || cookies.is_empty() || is_loopback_host(&domain) {
        return;
    }
    let entries: Vec<(String, String, String)> = cookies
        .into_iter()
        .map(|(name, path)| (domain.clone(), name, path))
        .collect();
    clear_wkwebview_cookies_batch(window, entries);
}

/// Sweep a batch of `(domain, name, path)` entries from `WKHTTPCookieStore`, strictly skipping
/// `127.0.0.1` / `localhost` so the loopback gateway auth cookie is never touched.
pub fn clear_wkwebview_cookies_batch(
    window: &tauri::WebviewWindow,
    entries: Vec<(String, String, String)>,
) {
    let filtered: Vec<(String, String, String)> = entries
        .into_iter()
        .filter(|(domain, name, _)| {
            !domain.trim().is_empty()
                && !name.trim().is_empty()
                && !is_loopback_host(domain)
        })
        .collect();
    if filtered.is_empty() {
        return;
    }

    let _ = window.with_webview(move |webview| unsafe {
        let wk_ptr = webview.inner() as *const WKWebView;
        if wk_ptr.is_null() {
            return;
        }
        let wk: &WKWebView = &*wk_ptr;
        let store = wk.configuration().websiteDataStore().httpCookieStore();
        let store_for_cb = store.clone();

        let block = RcBlock::new(move |all_cookies: core::ptr::NonNull<NSArray<NSHTTPCookie>>| {
            let arr = all_cookies.as_ref();
            let count = arr.count();
            for i in 0..count {
                let cookie = arr.objectAtIndex(i);
                let c_domain = cookie.domain().to_string();
                if is_loopback_host(&c_domain) {
                    continue;
                }
                let c_name = cookie.name().to_string();
                let c_path = cookie.path().to_string();
                let matched = filtered.iter().any(|(d, n, p)| {
                    let norm_p = if p.is_empty() { "/" } else { p.as_str() };
                    normalize_domain_match(&c_domain, d) && c_name == *n && c_path == norm_p
                });
                if matched {
                    store_for_cb.deleteCookie_completionHandler(&cookie, None);
                }
            }
        });
        store.getAllCookies(&block);
    });
}

// ───────────────────────── Native UNUserNotificationCenter ─────────────────────────

/// Activation metadata forwarded from `UNUserNotificationCenterDelegate` to `lib.rs`.
#[derive(Debug, Clone)]
pub struct MacNotificationActivation {
    pub action_arg: Option<String>,
    pub kind_hint: String,
    pub thread_id: Option<String>,
    pub route: Option<String>,
}

type NotificationActivationHandler = Arc<dyn Fn(MacNotificationActivation) + Send + Sync>;

static NOTIF_ACTIVATION_HANDLER: OnceLock<Mutex<Option<NotificationActivationHandler>>> =
    OnceLock::new();
static NOTIF_DELEGATE_INSTALLED: OnceLock<bool> = OnceLock::new();
static NOTIF_AUTH_CACHE: AtomicI8 = AtomicI8::new(0); // 0 = unknown, 1 = granted, 2 = denied
static NOTIF_SEQ: AtomicU64 = AtomicU64::new(1);

/// True strictly when running inside a real macOS `.app` bundle with a `CFBundleIdentifier`.
/// Calling `UNUserNotificationCenter::currentNotificationCenter()` without a bundle identifier
/// throws an Objective-C `NSInternalInconsistencyException` (`bundleProxyForCurrentProcess is nil`)
/// and crashes the process with SIGABRT.
pub fn has_app_bundle_id() -> bool {
    NSBundle::mainBundle().bundleIdentifier().is_some()
}

fn user_info_string(dict: &NSDictionary, key: &str) -> Option<String> {
    let ns_key = NSString::from_str(key);
    let obj = dict.objectForKey(&ns_key)?;
    let ns_str: Option<&NSString> = obj.downcast_ref::<NSString>();
    ns_str.map(|s| s.to_string()).filter(|s| !s.is_empty())
}

define_class!(
    #[unsafe(super = NSObject)]
    #[name = "DaMailMacNotificationDelegate"]
    struct MacNotificationDelegate;

    unsafe impl NSObjectProtocol for MacNotificationDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for MacNotificationDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present_notification(
            &self,
            _center: &UNUserNotificationCenter,
            notification: &UNNotification,
            completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            let content = notification.request().content();
            let user_info = content.userInfo();
            let sound_on = user_info_string(&user_info, "sound_enabled")
                .map(|v| v != "0")
                .unwrap_or(true);

            let mut opts = UNNotificationPresentationOptions::Banner
                | UNNotificationPresentationOptions::List;
            if sound_on {
                opts |= UNNotificationPresentationOptions::Sound;
            }
            completion_handler.call((opts,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive_notification_response(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion_handler: &block2::DynBlock<dyn Fn()>,
        ) {
            let action_id = response.actionIdentifier().to_string();
            let content = response.notification().request().content();
            let user_info = content.userInfo();

            let default_id = unsafe { UNNotificationDefaultActionIdentifier.to_string() };
            let action_arg = if action_id == default_id {
                user_info_string(&user_info, "launch_args")
            } else {
                user_info_string(&user_info, &action_id)
                    .or_else(|| user_info_string(&user_info, "launch_args"))
            };

            let activation = MacNotificationActivation {
                action_arg,
                kind_hint: user_info_string(&user_info, "kind_hint").unwrap_or_default(),
                thread_id: user_info_string(&user_info, "thread_id"),
                route: user_info_string(&user_info, "route"),
            };

            if let Some(slot) = NOTIF_ACTIVATION_HANDLER.get() {
                if let Some(cb) = slot.lock().unwrap().as_ref().cloned() {
                    cb(activation);
                }
            }
            completion_handler.call(());
        }
    }
);

impl MacNotificationDelegate {
    fn new_retained() -> Retained<Self> {
        let this = Self::alloc().set_ivars(());
        unsafe { msg_send![super(this), init] }
    }
}

/// Install the macOS `UNUserNotificationCenterDelegate` once during `.app` startup.
/// Safe no-op when running outside a `.app` bundle (such as `cargo test` or bare binaries).
pub fn init_notification_delegate<F>(on_activate: F)
where
    F: Fn(MacNotificationActivation) + Send + Sync + 'static,
{
    let slot = NOTIF_ACTIVATION_HANDLER.get_or_init(|| Mutex::new(None));
    *slot.lock().unwrap() = Some(Arc::new(on_activate));

    if !has_app_bundle_id() {
        return;
    }

    NOTIF_DELEGATE_INSTALLED.get_or_init(|| {
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let delegate = MacNotificationDelegate::new_retained();
        let proto = objc2::runtime::ProtocolObject::from_ref(&*delegate);
        center.setDelegate(Some(proto));
        // Keep delegate alive for the entire process lifetime (UNUserNotificationCenter holds weak ref).
        std::mem::forget(delegate);

        // Passively cache current authorization status without triggering a cold-boot prompt.
        let settings_block =
            RcBlock::new(move |settings: core::ptr::NonNull<UNNotificationSettings>| {
                let status = unsafe { settings.as_ref().authorizationStatus() };
                if status == UNAuthorizationStatus::Authorized
                    || status == UNAuthorizationStatus::Provisional
                {
                    NOTIF_AUTH_CACHE.store(1, Ordering::Relaxed);
                } else if status == UNAuthorizationStatus::Denied {
                    NOTIF_AUTH_CACHE.store(2, Ordering::Relaxed);
                }
            });
        center.getNotificationSettingsWithCompletionHandler(&settings_block);
        true
    });
}

fn query_notification_auth_status_briefly(
    center: &UNUserNotificationCenter,
) -> Option<UNAuthorizationStatus> {
    let (tx, rx) = std::sync::mpsc::channel();
    let block = RcBlock::new(move |settings: core::ptr::NonNull<UNNotificationSettings>| {
        let status = unsafe { settings.as_ref().authorizationStatus() };
        let _ = tx.send(status);
    });
    center.getNotificationSettingsWithCompletionHandler(&block);
    rx.recv_timeout(std::time::Duration::from_millis(250)).ok()
}

fn deliver_macos_notification(
    center: &UNUserNotificationCenter,
    payload: &ToastPayload,
    kind_hint: &str,
    thread_id: Option<&str>,
    route: Option<&str>,
) {
    let seq = NOTIF_SEQ.fetch_add(1, Ordering::Relaxed);
    let req_id = format!("damail-ntf-{seq}");

    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&payload.title));

    if let Some(attr) = payload
        .attribution
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        content.setSubtitle(&NSString::from_str(attr));
    }

    let body_text = payload
        .body_lines
        .iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if !body_text.is_empty() {
        content.setBody(&NSString::from_str(&body_text));
    }

    if payload.sound_enabled {
        let sound = UNNotificationSound::defaultSound();
        content.setSound(Some(&sound));
    }

    // Build userInfo dictionary carrying launch_args, action button mappings, and fallback routing
    let mut k_strs: Vec<Retained<NSString>> = Vec::new();
    let mut v_strs: Vec<Retained<NSString>> = Vec::new();
    let mut push_kv = |k: &str, v: &str| {
        if !v.is_empty() {
            k_strs.push(NSString::from_str(k));
            v_strs.push(NSString::from_str(v));
        }
    };
    push_kv("launch_args", &payload.launch_args);
    push_kv("kind_hint", kind_hint);
    push_kv("sound_enabled", if payload.sound_enabled { "1" } else { "0" });
    if let Some(tid) = thread_id {
        push_kv("thread_id", tid);
    }
    if let Some(r) = route {
        push_kv("route", r);
    }

    // Register interactive notification category buttons if present
    if !payload.buttons.is_empty() {
        let cat_id = format!("damail.cat.{kind_hint}.{}", payload.buttons.len());
        let mut actions: Vec<Retained<UNNotificationAction>> = Vec::new();
        for (idx, btn) in payload.buttons.iter().take(4).enumerate() {
            let action_key = format!("action_{idx}");
            push_kv(&action_key, &btn.arguments);
            let is_background = btn.arguments.starts_with("copy-otp:")
                || btn.arguments.starts_with("mark-read:")
                || btn.arguments == "test-mark-read";
            let opts = if is_background {
                UNNotificationActionOptions::empty()
            } else {
                UNNotificationActionOptions::Foreground
            };
            let action = UNNotificationAction::actionWithIdentifier_title_options(
                &NSString::from_str(&action_key),
                &NSString::from_str(&btn.label),
                opts,
            );
            actions.push(action);
        }
        let action_refs: Vec<&UNNotificationAction> = actions.iter().map(|a| &**a).collect();
        let actions_arr = NSArray::from_slice(&action_refs);
        let empty_intents: Retained<NSArray<NSString>> = NSArray::new();
        let category = UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
            &NSString::from_str(&cat_id),
            &actions_arr,
            &empty_intents,
            UNNotificationCategoryOptions::empty(),
        );
        let cat_set = NSSet::from_slice(&[&*category]);
        center.setNotificationCategories(&cat_set);
        content.setCategoryIdentifier(&NSString::from_str(&cat_id));
    }

    let k_refs: Vec<&NSString> = k_strs.iter().map(|k| &**k).collect();
    let v_refs: Vec<&NSString> = v_strs.iter().map(|v| &**v).collect();
    let dict: Retained<NSDictionary<NSString, NSString>> =
        NSDictionary::from_slices(&k_refs, &v_refs);
    unsafe {
        let untyped: &NSDictionary<objc2::runtime::AnyObject, objc2::runtime::AnyObject> =
            &*Retained::as_ptr(&dict).cast();
        content.setUserInfo(untyped);
    }

    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
        &NSString::from_str(&req_id),
        &content,
        None,
    );
    let add_block = RcBlock::new(move |err: *mut NSError| {
        if !err.is_null() {
            let desc = unsafe { (&*err).localizedDescription().to_string() };
            eprintln!("[damail-desktop] macOS notification delivery error: {desc}");
        }
    });
    center.addNotificationRequest_withCompletionHandler(&request, Some(&add_block));
}

/// Send a native macOS `UNUserNotificationCenter` notification with strict bundle guard,
/// permission check, sound toggle, and interactive action buttons.
pub fn send_native_notification(
    payload: &ToastPayload,
    kind_hint: &str,
    thread_id: Option<&str>,
    route: Option<&str>,
) -> Result<(), String> {
    if !has_app_bundle_id() {
        return Err(
            "[dm:notif_bundle_required] Native notifications require running from DaMail Desktop.app"
                .into(),
        );
    }

    let center = UNUserNotificationCenter::currentNotificationCenter();

    // Check current macOS notification permission without deadlocking the main thread
    if let Some(status) = query_notification_auth_status_briefly(&center) {
        match status {
            UNAuthorizationStatus::Denied => {
                NOTIF_AUTH_CACHE.store(2, Ordering::Relaxed);
                return Err(
                    "[dm:notif_permission_denied] Notification permission is disabled in System Settings"
                        .into(),
                );
            }
            UNAuthorizationStatus::Authorized | UNAuthorizationStatus::Provisional => {
                NOTIF_AUTH_CACHE.store(1, Ordering::Relaxed);
                deliver_macos_notification(&center, payload, kind_hint, thread_id, route);
                return Ok(());
            }
            _ => {}
        }
    } else if NOTIF_AUTH_CACHE.load(Ordering::Relaxed) == 2 {
        return Err(
            "[dm:notif_permission_denied] Notification permission is disabled in System Settings"
                .into(),
        );
    }

    // First-time or undetermined permission: request authorization and deliver immediately once granted
    let payload_owned = payload.clone();
    let kind_owned = kind_hint.to_string();
    let thread_owned = thread_id.map(String::from);
    let route_owned = route.map(String::from);

    let auth_block = RcBlock::new(move |granted: objc2::runtime::Bool, err: *mut NSError| {
        if !err.is_null() {
            let desc = unsafe { (&*err).localizedDescription().to_string() };
            eprintln!("[damail-desktop] macOS notification authorization error: {desc}");
        }
        if granted.as_bool() {
            NOTIF_AUTH_CACHE.store(1, Ordering::Relaxed);
            let center_cb = UNUserNotificationCenter::currentNotificationCenter();
            deliver_macos_notification(
                &center_cb,
                &payload_owned,
                &kind_owned,
                thread_owned.as_deref(),
                route_owned.as_deref(),
            );
        } else {
            NOTIF_AUTH_CACHE.store(2, Ordering::Relaxed);
        }
    });

    let options = UNAuthorizationOptions::Alert
        | UNAuthorizationOptions::Sound
        | UNAuthorizationOptions::Badge;
    center.requestAuthorizationWithOptions_completionHandler(options, &auth_block);
    Ok(())
}

/// Format macOS Dock badge label: `None` when disabled or `0`, `"1"`..`"99"`, `"99+"` when `> 99`.
pub fn format_dock_badge_label(enabled: bool, unread_count: u32, pending_count: u32) -> Option<String> {
    if !enabled {
        return None;
    }
    let total = unread_count.saturating_add(pending_count);
    if total == 0 {
        None
    } else if total > 99 {
        Some("99+".to_string())
    } else {
        Some(total.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    #[test]
    fn aes_gcm_dmcook2_roundtrip_uses_0600_isolated_key_and_hides_plaintext() {
        let dir = tempdir().unwrap();
        let secret = b"{\"profiles\":{\"srv-a\":{\"dm_session\":\"secret_token_mac_123\"}}}";

        let encrypted = encrypt_cookie_jar_bytes(secret, Some(dir.path())).unwrap();
        assert!(encrypted.starts_with(COOKIE_MAGIC_V2));
        assert!(
            !encrypted.windows(secret.len()).any(|w| w == secret),
            "DMCOOK2 ciphertext must never contain plaintext"
        );
        assert!(
            !encrypted
                .windows(b"secret_token_mac_123".len())
                .any(|w| w == b"secret_token_mac_123"),
            "DMCOOK2 ciphertext must never leak cookie value"
        );

        let key_meta = fs::metadata(dir.path().join(ISOLATED_KEY_FILENAME)).unwrap();
        assert_eq!(key_meta.permissions().mode() & 0o777, 0o600);

        let decrypted = decrypt_cookie_jar_bytes(&encrypted, Some(dir.path())).unwrap();
        assert_eq!(decrypted, secret);

        // Tampered ciphertext is strictly rejected by AES-256-GCM authentication tag
        let mut tampered = encrypted.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xFF;
        assert!(decrypt_cookie_jar_bytes(&tampered, Some(dir.path())).is_err());

        // Legacy Windows DPAPI magic and raw plaintext JSON are rejected
        assert!(decrypt_cookie_jar_bytes(b"DMCOOK1\0legacy-blob", Some(dir.path())).is_err());
        assert!(decrypt_cookie_jar_bytes(secret, Some(dir.path())).is_err());
    }

    #[test]
    fn local_time_helpers_return_real_year_and_valid_minute_of_day() {
        let ts = local_timestamp_ymd_hms();
        assert!(
            !ts.starts_with("1970-01-01"),
            "macOS localtime_r must not return 1970-01-01 fallback: {ts}"
        );
        assert_eq!(ts.len(), 19, "expected YYYY-MM-DD HH:MM:SS, got {ts}");
        let min = local_minute_of_day();
        assert!(min < 1440, "minute_of_day out of range: {min}");
    }

    #[test]
    fn notification_bundle_guard_prevents_sigabrt_in_cargo_test() {
        assert!(!has_app_bundle_id());
        let payload = ToastPayload {
            title: "Test".into(),
            body_lines: vec!["Body".into()],
            attribution: None,
            sound_enabled: true,
            launch_args: "open-unread".into(),
            buttons: Vec::new(),
        };
        let err = send_native_notification(&payload, "newMail", None, None).unwrap_err();
        assert!(err.starts_with("[dm:notif_bundle_required]"));
    }

    #[test]
    fn dock_badge_label_formats_zero_normal_and_overflow_counts() {
        assert_eq!(format_dock_badge_label(false, 5, 2), None);
        assert_eq!(format_dock_badge_label(true, 0, 0), None);
        assert_eq!(format_dock_badge_label(true, 5, 0).as_deref(), Some("5"));
        assert_eq!(format_dock_badge_label(true, 99, 0).as_deref(), Some("99"));
        assert_eq!(format_dock_badge_label(true, 100, 0).as_deref(), Some("99+"));
        assert_eq!(format_dock_badge_label(true, 80, 40).as_deref(), Some("99+"));
    }

    #[test]
    fn macos_app_support_dir_resolves_standard_library_path() {
        let dir = resolve_macos_app_support_dir("app.damail.desktop.community").unwrap();
        let s = dir.to_string_lossy();
        assert!(
            s.ends_with("/Library/Application Support/app.damail.desktop.community"),
            "unexpected app support dir: {s}"
        );
    }
}
