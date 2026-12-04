//! The colours of VS Code's Dark Modern theme, which the extension's review page takes from VS Code.

use gpui_kit::{Hsla, rgb, rgba};

fn c(hex: u32) -> Hsla {
    rgb(hex).into()
}

fn a(hex: u32) -> Hsla {
    rgba(hex).into()
}

pub fn editor_bg() -> Hsla {
    c(0x1f1f1f)
}
pub fn side_bg() -> Hsla {
    c(0x181818)
}
pub fn widget_bg() -> Hsla {
    c(0x202020)
}
pub fn border() -> Hsla {
    c(0x313131)
}
pub fn widget_border() -> Hsla {
    c(0x454545)
}
pub fn fg() -> Hsla {
    c(0xcccccc)
}
pub fn muted() -> Hsla {
    c(0x9d9d9d)
}
pub fn line_number() -> Hsla {
    c(0x6e7681)
}
pub fn link() -> Hsla {
    c(0x4daafc)
}
pub fn accent() -> Hsla {
    c(0x0078d4)
}
pub fn button_hover() -> Hsla {
    c(0x026ec1)
}
pub fn secondary_bg() -> Hsla {
    c(0x313131)
}
pub fn badge_bg() -> Hsla {
    c(0x616161)
}
pub fn badge_fg() -> Hsla {
    c(0xf8f8f8)
}
pub fn input_bg() -> Hsla {
    c(0x313131)
}
pub fn input_border() -> Hsla {
    c(0x3c3c3c)
}
pub fn hover_bg() -> Hsla {
    c(0x2a2d2e)
}
pub fn toolbar_hover() -> Hsla {
    a(0x5a5d5e50)
}
pub fn selection_bg() -> Hsla {
    c(0x37373d)
}
pub fn add_mark() -> Hsla {
    c(0x2ea043)
}
pub fn del_mark() -> Hsla {
    c(0xf85149)
}
pub fn mod_mark() -> Hsla {
    c(0x0078d4)
}
pub fn purple() -> Hsla {
    c(0x8957e5)
}
pub fn orange() -> Hsla {
    c(0xd29922)
}
/// `diffEditor.insertedLineBackground`.
pub fn add_line() -> Hsla {
    a(0x9bb95533)
}
/// `diffEditor.removedLineBackground`.
pub fn del_line() -> Hsla {
    a(0xff000033)
}
/// Changed words inside a changed line.
pub fn add_word() -> Hsla {
    a(0x9bb95566)
}
pub fn del_word() -> Hsla {
    a(0xff000066)
}
pub fn blank_side() -> Hsla {
    a(0x80808012)
}
pub fn unchanged_region() -> Hsla {
    a(0x80808014)
}
/// The git decoration colours of the Explorer and the Review panel.
pub fn git_modified() -> Hsla {
    c(0xe2c08d)
}
pub fn git_added() -> Hsla {
    c(0x73c991)
}
pub fn git_deleted() -> Hsla {
    c(0xc74e39)
}

/// The colour of an avatar that has no picture, picked from the login so it stays the same.
pub fn avatar(login: &str) -> Hsla {
    const COLORS: [u32; 6] = [0x0078d4, 0x8957e5, 0x2ea043, 0xbf8700, 0xdb61a2, 0x1a7f8e];
    let h = login.bytes().fold(0usize, |h, b| h.wrapping_mul(31).wrapping_add(b as usize));
    c(COLORS[h % COLORS.len()])
}
