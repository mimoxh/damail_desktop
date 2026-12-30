//! Windows-specific native helpers: ShellExecuteW external browser launch, atomic file replace,
//! clipboard write, Win11 DWM rounded corners, portable HKCU AppUserModelID registration,
//! WebView2 cookie seeding for OAuth popups, WinRT interactive Toast notifications, and taskbar overlay badge.

use std::path::{Path, PathBuf};

use crate::url_guard::validate_external_http_url;

/// Open an `http://` or `https://` URL in the OS default browser safely via Win32 `ShellExecuteW`.
pub fn open_external_browser(raw_url: &str) -> Result<(), String> {
    let url = validate_external_http_url(raw_url)?;
    #[cfg(target_os = "windows")]
    {
        use windows::core::{HSTRING, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb = HSTRING::from("open");
        let target = HSTRING::from(&url);
        let result = unsafe {
            ShellExecuteW(
                None,
                PCWSTR(verb.as_ptr()),
                PCWSTR(target.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (result.0 as isize) <= 32 {
            return Err(format!(
                "[dm:browser_open_failed|{:?}] Unable to open system browser",
                result.0
            ));
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        crate::macos::open_external_browser(&url)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = url;
        Err("[dm:browser_open_failed|unsupported] External browser launch is only supported on Windows and macOS".into())
    }
}

/// Open a local folder in Windows File Explorer via `ShellExecuteW` (creating it if missing).
pub fn open_folder_in_explorer(path: &Path) -> Result<(), String> {
    if !path.exists() {
        std::fs::create_dir_all(path)
            .map_err(|e| format!("[dm:dir_create_failed|{e}] Unable to create folder"))?;
    }
    if !path.is_dir() {
        return Err("[dm:path_not_dir] Target path is not a folder".into());
    }
    #[cfg(target_os = "windows")]
    {
        use windows::core::{HSTRING, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb = HSTRING::from("explore");
        let target = HSTRING::from(path.as_os_str());
        let result = unsafe {
            ShellExecuteW(
                None,
                PCWSTR(verb.as_ptr()),
                PCWSTR(target.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (result.0 as isize) <= 32 {
            return Err(format!(
                "[dm:explorer_open_failed|{:?}] Unable to open File Explorer",
                result.0
            ));
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        crate::macos::open_folder_in_finder(path)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = path;
        Err("[dm:explorer_open_failed|unsupported] Opening folder is only supported on Windows and macOS".into())
    }
}

/// Atomically replace `dst` with `src` without an intermediate delete window.
/// On Windows uses `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)`.
pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::core::{HSTRING, PCWSTR};
        use windows::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };

        let src_w = HSTRING::from(src.as_os_str());
        let dst_w = HSTRING::from(dst.as_os_str());
        unsafe {
            MoveFileExW(
                PCWSTR(src_w.as_ptr()),
                PCWSTR(dst_w.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to replace local file atomically: {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::rename(src, dst)
            .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to replace local file: {e}"))
    }
}

/// Write `data` to a temporary sibling file, flush OS buffers with `sync_all()`,
/// and atomically replace `dst` using `atomic_replace_file`.
pub fn write_file_atomic(dst: &Path, tmp: &Path, data: &[u8]) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("[dm:dir_create_failed|{e}] Failed to create directory: {e}"))?;
    }
    let mut file = std::fs::File::create(tmp)
        .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to create temporary file: {e}"))?;
    if let Err(e) = file.write_all(data).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(tmp);
        return Err(format!("[dm:file_write_failed|{e}] Failed to flush temporary file: {e}"));
    }
    drop(file);
    if let Err(err) = atomic_replace_file(tmp, dst) {
        let _ = std::fs::remove_file(tmp);
        return Err(err);
    }
    Ok(())
}

/// Write sensitive secret bytes atomically with owner-only (`0600`) POSIX permissions on Unix
/// (identical atomic flush + rename semantics on Windows).
pub fn write_secret_file_atomic(dst: &Path, tmp: &Path, data: &[u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("[dm:dir_create_failed|{e}] Failed to create directory: {e}"))?;
        }
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(tmp)
            .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to create temporary secret file: {e}"))?;
        let _ = std::fs::set_permissions(tmp, std::fs::Permissions::from_mode(0o600));
        if let Err(e) = file.write_all(data).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(tmp);
            return Err(format!("[dm:file_write_failed|{e}] Failed to flush temporary secret file: {e}"));
        }
        drop(file);
        if let Err(err) = atomic_replace_file(tmp, dst) {
            let _ = std::fs::remove_file(tmp);
            return Err(err);
        }
        let _ = std::fs::set_permissions(dst, std::fs::Permissions::from_mode(0o600));
        Ok(())
    }
    #[cfg(not(unix))]
    {
        write_file_atomic(dst, tmp, data)
    }
}

/// Write plain text to the system clipboard.
pub fn copy_to_clipboard(text: &str) -> Result<(), String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("[dm:clipboard_unavailable|{e}] Clipboard unavailable"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("[dm:clipboard_write_failed|{e}] Failed to copy to clipboard"))
}

/// Core match-before-clear clipboard logic (injectable for deterministic unit testing).
pub fn clear_clipboard_if_matches_with<R, C>(expected: &str, read_current: R, clear_now: C) -> bool
where
    R: FnOnce() -> Option<String>,
    C: FnOnce(),
{
    if expected.is_empty() {
        return false;
    }
    if read_current().as_deref() == Some(expected) {
        clear_now();
        return true;
    }
    false
}

/// Clear the system clipboard ONLY if its current plain-text content still equals `expected`.
/// Prevents overwriting newer text the user copied after copying a sensitive secret.
pub fn clear_clipboard_if_matches(expected: &str) -> bool {
    let Ok(mut clipboard) = arboard::Clipboard::new() else {
        return false;
    };
    let current = clipboard.get_text().ok();
    clear_clipboard_if_matches_with(
        expected,
        || current,
        || {
            let _ = clipboard.clear();
        },
    )
}

/// Resolve the per-user roaming config directory matching Tauri v2's `app_config_dir()`
/// (`%APPDATA%\<identifier>` on Windows) for headless CLI subcommands such as `--shutdown-engine`.
pub fn resolve_roaming_app_config_dir(identifier: &str) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::Com::CoTaskMemFree;
        use windows::Win32::UI::Shell::{
            FOLDERID_RoamingAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT,
        };

        unsafe {
            if let Ok(raw) = SHGetKnownFolderPath(&FOLDERID_RoamingAppData, KF_FLAG_DEFAULT, None) {
                let s = raw.to_string().ok();
                CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
                if let Some(base) = s.filter(|v| !v.is_empty()) {
                    return Some(PathBuf::from(base).join(identifier));
                }
            }
        }
        std::env::var_os("APPDATA")
            .filter(|v| !v.is_empty())
            .map(|base| PathBuf::from(base).join(identifier))
    }
    #[cfg(target_os = "macos")]
    {
        crate::macos::resolve_macos_app_support_dir(identifier)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(|base| PathBuf::from(base).join(identifier))
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|v| !v.is_empty())
                    .map(|h| PathBuf::from(h).join(".config").join(identifier))
            })
    }
}

/// Strictly verify whether `candidate` resides inside `root` (respecting path separator boundaries).
pub fn is_path_under_dir(candidate: &Path, root: &Path) -> bool {
    let norm = |p: &Path| -> String {
        let s = p.to_string_lossy();
        let stripped = s
            .strip_prefix(r"\\?\UNC\")
            .map(|r| format!(r"\\{r}"))
            .or_else(|| s.strip_prefix(r"\\?\").map(String::from))
            .unwrap_or_else(|| s.into_owned());
        stripped
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    };
    let root_n = norm(root);
    let cand_n = norm(candidate);
    if root_n.is_empty() || cand_n.is_empty() {
        return false;
    }
    cand_n.starts_with(&format!("{root_n}\\"))
}

/// Enumerate descendant process IDs of `root_pid` using Win32 ToolHelp snapshots.
#[cfg(target_os = "windows")]
pub fn list_descendant_pids(root_pid: u32) -> Vec<u32> {
    use std::collections::{HashMap, VecDeque};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    if root_pid == 0 {
        return Vec::new();
    }
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return Vec::new();
        };
        let mut by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                by_parent
                    .entry(entry.th32ParentProcessID)
                    .or_default()
                    .push(entry.th32ProcessID);
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);

        let mut descendants = Vec::new();
        let mut queue = VecDeque::new();
        queue.push_back(root_pid);
        while let Some(pid) = queue.pop_front() {
            if let Some(children) = by_parent.get(&pid) {
                for &child in children {
                    if child != 0 && child != root_pid && !descendants.contains(&child) {
                        descendants.push(child);
                        queue.push_back(child);
                    }
                }
            }
        }
        descendants
    }
}

#[cfg(not(target_os = "windows"))]
pub fn list_descendant_pids(_root_pid: u32) -> Vec<u32> {
    Vec::new()
}

/// Query full executable image path for a running Windows PID.
#[cfg(target_os = "windows")]
pub fn query_process_image_path(pid: u32) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return None;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if ok && len > 0 {
            let os = std::ffi::OsString::from_wide(&buf[..len as usize]);
            Some(PathBuf::from(os))
        } else {
            None
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn query_process_image_path(_pid: u32) -> Option<PathBuf> {
    None
}

/// Pure predicate for path-scoped process cleanup: the executable file name must equal
/// `expected_filename` (case-insensitive) and, when `allowed_root` is provided, the full image path
/// must reside strictly inside that directory. Never matches on process name alone.
pub fn matches_target_process(
    image_path: &Path,
    expected_filename: &str,
    allowed_root: Option<&Path>,
) -> bool {
    if expected_filename.is_empty() {
        return false;
    }
    let name_matches = image_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case(expected_filename))
        .unwrap_or(false);
    if !name_matches {
        return false;
    }
    match allowed_root {
        Some(root) => is_path_under_dir(image_path, root),
        None => true,
    }
}

/// Terminate `pid` ONLY if its executable filename matches `expected_filename` (case-insensitive)
/// and (when `allowed_root` is provided) its image path resides strictly inside `allowed_root`.
#[cfg(target_os = "windows")]
pub fn terminate_pid_if_matches(
    pid: u32,
    allowed_root: Option<&Path>,
    expected_filename: &str,
) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE,
    };

    let Some(image_path) = query_process_image_path(pid) else {
        return false;
    };
    if !matches_target_process(&image_path, expected_filename, allowed_root) {
        return false;
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) else {
            return false;
        };
        let terminated = TerminateProcess(handle, 0).is_ok();
        if terminated {
            let _ = WaitForSingleObject(handle, 3000);
        }
        let _ = CloseHandle(handle);
        terminated
    }
}

#[cfg(not(target_os = "windows"))]
pub fn terminate_pid_if_matches(
    _pid: u32,
    _allowed_root: Option<&Path>,
    _expected_filename: &str,
) -> bool {
    false
}

/// Enumerate PIDs whose executable filename matches `expected_filename` and whose image path
/// resides strictly inside `allowed_root`.
#[cfg(target_os = "windows")]
pub fn find_pids_under_dir(allowed_root: &Path, expected_filename: &str) -> Vec<u32> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut matched = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return matched;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let exe_name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                if exe_name.eq_ignore_ascii_case(expected_filename) {
                    if let Some(img) = query_process_image_path(entry.th32ProcessID) {
                        if is_path_under_dir(&img, allowed_root) {
                            matched.push(entry.th32ProcessID);
                        }
                    }
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    matched
}

#[cfg(not(target_os = "windows"))]
pub fn find_pids_under_dir(_allowed_root: &Path, _expected_filename: &str) -> Vec<u32> {
    Vec::new()
}

/// Lightweight OS-level liveness check for a PID (zero child process spawning).
/// Returns `true` strictly while the process exists and has exit code `STILL_ACTIVE` (259).
#[cfg(target_os = "windows")]
pub fn is_pid_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return false;
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code).is_ok();
        let _ = CloseHandle(handle);
        ok && code == STILL_ACTIVE.0 as u32
    }
}

#[cfg(not(target_os = "windows"))]
pub fn is_pid_alive(_pid: u32) -> bool {
    false
}

/// Apply Windows 11 DWM rounded corners (`DWMWCP_ROUND` when windowed, `DWMWCP_DONOTROUND` when maximized).
#[cfg(target_os = "windows")]
pub fn apply_win11_dwm_corners(hwnd_raw: isize, maximized: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
        DWM_WINDOW_CORNER_PREFERENCE,
    };

    if hwnd_raw == 0 {
        return;
    }
    let pref: DWM_WINDOW_CORNER_PREFERENCE = if maximized {
        DWMWCP_DONOTROUND
    } else {
        DWMWCP_ROUND
    };
    unsafe {
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &pref as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
    }
}

#[cfg(not(target_os = "windows"))]
pub fn apply_win11_dwm_corners(_hwnd_raw: isize, _maximized: bool) {}

/// Register per-user HKCU AppUserModelId (no UAC needed) so both installed and portable runs
/// display "DaMail Desktop" with proper icon and clickable WinRT Toast notifications.
#[cfg(target_os = "windows")]
pub fn ensure_portable_aumid(app_id: &str, display_name: &str, icon_path: Option<&Path>) {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    unsafe {
        let id_w = HSTRING::from(app_id);
        let _ = SetCurrentProcessExplicitAppUserModelID(PCWSTR(id_w.as_ptr()));
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let subkey = format!("Software\\Classes\\AppUserModelId\\{app_id}");
    if let Ok((key, _)) = hkcu.create_subkey(&subkey) {
        let _ = key.set_value("DisplayName", &display_name);
        if let Some(p) = icon_path {
            if p.exists() {
                let path_str = p.to_string_lossy().into_owned();
                let _ = key.set_value("IconUri", &path_str);
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn ensure_portable_aumid(_app_id: &str, _display_name: &str, _icon_path: Option<&Path>) {}

/// Seed cookies into a WebView2 window's CookieManager for the given remote server domain,
/// and IMMEDIATELY navigate to `navigate_url` inside the same `with_webview` UI-thread closure
/// so `dm_session` is guaranteed to be committed before the OAuth start request fires.
#[cfg(target_os = "windows")]
pub fn seed_webview_cookies_and_navigate(
    window: &tauri::WebviewWindow,
    domain: String,
    cookies: Vec<crate::cookie_jar::StoredCookie>,
    navigate_url: String,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_2;
    use windows::core::{Interface, HSTRING};

    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        if !cookies.is_empty() && !domain.is_empty() {
            if let Ok(core2) = core.cast::<ICoreWebView2_2>() {
                if let Ok(manager) = core2.CookieManager() {
                    let domain_h = HSTRING::from(&domain);
                    for c in cookies {
                        let name_h = HSTRING::from(&c.name);
                        let value_h = HSTRING::from(&c.value);
                        let path_h = HSTRING::from(if c.path.is_empty() { "/" } else { &c.path });
                        if let Ok(wv_cookie) =
                            manager.CreateCookie(&name_h, &value_h, &domain_h, &path_h)
                        {
                            let _ = wv_cookie.SetIsHttpOnly(c.http_only);
                            let _ = wv_cookie.SetIsSecure(c.secure);
                            let _ = manager.AddOrUpdateCookie(&wv_cookie);
                        }
                    }
                }
            }
        }
        let target_h = HSTRING::from(&navigate_url);
        let _ = core.Navigate(&target_h);
    });
}

#[cfg(target_os = "macos")]
pub fn seed_webview_cookies_and_navigate(
    window: &tauri::WebviewWindow,
    domain: String,
    cookies: Vec<crate::cookie_jar::StoredCookie>,
    navigate_url: String,
) {
    crate::macos::seed_wkwebview_cookies_and_navigate(window, domain, cookies, navigate_url);
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn seed_webview_cookies_and_navigate(
    window: &tauri::WebviewWindow,
    _domain: String,
    _cookies: Vec<crate::cookie_jar::StoredCookie>,
    navigate_url: String,
) {
    if let Ok(url) = tauri::Url::parse(&navigate_url) {
        let _ = window.navigate(url);
    }
}

/// Remove temporarily seeded remote session cookies from WebView2's CookieManager
/// after the OAuth popup finishes or closes.
#[cfg(target_os = "windows")]
pub fn clear_webview_cookies_for_domain(
    window: &tauri::WebviewWindow,
    domain: String,
    cookies: Vec<(String, String)>,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_2;
    use windows::core::{Interface, HSTRING};

    if domain.is_empty() || cookies.is_empty() {
        return;
    }

    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let Ok(core2) = core.cast::<ICoreWebView2_2>() else {
            return;
        };
        let Ok(manager) = core2.CookieManager() else {
            return;
        };
        let domain_h = HSTRING::from(&domain);
        for (name, path) in cookies {
            let name_h = HSTRING::from(&name);
            let path_h = HSTRING::from(if path.is_empty() { "/" } else { &path });
            let _ = manager.DeleteCookiesWithDomainAndPath(&name_h, &domain_h, &path_h);
        }
    });
}

#[cfg(target_os = "macos")]
pub fn clear_webview_cookies_for_domain(
    window: &tauri::WebviewWindow,
    domain: String,
    cookies: Vec<(String, String)>,
) {
    crate::macos::clear_wkwebview_cookies_for_domain(window, domain, cookies);
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn clear_webview_cookies_for_domain(
    _window: &tauri::WebviewWindow,
    _domain: String,
    _cookies: Vec<(String, String)>,
) {
}

/// Remove a batch of `(domain, cookie_name, path)` entries from WebView2's CookieManager
/// (used on app startup to sweep any leftover OAuth cookies from a previous crash).
/// Strictly skips `127.0.0.1` / `localhost` so the loopback gateway auth cookie is never touched.
#[cfg(target_os = "windows")]
pub fn clear_webview_cookies_batch(
    window: &tauri::WebviewWindow,
    entries: Vec<(String, String, String)>,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_2;
    use windows::core::{Interface, HSTRING};

    let filtered: Vec<(String, String, String)> = entries
        .into_iter()
        .filter(|(domain, name, _)| {
            let d = domain.trim();
            !d.is_empty()
                && !name.trim().is_empty()
                && !d.eq_ignore_ascii_case("127.0.0.1")
                && !d.eq_ignore_ascii_case("localhost")
        })
        .collect();
    if filtered.is_empty() {
        return;
    }

    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let Ok(core2) = core.cast::<ICoreWebView2_2>() else {
            return;
        };
        let Ok(manager) = core2.CookieManager() else {
            return;
        };
        for (domain, name, path) in filtered {
            let domain_h = HSTRING::from(&domain);
            let name_h = HSTRING::from(&name);
            let path_h = HSTRING::from(if path.is_empty() { "/" } else { &path });
            let _ = manager.DeleteCookiesWithDomainAndPath(&name_h, &domain_h, &path_h);
        }
    });
}

#[cfg(target_os = "macos")]
pub fn clear_webview_cookies_batch(
    window: &tauri::WebviewWindow,
    entries: Vec<(String, String, String)>,
) {
    crate::macos::clear_wkwebview_cookies_batch(window, entries);
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn clear_webview_cookies_batch(
    _window: &tauri::WebviewWindow,
    _entries: Vec<(String, String, String)>,
) {
}

/// Current local timestamp formatted as `YYYY-MM-DD HH:MM:SS` using OS local timezone.
pub fn local_timestamp_ymd_hms() -> String {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::SystemInformation::GetLocalTime;
        let st = unsafe { GetLocalTime() };
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond
        )
    }
    #[cfg(target_os = "macos")]
    {
        crate::macos::local_timestamp_ymd_hms()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let h = (secs % 86400) / 3600;
        let m = (secs % 3600) / 60;
        let s = secs % 60;
        format!("1970-01-01 {h:02}:{m:02}:{s:02}")
    }
}

/// Current local time as minutes since midnight (`0..1440`) for quiet hours evaluation.
pub fn local_minute_of_day() -> u16 {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::SystemInformation::GetLocalTime;
        let st = unsafe { GetLocalTime() };
        (st.wHour as u16) * 60 + (st.wMinute as u16)
    }
    #[cfg(target_os = "macos")]
    {
        crate::macos::local_minute_of_day()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        ((secs / 60) % 1440) as u16
    }
}

/// Strip XML 1.0 illegal control characters (`\x00-\x08`, `\x0B`, `\x0C`, `\x0E-\x1F`,
/// `\u{FFFE}`, `\u{FFFF}`) and strictly escape `& < > " '`.
pub fn sanitize_and_escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let code = ch as u32;
        let valid = matches!(
            code,
            0x09 | 0x0A | 0x0D | 0x20..=0xD7FF | 0xE000..=0xFFFD | 0x10000..=0x10FFFF
        );
        if !valid {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Sanitize and XML-escape a single-line attribute value (collapses CR/LF/TAB to spaces).
pub fn sanitize_xml_attr(input: &str) -> String {
    let collapsed: String = input
        .chars()
        .map(|ch| match ch {
            '\r' | '\n' | '\t' => ' ',
            other => other,
        })
        .collect();
    sanitize_and_escape_xml(collapsed.trim())
}

pub use damail_core::notifications::{ToastActionButton, ToastPayload};

fn truncate_single_line(raw: &str, max_chars: usize) -> String {
    let collapsed: String = raw
        .chars()
        .map(|ch| if ch == '\r' || ch == '\n' { ' ' } else { ch })
        .collect();
    let trimmed = collapsed.trim();
    let mut out = String::new();
    for (i, ch) in trimmed.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Build a Windows 11 Adaptive `ToastGeneric` XML document with strict XML escaping,
/// attribution line, interactive action buttons, and `sound_enabled` audio control.
pub fn build_toast_xml(payload: &ToastPayload) -> String {
    let launch_attr = sanitize_xml_attr(&payload.launch_args);
    let title = sanitize_and_escape_xml(&truncate_single_line(&payload.title, 120));

    let mut xml = String::with_capacity(512);
    if launch_attr.is_empty() {
        xml.push_str("<toast duration=\"short\">");
    } else {
        xml.push_str(&format!(
            "<toast duration=\"short\" launch=\"{launch_attr}\">"
        ));
    }

    xml.push_str("<visual><binding template=\"ToastGeneric\">");
    xml.push_str(&format!("<text>{title}</text>"));

    for line in payload
        .body_lines
        .iter()
        .map(|l| truncate_single_line(l, 140))
        .filter(|l| !l.is_empty())
        .take(2)
    {
        let escaped = sanitize_and_escape_xml(&line);
        xml.push_str(&format!("<text>{escaped}</text>"));
    }

    if let Some(attr) = payload.attribution.as_deref() {
        let cleaned = truncate_single_line(attr, 80);
        if !cleaned.is_empty() {
            let escaped = sanitize_and_escape_xml(&cleaned);
            xml.push_str(&format!("<text placement=\"attribution\">{escaped}</text>"));
        }
    }

    xml.push_str("</binding></visual>");

    if !payload.buttons.is_empty() {
        xml.push_str("<actions>");
        for btn in payload.buttons.iter().take(5) {
            let label = sanitize_xml_attr(&btn.label);
            let args = sanitize_xml_attr(&btn.arguments);
            if !label.is_empty() && !args.is_empty() {
                xml.push_str(&format!(
                    "<action content=\"{label}\" arguments=\"{args}\" activationType=\"foreground\"/>"
                ));
            }
        }
        xml.push_str("</actions>");
    }

    if !payload.sound_enabled {
        xml.push_str("<audio silent=\"true\"/>");
    }

    xml.push_str("</toast>");
    xml
}

const MAX_LIVE_TOASTS: usize = 64;

/// Bounded FIFO tracker for active WinRT Toast handles.
/// Callers prune already-detached entries and evict the oldest live entries *outside* the queue lock.
#[derive(Debug)]
struct BoundedToastQueue<T> {
    entries: std::collections::VecDeque<T>,
    max_len: usize,
}

impl<T> BoundedToastQueue<T> {
    fn new(max_len: usize) -> Self {
        Self {
            entries: std::collections::VecDeque::with_capacity(max_len),
            max_len,
        }
    }

    fn push_and_evict(&mut self, entry: T, mut is_live: impl FnMut(&T) -> bool) -> Vec<T> {
        self.entries.retain(|item| is_live(item));
        self.entries.push_back(entry);
        let mut evicted = Vec::new();
        while self.entries.len() > self.max_len {
            if let Some(old) = self.entries.pop_front() {
                evicted.push(old);
            }
        }
        evicted
    }
}

/// Only detach WinRT Toast handlers when the user explicitly dismissed the toast or the app hid it.
/// `ToastDismissalReason::TimedOut` means the banner slid into Windows 11 Action Center (`Win + N`)
/// or Focus Assist silenced it — its `Activated` callback MUST remain attached so Action Center
/// clicks and buttons continue to work.
#[cfg(target_os = "windows")]
fn should_detach_on_dismiss(
    reason: Option<windows::UI::Notifications::ToastDismissalReason>,
) -> bool {
    use windows::UI::Notifications::ToastDismissalReason;
    matches!(
        reason,
        Some(ToastDismissalReason::UserCanceled | ToastDismissalReason::ApplicationHidden)
    )
}

/// Show a Windows 11 native WinRT Adaptive Toast notification with interactive activation callback.
/// Preserves `Activated` handlers when a toast times out into Windows 11 Action Center (`Win + N`),
/// detaches on `Activated` / `Failed` / `UserCanceled` / `ApplicationHidden`, and caps live handles
/// via a bounded 64-entry queue with lock-free handler teardown.
#[cfg(target_os = "windows")]
pub fn show_interactive_toast<F>(
    app_id: &str,
    payload: &ToastPayload,
    on_activate: F,
) -> Result<(), String>
where
    F: Fn(Option<String>) + Send + Sync + 'static,
{
    use std::sync::{Arc, Mutex, OnceLock};
    use windows::{
        core::{IInspectable, Interface, HSTRING},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{
            ToastActivatedEventArgs, ToastDismissedEventArgs, ToastFailedEventArgs,
            ToastNotification, ToastNotificationManager,
        },
    };

    const POWERSHELL_AUMID: &str =
        "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

    #[derive(Default)]
    struct ToastEventTokens {
        activated: Option<i64>,
        dismissed: Option<i64>,
        failed: Option<i64>,
        cleaned: bool,
    }

    struct LiveToastEntry {
        toast: ToastNotification,
        tokens: Arc<Mutex<ToastEventTokens>>,
    }

    static LIVE_TOASTS: OnceLock<Mutex<BoundedToastQueue<LiveToastEntry>>> = OnceLock::new();

    fn detach_toast_handlers(
        sender: Option<&ToastNotification>,
        tokens: &Arc<Mutex<ToastEventTokens>>,
    ) {
        let (a, d, f) = {
            let mut guard = tokens.lock().unwrap();
            if guard.cleaned {
                return;
            }
            guard.cleaned = true;
            (
                guard.activated.take(),
                guard.dismissed.take(),
                guard.failed.take(),
            )
        };
        if let Some(toast) = sender {
            if let Some(tok) = a {
                let _ = toast.RemoveActivated(tok);
            }
            if let Some(tok) = d {
                let _ = toast.RemoveDismissed(tok);
            }
            if let Some(tok) = f {
                let _ = toast.RemoveFailed(tok);
            }
        }
    }

    let xml = build_toast_xml(payload);
    let handler = Arc::new(on_activate);

    let try_show = |aumid: &str| -> windows::core::Result<()> {
        let xml_doc = XmlDocument::new()?;
        xml_doc.LoadXml(&HSTRING::from(&xml))?;
        let toast = ToastNotification::CreateToastNotification(&xml_doc)?;
        let tokens = Arc::new(Mutex::new(ToastEventTokens::default()));

        let cb = Arc::clone(&handler);
        let tokens_act = Arc::clone(&tokens);
        let activated =
            TypedEventHandler::<ToastNotification, IInspectable>::new(move |sender, insp| {
                let arg = insp
                    .as_ref()
                    .and_then(|i| i.cast::<ToastActivatedEventArgs>().ok())
                    .and_then(|a| a.Arguments().ok())
                    .map(|s| s.to_string())
                    .filter(|s| !s.is_empty());
                detach_toast_handlers(sender.as_ref(), &tokens_act);
                cb(arg);
                Ok(())
            });

        let tokens_dis = Arc::clone(&tokens);
        let dismissed =
            TypedEventHandler::<ToastNotification, ToastDismissedEventArgs>::new(
                move |sender, args| {
                    let reason = args.as_ref().and_then(|a| a.Reason().ok());
                    if should_detach_on_dismiss(reason) {
                        detach_toast_handlers(sender.as_ref(), &tokens_dis);
                    }
                    Ok(())
                },
            );

        let tokens_fail = Arc::clone(&tokens);
        let failed =
            TypedEventHandler::<ToastNotification, ToastFailedEventArgs>::new(
                move |sender, _| {
                    detach_toast_handlers(sender.as_ref(), &tokens_fail);
                    Ok(())
                },
            );

        let act_tok = toast.Activated(&activated)?;
        let dis_tok = match toast.Dismissed(&dismissed) {
            Ok(t) => t,
            Err(e) => {
                let _ = toast.RemoveActivated(act_tok);
                return Err(e);
            }
        };
        let fail_tok = match toast.Failed(&failed) {
            Ok(t) => t,
            Err(e) => {
                let _ = toast.RemoveActivated(act_tok);
                let _ = toast.RemoveDismissed(dis_tok);
                return Err(e);
            }
        };

        {
            let mut guard = tokens.lock().unwrap();
            guard.activated = Some(act_tok);
            guard.dismissed = Some(dis_tok);
            guard.failed = Some(fail_tok);
        }

        let notifier =
            match ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(aumid)) {
                Ok(n) => n,
                Err(e) => {
                    detach_toast_handlers(Some(&toast), &tokens);
                    return Err(e);
                }
            };
        if let Err(e) = notifier.Show(&toast) {
            detach_toast_handlers(Some(&toast), &tokens);
            return Err(e);
        }

        // Track live toast in bounded 64-entry queue; evict oldest entries AFTER dropping queue lock.
        let evicted = {
            let queue = LIVE_TOASTS
                .get_or_init(|| Mutex::new(BoundedToastQueue::new(MAX_LIVE_TOASTS)));
            let mut guard = queue.lock().unwrap();
            guard.push_and_evict(
                LiveToastEntry {
                    toast,
                    tokens: Arc::clone(&tokens),
                },
                |entry| !entry.tokens.lock().unwrap().cleaned,
            )
        };
        for old in evicted {
            detach_toast_handlers(Some(&old.toast), &old.tokens);
        }

        Ok(())
    };

    if try_show(app_id).is_ok() {
        return Ok(());
    }
    try_show(POWERSHELL_AUMID)
        .map_err(|e| format!("[dm:notif_show_failed|{e}] Failed to display desktop notification: {e}"))
}

#[cfg(not(target_os = "windows"))]
pub fn show_interactive_toast<F>(
    _app_id: &str,
    _payload: &ToastPayload,
    _on_activate: F,
) -> Result<(), String>
where
    F: Fn(Option<String>) + Send + Sync + 'static,
{
    Err("[dm:notif_unsupported] Desktop notifications are not supported on this platform".into())
}

/// Crisp 5x7 pixel font bitmaps for digits `'0'`..`'9'` and `'+'` (MSB = leftmost column of 5).
fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch {
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
        '+' => [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
        _ => [0; 7],
    }
}

/// Format count label for the taskbar overlay badge (`1`..`99`, `99+`).
pub fn format_badge_label(count: u32) -> String {
    if count > 99 {
        "99+".to_string()
    } else {
        count.to_string()
    }
}

/// Render a high-DPI 32×32 BGRA anti-aliased rounded taskbar badge with crisp white numerals.
pub fn render_taskbar_badge_bgra(count: u32, pending_highlight: bool) -> Vec<u8> {
    const SIZE: usize = 32;
    let mut pixels = vec![0u8; SIZE * SIZE * 4];
    if count == 0 {
        return pixels;
    }

    let label = format_badge_label(count);
    let is_pill = label.len() >= 3;

    // Vibrant Win11-friendly crimson for unread or warm amber when pending approval exists
    let (fill_r, fill_g, fill_b): (f32, f32, f32) = if pending_highlight {
        (217.0, 119.0, 6.0) // #D97706
    } else {
        (225.0, 29.0, 72.0) // #E11D48
    };

    // Signed distance to badge shape (rounded circle for 1-2 chars, horizontal pill for "99+")
    let sdf = |px: f32, py: f32| -> f32 {
        let cx = px - 16.0;
        let cy = py - 16.0;
        if is_pill {
            // Pill half-width 15.0, half-height 12.5, corner radius 12.5 -> segment half-length 2.5
            let qx = (cx.abs() - 2.5).max(0.0);
            (qx * qx + cy * cy).sqrt() - 12.5
        } else {
            (cx * cx + cy * cy).sqrt() - 14.5
        }
    };

    // 2x2 supersampled background + crisp white halo border for light/dark taskbar contrast
    for y in 0..SIZE {
        for x in 0..SIZE {
            let mut acc_r = 0.0f32;
            let mut acc_g = 0.0f32;
            let mut acc_b = 0.0f32;
            let mut acc_a = 0.0f32;

            for sy in 0..2 {
                for sx in 0..2 {
                    let px = x as f32 + (sx as f32 + 0.5) * 0.5;
                    let py = y as f32 + (sy as f32 + 0.5) * 0.5;
                    let d = sdf(px, py);
                    if d <= -1.4 {
                        acc_r += fill_r;
                        acc_g += fill_g;
                        acc_b += fill_b;
                        acc_a += 1.0;
                    } else if d <= 0.0 {
                        acc_r += 255.0;
                        acc_g += 255.0;
                        acc_b += 255.0;
                        acc_a += 1.0;
                    }
                }
            }

            if acc_a > 0.0 {
                let idx = (y * SIZE + x) * 4;
                let alpha = (acc_a * 0.25).clamp(0.0, 1.0);
                pixels[idx] = (acc_b / acc_a).round().clamp(0.0, 255.0) as u8;
                pixels[idx + 1] = (acc_g / acc_a).round().clamp(0.0, 255.0) as u8;
                pixels[idx + 2] = (acc_r / acc_a).round().clamp(0.0, 255.0) as u8;
                pixels[idx + 3] = (alpha * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }

    // Draw crisp white numerals centered on the badge
    let chars: Vec<char> = label.chars().collect();
    let (scale_x, scale_y, gap, bold_x): (usize, usize, usize, bool) = match chars.len() {
        1 => (2, 2, 0, true),   // 10x14 (with bold 11x14)
        2 => (2, 2, 1, false),  // 10 + 1 + 10 = 21x14
        _ => (1, 2, 2, true),   // 6 + 2 + 6 + 2 + 6 = 22x14 (5px widened by 1px bold)
    };
    let glyph_w = 5 * scale_x + usize::from(bold_x);
    let glyph_h = 7 * scale_y;
    let total_w = chars.len() * glyph_w + chars.len().saturating_sub(1) * gap;
    let start_x = (SIZE.saturating_sub(total_w)) / 2;
    let start_y = (SIZE.saturating_sub(glyph_h)) / 2;

    for (ci, ch) in chars.iter().enumerate() {
        let rows = glyph_5x7(*ch);
        let ox = start_x + ci * (glyph_w + gap);
        for (ry, row_bits) in rows.iter().enumerate() {
            for rx in 0..5usize {
                if (row_bits >> (4 - rx)) & 1 == 0 {
                    continue;
                }
                let x_span = scale_x + usize::from(bold_x);
                for dy in 0..scale_y {
                    for dx in 0..x_span {
                        let px = ox + rx * scale_x + dx;
                        let py = start_y + ry * scale_y + dy;
                        if px < SIZE && py < SIZE {
                            let idx = (py * SIZE + px) * 4;
                            pixels[idx] = 255;
                            pixels[idx + 1] = 255;
                            pixels[idx + 2] = 255;
                            pixels[idx + 3] = 255;
                        }
                    }
                }
            }
        }
    }

    pixels
}

#[cfg(target_os = "windows")]
static LAST_TASKBAR_BADGE: std::sync::OnceLock<std::sync::Mutex<Option<(isize, u32, bool)>>> =
    std::sync::OnceLock::new();

/// RAII guard for COM initialization: pairs `CoUninitialize()` strictly when `CoInitializeEx`
/// returns `S_OK` or `S_FALSE` (and never on `RPC_E_CHANGED_MODE`).
#[cfg(target_os = "windows")]
struct ComStaGuard {
    should_uninit: bool,
}

#[cfg(target_os = "windows")]
impl ComStaGuard {
    fn enter() -> Option<Self> {
        use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};

        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Some(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            Some(Self {
                should_uninit: false,
            })
        } else {
            None
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for ComStaGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

/// Invalidate the cached taskbar overlay state (e.g. when hiding the window destroys its taskbar button).
pub fn invalidate_taskbar_overlay_cache() {
    #[cfg(target_os = "windows")]
    if let Some(cache) = LAST_TASKBAR_BADGE.get() {
        *cache.lock().unwrap() = None;
    }
}

/// Update or clear the Windows 11 taskbar numeric overlay icon (`1`–`99` / `99+`).
/// Pass `force = true` after `window.show()` recreates a previously hidden taskbar button.
/// Strictly releases every Win32 `HBITMAP` and `HICON` after `SetOverlayIcon` and pairs `CoUninitialize`.
#[cfg(target_os = "windows")]
pub fn set_taskbar_overlay_badge(
    hwnd_raw: isize,
    enabled: bool,
    unread_count: u32,
    pending_count: u32,
    force: bool,
    zh: bool,
) {
    use std::sync::Mutex;
    use windows::core::HSTRING;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject};
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{ITaskbarList3, TaskbarList};
    use windows::Win32::UI::WindowsAndMessaging::{CreateIconIndirect, DestroyIcon, HICON, ICONINFO};

    if hwnd_raw == 0 {
        return;
    }

    let total = if enabled {
        unread_count.saturating_add(pending_count)
    } else {
        0
    };
    let pending_highlight = enabled && pending_count > 0;
    let key = (hwnd_raw, total, pending_highlight);

    let cache = LAST_TASKBAR_BADGE.get_or_init(|| Mutex::new(None));
    if !force {
        let guard = cache.lock().unwrap();
        if *guard == Some(key) {
            return;
        }
    }

    // `_com` is declared before `taskbar`, so `taskbar` is dropped before `CoUninitialize()`.
    let Some(_com) = ComStaGuard::enter() else {
        return;
    };

    unsafe {
        let Ok(taskbar): windows::core::Result<ITaskbarList3> =
            CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER)
        else {
            return;
        };
        if taskbar.HrInit().is_err() {
            return;
        }
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);

        if total == 0 {
            if taskbar
                .SetOverlayIcon(hwnd, HICON::default(), &HSTRING::from(""))
                .is_ok()
            {
                *cache.lock().unwrap() = Some(key);
            }
            return;
        }

        let pixels = render_taskbar_badge_bgra(total, pending_highlight);
        let color_bmp = CreateBitmap(32, 32, 1, 32, Some(pixels.as_ptr() as *const _));
        if color_bmp.is_invalid() {
            return;
        }

        // 1-bpp all-zero mask (32px wide => 4 bytes per row => 128 bytes total)
        let mask_bytes = [0u8; 32 * 4];
        let mask_bmp = CreateBitmap(32, 32, 1, 1, Some(mask_bytes.as_ptr() as *const _));
        if mask_bmp.is_invalid() {
            let _ = DeleteObject(color_bmp.into());
            return;
        }

        let info = ICONINFO {
            fIcon: true.into(),
            xHotspot: 0,
            yHotspot: 0,
            hbmMask: mask_bmp,
            hbmColor: color_bmp,
        };
        if let Ok(hicon) = CreateIconIndirect(&info) {
            let desc = if zh {
                if pending_count > 0 {
                    format!("{pending_count} 封待审批，{unread_count} 封未读")
                } else {
                    format!("{unread_count} 封未读邮件")
                }
            } else if pending_count > 0 {
                format!("{pending_count} pending, {unread_count} unread")
            } else {
                format!("{unread_count} unread")
            };
            if taskbar
                .SetOverlayIcon(hwnd, hicon, &HSTRING::from(desc))
                .is_ok()
            {
                *cache.lock().unwrap() = Some(key);
            }
            let _ = DestroyIcon(hicon);
        }
        let _ = DeleteObject(color_bmp.into());
        let _ = DeleteObject(mask_bmp.into());
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_taskbar_overlay_badge(
    _hwnd_raw: isize,
    _enabled: bool,
    _unread_count: u32,
    _pending_count: u32,
    _force: bool,
    _zh: bool,
) {
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xml_sanitization_escapes_specials_and_strips_illegal_control_chars() {
        let dirty = "Hello & <World> \"quoted\" 'apos'\x00\x07\x08\x0B\x0C\x1F\nLine2";
        let escaped = sanitize_and_escape_xml(dirty);
        assert_eq!(
            escaped,
            "Hello &amp; &lt;World&gt; &quot;quoted&quot; &apos;apos&apos;\nLine2"
        );
        assert!(!escaped.chars().any(|c| {
            let n = c as u32;
            n < 0x20 && n != 0x09 && n != 0x0A && n != 0x0D
        }));
    }

    #[test]
    fn build_toast_xml_renders_attribution_buttons_and_audio_toggle() {
        let payload = ToastPayload {
            title: "验证码：849201 · GitHub <noreply@github.com>\x00".into(),
            body_lines: vec![
                "Sign in & verify \"account\" 'now'".into(),
                "Second line summary".into(),
                "Third line should be dropped".into(),
            ],
            attribution: Some("腾讯企业邮 · work@example.com".into()),
            sound_enabled: false,
            launch_args: "open-thread:th-1&x=2".into(),
            buttons: vec![
                ToastActionButton {
                    label: "复制验证码".into(),
                    arguments: "copy-otp:849201".into(),
                },
                ToastActionButton {
                    label: "标为已读".into(),
                    arguments: "mark-read:th-1".into(),
                },
            ],
        };

        let xml = build_toast_xml(&payload);
        assert!(xml.contains("template=\"ToastGeneric\""));
        assert!(xml.contains("launch=\"open-thread:th-1&amp;x=2\""));
        assert!(xml.contains("&lt;noreply@github.com&gt;"));
        assert!(xml.contains("Sign in &amp; verify &quot;account&quot; &apos;now&apos;"));
        assert!(xml.contains("Second line summary"));
        assert!(!xml.contains("Third line should be dropped"));
        assert!(xml.contains("<text placement=\"attribution\">腾讯企业邮 · work@example.com</text>"));
        assert!(xml.contains("<action content=\"复制验证码\" arguments=\"copy-otp:849201\" activationType=\"foreground\"/>"));
        assert!(xml.contains("<action content=\"标为已读\" arguments=\"mark-read:th-1\" activationType=\"foreground\"/>"));
        assert!(xml.contains("<audio silent=\"true\"/>"));

        let mut loud = payload;
        loud.sound_enabled = true;
        let xml_loud = build_toast_xml(&loud);
        assert!(!xml_loud.contains("silent=\"true\""));
    }

    #[test]
    fn taskbar_badge_renderer_formats_and_draws_distinct_counts() {
        assert_eq!(format_badge_label(1), "1");
        assert_eq!(format_badge_label(99), "99");
        assert_eq!(format_badge_label(100), "99+");
        assert_eq!(format_badge_label(999), "99+");

        let empty = render_taskbar_badge_bgra(0, false);
        assert_eq!(empty.len(), 32 * 32 * 4);
        assert!(empty.iter().all(|&b| b == 0));

        let b1 = render_taskbar_badge_bgra(1, false);
        let b42 = render_taskbar_badge_bgra(42, false);
        let b99p = render_taskbar_badge_bgra(120, true);
        assert_eq!(b1.len(), 32 * 32 * 4);
        assert_ne!(b1, b42);
        assert_ne!(b42, b99p);
        assert!(b1.chunks_exact(4).any(|px| px[3] == 255));
        assert!(b99p.chunks_exact(4).any(|px| px[3] == 255));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn com_sta_guard_pairs_initialize_and_uninitialize_cleanly() {
        let handle = std::thread::spawn(|| {
            for _ in 0..5 {
                let g1 = ComStaGuard::enter().expect("STA init should succeed");
                assert!(g1.should_uninit);
                // Nested STA init returns S_FALSE and also requires paired CoUninitialize
                let g2 = ComStaGuard::enter().expect("nested STA init should succeed");
                assert!(g2.should_uninit);
                drop(g2);
                drop(g1);
            }
        });
        handle.join().unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn taskbar_overlay_cache_invalidation_clears_last_badge() {
        let cache = LAST_TASKBAR_BADGE.get_or_init(|| std::sync::Mutex::new(None));
        *cache.lock().unwrap() = Some((12345, 3, false));
        invalidate_taskbar_overlay_cache();
        assert_eq!(*cache.lock().unwrap(), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn should_detach_on_dismiss_preserves_timed_out_action_center_toasts() {
        use windows::UI::Notifications::ToastDismissalReason;
        assert!(!should_detach_on_dismiss(Some(
            ToastDismissalReason::TimedOut
        )));
        assert!(!should_detach_on_dismiss(None));
        assert!(should_detach_on_dismiss(Some(
            ToastDismissalReason::UserCanceled
        )));
        assert!(should_detach_on_dismiss(Some(
            ToastDismissalReason::ApplicationHidden
        )));
    }

    #[test]
    fn bounded_toast_queue_prunes_cleaned_entries_and_evicts_oldest_over_cap() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        struct FakeToast {
            id: usize,
            cleaned: Arc<AtomicBool>,
        }

        let mut q = BoundedToastQueue::new(MAX_LIVE_TOASTS);
        let mut flags = Vec::new();
        for i in 0..MAX_LIVE_TOASTS {
            let f = Arc::new(AtomicBool::new(false));
            flags.push(Arc::clone(&f));
            let evicted = q.push_and_evict(
                FakeToast { id: i, cleaned: f },
                |t| !t.cleaned.load(Ordering::Relaxed),
            );
            assert!(evicted.is_empty());
        }

        // Mark entries 1 and 2 as already cleaned (e.g. user clicked or canceled them)
        flags[1].store(true, Ordering::Relaxed);
        flags[2].store(true, Ordering::Relaxed);

        // Pushing 2 new live entries prunes the 2 cleaned ones without evicting live entry 0
        for id in [100, 101] {
            let evicted = q.push_and_evict(
                FakeToast {
                    id,
                    cleaned: Arc::new(AtomicBool::new(false)),
                },
                |t| !t.cleaned.load(Ordering::Relaxed),
            );
            assert!(evicted.is_empty());
        }
        assert_eq!(q.entries.len(), MAX_LIVE_TOASTS);
        assert_eq!(q.entries.front().unwrap().id, 0);

        // Pushing 1 more live entry exceeds 64 -> evicts oldest live entry (id 0)
        let evicted = q.push_and_evict(
            FakeToast {
                id: 102,
                cleaned: Arc::new(AtomicBool::new(false)),
            },
            |t| !t.cleaned.load(Ordering::Relaxed),
        );
        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].id, 0);
        assert_eq!(q.entries.len(), MAX_LIVE_TOASTS);
        assert_eq!(q.entries.front().unwrap().id, 3);
    }

    #[test]
    fn clear_clipboard_if_matches_only_clears_when_unchanged() {
        let mut cleared = false;
        assert!(clear_clipboard_if_matches_with(
            "secret-master-key",
            || Some("secret-master-key".to_string()),
            || cleared = true,
        ));
        assert!(cleared);

        let mut cleared2 = false;
        assert!(!clear_clipboard_if_matches_with(
            "secret-master-key",
            || Some("user-copied-something-else".to_string()),
            || cleared2 = true,
        ));
        assert!(!cleared2);
    }

    #[test]
    fn write_file_atomic_flushes_and_replaces_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let dst = dir.path().join("cfg.json");
        let tmp = dir.path().join("cfg.json.tmp");
        write_file_atomic(&dst, &tmp, b"v1").unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"v1");
        assert!(!tmp.exists());

        write_file_atomic(&dst, &tmp, b"v2-updated").unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"v2-updated");
        assert!(!tmp.exists());
    }

    #[test]
    fn is_path_under_dir_enforces_directory_boundary() {
        assert!(is_path_under_dir(
            Path::new(r"C:\Users\Alice\AppData\Local\DaMail Desktop\standalone\pgsql\bin\postgres.exe"),
            Path::new(r"C:\Users\Alice\AppData\Local\DaMail Desktop")
        ));
        assert!(!is_path_under_dir(
            Path::new(r"C:\Users\Alice\AppData\Local\DaMail Desktop 2\standalone\node\node.exe"),
            Path::new(r"C:\Users\Alice\AppData\Local\DaMail Desktop")
        ));
        assert!(!is_path_under_dir(
            Path::new(r"C:\Program Files\PostgreSQL\17\bin\postgres.exe"),
            Path::new(r"C:\Users\Alice\AppData\Local\DaMail Desktop")
        ));
    }

    #[test]
    fn matches_target_process_restricts_cleanup_by_image_path_not_process_name() {
        let root = Path::new("C:/Users/Alice/AppData/Local/DaMail Desktop");
        // Executables inside the discovered runtime/install root match (any case, either separator style).
        assert!(matches_target_process(
            Path::new("C:/Users/Alice/AppData/Local/DaMail Desktop/standalone/node/node.exe"),
            "node.exe",
            Some(root)
        ));
        assert!(matches_target_process(
            Path::new("C:/Users/Alice/AppData/Local/DaMail Desktop/standalone/pgsql/bin/postgres.exe"),
            "postgres.exe",
            Some(root)
        ));
        assert!(matches_target_process(
            Path::new("c:/users/alice/appdata/local/damail desktop/standalone/node/NODE.EXE"),
            "node.exe",
            Some(root)
        ));
        #[cfg(target_os = "windows")]
        assert!(matches_target_process(
            Path::new(r"\\?\C:\Users\Alice\AppData\Local\DaMail Desktop\standalone\pgsql\bin\postgres.exe"),
            "postgres.exe",
            Some(root)
        ));
        // System / user-wide node.exe or postgres.exe outside the root must never match.
        assert!(!matches_target_process(
            Path::new("C:/Program Files/nodejs/node.exe"),
            "node.exe",
            Some(root)
        ));
        assert!(!matches_target_process(
            Path::new("C:/Program Files/PostgreSQL/17/bin/postgres.exe"),
            "postgres.exe",
            Some(root)
        ));
        // A sibling directory sharing the root prefix must not match.
        assert!(!matches_target_process(
            Path::new("C:/Users/Alice/AppData/Local/DaMail Desktop2/node.exe"),
            "node.exe",
            Some(root)
        ));
        // A different executable name inside the root must not match.
        assert!(!matches_target_process(
            Path::new("C:/Users/Alice/AppData/Local/DaMail Desktop/nodejs.exe"),
            "node.exe",
            Some(root)
        ));
        // Without a root constraint the filename must still match exactly (never postgres.exe as node.exe).
        assert!(matches_target_process(Path::new("C:/Temp/node.exe"), "node.exe", None));
        assert!(!matches_target_process(Path::new("C:/Temp/postgres.exe"), "node.exe", None));
        assert!(!matches_target_process(Path::new("C:/Temp/node.exe"), "", None));
    }

    #[test]
    fn local_timestamp_has_iso_local_date_and_time_format() {
        let ts = local_timestamp_ymd_hms();
        assert_eq!(ts.len(), 19, "expected YYYY-MM-DD HH:MM:SS, got {ts}");
        let bytes = ts.as_bytes();
        assert_eq!(bytes[4], b'-');
        assert_eq!(bytes[7], b'-');
        assert_eq!(bytes[10], b' ');
        assert_eq!(bytes[13], b':');
        assert_eq!(bytes[16], b':');
        let year: u16 = ts[0..4].parse().unwrap();
        let month: u8 = ts[5..7].parse().unwrap();
        let day: u8 = ts[8..10].parse().unwrap();
        let hour: u8 = ts[11..13].parse().unwrap();
        let minute: u8 = ts[14..16].parse().unwrap();
        let second: u8 = ts[17..19].parse().unwrap();
        assert!(year >= 2020);
        assert!((1..=12).contains(&month));
        assert!((1..=31).contains(&day));
        assert!(hour < 24);
        assert!(minute < 60);
        assert!(second < 60);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn is_pid_alive_detects_current_process_and_rejects_zero() {
        assert!(!is_pid_alive(0));
        assert!(is_pid_alive(std::process::id()));
    }
}
