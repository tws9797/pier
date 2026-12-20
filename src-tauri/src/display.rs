//! Tauri window defaults are logical pixels. Windows monitor origins, taskbar
//! exclusions and outer window bounds are all in physical desktop coordinates.
use tauri::{AppHandle, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent};
use tokio::sync::watch;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl Bounds {
    fn work(monitor: &Monitor) -> Self {
        let area = monitor.work_area();
        Self::new(area.position, area.size)
    }

    fn new(pos: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> Self {
        Self {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        }
    }

    fn centered(self, logical: (f64, f64), scale: f64) -> Self {
        let width = ((logical.0 * scale).round() as u32).min(self.width);
        let height = ((logical.1 * scale).round() as u32).min(self.height);
        Self {
            x: self.x + ((self.width - width) / 2) as i32,
            y: self.y + ((self.height - height) / 2) as i32,
            width,
            height,
        }
    }

    // A strip of the title bar must remain reachable even on a desktop with
    // gaps. The bounding box of the entire virtual desktop isn't sufficient.
    fn has_title(self, window: Self) -> bool {
        let left = self.x.max(window.x);
        let right = (self.x + self.width as i32).min(window.x + window.width as i32);
        window.y >= self.y && window.y + 24 <= self.y + self.height as i32 && right - left >= 96
    }

    fn recover(self, window: Self, changed: bool, title_visible: bool) -> Option<Self> {
        let oversized = window.width > self.width || window.height > self.height;
        if self.width == 0 || self.height == 0 || (title_visible && !(changed && oversized)) {
            return None;
        }
        let width = window.width.min(self.width);
        let height = window.height.min(self.height);
        Some(Self {
            x: window.x.clamp(self.x, self.x + (self.width - width) as i32),
            y: window
                .y
                .clamp(self.y, self.y + (self.height - height) as i32),
            width,
            height,
        })
    }
}

fn place(window: &WebviewWindow, bounds: Bounds) -> tauri::Result<()> {
    window.set_position(PhysicalPosition::new(bounds.x, bounds.y))?;
    // Even a frameless window can have an invisible resize border on Windows.
    let outer = window.outer_size()?;
    let inner = window.inner_size()?;
    if (outer.width, outer.height) != (bounds.width, bounds.height) {
        window.set_size(PhysicalSize::new(
            bounds
                .width
                .saturating_sub(outer.width.saturating_sub(inner.width)),
            bounds
                .height
                .saturating_sub(outer.height.saturating_sub(inner.height)),
        ))?;
    }
    Ok(())
}

fn recover(window: &WebviewWindow, previous: &mut Option<(Bounds, f64)>) -> tauri::Result<()> {
    if window.is_minimized()? || window.is_maximized()? || window.is_fullscreen()? {
        return Ok(());
    }
    let Some(monitor) = window.current_monitor()? else {
        return Ok(());
    };
    let work = Bounds::work(&monitor);
    let screen = (work, monitor.scale_factor());
    let changed = previous.replace(screen) != Some(screen);
    let rect = Bounds::new(window.outer_position()?, window.outer_size()?);
    let reachable = work.has_title(rect)
        || window
            .available_monitors()?
            .iter()
            .any(|m| Bounds::work(m).has_title(rect));
    if let Some(target) = work.recover(rect, changed, reachable) {
        place(window, target)?;
    }
    Ok(())
}

pub fn prepare(app: &AppHandle, window: &WebviewWindow, logical: (f64, f64)) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let mut previous = monitor
        .as_ref()
        .map(|m| (Bounds::work(m), m.scale_factor()));
    if let Some(m) = monitor {
        let work = Bounds::work(&m);
        if work.width > 0 && work.height > 0 {
            // The configured defaults describe the client area. Preserve it
            // where it fits and only constrain the outer frame at the edges.
            let mut desired = logical;
            if let (Ok(outer), Ok(inner), Ok(scale)) = (
                window.outer_size(),
                window.inner_size(),
                window.scale_factor(),
            ) {
                desired.0 += outer.width.saturating_sub(inner.width) as f64 / scale;
                desired.1 += outer.height.saturating_sub(inner.height) as f64 / scale;
            }
            let _ = place(window, work.centered(desired, m.scale_factor()));
        }
    }

    // Let Windows finish its own per-monitor DPI resize. Coalesce the burst of
    // moves during a drag, without polling monitors while the window is idle.
    let (tx, mut rx) = watch::channel(false);
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = tx.send(true);
        } else if matches!(
            event,
            WindowEvent::Moved(_)
                | WindowEvent::ScaleFactorChanged { .. }
                | WindowEvent::Focused(true)
                | WindowEvent::Resized(_)
        ) {
            let _ = tx.send(false);
        }
    });
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        while rx.changed().await.is_ok() && !*rx.borrow_and_update() {
            tokio::time::sleep(std::time::Duration::from_millis(220)).await;
            if matches!(rx.has_changed(), Ok(false)) {
                let _ = recover(&window, &mut previous);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: u32, height: u32) -> Bounds {
        Bounds {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn center_uses_target_scale_and_preserves_physical_origins_and_taskbars() {
        let left = rect(-2560, -360, 2560, 1392);
        assert_eq!(
            left.centered((1080., 700.), 1.5),
            rect(-2090, -189, 1620, 1050)
        );
        let above = rect(48, -1080, 1872, 1040);
        assert_eq!(
            above.centered((1080., 700.), 1.25),
            rect(309, -998, 1350, 875)
        );
        let small = rect(1920, 48, 1366, 720);
        assert_eq!(small.centered((1080., 700.), 2.), small);
    }

    #[test]
    fn mixed_dpi_windows_fit_the_new_work_area_without_affecting_normal_moves() {
        let right = rect(1920, 0, 1920, 1000);
        let scaled = rect(2100, 100, 2160, 1400);
        assert_eq!(right.recover(scaled, true, true), Some(right));
        let spanning = rect(1400, 50, 1080, 700);
        assert!(right.has_title(spanning));
        assert_eq!(right.recover(spanning, true, true), None);
        assert_eq!(right.recover(scaled, false, true), None);
    }

    #[test]
    fn detached_screen_and_gaps_do_not_strand_the_title_bar() {
        let primary = rect(0, 0, 1920, 1040);
        let left = rect(-1280, -500, 1280, 680);
        let removed = rect(-1200, -380, 980, 620);
        assert!(left.has_title(removed));
        assert!(!primary.has_title(removed));
        assert_eq!(
            primary.recover(removed, true, false),
            Some(rect(0, 0, 980, 620))
        );
        let gap = rect(-1000, 220, 900, 580);
        assert!(![primary, left].iter().any(|m| m.has_title(gap)));
        assert_eq!(
            left.recover(gap, false, false),
            Some(rect(-1000, -400, 900, 580))
        );
        assert_eq!(rect(0, 0, 0, 0).recover(gap, true, false), None);
    }
}
