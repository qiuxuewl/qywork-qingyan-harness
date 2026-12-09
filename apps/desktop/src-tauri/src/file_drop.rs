//! 外壳以管理员身份运行时的文件拖放。
//!
//! Windows 不把完整性级别较低的进程（资源管理器）发起的拖放交给级别较高的窗口：外壳提升运行时，从资源管理器拖入文件，
//! Tauri 的拖放事件不触发，界面没有任何反应。此时外壳以桌面用户的令牌启动随包 worker 的文件拖放接收方式
//! （`apps/desktop/native/computer-host/src/windows/file_drop.rs`）：该进程与拖放来源的级别相同，拖动经过主窗口时在其上方
//! 显示接收层，文件落下后经命名管道把路径与落点交给外壳，外壳经 `DROP_EVENT` 交给界面，载荷与 Tauri 的拖放事件相同。
//!
//! 未提升时不启用：Tauri 的拖放事件可用，且它给出拖动经过时的位置，界面据此标出接收方；本通道只有落下的一次。
//!
//! 三条约束：
//!
//! 1. 接收进程不能作为普通子进程启动：子进程继承本进程的令牌，完整性级别相同，同样无法接收拖放。
//!    令牌取自桌面外壳进程（资源管理器），即拖放来源所用的令牌。
//! 2. 管道的安全描述符须显式给出：访问控制列表只授予接收进程的用户写入数据的权限，完整性标签为中等。
//!    标签高于接收进程的级别时，它无法打开管道。
//! 3. 不要改为由主窗口接收 `WM_DROPFILES`。主窗口带 `WS_EX_ACCEPTFILES`，并以 `ChangeWindowMessageFilterEx` 放行
//!    `WM_DROPFILES`、`WM_COPYDATA` 与 `0x0049` 时，从资源管理器拖入文件，主窗口没有收到其中任何一条。

use std::io::{BufRead, BufReader};
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use windows::core::{HRESULT, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, LocalFree, ERROR_NO_DATA, ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, HANDLE,
    HLOCAL, HWND, INVALID_HANDLE_VALUE, LUID, RECT, WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    AdjustTokenPrivileges, DuplicateTokenEx, GetTokenInformation, LookupPrivilegeValueW,
    SecurityImpersonation, TokenElevation, TokenPrimary, TokenUser, LUID_AND_ATTRIBUTES,
    PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, SE_INCREASE_QUOTA_NAME, SE_PRIVILEGE_ENABLED,
    TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_PRIVILEGES, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY,
    TOKEN_DUPLICATE, TOKEN_ELEVATION, TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER,
};
use windows::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, SetNamedPipeHandleState,
    PIPE_NOWAIT, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{
    CreateProcessWithTokenW, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess,
    OpenProcess, OpenProcessToken, WaitForSingleObject, CREATE_NO_WINDOW,
    CREATE_PROCESS_LOGON_FLAGS, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTUPINFOW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetShellWindow, GetWindowInfo, GetWindowThreadProcessId, WINDOWINFO,
};

/// 界面监听的事件名称，与 `apps/web/src/lib/store/shell.ts` 的 `FILE_DROP_EVENT` 一致。
const DROP_EVENT: &str = "qywork://file-drop";

/// worker 命令行中选择接收方式的参数，与 worker `windows/file_drop.rs` 的 `MODE` 一致。
const RECEIVER_MODE: &str = "file-drop";

/// 管道上授予接收进程用户的权限：写入数据、读写属性、`READ_CONTROL` 与 `SYNCHRONIZE`。
/// 不含 `FILE_APPEND_DATA`：对管道而言它是创建管道实例的权限。
const CLIENT_RIGHTS: &str = "0x120192";

/// 等待接收进程连接管道的上限。它启动后立即连接，正常在 1 秒之内。
const CONNECT_WITHIN: Duration = Duration::from_secs(10);
/// 接收进程关闭管道之后等待它退出的上限，退出码写入日志。
const EXIT_WITHIN: Duration = Duration::from_secs(2);

#[derive(Clone, Serialize)]
struct Dropped {
    paths: Vec<String>,
    /// 落点，主窗口客户区的物理像素。
    position: Position,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
struct Position {
    x: i32,
    y: i32,
}

/// 接收进程的通报，每条一行 JSON。字段与 worker `windows/file_drop.rs` 的 `Notice` 一致。
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Notice {
    Ready,
    Shown {
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        topmost: bool,
    },
    Entered {
        files: bool,
    },
    /// 落点为屏幕坐标的物理像素。
    Dropped {
        paths: Vec<String>,
        x: i32,
        y: i32,
    },
    Failed {
        message: String,
    },
}

/// 只在 Drop 中关闭一次的句柄。
struct Owned(HANDLE);

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: 句柄由创建它的调用交给本类型，此处是唯一的关闭点。
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

/// 本进程是否以管理员身份运行（令牌已提升）。无法读取令牌时按未提升处理：沿用 Tauri 的拖放事件。
pub fn elevated() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let token = Owned(token);
        let mut info = TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let read = GetTokenInformation(
            token.0,
            TokenElevation,
            Some(std::ptr::from_mut(&mut info).cast()),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        read.is_ok() && info.TokenIsElevated != 0
    }
}

/// 启动接收进程，并把它通报的文件转发给界面。`receiver` 是随包 worker 的可执行文件。
///
/// 失败只写日志：拖放不可用不应阻止启动。接收进程在主窗口销毁后自行退出，不需要由外壳结束。
pub fn attach(window: &WebviewWindow, receiver: &Path) {
    let Ok(hwnd) = window.hwnd() else {
        log::warn!("无法取得窗口句柄，管理员模式下的文件拖放未启用");
        return;
    };
    let app = window.app_handle().clone();
    let main = hwnd.0 as isize;
    let receiver = dunce::simplified(receiver).to_path_buf();
    let spawned = std::thread::Builder::new()
        .name("file-drop".into())
        .spawn(move || {
            let forwarded = start(&receiver, main).and_then(|(pipe, process, pid)| {
                connect(&pipe, &process, pid)?;
                log::info!("文件拖放：接收进程已连接 pid={pid}");
                relay(pipe, |notice| forward(&app, main, notice));
                Ok(exit_code(&process, EXIT_WITHIN))
            });
            match forwarded {
                Ok(code) => log::warn!(
                    "文件拖放：接收进程已断开（{}），管理员模式下的文件拖放停用",
                    code.map_or_else(|| "尚未退出".to_owned(), |code| format!("exit code {code}"))
                ),
                Err(reason) => log::warn!("管理员模式下的文件拖放未启用：{reason}"),
            }
        });
    if let Err(e) = spawned {
        log::warn!("管理员模式下的文件拖放未启用：{e}");
    }
}

/// 建立管道并以桌面用户的令牌启动接收进程。返回管道的服务端、进程句柄与进程号。
fn start(receiver: &Path, main: isize) -> Result<(Owned, Owned, u32), String> {
    let token = desktop_token()?;
    let user = token_user(&token)?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    // SAFETY: 取本进程号，无副作用。
    let pid = unsafe { GetCurrentProcessId() };
    let name = format!("\\\\.\\pipe\\qywork-file-drop-{pid}-{nanos:x}");
    let pipe = create_pipe(&name, &user)?;
    let (process, receiver_pid) = launch(&token, receiver, main, &name)?;
    Ok((pipe, process, receiver_pid))
}

/// 桌面外壳进程（资源管理器）的令牌副本，可用于启动进程。
fn desktop_token() -> Result<Owned, String> {
    // SAFETY: 各句柄在取得后立即交给 `Owned`；输出参数都是本函数的局部变量。
    unsafe {
        let shell = GetShellWindow();
        if shell.is_invalid() {
            return Err("未找到桌面外壳的窗口".to_owned());
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(shell, Some(&mut pid));
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
            .map(Owned)
            .map_err(|e| format!("无法打开桌面外壳进程 pid={pid}：{e}"))?;
        let mut token = HANDLE::default();
        OpenProcessToken(process.0, TOKEN_DUPLICATE, &mut token)
            .map_err(|e| format!("无法打开桌面外壳进程的令牌：{e}"))?;
        let token = Owned(token);
        let mut primary = HANDLE::default();
        DuplicateTokenEx(
            token.0,
            TOKEN_QUERY
                | TOKEN_ASSIGN_PRIMARY
                | TOKEN_DUPLICATE
                | TOKEN_ADJUST_DEFAULT
                | TOKEN_ADJUST_SESSIONID,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut primary,
        )
        .map_err(|e| format!("无法复制桌面外壳进程的令牌：{e}"))?;
        Ok(Owned(primary))
    }
}

/// 令牌所属用户的 SID，字符串形式。
fn token_user(token: &Owned) -> Result<String, String> {
    // SAFETY: 缓冲区按系统给出的长度分配，以 u64 为单位保证 `TOKEN_USER` 的对齐；SID 字符串由系统分配，读取后释放。
    unsafe {
        let mut len = 0u32;
        let _ = GetTokenInformation(token.0, TokenUser, None, 0, &mut len);
        let mut buffer = vec![0u64; (len as usize).div_ceil(8).max(1)];
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            len,
            &mut len,
        )
        .map_err(|e| format!("无法读取令牌的用户：{e}"))?;
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        let mut text = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut text)
            .map_err(|e| format!("无法转换用户的 SID：{e}"))?;
        let sid = text.to_string();
        LocalFree(Some(HLOCAL(text.0.cast())));
        sid.map_err(|e| format!("用户的 SID 不是合法的字符串：{e}"))
    }
}

/// 创建管道的服务端：只有一个实例，`user` 可以连接并写入，不能读取。
///
/// `PIPE_NOWAIT`：等待连接期间需要同时检查接收进程是否已退出，见 `connect`。
/// 不要改为 `PIPE_ACCESS_INBOUND`：只读的服务端句柄没有写入属性的权限，连接后无法改为阻塞读取。
fn create_pipe(name: &str, user: &str) -> Result<Owned, String> {
    let sddl = HSTRING::from(format!("D:(A;;{CLIENT_RIGHTS};;;{user})S:(ML;;NW;;;ME)"));
    // SAFETY: 安全描述符由系统分配，创建管道之后释放；`attributes` 在调用期间有效。
    unsafe {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &sddl,
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(|e| format!("无法构造管道的安全描述符：{e}"))?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: false.into(),
        };
        let handle = CreateNamedPipeW(
            &HSTRING::from(name),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            0,
            4096,
            0,
            Some(&attributes),
        );
        let failed = (handle == INVALID_HANDLE_VALUE).then(windows::core::Error::from_win32);
        LocalFree(Some(HLOCAL(descriptor.0)));
        match failed {
            Some(e) => Err(format!("无法创建管道：{e}")),
            None => Ok(Owned(handle)),
        }
    }
}

/// 启用本进程令牌中的一项特权。
fn enable_privilege(name: PCWSTR) -> windows::core::Result<()> {
    // SAFETY: 令牌句柄交给 `Owned`；`privileges` 在调用期间有效。
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token)?;
        let token = Owned(token);
        let mut luid = LUID::default();
        LookupPrivilegeValueW(None, name, &mut luid)?;
        let privileges = TOKEN_PRIVILEGES {
            PrivilegeCount: 1,
            Privileges: [LUID_AND_ATTRIBUTES {
                Luid: luid,
                Attributes: SE_PRIVILEGE_ENABLED,
            }],
        };
        AdjustTokenPrivileges(token.0, false, Some(&privileges), 0, None, None)
    }
}

/// 以 `token` 启动接收进程，返回进程句柄与进程号。
fn launch(token: &Owned, receiver: &Path, main: isize, pipe: &str) -> Result<(Owned, u32), String> {
    // 启动前启用调整配额的特权：已提升的令牌中有这一项，缺省未启用，以其他用户的令牌创建进程时可能需要它。
    // 启用失败不阻止启动，由创建进程的调用给出结果。
    if let Err(e) = enable_privilege(SE_INCREASE_QUOTA_NAME) {
        log::warn!("文件拖放：未能启用调整配额的特权：{e}");
    }
    let program = HSTRING::from(receiver.as_os_str());
    let mut command: Vec<u16> = format!("\"{}\" {RECEIVER_MODE} {main} {pipe}", receiver.display())
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let startup = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut started = PROCESS_INFORMATION::default();
    // SAFETY: 命令行缓冲区以零结尾且在调用期间有效；返回的两个句柄随即交给 `Owned`。
    unsafe {
        CreateProcessWithTokenW(
            token.0,
            CREATE_PROCESS_LOGON_FLAGS(0),
            &program,
            Some(PWSTR(command.as_mut_ptr())),
            // 不设置该标志时，GUI 进程启动控制台子进程会短暂显示一个控制台窗口。
            CREATE_NO_WINDOW,
            None,
            PCWSTR::null(),
            &startup,
            &mut started,
        )
        .map_err(|e| format!("无法以桌面用户的身份启动 {}：{e}", receiver.display()))?;
        drop(Owned(started.hThread));
        Ok((Owned(started.hProcess), started.dwProcessId))
    }
}

/// 进程在 `within` 之内退出时的退出码。
fn exit_code(process: &Owned, within: Duration) -> Option<u32> {
    let ms = u32::try_from(within.as_millis()).unwrap_or(u32::MAX);
    // SAFETY: 只查询进程句柄的状态。
    unsafe {
        if WaitForSingleObject(process.0, ms) != WAIT_OBJECT_0 {
            return None;
        }
        let mut code = 0u32;
        GetExitCodeProcess(process.0, &mut code).ok().map(|()| code)
    }
}

/// 等待接收进程连接管道，随后把管道改为阻塞读取。接收进程未连接即退出，或超过 `CONNECT_WITHIN` 时返回错误。
///
/// 连接方必须是进程号为 `pid` 的接收进程：管道对桌面用户的全部进程可写，其他进程抢先连接时拒绝，
/// 否则未提升的进程可以向已提升的外壳的输入区写入任意路径。
fn connect(pipe: &Owned, process: &Owned, pid: u32) -> Result<(), String> {
    let deadline = Instant::now() + CONNECT_WITHIN;
    loop {
        // SAFETY: 管道句柄由 `pipe` 持有。非阻塞方式下该调用立即返回。
        match unsafe { ConnectNamedPipe(pipe.0, None) } {
            Err(e) if e.code() == HRESULT::from_win32(ERROR_PIPE_CONNECTED.0) => break,
            // 对端已连接并已关闭：它写入的通报仍在管道中，照常读取。
            Err(e) if e.code() == HRESULT::from_win32(ERROR_NO_DATA.0) => break,
            // 尚无客户端：成功返回与 `ERROR_PIPE_LISTENING` 都表示仍在等待。
            Ok(()) => {}
            Err(e) if e.code() == HRESULT::from_win32(ERROR_PIPE_LISTENING.0) => {}
            Err(e) => return Err(format!("等待接收进程连接失败：{e}")),
        }
        if let Some(code) = exit_code(process, Duration::ZERO) {
            return Err(format!("接收进程未连接管道即退出，exit code {code}"));
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "接收进程在 {} 秒内没有连接管道",
                CONNECT_WITHIN.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut client = 0u32;
    // SAFETY: 输出参数是局部变量。
    unsafe { GetNamedPipeClientProcessId(pipe.0, &mut client) }
        .map_err(|e| format!("无法读取管道连接方的进程号：{e}"))?;
    if client != pid {
        return Err(format!("管道的连接方 pid={client} 不是接收进程 pid={pid}"));
    }
    let mode = PIPE_READMODE_BYTE | PIPE_WAIT;
    // SAFETY: `mode` 在调用期间有效。
    unsafe { SetNamedPipeHandleState(pipe.0, Some(&mode), None, None) }
        .map_err(|e| format!("无法把管道改为阻塞读取：{e}"))
}

/// 逐行读取通报并交给 `each`，直到对端关闭管道。
fn relay(pipe: Owned, mut each: impl FnMut(Notice)) {
    let handle = pipe.0;
    std::mem::forget(pipe);
    // SAFETY: 句柄的所有权由 `Owned` 转交给 `File`，由它关闭。
    let file = unsafe { std::fs::File::from_raw_handle(handle.0) };
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else {
            return;
        };
        match serde_json::from_str::<Notice>(&line) {
            Ok(notice) => each(notice),
            Err(e) => log::warn!("文件拖放：无法解析接收进程的通报：{e}"),
        }
    }
}

/// 屏幕坐标换算为客户区坐标。`client` 是客户区在屏幕上的矩形。
fn to_client(client: RECT, x: i32, y: i32) -> Position {
    Position {
        x: x - client.left,
        y: y - client.top,
    }
}

/// 处理一条通报。以桌面用户的令牌启动与真实的拖放只在管理员模式的安装版中发生，自动测试不经过：
/// 每个环节各写一行日志，文件落下后没有反应时须能从日志判断拖放停在哪一环。日志不含路径。
fn forward(app: &AppHandle, main: isize, notice: Notice) {
    match notice {
        Notice::Ready => log::info!("文件拖放：接收进程已就绪"),
        Notice::Shown {
            x,
            y,
            width,
            height,
            topmost,
        } => log::info!(
            "文件拖放：接收层已显示 {x},{y} {width}×{height}{}",
            if topmost { "，置顶" } else { "" }
        ),
        Notice::Entered { files } => log::info!(
            "文件拖放：拖动进入接收层，{}",
            if files { "含文件" } else { "不含文件" }
        ),
        Notice::Failed { message } => log::warn!("文件拖放：接收进程初始化失败：{message}"),
        Notice::Dropped { paths, x, y } => {
            let mut info = WINDOWINFO {
                cbSize: std::mem::size_of::<WINDOWINFO>() as u32,
                ..Default::default()
            };
            // SAFETY: `info` 是本函数的局部变量，`cbSize` 已设置。
            let client = match unsafe { GetWindowInfo(HWND(main as *mut _), &mut info) } {
                Ok(()) => info.rcClient,
                Err(_) => RECT::default(),
            };
            let position = to_client(client, x, y);
            log::info!(
                "文件拖放：{} 个，落点 {},{}，客户区 {}×{}",
                paths.len(),
                position.x,
                position.y,
                client.right - client.left,
                client.bottom - client.top,
            );
            if let Err(e) = app.emit(DROP_EVENT, Dropped { paths, position }) {
                log::warn!("文件拖放未能交给界面：{e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::PathBuf;

    use windows::Win32::System::Threading::PROCESS_SYNCHRONIZE;

    /// 接收进程打开管道所用的访问权限，与 worker `windows/file_drop.rs` 的 `PIPE_ACCESS` 相同。
    const RECEIVER_ACCESS: u32 = 0x0010_0082;

    fn unique_pipe(tag: &str) -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        format!("\\\\.\\pipe\\qywork-test-{tag}-{}-{nanos}", std::process::id())
    }

    /// 本进程令牌的用户。
    fn current_user() -> String {
        let mut token = HANDLE::default();
        // SAFETY: 输出参数是局部变量，句柄随即交给 `Owned`。
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.expect("打开本进程的令牌");
        token_user(&Owned(token)).expect("读取本进程的用户")
    }

    /// 可查询退出状态的进程句柄。
    fn process(pid: u32) -> Owned {
        let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
        // SAFETY: 只打开进程，句柄交给 `Owned`。
        Owned(unsafe { OpenProcess(access, false, pid) }.expect("打开进程"))
    }

    /// 主窗口在副屏（屏幕坐标为负）时，落点换算为客户区坐标。
    #[test]
    fn 落点由屏幕坐标换算为客户区坐标() {
        let client = RECT {
            left: -2400,
            top: 200,
            right: -300,
            bottom: 1400,
        };
        assert_eq!(to_client(client, -1500, 1300), Position { x: 900, y: 1100 });
    }

    /// 桌面外壳进程的令牌可以复制为启动进程所用的令牌，它的用户即登录桌面的用户。
    /// 没有桌面外壳的会话（服务会话）中不适用。
    #[test]
    fn 桌面外壳进程的令牌属于登录桌面的用户() {
        // SAFETY: 只查询桌面外壳的窗口。
        if unsafe { GetShellWindow() }.is_invalid() {
            return;
        }
        let token = desktop_token().expect("复制桌面外壳进程的令牌");
        assert_eq!(token_user(&token).expect("读取令牌的用户"), current_user());
    }

    /// 管道只允许被授予的用户连接：授予其他用户（此处为 SYSTEM）时，本进程按接收进程所用的权限打开被拒绝。
    #[test]
    fn 未被授予的用户无法连接管道() {
        let name = unique_pipe("denied");
        let _pipe = create_pipe(&name, "S-1-5-18").expect("创建管道");
        let denied = std::fs::OpenOptions::new()
            .access_mode(RECEIVER_ACCESS)
            .open(&name);
        assert_eq!(
            denied.err().map(|e| e.kind()),
            Some(std::io::ErrorKind::PermissionDenied)
        );
    }

    /// 按接收进程所用的权限可以连接并送达通报；无法解析的行不中断后续通报。
    #[test]
    fn 接收进程所用的权限可以送达通报() {
        let name = unique_pipe("drop");
        let pipe = create_pipe(&name, &current_user()).expect("创建管道");

        let mut client = std::fs::OpenOptions::new()
            .access_mode(RECEIVER_ACCESS)
            .open(&name)
            .expect("按接收进程的权限打开管道");
        // 以本进程充当对端：它在测试期间不退出。
        let me = std::process::id();
        connect(&pipe, &process(me), me).expect("连接");
        client
            .write_all(
                concat!(
                    "{\"type\":\"ready\"}\n",
                    "不是 JSON\n",
                    "{\"type\":\"shown\",\"x\":-2268,\"y\":290,\"width\":2051,\"height\":1124,\"topmost\":false}\n",
                    "{\"type\":\"entered\",\"files\":true}\n",
                    "{\"type\":\"dropped\",\"paths\":[\"D:\\\\资料\\\\a b.txt\",\"D:\\\\资料\"],\"x\":-1500,\"y\":1300}\n",
                )
                .as_bytes(),
            )
            .expect("写入通报");
        drop(client);

        let mut received = Vec::new();
        relay(pipe, |notice| received.push(notice));
        assert_eq!(
            received,
            vec![
                Notice::Ready,
                Notice::Shown {
                    x: -2268,
                    y: 290,
                    width: 2051,
                    height: 1124,
                    topmost: false
                },
                Notice::Entered { files: true },
                Notice::Dropped {
                    paths: vec!["D:\\资料\\a b.txt".to_owned(), "D:\\资料".to_owned()],
                    x: -1500,
                    y: 1300
                },
            ]
        );
    }

    /// 连接方不是指定的接收进程时拒绝。
    #[test]
    fn 其他进程连接管道时拒绝() {
        let name = unique_pipe("stranger");
        let pipe = create_pipe(&name, &current_user()).expect("创建管道");
        let _client = std::fs::OpenOptions::new()
            .access_mode(RECEIVER_ACCESS)
            .open(&name)
            .expect("打开管道");
        let me = std::process::id();
        let refused = connect(&pipe, &process(me), me + 4).expect_err("连接方不是接收进程");
        assert!(refused.contains("不是接收进程"), "{refused}");
    }

    /// 随包 worker 以接收方式启动：连接管道、登记接收方后通报就绪；主窗口不存在时随即退出，管道关闭。
    /// 此处以普通子进程启动，不经过桌面用户的令牌：后者需要本进程已提升。
    #[test]
    fn 随包的接收进程通报就绪并在主窗口不存在时退出() {
        let receiver = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("bin")
            .join(format!(
                "qy-computer-host-{}.exe",
                env!("TAURI_ENV_TARGET_TRIPLE")
            ));
        let name = unique_pipe("receiver");
        let pipe = create_pipe(&name, &current_user()).expect("创建管道");
        // 句柄 0 不是窗口：接收进程在第一次采样时退出。
        let mut child = std::process::Command::new(&receiver)
            .args([RECEIVER_MODE, "0", &name])
            .spawn()
            .unwrap_or_else(|e| panic!("启动 {}：{e}", receiver.display()));
        connect(&pipe, &process(child.id()), child.id()).expect("接收进程连接管道");

        let mut received = Vec::new();
        relay(pipe, |notice| received.push(notice));
        assert_eq!(received, vec![Notice::Ready]);
        let status = child.wait().expect("等待接收进程退出");
        assert_eq!(status.code(), Some(0));
    }
}
