//! 外壳以管理员身份运行时的文件拖放。
//!
//! Windows 不允许权限较低的进程经 OLE 拖放把数据交给权限较高的窗口：外壳提升运行时，从资源管理器拖入文件，
//! Tauri 的拖放事件（OLE 的 `IDropTarget`）不触发，界面没有任何反应。此时由主窗口接收 `WM_DROPFILES`，
//! 并放行这条消息与它携带数据所用的两条消息，路径与落点经 `DROP_EVENT` 交给界面，载荷与 Tauri 的拖放事件相同。
//!
//! 未提升时不启用：OLE 拖放可用，且它给出拖动经过时的位置，界面据此标出接收方；`WM_DROPFILES` 只有落下的一次。

use std::sync::OnceLock;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller4;
use windows::core::Interface;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::UI::Shell::{
    DefSubclassProc, DragAcceptFiles, DragFinish, DragQueryFileW, DragQueryPoint, SetWindowSubclass,
    HDROP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    ChangeWindowMessageFilterEx, GetCursorPos, GetWindowInfo, MSGFLT_ALLOW, WINDOWINFO, WM_COPYDATA,
    WM_DROPFILES,
};

/// 界面监听的事件名称，与 `apps/web/src/lib/store/shell.ts` 的 `FILE_DROP_EVENT` 一致。
const DROP_EVENT: &str = "qywork://file-drop";

/// `WM_DROPFILES` 的数据经它传递，没有公开的常量名称。
const WM_COPYGLOBALDATA: u32 = 0x0049;

/// 子类化的标识，同一窗口上只登记一次。
const SUBCLASS_ID: usize = 0x5159_4452;

static APP: OnceLock<AppHandle> = OnceLock::new();

#[derive(Clone, Serialize)]
struct Dropped {
    paths: Vec<String>,
    /// 落点，主窗口客户区的物理像素。
    position: Position,
}

#[derive(Clone, Serialize)]
struct Position {
    x: i32,
    y: i32,
}

/// 本进程是否以管理员身份运行（令牌已提升）。无法读取令牌时按未提升处理：沿用 OLE 拖放。
pub fn elevated() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut info = TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let read = GetTokenInformation(
            token,
            TokenElevation,
            Some(std::ptr::from_mut(&mut info).cast()),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        let _ = CloseHandle(token);
        read.is_ok() && info.TokenIsElevated != 0
    }
}

/// 让主窗口接收 `WM_DROPFILES`。
///
/// 主窗口须以 `drag_and_drop(false)` 与 `disable_drag_drop_handler` 创建：前者使窗口库不在主窗口上登记 OLE 接收方，
/// 后者使 WebView 的容器窗口不登记。系统从落点处的窗口逐级向上查找，先遇到登记了 OLE 接收方的窗口时不再发送
/// `WM_DROPFILES`；实测只关闭后者时主窗口上仍有 OLE 接收方，文件落下后没有任何消息。
/// WebView2 自身的外部拖放同样关闭，理由相同。
/// 失败只写日志：拖放不可用不应阻止启动。
pub fn attach(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else {
        log::warn!("无法取得窗口句柄，管理员模式下的文件拖放未启用");
        return;
    };
    let _ = APP.set(window.app_handle().clone());
    let posted = window.with_webview(|platform| unsafe {
        let disabled = platform
            .controller()
            .cast::<ICoreWebView2Controller4>()
            .and_then(|c| c.SetAllowExternalDrop(false));
        if let Err(e) = disabled {
            log::warn!("WebView 的外部拖放未关闭，管理员模式下可能无法接收拖入的文件：{e}");
        }
    });
    if let Err(e) = posted {
        log::warn!("WebView 的外部拖放未关闭：{e}");
    }
    unsafe {
        for message in [WM_DROPFILES, WM_COPYDATA, WM_COPYGLOBALDATA] {
            if let Err(e) = ChangeWindowMessageFilterEx(hwnd, message, MSGFLT_ALLOW, None) {
                log::warn!("拖放消息 {message:#x} 未放行：{e}");
            }
        }
        DragAcceptFiles(hwnd, true);
        if !SetWindowSubclass(hwnd, Some(drop_proc), SUBCLASS_ID, 0).as_bool() {
            log::warn!("主窗口未能登记拖放处理，管理员模式下的文件拖放未启用");
        }
    }
}

/// 落点的来源，写入日志。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PointSource {
    /// 消息给出的客户区坐标。
    Client,
    /// 消息给出的屏幕坐标，已换算。
    Screen,
    /// 消息给出的落点不在客户区内，改用处理消息时的指针位置。
    Cursor,
}

/// 把 `WM_DROPFILES` 给出的落点换算为主窗口客户区的物理像素。
///
/// `in_client` 为假时 `reported` 是屏幕坐标（`DROPFILES.fNC`）：把它当作客户区坐标使用时，落点偏出一个窗口位置，
/// 界面没有命中的接收方，文件落下后没有任何反应。
/// 换算后仍不在客户区内时改用指针位置：消息在松开后随即处理，指针仍在落点附近。
/// `client` 是客户区在屏幕上的矩形，`cursor` 是屏幕坐标。
fn client_point(
    reported: POINT,
    in_client: bool,
    client: RECT,
    cursor: Option<POINT>,
) -> (POINT, PointSource) {
    let to_client = |p: POINT| POINT {
        x: p.x - client.left,
        y: p.y - client.top,
    };
    let inside = |p: POINT| {
        (0..client.right - client.left).contains(&p.x)
            && (0..client.bottom - client.top).contains(&p.y)
    };
    let (point, source) = if in_client {
        (reported, PointSource::Client)
    } else {
        (to_client(reported), PointSource::Screen)
    };
    if inside(point) {
        return (point, source);
    }
    match cursor.map(to_client) {
        Some(at) if inside(at) => (at, PointSource::Cursor),
        _ => (point, source),
    }
}

/// 主窗口的子类过程：只处理 `WM_DROPFILES`，其余消息原样交给下一层。
///
/// 三条拖放消息到达时各写一行日志：这条路径只在管理员模式下启用，日常开发与自动测试都不经过它，
/// 文件落下后没有反应时须能从日志判断消息是否到达、落点换算到何处。日志不含路径。
unsafe extern "system" fn drop_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    if message == WM_COPYGLOBALDATA || message == WM_COPYDATA {
        log::info!("文件拖放：收到数据消息 {message:#06x}");
    }
    if message != WM_DROPFILES {
        return DefSubclassProc(hwnd, message, wparam, lparam);
    }
    let drop = HDROP(wparam.0 as _);
    let count = DragQueryFileW(drop, u32::MAX, None);
    let mut paths = Vec::with_capacity(count as usize);
    for index in 0..count {
        let len = DragQueryFileW(drop, index, None) as usize;
        let mut buffer = vec![0u16; len + 1];
        let written = DragQueryFileW(drop, index, Some(&mut buffer)) as usize;
        paths.push(String::from_utf16_lossy(&buffer[..written]));
    }
    let mut reported = POINT::default();
    let in_client = DragQueryPoint(drop, &mut reported).as_bool();
    DragFinish(drop);
    let mut info = WINDOWINFO {
        cbSize: std::mem::size_of::<WINDOWINFO>() as u32,
        ..Default::default()
    };
    let client = if GetWindowInfo(hwnd, &mut info).is_ok() {
        info.rcClient
    } else {
        RECT::default()
    };
    let mut cursor = POINT::default();
    let cursor = GetCursorPos(&mut cursor).is_ok().then_some(cursor);
    let (point, source) = client_point(reported, in_client, client, cursor);
    log::info!(
        "文件拖放：{} 个，落点 {},{}（{source:?}），客户区 {}×{}",
        paths.len(),
        point.x,
        point.y,
        client.right - client.left,
        client.bottom - client.top,
    );
    if let Some(app) = APP.get() {
        let payload = Dropped {
            paths,
            position: Position {
                x: point.x,
                y: point.y,
            },
        };
        if let Err(e) = app.emit(DROP_EVENT, payload) {
            log::warn!("文件拖放未能交给界面：{e}");
        }
    }
    LRESULT(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLIENT: RECT = RECT {
        left: -2400,
        top: 200,
        right: -300,
        bottom: 1400,
    };

    fn at(x: i32, y: i32) -> POINT {
        POINT { x, y }
    }

    /// 落点被报告为非客户区时坐标是屏幕坐标：主窗口在副屏（屏幕坐标为负）时，按客户区坐标使用即落在界面之外。
    #[test]
    fn 落点统一换算为客户区坐标() {
        // 客户区坐标原样使用。
        assert_eq!(
            client_point(at(900, 1100), true, CLIENT, None),
            (at(900, 1100), PointSource::Client)
        );
        // 屏幕坐标减去客户区原点。
        assert_eq!(
            client_point(at(-1500, 1300), false, CLIENT, None),
            (at(900, 1100), PointSource::Screen)
        );
        // 给出的落点不在客户区内时改用指针位置。
        assert_eq!(
            client_point(at(0, 0), false, CLIENT, Some(at(-1500, 1300))),
            (at(900, 1100), PointSource::Cursor)
        );
        assert_eq!(
            client_point(at(-50, 5000), true, CLIENT, Some(at(-1500, 1300))),
            (at(900, 1100), PointSource::Cursor)
        );
        // 指针也不在客户区内时保留消息给出的落点。
        assert_eq!(
            client_point(at(-50, 5000), true, CLIENT, Some(at(10, 10))),
            (at(-50, 5000), PointSource::Client)
        );
    }
}
