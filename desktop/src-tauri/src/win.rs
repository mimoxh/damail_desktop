//! Windows-specific native helpers: safe default browser launch, clipboard write,
//! and taskbar overlay badge icon (`ITaskbarList3::SetOverlayIcon`).

use crate::url_guard::validate_external_http_url;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Open an `http://` or `https://` URL in the OS default browser safely.
/// Uses `rundll32.exe url.dll,FileProtocolHandler` on Windows to avoid cmd.exe shell metacharacters.
pub fn open_external_browser(raw_url: &str) -> Result<(), String> {
    let url = validate_external_http_url(raw_url)?;
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法打开系统默认浏览器: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = url;
        Err("当前构建仅支持 Windows 外部浏览器唤起".into())
    }
}

/// Write plain text to the system clipboard.
pub fn copy_to_clipboard(text: &str) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("写入系统剪贴板失败: {e}"))
}

/// Update the Windows taskbar overlay icon for unread / pending count.
/// Uses `ITaskbarList3::SetOverlayIcon` with a dynamically generated 16x16 HICON badge.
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

        // Build a 16x16 BGRA badge circle: amber when AI Agent pending approvals exist, red for unread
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

/// Check whether command-line arguments request starting silently in the tray.
pub fn has_minimized_flag<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|a| a.as_ref() == "--minimized")
}

/// Extract optional `--server <url>` or `--server=<url>` CLI override (used for automation & testing).
pub fn extract_server_override<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let s = arg.as_ref();
        if let Some(rest) = s.strip_prefix("--server=") {
            if !rest.trim().is_empty() {
                return Some(rest.to_string());
            }
        } else if s == "--server" {
            if let Some(next) = iter.next() {
                if !next.as_ref().trim().is_empty() {
                    return Some(next.as_ref().to_string());
                }
            }
        }
    }
    None
}
