//! The notification area uses a monochrome cutout of the application icon.
use tauri::{image::Image, tray::TrayIcon, AppHandle, Manager};
use windows::{Foundation::TypedEventHandler, UI::ViewManagement::UISettings};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSMICON};

fn coverage(pixel: &[u8]) -> u32 {
    // Undo the blend between Pier purple (#773bee) and white using the
    // channel with the most contrast. Ignore the tile's rounded corners.
    const TILE_GREEN: u8 = 59;
    const RANGE: u32 = 255 - TILE_GREEN as u32;
    if pixel[3] != 255 {
        return 0;
    }
    let green = u32::from(pixel[1].saturating_sub(TILE_GREEN));
    (green * 255 + RANGE / 2) / RANGE
}

fn tray_pixel(alpha: u8, light: bool) -> [u8; 4] {
    // CreateIcon applies alpha itself. Premultiplying here darkens the edges.
    let foreground = if light { 25 } else { 255 };
    let gray = if alpha == 0 { 0 } else { foreground };
    [gray, gray, gray, alpha]
}

fn fit_to_tray(source: &Image<'_>, size: u32, light: bool) -> Image<'static> {
    let width = source.width() as usize;
    let side = size as usize;
    // The open box spans the middle 3/4 of the square. Crop equally on both
    // axes and average coverage over each output pixel to keep thin edges.
    let inset = width / 8;
    let edge = |i: usize| inset + (i * (width - 2 * inset) + side / 2) / side;
    let samples = |i| edge(i)..edge(i + 1).max(edge(i) + 1);
    let mut rgba = Vec::with_capacity(side * side * 4);
    for y in 0..side {
        for x in 0..side {
            let mut sum = 0;
            let mut count = 0;
            for row in samples(y) {
                for col in samples(x) {
                    let offset = (row * width + col) * 4;
                    sum += coverage(&source.rgba()[offset..offset + 4]);
                    count += 1;
                }
            }
            let alpha = ((sum + count / 2) / count) as u8;
            rgba.extend_from_slice(&tray_pixel(alpha, light));
        }
    }
    Image::new_owned(rgba, size, size)
}

pub(super) fn current(app: &AppHandle) -> Image<'static> {
    // The taskbar and application can have opposite color schemes.
    let light = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .and_then(|key| key.get_u32("SystemUsesLightTheme"))
        .unwrap_or(0)
        != 0;
    let size = unsafe { GetSystemMetrics(SM_CXSMICON) };
    let size = if size > 0 { size as u32 } else { 16 };
    // Use an exact ICO frame. Requesting an intermediate size from Windows
    // can lose the alpha channel before we extract the box.
    let frame = Image::from_icon_resource(
        tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID,
        256,
        256,
    );
    let source = frame
        .as_ref()
        .unwrap_or_else(|_| app.default_window_icon().unwrap());
    fit_to_tray(source, size, light)
}

// The main window is destroyed on close. Keep listening while only the tray
// is alive, without a polling timer or a hidden WebView.
struct TaskbarColors(UISettings, i64);

impl Drop for TaskbarColors {
    fn drop(&mut self) {
        let _ = self.0.RemoveColorValuesChanged(self.1);
    }
}

pub(super) fn follow_taskbar(tray: TrayIcon) {
    let Ok(settings) = UISettings::new() else {
        return;
    };
    let app = tray.app_handle().clone();
    let handler = TypedEventHandler::<UISettings, windows_core::IInspectable>::new(move |_, _| {
        let _ = tray.set_icon(Some(current(tray.app_handle())));
        Ok(())
    });
    if let Ok(token) = settings.ColorValuesChanged(&handler) {
        app.manage(TaskbarColors(settings, token));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_edge_coverage_on_light_and_dark_taskbars() {
        assert_eq!(coverage(&[119, 59, 238, 255]), 0);
        assert_eq!(coverage(&[255; 4]), 255);
        assert_eq!(coverage(&[30, 15, 60, 64]), 0);
        let edge = coverage(&[187, 157, 246, 255]) as u8;
        assert_eq!(tray_pixel(edge, false), [255, 255, 255, 128]);
        assert_eq!(tray_pixel(edge, true), [25, 25, 25, 128]);
    }

    #[test]
    fn tray_box_fills_the_width_without_clipping_its_lids() {
        let source = tauri::include_image!("icons/128x128@2x.png");
        for size in [16, 20, 24, 28, 32, 36, 40, 48] {
            for light in [false, true] {
                let image = fit_to_tray(&source, size, light);
                assert_eq!((image.width(), image.height()), (size, size));
                let rows = image.rgba().chunks_exact(size as usize * 4);
                let mut left = 0;
                let mut right = 0;
                let mut height = 0;
                for row in rows {
                    left += usize::from(row[3] > 0);
                    right += usize::from(row[row.len() - 1] > 0);
                    height += u32::from(row.chunks_exact(4).any(|p| p[3] > 0));
                }
                assert!((1..=3).contains(&left) && (1..=3).contains(&right));
                let expected = (size * 140).div_ceil(192);
                assert!(
                    height.abs_diff(expected) <= 1,
                    "{size}px tray: height={height}"
                );
                let pixels = image.rgba().chunks_exact(4);
                let area = pixels.len();
                let solid = pixels
                    .clone()
                    .filter(|p| *p == tray_pixel(255, light))
                    .count();
                let clear = pixels.filter(|p| *p == [0; 4]).count();
                assert!(clear > area / 2 && solid > area / 10);
            }
        }
    }
}
