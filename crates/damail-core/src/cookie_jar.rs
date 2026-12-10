//! Per-profile persistent cookie jar with pluggable at-rest encryption (`CipherBackend`),
//! strict origin binding (`scheme://host[:port]`), `Secure`-flag enforcement, path matching,
//! and RFC 6265 expiry handling.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use rand::Rng;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::url_guard::{is_https_url, url_origin};

/// AES-256-GCM envelope header shared by macOS Desktop and Mobile (Android / iOS).
pub const COOKIE_MAGIC_V2: &[u8; 8] = b"DMCOOK2\0";
pub const COOKIE_JAR_AAD: &[u8] = b"damail-cookie-jar-v2";
pub const COOKIE_KEY_LEN: usize = 32;
pub const COOKIE_NONCE_LEN: usize = 12;

/// Pluggable at-rest encryption and atomic persistence backend for `ProfileCookieStore`.
///
/// - Windows Desktop implements this with DPAPI (`DMCOOK1\0`) + `MoveFileExW`.
/// - macOS Desktop implements this with Keychain-wrapped 32B master key + `DMCOOK2\0` AES-256-GCM.
/// - iOS Mobile implements this with iOS Keychain-wrapped 32B master key + `DMCOOK2\0` AES-256-GCM.
/// - Android Mobile (and isolated tests) implement this with `FileKeyAesGcmCipher` (`0600` sandbox key + `DMCOOK2\0`).
pub trait CipherBackend: Send + Sync + 'static {
    fn encrypt(&self, plaintext: &[u8]) -> Result<Vec<u8>, String>;
    fn decrypt(&self, blob: &[u8]) -> Result<Vec<u8>, String>;

    fn write_atomic(&self, dst: &Path, tmp: &Path, bytes: &[u8]) -> Result<(), String> {
        write_secret_file_atomic(dst, tmp, bytes)
    }
}

/// Atomically write sensitive bytes to `dst` via `tmp` with `0600` permissions on Unix.
pub fn write_secret_file_atomic(dst: &Path, tmp: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!("[dm:file_write_failed|{e}] Failed to create data directory: {e}")
            })?;
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(tmp)
            .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to open temp secret file: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to write temp secret file: {e}"))?;
        let _ = file.sync_all();
        drop(file);
        let _ = fs::set_permissions(tmp, fs::Permissions::from_mode(0o600));
    }

    #[cfg(not(unix))]
    {
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(tmp)
            .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to open temp secret file: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to write temp secret file: {e}"))?;
        let _ = file.sync_all();
        drop(file);
    }

    fs::rename(tmp, dst)
        .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to replace local secret file: {e}"))
}

/// Seal plaintext bytes into `DMCOOK2\0 || 12B nonce || AES-256-GCM(key, nonce, AAD, plaintext)`.
pub fn seal_dmcook2(key: &[u8; COOKIE_KEY_LEN], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("[dm:cred_encrypt_failed|{e}] Failed to initialize cipher"))?;
    let mut nonce_bytes = [0u8; COOKIE_NONCE_LEN];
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
        .map_err(|e| format!("[dm:cred_encrypt_failed|{e}] Failed to encrypt local credentials"))?;

    let mut out = Vec::with_capacity(COOKIE_MAGIC_V2.len() + COOKIE_NONCE_LEN + ciphertext.len());
    out.extend_from_slice(COOKIE_MAGIC_V2);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Open a `DMCOOK2\0` AES-256-GCM envelope with the supplied 32-byte key.
pub fn open_dmcook2(key: &[u8; COOKIE_KEY_LEN], blob: &[u8]) -> Result<Vec<u8>, String> {
    let rest = blob
        .strip_prefix(COOKIE_MAGIC_V2)
        .ok_or_else(|| "[dm:cred_invalid_header] Invalid encrypted credential header".to_string())?;
    if rest.len() <= COOKIE_NONCE_LEN {
        return Err("[dm:cred_decrypt_failed|truncated] Corrupted encrypted credential blob".into());
    }
    let (nonce_bytes, ciphertext) = rest.split_at(COOKIE_NONCE_LEN);
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("[dm:cred_decrypt_failed|{e}] Failed to initialize cipher"))?;
    let nonce = Nonce::from_slice(nonce_bytes);
    cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad: COOKIE_JAR_AAD,
            },
        )
        .map_err(|_| "[dm:cred_decrypt_failed|auth_tag] Failed to decrypt local credentials".into())
}

/// Sandbox-file-backed AES-256-GCM `CipherBackend`.
///
/// Stores a 32-byte random master key atomically at `<key_dir>/.cookie-master-key` (`0600` on Unix)
/// and encrypts cookie jars using `DMCOOK2\0` AES-256-GCM.
pub struct FileKeyAesGcmCipher {
    key_path: PathBuf,
    cached_key: Mutex<Option<[u8; COOKIE_KEY_LEN]>>,
}

impl FileKeyAesGcmCipher {
    pub fn new(key_dir: PathBuf) -> Self {
        Self {
            key_path: key_dir.join(".cookie-master-key"),
            cached_key: Mutex::new(None),
        }
    }

    fn load_or_create_key(&self, create_if_missing: bool) -> Result<[u8; COOKIE_KEY_LEN], String> {
        let mut guard = self.cached_key.lock().unwrap();
        if let Some(key) = *guard {
            return Ok(key);
        }
        if let Ok(raw) = fs::read(&self.key_path) {
            if raw.len() == COOKIE_KEY_LEN {
                let mut key = [0u8; COOKIE_KEY_LEN];
                key.copy_from_slice(&raw);
                *guard = Some(key);
                return Ok(key);
            }
        }
        if !create_if_missing {
            return Err("[dm:cred_decrypt_failed|missing_key] Master key not found".into());
        }
        let mut key = [0u8; COOKIE_KEY_LEN];
        rand::rng().fill_bytes(&mut key);
        let tmp = self.key_path.with_extension("key.tmp");
        write_secret_file_atomic(&self.key_path, &tmp, &key)?;
        *guard = Some(key);
        Ok(key)
    }
}

impl CipherBackend for FileKeyAesGcmCipher {
    fn encrypt(&self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let key = self.load_or_create_key(true)?;
        seal_dmcook2(&key, plaintext)
    }

    fn decrypt(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
        let key = self.load_or_create_key(false)?;
        open_dmcook2(&key, blob)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    pub expires_at_unix: Option<i64>,
    pub http_only: bool,
    pub secure: bool,
    pub path: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct CookieFilePayload {
    /// profile_id -> (cookie_name -> StoredCookie)
    #[serde(default)]
    profiles: HashMap<String, HashMap<String, StoredCookie>>,
    /// profile_id -> canonical origin (`scheme://host[:port]`) to enforce strict origin binding
    #[serde(default)]
    profile_origins: HashMap<String, String>,
}

pub struct ProfileCookieStore {
    path: PathBuf,
    cipher: Arc<dyn CipherBackend>,
    inner: Mutex<CookieFilePayload>,
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn parse_month_abbrev(token: &str) -> Option<u32> {
    if token.len() < 3 {
        return None;
    }
    match token[..3].to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Convert a proleptic Gregorian UTC date to days since 1970-01-01 (Howard Hinnant algorithm).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Parse an RFC 6265 §5.1.1 cookie `Expires` date string into Unix seconds (UTC).
/// Supports IMF-fixdate (`Thu, 01 Jan 1970 00:00:00 GMT`), RFC 850 (`Sun, 06-Nov-94 08:49:37 GMT`),
/// and ANSI C `asctime()` (`Sun Nov  6 08:49:37 1994`).
pub fn parse_http_date_unix(raw: &str) -> Option<i64> {
    let mut time: Option<(u32, u32, u32)> = None;
    let mut day: Option<u32> = None;
    let mut month: Option<u32> = None;
    let mut year: Option<i64> = None;

    for token in raw.split(|c: char| c.is_ascii_whitespace() || matches!(c, ',' | '-' | ';')) {
        if token.is_empty() {
            continue;
        }
        if time.is_none() && token.contains(':') {
            let mut hms = token.split(':');
            if let (Some(hs), Some(ms), Some(ss), None) =
                (hms.next(), hms.next(), hms.next(), hms.next())
            {
                if !hs.is_empty()
                    && hs.len() <= 2
                    && !ms.is_empty()
                    && ms.len() <= 2
                    && !ss.is_empty()
                    && ss.len() <= 2
                    && hs.chars().all(|c| c.is_ascii_digit())
                    && ms.chars().all(|c| c.is_ascii_digit())
                    && ss.chars().all(|c| c.is_ascii_digit())
                {
                    let (Ok(h), Ok(m), Ok(s)) = (
                        hs.parse::<u32>(),
                        ms.parse::<u32>(),
                        ss.parse::<u32>(),
                    ) else {
                        continue;
                    };
                    time = Some((h, m, s));
                    continue;
                }
            }
        }
        if month.is_none() {
            if let Some(m) = parse_month_abbrev(token) {
                month = Some(m);
                continue;
            }
        }
        if token.chars().all(|c| c.is_ascii_digit()) {
            if day.is_none() && (token.len() == 1 || token.len() == 2) {
                if let Ok(d) = token.parse::<u32>() {
                    day = Some(d);
                    continue;
                }
            }
            if year.is_none() && (token.len() == 2 || token.len() == 4) {
                if let Ok(y) = token.parse::<i64>() {
                    let normalized_year = if token.len() == 2 {
                        if y >= 70 {
                            1900 + y
                        } else {
                            2000 + y
                        }
                    } else {
                        y
                    };
                    year = Some(normalized_year);
                    continue;
                }
            }
        }
    }

    let ((h, m, s), d, mo, y) = (time?, day?, month?, year?);
    if y < 1601 || !(1..=12).contains(&mo) || d < 1 || d > days_in_month(y, mo) {
        return None;
    }
    if h > 23 || m > 59 || s > 59 {
        return None;
    }
    let days = days_from_civil(y, mo, d);
    Some(days * 86_400 + i64::from(h) * 3600 + i64::from(m) * 60 + i64::from(s))
}

fn cookie_path_matches(req_path: &str, cookie_path: &str) -> bool {
    let cp = if cookie_path.is_empty() { "/" } else { cookie_path };
    if cp == "/" || req_path == cp {
        return true;
    }
    if let Some(rest) = req_path.strip_prefix(cp) {
        cp.ends_with('/') || rest.starts_with('/')
    } else {
        false
    }
}

/// Parse a single `Set-Cookie` header value per RFC 6265 §5.3 into a `StoredCookie`
/// (or deletion marker when `Max-Age <= 0`, `Expires <= now`, or empty value).
pub fn parse_set_cookie(header: &str, now_secs: i64) -> Option<(String, Option<StoredCookie>)> {
    let mut parts = header.split(';');
    let first = parts.next()?.trim();
    let (name_raw, val_raw) = first.split_once('=')?;
    let name = name_raw.trim().to_string();
    if name.is_empty() {
        return None;
    }
    let value = val_raw.trim().to_string();

    let mut expires_at_unix: Option<i64> = None;
    let mut max_age: Option<i64> = None;
    let mut http_only = false;
    let mut secure = false;
    let mut path = "/".to_string();

    for attr in parts {
        let trimmed = attr.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            match key.as_str() {
                "max-age" => {
                    let valid_int = val
                        .strip_prefix('-')
                        .unwrap_or(val)
                        .chars()
                        .all(|c| c.is_ascii_digit())
                        && !val.strip_prefix('-').unwrap_or(val).is_empty();
                    if valid_int {
                        if let Ok(secs) = val.parse::<i64>() {
                            max_age = Some(secs);
                        }
                    }
                }
                "path" => {
                    if val.starts_with('/') {
                        path = val.to_string();
                    }
                }
                "expires" => {
                    if let Some(ts) = parse_http_date_unix(val) {
                        expires_at_unix = Some(ts);
                    }
                }
                _ => {}
            }
        } else {
            match trimmed.to_ascii_lowercase().as_str() {
                "httponly" => http_only = true,
                "secure" => secure = true,
                _ => {}
            }
        }
    }

    // RFC 6265 §5.3: Max-Age takes precedence over Expires
    let final_expires = if let Some(secs) = max_age {
        if secs <= 0 {
            return Some((name, None));
        }
        Some(now_secs.saturating_add(secs))
    } else if let Some(exp) = expires_at_unix {
        if exp <= now_secs {
            return Some((name, None));
        }
        Some(exp)
    } else {
        None
    };

    if value.is_empty() {
        return Some((name, None));
    }

    Some((
        name.clone(),
        Some(StoredCookie {
            name,
            value,
            expires_at_unix: final_expires,
            http_only,
            secure,
            path,
        }),
    ))
}

impl ProfileCookieStore {
    pub fn load_with_cipher(path: PathBuf, cipher: Arc<dyn CipherBackend>) -> Self {
        let payload = Self::read_from_disk(&path, cipher.as_ref()).unwrap_or_default();
        Self {
            path,
            cipher,
            inner: Mutex::new(payload),
        }
    }

    /// Convenience loader using `FileKeyAesGcmCipher` in `path`'s parent directory.
    pub fn load_sandbox_aes(path: PathBuf) -> Self {
        let key_dir = path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Self::load_with_cipher(path, Arc::new(FileKeyAesGcmCipher::new(key_dir)))
    }

    fn read_from_disk(path: &Path, cipher: &dyn CipherBackend) -> Option<CookieFilePayload> {
        let raw = fs::read(path).ok()?;
        let plain = cipher.decrypt(&raw).ok()?;
        serde_json::from_slice(&plain).ok()
    }

    fn persist_locked(&self, payload: &CookieFilePayload) -> Result<(), String> {
        let json = serde_json::to_vec(payload).map_err(|e| {
            format!("[dm:cookie_serialize_failed|{e}] Failed to serialize session data: {e}")
        })?;
        let encrypted = self.cipher.encrypt(&json)?;
        let tmp = self.path.with_extension("dpapi.tmp");
        self.cipher.write_atomic(&self.path, &tmp, &encrypted)
    }

    /// Apply upstream `Set-Cookie` headers bound strictly to `request_url`'s origin and persist.
    /// If the profile previously held cookies from a different origin, those stale cookies are cleared first.
    pub fn apply_set_cookies_for_url<I, S>(
        &self,
        profile_id: &str,
        request_url: &str,
        headers: I,
    ) -> Result<(), String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let now = now_unix_secs();
        let req_origin = url_origin(request_url);
        let mut guard = self.inner.lock().unwrap();
        let mut changed = false;

        if let Some(ref origin) = req_origin {
            let origin_mismatch = guard
                .profile_origins
                .get(profile_id)
                .map(|prev| !prev.eq_ignore_ascii_case(origin))
                .unwrap_or(false);
            if origin_mismatch {
                guard.profiles.remove(profile_id);
                changed = true;
            }
            if guard
                .profile_origins
                .get(profile_id)
                .map(|prev| !prev.eq_ignore_ascii_case(origin))
                .unwrap_or(true)
            {
                guard
                    .profile_origins
                    .insert(profile_id.to_string(), origin.clone());
                changed = true;
            }
        }

        let jar = guard.profiles.entry(profile_id.to_string()).or_default();
        for raw in headers {
            if let Some((name, parsed)) = parse_set_cookie(raw.as_ref(), now) {
                match parsed {
                    Some(cookie) => {
                        jar.insert(name, cookie);
                        changed = true;
                    }
                    None => {
                        if jar.remove(&name).is_some() {
                            changed = true;
                        }
                    }
                }
            }
        }

        if changed {
            self.persist_locked(&guard)?;
        }
        Ok(())
    }

    /// Apply upstream `Set-Cookie` headers to a profile's isolated jar and persist.
    pub fn apply_set_cookies<I, S>(&self, profile_id: &str, headers: I) -> Result<(), String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let now = now_unix_secs();
        let mut guard = self.inner.lock().unwrap();
        let mut changed = false;

        let jar = guard.profiles.entry(profile_id.to_string()).or_default();
        for raw in headers {
            if let Some((name, parsed)) = parse_set_cookie(raw.as_ref(), now) {
                match parsed {
                    Some(cookie) => {
                        jar.insert(name, cookie);
                        changed = true;
                    }
                    None => {
                        if jar.remove(&name).is_some() {
                            changed = true;
                        }
                    }
                }
            }
        }

        if changed {
            self.persist_locked(&guard)?;
        }
        Ok(())
    }

    /// Build a `Cookie` HTTP header string for `profile_id` targeting `request_url`,
    /// enforcing origin isolation, `Secure` scheme filtering, path matching, and expiry pruning.
    pub fn cookie_header_for_url(&self, profile_id: &str, request_url: &str) -> Option<String> {
        let req_origin = url_origin(request_url)?;
        let is_secure = is_https_url(request_url);
        let req_path = Url::parse(request_url.trim())
            .ok()
            .map(|u| u.path().to_string())
            .unwrap_or_else(|| "/".to_string());

        let now = now_unix_secs();
        let mut guard = self.inner.lock().unwrap();

        if let Some(bound_origin) = guard.profile_origins.get(profile_id) {
            if !bound_origin.eq_ignore_ascii_case(&req_origin) {
                return None;
            }
        }

        let (pruned, pairs) = {
            let jar = guard.profiles.get_mut(profile_id)?;
            let before = jar.len();
            jar.retain(|_, c| c.expires_at_unix.map(|exp| exp > now).unwrap_or(true));
            let pruned = jar.len() != before;
            let mut pairs: Vec<String> = jar
                .values()
                .filter(|c| (!c.secure || is_secure) && cookie_path_matches(&req_path, &c.path))
                .map(|c| format!("{}={}", c.name, c.value))
                .collect();
            pairs.sort();
            (pruned, pairs)
        };
        if pruned {
            let _ = self.persist_locked(&guard);
        }
        if pairs.is_empty() {
            return None;
        }
        Some(pairs.join("; "))
    }

    /// Build a `Cookie` HTTP header string for the given profile, pruning expired entries.
    pub fn cookie_header_for(&self, profile_id: &str) -> Option<String> {
        let now = now_unix_secs();
        let mut guard = self.inner.lock().unwrap();
        let (pruned, pairs) = {
            let jar = guard.profiles.get_mut(profile_id)?;
            let before = jar.len();
            jar.retain(|_, c| c.expires_at_unix.map(|exp| exp > now).unwrap_or(true));
            let pruned = jar.len() != before;
            let mut pairs: Vec<String> = jar
                .values()
                .map(|c| format!("{}={}", c.name, c.value))
                .collect();
            pairs.sort();
            (pruned, pairs)
        };
        if pruned {
            let _ = self.persist_locked(&guard);
        }
        if pairs.is_empty() {
            return None;
        }
        Some(pairs.join("; "))
    }

    /// Return all non-expired cookies eligible for `request_url`.
    /// Enforces origin match and filters `Secure` cookies on `http://`.
    pub fn cookies_for_url(&self, profile_id: &str, request_url: &str) -> Vec<StoredCookie> {
        let Some(req_origin) = url_origin(request_url) else {
            return Vec::new();
        };
        let is_secure = is_https_url(request_url);
        let now = now_unix_secs();
        let guard = self.inner.lock().unwrap();
        if let Some(bound_origin) = guard.profile_origins.get(profile_id) {
            if !bound_origin.eq_ignore_ascii_case(&req_origin) {
                return Vec::new();
            }
        }
        guard
            .profiles
            .get(profile_id)
            .map(|jar| {
                jar.values()
                    .filter(|c| {
                        c.expires_at_unix.map(|exp| exp > now).unwrap_or(true)
                            && (!c.secure || is_secure)
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Return all non-expired cookies for a profile.
    pub fn cookies_for(&self, profile_id: &str) -> Vec<StoredCookie> {
        let now = now_unix_secs();
        let guard = self.inner.lock().unwrap();
        guard
            .profiles
            .get(profile_id)
            .map(|jar| {
                jar.values()
                    .filter(|c| c.expires_at_unix.map(|exp| exp > now).unwrap_or(true))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Remove all cookies and origin binding belonging to a profile.
    pub fn clear_profile(&self, profile_id: &str) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap();
        let removed_jar = guard.profiles.remove(profile_id).is_some();
        let removed_origin = guard.profile_origins.remove(profile_id).is_some();
        if removed_jar || removed_origin {
            self.persist_locked(&guard)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn aes_gcm_envelope_encrypts_with_0600_and_enforces_origin_and_secure_isolation() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("cookies.dat");
        {
            let store = ProfileCookieStore::load_sandbox_aes(path.clone());
            store
                .apply_set_cookies_for_url(
                    "srv-a",
                    "https://mail-a.example/api/auth/login",
                    [
                        "dm_session=secret_mobile_token_a; Path=/; HttpOnly; Secure; Max-Age=3600",
                        "pref=1; Path=/; Max-Age=3600",
                    ],
                )
                .unwrap();
            store
                .apply_set_cookies_for_url(
                    "srv-http",
                    "http://192.168.1.50:8787/api/auth/login",
                    [
                        "dm_session=should_not_send_http; Path=/; Secure; Max-Age=3600",
                        "plain=ok; Path=/; Max-Age=3600",
                    ],
                )
                .unwrap();
        }

        let raw = fs::read(&path).unwrap();
        assert!(raw.starts_with(COOKIE_MAGIC_V2));
        assert!(!raw
            .windows(b"secret_mobile_token_a".len())
            .any(|w| w == b"secret_mobile_token_a"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let key_mode = fs::metadata(dir.path().join(".cookie-master-key"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(key_mode, 0o600);
        }

        let reloaded = ProfileCookieStore::load_sandbox_aes(path.clone());
        assert_eq!(
            reloaded
                .cookie_header_for_url("srv-a", "https://mail-a.example/api/v1/stats")
                .as_deref(),
            Some("dm_session=secret_mobile_token_a; pref=1")
        );
        // Origin mismatch -> None
        assert!(reloaded
            .cookie_header_for_url("srv-a", "https://mail-b.example/api/v1/stats")
            .is_none());
        assert!(reloaded
            .cookie_header_for_url("srv-a", "http://mail-a.example/api/v1/stats")
            .is_none());
        // HTTP filters Secure cookies
        assert_eq!(
            reloaded
                .cookie_header_for_url("srv-http", "http://192.168.1.50:8787/api/v1/stats")
                .as_deref(),
            Some("plain=ok")
        );

        // Corrupt file recovers safely as empty jar
        fs::write(&path, b"DMCOOK2\0corrupt").unwrap();
        let recovered = ProfileCookieStore::load_sandbox_aes(path);
        assert!(recovered.cookie_header_for("srv-a").is_none());
    }

    #[test]
    fn rfc6265_date_and_max_age_parsing() {
        let now = 1_760_000_000i64;
        let (_, del1) =
            parse_set_cookie("dm_session=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT", now).unwrap();
        assert!(del1.is_none());
        let (_, kept) =
            parse_set_cookie("dm_session=abc; Expires=Fri, 31 Dec 2038 23:59:59 GMT; Secure", now)
                .unwrap();
        assert!(kept.unwrap().secure);
        let (_, del_ma0) = parse_set_cookie(
            "dm_session=abc; Max-Age=0; Expires=Fri, 31 Dec 2038 23:59:59 GMT",
            now,
        )
        .unwrap();
        assert!(del_ma0.is_none());
    }
}
