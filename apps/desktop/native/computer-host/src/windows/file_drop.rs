//! 文件拖放的接收方式：`qy-computer-host file-drop <主窗口句柄> <管道路径>`。
//!
//! 外壳以管理员身份运行时，系统不把完整性级别较低的进程（资源管理器）发起的拖放交给外壳的窗口。外壳以桌面用户的
//! 令牌启动本进程，本进程与拖放来源的完整性级别相同：拖动经过主窗口时在其上方显示一个不可见的接收层，接收层是
//! OLE 接收方，文件落下后把路径与落点经命名管道交给外壳。
//!
//! 三条边界：
//!
//! 1. 接收层只在拖动经过主窗口期间显示。它位于主窗口之上，一直显示时主窗口无法接收鼠标输入。
//! 2. 系统不提供「是否正在拖动」的查询。判据是鼠标键在主窗口之外按下、按住期间指针进入主窗口（`Tracker`）；
//!    在主窗口内按下的是界面自身的操作，不显示接收层。
//! 3. 主窗口不存在即退出。外壳退出或被强制终止之后本进程不残留，安装程序才能覆盖本可执行文件。

use std::cell::RefCell;
use std::ffi::c_void;
use std::io::Write;
use std::os::windows::fs::OpenOptionsExt;

use ::windows::core::{implement, Ref, PCWSTR};
use ::windows::Win32::Foundation::{
    COLORREF, HWND, LPARAM, LRESULT, POINT, POINTL, RECT, S_OK, WPARAM,
};
use ::windows::Win32::Graphics::Gdi::ClientToScreen;
use ::windows::Win32::System::Com::{IDataObject, DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL};
use ::windows::Win32::System::Ole::{
    IDropTarget, IDropTarget_Impl, OleInitialize, RegisterDragDrop, ReleaseStgMedium, CF_HDROP,
    DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
};
use ::windows::Win32::System::SystemServices::MODIFIERKEYS_FLAGS;
use ::windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use ::windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
use ::windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
use ::windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetAncestor, GetClientRect, GetCursorPos,
    GetMessageW, GetWindow, GetWindowRect, IsWindow, PostQuitMessage, RegisterClassExW,
    SetLayeredWindowAttributes, SetTimer, SetWindowPos, ShowWindow, WindowFromPoint, GA_ROOT,
    GW_HWNDPREV, HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST, LWA_ALPHA, MSG, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, WM_TIMER, WNDCLASSEXW,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
};

/// 命令行中选择本运行方式的第一个参数，与外壳 `file_drop.rs` 的 `RECEIVER_MODE` 一致。
pub const MODE: &str = "file-drop";

/// 采样间隔。指针以常见速度进入主窗口后，接收层在数十毫秒内显示，早于用户松开鼠标键。
const TICK_MS: u32 = 30;
/// 松开之后等待拖放来源开始调用接收方的采样次数（约 150 毫秒）。
const ENTER_TICKS: u32 = 5;
/// 松开之后等待拖放来源调用 `Drop` 或 `DragLeave` 的采样次数（约 3 秒）。超过即按来源已放弃处理。
const DROP_TICKS: u32 = 100;

/// 打开管道时申请的访问权限：`FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE`。
/// 外壳只向本进程的用户授予写入数据所需的权限，此处只申请其中用到的三项。
const PIPE_ACCESS: u32 = 0x0010_0082;

/// 一次采样。
#[derive(Clone, Copy, Debug)]
pub struct Sample {
    /// 鼠标左键或右键按下。
    pub down: bool,
    /// 指针所在的窗口属于主窗口，或是已显示的接收层。
    pub over_main: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Show,
    Hide,
    Keep,
}

/// 接收层的显示判定。不调用系统接口：采样与拖放回调由调用方传入。
#[derive(Default)]
pub struct Tracker {
    pressed: bool,
    /// 本次按下发生在主窗口之外。
    armed: bool,
    shown: bool,
    /// 拖放来源已调用 `DragEnter`，尚未调用 `DragLeave` 或 `Drop`。
    inside: bool,
    /// 拖放来源已调用 `Drop`。
    dropped: bool,
    /// 松开之后经过的采样次数。
    waited: u32,
}

impl Tracker {
    pub fn step(&mut self, sample: Sample) -> Step {
        if !sample.down {
            self.pressed = false;
            self.armed = false;
        } else if !self.pressed {
            self.pressed = true;
            self.armed = !sample.over_main;
        }
        if !self.shown {
            if !(self.armed && sample.over_main) {
                return Step::Keep;
            }
            *self = Self {
                pressed: true,
                armed: true,
                shown: true,
                ..Self::default()
            };
            return Step::Show;
        }
        let hide = if self.dropped {
            true
        } else if sample.down {
            self.waited = 0;
            !self.inside && !(self.armed && sample.over_main)
        } else {
            // 不要在松开时立即隐藏：来源进程可能尚未处理松开的消息，接收层先于它隐藏时，落下的目标可能已不是
            // 接收层。等到来源调用 `Drop` 或 `DragLeave`，或等待超过上限。
            self.waited += 1;
            self.waited > if self.inside { DROP_TICKS } else { ENTER_TICKS }
        };
        if !hide {
            return Step::Keep;
        }
        self.shown = false;
        self.inside = false;
        self.dropped = false;
        Step::Hide
    }

    pub fn entered(&mut self) {
        self.inside = true;
    }

    pub fn left(&mut self) {
        self.inside = false;
    }

    pub fn dropped(&mut self) {
        self.inside = false;
        self.dropped = true;
    }
}

/// 交给外壳的通报，每条一行 JSON。字段与外壳 `file_drop.rs` 的 `Notice` 一致。
#[derive(serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Notice<'a> {
    /// 接收层已创建并登记为 OLE 接收方。
    Ready,
    /// 接收层已显示，矩形为屏幕坐标的物理像素。`topmost` 见 `Layer::cover`。
    Shown {
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        topmost: bool,
    },
    /// 拖放来源已进入接收层。`files` 为假时拖动的内容不含文件，落下时不接收。
    Entered { files: bool },
    /// 文件已落下。落点为屏幕坐标的物理像素。
    Dropped { paths: &'a [String], x: i32, y: i32 },
    /// 初始化失败，本进程随即退出。
    Failed { message: String },
}

/// 不可见的接收层：不透明度为 1 的分层窗口，不激活，不出现在任务栏上。
///
/// 不要加 `WS_EX_TRANSPARENT`：带该样式的分层窗口不参与指针处的窗口查找，拖放来源查找到的是下方的主窗口。
/// 不透明度取 1：该取值下指针处查找到的是接收层，由用例 `the_layer_sits_directly_above_the_main_window` 覆盖。
pub struct Layer {
    hwnd: HWND,
    topmost: bool,
}

impl Layer {
    /// 创建隐藏的接收层并登记 `target`。调用线程须已执行 `OleInitialize`，并运行消息循环：
    /// 拖放来源对接收方的调用经消息循环派发。
    ///
    /// # Safety
    /// 返回的窗口只能在创建它的线程上使用。
    pub unsafe fn create(target: &IDropTarget) -> ::windows::core::Result<Self> {
        let class = ::windows::core::w!("QyFileDropLayer");
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(layer_proc),
            lpszClassName: class,
            ..WNDCLASSEXW::default()
        };
        // 同一进程中重复注册返回 0，窗口类已存在，不影响创建窗口。
        RegisterClassExW(&wc);
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            class,
            PCWSTR::null(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            None,
            None,
        )?;
        SetLayeredWindowAttributes(hwnd, COLORREF(0), 1, LWA_ALPHA)?;
        RegisterDragDrop(hwnd, target)?;
        Ok(Self {
            hwnd,
            topmost: false,
        })
    }

    /// 显示在 `main` 的客户区上方，返回接收层显示后的矩形（屏幕坐标）。`cursor` 是指针位置，调用时位于 `main` 的可见部分。
    ///
    /// 接收层紧邻 `main` 之上，原本位于 `main` 之上的窗口仍在接收层之上：拖动经过这些窗口时目标是它们。
    /// 显示后指针处的窗口不是接收层时改为置顶，此时与 `main` 重叠的其他窗口被接收层覆盖。
    pub fn cover(&mut self, main: HWND, cursor: POINT) -> Option<RECT> {
        // SAFETY: 只读取 `main` 的几何并定位本线程创建的窗口。
        unsafe {
            let mut client = RECT::default();
            GetClientRect(main, &mut client).ok()?;
            let mut origin = POINT::default();
            if !ClientToScreen(main, &mut origin).as_bool() {
                return None;
            }
            let (width, height) = (client.right - client.left, client.bottom - client.top);
            let above = GetWindow(main, GW_HWNDPREV).ok().filter(|h| !h.is_invalid());
            let (after, flags) = match above {
                // 上一次隐藏后接收层仍紧邻 `main` 之上，z 序不变。
                Some(h) if h == self.hwnd => (None, SWP_NOZORDER),
                Some(h) => (Some(h), Default::default()),
                None => (Some(HWND_TOP), Default::default()),
            };
            SetWindowPos(
                self.hwnd,
                after,
                origin.x,
                origin.y,
                width,
                height,
                flags | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )
            .ok()?;
            if WindowFromPoint(cursor) != self.hwnd {
                self.topmost = SetWindowPos(
                    self.hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                )
                .is_ok();
            }
            let mut shown = RECT::default();
            GetWindowRect(self.hwnd, &mut shown).ok()?;
            Some(shown)
        }
    }

    pub fn hide(&mut self) {
        // SAFETY: 窗口由本线程创建。
        unsafe {
            let _ = ShowWindow(self.hwnd, SW_HIDE);
            if std::mem::take(&mut self.topmost) {
                let _ = SetWindowPos(
                    self.hwnd,
                    Some(HWND_NOTOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        }
    }
}

struct Receiver {
    main: HWND,
    layer: Layer,
    tracker: Tracker,
    /// 当前拖动的内容含文件。
    files: bool,
    out: std::fs::File,
    /// 登记在接收层上的接收方，持有到进程结束。
    _target: IDropTarget,
}

thread_local! {
    static RECEIVER: RefCell<Option<Receiver>> = const { RefCell::new(None) };
}

/// 在接收状态上执行 `f`。状态尚未建立或正被外层调用使用时不执行。
fn with_receiver<T>(f: impl FnOnce(&mut Receiver) -> T) -> Option<T> {
    RECEIVER.with(|cell| cell.try_borrow_mut().ok()?.as_mut().map(f))
}

impl Receiver {
    /// 管道已断开即外壳已退出，本进程随之结束。
    fn send(&mut self, notice: &Notice) {
        let sent = serde_json::to_string(notice)
            .map_err(std::io::Error::other)
            .and_then(|line| writeln!(self.out, "{line}"));
        if sent.is_err() {
            // SAFETY: 向本线程的消息队列投递退出消息。
            unsafe { PostQuitMessage(0) };
        }
    }

    fn tick(&mut self) {
        // SAFETY: 以下调用只读取全局输入状态与窗口关系。
        let sample = unsafe {
            if !IsWindow(Some(self.main)).as_bool() {
                PostQuitMessage(0);
                return;
            }
            let down = GetAsyncKeyState(i32::from(VK_LBUTTON.0)) < 0
                || GetAsyncKeyState(i32::from(VK_RBUTTON.0)) < 0;
            let mut cursor = POINT::default();
            let over_main = down && GetCursorPos(&mut cursor).is_ok() && {
                let hit = WindowFromPoint(cursor);
                hit == self.layer.hwnd || GetAncestor(hit, GA_ROOT) == self.main
            };
            (Sample { down, over_main }, cursor)
        };
        match self.tracker.step(sample.0) {
            Step::Show => match self.layer.cover(self.main, sample.1) {
                Some(rect) => {
                    let topmost = self.layer.topmost;
                    self.send(&Notice::Shown {
                        x: rect.left,
                        y: rect.top,
                        width: rect.right - rect.left,
                        height: rect.bottom - rect.top,
                        topmost,
                    });
                }
                // 主窗口的几何无法读取：按未显示处理，下一次采样重新判定。
                None => self.tracker = Tracker::default(),
            },
            Step::Hide => self.layer.hide(),
            Step::Keep => {}
        }
    }
}

unsafe extern "system" fn layer_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_TIMER {
        with_receiver(Receiver::tick);
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

fn hdrop_format() -> FORMATETC {
    FORMATETC {
        cfFormat: CF_HDROP.0,
        ptd: std::ptr::null_mut(),
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    }
}

/// 拖动的内容中各文件的绝对路径；不含文件时为空。
fn file_paths(data: &IDataObject) -> Vec<String> {
    // SAFETY: `GetData` 成功时返回的存储介质由本函数释放；`HDROP` 在释放之前有效。
    unsafe {
        let Ok(mut medium) = data.GetData(&hdrop_format()) else {
            return Vec::new();
        };
        let drop = HDROP(medium.u.hGlobal.0);
        let count = DragQueryFileW(drop, u32::MAX, None);
        let mut paths = Vec::with_capacity(count as usize);
        for index in 0..count {
            let len = DragQueryFileW(drop, index, None) as usize;
            let mut buffer = vec![0u16; len + 1];
            let written = DragQueryFileW(drop, index, Some(&mut buffer)) as usize;
            paths.push(String::from_utf16_lossy(&buffer[..written]));
        }
        ReleaseStgMedium(&mut medium);
        paths
    }
}

/// 接收时回报「复制」：来源保留原文件。来源不允许复制，或内容不含文件时不接收。
///
/// # Safety
/// `effect` 是拖放来源传入的有效指针。
unsafe fn answer(effect: *mut DROPEFFECT, files: bool) {
    if effect.is_null() {
        return;
    }
    let allowed = (*effect).0 & DROPEFFECT_COPY.0 != 0;
    *effect = if files && allowed {
        DROPEFFECT_COPY
    } else {
        DROPEFFECT_NONE
    };
}

#[implement(IDropTarget)]
struct Target;

#[allow(non_snake_case)]
impl IDropTarget_Impl for Target_Impl {
    fn DragEnter(
        &self,
        data: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        _point: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> ::windows::core::Result<()> {
        // SAFETY: `data` 在本次调用期间有效。
        let files = data
            .as_ref()
            .is_some_and(|data| unsafe { data.QueryGetData(&hdrop_format()) } == S_OK);
        with_receiver(|receiver| {
            receiver.tracker.entered();
            receiver.files = files;
            receiver.send(&Notice::Entered { files });
        });
        // SAFETY: 见 `answer`。
        unsafe { answer(effect, files) };
        Ok(())
    }

    fn DragOver(
        &self,
        _keys: MODIFIERKEYS_FLAGS,
        _point: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> ::windows::core::Result<()> {
        let files = with_receiver(|receiver| receiver.files).unwrap_or(false);
        // SAFETY: 见 `answer`。
        unsafe { answer(effect, files) };
        Ok(())
    }

    fn DragLeave(&self) -> ::windows::core::Result<()> {
        with_receiver(|receiver| receiver.tracker.left());
        Ok(())
    }

    fn Drop(
        &self,
        data: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        point: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> ::windows::core::Result<()> {
        let paths = data.as_ref().map(file_paths).unwrap_or_default();
        with_receiver(|receiver| {
            receiver.tracker.dropped();
            if !paths.is_empty() {
                receiver.send(&Notice::Dropped {
                    paths: &paths,
                    x: point.x,
                    y: point.y,
                });
            }
        });
        // SAFETY: 见 `answer`。
        unsafe { answer(effect, !paths.is_empty()) };
        Ok(())
    }
}

/// 执行接收进程的完整生命周期，不返回。退出码：0 主窗口已不存在或管道已断开；2 参数不合法；
/// 3 无法打开管道；4 初始化失败（原因已经管道交给外壳）。
pub fn run(mut args: impl Iterator<Item = String>) -> ! {
    let main = args.next().and_then(|raw| raw.parse::<isize>().ok());
    let code = match (main, args.next()) {
        (Some(main), Some(pipe)) => receive(HWND(main as *mut c_void), &pipe),
        _ => {
            eprintln!("用法：qy-computer-host {MODE} <主窗口句柄> <管道路径>");
            2
        }
    };
    std::process::exit(code)
}

fn receive(main: HWND, pipe: &str) -> i32 {
    let mut out = match std::fs::OpenOptions::new().access_mode(PIPE_ACCESS).open(pipe) {
        Ok(out) => out,
        Err(e) => {
            eprintln!("无法打开管道 {pipe}：{e}");
            return 3;
        }
    };
    // SAFETY: 窗口、接收方与消息循环都只在本线程上使用。DPI 感知模式须在创建任何窗口之前设置，
    // `OleInitialize` 会创建窗口。
    let started = unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        OleInitialize(None).and_then(|()| {
            let target: IDropTarget = Target.into();
            let layer = Layer::create(&target)?;
            if SetTimer(Some(layer.hwnd), 1, TICK_MS, None) == 0 {
                return Err(::windows::core::Error::from_win32());
            }
            Ok((target, layer))
        })
    };
    let (target, layer) = match started {
        Ok(started) => started,
        Err(e) => {
            let failed = Notice::Failed {
                message: e.to_string(),
            };
            if let Ok(line) = serde_json::to_string(&failed) {
                let _ = writeln!(out, "{line}");
            }
            return 4;
        }
    };
    RECEIVER.with(|cell| {
        *cell.borrow_mut() = Some(Receiver {
            main,
            layer,
            tracker: Tracker::default(),
            files: false,
            out,
            _target: target,
        });
    });
    with_receiver(|receiver| receiver.send(&Notice::Ready));
    // SAFETY: 本线程的消息循环。
    unsafe {
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            DispatchMessageW(&message);
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::super::test_window::{rect, Kind, TestWindow, SERIAL};
    use super::*;

    const OUTSIDE: Sample = Sample {
        down: true,
        over_main: false,
    };
    const OVER: Sample = Sample {
        down: true,
        over_main: true,
    };
    const RELEASED: Sample = Sample {
        down: false,
        over_main: false,
    };

    fn steps(tracker: &mut Tracker, samples: &[Sample]) -> Vec<Step> {
        samples.iter().map(|s| tracker.step(*s)).collect()
    }

    /// 在主窗口之外按下、按住进入主窗口时显示；拖放来源进入后松开，等到它调用 `Drop` 才隐藏。
    #[test]
    fn a_drag_from_outside_shows_the_layer_until_the_drop_arrives() {
        let mut tracker = Tracker::default();
        assert_eq!(
            steps(&mut tracker, &[RELEASED, OUTSIDE, OUTSIDE, OVER, OVER]),
            [Step::Keep, Step::Keep, Step::Keep, Step::Show, Step::Keep]
        );
        tracker.entered();
        // 松开之后来源尚未调用 `Drop`：继续显示。
        assert_eq!(
            steps(&mut tracker, &[OVER, RELEASED, RELEASED]),
            [Step::Keep, Step::Keep, Step::Keep]
        );
        tracker.dropped();
        assert_eq!(tracker.step(RELEASED), Step::Hide);
        assert_eq!(tracker.step(RELEASED), Step::Keep);
    }

    /// 在主窗口内按下的是界面自身的操作：按住期间离开再返回也不显示。
    #[test]
    fn a_press_that_starts_on_the_main_window_never_shows_the_layer() {
        let mut tracker = Tracker::default();
        assert_eq!(
            steps(&mut tracker, &[OVER, OVER, OUTSIDE, OVER, RELEASED]),
            [Step::Keep; 5]
        );
    }

    /// 按住期间指针离开主窗口且没有进行中的拖放时隐藏，返回时再次显示。
    #[test]
    fn leaving_the_main_window_hides_the_layer_and_returning_shows_it_again() {
        let mut tracker = Tracker::default();
        assert_eq!(steps(&mut tracker, &[OUTSIDE, OVER]), [Step::Keep, Step::Show]);
        tracker.entered();
        // 来源仍在接收层内（尚未调用 `DragLeave`）时不隐藏。
        assert_eq!(tracker.step(OUTSIDE), Step::Keep);
        tracker.left();
        assert_eq!(
            steps(&mut tracker, &[OUTSIDE, OUTSIDE, OVER]),
            [Step::Hide, Step::Keep, Step::Show]
        );
    }

    /// 松开之后来源始终没有调用接收方：等待到上限后隐藏，不会一直覆盖主窗口。
    #[test]
    fn a_release_without_any_callback_hides_the_layer_after_the_wait() {
        let mut tracker = Tracker::default();
        steps(&mut tracker, &[OUTSIDE, OVER]);
        let waited: Vec<Step> = (0..=ENTER_TICKS).map(|_| tracker.step(RELEASED)).collect();
        assert_eq!(waited.last(), Some(&Step::Hide));
        assert!(waited[..waited.len() - 1].iter().all(|s| *s == Step::Keep));

        let mut tracker = Tracker::default();
        steps(&mut tracker, &[OUTSIDE, OVER]);
        tracker.entered();
        let waited: Vec<Step> = (0..=DROP_TICKS).map(|_| tracker.step(RELEASED)).collect();
        assert_eq!(waited.last(), Some(&Step::Hide));
        assert!(waited[..waited.len() - 1].iter().all(|s| *s == Step::Keep));
    }

    /// 拖放来源进入时，内容含文件即回报复制；落下时把文件的绝对路径与落点写入管道。
    /// 数据对象由系统外壳按真实文件构造，与从资源管理器拖出的相同；此处直接调用接收方，不经过系统的拖放过程。
    #[test]
    fn a_dropped_file_is_reported_with_its_path_and_the_drop_point() {
        use ::windows::core::HSTRING;
        use ::windows::Win32::UI::Shell::{
            BHID_DataObject, IShellItem, SHCreateItemFromParsingName,
        };

        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../.tmp/cargo-tests");
        std::fs::create_dir_all(&root).expect("创建测试目录");
        let root = std::fs::canonicalize(root).expect("测试目录的绝对路径");
        // 规范化后的路径带 `\\?\` 前缀，去掉后与拖放数据中的路径写法一致。
        let root = root.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
        let dir = format!("{root}\\file-drop-{}", std::process::id());
        std::fs::create_dir_all(&dir).expect("创建测试目录");
        let file = format!("{dir}\\拖入 文件.txt");
        std::fs::write(&file, "x").expect("写入测试文件");
        let notices = format!("{dir}\\notices.jsonl");

        // SAFETY: 接收层与接收方只在本线程上创建与使用；数据对象在调用期间有效。
        unsafe {
            OleInitialize(None).expect("初始化 OLE");
            let target: IDropTarget = Target.into();
            let layer = Layer::create(&target).expect("创建接收层");
            let layer_window = layer.hwnd;
            RECEIVER.with(|cell| {
                *cell.borrow_mut() = Some(Receiver {
                    main: HWND::default(),
                    layer,
                    tracker: Tracker::default(),
                    files: false,
                    out: std::fs::File::create(&notices).expect("创建通报文件"),
                    _target: target.clone(),
                });
            });
            let item: IShellItem =
                SHCreateItemFromParsingName(&HSTRING::from(file.as_str()), None).expect("文件的外壳项");
            let data: IDataObject = item
                .BindToHandler(None, &BHID_DataObject)
                .expect("文件的数据对象");
            let at = POINTL { x: -1500, y: 1300 };

            // 来源允许复制与移动。
            let mut effect = DROPEFFECT(3);
            target
                .DragEnter(&data, MODIFIERKEYS_FLAGS(1), at, &mut effect)
                .expect("DragEnter");
            assert_eq!(effect, DROPEFFECT_COPY);
            let mut effect = DROPEFFECT(3);
            target
                .Drop(&data, MODIFIERKEYS_FLAGS(0), at, &mut effect)
                .expect("Drop");
            assert_eq!(effect, DROPEFFECT_COPY);
            // 来源只允许移动时不接收。
            let mut effect = DROPEFFECT(2);
            target
                .DragOver(MODIFIERKEYS_FLAGS(1), at, &mut effect)
                .expect("DragOver");
            assert_eq!(effect, DROPEFFECT_NONE);

            RECEIVER.with(|cell| cell.borrow_mut().take());
            let _ = ::windows::Win32::System::Ole::RevokeDragDrop(layer_window);
            let _ = ::windows::Win32::UI::WindowsAndMessaging::DestroyWindow(layer_window);
        }

        let written = std::fs::read_to_string(&notices).expect("读取通报");
        let lines: Vec<serde_json::Value> = written
            .lines()
            .map(|line| serde_json::from_str(line).expect("通报是一行 JSON"))
            .collect();
        assert_eq!(
            lines,
            vec![
                serde_json::json!({ "type": "entered", "files": true }),
                serde_json::json!({ "type": "dropped", "paths": [file], "x": -1500, "y": 1300 }),
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn hit(x: i32, y: i32) -> HWND {
        // SAFETY: 只读取指定位置的窗口。
        unsafe { WindowFromPoint(POINT { x, y }) }
    }

    /// 接收层显示后覆盖主窗口的客户区，指针处查找到的窗口是接收层；原本位于主窗口之上的窗口仍在接收层之上；
    /// 隐藏后查找到的是主窗口。接收层可以登记为 OLE 接收方。
    #[test]
    fn the_layer_sits_directly_above_the_main_window() {
        let _serial = SERIAL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let (x, y) = (-23_000, -23_000);
        let main = TestWindow::open(Kind::Tool, rect(x, y, 300, 200), 0x0000_00FF, None);
        let above = TestWindow::open(Kind::Tool, rect(x + 200, y + 50, 200, 100), 0x0000_FF00, None);
        assert_eq!(hit(x + 50, y + 50), main.hwnd);
        assert_eq!(hit(x + 250, y + 100), above.hwnd);

        // SAFETY: 接收层只在本线程上创建与使用；定位与显示本线程的窗口不需要消息循环。
        unsafe {
            OleInitialize(None).expect("初始化 OLE");
            let target: IDropTarget = Target.into();
            let mut layer = Layer::create(&target).expect("创建接收层并登记接收方");

            let covered = layer
                .cover(main.hwnd, POINT { x: x + 50, y: y + 50 })
                .expect("显示接收层");
            assert_eq!(
                (covered.left, covered.top, covered.right, covered.bottom),
                (x, y, x + 300, y + 200)
            );
            assert!(!layer.topmost);
            assert_eq!(hit(x + 50, y + 50), layer.hwnd);
            assert_eq!(hit(x + 250, y + 100), above.hwnd);

            layer.hide();
            assert_eq!(hit(x + 50, y + 50), main.hwnd);

            // 再次显示：接收层仍紧邻主窗口之上。
            layer
                .cover(main.hwnd, POINT { x: x + 50, y: y + 50 })
                .expect("再次显示接收层");
            assert_eq!(hit(x + 50, y + 50), layer.hwnd);
            assert_eq!(hit(x + 250, y + 100), above.hwnd);
            layer.hide();
            let _ = ::windows::Win32::System::Ole::RevokeDragDrop(layer.hwnd);
            let _ = ::windows::Win32::UI::WindowsAndMessaging::DestroyWindow(layer.hwnd);
        }
    }
}
