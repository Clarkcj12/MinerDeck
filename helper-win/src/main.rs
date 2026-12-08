//! minerdeck-ctrlc — four small jobs Node can't do cleanly on Windows:
//!
//!   minerdeck-ctrlc stop <pid>
//!       Deliver Ctrl+C to the console <pid> is attached to, as if the key were pressed in its
//!       window, so a miner stops cleanly and restores the GPU clocks it set.
//!
//!   minerdeck-ctrlc launch <exe> [args...]
//!       Start a miner in its own hidden console with Ctrl+C *enabled*, print its PID, and exit.
//!       Windows lets processes inherit "ignore Ctrl+C" from whoever started them, and a miner
//!       that ignores Ctrl+C can only be force-killed (leaving clocks locked). Launching through
//!       here guarantees the clean stop works no matter how MinerDeck itself was started.
//!       Tries to break away from the caller's job object so the miner outlives the dashboard.
//!
//!   minerdeck-ctrlc list <exe1> [exe2...]
//!       List running processes whose image name matches any given name (case-insensitive) via
//!       CreateToolhelp32Snapshot, printing "<pid> <ppid> <name>" per line (~1 ms vs PowerShell).
//!
//!   minerdeck-ctrlc keep-awake
//!       Hold SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) until stdin closes
//!       (so the display may turn off, idle system sleep is prevented, and a parent crash releases
//!       the lock automatically).
//!
//! Exit codes: 0 ok · 2 attach failed (process gone / no console / access denied)
//!             3 send failed · 4 launch failed · 5 list failed · 6 keep-awake failed · 64 bad usage
//! No dependencies — kernel32 calls and std only.

#[cfg(windows)]
mod win {
    #[repr(C)]
    pub struct ProcessEntry32W {
        pub dw_size: u32,
        pub cnt_usage: u32,
        pub th32_process_id: u32,
        pub th32_default_heap_id: usize,
        pub th32_module_id: u32,
        pub cnt_threads: u32,
        pub th32_parent_process_id: u32,
        pub pc_pri_class_base: i32,
        pub dw_flags: u32,
        pub sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn FreeConsole() -> i32;
        pub fn AttachConsole(process_id: u32) -> i32;
        pub fn SetConsoleCtrlHandler(handler: *const core::ffi::c_void, add: i32) -> i32;
        pub fn GenerateConsoleCtrlEvent(ctrl_event: u32, process_group_id: u32) -> i32;
        pub fn GetStdHandle(std_handle: u32) -> *mut core::ffi::c_void;
        pub fn SetHandleInformation(handle: *mut core::ffi::c_void, mask: u32, flags: u32) -> i32;
        pub fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> *mut core::ffi::c_void;
        pub fn Process32FirstW(snap: *mut core::ffi::c_void, pe: *mut ProcessEntry32W) -> i32;
        pub fn Process32NextW(snap: *mut core::ffi::c_void, pe: *mut ProcessEntry32W) -> i32;
        pub fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
        pub fn SetThreadExecutionState(es_flags: u32) -> u32;
    }
    pub const CTRL_C_EVENT: u32 = 0;
    pub const STD_INPUT_HANDLE: u32 = -10i32 as u32;
    pub const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    pub const STD_ERROR_HANDLE: u32 = -12i32 as u32;
    pub const HANDLE_FLAG_INHERIT: u32 = 1;
    pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    pub const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    pub const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    pub const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
    pub const ES_CONTINUOUS: u32 = 0x8000_0000;
}

#[cfg(windows)]
fn usage() -> ! {
    eprintln!(
        "usage: minerdeck-ctrlc stop <pid>\n       minerdeck-ctrlc launch <exe> [args...]\n       minerdeck-ctrlc list <exe1> [exe2...]\n       minerdeck-ctrlc keep-awake"
    );
    std::process::exit(64);
}

#[cfg(windows)]
fn stop(pid: u32) -> ! {
    // SAFETY: plain Win32 calls with valid arguments; no pointers are dereferenced.
    unsafe {
        win::FreeConsole();
        if win::AttachConsole(pid) == 0 {
            std::process::exit(2);
        }
        // Ignore Ctrl+C ourselves so only the target's console processes receive it.
        win::SetConsoleCtrlHandler(core::ptr::null(), 1);
        let sent = win::GenerateConsoleCtrlEvent(win::CTRL_C_EVENT, 0);
        std::thread::sleep(std::time::Duration::from_millis(500));
        win::FreeConsole();
        std::process::exit(if sent != 0 { 0 } else { 3 });
    }
}

#[cfg(windows)]
fn list(names: &[String]) -> ! {
    let want: Vec<String> = names.iter().map(|s| s.to_ascii_lowercase()).collect();
    // SAFETY: ProcessEntry32W is properly initialized with dw_size and lives across calls;
    // the snapshot handle is validated against INVALID_HANDLE_VALUE and always closed.
    unsafe {
        let snap = win::CreateToolhelp32Snapshot(win::TH32CS_SNAPPROCESS, 0);
        if snap.is_null() || snap as isize == -1 {
            std::process::exit(5);
        }
        let mut pe: win::ProcessEntry32W = core::mem::zeroed();
        pe.dw_size = core::mem::size_of::<win::ProcessEntry32W>() as u32;
        if win::Process32FirstW(snap, &mut pe) != 0 {
            loop {
                let len = pe
                    .sz_exe_file
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(pe.sz_exe_file.len());
                let exe = String::from_utf16_lossy(&pe.sz_exe_file[..len]);
                if want.is_empty() || want.iter().any(|w| w == &exe.to_ascii_lowercase()) {
                    println!("{} {} {}", pe.th32_process_id, pe.th32_parent_process_id, exe);
                }
                if win::Process32NextW(snap, &mut pe) == 0 {
                    break;
                }
            }
        }
        win::CloseHandle(snap);
    }
    std::process::exit(0);
}

#[cfg(windows)]
fn launch(exe: &str, args: &[String]) -> ! {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    // SAFETY: clears the inherited "ignore Ctrl+C" flag (the child inherits the cleared state),
    // and stops our own stdio handles from leaking into the miner — otherwise whoever reads the
    // PID we print would wait until the miner exits, because the miner would hold the pipe open.
    unsafe {
        win::SetConsoleCtrlHandler(core::ptr::null(), 0);
        for h in [win::STD_INPUT_HANDLE, win::STD_OUTPUT_HANDLE, win::STD_ERROR_HANDLE] {
            let handle = win::GetStdHandle(h);
            if !handle.is_null() && handle as isize != -1 {
                win::SetHandleInformation(handle, win::HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
    let cwd = std::path::Path::new(exe).parent().map(|p| p.to_path_buf());
    let build = |flags: u32| {
        let mut c = Command::new(exe);
        c.args(args)
            .creation_flags(flags)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(d) = &cwd {
            c.current_dir(d);
        }
        c
    };
    // Prefer breaking away from our caller's job (so closing the dashboard doesn't kill the
    // miner); fall back if the job doesn't allow breakaway.
    let child = build(win::CREATE_NO_WINDOW | win::CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| build(win::CREATE_NO_WINDOW).spawn());
    match child {
        Ok(c) => {
            println!("{}", c.id());
            std::process::exit(0);
        }
        Err(e) => {
            eprintln!("launch failed: {e}");
            std::process::exit(4);
        }
    }
}

#[cfg(windows)]
fn keep_awake() -> ! {
    use std::io::{Read, Write};
    // SAFETY: SetThreadExecutionState takes a plain bitmask and affects only this thread.
    let prev = unsafe { win::SetThreadExecutionState(win::ES_CONTINUOUS | win::ES_SYSTEM_REQUIRED) };
    if prev == 0 {
        eprintln!("SetThreadExecutionState failed");
        std::process::exit(6);
    }
    let _ = writeln!(std::io::stdout(), "ok");
    let _ = std::io::stdout().flush();
    // Block until parent closes stdin (or dies); exit releases the execution state cleanly.
    let mut buf = [0u8; 64];
    let mut stdin = std::io::stdin();
    loop {
        match stdin.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
    unsafe {
        win::SetThreadExecutionState(win::ES_CONTINUOUS);
    }
    std::process::exit(0);
}

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("stop") => match args.get(1).and_then(|s| s.parse::<u32>().ok()) {
            Some(pid) if pid > 0 => stop(pid),
            _ => usage(),
        },
        Some("launch") if args.len() >= 2 => launch(&args[1], &args[2..]),
        Some("list") if args.len() >= 2 => list(&args[1..]),
        Some("keep-awake") => keep_awake(),
        _ => usage(),
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("minerdeck-ctrlc is Windows-only; on Linux MinerDeck uses SIGINT directly.");
    std::process::exit(64);
}
