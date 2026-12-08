//! Windows-specific native helpers: ShellExecuteW external browser launch, atomic file replace,
//! clipboard write, Win11 DWM rounded corners, portable HKCU AppUserModelID registration,
//! WebView2 cookie seeding for OAuth popups, WinRT interactive Toast notifications, and taskbar overlay badge.

use std::path::Path;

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
                "无法唤起系统默认浏览器（ShellExecuteW 返回 {:?}）",
                result.0
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = url;
        Err("当前构建仅支持 Windows 外部浏览器唤起".into())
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
        .map_err(|e| format!("原子替换文件失败: {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::rename(src, dst).map_err(|e| format!("替换文件失败: {e}"))
    }
}

/// Write plain text to the system clipboard.
pub fn copy_to_clipboard(text: &str) -> Result<(), String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("写入系统剪贴板失败: {e}"))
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

#[cfg(not(target_os = "windows"))]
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

#[cfg(not(target_os = "windows"))]
pub fn clear_webview_cookies_for_domain(
    _window: &tauri::WebviewWindow,
    _domain: String,
    _cookies: Vec<(String, String)>,
) {
}

/// Show a Windows WinRT Toast notification with an interactive activation callback.
#[cfg(target_os = "windows")]
pub fn show_interactive_toast<F>(
    app_id: &str,
    title: &str,
    body: &str,
    action_button: Option<(&str, &str)>,
    on_activate: F,
) -> Result<(), String>
where
    F: Fn(Option<String>) + Send + Sync + 'static,
{
    use std::sync::Arc;
    use tauri_winrt_notification::{Duration, Toast};

    let handler = Arc::new(on_activate);
    let try_show = |aumid: &str| {
        let cb = Arc::clone(&handler);
        let mut toast = Toast::new(aumid)
            .title(title)
            .text1(body)
            .duration(Duration::Short)
            .on_activated(move |arg| {
                cb(arg);
                Ok(())
            });
        if let Some((label, action_id)) = action_button {
            toast = toast.add_button(label, action_id);
        }
        toast.show()
    };

    if try_show(app_id).is_ok() {
        return Ok(());
    }
    try_show(Toast::POWERSHELL_APP_ID).map_err(|e| format!("发送 Windows 通知失败: {e}"))
}

/// Update the Windows taskbar overlay icon for unread / pending count.
#[cfg(target_os = "windows")]
pub fn set_taskbar_overlay_badge(hwnd_raw: isize, unread_count: u32, pending_count: u32) {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        CreateBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, SelectObject,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{ITaskbarList3, TaskbarList};
    use windows::Win32::UI::WindowsAndMessaging::{CreateIconIndirect, DestroyIcon, HICON, ICONINFO};

    if hwnd_raw == 0 {
        return;
    }

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let Ok(taskbar): windows::core::Result<ITaskbarList3> =
            CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER)
        else {
            return;
        };
        if taskbar.HrInit().is_err() {
            return;
        }
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);

        if unread_count == 0 && pending_count == 0 {
            let _ = taskbar.SetOverlayIcon(hwnd, HICON::default(), &HSTRING::from(""));
            return;
        }

        let (r, g, b): (u8, u8, u8) = if pending_count > 0 {
            (245, 158, 11)
        } else {
            (239, 68, 68)
        };
        let mut pixels = vec![0u8; 16 * 16 * 4];
        for y in 0..16i32 {
            for x in 0..16i32 {
                let dx = (x as f32 + 0.5) - 8.0;
                let dy = (y as f32 + 0.5) - 8.0;
                let dist = (dx * dx + dy * dy).sqrt();
                let idx = ((y * 16 + x) * 4) as usize;
                if dist <= 6.2 {
                    pixels[idx] = b;
                    pixels[idx + 1] = g;
                    pixels[idx + 2] = r;
                    pixels[idx + 3] = 255;
                } else if dist <= 7.6 {
                    pixels[idx] = 255;
                    pixels[idx + 1] = 255;
                    pixels[idx + 2] = 255;
                    pixels[idx + 3] = 255;
                }
            }
        }

        let color_bmp = CreateBitmap(16, 16, 1, 32, Some(pixels.as_ptr() as *const _));
        let mask_bytes = vec![0u8; 16 * 2];
        let mask_bmp = CreateBitmap(16, 16, 1, 1, Some(mask_bytes.as_ptr() as *const _));
        let dc = CreateCompatibleDC(None);
        let _ = SelectObject(dc, color_bmp.into());

        let info = ICONINFO {
            fIcon: true.into(),
            xHotspot: 0,
            yHotspot: 0,
            hbmMask: mask_bmp,
            hbmColor: color_bmp,
        };
        if let Ok(hicon) = CreateIconIndirect(&info) {
            let desc = if pending_count > 0 {
                format!("{pending_count} 封待审批，{unread_count} 封未读")
            } else {
                format!("{unread_count} 封未读邮件")
            };
            let _ = taskbar.SetOverlayIcon(hwnd, hicon, &HSTRING::from(desc));
            let _ = DestroyIcon(hicon);
        }
        let _ = DeleteDC(dc);
        let _ = DeleteObject(color_bmp.into());
        let _ = DeleteObject(mask_bmp.into());
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_taskbar_overlay_badge(_hwnd_raw: isize, _unread_count: u32, _pending_count: u32) {}
