/**
 * Bilingual user-friendly error message mapper for DaMail Mobile.
 * Translates structured `[dm:<code>]` backend errors into clean zh-CN / en-US copy
 * with zero raw engineering jargon.
 */

export function localizeMobileError(err: unknown, zh: boolean): string {
  const raw =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : String(err ?? '');

  const match = /^\[dm:([a-z0-9_]+)(?:\|([^\]]*))?\]/.exec(raw.trim());
  const code = match?.[1];
  const detail = match?.[2]?.trim();

  switch (code) {
    case 'url_empty':
      return zh ? '请输入 DaMail 服务器地址' : 'Please enter a DaMail server URL.';
    case 'url_invalid_chars':
      return zh ? '服务器地址不能包含空格或非法字符' : 'Server URL cannot contain spaces or invalid characters.';
    case 'url_scheme_unsupported':
      return zh ? '仅支持 http:// 或 https:// 服务器地址' : 'Only http:// and https:// URLs are supported.';
    case 'url_invalid_format':
      return zh ? '服务器地址格式不正确' : 'Invalid server URL format.';
    case 'url_missing_host':
      return zh ? '服务器地址缺少有效的主机名或 IP' : 'Server URL is missing a valid hostname or IP.';
    case 'url_embedded_credentials':
      return zh ? '不支持在地址中嵌入用户名和密码' : 'Embedded credentials in the URL are not supported.';
    case 'probe_timeout':
      return zh ? '连接超时，请检查服务器地址、端口和网络状态' : 'Connection timed out. Check the server URL, port, and network.';
    case 'probe_unreachable':
      return zh ? '无法连接到服务器，请确认服务已启动且网络可达' : 'Unable to reach the server. Make sure it is running and accessible.';
    case 'probe_network_failed':
      return zh ? '网络请求失败，请检查当前网络连接' : 'Network request failed. Please check your connection.';
    case 'probe_client_init_failed':
      return zh ? '初始化网络连接失败，请稍后重试' : 'Unable to initialize the network connection. Please try again.';
    case 'probe_invalid_redirect':
      return zh ? '服务器返回了无效的重定向地址' : 'Server returned an invalid redirect address.';
    case 'probe_too_many_redirects':
      return zh ? '重定向次数过多，请直接填写最终服务器地址' : 'Too many redirects. Enter the final server URL directly.';
    case 'probe_cross_origin_redirect':
      return zh
        ? `服务器重定向至 ${detail ?? '新地址'}，请确认后再连接`
        : `Server redirected to ${detail ?? 'a new address'}. Confirm before connecting.`;
    case 'probe_not_damail':
      return zh
        ? `地址可访问（HTTP ${detail ?? ''}），但未识别为 DaMail 服务`
        : `Endpoint reachable (HTTP ${detail ?? ''}), but not recognized as DaMail.`;
    case 'profile_not_found':
      return zh ? '未找到该服务器配置' : 'Server profile not found.';
    case 'gateway_no_server':
      return zh ? '尚未连接任何 DaMail 服务器' : 'No DaMail server is currently connected.';
    case 'gateway_bind_failed':
      return zh ? '本地连接服务启动失败，请重新打开应用' : 'Unable to start the local connection service. Please reopen the app.';
    case 'gateway_body_too_large':
      return zh ? '请求内容超过 128 MB 大小限制' : 'Request content exceeds the 128 MB size limit.';
    case 'gateway_proxy_failed':
      return zh ? '服务器请求处理失败，请稍后重试' : 'Unable to complete the server request. Please try again.';
    case 'gateway_timeout':
      return zh ? '服务器响应超时，请稍后重试' : 'Server response timed out. Please try again.';
    case 'gateway_unreachable':
      return zh ? '暂时无法连接 DaMail 服务器' : 'Unable to reach the DaMail server.';
    case 'capability_failed':
      return zh ? '应用连接授权失败，请重新打开应用' : 'Failed to authorize the app connection. Please reopen the app.';
    case 'notify_permission_denied':
      return zh
        ? '系统通知权限未开启，请在系统设置中允许 DaMail 发送通知'
        : 'Notification permission is off. Enable notifications for DaMail in system settings.';
    case 'notify_permission_failed':
    case 'notify_show_failed':
      return zh ? '无法发送系统通知，请检查系统通知权限' : 'Unable to deliver system notification. Check notification permissions.';
    case 'clipboard_failed':
      return zh ? '复制到剪贴板失败' : 'Failed to copy to clipboard.';
    case 'browser_open_failed':
    case 'external_url_invalid':
    case 'external_url_scheme_unsupported':
      return zh ? '无法在系统浏览器中打开该链接' : 'Unable to open this link in the system browser.';
    case 'download_blocked':
    case 'download_invalid_url':
      return zh ? '不支持下载该链接指向的内容' : 'Downloading this link is not supported.';
    case 'download_too_large':
      return zh ? '附件大小超过 128 MB 上限' : 'Attachment exceeds the 128 MB size limit.';
    case 'download_http_failed':
    case 'download_network_failed':
    case 'download_io_failed':
    case 'download_open_failed':
      return zh ? '附件下载或打开失败，请稍后重试' : 'Failed to download or open attachment. Please try again.';
    case 'update_network_failed':
    case 'update_http_failed':
    case 'update_parse_failed':
    case 'update_client_failed':
      return zh ? '暂时无法检查更新，请稍后重试' : 'Unable to check for updates right now. Please try again later.';
    case 'mailto_invalid':
      return zh ? '无效的邮件链接格式' : 'Invalid email link format.';
    case 'cookie_serialize_failed':
      return zh ? '保存登录状态失败，请重新登录后重试' : 'Failed to save your session. Please sign in again.';
    case 'cred_invalid_header':
      return zh ? '本地登录状态已失效，请重新登录' : 'Saved session data is invalid. Please sign in again.';
    case 'config_serialize_failed':
    case 'file_write_failed':
    case 'cred_encrypt_failed':
    case 'cred_decrypt_failed':
      return zh ? '保存本地配置或登录状态失败，请重试' : 'Failed to save local settings or session. Please try again.';
    default:
      return zh ? '操作失败，请稍后重试' : 'Operation failed. Please try again.';
  }
}
