//! The notification area uses a monochrome cutout of the application icon.
use tauri::{image::Image, tray::TrayIcon, AppHandle, Manager};
use windows::{Foundation::TypedEventHandler, UI::ViewManagement::UISettings};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSMICON};

fn cutout(source: &Image<'_>, light_taskbar: bool) -> Image<'static> {
    const TILE_GREEN: u8 = 59;
    const RANGE: u16 = 255 - TILE_GREEN as u16;
    let foreground = if light_taskbar { 25 } else { 255 };
    let mut rgba = source.rgba().to_vec();
    for pixel in rgba.chunks_exact_mut(4) {
        // Green has the most contrast between Pier purple (#773bee) and
        // white. Undo that blend to keep the box's antialiased edges.
        let alpha = if pixel[3] == 255 {
            let green = u16::from(pixel[1].saturating_sub(TILE_GREEN));
            ((green * 255 + RANGE / 2) / RANGE) as u8
        } else {
            0 // rounded corners of the tile
        };
        // CreateIcon applies alpha itself. Premultiplying here darkens the edges.
        let gray = if alpha == 0 { 0 } else { foreground };
        pixel.copy_from_slice(&[gray, gray, gray, alpha]);
    }
    Image::new_owned(rgba, source.width(), source.height())
}

pub(super) fn current(app: &AppHandle) -> Image<'static> {
    // The taskbar and application can have opposite color schemes.
    let light = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .and_then(|key| key.get_u32("SystemUsesLightTheme"))
        .unwrap_or(0)
        != 0;
    let size = unsafe { GetSystemMetrics(SM_CXSMICON) } as u32;
    let small = Image::from_icon_resource(
        tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID,
        size,
        size,
    );
    cutout(
        small
            .as_ref()
            .unwrap_or_else(|_| app.default_window_icon().unwrap()),
        light,
    )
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
        let pixels = [
            119, 59, 238, 255, // purple tile
            255, 255, 255, 255, // box
            187, 157, 246, 255, // half-covered edge
            30, 15, 60, 64, // rounded corner
        ];
        let source = Image::new(&pixels, 4, 1);
        let white = cutout(&source, false);
        let dark = cutout(&source, true);
        assert_eq!(
            white.rgba(),
            &[0, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 128, 0, 0, 0, 0]
        );
        assert_eq!(
            dark.rgba(),
            &[0, 0, 0, 0, 25, 25, 25, 255, 25, 25, 25, 128, 0, 0, 0, 0]
        );
        assert_eq!(source.rgba(), pixels);
    }

    #[test]
    fn brand_icon_keeps_the_box_and_loses_the_tile() {
        let source = tauri::include_image!("icons/32x32.png");
        for light in [false, true] {
            let image = cutout(&source, light);
            let pixels = image.rgba().chunks_exact(4);
            let area = pixels.len();
            let transparent = pixels.clone().filter(|p| p[3] == 0).count();
            let solid = pixels.filter(|p| p[3] == 255).count();
            assert!(transparent > area / 2 && solid > area / 10);
        }
    }
}
