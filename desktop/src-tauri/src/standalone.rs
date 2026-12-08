//! Phase 2 Standalone Local Engine Manager (Mode C · Zero-Docker All-in-One).
//!
//! Orchestrates an embedded portable PostgreSQL 17 (with `pg_trgm`) + DaMail Node.js 22 Server
//! completely silently on Windows (`CREATE_NO_WINDOW` on every child process), with:
//! - Dual Windows DPAPI encrypted secrets (`master_key.dpapi` + `pg_pass.dpapi`), zero plaintext secrets on disk
//! - Strict loopback binding (`HOST=127.0.0.1`, `listen_addresses='127.0.0.1'`)
//! - Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) so `node.exe` never leaks as an orphan
//! - Graceful stdin-driven `SIGINT` drain for Node.js + `pg_ctl stop -m fast` for PostgreSQL
//! - Crash self-healing for stale `postmaster.pid` or orphaned `pgdata` instances
//! - Redacted 300-line log ring buffer + rolling log files

use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::Rng;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};

use crate::cookie_jar::{dpapi_decrypt, dpapi_encrypt};
use crate::updates::DESKTOP_REPO;
use crate::win;

pub const STANDALONE_PROFILE_ID: &str = "__standalone__";
pub const DEFAULT_STANDALONE_PORT: u16 = 8787;
pub const DEFAULT_PG_PORT: u16 = 55432;
const MAX_LOG_LINES: usize = 300;
const MAX_LOG_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB per rolling log file

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const PG_PASSWORD_ALPHABET: &[u8] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StandaloneStatus {
    Stopped,
    InitializingDb,
    StartingPostgres,
    StartingServer,
    Running {
        port: u16,
        pg_port: u16,
        pid: u32,
        mcp_url: String,
        started_at: u64,
    },
    Stopping,
    Error {
        stage: String,
        message: String,
    },
}

impl Default for StandaloneStatus {
    fn default() -> Self {
        Self::Stopped
    }
}

impl StandaloneStatus {
    pub fn running_base_url(&self) -> Option<String> {
        match self {
            Self::Running { port, .. } => Some(format!("http://127.0.0.1:{port}")),
            _ => None,
        }
    }

    pub fn is_running(&self) -> bool {
        matches!(self, Self::Running { .. })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneInfo {
    pub status: StandaloneStatus,
    pub runtime_available: bool,
    pub runtime_error: Option<String>,
    pub configured_port: u16,
    pub data_dir: String,
    pub data_size_bytes: u64,
    pub mcp_url: String,
    pub has_master_key: bool,
}

#[derive(Debug, Clone)]
pub struct StandaloneRuntimePaths {
    pub root: PathBuf,
    pub node_exe: PathBuf,
    pub bootstrap_mjs: PathBuf,
    pub server_index_js: PathBuf,
    pub pg_bin: PathBuf,
    pub initdb_exe: PathBuf,
    pub pg_ctl_exe: PathBuf,
    pub pg_isready_exe: PathBuf,
    pub createdb_exe: PathBuf,
    pub postgres_exe: PathBuf,
}

impl StandaloneRuntimePaths {
    pub fn from_root(root: PathBuf) -> Result<Self, String> {
        let root = strip_windows_verbatim_prefix(&root);
        let node_exe = root.join("node").join("node.exe");
        let bootstrap_mjs = root.join("standalone-bootstrap.mjs");
        let server_index_js = root.join("server").join("index.js");
        let drizzle_dir = root.join("server").join("drizzle");
        let pg_bin = root.join("pgsql").join("bin");
        let initdb_exe = pg_bin.join("initdb.exe");
        let pg_ctl_exe = pg_bin.join("pg_ctl.exe");
        let pg_isready_exe = pg_bin.join("pg_isready.exe");
        let createdb_exe = pg_bin.join("createdb.exe");
        let postgres_exe = pg_bin.join("postgres.exe");
        let pg_trgm_dll = root.join("pgsql").join("lib").join("pg_trgm.dll");
        let pg_bki = root.join("pgsql").join("share").join("postgres.bki");

        let required = [
            ("node/node.exe", &node_exe),
            ("standalone-bootstrap.mjs", &bootstrap_mjs),
            ("server/index.js", &server_index_js),
            ("server/drizzle", &drizzle_dir),
            ("pgsql/bin/initdb.exe", &initdb_exe),
            ("pgsql/bin/pg_ctl.exe", &pg_ctl_exe),
            ("pgsql/bin/pg_isready.exe", &pg_isready_exe),
            ("pgsql/bin/createdb.exe", &createdb_exe),
            ("pgsql/bin/postgres.exe", &postgres_exe),
            ("pgsql/lib/pg_trgm.dll", &pg_trgm_dll),
            ("pgsql/share/postgres.bki", &pg_bki),
        ];

        for (label, path) in required {
            if !path.exists() {
                return Err(format!("缺少本机运行组件：{label}"));
            }
        }

        Ok(Self {
            root,
            node_exe,
            bootstrap_mjs,
            server_index_js,
            pg_bin,
            initdb_exe,
            pg_ctl_exe,
            pg_isready_exe,
            createdb_exe,
            postgres_exe,
        })
    }

    pub fn discover(resource_dir: Option<&Path>) -> Result<Self, String> {
        let mut candidates: Vec<PathBuf> = Vec::new();

        if let Some(res) = resource_dir {
            candidates.push(res.join("standalone"));
            candidates.push(res.join("resources").join("standalone"));
        }

        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                candidates.push(exe_dir.join("standalone"));
                candidates.push(exe_dir.join("resources").join("standalone"));
                #[cfg(debug_assertions)]
                if let Some(parent1) = exe_dir.parent() {
                    if let Some(parent2) = parent1.parent() {
                        candidates.push(parent2.join("resources").join("standalone"));
                    }
                }
            }
        }

        #[cfg(debug_assertions)]
        if let Some(manifest_dir) = option_env!("CARGO_MANIFEST_DIR") {
            candidates.push(
                PathBuf::from(manifest_dir)
                    .join("resources")
                    .join("standalone"),
            );
        }

        let mut last_err = "未找到内置本机运行时目录（standalone）".to_string();
        for dir in candidates {
            if !dir.exists() {
                continue;
            }
            match Self::from_root(dir) {
                Ok(found) => return Ok(found),
                Err(err) => last_err = err,
            }
        }

        Err(format!(
            "当前构建未包含完整本机运行时（{last_err}）。请运行 `pnpm run prepare:runtime` 或安装正式离线一体机安装包。"
        ))
    }
}

/// Windows-only RAII wrapper for a Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
/// Guarantees `node.exe` is immediately terminated by the kernel if `damail-desktop.exe` crashes or is killed.
#[derive(Debug)]
struct JobObjectGuard {
    #[cfg(target_os = "windows")]
    raw_handle: isize,
}

impl JobObjectGuard {
    #[cfg(target_os = "windows")]
    fn create() -> Result<Self, String> {
        use windows::core::PCWSTR;
        use windows::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        unsafe {
            let handle = CreateJobObjectW(None, PCWSTR::null())
                .map_err(|e| format!("创建 Windows Job Object 失败: {e}"))?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if let Err(e) = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) {
                let _ = windows::Win32::Foundation::CloseHandle(handle);
                return Err(format!("配置 Windows Job Object 失败: {e}"));
            }
            Ok(Self {
                raw_handle: handle.0 as isize,
            })
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn create() -> Result<Self, String> {
        Ok(Self {})
    }

    #[cfg(target_os = "windows")]
    fn assign_pid(&self, pid: u32) -> Result<(), String> {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::AssignProcessToJobObject;
        use windows::Win32::System::Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
        };

        if self.raw_handle == 0 {
            return Err("无效的 Job Object 句柄".into());
        }
        unsafe {
            let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
                .map_err(|e| format!("打开子进程句柄失败 (PID {pid}): {e}"))?;
            let job = HANDLE(self.raw_handle as *mut core::ffi::c_void);
            let res = AssignProcessToJobObject(job, proc_handle);
            let _ = CloseHandle(proc_handle);
            res.map_err(|e| format!("绑定子进程到 Job Object 失败 (PID {pid}): {e}"))
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn assign_pid(&self, _pid: u32) -> Result<(), String> {
        Ok(())
    }
}

impl Drop for JobObjectGuard {
    fn drop(&mut self) {
        #[cfg(target_os = "windows")]
        if self.raw_handle != 0 {
            unsafe {
                let handle = windows::Win32::Foundation::HANDLE(
                    self.raw_handle as *mut core::ffi::c_void,
                );
                let _ = windows::Win32::Foundation::CloseHandle(handle);
            }
            self.raw_handle = 0;
        }
    }
}

/// RAII temporary secret file (used strictly during `initdb --pwfile=...`); overwrites with zeros & unlinks on drop.
struct TempSecretFile {
    path: PathBuf,
}

impl TempSecretFile {
    fn create(dir: &Path, secret: &str) -> Result<Self, String> {
        fs::create_dir_all(dir)
            .map_err(|e| format!("无法创建临时密钥目录 {}: {e}", dir.display()))?;
        let mut rnd = [0u8; 8];
        rand::rng().fill_bytes(&mut rnd);
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let path = dir.join(format!(".initdb_pw_{suffix}.tmp"));
        fs::write(&path, format!("{secret}\n"))
            .map_err(|e| format!("写入临时初始化口令文件失败: {e}"))?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempSecretFile {
    fn drop(&mut self) {
        if self.path.exists() {
            if let Ok(meta) = fs::metadata(&self.path) {
                let zeros = vec![0u8; meta.len().min(4096) as usize];
                let _ = fs::write(&self.path, &zeros);
            }
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Construct a hidden `std::process::Command` (`CREATE_NO_WINDOW` on Windows — zero console flash).
fn new_hidden_std_cmd(exe: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new(exe);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Construct a hidden `tokio::process::Command` (`CREATE_NO_WINDOW` on Windows — zero console flash).
fn new_hidden_tokio_cmd(exe: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(exe);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Build an augmented `PATH` with `pgsql/bin` prepended so PostgreSQL DLLs always resolve cleanly.
fn build_pg_path_env(pg_bin: &Path) -> std::ffi::OsString {
    let existing = std::env::var_os("PATH").unwrap_or_default();
    let mut parts = vec![pg_bin.to_path_buf()];
    parts.extend(std::env::split_paths(&existing));
    std::env::join_paths(parts).unwrap_or_else(|_| pg_bin.as_os_str().to_os_string())
}

/// Strip Windows verbatim extended-length prefix (`\\?\` / `\\?\UNC\`) returned by Tauri's
/// `resource_dir()` / `fs::canonicalize()`. PostgreSQL's `initdb.exe` / `pg_ctl.exe` normalize
/// backslashes to forward slashes (`//?/C:/...`), which breaks `popen()` / `CreateProcess` lookups.
pub fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

/// Resolve an existing directory path to its Windows 8.3 short ASCII path when it contains non-ASCII
/// characters (protects PostgreSQL ANSI-codepage tools on localized Windows usernames), falling back
/// transparently to the original path if 8.3 names are disabled.
fn pg_safe_path(path: &Path) -> PathBuf {
    let cleaned = strip_windows_verbatim_prefix(path);
    #[cfg(target_os = "windows")]
    {
        if cleaned.to_string_lossy().is_ascii() {
            return cleaned;
        }
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::GetShortPathNameW;

        let wide: Vec<u16> = cleaned
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let needed = unsafe { GetShortPathNameW(PCWSTR(wide.as_ptr()), None) };
        if needed > 0 {
            let mut buf = vec![0u16; needed as usize];
            let written = unsafe { GetShortPathNameW(PCWSTR(wide.as_ptr()), Some(&mut buf)) };
            if written > 0 && (written as usize) < buf.len() {
                let short = std::ffi::OsString::from_wide(&buf[..written as usize]);
                return strip_windows_verbatim_prefix(&PathBuf::from(short));
            }
        }
    }
    cleaned
}

/// Generate a 32-byte (64 lowercase hex char) CSPRNG master key.
pub fn generate_master_key_hex() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Generate a URL-safe alphanumeric CSPRNG PostgreSQL password (default 32 chars, zero URI escaping ambiguity).
pub fn generate_url_safe_password(len: usize) -> String {
    let mut rng = rand::rng();
    let mut out = String::with_capacity(len);
    for _ in 0..len {
        let idx = (rng.next_u32() as usize) % PG_PASSWORD_ALPHABET.len();
        out.push(PG_PASSWORD_ALPHABET[idx] as char);
    }
    out
}

/// Validate a user-configured standalone HTTP port (`1024..=65535`).
pub fn validate_standalone_port(port: u16) -> Result<u16, String> {
    if port < 1024 {
        return Err("端口必须在 1024 到 65535 之间（避开系统保留端口）".into());
    }
    Ok(port)
}

/// Check if a specific `127.0.0.1:<port>` TCP port is currently free to bind.
pub fn is_loopback_port_available(port: u16) -> bool {
    TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_ok()
}

/// Pick a free loopback port for embedded PostgreSQL, preferring `preferred` (e.g. `55432`).
pub fn pick_available_pg_port(preferred: u16) -> Result<u16, String> {
    if is_loopback_port_available(preferred) {
        return Ok(preferred);
    }
    for offset in 1..=100u16 {
        if let Some(candidate) = preferred.checked_add(offset) {
            if is_loopback_port_available(candidate) {
                return Ok(candidate);
            }
        }
    }
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .map_err(|e| format!("无法为内置数据库分配本地回环端口: {e}"))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("获取本地数据库端口失败: {e}"))
}

/// Strip ANSI terminal escape sequences and redact sensitive secrets (`MASTER_KEY`, `pg_pass`,
/// `postgres://user:pass@`, env assignments) from any log line.
pub fn sanitize_log_line(line: &str, secrets: &[&str]) -> String {
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);

    // Strip ANSI CSI (e.g. `\x1b[32m200\x1b[0m`) and OSC sequences so UI log viewers render cleanly
    static ANSI_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let ansi_re = ANSI_RE.get_or_init(|| {
        Regex::new(r"\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))").unwrap()
    });
    let mut out = ansi_re.replace_all(trimmed, "").into_owned();

    for secret in secrets {
        if secret.len() >= 8 && out.contains(secret) {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    // Redact postgres://user:pass@host and MASTER_KEY=... patterns defensively
    static PG_URI_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let pg_re = PG_URI_RE
        .get_or_init(|| Regex::new(r"(?i)(postgres(?:ql)?://[^:\s/@]+:)([^@\s]+)(@)").unwrap());
    out = pg_re.replace_all(&out, "${1}[REDACTED]${3}").into_owned();

    static KEY_ENV_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let key_re = KEY_ENV_RE
        .get_or_init(|| Regex::new(r"(?i)(MASTER_KEY|PGPASSWORD)\s*=\s*[^\s,;]+").unwrap());
    out = key_re.replace_all(&out, "${1}=[REDACTED]").into_owned();

    out
}

/// Load or create DPAPI-encrypted `master_key.dpapi` (64 lowercase hex chars). Never writes plaintext `master.key`.
pub fn ensure_dpapi_master_key(standalone_dir: &Path) -> Result<String, String> {
    let path = standalone_dir.join("master_key.dpapi");
    if path.exists() {
        let raw = fs::read(&path).map_err(|e| format!("读取主密钥文件失败: {e}"))?;
        let plain = dpapi_decrypt(&raw)?;
        let key = String::from_utf8(plain)
            .map_err(|_| "主密钥文件格式受损".to_string())?
            .trim()
            .to_string();
        if key.len() == 64 && key.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(key);
        }
        return Err("主密钥长度无效（预期 64 位十六进制字符）".into());
    }

    fs::create_dir_all(standalone_dir)
        .map_err(|e| format!("创建本机引擎目录失败: {e}"))?;
    let key = generate_master_key_hex();
    let encrypted = dpapi_encrypt(key.as_bytes())?;
    let tmp = path.with_extension("dpapi.tmp");
    fs::write(&tmp, encrypted).map_err(|e| format!("写入主密钥临时文件失败: {e}"))?;
    if let Err(err) = win::atomic_replace_file(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(key)
}

/// Load or create DPAPI-encrypted `pg_pass.dpapi` (32-char URL-safe alphanumeric).
pub fn ensure_dpapi_pg_password(standalone_dir: &Path) -> Result<String, String> {
    let path = standalone_dir.join("pg_pass.dpapi");
    if path.exists() {
        let raw = fs::read(&path).map_err(|e| format!("读取数据库密钥文件失败: {e}"))?;
        let plain = dpapi_decrypt(&raw)?;
        let pass = String::from_utf8(plain)
            .map_err(|_| "数据库密钥文件格式受损".to_string())?
            .trim()
            .to_string();
        if !pass.is_empty() {
            return Ok(pass);
        }
    }

    fs::create_dir_all(standalone_dir)
        .map_err(|e| format!("创建本机引擎目录失败: {e}"))?;
    let pass = generate_url_safe_password(32);
    let encrypted = dpapi_encrypt(pass.as_bytes())?;
    let tmp = path.with_extension("dpapi.tmp");
    fs::write(&tmp, encrypted).map_err(|e| format!("写入数据库密钥临时文件失败: {e}"))?;
    if let Err(err) = win::atomic_replace_file(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(pass)
}

/// Compute recursive disk usage of a directory (best-effort; returns 0 on missing dir).
pub fn compute_dir_size(path: &Path) -> u64 {
    if !path.exists() {
        return 0;
    }
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = fs::read_dir(&cur) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    total
}

fn append_rolling_log(log_file: &Path, line: &str) {
    if let Some(parent) = log_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(log_file) {
        if meta.len() >= MAX_LOG_FILE_BYTES {
            let rotated = log_file.with_extension("1.log");
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(log_file, &rotated);
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_file) {
        let _ = writeln!(f, "{line}");
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn time_stamp_hms() -> String {
    let secs = now_epoch_secs() % 86400;
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    let s = secs % 60;
    format!("{h:02}:{m:02}:{s:02}")
}

#[derive(Default)]
struct LogStore {
    lines: VecDeque<String>,
    secrets: Vec<String>,
    log_file: Option<PathBuf>,
}

impl LogStore {
    fn set_context(&mut self, secrets: Vec<String>, log_file: PathBuf) {
        self.secrets = secrets;
        self.log_file = Some(log_file);
    }

    fn push(&mut self, source: &str, raw_line: &str) {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            return;
        }
        let secret_refs: Vec<&str> = self.secrets.iter().map(|s| s.as_str()).collect();
        let safe = sanitize_log_line(trimmed, &secret_refs);
        let formatted = format!("[{}] [{}] {}", time_stamp_hms(), source, safe);
        if self.lines.len() >= MAX_LOG_LINES {
            self.lines.pop_front();
        }
        self.lines.push_back(formatted.clone());
        if let Some(ref file) = self.log_file {
            append_rolling_log(file, &formatted);
        }
    }

    fn snapshot(&self) -> Vec<String> {
        self.lines.iter().cloned().collect()
    }
}

struct RunningHandles {
    node_child: Child,
    node_stdin: Option<ChildStdin>,
    _job: Option<JobObjectGuard>,
    pgdata_dir: PathBuf,
    pg_ctl_exe: PathBuf,
    pg_bin_dir: PathBuf,
    port: u16,
    pg_port: u16,
    pid: u32,
}

type StatusCallback = Arc<dyn Fn(&StandaloneStatus) + Send + Sync>;

pub struct StandaloneManager {
    default_base_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    lifecycle_lock: tokio::sync::Mutex<()>,
    status: Arc<Mutex<StandaloneStatus>>,
    logs: Arc<Mutex<LogStore>>,
    running: Arc<Mutex<Option<RunningHandles>>>,
    on_status_change: Mutex<Option<StatusCallback>>,
}

impl StandaloneManager {
    pub fn new(default_base_dir: PathBuf, resource_dir: Option<PathBuf>) -> Self {
        Self {
            default_base_dir,
            resource_dir,
            lifecycle_lock: tokio::sync::Mutex::new(()),
            status: Arc::new(Mutex::new(StandaloneStatus::Stopped)),
            logs: Arc::new(Mutex::new(LogStore::default())),
            running: Arc::new(Mutex::new(None)),
            on_status_change: Mutex::new(None),
        }
    }

    pub fn set_status_callback(&self, cb: StatusCallback) {
        *self.on_status_change.lock().unwrap() = Some(cb);
    }

    pub fn status(&self) -> StandaloneStatus {
        self.status.lock().unwrap().clone()
    }

    pub fn running_base_url(&self) -> Option<String> {
        self.status.lock().unwrap().running_base_url()
    }

    pub fn logs(&self) -> Vec<String> {
        self.logs.lock().unwrap().snapshot()
    }

    pub fn resolve_data_dir(&self, custom_dir: Option<&str>) -> PathBuf {
        let dir = custom_dir
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.default_base_dir.clone());
        strip_windows_verbatim_prefix(&dir)
    }

    pub fn info(&self, configured_port: u16, custom_dir: Option<&str>) -> StandaloneInfo {
        let runtime = StandaloneRuntimePaths::discover(self.resource_dir.as_deref());
        let data_dir = self.resolve_data_dir(custom_dir);
        let status = self.status();
        let active_port = match &status {
            StandaloneStatus::Running { port, .. } => *port,
            _ => configured_port,
        };
        let has_master_key = data_dir.join("master_key.dpapi").exists();
        StandaloneInfo {
            status,
            runtime_available: runtime.is_ok(),
            runtime_error: runtime.err(),
            configured_port,
            data_dir: data_dir.to_string_lossy().into_owned(),
            data_size_bytes: compute_dir_size(&data_dir),
            mcp_url: format!("http://127.0.0.1:{active_port}/mcp"),
            has_master_key,
        }
    }

    pub fn export_master_key(&self, custom_dir: Option<&str>) -> Result<String, String> {
        let base_dir = self.resolve_data_dir(custom_dir);
        ensure_dpapi_master_key(&base_dir)
    }

    fn set_status(&self, next: StandaloneStatus) {
        *self.status.lock().unwrap() = next.clone();
        if let Some(cb) = self.on_status_change.lock().unwrap().as_ref() {
            cb(&next);
        }
    }

    fn push_log(&self, source: &str, line: &str) {
        self.logs.lock().unwrap().push(source, line);
    }

    /// Start the standalone PostgreSQL 17 + DaMail Node.js 22 stack.
    /// Idempotent when already running on the same port.
    pub async fn start(
        &self,
        configured_port: u16,
        custom_dir: Option<&str>,
    ) -> Result<StandaloneStatus, String> {
        let _guard = self.lifecycle_lock.lock().await;
        let port = validate_standalone_port(configured_port)?;

        // If already running on the requested port and child process is still alive, return immediately.
        {
            let mut run_guard = self.running.lock().unwrap();
            if let Some(ref mut handles) = *run_guard {
                let alive = matches!(handles.node_child.try_wait(), Ok(None));
                if alive && handles.port == port {
                    return Ok(self.status());
                }
            }
        }

        // If running on a different port or dead child lingering, stop cleanly first.
        if self.running.lock().unwrap().is_some() {
            self.stop_inner().await;
        }

        let runtime = match StandaloneRuntimePaths::discover(self.resource_dir.as_deref()) {
            Ok(r) => r,
            Err(err) => {
                self.set_status(StandaloneStatus::Error {
                    stage: "runtime_missing".into(),
                    message: err.clone(),
                });
                return Err(err);
            }
        };

        let base_dir = self.resolve_data_dir(custom_dir);
        let pgdata_dir = base_dir.join("pgdata");
        let mail_data_dir = base_dir.join("data");
        let logs_dir = base_dir.join("logs");

        // Pre-flight port availability check before touching PG
        if !is_loopback_port_available(port) {
            let msg = format!(
                "本机端口 {port} 已被其他程序占用，请在设置中更换本机服务端口后重试。"
            );
            self.push_log("engine", &msg);
            self.set_status(StandaloneStatus::Error {
                stage: "port_conflict".into(),
                message: msg.clone(),
            });
            return Err(msg);
        }

        // Stage 1: Prepare directories & DPAPI secrets & initdb (if first launch)
        self.set_status(StandaloneStatus::InitializingDb);
        for d in [&base_dir, &pgdata_dir, &mail_data_dir, &logs_dir] {
            if let Err(e) = fs::create_dir_all(d) {
                let msg = format!("无法创建数据目录 {}: {e}", d.display());
                self.set_status(StandaloneStatus::Error {
                    stage: "init_dir".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
        }

        let master_key = match ensure_dpapi_master_key(&base_dir) {
            Ok(k) => k,
            Err(e) => {
                self.set_status(StandaloneStatus::Error {
                    stage: "secrets".into(),
                    message: e.clone(),
                });
                return Err(e);
            }
        };
        let pg_pass = match ensure_dpapi_pg_password(&base_dir) {
            Ok(p) => p,
            Err(e) => {
                self.set_status(StandaloneStatus::Error {
                    stage: "secrets".into(),
                    message: e.clone(),
                });
                return Err(e);
            }
        };

        let server_log_file = logs_dir.join("server.log");
        let pg_log_file = logs_dir.join("postgres.log");
        self.logs.lock().unwrap().set_context(
            vec![master_key.clone(), pg_pass.clone()],
            server_log_file,
        );
        self.push_log(
            "engine",
            &format!(
                "Starting DaMail standalone engine (port={}, dataDir={})",
                port,
                base_dir.display()
            ),
        );

        let safe_pgdata = pg_safe_path(&pgdata_dir);
        // Resolve the already-created parent `logs_dir` to 8.3 short path first, because
        // `GetShortPathNameW` returns 0 for a not-yet-created `postgres.log` file.
        let safe_pg_log = pg_safe_path(&logs_dir).join("postgres.log");
        let pg_path_env = build_pg_path_env(&runtime.pg_bin);

        // Initialize PostgreSQL cluster on first launch
        if !pgdata_dir.join("PG_VERSION").exists() {
            self.push_log("pg", "First launch detected; initializing PostgreSQL 17 cluster...");
            // Clean any partial leftovers in pgdata from a previously interrupted initdb
            if let Ok(entries) = fs::read_dir(&pgdata_dir) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        let _ = fs::remove_dir_all(&p);
                    } else {
                        let _ = fs::remove_file(&p);
                    }
                }
            }

            let pw_guard = match TempSecretFile::create(&base_dir, &pg_pass) {
                Ok(g) => g,
                Err(e) => {
                    self.set_status(StandaloneStatus::Error {
                        stage: "initdb".into(),
                        message: e.clone(),
                    });
                    return Err(e);
                }
            };
            let safe_pw_path = pg_safe_path(pw_guard.path());

            let init_out = new_hidden_tokio_cmd(&runtime.initdb_exe)
                .env("PATH", &pg_path_env)
                .env("PGCLIENTENCODING", "UTF8")
                .env("LC_MESSAGES", "C")
                .arg("-D")
                .arg(&safe_pgdata)
                .arg("--username=damail")
                .arg("--encoding=UTF8")
                .arg("--locale=C")
                .arg("--auth-local=scram-sha-256")
                .arg("--auth-host=scram-sha-256")
                .arg(format!("--pwfile={}", safe_pw_path.display()))
                .arg("--no-instructions")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .await;

            // Explicitly destroy temporary password file right away (even before inspecting output)
            drop(pw_guard);

            match init_out {
                Ok(out) if out.status.success() => {
                    self.push_log("pg", "PostgreSQL 17 cluster initialized successfully.");
                    // Harden postgresql.conf for local-only loopback operation
                    let conf_path = pgdata_dir.join("postgresql.conf");
                    if let Ok(mut f) = OpenOptions::new().append(true).open(&conf_path) {
                        let _ = writeln!(
                            f,
                            "\n# DaMail Desktop Standalone defaults\nlisten_addresses = '127.0.0.1'\nshared_buffers = 64MB\nmax_connections = 32\nlogging_collector = off\nlog_timezone = 'UTC'\ntimezone = 'UTC'\n"
                        );
                    }
                }
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    for line in stdout.lines().chain(stderr.lines()) {
                        self.push_log("pg", line);
                    }
                    let msg = format!(
                        "初始化本地 PostgreSQL 17 数据库失败（exit {:?}）：{}",
                        out.status.code(),
                        stderr.lines().last().unwrap_or("请查看引擎日志")
                    );
                    self.set_status(StandaloneStatus::Error {
                        stage: "initdb".into(),
                        message: msg.clone(),
                    });
                    return Err(msg);
                }
                Err(e) => {
                    let msg = format!("无法启动 initdb.exe：{e}");
                    self.push_log("pg", &msg);
                    self.set_status(StandaloneStatus::Error {
                        stage: "initdb".into(),
                        message: msg.clone(),
                    });
                    return Err(msg);
                }
            }
        }

        // Stage 2: Crash self-healing & Start PostgreSQL 17
        self.set_status(StandaloneStatus::StartingPostgres);
        self.heal_stale_postgres(&runtime, &pgdata_dir, &safe_pgdata, &pg_path_env)
            .await;

        let pg_port = match pick_available_pg_port(DEFAULT_PG_PORT) {
            Ok(p) => p,
            Err(e) => {
                self.set_status(StandaloneStatus::Error {
                    stage: "pg_port".into(),
                    message: e.clone(),
                });
                return Err(e);
            }
        };

        self.push_log(
            "pg",
            &format!("Starting portable PostgreSQL 17 on 127.0.0.1:{pg_port} ..."),
        );

        // IMPORTANT: On Windows, `pg_ctl.exe start` spawns `postgres.exe` with inherited stdio handles.
        // Using `Stdio::piped()` + `.output()` deadlocks waiting for EOF while `postgres.exe` runs!
        // `Stdio::null()` + `.status()` returns immediately once `-w` finishes; logs go to `-l postgres.log`.
        let pg_start_status = new_hidden_tokio_cmd(&runtime.pg_ctl_exe)
            .env("PATH", &pg_path_env)
            .env("PGCLIENTENCODING", "UTF8")
            .env("LC_MESSAGES", "C")
            .arg("start")
            .arg("-D")
            .arg(&safe_pgdata)
            .arg("-l")
            .arg(&safe_pg_log)
            .arg("-w")
            .arg("-t")
            .arg("25")
            .arg("-o")
            .arg(format!("-h 127.0.0.1 -p {pg_port}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;

        match pg_start_status {
            Ok(st) if st.success() => {
                self.push_log("pg", &format!("PostgreSQL 17 started on 127.0.0.1:{pg_port}"));
            }
            Ok(st) => {
                self.ingest_pg_log_tail(&pg_log_file, 25);
                let msg = format!(
                    "启动本地 PostgreSQL 17 失败（exit {:?}），请查看引擎日志",
                    st.code()
                );
                self.set_status(StandaloneStatus::Error {
                    stage: "pg_start".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
            Err(e) => {
                let msg = format!("无法启动 pg_ctl.exe：{e}");
                self.push_log("pg", &msg);
                self.set_status(StandaloneStatus::Error {
                    stage: "pg_start".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
        }

        // Confirm pg_isready
        if let Err(err) = self
            .wait_for_pg_ready(&runtime, &pg_path_env, pg_port, Duration::from_secs(12))
            .await
        {
            self.stop_postgres_blocking(&runtime.pg_ctl_exe, &pgdata_dir, &runtime.pg_bin);
            self.set_status(StandaloneStatus::Error {
                stage: "pg_ready".into(),
                message: err.clone(),
            });
            return Err(err);
        }

        // Ensure `damail` database exists
        if let Err(err) = self
            .ensure_damail_database(&runtime, &pg_path_env, pg_port, &pg_pass)
            .await
        {
            self.ingest_pg_log_tail(&pg_log_file, 20);
            self.stop_postgres_blocking(&runtime.pg_ctl_exe, &pgdata_dir, &runtime.pg_bin);
            self.set_status(StandaloneStatus::Error {
                stage: "createdb".into(),
                message: err.clone(),
            });
            return Err(err);
        }

        // Stage 3: Spawn DaMail Node.js 22 Server via standalone-bootstrap.mjs
        self.set_status(StandaloneStatus::StartingServer);
        let encoded_pass = percent_encoding::utf8_percent_encode(
            &pg_pass,
            percent_encoding::NON_ALPHANUMERIC,
        )
        .to_string();
        let database_url = format!("postgres://damail:{encoded_pass}@127.0.0.1:{pg_port}/damail");
        let public_url = format!("http://127.0.0.1:{port}");

        self.push_log(
            "engine",
            &format!("Launching DaMail Node.js server at {public_url} ..."),
        );

        let mut node_cmd = new_hidden_tokio_cmd(&runtime.node_exe);
        node_cmd
            .current_dir(&runtime.root)
            .arg(&runtime.bootstrap_mjs)
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("PUBLIC_URL", &public_url)
            .env("COOKIE_SECURE", "false")
            .env("DATABASE_URL", &database_url)
            .env("DATA_DIR", &mail_data_dir)
            .env("MASTER_KEY", &master_key)
            .env("UPDATE_REPO", DESKTOP_REPO)
            .env("NODE_ENV", "production")
            .env("NO_COLOR", "1")
            .env("FORCE_COLOR", "0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut node_child = match node_cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("启动内置 Node.js 服务端失败：{e}");
                self.push_log("server", &msg);
                self.stop_postgres_blocking(&runtime.pg_ctl_exe, &pgdata_dir, &runtime.pg_bin);
                self.set_status(StandaloneStatus::Error {
                    stage: "node_spawn".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
        };

        let pid = node_child.id().unwrap_or(0);
        let job = match JobObjectGuard::create() {
            Ok(j) => {
                if pid > 0 {
                    if let Err(err) = j.assign_pid(pid) {
                        self.push_log("engine", &format!("Warning: {err}"));
                    }
                }
                Some(j)
            }
            Err(err) => {
                self.push_log("engine", &format!("Warning: {err}"));
                None
            }
        };

        let node_stdin = node_child.stdin.take();
        if let Some(stdout) = node_child.stdout.take() {
            let logs = Arc::clone(&self.logs);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    logs.lock().unwrap().push("server", &line);
                }
            });
        }
        if let Some(stderr) = node_child.stderr.take() {
            let logs = Arc::clone(&self.logs);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    logs.lock().unwrap().push("server:err", &line);
                }
            });
        }

        // Wait for `/healthz` + `/api/auth/status` HTTP 200 (runs all 28 Drizzle migrations on first boot)
        let ready_res = self
            .wait_for_server_ready(&mut node_child, port, Duration::from_secs(45))
            .await;

        if let Err(err) = ready_res {
            self.push_log("engine", &format!("Server readiness failed: {err}"));
            drop(node_stdin);
            let _ = node_child.kill().await;
            let _ = node_child.wait().await;
            drop(job);
            self.stop_postgres_blocking(&runtime.pg_ctl_exe, &pgdata_dir, &runtime.pg_bin);
            self.set_status(StandaloneStatus::Error {
                stage: "server_ready".into(),
                message: err.clone(),
            });
            return Err(err);
        }

        let started_at = now_epoch_secs();
        let mcp_url = format!("http://127.0.0.1:{port}/mcp");
        *self.running.lock().unwrap() = Some(RunningHandles {
            node_child,
            node_stdin,
            _job: job,
            pgdata_dir,
            pg_ctl_exe: runtime.pg_ctl_exe,
            pg_bin_dir: runtime.pg_bin,
            port,
            pg_port,
            pid,
        });

        let running_status = StandaloneStatus::Running {
            port,
            pg_port,
            pid,
            mcp_url,
            started_at,
        };
        self.push_log(
            "engine",
            &format!("DaMail standalone engine ready (PID={pid}, HTTP=127.0.0.1:{port}, PG=127.0.0.1:{pg_port})"),
        );
        self.set_status(running_status.clone());
        Ok(running_status)
    }

    /// Gracefully stop Node.js server (stdin EOF -> SIGINT -> full drain) then PostgreSQL (`pg_ctl stop -m fast`).
    pub async fn stop(&self) -> StandaloneStatus {
        let _guard = self.lifecycle_lock.lock().await;
        self.stop_inner().await;
        self.status()
    }

    /// Restart the standalone engine cleanly (used when changing port or user clicks Restart).
    pub async fn restart(
        &self,
        configured_port: u16,
        custom_dir: Option<&str>,
    ) -> Result<StandaloneStatus, String> {
        {
            let _guard = self.lifecycle_lock.lock().await;
            self.stop_inner().await;
        }
        self.start(configured_port, custom_dir).await
    }

    /// Synchronous, idempotent shutdown hook invoked during `RunEvent::Exit` to guarantee
    /// zero lingering `node.exe` or `postgres.exe` processes when the desktop app terminates.
    pub fn stop_blocking_for_exit(&self) {
        let taken = self.running.lock().unwrap().take();
        let Some(mut handles) = taken else {
            return;
        };

        self.push_log("engine", "App exiting: shutting down standalone engine...");

        // 1. Signal Node.js graceful SIGINT via stdin command + EOF
        if let Some(mut stdin) = handles.node_stdin.take() {
            let _ = tauri::async_runtime::block_on(async {
                let _ = stdin.write_all(b"SHUTDOWN\n").await;
                let _ = stdin.flush().await;
                let _ = stdin.shutdown().await;
            });
            drop(stdin);
        }

        // Wait up to 5 seconds for Node.js to exit cleanly
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut exited = false;
        while Instant::now() < deadline {
            match handles.node_child.try_wait() {
                Ok(Some(_)) => {
                    exited = true;
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(80)),
                Err(_) => break,
            }
        }
        if !exited {
            let _ = handles.node_child.start_kill();
            let kill_deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < kill_deadline {
                if matches!(handles.node_child.try_wait(), Ok(Some(_))) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        drop(handles._job);

        // 2. Cleanly stop PostgreSQL 17 (`pg_ctl stop -m fast -w -t 10`)
        self.stop_postgres_blocking(
            &handles.pg_ctl_exe,
            &handles.pgdata_dir,
            &handles.pg_bin_dir,
        );
        *self.status.lock().unwrap() = StandaloneStatus::Stopped;
    }

    async fn stop_inner(&self) {
        let taken = self.running.lock().unwrap().take();
        let Some(mut handles) = taken else {
            self.set_status(StandaloneStatus::Stopped);
            return;
        };

        self.set_status(StandaloneStatus::Stopping);
        self.push_log(
            "engine",
            &format!(
                "Stopping DaMail standalone engine (PID={}, PG port={})...",
                handles.pid, handles.pg_port
            ),
        );

        // 1. Trigger graceful Node.js shutdown via stdin
        if let Some(mut stdin) = handles.node_stdin.take() {
            let _ = stdin.write_all(b"SHUTDOWN\n").await;
            let _ = stdin.flush().await;
            let _ = stdin.shutdown().await;
            drop(stdin);
        }

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut exited = false;
        while Instant::now() < deadline {
            match handles.node_child.try_wait() {
                Ok(Some(st)) => {
                    self.push_log("server", &format!("Node.js exited cleanly ({st})"));
                    exited = true;
                    break;
                }
                Ok(None) => tokio::time::sleep(Duration::from_millis(100)).await,
                Err(_) => break,
            }
        }
        if !exited {
            self.push_log(
                "server",
                "Node.js graceful stop timed out after 5s; forcing termination.",
            );
            let _ = handles.node_child.kill().await;
            let _ = handles.node_child.wait().await;
        }
        drop(handles._job);

        // 2. Stop PostgreSQL cleanly on blocking thread
        let pg_ctl = handles.pg_ctl_exe.clone();
        let pgdata = handles.pgdata_dir.clone();
        let pg_bin = handles.pg_bin_dir.clone();
        let stop_msg = tokio::task::spawn_blocking(move || {
            stop_postgres_sync(&pg_ctl, &pgdata, &pg_bin)
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));

        match stop_msg {
            Ok(()) => self.push_log("pg", "PostgreSQL 17 stopped cleanly."),
            Err(e) => self.push_log("pg", &format!("PostgreSQL stop notice: {e}")),
        }

        self.set_status(StandaloneStatus::Stopped);
    }

    async fn heal_stale_postgres(
        &self,
        runtime: &StandaloneRuntimePaths,
        pgdata_dir: &Path,
        safe_pgdata: &Path,
        pg_path_env: &std::ffi::OsStr,
    ) {
        let pid_file = pgdata_dir.join("postmaster.pid");
        if !pid_file.exists() {
            return;
        }

        let status_out = new_hidden_tokio_cmd(&runtime.pg_ctl_exe)
            .env("PATH", pg_path_env)
            .env("LC_MESSAGES", "C")
            .arg("status")
            .arg("-D")
            .arg(safe_pgdata)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .await;

        match status_out {
            Ok(out) if out.status.success() => {
                self.push_log(
                    "pg",
                    "Detected lingering PostgreSQL instance on this pgdata; stopping cleanly before restart...",
                );
                let _ = new_hidden_tokio_cmd(&runtime.pg_ctl_exe)
                    .env("PATH", pg_path_env)
                    .env("LC_MESSAGES", "C")
                    .arg("stop")
                    .arg("-D")
                    .arg(safe_pgdata)
                    .arg("-m")
                    .arg("fast")
                    .arg("-w")
                    .arg("-t")
                    .arg("10")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    .await;
            }
            _ => {
                self.push_log(
                    "pg",
                    "Detected stale postmaster.pid from previous unexpected shutdown; removing lock file.",
                );
                let _ = fs::remove_file(&pid_file);
            }
        }
    }

    async fn wait_for_pg_ready(
        &self,
        runtime: &StandaloneRuntimePaths,
        pg_path_env: &std::ffi::OsStr,
        pg_port: u16,
        timeout: Duration,
    ) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let res = new_hidden_tokio_cmd(&runtime.pg_isready_exe)
                .env("PATH", pg_path_env)
                .arg("-h")
                .arg("127.0.0.1")
                .arg("-p")
                .arg(pg_port.to_string())
                .arg("-U")
                .arg("damail")
                .arg("-d")
                .arg("postgres")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
            if let Ok(st) = res {
                if st.success() {
                    return Ok(());
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        Err(format!(
            "本地 PostgreSQL 17（端口 {pg_port}）在 {} 秒内未就绪",
            timeout.as_secs()
        ))
    }

    async fn ensure_damail_database(
        &self,
        runtime: &StandaloneRuntimePaths,
        pg_path_env: &std::ffi::OsStr,
        pg_port: u16,
        pg_pass: &str,
    ) -> Result<(), String> {
        let out = new_hidden_tokio_cmd(&runtime.createdb_exe)
            .env("PATH", pg_path_env)
            .env("PGPASSWORD", pg_pass)
            .env("PGCLIENTENCODING", "UTF8")
            .env("LC_MESSAGES", "C")
            .arg("-h")
            .arg("127.0.0.1")
            .arg("-p")
            .arg(pg_port.to_string())
            .arg("-U")
            .arg("damail")
            .arg("-E")
            .arg("UTF8")
            .arg("-O")
            .arg("damail")
            .arg("damail")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .await
            .map_err(|e| format!("无法执行 createdb.exe：{e}"))?;

        if out.status.success() {
            self.push_log("pg", "Created database `damail`.");
            return Ok(());
        }

        let stderr = String::from_utf8_lossy(&out.stderr);
        if stderr.to_ascii_lowercase().contains("already exists") {
            return Ok(());
        }

        for line in stderr.lines() {
            self.push_log("pg", line);
        }
        Err(format!(
            "创建 damail 数据库失败：{}",
            stderr.lines().last().unwrap_or("请查看引擎日志")
        ))
    }

    async fn wait_for_server_ready(
        &self,
        node_child: &mut Child,
        port: u16,
        timeout: Duration,
    ) -> Result<(), String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(1500))
            .connect_timeout(Duration::from_millis(1000))
            .build()
            .map_err(|e| format!("初始化探针客户端失败：{e}"))?;

        let health_url = format!("http://127.0.0.1:{port}/healthz");
        let auth_url = format!("http://127.0.0.1:{port}/api/auth/status");
        let deadline = Instant::now() + timeout;

        while Instant::now() < deadline {
            if let Ok(Some(exit_status)) = node_child.try_wait() {
                let tail = self
                    .logs()
                    .into_iter()
                    .rev()
                    .find(|l| l.contains("[server:err]") || l.contains("Error"))
                    .unwrap_or_default();
                return Err(if tail.is_empty() {
                    format!("本机 DaMail 服务端异常退出（{exit_status}），请查看引擎日志。")
                } else {
                    format!("本机 DaMail 服务端启动失败（{exit_status}）：{tail}")
                });
            }

            if let Ok(h) = client.get(&health_url).send().await {
                if h.status().is_success() {
                    if let Ok(a) = client.get(&auth_url).send().await {
                        if a.status().is_success() {
                            return Ok(());
                        }
                    }
                }
            }

            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        Err(format!(
            "本机 DaMail 服务端在 {} 秒内未就绪（127.0.0.1:{port}），请查看引擎日志。",
            timeout.as_secs()
        ))
    }

    fn ingest_pg_log_tail(&self, pg_log_file: &Path, max_lines: usize) {
        let Ok(raw) = fs::read_to_string(pg_log_file) else {
            return;
        };
        let lines: Vec<&str> = raw.lines().collect();
        let start = lines.len().saturating_sub(max_lines);
        for line in &lines[start..] {
            self.push_log("pg:log", line);
        }
    }

    fn stop_postgres_blocking(&self, pg_ctl_exe: &Path, pgdata_dir: &Path, pg_bin_dir: &Path) {
        if let Err(err) = stop_postgres_sync(pg_ctl_exe, pgdata_dir, pg_bin_dir) {
            self.push_log("pg", &format!("PostgreSQL stop warning: {err}"));
        }
    }
}

impl Drop for StandaloneManager {
    fn drop(&mut self) {
        self.stop_blocking_for_exit();
    }
}

fn stop_postgres_sync(
    pg_ctl_exe: &Path,
    pgdata_dir: &Path,
    pg_bin_dir: &Path,
) -> Result<(), String> {
    if !pgdata_dir.join("postmaster.pid").exists() {
        return Ok(());
    }
    let safe_pgdata = pg_safe_path(pgdata_dir);
    let pg_path_env = build_pg_path_env(pg_bin_dir);

    let fast = new_hidden_std_cmd(pg_ctl_exe)
        .env("PATH", &pg_path_env)
        .env("LC_MESSAGES", "C")
        .arg("stop")
        .arg("-D")
        .arg(&safe_pgdata)
        .arg("-m")
        .arg("fast")
        .arg("-w")
        .arg("-t")
        .arg("10")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    if let Ok(st) = fast {
        if st.success() {
            return Ok(());
        }
    }

    // Check if still running; if so, fall back to immediate stop so no postgres.exe leaks on exit.
    let still_running = new_hidden_std_cmd(pg_ctl_exe)
        .env("PATH", &pg_path_env)
        .env("LC_MESSAGES", "C")
        .arg("status")
        .arg("-D")
        .arg(&safe_pgdata)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);

    if still_running {
        let imm = new_hidden_std_cmd(pg_ctl_exe)
            .env("PATH", &pg_path_env)
            .env("LC_MESSAGES", "C")
            .arg("stop")
            .arg("-D")
            .arg(&safe_pgdata)
            .arg("-m")
            .arg("immediate")
            .arg("-w")
            .arg("-t")
            .arg("5")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|e| format!("pg_ctl immediate stop 失败: {e}"))?;
        if !imm.status.success() {
            return Err(format!("pg_ctl stop 返回 {:?}", imm.status.code()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn generates_valid_64_hex_master_key_and_url_safe_pg_password() {
        let k1 = generate_master_key_hex();
        let k2 = generate_master_key_hex();
        assert_eq!(k1.len(), 64);
        assert!(k1.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert_ne!(k1, k2);

        let p1 = generate_url_safe_password(32);
        let p2 = generate_url_safe_password(32);
        assert_eq!(p1.len(), 32);
        assert!(p1.chars().all(|c| c.is_ascii_alphanumeric()));
        assert_ne!(p1, p2);
    }

    #[test]
    fn dpapi_secrets_persist_encrypted_without_plaintext_leak() {
        let dir = tempdir().unwrap();
        let mk1 = ensure_dpapi_master_key(dir.path()).unwrap();
        assert_eq!(mk1.len(), 64);
        assert!(dir.path().join("master_key.dpapi").exists());
        assert!(!dir.path().join("master.key").exists());

        #[cfg(target_os = "windows")]
        {
            let raw = fs::read(dir.path().join("master_key.dpapi")).unwrap();
            assert!(
                !raw.windows(mk1.len()).any(|w| w == mk1.as_bytes()),
                "master_key.dpapi must never contain plaintext hex key"
            );
        }

        // Reload returns exact same key
        let mk2 = ensure_dpapi_master_key(dir.path()).unwrap();
        assert_eq!(mk1, mk2);

        let pg1 = ensure_dpapi_pg_password(dir.path()).unwrap();
        assert_eq!(pg1.len(), 32);
        assert!(dir.path().join("pg_pass.dpapi").exists());
        let pg2 = ensure_dpapi_pg_password(dir.path()).unwrap();
        assert_eq!(pg1, pg2);
    }

    #[test]
    fn sanitize_log_line_redacts_secrets_and_connection_strings() {
        let mk = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let pw = "SuperSecretPgPass1234567890abcd";

        let line1 = format!("Connecting to postgres://damail:{pw}@127.0.0.1:55432/damail");
        let s1 = sanitize_log_line(&line1, &[mk, pw]);
        assert!(!s1.contains(pw));
        assert!(s1.contains("postgres://damail:[REDACTED]@127.0.0.1:55432/damail"));

        let line2 = format!("env MASTER_KEY={mk} loaded");
        let s2 = sanitize_log_line(&line2, &[mk, pw]);
        assert!(!s2.contains(mk));
        assert!(s2.contains("[REDACTED]"));

        // Pattern redaction still works even when secret list is empty
        let line3 = "DATABASE_URL=postgresql://damail:anotherPass99@127.0.0.1:55432/damail";
        let s3 = sanitize_log_line(line3, &[]);
        assert!(!s3.contains("anotherPass99"));
        assert!(s3.contains("postgresql://damail:[REDACTED]@127.0.0.1:55432/damail"));

        // ANSI CSI color codes (e.g. Hono logger `\x1b[32m200\x1b[0m`) are completely stripped
        let line4 = "--> GET /api/auth/status \x1b[32m200\x1b[0m \x1b[36m2ms\x1b[0m";
        let s4 = sanitize_log_line(line4, &[mk, pw]);
        assert_eq!(s4, "--> GET /api/auth/status 200 2ms");
        assert!(!s4.contains('\x1b'));
    }

    #[test]
    fn port_validation_and_loopback_probe_detect_occupied_port() {
        assert!(validate_standalone_port(80).is_err());
        assert!(validate_standalone_port(1023).is_err());
        assert_eq!(validate_standalone_port(8787).unwrap(), 8787);

        let occupied = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        let busy_port = occupied.local_addr().unwrap().port();
        assert!(!is_loopback_port_available(busy_port));

        let chosen = pick_available_pg_port(busy_port).unwrap();
        assert_ne!(chosen, busy_port);
        assert!(is_loopback_port_available(chosen));
    }

    #[test]
    fn temp_secret_file_is_deleted_on_drop() {
        let dir = tempdir().unwrap();
        let file_path;
        {
            let guard = TempSecretFile::create(dir.path(), "ephemeral-secret").unwrap();
            file_path = guard.path().to_path_buf();
            assert!(file_path.exists());
        }
        assert!(!file_path.exists());
    }

    #[test]
    fn strip_windows_verbatim_prefix_normalizes_extended_paths() {
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                strip_windows_verbatim_prefix(Path::new(r"\\?\D:\DaMail\standalone")),
                PathBuf::from(r"D:\DaMail\standalone")
            );
            assert_eq!(
                strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\nas\share\mail")),
                PathBuf::from(r"\\nas\share\mail")
            );
            assert_eq!(
                strip_windows_verbatim_prefix(Path::new(r"C:\Users\demo")),
                PathBuf::from(r"C:\Users\demo")
            );
        }
    }

    #[test]
    fn standalone_status_serializes_as_tagged_camel_case() {
        let st = StandaloneStatus::Running {
            port: 8787,
            pg_port: 55432,
            pid: 4242,
            mcp_url: "http://127.0.0.1:8787/mcp".into(),
            started_at: 1_700_000_000,
        };
        let json = serde_json::to_value(&st).unwrap();
        assert_eq!(json["state"], "running");
        assert_eq!(json["port"], 8787);
        assert_eq!(json["pgPort"], 55432);
        assert_eq!(json["mcpUrl"], "http://127.0.0.1:8787/mcp");
        assert_eq!(st.running_base_url().as_deref(), Some("http://127.0.0.1:8787"));
    }
}
