//! Per-profile persistent cookie jar encrypted at rest with Windows DPAPI
//! (`CryptProtectData` / `CryptUnprotectData`), enabling seamless auto-login across restarts
//! and strict session isolation between multiple DaMail servers.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const DPAPI_MAGIC: &[u8; 8] = b"DMCOOK1\0";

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
    profiles: HashMap<String, HashMap<String, StoredCookie>>,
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
        .map_err(|e| format!("DPAPI 加密失败: {e}"))?;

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
        .ok_or_else(|| "无效的 DPAPI Cookie 文件头".to_string())?;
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
        .map_err(|e| format!("DPAPI 解密失败: {e}"))?;

        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let plain = slice.to_vec();
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
            output.pbData as *mut core::ffi::c_void,
        )));
        Ok(plain)
    }
}

#[cfg(not(target_os = "windows"))]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(DPAPI_MAGIC.len() + plaintext.len());
    out.extend_from_slice(DPAPI_MAGIC);
    out.extend_from_slice(plaintext);
    Ok(out)
}

#[cfg(not(target_os = "windows"))]
pub fn dpapi_decrypt(blob: &[u8]) -> Result<Vec<u8>, String> {
    blob.strip_prefix(DPAPI_MAGIC)
        .map(|s| s.to_vec())
        .ok_or_else(|| "invalid cookie file header".into())
}

/// Parse a single `Set-Cookie` header value into a `StoredCookie` (or deletion marker when `Max-Age <= 0` or empty value).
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
                    if let Ok(secs) = val.parse::<i64>() {
                        max_age = Some(secs);
                    }
                }
                "path" => {
                    if !val.is_empty() {
                        path = val.to_string();
                    }
                }
                "expires" => {
                    // Explicit epoch deletion markers such as Thu, 01 Jan 1970 00:00:00 GMT
                    if val.contains("1970") {
                        expires_at_unix = Some(0);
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

    if let Some(secs) = max_age {
        if secs <= 0 {
            return Some((name, None));
        }
        expires_at_unix = Some(now_secs.saturating_add(secs));
    } else if expires_at_unix == Some(0) || value.is_empty() {
        return Some((name, None));
    }

    Some((
        name.clone(),
        Some(StoredCookie {
            name,
            value,
            expires_at_unix,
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
        let plain = dpapi_decrypt(&raw).ok()?;
        serde_json::from_slice(&plain).ok()
    }

    fn persist_locked(&self, payload: &CookieFilePayload) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("无法创建 Cookie 目录 {}: {e}", parent.display()))?;
        }
        let json = serde_json::to_vec(payload).map_err(|e| format!("序列化 Cookie 失败: {e}"))?;
        let encrypted = dpapi_encrypt(&json)?;
        let tmp = self.path.with_extension("dpapi.tmp");
        fs::write(&tmp, encrypted).map_err(|e| format!("写入临时 Cookie 文件失败: {e}"))?;
        if let Err(err) = crate::win::atomic_replace_file(&tmp, &self.path) {
            let _ = fs::remove_file(&tmp);
            return Err(err);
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

    /// Return all non-expired cookies for a profile (used to seed OAuth popup WebView2 cookie manager).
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

    /// Remove all cookies belonging to a profile (on profile deletion or explicit disconnect).
    pub fn clear_profile(&self, profile_id: &str) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap();
        if guard.profiles.remove(profile_id).is_some() {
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
        assert!(encrypted.starts_with(DPAPI_MAGIC));
        #[cfg(target_os = "windows")]
        assert!(
            !encrypted.windows(secret.len()).any(|w| w == secret),
            "DPAPI ciphertext must not contain plaintext"
        );
        let decrypted = dpapi_decrypt(&encrypted).unwrap();
        assert_eq!(decrypted, secret);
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
}
