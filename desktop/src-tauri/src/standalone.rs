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
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::Rng;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::watch;

use crate::config::validate_local_data_dir;
use crate::cookie_jar::{dpapi_decrypt, dpapi_encrypt};
use crate::updates::DESKTOP_REPO;
use crate::win;

pub const STANDALONE_SUPPORTED: bool = cfg!(target_os = "windows");
pub const STANDALONE_UNSUPPORTED_ERR: &str =
    "[dm:standalone_unsupported_platform] Local standalone service is only available on Windows";

pub const STANDALONE_PROFILE_ID: &str = "__standalone__";
pub const DEFAULT_STANDALONE_PORT: u16 = 8787;
pub const DEFAULT_PG_PORT: u16 = 55432;
const MAX_LOG_LINES: usize = 300;
const MAX_LOG_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB per rolling server log file
const MAX_PG_LOG_FILE_BYTES: u64 = 8 * 1024 * 1024; // 8 MiB threshold for postgres.log rotation
const MAX_PG_LOG_TAIL_BYTES: usize = 64 * 1024; // 64 KiB hard cap when reading PG log tail
const DIR_SIZE_CACHE_TTL: Duration = Duration::from_secs(300); // 5 min TTL for recursive data dir size
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(4);
const NODE_GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(15);
const NODE_EXIT_STOP_TIMEOUT: Duration = Duration::from_secs(12);
const FIRST_BOOT_READY_TIMEOUT: Duration = Duration::from_secs(180);
const WARM_BOOT_READY_TIMEOUT: Duration = Duration::from_secs(60);
/// First start after an app update may rewrite the whole mailbox (e.g. v0.7.0 regroups conversations) in one
/// transaction. Killing the server halfway rolls everything back, so a short limit would fail on every retry.
const UPGRADE_BOOT_READY_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// Records the latest database migration that finished successfully in this data directory.
const MIGRATION_MARKER_FILE: &str = "migrated-schema";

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
    UpgradingData,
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
                return Err(format!("missing runtime component: {label}"));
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

        let mut last_err = "bundled local runtime directory not found".to_string();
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
            "[dm:standalone_runtime_missing|{last_err}] Local service runtime is incomplete ({last_err})"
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
                .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to create Job Object: {e}"))?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if let Err(e) = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) {
                let _ = windows::Win32::Foundation::CloseHandle(handle);
                return Err(format!("[dm:standalone_os_error|{e}] Failed to configure Job Object: {e}"));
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
            return Err("[dm:standalone_os_error|invalid_job] Invalid Job Object handle".into());
        }
        unsafe {
            let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
                .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to open child process (PID {pid}): {e}"))?;
            let job = HANDLE(self.raw_handle as *mut core::ffi::c_void);
            let res = AssignProcessToJobObject(job, proc_handle);
            let _ = CloseHandle(proc_handle);
            res.map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to assign child process to Job Object (PID {pid}): {e}"))
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn assign_pid(&self, _pid: u32) -> Result<(), String> {
        Ok(())
    }

    /// Assign `root_pid` and any already-spawned descendant processes (e.g. PostgreSQL worker processes)
    /// into this Job Object so kernel cleanup leaves zero orphan processes on crash/kill.
    fn assign_process_tree(&self, root_pid: u32) -> Result<(), String> {
        if root_pid == 0 {
            return Err("[dm:standalone_os_error|invalid_pid] Invalid process PID (0)".into());
        }
        self.assign_pid(root_pid)?;
        for child_pid in win::list_descendant_pids(root_pid) {
            let _ = self.assign_pid(child_pid);
        }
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
            .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to create temporary secret directory: {e}"))?;
        let mut rnd = [0u8; 8];
        rand::rng().fill_bytes(&mut rnd);
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let path = dir.join(format!(".initdb_pw_{suffix}.tmp"));
        fs::write(&path, format!("{secret}\n"))
            .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to write temporary database init file: {e}"))?;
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
        return Err(
            "[dm:standalone_invalid_port] Port must be an integer between 1024 and 65535".into(),
        );
    }
    Ok(port)
}

/// Check if a specific `127.0.0.1:<port>` TCP port is currently free to bind.
pub fn is_loopback_port_available(port: u16) -> bool {
    TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_ok()
}

/// Pick a free loopback port for embedded PostgreSQL, preferring `preferred` (e.g. `55432`)
/// and skipping any ports in `excluded` (used to recover from port TOCTOU collisions).
pub fn pick_available_pg_port_excluding(preferred: u16, excluded: &[u16]) -> Result<u16, String> {
    if !excluded.contains(&preferred) && is_loopback_port_available(preferred) {
        return Ok(preferred);
    }
    for offset in 1..=100u16 {
        if let Some(candidate) = preferred.checked_add(offset) {
            if !excluded.contains(&candidate) && is_loopback_port_available(candidate) {
                return Ok(candidate);
            }
        }
    }
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .map_err(|e| format!("[dm:standalone_pg_port_failed|{e}] Unable to allocate local database port"))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("[dm:standalone_pg_port_failed|{e}] Unable to inspect local database port"))
}

/// Pick a free loopback port for embedded PostgreSQL, preferring `preferred` (e.g. `55432`).
pub fn pick_available_pg_port(preferred: u16) -> Result<u16, String> {
    pick_available_pg_port_excluding(preferred, &[])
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

/// Validate and normalize a user-supplied 64-char hex master key (returns lowercase hex).
pub fn validate_master_key_hex(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() == 64 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(trimmed.to_ascii_lowercase())
    } else {
        Err("[dm:standalone_master_key_invalid] Invalid master key format: expected 64 hex characters".into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MasterKeyLoadError {
    /// Existing key file could not be decrypted by the current Windows user account.
    DecryptFailed(String),
    Other(String),
}

impl MasterKeyLoadError {
    pub fn into_message(self) -> String {
        match self {
            Self::DecryptFailed(m) | Self::Other(m) => m,
        }
    }

    pub fn stage(&self) -> &'static str {
        match self {
            Self::DecryptFailed(_) => "master_key_decrypt_failed",
            Self::Other(_) => "secrets",
        }
    }
}

/// Load or create DPAPI-encrypted `master_key.dpapi` (64 lowercase hex chars). Never writes plaintext `master.key`.
pub fn ensure_dpapi_master_key_detailed(standalone_dir: &Path) -> Result<String, MasterKeyLoadError> {
    let path = standalone_dir.join("master_key.dpapi");
    if path.exists() {
        let raw = fs::read(&path).map_err(|e| {
            MasterKeyLoadError::Other(format!(
                "[dm:standalone_master_key_read_failed|{e}] Failed to read master key file"
            ))
        })?;
        let plain = dpapi_decrypt(&raw).map_err(|_| {
            MasterKeyLoadError::DecryptFailed(
                "[dm:standalone_master_key_decrypt_failed] Existing master key cannot be decrypted by the current Windows account. Import your backup master key in Server Connection -> Data & Master Key."
                    .into(),
            )
        })?;
        let key = String::from_utf8(plain)
            .map_err(|_| {
                MasterKeyLoadError::Other(
                    "[dm:standalone_master_key_corrupt] Master key file is corrupted".to_string(),
                )
            })?
            .trim()
            .to_string();
        return validate_master_key_hex(&key).map_err(MasterKeyLoadError::Other);
    }

    fs::create_dir_all(standalone_dir).map_err(|e| {
        MasterKeyLoadError::Other(format!(
            "[dm:dir_create_failed|{e}] Failed to create local service directory"
        ))
    })?;
    let key = generate_master_key_hex();
    let encrypted = dpapi_encrypt(key.as_bytes()).map_err(MasterKeyLoadError::Other)?;
    let tmp = path.with_extension("dpapi.tmp");
    win::write_file_atomic(&path, &tmp, &encrypted).map_err(MasterKeyLoadError::Other)?;
    Ok(key)
}

/// Load or create DPAPI-encrypted `master_key.dpapi` (64 lowercase hex chars). Never writes plaintext `master.key`.
pub fn ensure_dpapi_master_key(standalone_dir: &Path) -> Result<String, String> {
    ensure_dpapi_master_key_detailed(standalone_dir).map_err(MasterKeyLoadError::into_message)
}

/// Import a user-backed-up 64-hex master key and re-encrypt it with the current Windows account via DPAPI.
pub fn import_dpapi_master_key(standalone_dir: &Path, raw_key: &str) -> Result<String, String> {
    let normalized = validate_master_key_hex(raw_key)?;
    fs::create_dir_all(standalone_dir)
        .map_err(|e| format!("[dm:dir_create_failed|{e}] Failed to create local service directory"))?;
    let path = standalone_dir.join("master_key.dpapi");
    let encrypted = dpapi_encrypt(normalized.as_bytes())?;
    let tmp = path.with_extension("dpapi.tmp");
    win::write_file_atomic(&path, &tmp, &encrypted)?;
    Ok(normalized)
}

/// Load or create DPAPI-encrypted `pg_pass.dpapi` (32-char URL-safe alphanumeric).
pub fn ensure_dpapi_pg_password(standalone_dir: &Path) -> Result<String, String> {
    let path = standalone_dir.join("pg_pass.dpapi");
    if path.exists() {
        let raw = fs::read(&path)
            .map_err(|e| format!("[dm:standalone_db_secret_failed|{e}] Failed to read database credential file"))?;
        let plain = dpapi_decrypt(&raw)
            .map_err(|e| format!("[dm:standalone_db_secret_failed|{e}] Failed to decrypt database credential"))?;
        let pass = String::from_utf8(plain)
            .map_err(|_| "[dm:standalone_db_secret_failed|corrupt] Database credential file is corrupted".to_string())?
            .trim()
            .to_string();
        if !pass.is_empty() {
            return Ok(pass);
        }
    }

    fs::create_dir_all(standalone_dir)
        .map_err(|e| format!("[dm:dir_create_failed|{e}] Failed to create local service directory"))?;
    let pass = generate_url_safe_password(32);
    let encrypted = dpapi_encrypt(pass.as_bytes())?;
    let tmp = path.with_extension("dpapi.tmp");
    win::write_file_atomic(&path, &tmp, &encrypted)?;
    Ok(pass)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PgdataInitState {
    AlreadyInitialized,
    NeedsInit,
}

const PG_CLUSTER_SUBDIRS: &[&str] = &[
    "base",
    "global",
    "pg_commit_ts",
    "pg_dynshmem",
    "pg_logical",
    "pg_multixact",
    "pg_notify",
    "pg_replslot",
    "pg_serial",
    "pg_snapshots",
    "pg_stat",
    "pg_stat_tmp",
    "pg_subtrans",
    "pg_tblspc",
    "pg_twophase",
    "pg_wal",
    "pg_xact",
];

fn dir_contains_any_file_or_pg_subdir(dir: &Path) -> Result<bool, String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to read data directory: {e}"))?;
    for entry in entries {
        let entry = entry
            .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to traverse data directory: {e}"))?;
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        let meta = entry
            .metadata()
            .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to inspect data directory entry: {e}"))?;
        if meta.is_file() || meta.file_type().is_symlink() {
            return Ok(true);
        }
        if meta.is_dir() {
            if PG_CLUSTER_SUBDIRS.contains(&file_name.as_str()) {
                return Ok(true);
            }
            if dir_contains_any_file_or_pg_subdir(&path)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn remove_only_empty_subdirs(dir: &Path) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to read data directory: {e}"))?;
    for entry in entries {
        let entry = entry
            .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to traverse data directory: {e}"))?;
        let path = entry.path();
        if path.is_dir() {
            remove_only_empty_subdirs(&path)?;
            fs::remove_dir(&path)
                .map_err(|e| format!("[dm:standalone_os_error|{e}] Failed to clean empty directory: {e}"))?;
        }
    }
    Ok(())
}

/// Inspect `pgdata_dir` safely before running `initdb`.
/// Never recursively wipes a non-empty data directory when `PG_VERSION` is missing!
pub fn check_pgdata_ready_for_initdb(pgdata_dir: &Path) -> Result<PgdataInitState, String> {
    if pgdata_dir.join("PG_VERSION").exists() {
        return Ok(PgdataInitState::AlreadyInitialized);
    }
    if !pgdata_dir.exists() {
        return Ok(PgdataInitState::NeedsInit);
    }
    if dir_contains_any_file_or_pg_subdir(pgdata_dir)? {
        return Err(
            "[dm:standalone_pgdata_corrupt] Existing data files detected without PG_VERSION marker; automatic initialization aborted to protect your data. Please open the data folder and back it up first."
                .into(),
        );
    }
    // Safe: directory contains zero files and zero PostgreSQL subdirectories; remove only harmless empty dirs.
    remove_only_empty_subdirs(pgdata_dir)?;
    Ok(PgdataInitState::NeedsInit)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StalePidAction {
    StopRunning,
    RemoveStalePid,
    KeepAndLogOnly,
}

/// Narrow `heal_stale_postgres` decision:
/// - `pg_ctl status` exit 0 -> running instance, stop cleanly
/// - `pg_ctl status` exit 3 -> explicitly not running, safe to remove stale `postmaster.pid`
/// - Any other exit code or spawn failure -> NEVER delete `postmaster.pid`, log only
pub fn decide_stale_pid_action(status_code: Result<Option<i32>, &str>) -> StalePidAction {
    match status_code {
        Ok(Some(0)) => StalePidAction::StopRunning,
        Ok(Some(3)) => StalePidAction::RemoveStalePid,
        _ => StalePidAction::KeepAndLogOnly,
    }
}

/// Parse the postmaster PID from the first line of `<pgdata>/postmaster.pid`.
pub fn read_postmaster_pid(pgdata_dir: &Path) -> Option<u32> {
    let raw = fs::read_to_string(pgdata_dir.join("postmaster.pid")).ok()?;
    raw.lines().next()?.trim().parse::<u32>().ok().filter(|&p| p > 0)
}

fn read_server_pid_file(path: &Path) -> Option<u32> {
    let raw = fs::read_to_string(path).ok()?;
    raw.lines().next()?.trim().parse::<u32>().ok().filter(|&p| p > 0)
}

/// Tag of the newest database migration bundled with the runtime (`server/drizzle/meta/_journal.json`).
fn bundled_migration_tag(server_index_js: &Path) -> Option<String> {
    let journal = server_index_js.parent()?.join("drizzle").join("meta").join("_journal.json");
    let parsed: serde_json::Value = serde_json::from_str(&fs::read_to_string(journal).ok()?).ok()?;
    parsed.get("entries")?.as_array()?.last()?.get("tag")?.as_str().map(String::from)
}

fn read_migration_marker(base_dir: &Path) -> Option<String> {
    fs::read_to_string(base_dir.join(MIGRATION_MARKER_FILE)).ok().map(|s| s.trim().to_string())
}

/// Existing data needs an upgrade unless the marker proves the bundled migrations already ran.
/// Data created before the marker existed (v0.6.0 and earlier) counts as pending.
fn has_pending_migrations(bundled: Option<&str>, applied: Option<&str>) -> bool {
    bundled.is_none() || bundled != applied
}

fn write_server_pid_file(path: &Path, pid: u32) {
    if pid > 0 {
        let _ = fs::write(path, format!("{pid}\n"));
    }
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

/// Rotate a log file to `*.1.log` once its size reaches `max_bytes`.
pub fn rotate_log_file_if_needed(log_file: &Path, max_bytes: u64) -> bool {
    if let Ok(meta) = fs::metadata(log_file) {
        if meta.len() >= max_bytes {
            let rotated = log_file.with_extension("1.log");
            let _ = fs::remove_file(&rotated);
            if fs::rename(log_file, &rotated).is_ok() {
                return true;
            }
        }
    }
    false
}

/// Read at most `max_bytes` from the tail of `path` (seeking directly to `len - max_bytes`)
/// with UTF-8 safe lossy decoding, returning up to `max_lines` trailing non-empty lines.
/// Guarantees bounded memory even for multi-gigabyte log files (`M-8`).
pub fn read_file_tail_utf8_lossy(path: &Path, max_bytes: usize, max_lines: usize) -> Vec<String> {
    if max_bytes == 0 || max_lines == 0 {
        return Vec::new();
    }
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let len = meta.len();
    if len == 0 {
        return Vec::new();
    }
    let start = len.saturating_sub(max_bytes as u64);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::with_capacity((len - start).min(max_bytes as u64) as usize);
    if file.take(max_bytes as u64).read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    // When starting mid-file, drop the potentially truncated first line/UTF-8 sequence.
    let slice: &[u8] = if start > 0 {
        match buf.iter().position(|&b| b == b'\n') {
            Some(nl) => &buf[nl + 1..],
            None => &buf[..],
        }
    } else {
        &buf[..]
    };
    let text = String::from_utf8_lossy(slice);
    let lines: Vec<&str> = text.lines().collect();
    let from = lines.len().saturating_sub(max_lines);
    lines[from..].iter().map(|s| (*s).to_string()).collect()
}

/// Idempotently append hardened loopback & rolling log rotation settings to `postgresql.conf`.
/// Returns `Ok(true)` if settings were appended, `Ok(false)` if already hardened, or `Err` on IO failure (`m-9`).
pub fn ensure_pg_conf_hardened(pgdata_dir: &Path) -> Result<bool, String> {
    const MARKER: &str = "# DaMail Desktop Standalone v2";
    let conf_path = pgdata_dir.join("postgresql.conf");
    let existing = fs::read_to_string(&conf_path)
        .map_err(|e| format!("failed to read {}: {e}", conf_path.display()))?;
    if existing.contains(MARKER) {
        return Ok(false);
    }
    let mut f = OpenOptions::new()
        .append(true)
        .open(&conf_path)
        .map_err(|e| format!("failed to open {} for append: {e}", conf_path.display()))?;
    writeln!(
        f,
        "\n{MARKER}\nlisten_addresses = '127.0.0.1'\nshared_buffers = 64MB\nmax_connections = 32\nlogging_collector = on\nlog_directory = '../logs'\nlog_filename = 'postgresql-%w.log'\nlog_truncate_on_rotation = on\nlog_rotation_age = 1d\nlog_rotation_size = 8MB\nlog_timezone = 'UTC'\ntimezone = 'UTC'\n"
    )
    .and_then(|_| f.flush())
    .map_err(|e| format!("failed to write {}: {e}", conf_path.display()))?;
    Ok(true)
}

fn append_rolling_log(log_file: &Path, line: &str) {
    if let Some(parent) = log_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    rotate_log_file_if_needed(log_file, MAX_LOG_FILE_BYTES);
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
        let formatted = format!("[{}] [{}] {}", win::local_timestamp_ymd_hms(), source, safe);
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

struct CachedDirSize {
    dir: PathBuf,
    bytes: u64,
    computed_at: Instant,
}

struct StartingHandles {
    pgdata_dir: PathBuf,
    pg_ctl_exe: PathBuf,
    pg_bin_dir: PathBuf,
    runtime_root: PathBuf,
    server_pid_file: PathBuf,
    pg_job: Option<JobObjectGuard>,
    node_pid: Option<u32>,
    node_job: Option<JobObjectGuard>,
}

struct RunningHandles {
    run_id: u64,
    node_child: Child,
    node_stdin: Option<ChildStdin>,
    node_job: Option<JobObjectGuard>,
    pg_job: Option<JobObjectGuard>,
    pg_pid: Option<u32>,
    check_pg_in_watchdog: bool,
    pgdata_dir: PathBuf,
    pg_ctl_exe: PathBuf,
    pg_bin_dir: PathBuf,
    server_pid_file: PathBuf,
    port: u16,
    pg_port: u16,
    pid: u32,
}

type StatusCallback = Arc<dyn Fn(&StandaloneStatus) + Send + Sync>;
type SizeRefreshCallback = Arc<dyn Fn() + Send + Sync>;

pub struct StandaloneManager {
    default_base_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    lifecycle_lock: Arc<tokio::sync::Mutex<()>>,
    status: Arc<Mutex<StandaloneStatus>>,
    logs: Arc<Mutex<LogStore>>,
    starting: Arc<Mutex<Option<StartingHandles>>>,
    running: Arc<Mutex<Option<RunningHandles>>>,
    run_id_seq: Arc<AtomicU64>,
    watchdog: Arc<Mutex<Option<(watch::Sender<bool>, tokio::task::JoinHandle<()>)>>>,
    dir_size_cache: Arc<Mutex<Option<CachedDirSize>>>,
    dir_size_refreshing: Arc<AtomicBool>,
    exit_requested: Arc<AtomicBool>,
    on_status_change: Arc<Mutex<Option<StatusCallback>>>,
    on_size_updated: Arc<Mutex<Option<SizeRefreshCallback>>>,
}

impl StandaloneManager {
    pub fn new(default_base_dir: PathBuf, resource_dir: Option<PathBuf>) -> Self {
        Self {
            default_base_dir,
            resource_dir,
            lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
            status: Arc::new(Mutex::new(StandaloneStatus::Stopped)),
            logs: Arc::new(Mutex::new(LogStore::default())),
            starting: Arc::new(Mutex::new(None)),
            running: Arc::new(Mutex::new(None)),
            run_id_seq: Arc::new(AtomicU64::new(0)),
            watchdog: Arc::new(Mutex::new(None)),
            dir_size_cache: Arc::new(Mutex::new(None)),
            dir_size_refreshing: Arc::new(AtomicBool::new(false)),
            exit_requested: Arc::new(AtomicBool::new(false)),
            on_status_change: Arc::new(Mutex::new(None)),
            on_size_updated: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_status_callback(&self, cb: StatusCallback) {
        *self.on_status_change.lock().unwrap() = Some(cb);
    }

    pub fn set_size_updated_callback(&self, cb: SizeRefreshCallback) {
        *self.on_size_updated.lock().unwrap() = Some(cb);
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
            .and_then(|raw| validate_local_data_dir(std::ffi::OsStr::new(raw)).ok())
            .unwrap_or_else(|| self.default_base_dir.clone());
        strip_windows_verbatim_prefix(&dir)
    }

    /// Invalidate cached directory size so the next background refresh picks up changes.
    pub fn invalidate_dir_size_cache(&self) {
        *self.dir_size_cache.lock().unwrap() = None;
    }

    fn read_cached_dir_size(&self, data_dir: &Path) -> (u64, bool) {
        let guard = self.dir_size_cache.lock().unwrap();
        if let Some(entry) = guard.as_ref() {
            if entry.dir == data_dir {
                let fresh = entry.computed_at.elapsed() < DIR_SIZE_CACHE_TTL;
                return (entry.bytes, !fresh);
            }
        }
        (0, true)
    }

    fn trigger_background_dir_size_refresh(&self, data_dir: PathBuf) {
        if self
            .dir_size_refreshing
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let cache = Arc::clone(&self.dir_size_cache);
        let refreshing = Arc::clone(&self.dir_size_refreshing);
        let on_updated = Arc::clone(&self.on_size_updated);
        let spawn_res = tokio::runtime::Handle::try_current();
        if let Ok(handle) = spawn_res {
            handle.spawn(async move {
                let dir_clone = data_dir.clone();
                let computed = tokio::task::spawn_blocking(move || compute_dir_size(&dir_clone))
                    .await
                    .unwrap_or(0);
                let changed = {
                    let mut guard = cache.lock().unwrap();
                    let prev = guard
                        .as_ref()
                        .filter(|c| c.dir == data_dir)
                        .map(|c| c.bytes);
                    *guard = Some(CachedDirSize {
                        dir: data_dir,
                        bytes: computed,
                        computed_at: Instant::now(),
                    });
                    prev != Some(computed)
                };
                refreshing.store(false, Ordering::SeqCst);
                if changed {
                    if let Some(cb) = on_updated.lock().unwrap().as_ref() {
                        cb();
                    }
                }
            });
        } else {
            refreshing.store(false, Ordering::SeqCst);
        }
    }

    /// Non-blocking snapshot for high-frequency `get_desktop_state` IPC (`M-7`):
    /// returns cached `data_size_bytes` immediately and schedules a throttled `spawn_blocking`
    /// refresh only when the TTL cache is empty or expired.
    pub fn info_cached(&self, configured_port: u16, custom_dir: Option<&str>) -> StandaloneInfo {
        let (runtime_available, runtime_error) = if STANDALONE_SUPPORTED {
            match StandaloneRuntimePaths::discover(self.resource_dir.as_deref()) {
                Ok(_) => (true, None),
                Err(e) => (false, Some(e)),
            }
        } else {
            (false, None)
        };
        let data_dir = self.resolve_data_dir(custom_dir);
        let status = self.status();
        let active_port = match &status {
            StandaloneStatus::Running { port, .. } => *port,
            _ => configured_port,
        };
        let has_master_key = STANDALONE_SUPPORTED && data_dir.join("master_key.dpapi").exists();
        let (cached_bytes, is_stale) = self.read_cached_dir_size(&data_dir);
        if is_stale && (STANDALONE_SUPPORTED || data_dir.exists()) {
            self.trigger_background_dir_size_refresh(data_dir.clone());
        }
        StandaloneInfo {
            status,
            runtime_available,
            runtime_error,
            configured_port,
            data_dir: data_dir.to_string_lossy().into_owned(),
            data_size_bytes: cached_bytes,
            mcp_url: format!("http://127.0.0.1:{active_port}/mcp"),
            has_master_key,
        }
    }

    /// Async info query (`standalone_get_info`) that refreshes stale directory size on a blocking pool thread.
    pub async fn info_async(&self, configured_port: u16, custom_dir: Option<&str>) -> StandaloneInfo {
        let (runtime_available, runtime_error) = if STANDALONE_SUPPORTED {
            match StandaloneRuntimePaths::discover(self.resource_dir.as_deref()) {
                Ok(_) => (true, None),
                Err(e) => (false, Some(e)),
            }
        } else {
            (false, None)
        };
        let data_dir = self.resolve_data_dir(custom_dir);
        let status = self.status();
        let active_port = match &status {
            StandaloneStatus::Running { port, .. } => *port,
            _ => configured_port,
        };
        let has_master_key = STANDALONE_SUPPORTED && data_dir.join("master_key.dpapi").exists();
        let (cached_bytes, is_stale) = self.read_cached_dir_size(&data_dir);
        let data_size_bytes = if is_stale && (STANDALONE_SUPPORTED || data_dir.exists()) {
            let dir_clone = data_dir.clone();
            let computed = tokio::task::spawn_blocking(move || compute_dir_size(&dir_clone))
                .await
                .unwrap_or(cached_bytes);
            *self.dir_size_cache.lock().unwrap() = Some(CachedDirSize {
                dir: data_dir.clone(),
                bytes: computed,
                computed_at: Instant::now(),
            });
            computed
        } else {
            cached_bytes
        };
        StandaloneInfo {
            status,
            runtime_available,
            runtime_error,
            configured_port,
            data_dir: data_dir.to_string_lossy().into_owned(),
            data_size_bytes,
            mcp_url: format!("http://127.0.0.1:{active_port}/mcp"),
            has_master_key,
        }
    }

    pub fn export_master_key(&self, custom_dir: Option<&str>) -> Result<String, String> {
        let base_dir = self.resolve_data_dir(custom_dir);
        ensure_dpapi_master_key(&base_dir)
    }

    pub fn import_master_key(&self, custom_dir: Option<&str>, raw_key: &str) -> Result<(), String> {
        if self.running.lock().unwrap().is_some() || self.starting.lock().unwrap().is_some() {
            return Err(
                "[dm:standalone_stop_before_import] Stop the local service before importing a master key"
                    .into(),
            );
        }
        let base_dir = self.resolve_data_dir(custom_dir);
        import_dpapi_master_key(&base_dir, raw_key)?;
        self.invalidate_dir_size_cache();
        self.push_log("engine", "Master key imported and re-encrypted for current Windows user.");
        let should_reset_error = matches!(
            &*self.status.lock().unwrap(),
            StandaloneStatus::Error { stage, .. }
                if stage == "master_key_decrypt_failed" || stage == "secrets"
        );
        if should_reset_error {
            self.set_status(StandaloneStatus::Stopped);
        }
        Ok(())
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

    /// Cleanly cancel any active background watchdog supervisor task (`M-9`).
    fn cancel_watchdog(&self) {
        if let Some((tx, handle)) = self.watchdog.lock().unwrap().take() {
            let _ = tx.send(true);
            handle.abort();
        }
    }

    /// Spawn a lightweight cancelable watchdog task that periodically checks Node.js + PostgreSQL
    /// liveness while the engine is `Running`, transitioning immediately to `Error { stage: "crashed" }`
    /// and tearing down any surviving sibling process if either process dies unexpectedly (`M-9`).
    fn spawn_watchdog(&self, expected_run_id: u64, interval: Duration) {
        self.cancel_watchdog();
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (tx, mut rx) = watch::channel(false);
        let lifecycle_lock = Arc::clone(&self.lifecycle_lock);
        let status = Arc::clone(&self.status);
        let logs = Arc::clone(&self.logs);
        let running = Arc::clone(&self.running);
        let exit_requested = Arc::clone(&self.exit_requested);
        let on_status_change = Arc::clone(&self.on_status_change);

        let handle = rt.spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(interval) => {}
                    _ = rx.changed() => {
                        break;
                    }
                }
                if *rx.borrow() || exit_requested.load(Ordering::SeqCst) {
                    break;
                }

                // 1. Inspect Node.js child liveness & snapshot PG metadata without holding mutex across await
                let check_ctx = {
                    let mut guard = running.lock().unwrap();
                    let Some(h) = guard.as_mut() else {
                        break;
                    };
                    if h.run_id != expected_run_id {
                        break;
                    }
                    let node_dead = match h.node_child.try_wait() {
                        Ok(Some(st)) => Some(format!("server ({st})")),
                        Err(e) => Some(format!("server ({e})")),
                        Ok(None) => None,
                    };
                    (
                        node_dead,
                        h.check_pg_in_watchdog,
                        h.pg_pid,
                        h.pg_ctl_exe.clone(),
                        h.pgdata_dir.clone(),
                        h.pg_bin_dir.clone(),
                    )
                };

                let (mut crash_component, check_pg, pg_pid, pg_ctl_exe, pgdata_dir, pg_bin_dir) =
                    check_ctx;

                // 2. Zero-spawn PID liveness probe for PostgreSQL; confirm with `pg_ctl status` only if dead/missing
                if crash_component.is_none() && check_pg {
                    let fast_alive = pg_pid.map(win::is_pid_alive).unwrap_or(false);
                    if !fast_alive {
                        let pg_ctl_c = pg_ctl_exe.clone();
                        let pgdata_c = pgdata_dir.clone();
                        let pg_bin_c = pg_bin_dir.clone();
                        let pg_alive = tokio::task::spawn_blocking(move || {
                            is_postgres_running_sync(&pg_ctl_c, &pgdata_c, &pg_bin_c)
                        })
                        .await
                        .unwrap_or(false);
                        if pg_alive {
                            if let Some(new_pid) = read_postmaster_pid(&pgdata_dir) {
                                let mut guard = running.lock().unwrap();
                                if let Some(h) = guard.as_mut() {
                                    if h.run_id == expected_run_id {
                                        h.pg_pid = Some(new_pid);
                                    }
                                }
                            }
                        } else {
                            crash_component = Some("database".to_string());
                        }
                    }
                }

                let Some(component) = crash_component else {
                    continue;
                };

                // 3. Avoid racing with an intentional `stop()` / `restart()` holding `lifecycle_lock`
                let Ok(_life_guard) = lifecycle_lock.try_lock() else {
                    break;
                };
                if *rx.borrow() || exit_requested.load(Ordering::SeqCst) {
                    break;
                }

                let taken = {
                    let mut guard = running.lock().unwrap();
                    match guard.as_ref() {
                        Some(h) if h.run_id == expected_run_id => guard.take(),
                        _ => None,
                    }
                };
                let Some(mut handles) = taken else {
                    break;
                };

                logs.lock().unwrap().push(
                    "engine",
                    &format!(
                        "Watchdog detected unexpected local service exit ({component}); cleaning up remaining processes..."
                    ),
                );

                // Clean up surviving sibling process (node or postgres) so zero orphans remain
                drop(handles.node_stdin.take());
                if matches!(handles.node_child.try_wait(), Ok(None)) {
                    let _ = handles.node_child.kill().await;
                    let _ = handles.node_child.wait().await;
                }
                drop(handles.node_job.take());
                let _ = fs::remove_file(&handles.server_pid_file);

                if handles.check_pg_in_watchdog {
                    let pg_ctl_c = handles.pg_ctl_exe.clone();
                    let pgdata_c = handles.pgdata_dir.clone();
                    let pg_bin_c = handles.pg_bin_dir.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        stop_postgres_sync(&pg_ctl_c, &pgdata_c, &pg_bin_c)
                    })
                    .await;
                }
                drop(handles.pg_job.take());

                let err_status = StandaloneStatus::Error {
                    stage: "crashed".into(),
                    message: format!(
                        "[dm:standalone_crashed|{component}] Local service stopped unexpectedly ({component}). Please restart it."
                    ),
                };
                *status.lock().unwrap() = err_status.clone();
                if let Some(cb) = on_status_change.lock().unwrap().as_ref() {
                    cb(&err_status);
                }
                break;
            }
        });

        *self.watchdog.lock().unwrap() = Some((tx, handle));
    }

    fn cleanup_starting_state(&self) {
        if let Some(mut starting) = self.starting.lock().unwrap().take() {
            drop(starting.node_job.take());
            if let Some(node_pid) = starting.node_pid {
                let _ = win::terminate_pid_if_matches(
                    node_pid,
                    Some(&starting.runtime_root),
                    "node.exe",
                );
            }
            let _ = fs::remove_file(&starting.server_pid_file);
            self.stop_postgres_blocking(
                &starting.pg_ctl_exe,
                &starting.pgdata_dir,
                &starting.pg_bin_dir,
            );
            // Drop pg_job strictly AFTER graceful pg_ctl stop completes.
            drop(starting.pg_job.take());
        }
    }

    /// Start the standalone PostgreSQL 17 + DaMail Node.js 22 stack.
    /// Idempotent when already running on the same port.
    pub async fn start(
        &self,
        configured_port: u16,
        custom_dir: Option<&str>,
    ) -> Result<StandaloneStatus, String> {
        let _guard = self.lifecycle_lock.lock().await;
        self.start_inner(configured_port, custom_dir).await
    }

    async fn start_inner(
        &self,
        configured_port: u16,
        custom_dir: Option<&str>,
    ) -> Result<StandaloneStatus, String> {
        if self.exit_requested.load(Ordering::SeqCst) {
            return Err("[dm:standalone_exiting] Application is exiting; local service start canceled".into());
        }

        let port = match validate_standalone_port(configured_port) {
            Ok(p) => p,
            Err(err) => {
                self.set_status(StandaloneStatus::Error {
                    stage: "invalid_port".into(),
                    message: err.clone(),
                });
                return Err(err);
            }
        };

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
        let server_pid_file = base_dir.join("server.pid");

        // Pre-flight port availability check before touching PG
        if !is_loopback_port_available(port) {
            let msg = format!(
                "[dm:standalone_port_conflict|{port}] Local port {port} is already in use; please choose another port"
            );
            self.push_log("engine", &msg);
            self.set_status(StandaloneStatus::Error {
                stage: "port_conflict".into(),
                message: msg.clone(),
            });
            return Err(msg);
        }

        if !STANDALONE_SUPPORTED {
            return Err(STANDALONE_UNSUPPORTED_ERR.into());
        }

        // Stage 1: Prepare directories & DPAPI secrets & initdb (if first launch)
        self.set_status(StandaloneStatus::InitializingDb);
        for d in [&base_dir, &pgdata_dir, &mail_data_dir, &logs_dir] {
            if let Err(e) = fs::create_dir_all(d) {
                let msg = format!("[dm:dir_create_failed|{e}] Unable to create data directory");
                self.set_status(StandaloneStatus::Error {
                    stage: "init_dir".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
        }

        let master_key = match ensure_dpapi_master_key_detailed(&base_dir) {
            Ok(k) => k,
            Err(e) => {
                let stage = e.stage().to_string();
                let msg = e.into_message();
                self.set_status(StandaloneStatus::Error {
                    stage,
                    message: msg.clone(),
                });
                return Err(msg);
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

        // Initialize PostgreSQL cluster on first launch (strictly refusing to wipe non-empty pgdata missing PG_VERSION)
        let mut is_first_boot = false;
        match check_pgdata_ready_for_initdb(&pgdata_dir) {
            Ok(PgdataInitState::AlreadyInitialized) => {}
            Err(msg) => {
                self.push_log("pg", &msg);
                self.set_status(StandaloneStatus::Error {
                    stage: "pgdata_corrupt".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
            Ok(PgdataInitState::NeedsInit) => {
                is_first_boot = true;
                self.push_log("pg", "First launch detected; initializing PostgreSQL 17 cluster...");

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
                    }
                    Ok(out) => {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        let stdout = String::from_utf8_lossy(&out.stdout);
                        for line in stdout.lines().chain(stderr.lines()) {
                            self.push_log("pg", line);
                        }
                        let detail = stderr.lines().last().unwrap_or("see logs").trim();
                        let msg = format!(
                            "[dm:standalone_initdb_failed|{detail}] Failed to initialize local database (exit {:?})",
                            out.status.code()
                        );
                        self.set_status(StandaloneStatus::Error {
                            stage: "initdb".into(),
                            message: msg.clone(),
                        });
                        return Err(msg);
                    }
                    Err(e) => {
                        let msg = format!(
                            "[dm:standalone_initdb_failed|{e}] Unable to run local database initializer"
                        );
                        self.push_log("pg", &msg);
                        self.set_status(StandaloneStatus::Error {
                            stage: "initdb".into(),
                            message: msg.clone(),
                        });
                        return Err(msg);
                    }
                }
            }
        }

        // Harden postgresql.conf on both newly initialized AND existing clusters (enables PG rolling log rotation)
        match ensure_pg_conf_hardened(&pgdata_dir) {
            Ok(true) => {
                self.push_log(
                    "pg",
                    "Hardened postgresql.conf (loopback-only + daily/8MB rolling log rotation).",
                );
            }
            Ok(false) => {}
            Err(warn) => {
                self.push_log(
                    "pg",
                    &format!(
                        "Warning: failed to harden postgresql.conf ({warn}); falling back to CLI -h 127.0.0.1 flag."
                    ),
                );
            }
        }

        // Rotate legacy `postgres.log` if it grew beyond threshold before `pg_ctl start -l`
        if rotate_log_file_if_needed(&pg_log_file, MAX_PG_LOG_FILE_BYTES) {
            self.push_log("pg", "Rotated oversized postgres.log to postgres.1.log.");
        }

        if self.exit_requested.load(Ordering::SeqCst) {
            return Err("[dm:standalone_exiting] Application is exiting; local service start canceled".into());
        }

        // Stage 2: Crash self-healing & Start PostgreSQL 17 (with bounded TOCTOU port collision retry)
        self.set_status(StandaloneStatus::StartingPostgres);
        self.heal_stale_postgres(&runtime, &pgdata_dir, &safe_pgdata, &pg_path_env)
            .await;

        // Register StartingHandles BEFORE invoking `pg_ctl start` so any app exit mid-startup
        // reliably stops PostgreSQL and Node.js via `stop_blocking_for_exit`.
        *self.starting.lock().unwrap() = Some(StartingHandles {
            pgdata_dir: pgdata_dir.clone(),
            pg_ctl_exe: runtime.pg_ctl_exe.clone(),
            pg_bin_dir: runtime.pg_bin.clone(),
            runtime_root: runtime.root.clone(),
            server_pid_file: server_pid_file.clone(),
            pg_job: None,
            node_pid: None,
            node_job: None,
        });

        let mut excluded_pg_ports: Vec<u16> = Vec::new();
        let mut started_pg_port: Option<u16> = None;
        let mut last_pg_err: Option<String> = None;

        for attempt in 0..2 {
            let candidate_pg_port = match pick_available_pg_port_excluding(DEFAULT_PG_PORT, &excluded_pg_ports) {
                Ok(p) => p,
                Err(e) => {
                    self.cleanup_starting_state();
                    self.set_status(StandaloneStatus::Error {
                        stage: "pg_port".into(),
                        message: e.clone(),
                    });
                    return Err(e);
                }
            };

            self.push_log(
                "pg",
                &format!(
                    "Starting portable PostgreSQL 17 on 127.0.0.1:{candidate_pg_port}{} ...",
                    if attempt > 0 { " (retry after port collision)" } else { "" }
                ),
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
                .arg(format!("-h 127.0.0.1 -p {candidate_pg_port}"))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;

            match pg_start_status {
                Ok(st) if st.success() => {
                    self.push_log(
                        "pg",
                        &format!("PostgreSQL 17 started on 127.0.0.1:{candidate_pg_port}"),
                    );
                    started_pg_port = Some(candidate_pg_port);
                    break;
                }
                Ok(st) => {
                    excluded_pg_ports.push(candidate_pg_port);
                    last_pg_err = Some(format!(
                        "[dm:standalone_pg_start_failed|exit {:?}] Failed to start local database; check logs",
                        st.code()
                    ));
                    if attempt == 0 && !self.exit_requested.load(Ordering::SeqCst) {
                        self.push_log(
                            "pg",
                            &format!(
                                "pg_ctl start failed on port {candidate_pg_port} (exit {:?}); retrying with a fresh loopback port...",
                                st.code()
                            ),
                        );
                        self.heal_stale_postgres(&runtime, &pgdata_dir, &safe_pgdata, &pg_path_env)
                            .await;
                        continue;
                    }
                }
                Err(e) => {
                    last_pg_err = Some(format!(
                        "[dm:standalone_pg_start_failed|{e}] Unable to launch local database process"
                    ));
                    break;
                }
            }
        }

        let pg_port = match started_pg_port {
            Some(p) => p,
            None => {
                self.cleanup_starting_state();
                self.ingest_pg_log_tail(&logs_dir, &pg_log_file, 25);
                let msg = last_pg_err.unwrap_or_else(|| {
                    "[dm:standalone_pg_start_failed|unknown] Failed to start local database".into()
                });
                self.push_log("pg", &msg);
                self.set_status(StandaloneStatus::Error {
                    stage: "pg_start".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
        };

        // Immediately bind postmaster + child workers to a dedicated Job Object (`pg_job`)
        // so crashes/Task Manager kills never leave an orphan `postgres.exe` holding `$INSTDIR`.
        let pg_pid = read_postmaster_pid(&pgdata_dir);
        let pg_job = match JobObjectGuard::create() {
            Ok(j) => {
                if let Some(pid_val) = pg_pid {
                    if let Err(err) = j.assign_process_tree(pid_val) {
                        self.push_log("pg", &format!("Warning: {err}"));
                    }
                }
                Some(j)
            }
            Err(err) => {
                self.push_log("pg", &format!("Warning: {err}"));
                None
            }
        };

        {
            let mut st_guard = self.starting.lock().unwrap();
            if self.exit_requested.load(Ordering::SeqCst) || st_guard.is_none() {
                drop(st_guard);
                self.stop_postgres_blocking(&runtime.pg_ctl_exe, &pgdata_dir, &runtime.pg_bin);
                drop(pg_job);
                return Err("[dm:standalone_exiting] Application is exiting; local service start canceled".into());
            }
            if let Some(ref mut starting) = *st_guard {
                starting.pg_job = pg_job;
            }
        }

        // Confirm pg_isready
        if let Err(err) = self
            .wait_for_pg_ready(&runtime, &pg_path_env, pg_port, Duration::from_secs(15))
            .await
        {
            self.cleanup_starting_state();
            self.set_status(StandaloneStatus::Error {
                stage: "pg_ready".into(),
                message: err.clone(),
            });
            return Err(err);
        }

        // Ensure `damail` database exists
        match self
            .ensure_damail_database(&runtime, &pg_path_env, pg_port, &pg_pass)
            .await
        {
            Ok(created_new) => {
                if created_new {
                    is_first_boot = true;
                }
            }
            Err(err) => {
                self.ingest_pg_log_tail(&logs_dir, &pg_log_file, 20);
                self.cleanup_starting_state();
                self.set_status(StandaloneStatus::Error {
                    stage: "createdb".into(),
                    message: err.clone(),
                });
                return Err(err);
            }
        }

        if self.exit_requested.load(Ordering::SeqCst) {
            self.cleanup_starting_state();
            return Err("[dm:standalone_exiting] Application is exiting; local service start canceled".into());
        }

        // Stage 3: Spawn DaMail Node.js 22 Server via standalone-bootstrap.mjs
        let bundled_migration = bundled_migration_tag(&runtime.server_index_js);
        let upgrading = !is_first_boot
            && has_pending_migrations(bundled_migration.as_deref(), read_migration_marker(&base_dir).as_deref());
        self.set_status(if upgrading {
            StandaloneStatus::UpgradingData
        } else {
            StandaloneStatus::StartingServer
        });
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
            // Disable embedded server's Docker-oriented update checker so desktop-side update check
            // (`updates.rs`) is the single authoritative source against `mimoxh/damail_desktop`.
            .env("UPDATE_CHECK", "false")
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
                let msg = format!("[dm:standalone_server_spawn_failed|{e}] Failed to start local service process");
                self.push_log("server", &msg);
                self.cleanup_starting_state();
                self.set_status(StandaloneStatus::Error {
                    stage: "node_spawn".into(),
                    message: msg.clone(),
                });
                return Err(msg);
            }
        };

        let pid = node_child.id().unwrap_or(0);
        write_server_pid_file(&server_pid_file, pid);
        let node_job = match JobObjectGuard::create() {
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

        {
            let mut st_guard = self.starting.lock().unwrap();
            if self.exit_requested.load(Ordering::SeqCst) || st_guard.is_none() {
                drop(st_guard);
                let _ = node_child.start_kill();
                drop(node_job);
                let _ = fs::remove_file(&server_pid_file);
                self.cleanup_starting_state();
                return Err("[dm:standalone_exiting] Application is exiting; local service start canceled".into());
            }
            if let Some(ref mut starting) = *st_guard {
                starting.node_pid = if pid > 0 { Some(pid) } else { None };
                starting.node_job = node_job;
            }
        }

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

        // Wait for `/healthz` + `/api/auth/status` HTTP 200 (180s budget on first-run Drizzle migrations,
        // 30min when existing data still has to be migrated, 60s warm boot)
        let ready_timeout = if is_first_boot {
            FIRST_BOOT_READY_TIMEOUT
        } else if upgrading {
            self.push_log("engine", "Upgrading existing data; this can take several minutes for large mailboxes...");
            UPGRADE_BOOT_READY_TIMEOUT
        } else {
            WARM_BOOT_READY_TIMEOUT
        };
        let ready_res = self
            .wait_for_server_ready(&mut node_child, port, ready_timeout)
            .await;

        if let Err((stage, err)) = ready_res {
            self.push_log("engine", &format!("Server readiness failed ({stage}): {err}"));
            drop(node_stdin);
            let _ = node_child.kill().await;
            let _ = node_child.wait().await;
            self.cleanup_starting_state();
            self.set_status(StandaloneStatus::Error {
                stage: stage.to_string(),
                message: err.clone(),
            });
            return Err(err);
        }

        if let Some(tag) = &bundled_migration {
            if let Err(e) = fs::write(base_dir.join(MIGRATION_MARKER_FILE), format!("{tag}\n")) {
                self.push_log("engine", &format!("Warning: could not save migration marker: {e}"));
            }
        }

        // Atomically transition from Starting -> Running (abort & clean up if app exit began in the meantime)
        let taken_starting = {
            let mut st_guard = self.starting.lock().unwrap();
            if self.exit_requested.load(Ordering::SeqCst) {
                st_guard.take()
            } else {
                let taken = st_guard.take();
                if let Some(mut s) = taken {
                    let run_id = self.run_id_seq.fetch_add(1, Ordering::SeqCst) + 1;
                    let latest_pg_pid = read_postmaster_pid(&pgdata_dir).or(pg_pid);
                    *self.running.lock().unwrap() = Some(RunningHandles {
                        run_id,
                        node_child,
                        node_stdin,
                        node_job: s.node_job.take(),
                        pg_job: s.pg_job.take(),
                        pg_pid: latest_pg_pid,
                        check_pg_in_watchdog: true,
                        pgdata_dir,
                        pg_ctl_exe: runtime.pg_ctl_exe,
                        pg_bin_dir: runtime.pg_bin,
                        server_pid_file,
                        port,
                        pg_port,
                        pid,
                    });
                    let started_at = now_epoch_secs();
                    let mcp_url = format!("http://127.0.0.1:{port}/mcp");
                    drop(st_guard);
                    let running_status = StandaloneStatus::Running {
                        port,
                        pg_port,
                        pid,
                        mcp_url,
                        started_at,
                    };
                    self.invalidate_dir_size_cache();
                    self.push_log(
                        "engine",
                        &format!("DaMail standalone engine ready (PID={pid}, HTTP=127.0.0.1:{port}, PG=127.0.0.1:{pg_port})"),
                    );
                    self.set_status(running_status.clone());
                    self.spawn_watchdog(run_id, WATCHDOG_INTERVAL);
                    return Ok(running_status);
                }
                None
            }
        };

        // App exit raced right as readiness succeeded: tear down everything cleanly.
        drop(node_stdin);
        let _ = node_child.kill().await;
        let _ = node_child.wait().await;
        if let Some(mut s) = taken_starting {
            drop(s.node_job.take());
            let _ = fs::remove_file(&s.server_pid_file);
            self.stop_postgres_blocking(&s.pg_ctl_exe, &s.pgdata_dir, &s.pg_bin_dir);
            drop(s.pg_job.take());
        } else {
            let _ = fs::remove_file(&server_pid_file);
            self.stop_postgres_blocking(&runtime.pg_ctl_exe, &pgdata_dir, &runtime.pg_bin);
        }
        Err("[dm:standalone_exiting] Application is exiting; local service start canceled".into())
    }

    /// Gracefully stop Node.js server (stdin EOF -> SIGINT -> full drain) then PostgreSQL (`pg_ctl stop -m fast`).
    pub async fn stop(&self) -> StandaloneStatus {
        let _guard = self.lifecycle_lock.lock().await;
        self.stop_inner().await;
        self.status()
    }

    /// Restart the standalone engine cleanly while holding `lifecycle_lock` continuously across
    /// `stop + start` so concurrent lifecycle calls cannot interleave.
    pub async fn restart(
        &self,
        configured_port: u16,
        custom_dir: Option<&str>,
    ) -> Result<StandaloneStatus, String> {
        let _guard = self.lifecycle_lock.lock().await;
        self.stop_inner().await;
        self.start_inner(configured_port, custom_dir).await
    }

    /// Synchronous, idempotent shutdown hook invoked during `RunEvent::Exit` to guarantee
    /// zero lingering `node.exe` or `postgres.exe` processes whether the engine is `Running` or mid-`Starting`.
    pub fn stop_blocking_for_exit(&self) {
        self.exit_requested.store(true, Ordering::SeqCst);
        self.cancel_watchdog();

        let taken_running = self.running.lock().unwrap().take();
        if let Some(mut handles) = taken_running {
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

            // Wait up to 12 seconds for Node.js to drain multi-IMAP connections & pool cleanly
            let deadline = Instant::now() + NODE_EXIT_STOP_TIMEOUT;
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
            drop(handles.node_job.take());
            let _ = fs::remove_file(&handles.server_pid_file);

            // 2. Cleanly stop PostgreSQL 17 (`pg_ctl stop -m fast -w -t 20`), THEN drop pg_job
            self.stop_postgres_blocking(
                &handles.pg_ctl_exe,
                &handles.pgdata_dir,
                &handles.pg_bin_dir,
            );
            drop(handles.pg_job.take());
            *self.status.lock().unwrap() = StandaloneStatus::Stopped;
        }

        // 3. Also shut down any in-progress startup (`initdb` / `pg_ctl start` / `wait_for_server_ready`)
        if self.starting.lock().unwrap().is_some() {
            self.push_log(
                "engine",
                "App exiting during standalone startup: stopping in-flight local engine...",
            );
            self.cleanup_starting_state();
            *self.status.lock().unwrap() = StandaloneStatus::Stopped;
        }
    }

    async fn stop_inner(&self) {
        self.cancel_watchdog();
        let taken = self.running.lock().unwrap().take();
        let Some(mut handles) = taken else {
            self.cleanup_starting_state();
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

        // 1. Trigger graceful Node.js shutdown via stdin (15s budget aligned with bootstrap 14s safety timer)
        if let Some(mut stdin) = handles.node_stdin.take() {
            let _ = stdin.write_all(b"SHUTDOWN\n").await;
            let _ = stdin.flush().await;
            let _ = stdin.shutdown().await;
            drop(stdin);
        }

        let deadline = Instant::now() + NODE_GRACEFUL_STOP_TIMEOUT;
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
                &format!(
                    "Node.js graceful stop timed out after {}s; forcing termination.",
                    NODE_GRACEFUL_STOP_TIMEOUT.as_secs()
                ),
            );
            let _ = handles.node_child.kill().await;
            let _ = handles.node_child.wait().await;
        }
        drop(handles.node_job.take());
        let _ = fs::remove_file(&handles.server_pid_file);

        // 2. Stop PostgreSQL cleanly on blocking thread BEFORE dropping pg_job
        let pg_ctl = handles.pg_ctl_exe.clone();
        let pgdata = handles.pgdata_dir.clone();
        let pg_bin = handles.pg_bin_dir.clone();
        let stop_msg = tokio::task::spawn_blocking(move || {
            stop_postgres_sync(&pg_ctl, &pgdata, &pg_bin)
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
        drop(handles.pg_job.take());

        match stop_msg {
            Ok(()) => self.push_log("pg", "PostgreSQL 17 stopped cleanly."),
            Err(e) => self.push_log("pg", &format!("PostgreSQL stop notice: {e}")),
        }

        self.invalidate_dir_size_cache();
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

        let action = match &status_out {
            Ok(out) => decide_stale_pid_action(Ok(out.status.code())),
            Err(_) => decide_stale_pid_action(Err("spawn failed")),
        };

        match action {
            StalePidAction::StopRunning => {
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
                    .arg("15")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    .await;
            }
            StalePidAction::RemoveStalePid => {
                self.push_log(
                    "pg",
                    "pg_ctl status returned 3 (not running); removing stale postmaster.pid lock file.",
                );
                let _ = fs::remove_file(&pid_file);
            }
            StalePidAction::KeepAndLogOnly => match status_out {
                Ok(out) => {
                    self.push_log(
                        "pg",
                        &format!(
                            "pg_ctl status returned unexpected exit code {:?}; preserving postmaster.pid without blind deletion.",
                            out.status.code()
                        ),
                    );
                }
                Err(e) => {
                    self.push_log(
                        "pg",
                        &format!(
                            "Failed to execute pg_ctl status ({e}); preserving postmaster.pid without blind deletion."
                        ),
                    );
                }
            },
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
            "[dm:standalone_pg_ready_timeout|{}] Local database did not become ready within {} seconds",
            timeout.as_secs(),
            timeout.as_secs()
        ))
    }

    async fn ensure_damail_database(
        &self,
        runtime: &StandaloneRuntimePaths,
        pg_path_env: &std::ffi::OsStr,
        pg_port: u16,
        pg_pass: &str,
    ) -> Result<bool, String> {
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
            .map_err(|e| format!("[dm:standalone_createdb_failed|{e}] Unable to create local database"))?;

        if out.status.success() {
            self.push_log("pg", "Created database `damail`.");
            return Ok(true);
        }

        let stderr = String::from_utf8_lossy(&out.stderr);
        if stderr.to_ascii_lowercase().contains("already exists") {
            return Ok(false);
        }

        for line in stderr.lines() {
            self.push_log("pg", line);
        }
        let detail = stderr.lines().last().unwrap_or("see logs").trim();
        Err(format!(
            "[dm:standalone_createdb_failed|{detail}] Failed to create local database"
        ))
    }

    async fn wait_for_server_ready(
        &self,
        node_child: &mut Child,
        port: u16,
        timeout: Duration,
    ) -> Result<(), (&'static str, String)> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(1500))
            .connect_timeout(Duration::from_millis(1000))
            .build()
            .map_err(|e| {
                (
                    "server_ready",
                    format!("[dm:probe_client_init_failed|{e}] Failed to initialize readiness client"),
                )
            })?;

        let health_url = format!("http://127.0.0.1:{port}/healthz");
        let auth_url = format!("http://127.0.0.1:{port}/api/auth/status");
        let started = Instant::now();
        let deadline = started + timeout;
        let mut last_progress_log = started;

        while Instant::now() < deadline {
            if self.exit_requested.load(Ordering::SeqCst) {
                return Err((
                    "exiting",
                    "[dm:standalone_exiting] Application is exiting; local service start canceled".into(),
                ));
            }
            if let Ok(Some(exit_status)) = node_child.try_wait() {
                let logs = self.logs();
                let saw_addr_in_use = logs.iter().rev().take(20).any(|l| {
                    let lower = l.to_ascii_lowercase();
                    lower.contains("eaddrinuse") || lower.contains("address already in use")
                });
                if saw_addr_in_use {
                    return Err((
                        "port_conflict",
                        format!(
                            "[dm:standalone_port_conflict|{port}] Local port {port} is already in use; please choose another port"
                        ),
                    ));
                }
                let tail = logs
                    .into_iter()
                    .rev()
                    .find(|l| l.contains("[server:err]") || l.contains("Error"))
                    .unwrap_or_default();
                let detail = if tail.is_empty() {
                    format!("{exit_status}")
                } else {
                    format!("{exit_status}: {tail}")
                };
                return Err((
                    "server_ready",
                    format!(
                        "[dm:standalone_server_exited|{detail}] Local service exited unexpectedly; check logs"
                    ),
                ));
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

            if last_progress_log.elapsed() >= Duration::from_secs(15) {
                last_progress_log = Instant::now();
                self.push_log(
                    "engine",
                    &format!(
                        "Waiting for local server migrations and startup readiness ({}s / {}s)...",
                        started.elapsed().as_secs(),
                        timeout.as_secs()
                    ),
                );
            }

            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        Err((
            "server_ready",
            format!(
                "[dm:standalone_server_ready_timeout|{}|{port}] Local service did not become ready within {} seconds (127.0.0.1:{port})",
                timeout.as_secs(),
                timeout.as_secs()
            ),
        ))
    }

    fn ingest_pg_log_tail(&self, logs_dir: &Path, pg_log_file: &Path, max_lines: usize) {
        let mut target_files: Vec<PathBuf> = Vec::new();
        if pg_log_file.exists() {
            target_files.push(pg_log_file.to_path_buf());
        }
        // Also inspect the most recently modified PG logging_collector file (`postgresql-*.log`)
        if let Ok(entries) = fs::read_dir(logs_dir) {
            let newest_collector = entries
                .flatten()
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_ascii_lowercase();
                    if name.starts_with("postgresql-") && name.ends_with(".log") {
                        let mtime = e.metadata().ok()?.modified().ok()?;
                        Some((mtime, e.path()))
                    } else {
                        None
                    }
                })
                .max_by_key(|(mtime, _)| *mtime)
                .map(|(_, path)| path);
            if let Some(collector_log) = newest_collector {
                target_files.push(collector_log);
            }
        }
        for file in target_files {
            for line in read_file_tail_utf8_lossy(&file, MAX_PG_LOG_TAIL_BYTES, max_lines) {
                self.push_log("pg:log", &line);
            }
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

fn is_postgres_running_sync(pg_ctl_exe: &Path, pgdata_dir: &Path, pg_bin_dir: &Path) -> bool {
    if !pgdata_dir.join("postmaster.pid").exists() {
        return false;
    }
    let safe_pgdata = pg_safe_path(pgdata_dir);
    let pg_path_env = build_pg_path_env(pg_bin_dir);
    new_hidden_std_cmd(pg_ctl_exe)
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
        .unwrap_or(false)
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
        .arg("20")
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
            .map_err(|e| format!("[dm:standalone_os_error|{e}] Local database immediate stop failed: {e}"))?;
        if !imm.status.success() {
            return Err(format!(
                "[dm:standalone_os_error|{:?}] Local database stop exited with {:?}",
                imm.status.code(),
                imm.status.code()
            ));
        }
    }
    Ok(())
}

/// Deduplicate normalized candidate roots (discovered runtime root + install directory of current exe)
/// used for strictly path-scoped Win32 process cleanup during `--shutdown-engine`.
fn collect_shutdown_roots(runtime_root: Option<&Path>, current_exe: Option<&Path>) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut push_unique = |candidate: PathBuf| {
        let normalized = strip_windows_verbatim_prefix(&candidate);
        let key = normalized.to_string_lossy().to_ascii_lowercase();
        if !key.is_empty()
            && !roots
                .iter()
                .any(|existing| existing.to_string_lossy().to_ascii_lowercase() == key)
        {
            roots.push(normalized);
        }
    };

    if let Some(rt) = runtime_root {
        push_unique(rt.to_path_buf());
    }
    if let Some(exe_dir) = current_exe.and_then(|p| p.parent()) {
        push_unique(exe_dir.to_path_buf());
    }
    roots
}

/// Native Win32 strictly path-scoped fallback sweep for `node.exe` and `postgres.exe` under `roots`.
/// Excludes `self_pid`, terminates any matching executables strictly inside `roots`, and polls briefly
/// (up to `wait_timeout`) until zero matching processes remain so NSIS can safely replace/remove files.
fn sweep_scoped_engine_processes(roots: &[PathBuf], self_pid: u32, wait_timeout: Duration) -> bool {
    if roots.is_empty() {
        return true;
    }
    const TARGET_EXES: [&str; 2] = ["node.exe", "postgres.exe"];

    let terminate_pass = || -> bool {
        let mut found_any = false;
        for root in roots {
            for exe_name in TARGET_EXES {
                for pid in win::find_pids_under_dir(root, exe_name) {
                    if pid == self_pid {
                        continue;
                    }
                    found_any = true;
                    let _ = win::terminate_pid_if_matches(pid, Some(root), exe_name);
                }
            }
        }
        found_any
    };

    if !terminate_pass() {
        return true;
    }

    let deadline = Instant::now() + wait_timeout;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        let mut remaining = false;
        for root in roots {
            for exe_name in TARGET_EXES {
                for pid in win::find_pids_under_dir(root, exe_name) {
                    if pid == self_pid {
                        continue;
                    }
                    remaining = true;
                    let _ = win::terminate_pid_if_matches(pid, Some(root), exe_name);
                }
            }
        }
        if !remaining {
            return true;
        }
    }
    false
}

/// Headless, zero-window shutdown entry used by `damail-desktop.exe --shutdown-engine`
/// (invoked by NSIS `PREINSTALL` / `PREUNINSTALL` hooks before replacing or deleting files).
/// Runs graceful Node + PostgreSQL shutdown followed by a strictly path-scoped native Win32
/// fallback sweep covering both the discovered runtime root and the executable's install directory
/// (zero external shell dependencies). Returns `0` on clean stop / no-op, `1` on error.
pub fn shutdown_engine_headless(config_dir: &Path, custom_data_dir: Option<&str>) -> i32 {
    let default_standalone_dir = config_dir.join("standalone");
    let standalone_dir = custom_data_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|raw| validate_local_data_dir(std::ffi::OsStr::new(raw)).ok())
        .unwrap_or(default_standalone_dir);
    let standalone_dir = strip_windows_verbatim_prefix(&standalone_dir);
    let pgdata_dir = standalone_dir.join("pgdata");
    let server_pid_file = standalone_dir.join("server.pid");

    let runtime = StandaloneRuntimePaths::discover(None).ok();
    let runtime_root = runtime.as_ref().map(|r| r.root.as_path());
    let current_exe = std::env::current_exe().ok();
    let scoped_roots = collect_shutdown_roots(runtime_root, current_exe.as_deref());
    let self_pid = std::process::id();

    // 1. Stop our local Node.js server FIRST (strictly path-verified so we never kill host node.exe)
    if let Some(pid) = read_server_pid_file(&server_pid_file) {
        if pid != self_pid {
            for root in &scoped_roots {
                if win::terminate_pid_if_matches(pid, Some(root), "node.exe") {
                    break;
                }
            }
        }
        let _ = fs::remove_file(&server_pid_file);
    }
    for root in &scoped_roots {
        for pid in win::find_pids_under_dir(root, "node.exe") {
            if pid != self_pid {
                let _ = win::terminate_pid_if_matches(pid, Some(root), "node.exe");
            }
        }
    }

    // 2. Gracefully stop embedded PostgreSQL via `pg_ctl stop -m fast -w -t 20` (fallback `-m immediate`)
    let mut graceful_pg_failed = false;
    if pgdata_dir.join("postmaster.pid").exists() {
        if let Some(ref rt) = runtime {
            if stop_postgres_sync(&rt.pg_ctl_exe, &pgdata_dir, &rt.pg_bin).is_err() {
                graceful_pg_failed = true;
            }
        } else {
            graceful_pg_failed = true;
        }
    }

    // 3. Strictly path-scoped native Win32 fallback sweep for any lingering node.exe / postgres.exe
    //    inside the runtime or install directory, waiting up to 3s for OS handles to release cleanly.
    let swept_clean = sweep_scoped_engine_processes(&scoped_roots, self_pid, Duration::from_secs(3));
    if !swept_clean {
        return 1;
    }
    if graceful_pg_failed && scoped_roots.is_empty() {
        return 1;
    }

    0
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

    #[test]
    fn pending_migrations_are_detected_from_bundled_journal_and_marker() {
        let dir = tempdir().unwrap();
        let index_js = dir.path().join("server").join("index.js");
        let meta = dir.path().join("server").join("drizzle").join("meta");
        fs::create_dir_all(&meta).unwrap();
        assert_eq!(bundled_migration_tag(&index_js), None);

        fs::write(
            meta.join("_journal.json"),
            r#"{"entries":[{"idx":0,"tag":"0000_extensions"},{"idx":33,"tag":"0033_removed_messages"}]}"#,
        )
        .unwrap();
        let bundled = bundled_migration_tag(&index_js);
        assert_eq!(bundled.as_deref(), Some("0033_removed_messages"));

        // Data written by v0.6.0 has no marker yet
        assert_eq!(read_migration_marker(dir.path()), None);
        assert!(has_pending_migrations(bundled.as_deref(), None));
        assert!(has_pending_migrations(bundled.as_deref(), Some("0029_insight_reply_dismissed")));
        assert!(has_pending_migrations(None, Some("0033_removed_messages")));

        fs::write(dir.path().join(MIGRATION_MARKER_FILE), "0033_removed_messages\n").unwrap();
        assert!(!has_pending_migrations(bundled.as_deref(), read_migration_marker(dir.path()).as_deref()));
        assert!(UPGRADE_BOOT_READY_TIMEOUT > FIRST_BOOT_READY_TIMEOUT);
    }

    #[test]
    fn bundled_journal_of_this_repo_is_readable() {
        let index_js = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/index.js");
        assert_eq!(
            bundled_migration_tag(&index_js).as_deref(),
            Some("0035_message_grams")
        );
    }

    /// v0.7.0 data directories carry `migrated-schema` = `0033_removed_messages`; the v0.8.0 runtime bundles
    /// through `0035_message_grams`, so the first launch after upgrading must take the extended upgrade window.
    #[test]
    fn pending_migrations_recognize_v0_7_marker_against_v0_8_journal() {
        let index_js = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/index.js");
        let bundled = bundled_migration_tag(&index_js).expect("repo drizzle journal must be readable");
        assert_eq!(bundled, "0035_message_grams");

        // v0.6.0 (no marker), v0.7.0 (0033) and an interrupted 0034 run must all be flagged as pending.
        assert!(has_pending_migrations(Some(&bundled), None));
        assert!(has_pending_migrations(Some(&bundled), Some("0033_removed_messages")));
        assert!(has_pending_migrations(Some(&bundled), Some("0034_unsubscribe_draft")));

        // Once the marker records the bundled tag, the next launch is a normal warm boot (newline is trimmed).
        assert!(!has_pending_migrations(Some(&bundled), Some("0035_message_grams")));
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(MIGRATION_MARKER_FILE), "0035_message_grams\n").unwrap();
        assert_eq!(
            read_migration_marker(dir.path()).as_deref(),
            Some("0035_message_grams")
        );
        assert!(!has_pending_migrations(
            Some(&bundled),
            read_migration_marker(dir.path()).as_deref()
        ));

        // An unreadable bundled journal falls back to upgrade mode instead of silently going warm.
        assert!(has_pending_migrations(None, Some("0035_message_grams")));
    }

    #[test]
    fn check_pgdata_refuses_to_wipe_non_empty_dir_missing_pg_version() {
        let dir = tempdir().unwrap();

        // 1. Missing pgdata dir -> NeedsInit
        let missing = dir.path().join("missing_pgdata");
        assert_eq!(
            check_pgdata_ready_for_initdb(&missing).unwrap(),
            PgdataInitState::NeedsInit
        );

        // 2. Empty pgdata dir -> NeedsInit
        let empty = dir.path().join("empty_pgdata");
        fs::create_dir_all(&empty).unwrap();
        assert_eq!(
            check_pgdata_ready_for_initdb(&empty).unwrap(),
            PgdataInitState::NeedsInit
        );

        // 3. Harmless empty subdir -> cleaned safely -> NeedsInit
        let harmless = dir.path().join("harmless_pgdata");
        fs::create_dir_all(harmless.join("tmp_empty")).unwrap();
        assert_eq!(
            check_pgdata_ready_for_initdb(&harmless).unwrap(),
            PgdataInitState::NeedsInit
        );
        assert!(!harmless.join("tmp_empty").exists());

        // 4. Existing PG_VERSION -> AlreadyInitialized
        let initialized = dir.path().join("ok_pgdata");
        fs::create_dir_all(&initialized).unwrap();
        fs::write(initialized.join("PG_VERSION"), "17\n").unwrap();
        assert_eq!(
            check_pgdata_ready_for_initdb(&initialized).unwrap(),
            PgdataInitState::AlreadyInitialized
        );

        // 5. Missing PG_VERSION with existing base/ file -> REFUSED and files untouched!
        let corrupt_with_data = dir.path().join("corrupt_data_pgdata");
        let base_file = corrupt_with_data.join("base").join("16384").join("mail.dat");
        fs::create_dir_all(base_file.parent().unwrap()).unwrap();
        fs::write(&base_file, b"precious-user-mail").unwrap();
        let err = check_pgdata_ready_for_initdb(&corrupt_with_data).unwrap_err();
        assert!(err.contains("PG_VERSION"));
        assert_eq!(fs::read(&base_file).unwrap(), b"precious-user-mail");

        // 6. Missing PG_VERSION with empty `global/` PG directory -> REFUSED and untouched!
        let corrupt_global = dir.path().join("corrupt_global_pgdata");
        fs::create_dir_all(corrupt_global.join("global")).unwrap();
        assert!(check_pgdata_ready_for_initdb(&corrupt_global).is_err());
        assert!(corrupt_global.join("global").exists());
    }

    #[test]
    fn decide_stale_pid_action_only_deletes_on_exit_code_3() {
        assert_eq!(decide_stale_pid_action(Ok(Some(0))), StalePidAction::StopRunning);
        assert_eq!(decide_stale_pid_action(Ok(Some(3))), StalePidAction::RemoveStalePid);
        assert_eq!(decide_stale_pid_action(Ok(Some(1))), StalePidAction::KeepAndLogOnly);
        assert_eq!(decide_stale_pid_action(Ok(Some(4))), StalePidAction::KeepAndLogOnly);
        assert_eq!(decide_stale_pid_action(Ok(None)), StalePidAction::KeepAndLogOnly);
        assert_eq!(
            decide_stale_pid_action(Err("access denied")),
            StalePidAction::KeepAndLogOnly
        );
    }

    #[test]
    fn master_key_import_export_roundtrip_and_decrypt_failure_recovery() {
        let dir = tempdir().unwrap();

        // Reject malformed keys
        assert!(validate_master_key_hex("too-short").is_err());
        assert!(validate_master_key_hex(&"z".repeat(64)).is_err());

        // Import uppercase 64-hex key -> normalized lowercase & DPAPI-encrypted
        let raw_upper = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";
        let expected_lower = raw_upper.to_ascii_lowercase();
        let imported = import_dpapi_master_key(dir.path(), raw_upper).unwrap();
        assert_eq!(imported, expected_lower);
        assert_eq!(ensure_dpapi_master_key(dir.path()).unwrap(), expected_lower);

        // Corrupt / other-Windows-account ciphertext -> classified as DecryptFailed (`master_key_decrypt_failed`)
        fs::write(dir.path().join("master_key.dpapi"), b"DMCOOK1\0not-valid-dpapi-blob").unwrap();
        let err = ensure_dpapi_master_key_detailed(dir.path()).unwrap_err();
        assert_eq!(err.stage(), "master_key_decrypt_failed");

        // Recover via import_master_key on StandaloneManager -> resets error & decrypts cleanly
        let mgr = StandaloneManager::new(dir.path().to_path_buf(), None);
        mgr.set_status(StandaloneStatus::Error {
            stage: "master_key_decrypt_failed".into(),
            message: err.into_message(),
        });
        mgr.import_master_key(None, &expected_lower).unwrap();
        assert_eq!(mgr.status(), StandaloneStatus::Stopped);
        assert_eq!(mgr.export_master_key(None).unwrap(), expected_lower);
    }

    fn create_stub_runtime_dir(root: &Path) {
        for rel in [
            "node/node.exe",
            "standalone-bootstrap.mjs",
            "server/index.js",
            "pgsql/bin/initdb.exe",
            "pgsql/bin/pg_ctl.exe",
            "pgsql/bin/pg_isready.exe",
            "pgsql/bin/createdb.exe",
            "pgsql/bin/postgres.exe",
            "pgsql/lib/pg_trgm.dll",
            "pgsql/share/postgres.bki",
        ] {
            let p = root.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, b"stub").unwrap();
        }
        fs::create_dir_all(root.join("server/drizzle")).unwrap();
    }

    #[tokio::test]
    async fn restart_port_conflict_sets_error_status_and_preserves_original_config_port() {
        let dir = tempdir().unwrap();
        let res_dir = dir.path().join("res");
        create_stub_runtime_dir(&res_dir.join("standalone"));

        let data_dir = dir.path().join("data");
        let cfg_path = dir.path().join("desktop-config.json");
        let mut cfg = crate::config::DesktopConfig::default();
        cfg.standalone.port = 8787;
        cfg.save(&cfg_path).unwrap();

        let occupied = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        let busy_port = occupied.local_addr().unwrap().port();

        let mgr = StandaloneManager::new(data_dir, Some(res_dir));
        let res = mgr.restart(busy_port, None).await;
        assert!(res.is_err());
        match mgr.status() {
            StandaloneStatus::Error { stage, .. } => assert_eq!(stage, "port_conflict"),
            other => panic!("expected Error(port_conflict) after failed restart, got {other:?}"),
        }

        // Original config port remains untouched because persistence only happens after startup succeeds
        let reloaded = crate::config::DesktopConfig::load(&cfg_path);
        assert_eq!(reloaded.standalone.port, 8787);
    }

    #[test]
    fn stop_blocking_for_exit_cleans_in_flight_starting_state() {
        let dir = tempdir().unwrap();
        let pid_file = dir.path().join("server.pid");
        fs::write(&pid_file, "999999\n").unwrap();

        let mgr = StandaloneManager::new(dir.path().to_path_buf(), None);
        *mgr.starting.lock().unwrap() = Some(StartingHandles {
            pgdata_dir: dir.path().join("pgdata"),
            pg_ctl_exe: dir.path().join("pg_ctl.exe"),
            pg_bin_dir: dir.path().to_path_buf(),
            runtime_root: dir.path().to_path_buf(),
            server_pid_file: pid_file.clone(),
            pg_job: None,
            node_pid: None,
            node_job: None,
        });

        mgr.stop_blocking_for_exit();
        assert!(mgr.exit_requested.load(Ordering::SeqCst));
        assert!(mgr.starting.lock().unwrap().is_none());
        assert!(!pid_file.exists());
        assert_eq!(mgr.status(), StandaloneStatus::Stopped);
    }

    #[test]
    fn shutdown_engine_headless_is_idempotent_when_idle() {
        let dir = tempdir().unwrap();
        assert_eq!(shutdown_engine_headless(dir.path(), None), 0);
    }

    #[test]
    fn read_file_tail_utf8_lossy_caps_read_at_64kb_and_handles_multibyte_boundaries() {
        let dir = tempdir().unwrap();
        let log_path = dir.path().join("huge-postgres.log");

        // Write ~192 KiB of multi-byte Chinese UTF-8 lines so the 64 KiB seek offset lands mid-line/mid-char
        let mut content = String::new();
        for i in 0..4000 {
            content.push_str(&format!("line-{i:04}-中文日志测试内容-PostgreSQL运行记录\n"));
        }
        assert!(content.len() > 150 * 1024);
        fs::write(&log_path, content.as_bytes()).unwrap();

        let tail = read_file_tail_utf8_lossy(&log_path, MAX_PG_LOG_TAIL_BYTES, 10);
        assert_eq!(tail.len(), 10);
        assert_eq!(tail[0], "line-3990-中文日志测试内容-PostgreSQL运行记录");
        assert_eq!(tail[9], "line-3999-中文日志测试内容-PostgreSQL运行记录");

        // Also works on small files (< 64 KiB)
        let small = dir.path().join("small.log");
        fs::write(&small, "first\nsecond\nthird\n").unwrap();
        assert_eq!(
            read_file_tail_utf8_lossy(&small, MAX_PG_LOG_TAIL_BYTES, 2),
            vec!["second".to_string(), "third".to_string()]
        );
    }

    #[test]
    fn rotate_log_file_and_pg_conf_hardening_work_idempotently() {
        let dir = tempdir().unwrap();
        let pg_log = dir.path().join("postgres.log");
        fs::write(&pg_log, vec![b'x'; 2048]).unwrap();
        assert!(!rotate_log_file_if_needed(&pg_log, 4096));
        assert!(rotate_log_file_if_needed(&pg_log, 1024));
        assert!(!pg_log.exists());
        assert_eq!(fs::metadata(dir.path().join("postgres.1.log")).unwrap().len(), 2048);

        let pgdata = dir.path().join("pgdata");
        fs::create_dir_all(&pgdata).unwrap();
        // Missing postgresql.conf returns explicit error (never silently swallowed)
        assert!(ensure_pg_conf_hardened(&pgdata).is_err());

        fs::write(pgdata.join("postgresql.conf"), "# default\n").unwrap();
        assert_eq!(ensure_pg_conf_hardened(&pgdata).unwrap(), true);
        let conf = fs::read_to_string(pgdata.join("postgresql.conf")).unwrap();
        assert!(conf.contains("logging_collector = on"));
        assert!(conf.contains("log_rotation_size = 8MB"));
        assert!(conf.contains("listen_addresses = '127.0.0.1'"));
        // Second call is idempotent no-op
        assert_eq!(ensure_pg_conf_hardened(&pgdata).unwrap(), false);
    }

    #[tokio::test]
    async fn watchdog_detects_unexpected_child_crash_and_transitions_to_error() {
        let dir = tempdir().unwrap();
        let mgr = StandaloneManager::new(dir.path().to_path_buf(), None);

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<StandaloneStatus>();
        mgr.set_status_callback(Arc::new(move |st| {
            let _ = tx.send(st.clone());
        }));

        // Spawn a real short-lived hidden child process that exits immediately to simulate unexpected crash
        #[cfg(target_os = "windows")]
        let child = new_hidden_tokio_cmd(Path::new("cmd.exe"))
            .args(["/C", "exit", "42"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn dummy child");
        #[cfg(not(target_os = "windows"))]
        let child = tokio::process::Command::new("sh")
            .args(["-c", "exit 42"])
            .spawn()
            .expect("spawn dummy child");

        let pid = child.id().unwrap_or(1);
        let run_id = mgr.run_id_seq.fetch_add(1, Ordering::SeqCst) + 1;
        *mgr.running.lock().unwrap() = Some(RunningHandles {
            run_id,
            node_child: child,
            node_stdin: None,
            node_job: None,
            pg_job: None,
            pg_pid: None,
            check_pg_in_watchdog: false,
            pgdata_dir: dir.path().join("pgdata"),
            pg_ctl_exe: dir.path().join("pg_ctl.exe"),
            pg_bin_dir: dir.path().to_path_buf(),
            server_pid_file: dir.path().join("server.pid"),
            port: 18787,
            pg_port: 55432,
            pid,
        });
        mgr.set_status(StandaloneStatus::Running {
            port: 18787,
            pg_port: 55432,
            pid,
            mcp_url: "http://127.0.0.1:18787/mcp".into(),
            started_at: 1,
        });

        mgr.spawn_watchdog(run_id, Duration::from_millis(50));

        // Wait up to 2s for watchdog to observe process exit and emit Error { stage: "crashed" }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut saw_crashed = false;
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(st)) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                if matches!(&st, StandaloneStatus::Error { stage, .. } if stage == "crashed") {
                    saw_crashed = true;
                    break;
                }
            }
        }

        assert!(saw_crashed, "watchdog must transition crashed process to Error(crashed)");
        assert!(matches!(
            mgr.status(),
            StandaloneStatus::Error { ref stage, .. } if stage == "crashed"
        ));
        assert!(mgr.running.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn dir_size_cache_avoids_redundant_sync_walks_and_refreshes_on_invalidation() {
        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(data_dir.join("mail.eml"), vec![b'a'; 1024]).unwrap();

        let mgr = StandaloneManager::new(data_dir.clone(), None);
        let info1 = mgr.info_async(8787, None).await;
        assert_eq!(info1.data_size_bytes, 1024);

        // Cached read immediately returns 1024 without re-traversing disk
        fs::write(data_dir.join("mail2.eml"), vec![b'b'; 2048]).unwrap();
        let info_cached = mgr.info_cached(8787, None);
        assert_eq!(info_cached.data_size_bytes, 1024);

        // After invalidation, async refresh picks up the new total
        mgr.invalidate_dir_size_cache();
        let info2 = mgr.info_async(8787, None).await;
        assert_eq!(info2.data_size_bytes, 3072);
    }

    #[test]
    fn collect_shutdown_roots_deduplicates_runtime_and_install_dirs_and_sweep_returns_clean_when_idle() {
        let dir = tempdir().unwrap();
        let inst = dir.path().join("DaMail Desktop");
        let rt = inst.join("standalone");
        let exe = inst.join("damail-desktop.exe");
        fs::create_dir_all(&rt).unwrap();

        let roots = collect_shutdown_roots(Some(&rt), Some(&exe));
        assert_eq!(roots.len(), 2);
        assert!(roots.iter().any(|p| p == &rt));
        assert!(roots.iter().any(|p| p == &inst));

        // Duplicate root (case-insensitive on Windows) must collapse to a single entry
        let dup = collect_shutdown_roots(Some(&inst), Some(&exe));
        assert_eq!(dup.len(), 1);

        // Idle temporary root contains no node.exe or postgres.exe processes and exits immediately
        let started = Instant::now();
        assert!(sweep_scoped_engine_processes(
            &roots,
            std::process::id(),
            Duration::from_secs(2)
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn non_windows_standalone_info_reports_clean_unsupported_without_runtime_error() {
        let dir = tempdir().unwrap();
        let mgr = StandaloneManager::new(dir.path().join("nonexistent"), None);
        let info = mgr.info_cached(8787, None);
        assert!(!STANDALONE_SUPPORTED);
        assert!(!info.runtime_available);
        assert!(info.runtime_error.is_none());
        assert_eq!(info.status, StandaloneStatus::Stopped);
    }
}
