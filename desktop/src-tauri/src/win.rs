//! Windows-specific native helpers: ShellExecuteW external browser launch, atomic file replace,
//! clipboard write, WinRT interactive Toast notifications, and taskbar overlay badge icon.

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
            return Err(format!("无法唤起系统默认浏览器（ShellExecuteW 返回 {:?}）", result.0));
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
        .map_err(|e| format!("原子替换配置文件失败: {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::rename(src, dst).map_err(|e| format!("替换配置文件失败: {e}"))
    }
}

/// Write plain text to the system clipboard.
pub fn copy_to_clipboard(text: &str) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("写入系统剪贴板失败: {e}"))
}

/// Show a Windows WinRT Toast notification with an interactive activation callback.
/// Attempts the application's own AUMID first, falling back to PowerShell's AUMID on portable runs.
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
