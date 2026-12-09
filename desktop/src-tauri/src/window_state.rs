//! Window bounds persistence and multi-monitor off-screen recovery.

use crate::config::WindowBounds;

pub const DEFAULT_WIDTH: u32 = 1280;
pub const DEFAULT_HEIGHT: u32 = 820;
pub const MIN_WIDTH: u32 = 960;
pub const MIN_HEIGHT: u32 = 640;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl MonitorRect {
    pub fn right(self) -> i32 {
        self.x.saturating_add(self.width as i32)
    }

    pub fn bottom(self) -> i32 {
        self.y.saturating_add(self.height as i32)
    }
}

/// Ensure restored window bounds remain visible on at least one active monitor.
///
/// Protects against disconnected secondary monitors, negative off-screen coordinates,
/// or oversized dimensions after DPI/resolution changes.
pub fn sanitize_window_bounds(saved: &WindowBounds, monitors: &[MonitorRect]) -> WindowBounds {
    let mut width = saved.width.max(MIN_WIDTH);
    let mut height = saved.height.max(MIN_HEIGHT);

    if monitors.is_empty() {
        return WindowBounds {
            x: saved.x.max(0),
            y: saved.y.max(0),
            width,
            height,
            maximized: saved.maximized,
        };
    }

    // Check whether at least a 120x80 title/body region overlaps any active monitor
    let overlapping = monitors.iter().copied().find(|m| {
        let win_right = saved.x.saturating_add(width as i32);
        let win_bottom = saved.y.saturating_add(height as i32);
        let overlap_x = (win_right.min(m.right()) - saved.x.max(m.x)).max(0);
        let overlap_y = (win_bottom.min(m.bottom()) - saved.y.max(m.y)).max(0);
        overlap_x >= 120 && overlap_y >= 80
    });

    if let Some(m) = overlapping {
        width = width.min(m.width.max(MIN_WIDTH));
        height = height.min(m.height.max(MIN_HEIGHT));
        // Keep top-left reachable inside monitor so titlebar is never stuck above top edge
        let max_x = m.right().saturating_sub(120);
        let max_y = m.bottom().saturating_sub(80);
        let x = saved.x.clamp(m.x, max_x.max(m.x));
        let y = saved.y.clamp(m.y, max_y.max(m.y));
        return WindowBounds {
            x,
            y,
            width,
            height,
            maximized: saved.maximized,
        };
    }

    // Saved coordinates are completely off-screen (e.g., secondary monitor unplugged):
    // recenter cleanly on the primary (first) monitor.
    let primary = monitors[0];
    width = width.min(primary.width.max(MIN_WIDTH));
    height = height.min(primary.height.max(MIN_HEIGHT));
    let x = primary.x + ((primary.width as i32 - width as i32) / 2).max(0);
    let y = primary.y + ((primary.height as i32 - height as i32) / 2).max(0);

    WindowBounds {
        x,
        y,
        width,
        height,
        maximized: saved.maximized,
    }
}

/// Decide whether a secondary single-instance activation should reveal/focus the main window (`m-17`).
/// - Always reveals on `mailto:` URIs so user sees the compose draft.
/// - Does NOT forcefully pop up a hidden window when invoked with `--minimized` or `--autostart`
///   under `start_minimized = true`.
/// - Otherwise reveals the window when hidden, minimized, or explicitly re-launched by the user.
pub fn should_reveal_on_second_instance(
    minimized_arg: bool,
    autostart_arg: bool,
    start_minimized_pref: bool,
    has_mailto: bool,
) -> bool {
    if has_mailto {
        return true;
    }
    if minimized_arg || (autostart_arg && start_minimized_pref) {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_valid_position_on_secondary_monitor() {
        let monitors = vec![
            MonitorRect { x: 0, y: 0, width: 1920, height: 1080 },
            MonitorRect { x: 1920, y: 0, width: 2560, height: 1440 },
        ];
        let saved = WindowBounds {
            x: 2100,
            y: 120,
            width: 1400,
            height: 900,
            maximized: false,
        };
        assert_eq!(sanitize_window_bounds(&saved, &monitors), saved);
    }

    #[test]
    fn recovers_window_when_secondary_monitor_disconnected() {
        let monitors = vec![MonitorRect { x: 0, y: 0, width: 1920, height: 1080 }];
        let offscreen = WindowBounds {
            x: 2400,
            y: 200,
            width: 1280,
            height: 820,
            maximized: false,
        };
        let recovered = sanitize_window_bounds(&offscreen, &monitors);
        assert_eq!(recovered.x, 320);
        assert_eq!(recovered.y, 130);
        assert_eq!(recovered.width, 1280);
        assert_eq!(recovered.height, 820);
    }

    #[test]
    fn clamps_minimized_windows_negative_sentinel_coords_and_tiny_sizes() {
        let monitors = vec![MonitorRect { x: 0, y: 0, width: 1366, height: 768 }];
        let bogus = WindowBounds {
            x: -32000,
            y: -32000,
            width: 200,
            height: 100,
            maximized: true,
        };
        let recovered = sanitize_window_bounds(&bogus, &monitors);
        assert!(recovered.x >= 0 && recovered.y >= 0);
        assert_eq!(recovered.width, MIN_WIDTH);
        assert_eq!(recovered.height, MIN_HEIGHT);
        assert!(recovered.maximized);
    }

    #[test]
    fn single_instance_reveal_respects_minimized_and_autostart_preferences() {
        assert!(should_reveal_on_second_instance(false, false, true, false));
        assert!(!should_reveal_on_second_instance(true, false, false, false));
        assert!(!should_reveal_on_second_instance(false, true, true, false));
        assert!(should_reveal_on_second_instance(false, true, false, false));
        // mailto always reveals even if minimized flag was present
        assert!(should_reveal_on_second_instance(true, false, true, true));
    }
}
