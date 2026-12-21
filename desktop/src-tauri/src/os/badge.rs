//! The number of waiting approvals on the app icon (Settings > Desktop, on by default: it changes nothing outside
//! the app). The chat page counts them (`GET /api/approvals`, contract section 26) and reports the number through
//! `__native/os/badge?count=`.
//!
//! - macOS: the dock icon's badge.
//! - Linux: the launcher count where the desktop supports it (Unity launcher API: Ubuntu Dock, KDE, Dash to Dock).
//! - Windows: an overlay icon on the taskbar button, a small dot with the number (9+ past nine).
use std::sync::atomic::{AtomicU32, Ordering};

use tauri::{AppHandle, Manager};

static LAST: AtomicU32 = AtomicU32::new(0);

pub fn set(app: &AppHandle, count: u32) {
    if !super::read(app).badge {
        return;
    }
    if LAST.swap(count, Ordering::SeqCst) == count {
        return;
    }
    apply(app, count);
}

pub fn clear(app: &AppHandle) {
    LAST.store(0, Ordering::SeqCst);
    apply(app, 0);
}

fn apply(app: &AppHandle, count: u32) {
    let Some(main) = app.get_webview_window("main") else { return };
    #[cfg(not(windows))]
    {
        let _ = main.set_badge_count(if count == 0 { None } else { Some(count as i64) });
    }
    #[cfg(windows)]
    {
        let icon = (count > 0).then(|| tauri::image::Image::new_owned(overlay_rgba(count), SIZE, SIZE));
        let _ = main.set_overlay_icon(icon);
    }
}

/// Overlay icon size (Windows draws it at 16 x 16 on the taskbar button).
pub const SIZE: u32 = 16;

/// 3 x 5 digits, one row per byte (bit 2 is the left column).
const DIGITS: [[u8; 5]; 10] = [
    [0b111, 0b101, 0b101, 0b101, 0b111],
    [0b010, 0b110, 0b010, 0b010, 0b111],
    [0b111, 0b001, 0b111, 0b100, 0b111],
    [0b111, 0b001, 0b111, 0b001, 0b111],
    [0b101, 0b101, 0b111, 0b001, 0b001],
    [0b111, 0b100, 0b111, 0b001, 0b111],
    [0b111, 0b100, 0b111, 0b101, 0b111],
    [0b111, 0b001, 0b010, 0b010, 0b010],
    [0b111, 0b101, 0b111, 0b101, 0b111],
    [0b111, 0b101, 0b111, 0b001, 0b111],
];
const PLUS: [u8; 5] = [0b000, 0b010, 0b111, 0b010, 0b000];

/// RGBA pixels of the overlay: a filled circle in Teknik's teal with the count in white (`9+` past nine).
pub fn overlay_rgba(count: u32) -> Vec<u8> {
    let n = SIZE as i32;
    let mut px = vec![0u8; (SIZE * SIZE * 4) as usize];
    let put = |px: &mut Vec<u8>, x: i32, y: i32, c: [u8; 4]| {
        if (0..n).contains(&x) && (0..n).contains(&y) {
            let i = ((y * n + x) * 4) as usize;
            px[i..i + 4].copy_from_slice(&c);
        }
    };
    let teal = [0x0f, 0x76, 0x6e, 0xff];
    let white = [0xff, 0xff, 0xff, 0xff];
    let c = (n as f32 - 1.0) / 2.0;
    for y in 0..n {
        for x in 0..n {
            let (dx, dy) = (x as f32 - c, y as f32 - c);
            if dx * dx + dy * dy <= (c + 0.5) * (c + 0.5) {
                put(&mut px, x, y, teal);
            }
        }
    }
    let glyphs: Vec<[u8; 5]> = if count > 9 { vec![DIGITS[9], PLUS] } else { vec![DIGITS[count as usize]] };
    // Each glyph is drawn 2x tall (3 wide, 10 tall), one pixel apart.
    let width = glyphs.len() as i32 * 4 - 1;
    let x0 = (n - width) / 2;
    let y0 = (n - 10) / 2;
    for (g, glyph) in glyphs.iter().enumerate() {
        for (row, bits) in glyph.iter().enumerate() {
            let bits: u8 = *bits;
            for col in 0..3i32 {
                if (bits >> (2 - col)) & 1 == 1 {
                    let x = x0 + g as i32 * 4 + col;
                    put(&mut px, x, y0 + row as i32 * 2, white);
                    put(&mut px, x, y0 + row as i32 * 2 + 1, white);
                }
            }
        }
    }
    px
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(px: &[u8], x: u32, y: u32) -> [u8; 4] {
        let i = ((y * SIZE + x) * 4) as usize;
        [px[i], px[i + 1], px[i + 2], px[i + 3]]
    }

    #[test]
    fn overlay_is_a_dot_with_the_count() {
        let one = overlay_rgba(1);
        assert_eq!(one.len(), (SIZE * SIZE * 4) as usize);
        assert_eq!(at(&one, 0, 0)[3], 0, "corners stay clear");
        assert_eq!(at(&one, 2, 8), [0x0f, 0x76, 0x6e, 0xff], "teal dot");
        let whites = |p: &[u8]| p.chunks(4).filter(|c| c.iter().all(|b| *b == 0xff)).count();
        assert!(whites(&one) > 8, "the digit is drawn");
        assert_ne!(overlay_rgba(1), overlay_rgba(7));
        assert_eq!(overlay_rgba(12), overlay_rgba(99), "9+ past nine");
        assert_ne!(overlay_rgba(9), overlay_rgba(10));
    }
}
