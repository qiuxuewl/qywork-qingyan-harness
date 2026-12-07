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
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::UI::Shell::{
    DefSubclassProc, DragAcceptFiles, DragFinish, DragQueryFileW, DragQueryPoint, SetWindowSubclass,
    HDROP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    ChangeWindowMessageFilterEx, MSGFLT_ALLOW, WM_COPYDATA, WM_DROPFILES,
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

/// 主窗口的子类过程：只处理 `WM_DROPFILES`，其余消息原样交给下一层。
unsafe extern "system" fn drop_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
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
    let mut point = POINT::default();
    let _ = DragQueryPoint(drop, &mut point);
    DragFinish(drop);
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
