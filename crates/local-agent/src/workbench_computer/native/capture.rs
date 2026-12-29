// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::{guard::Target, *};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat, RgbImage};
use std::io::Cursor;
use windows::Win32::{
    Graphics::Gdi::*,
    Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow},
};

const FAILED: &str = "COMPUTER_CAPTURE_FAILED";

/// A memory-only DIB. PrintWindow asks the approved application to render its
/// own window. Never copy desktop pixels or capture a neighboring window.
pub(super) fn frame(target: &Target) -> Result<RgbImage, String> {
    let [left, top, right, bottom] = target.rect;
    let width = right.checked_sub(left).ok_or(FAILED)?;
    let height = bottom.checked_sub(top).ok_or(FAILED)?;
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or(FAILED)?;
    if pixels == 0 || pixels > 64 * 1024 * 1024 {
        return Err("COMPUTER_CAPTURE_TOO_LARGE".into());
    }
    target.verify()?;
    let rgb = unsafe {
        let dc = CreateCompatibleDC(None);
        if dc.is_invalid() {
            return Err(FAILED.into());
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(bitmap) => bitmap,
            Err(_) => {
                let _ = DeleteDC(dc);
                return Err(FAILED.into());
            }
        };
        let old = SelectObject(dc, HGDIOBJ(bitmap.0));
        let mut bytes = Vec::new();
        if !old.is_invalid()
            && !bits.is_null()
            && PrintWindow(target.hwnd(), dc, PRINT_WINDOW_FLAGS(2)).as_bool()
        {
            let _ = GdiFlush();
            // Top-down 32-bit DIBs have exactly width*4 bytes per row.
            let source = std::slice::from_raw_parts(bits.cast::<u8>(), pixels * 4);
            bytes.reserve(pixels * 3);
            for pixel in source.chunks_exact(4) {
                bytes.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
            }
        }
        if !old.is_invalid() {
            let _ = SelectObject(dc, old);
        }
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(dc);
        bytes
    };
    target.verify()?;
    let rgb = RgbImage::from_raw(width as u32, height as u32, rgb).ok_or(FAILED)?;
    let image = DynamicImage::ImageRgb8(rgb);
    let preview = if width > 1920 || height > 1440 {
        image.thumbnail(1920, 1440)
    } else {
        image
    };
    Ok(preview.into_rgb8())
}

pub(super) fn encode(preview: &RgbImage, target: &Target) -> Reply {
    let width = target.rect[2] - target.rect[0];
    let height = target.rect[3] - target.rect[1];
    let mut png = Cursor::new(Vec::new());
    preview
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|_| FAILED)?;
    if png.get_ref().len() > 8 * 1024 * 1024 {
        return Err("COMPUTER_CAPTURE_TOO_LARGE".into());
    }
    Ok(
        json!({"mime":"image/png","width":preview.width(),"height":preview.height(),
        "pixelWidth":width,"pixelHeight":height,"data":STANDARD.encode(png.into_inner())}),
    )
}
