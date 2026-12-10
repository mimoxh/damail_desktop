//! Local timezone helpers for accurate quiet-hours and log timestamps across Unix platforms.

use std::time::{SystemTime, UNIX_EPOCH};

/// Return the current local wall-clock `(year, month, day, hour, minute, second)`.
/// Uses `libc::localtime_r` on all Unix platforms (macOS, iOS, Android, Linux).
pub fn local_timestamp_ymd_hms() -> (i32, u32, u32, u32, u32, u32) {
    #[cfg(unix)]
    {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as libc::time_t)
            .unwrap_or(0);
        let mut tm = unsafe { std::mem::zeroed::<libc::tm>() };
        let ok = unsafe { !libc::localtime_r(&secs, &mut tm).is_null() };
        if ok {
            return (
                tm.tm_year + 1900,
                (tm.tm_mon + 1).clamp(1, 12) as u32,
                tm.tm_mday.clamp(1, 31) as u32,
                tm.tm_hour.clamp(0, 23) as u32,
                tm.tm_min.clamp(0, 59) as u32,
                tm.tm_sec.clamp(0, 59) as u32,
            );
        }
    }
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let h = ((secs / 3600) % 24) as u32;
    let m = ((secs / 60) % 60) as u32;
    let s = (secs % 60) as u32;
    (1970, 1, 1, h, m, s)
}

/// Return local minutes since midnight (`0..1440`) for quiet-hours evaluation.
pub fn local_minute_of_day() -> u16 {
    let (_, _, _, h, m, _) = local_timestamp_ymd_hms();
    ((h.min(23) * 60) + m.min(59)) as u16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_time_returns_valid_ranges() {
        let (y, mo, d, h, m, s) = local_timestamp_ymd_hms();
        #[cfg(unix)]
        assert!(y >= 2024, "expected real local year on unix, got {y}");
        let _ = y;
        assert!((1..=12).contains(&mo));
        assert!((1..=31).contains(&d));
        assert!(h < 24);
        assert!(m < 60);
        assert!(s < 60);
        assert!(local_minute_of_day() < 1440);
    }
}
