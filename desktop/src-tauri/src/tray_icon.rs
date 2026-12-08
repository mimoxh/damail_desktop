//! Dynamic tray icon badge renderer (normal / unread dot / pending approval dot).

use std::sync::OnceLock;

use tauri::image::Image;

const BASE_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayBadgeState {
    Normal,
    Unread,
    PendingApproval,
}

struct DecodedIcon {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

fn base_icon() -> &'static DecodedIcon {
    static BASE: OnceLock<DecodedIcon> = OnceLock::new();
    BASE.get_or_init(|| {
        let decoder = png::Decoder::new(BASE_ICON_PNG);
        let mut reader = decoder.read_info().expect("embedded 32x32.png must decode");
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).expect("embedded png frame");
        let bytes = &buf[..info.buffer_size()];
        let rgba = match info.color_type {
            png::ColorType::Rgba => bytes.to_vec(),
            png::ColorType::Rgb => {
                let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
                for chunk in bytes.chunks_exact(3) {
                    out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
                }
                out
            }
            _ => vec![0u8; (info.width * info.height * 4) as usize],
        };
        DecodedIcon {
            width: info.width,
            height: info.height,
            rgba,
        }
    })
}

/// Composite a crisp notification dot onto the top-right corner of the base 32x32 RGBA icon.
pub fn render_tray_rgba(state: TrayBadgeState) -> (u32, u32, Vec<u8>) {
    let base = base_icon();
    let mut rgba = base.rgba.clone();

    let dot_color = match state {
        TrayBadgeState::Normal => return (base.width, base.height, rgba),
        TrayBadgeState::Unread => [239u8, 68, 68],          // Crisp red dot
        TrayBadgeState::PendingApproval => [245u8, 158, 11], // High-visibility amber dot
    };

    let w = base.width as f32;
    let cx = w - 7.5;
    let cy = 7.5f32;
    let outer_r = 6.5f32;
    let inner_r = 4.6f32;

    for y in 0..base.height {
        for x in 0..base.width {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist <= outer_r {
                let idx = ((y * base.width + x) * 4) as usize;
                if dist <= inner_r {
                    rgba[idx] = dot_color[0];
                    rgba[idx + 1] = dot_color[1];
                    rgba[idx + 2] = dot_color[2];
                    rgba[idx + 3] = 255;
                } else {
                    // White halo ring for legibility on both light & dark Windows taskbars
                    rgba[idx] = 255;
                    rgba[idx + 1] = 255;
                    rgba[idx + 2] = 255;
                    rgba[idx + 3] = 255;
                }
            }
        }
    }

    (base.width, base.height, rgba)
}

pub fn build_tray_image(state: TrayBadgeState) -> Image<'static> {
    let (width, height, rgba) = render_tray_rgba(state);
    Image::new_owned(rgba, width, height)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_distinct_badge_pixels_for_unread_and_pending() {
        let (w1, h1, normal) = render_tray_rgba(TrayBadgeState::Normal);
        let (w2, h2, unread) = render_tray_rgba(TrayBadgeState::Unread);
        let (w3, h3, pending) = render_tray_rgba(TrayBadgeState::PendingApproval);

        assert_eq!((w1, h1), (32, 32));
        assert_eq!((w2, h2), (32, 32));
        assert_eq!((w3, h3), (32, 32));
        assert_ne!(normal, unread);
        assert_ne!(unread, pending);
    }
}
