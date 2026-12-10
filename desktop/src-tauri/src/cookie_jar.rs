//! Per-profile persistent cookie jar encrypted at rest with Windows DPAPI
//! (`CryptProtectData` / `CryptUnprotectData`), enabling seamless auto-login across restarts
//! and strict session isolation between multiple DaMail servers.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::url_guard::{is_https_url, url_origin};

const DPAPI_MAGIC: &[u8; 8] = b"DMCOOK1\0";
#[cfg(target_os = "macos")]
pub const MAGIC_V2: &[u8; 8] = crate::macos::COOKIE_MAGIC_V2;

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
    inner: Mutex<CookieFilePayload>,
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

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
                    // RFC 6265 §5.2.2: optional leading '-' followed solely by ASCII digits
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
    pub fn load(path: PathBuf) -> Self {
        let payload = Self::read_from_disk(&path).unwrap_or_default();
        Self {
            path,
            inner: Mutex::new(payload),
        }
    }

    fn read_from_disk(path: &Path) -> Option<CookieFilePayload> {
        let raw = fs::read(path).ok()?;
        #[cfg(target_os = "macos")]
        let plain = crate::macos::decrypt_cookie_jar_bytes(&raw, path.parent()).ok()?;
        #[cfg(not(target_os = "macos"))]
        let plain = dpapi_decrypt(&raw).ok()?;
        serde_json::from_slice(&plain).ok()
    }

    fn persist_locked(&self, payload: &CookieFilePayload) -> Result<(), String> {
        let json = serde_json::to_vec(payload)
            .map_err(|e| format!("[dm:cookie_serialize_failed|{e}] Failed to serialize session data: {e}"))?;
        #[cfg(target_os = "macos")]
        let encrypted = crate::macos::encrypt_cookie_jar_bytes(&json, self.path.parent())?;
        #[cfg(not(target_os = "macos"))]
        let encrypted = dpapi_encrypt(&json)?;
        let tmp = self.path.with_extension("dpapi.tmp");
        crate::win::write_secret_file_atomic(&self.path, &tmp, &encrypted)
    }

    /// Apply upstream `Set-Cookie` headers bound strictly to `request_url`'s origin and persist via DPAPI.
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

    /// Apply upstream `Set-Cookie` headers to a profile's isolated jar and persist via DPAPI.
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

    /// Return all non-expired cookies eligible for `request_url` (used to seed OAuth popup WebView2).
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

    /// Remove all cookies and origin binding belonging to a profile (on profile deletion, origin change, or disconnect).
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
            let store = ProfileCookieStore::load(path.clone());
            store
                .apply_set_cookies_for_url(
                    "srv-mac",
                    "https://mail-a.example/api/v1/auth/login",
                    ["dm_session=secret_token_macos_999; Path=/; HttpOnly; Secure; Max-Age=3600"],
                )
                .unwrap();
        }

        let raw = fs::read(&path).unwrap();
        assert!(raw.starts_with(MAGIC_V2), "cookies.dat must begin with DMCOOK2\\0");
        assert!(
            !raw.windows(b"secret_token_macos_999".len())
                .any(|w| w == b"secret_token_macos_999"),
            "cookies.dat on disk must never contain plaintext session token"
        );
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "cookies.dat must be chmod 0600");

        // Reload decrypts cleanly and enforces strict origin binding
        let reloaded = ProfileCookieStore::load(path.clone());
        assert_eq!(
            reloaded
                .cookie_header_for_url("srv-mac", "https://mail-a.example/api/v1/auth/me")
                .as_deref(),
            Some("dm_session=secret_token_macos_999")
        );
        assert!(reloaded
            .cookie_header_for_url("srv-mac", "https://mail-b.example/api/v1/auth/me")
            .is_none());

        // Corrupted or legacy DMCOOK1 or plaintext JSON recovers safely as empty jar
        for bad in [
            b"DMCOOK1\0windows-legacy-blob".as_slice(),
            b"{\"profiles\":{}}".as_slice(),
            b"DMCOOK2\0corrupted-short".as_slice(),
        ] {
            fs::write(&path, bad).unwrap();
            let recovered = ProfileCookieStore::load(path.clone());
            assert!(recovered.cookie_header_for("srv-mac").is_none());
        }
    }

    #[test]
    fn cookie_store_isolates_profiles_and_persists_encrypted() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("cookies.dpapi");

        {
            let store = ProfileCookieStore::load(path.clone());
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

            assert_eq!(
                store.cookie_header_for("srv-a").as_deref(),
                Some("dm_session=tokenA")
            );
            assert_eq!(
                store.cookie_header_for("srv-b").as_deref(),
                Some("dm_session=tokenB")
            );
        }

        // Reload from disk (DPAPI decrypt)
        let reloaded = ProfileCookieStore::load(path.clone());
        assert_eq!(
            reloaded.cookie_header_for("srv-a").as_deref(),
            Some("dm_session=tokenA")
        );
        assert_eq!(
            reloaded.cookie_header_for("srv-b").as_deref(),
            Some("dm_session=tokenB")
        );

        // Logout deletion via Max-Age=0 only removes srv-a
        reloaded
            .apply_set_cookies("srv-a", ["dm_session=; Path=/; Max-Age=0"])
            .unwrap();
        assert!(reloaded.cookie_header_for("srv-a").is_none());
        assert_eq!(
            reloaded.cookie_header_for("srv-b").as_deref(),
            Some("dm_session=tokenB")
        );
    }

    #[test]
    fn secure_cookies_are_filtered_on_http_and_enforced_by_origin() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("cookies.dpapi");
        let store = ProfileCookieStore::load(path);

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

        // Same HTTPS origin gets both Secure and non-Secure cookies
        assert_eq!(
            store
                .cookie_header_for_url("p1", "https://mail.example.com/api/v1/stats")
                .as_deref(),
            Some("dm_session=secret_tok; theme=dark")
        );

        // Different origin (host, port, or scheme downgrade) gets NONE because of origin binding
        assert!(store
            .cookie_header_for_url("p1", "https://other.example.com/api/v1/stats")
            .is_none());
        assert!(store
            .cookie_header_for_url("p1", "http://mail.example.com/api/v1/stats")
            .is_none());

        // Even when a Secure cookie is stored on an http-origin jar, http:// requests strictly filter it out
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
        let oauth_cookies = store.cookies_for_url("p2", "http://192.168.1.10:8787/api/oauth/google/start");
        assert_eq!(oauth_cookies.len(), 1);
        assert_eq!(oauth_cookies[0].name, "plain_pref");
    }

    #[test]
    fn rfc6265_max_age_and_expires_date_parsing_handles_all_formats() {
        let now = 1_760_000_000i64; // 2025-10-09

        // Non-1970 past Expires (IMF-fixdate & RFC 850) must delete cookie
        let (_, del1) =
            parse_set_cookie("dm_session=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT", now).unwrap();
        assert!(del1.is_none());
        let (_, del2) =
            parse_set_cookie("dm_session=abc; Expires=Sunday, 06-Nov-94 08:49:37 GMT", now).unwrap();
        assert!(del2.is_none());
        let (_, del3) =
            parse_set_cookie("dm_session=abc; Expires=Sun Nov  6 08:49:37 1994", now).unwrap();
        assert!(del3.is_none());

        // Future Expires keeps cookie with exact timestamp
        let (_, kept) =
            parse_set_cookie("dm_session=abc; Expires=Fri, 31 Dec 2038 23:59:59 GMT; Secure", now)
                .unwrap();
        let kept = kept.expect("future Expires cookie should be kept");
        assert!(kept.secure);
        assert!(kept.expires_at_unix.unwrap() > now);

        // Max-Age <= 0 takes precedence over a future Expires (RFC 6265 §5.3)
        let (_, del_ma0) = parse_set_cookie(
            "dm_session=abc; Max-Age=0; Expires=Fri, 31 Dec 2038 23:59:59 GMT",
            now,
        )
        .unwrap();
        assert!(del_ma0.is_none());
        let (_, del_neg) = parse_set_cookie("dm_session=abc; Max-Age=-10", now).unwrap();
        assert!(del_neg.is_none());

        // Positive Max-Age takes precedence over past Expires
        let (_, kept_ma) = parse_set_cookie(
            "dm_session=abc; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=120",
            now,
        )
        .unwrap();
        assert_eq!(kept_ma.unwrap().expires_at_unix, Some(now + 120));
    }
}
