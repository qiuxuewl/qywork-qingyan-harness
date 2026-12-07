//! 主窗口的位置、大小与最大化状态：隐藏到托盘与退出时写入本机数据目录，下次创建主窗口时恢复。
//!
//! 位置与大小以物理像素记录，取自窗口未最大化、未最小化时的值；最大化只记录标记，
//! 还原后窗口回到记录的位置。记录的位置不在任何显示器上时不恢复，窗口按默认大小居中。

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Window};

const FILE: &str = "window-state.json";

/// 低于该尺寸的记录视为无效：文件被改写或记录于异常状态时不采用。
const MIN_WIDTH: u32 = 400;
const MIN_HEIGHT: u32 = 300;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Placement {
    /// 外框左上角。
    x: i32,
    y: i32,
    /// 内容区尺寸。
    width: u32,
    height: u32,
    maximized: bool,
}

/// 创建主窗口时使用的位置与尺寸，逻辑像素。
pub struct Restored {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

/// 显示器的范围与缩放系数。
struct Screen {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
}

static CURRENT: Mutex<Option<Placement>> = Mutex::new(None);

fn file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join(FILE))
}

/// 窗口顶边中点所在的显示器的缩放系数。顶边是拖动窗口的位置，它不在任何显示器上时窗口无法被拖回，返回 `None`。
fn scale_at(p: &Placement, screens: &[Screen]) -> Option<f64> {
    let x = i64::from(p.x) + i64::from(p.width) / 2;
    let y = i64::from(p.y) + 16;
    screens
        .iter()
        .find(|s| {
            x >= i64::from(s.x)
                && x < i64::from(s.x) + i64::from(s.width)
                && y >= i64::from(s.y)
                && y < i64::from(s.y) + i64::from(s.height)
        })
        .map(|s| s.scale)
}

/// 读取上次的记录并换算为创建窗口所用的逻辑像素；没有记录、记录无效或位置已不在任何显示器上时为 `None`。
pub fn restore(app: &AppHandle) -> Option<Restored> {
    let text = std::fs::read_to_string(file(app)?).ok()?;
    let placement: Placement = serde_json::from_str(&text).ok()?;
    if placement.width < MIN_WIDTH || placement.height < MIN_HEIGHT {
        return None;
    }
    let screens: Vec<Screen> = app
        .available_monitors()
        .ok()?
        .iter()
        .map(|m| Screen {
            x: m.position().x,
            y: m.position().y,
            width: m.size().width,
            height: m.size().height,
            scale: m.scale_factor(),
        })
        .collect();
    let scale = scale_at(&placement, &screens)?;
    *CURRENT.lock() = Some(placement);
    Some(Restored {
        x: f64::from(placement.x) / scale,
        y: f64::from(placement.y) / scale,
        width: f64::from(placement.width) / scale,
        height: f64::from(placement.height) / scale,
        maximized: placement.maximized,
    })
}

/// 窗口状态变化后的记录。最小化时不变；最大化时只置标记，位置与大小保留未最大化时的值。
fn next(
    current: Option<Placement>,
    maximized: bool,
    minimized: bool,
    bounds: Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>,
) -> Option<Placement> {
    if minimized {
        return current;
    }
    if maximized {
        return current.map(|p| Placement {
            maximized: true,
            ..p
        });
    }
    let Some((position, size)) = bounds else {
        return current;
    };
    Some(Placement {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        maximized: false,
    })
}

/// 主窗口创建之后调用一次。创建参数按逻辑像素给出，换算后的结果与记录不一致时按记录的物理像素重设；
/// 随后记录当前状态，使首次启动后直接最大化也有可还原的位置。
pub fn settle(window: &Window) {
    let saved = *CURRENT.lock();
    if let Some(p) = saved.filter(|p| !p.maximized) {
        let position = PhysicalPosition::new(p.x, p.y);
        if window.outer_position().ok() != Some(position) {
            let _ = window.set_position(position);
        }
        let size = PhysicalSize::new(p.width, p.height);
        if window.inner_size().ok() != Some(size) {
            let _ = window.set_size(size);
        }
    }
    track(window);
}

/// 主窗口移动或改变大小时调用，更新内存中的记录。
pub fn track(window: &Window) {
    let bounds = window.outer_position().ok().zip(window.inner_size().ok());
    let mut current = CURRENT.lock();
    *current = next(
        *current,
        window.is_maximized().unwrap_or(false),
        window.is_minimized().unwrap_or(false),
        bounds,
    );
}

/// 把内存中的记录写入文件。写入失败只记入日志：下次启动按默认大小居中。
pub fn save(app: &AppHandle) {
    let Some(placement) = *CURRENT.lock() else {
        return;
    };
    let Some(path) = file(app) else {
        return;
    };
    let written = serde_json::to_string(&placement)
        .map_err(|e| e.to_string())
        .and_then(|text| std::fs::write(&path, text).map_err(|e| e.to_string()));
    if let Err(e) = written {
        log::warn!("主窗口的位置与大小未写入 {}：{e}", path.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NORMAL: Placement = Placement {
        x: 100,
        y: 80,
        width: 1400,
        height: 900,
        maximized: false,
    };

    fn screen(x: i32, scale: f64) -> Screen {
        Screen {
            x,
            y: 0,
            width: 1920,
            height: 1080,
            scale,
        }
    }

    #[test]
    fn 顶边中点所在的显示器决定缩放系数() {
        let screens = [screen(0, 1.0), screen(1920, 1.5)];
        assert_eq!(scale_at(&NORMAL, &screens), Some(1.0));
        let second = Placement { x: 2200, ..NORMAL };
        assert_eq!(scale_at(&second, &screens), Some(1.5));
    }

    /// 原始失败形状：记录于已移除的显示器，窗口在屏幕之外创建，无法拖回。
    #[test]
    fn 位置不在任何显示器上时不恢复() {
        let off = Placement { x: 5000, ..NORMAL };
        assert_eq!(scale_at(&off, &[screen(0, 1.0)]), None);
        let above = Placement { y: -400, ..NORMAL };
        assert_eq!(scale_at(&above, &[screen(0, 1.0)]), None);
    }

    #[test]
    fn 最大化只置标记_最小化不改变记录() {
        let moved = Some((PhysicalPosition::new(-8, -8), PhysicalSize::new(1936, 1056)));
        let maximized = next(Some(NORMAL), true, false, moved);
        assert_eq!(
            maximized,
            Some(Placement {
                maximized: true,
                ..NORMAL
            })
        );
        let minimized = Some((PhysicalPosition::new(-32000, -32000), PhysicalSize::new(0, 0)));
        assert_eq!(next(Some(NORMAL), false, true, minimized), Some(NORMAL));
    }

    #[test]
    fn 还原后记录新的位置与大小() {
        let bounds = Some((PhysicalPosition::new(300, 200), PhysicalSize::new(1200, 800)));
        let was_maximized = Some(Placement {
            maximized: true,
            ..NORMAL
        });
        assert_eq!(
            next(was_maximized, false, false, bounds),
            Some(Placement {
                x: 300,
                y: 200,
                width: 1200,
                height: 800,
                maximized: false,
            })
        );
        assert_eq!(next(None, true, false, bounds), None);
    }
}
