/**
 * Bilingual formatter for structured backend error tokens (`[dm:<code>|<params>] <fallback>`)
 * and server connection status strings. Ensures zero hardcoded Chinese error popups in English
 * UI and zero low-level engineering jargon in user-facing alerts.
 */

const CODED_ERROR_RE = /^\[dm:([a-z0-9_]+)(?:\|([^\]]*))?\]\s*(.*)$/i;

export function extractErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  return String(err ?? '');
}

export function localizeDesktopError(err: unknown, zh: boolean): string {
  const raw = extractErrorMessage(err).trim();
  if (!raw) return zh ? '操作失败，请稍后重试' : 'Operation failed. Please try again.';

  const match = CODED_ERROR_RE.exec(raw);
  if (!match) {
    return raw;
  }

  const code = match[1]!.toLowerCase();
  const params = match[2] ? match[2].split('|') : [];
  const p0 = params[0] ?? '';
  const p1 = params[1] ?? '';

  switch (code) {
    case 'security_restricted_window':
    case 'security_origin_unverified':
    case 'security_origin_mismatch':
      return zh ? '安全策略已拦截该请求' : 'Request blocked by security policy';
    case 'profile_name_required':
      return zh ? '请填写服务器名称' : 'Please enter a server name';
    case 'url_empty':
      return zh ? '请输入服务器地址' : 'Please enter a server URL';
    case 'url_invalid_chars':
      return zh
        ? '服务器地址不能包含空格或控制字符'
        : 'Server URL cannot contain spaces or control characters';
    case 'url_scheme_unsupported':
      return zh ? '仅支持 http:// 或 https:// 协议' : 'Only http:// and https:// URLs are supported';
    case 'url_invalid_format':
      return zh ? '服务器地址格式不正确' : 'Invalid server URL format';
    case 'url_missing_host':
      return zh ? '请输入有效的主机名或 IP' : 'Please enter a valid hostname or IP address';
    case 'url_embedded_credentials':
      return zh
        ? '不支持在地址中内嵌账号密码'
        : 'Embedded username or password in URL is not supported';
    case 'external_url_invalid':
      return zh ? '无效的外部链接' : 'Invalid external link';
    case 'external_url_scheme_unsupported':
      return zh ? '仅允许在浏览器中打开 http(s) 链接' : 'Only http(s) links can be opened in browser';
    case 'probe_timeout':
      return zh
        ? '连接超时：服务器未在 6 秒内响应，请检查地址、端口或防火墙'
        : 'Connection timed out. Check the server address, port, or firewall.';
    case 'probe_unreachable':
      return zh
        ? '无法连接到服务器：目标主机拒绝连接或不可达'
        : 'Unable to connect to the server. Host refused connection or is unreachable.';
    case 'probe_network_failed':
      return zh ? `网络请求失败：${p0}` : `Network request failed: ${p0}`;
    case 'probe_invalid_redirect':
      return zh ? '服务器返回了无效的重定向地址' : 'Server returned an invalid redirect URL';
    case 'probe_too_many_redirects':
      return zh
        ? '重定向次数过多，请直接填写最终服务器地址'
        : 'Too many redirects. Enter the final server URL directly.';
    case 'probe_cross_origin_redirect':
      return zh
        ? `服务器重定向到了新地址：${p0}，请确认后再使用新地址连接`
        : `Server redirected to ${p0}. Confirm before connecting to the new address.`;
    case 'probe_not_damail':
      return zh
        ? `地址可访问（HTTP ${p0}），但未识别为 DaMail 服务`
        : `Address is reachable (HTTP ${p0}), but was not recognized as a DaMail server`;
    case 'probe_client_init_failed':
      return zh ? `初始化网络请求失败：${p0}` : `Failed to initialize network client: ${p0}`;
    case 'shortcut_invalid':
      return zh
        ? `快捷键格式无效（${p0}）`
        : `Invalid shortcut format (${p0})`;
    case 'shortcut_occupied':
      return zh
        ? `全局快捷键 ${p0} 注册失败，可能已被其他程序占用`
        : `Could not register shortcut ${p0}. It may already be in use by another app.`;
    case 'autostart_enable_failed':
      return zh ? '开启开机自动启动失败' : 'Failed to enable launch at startup';
    case 'autostart_disable_failed':
      return zh ? '关闭开机自动启动失败' : 'Failed to disable launch at startup';
    case 'autostart_save_failed':
      return zh ? '保存开机启动设置失败' : 'Failed to save startup preference';
    case 'update_client_failed':
      return zh ? '初始化更新检查失败' : 'Failed to initialize update checker';
    case 'update_parse_failed':
      return zh ? '解析版本信息失败' : 'Failed to parse release information';
    case 'update_http_failed':
      return zh ? `检查更新失败（HTTP ${p0}）` : `Update check failed (HTTP ${p0})`;
    case 'update_network_failed':
      return zh ? '无法访问 GitHub Releases，请检查网络' : 'Unable to reach GitHub Releases';
    case 'clipboard_unavailable':
    case 'clipboard_write_failed':
      return zh ? '无法写入系统剪贴板' : 'Unable to write to system clipboard';
    case 'browser_open_failed':
      return zh ? '无法唤起系统默认浏览器' : 'Unable to open system default browser';
    case 'explorer_open_failed':
      return zh ? '无法打开文件夹' : 'Unable to open folder';
    case 'dir_create_failed':
      return zh ? '无法创建数据目录，请检查磁盘权限' : 'Unable to create data folder. Check permissions.';
    case 'path_not_dir':
      return zh ? '目标路径不是文件夹' : 'Target path is not a folder';
    case 'config_save_failed':
      return zh ? '保存设置失败，请检查磁盘空间或权限' : 'Failed to save settings. Check disk space or permissions.';
    case 'file_write_failed':
      return zh ? '写入本地文件失败，请检查磁盘空间或权限' : 'Failed to write local file. Check disk space or permissions.';
    case 'cred_encrypt_failed':
      return zh ? '加密保存本地凭据失败，请检查当前系统账户权限' : 'Failed to encrypt local credentials.';
    case 'cred_decrypt_failed':
    case 'cred_invalid_header':
      return zh ? '解密本地凭据失败，请重新登录或导入备份主密钥' : 'Failed to decrypt local credentials.';
    case 'cookie_serialize_failed':
      return zh ? '保存登录状态失败' : 'Failed to save session state.';
    case 'notif_show_failed':
      return zh ? '发送系统通知失败，请检查系统通知权限' : 'Failed to display desktop notification. Check system notification settings.';
    case 'notif_permission_denied':
      return zh ? '系统通知权限未开启，请在系统设置中允许 DaMail Desktop 发送通知' : 'Notifications are disabled. Allow notifications for DaMail Desktop in System Settings.';
    case 'notif_bundle_required':
      return zh ? '请在已安装的 DaMail Desktop 应用中使用系统通知' : 'System notifications require running from the DaMail Desktop app.';
    case 'notif_unsupported':
      return zh ? '当前系统不支持桌面通知' : 'Desktop notifications are not supported on this platform.';
    case 'standalone_unsupported_platform':
      return zh
        ? '当前系统仅支持连接远程 DaMail 服务器，暂不支持本机独立服务'
        : 'Local standalone service is not supported on this platform. Please connect to a remote DaMail server.';
    case 'standalone_os_error':
      return zh ? '本机服务运行环境操作失败，请查看运行日志' : 'Local service system operation failed. Check service logs.';
    case 'gateway_bind_failed':
      return zh ? '无法启动本地服务端口，请检查防火墙或安全软件' : 'Failed to bind local service port. Check firewall or security software.';
    case 'standalone_not_running':
      return zh ? '本机服务尚未运行' : 'Local service is not running';
    case 'standalone_failed_to_enter_running':
      return zh ? '本机服务未能进入运行状态' : 'Local service failed to start';
    case 'standalone_save_config_failed':
      return zh ? '保存本机服务设置失败' : 'Failed to save local service settings';
    case 'standalone_invalid_port':
      return zh
        ? '端口必须为 1024 到 65535 之间的整数'
        : 'Port must be an integer between 1024 and 65535';
    case 'standalone_port_conflict':
      return zh
        ? `本机端口 ${p0} 已被其他程序占用，请更换端口后重试`
        : `Local port ${p0} is already in use. Choose another port and try again.`;
    case 'standalone_runtime_missing':
      return zh
        ? '本机服务组件不完整，请重新安装完整安装包'
        : 'Local service components are missing. Please reinstall the desktop installer.';
    case 'standalone_exiting':
      return zh ? '应用正在退出，已取消启动' : 'Application is exiting; startup canceled';
    case 'standalone_stop_before_import':
      return zh
        ? '请先停止本机服务后再导入主密钥'
        : 'Stop the local service before importing a master key';
    case 'standalone_master_key_invalid':
      return zh
        ? '请输入 64 位十六进制主密钥'
        : 'Please enter a 64-character hexadecimal master key';
    case 'standalone_master_key_decrypt_failed':
      return zh
        ? '无法由当前系统账户解密已有主密钥，请在「服务连接 → 数据与主密钥」中导入备份主密钥后重试。'
        : 'Existing master key cannot be decrypted by this Windows account. Import your backup master key in Server Connection -> Data & Master Key.';
    case 'standalone_master_key_read_failed':
    case 'standalone_master_key_corrupt':
      return zh ? '读取主密钥文件失败，请导入备份主密钥' : 'Failed to read master key file. Please import your backup key.';
    case 'standalone_db_secret_failed':
      return zh ? '读取本地数据库凭据失败' : 'Failed to read local database credentials';
    case 'standalone_pgdata_corrupt':
      return zh
        ? '检测到已有数据文件但缺少初始化标记，为保护数据已中止自动初始化。请先打开数据目录备份后再处理。'
        : 'Existing data files were found without an initialization marker. Automatic setup was stopped to protect your data; please back up the data folder first.';
    case 'standalone_initdb_failed':
      return zh ? '初始化本地数据库失败，请查看运行日志' : 'Failed to initialize local database. Check service logs.';
    case 'standalone_pg_port_failed':
      return zh ? '无法为本地数据库分配端口' : 'Unable to allocate a local port for the database';
    case 'standalone_pg_start_failed':
      return zh ? '启动本地数据库失败，请查看运行日志' : 'Failed to start local database. Check service logs.';
    case 'standalone_pg_ready_timeout':
      return zh
        ? `本地数据库在 ${p0} 秒内未就绪，请查看运行日志`
        : `Local database did not become ready within ${p0}s. Check service logs.`;
    case 'standalone_createdb_failed':
      return zh ? '创建本地数据库失败，请查看运行日志' : 'Failed to create local database. Check service logs.';
    case 'standalone_server_spawn_failed':
      return zh ? '启动本机服务进程失败，请查看运行日志' : 'Failed to launch local service process. Check service logs.';
    case 'standalone_server_exited':
      return zh ? '本机服务异常退出，请查看运行日志' : 'Local service exited unexpectedly. Check service logs.';
    case 'standalone_server_ready_timeout':
      return zh
        ? `本机服务在 ${p0} 秒内未就绪（127.0.0.1:${p1}），请查看运行日志`
        : `Local service did not become ready within ${p0}s (127.0.0.1:${p1}). Check service logs.`;
    case 'standalone_crashed':
      return zh
        ? '本机服务意外停止，请点击重启恢复使用'
        : 'Local service stopped unexpectedly. Click Restart to recover.';
    case 'gateway_no_server':
      return zh ? '尚未连接服务器' : 'No active server connected';
    case 'gateway_body_too_large':
      return zh ? '请求内容超过 128 MB 上限' : 'Request exceeds the 128 MB limit';
    case 'gateway_timeout':
      return zh ? '连接服务器超时' : 'Timed out connecting to server';
    case 'gateway_unreachable':
      return zh ? '无法连接到服务器' : 'Unable to connect to server';
    case 'gateway_proxy_failed':
      return zh ? '连接服务器失败' : 'Failed to reach server';
    default:
      return match[3] || raw;
  }
}

/** Format persisted profile status strings such as `ok (12ms)` cleanly for zh-CN & en-US. */
export function formatProfileLastStatus(
  lastStatus: string | null | undefined,
  zh: boolean,
): string | null {
  if (!lastStatus) return null;
  const trimmed = lastStatus.trim();
  if (!trimmed) return null;
  const okWithMs = /^ok\s*\((\d+)\s*ms\)$/i.exec(trimmed);
  if (okWithMs) {
    return `${okWithMs[1]} ms`;
  }
  if (/^ok$/i.test(trimmed)) {
    return zh ? '正常' : 'OK';
  }
  return null;
}
