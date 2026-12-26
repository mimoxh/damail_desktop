import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatBytes,
  formatStandaloneStatusLabel,
  formatTitleBarServerLabel,
  isStandaloneBusy,
  shouldAutoStartStandalone,
  validateMasterKeyInput,
  validateStandalonePortInput,
} from '../src/standalone-helpers.ts';
import { filterDesktopReleases, REPO_URL, ISSUES_URL, RELEASES_URL } from '../src/lib/about-desktop.ts';
import { formatProfileLastStatus, localizeDesktopError } from '../src/lib/desktop-errors.ts';

describe('standalone helpers', () => {
  it('formats byte sizes cleanly across units', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(-5), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(12 * 1024 * 1024), '12.0 MB');
    assert.equal(formatBytes(250 * 1024 * 1024), '250 MB');
  });

  it('validates standalone TCP ports strictly within 1024..65535 with localized messages', () => {
    assert.deepEqual(validateStandalonePortInput(8787), { ok: true, port: 8787 });
    assert.deepEqual(validateStandalonePortInput('18787'), { ok: true, port: 18787 });
    const badZh = validateStandalonePortInput(80, true);
    assert.equal(badZh.ok, false);
    if (!badZh.ok) assert.match(badZh.error, /1024.*65535/);
    const badEn = validateStandalonePortInput(80, false);
    assert.equal(badEn.ok, false);
    if (!badEn.ok) assert.match(badEn.error, /Port must be an integer between 1024 and 65535/);
    assert.equal(validateStandalonePortInput(1023).ok, false);
    assert.equal(validateStandalonePortInput(70000).ok, false);
    assert.equal(validateStandalonePortInput('abc').ok, false);
  });

  it('suppresses automatic standalone start after explicit user stop', () => {
    assert.equal(
      shouldAutoStartStandalone({
        connMode: 'standalone',
        statusState: 'stopped',
        runtimeAvailable: true,
        starting: false,
        attempted: false,
        skipAutoStart: false,
      }),
      true,
    );
    assert.equal(
      shouldAutoStartStandalone({
        connMode: 'standalone',
        statusState: 'stopped',
        runtimeAvailable: true,
        starting: false,
        attempted: false,
        skipAutoStart: true,
      }),
      false,
    );
    assert.equal(
      shouldAutoStartStandalone({
        connMode: 'remote',
        statusState: 'stopped',
        runtimeAvailable: true,
        starting: false,
        attempted: false,
        skipAutoStart: false,
      }),
      false,
    );
  });

  it('formats localized titlebar pill labels for Standalone vs Remote modes', () => {
    assert.equal(
      formatTitleBarServerLabel({
        mode: 'standalone',
        standalonePort: 8787,
        activeProfileName: 'ignored',
        activeServerUrl: 'http://127.0.0.1:8787',
        zh: true,
      }),
      '本机服务 · 127.0.0.1:8787',
    );
    assert.equal(
      formatTitleBarServerLabel({
        mode: 'standalone',
        standalonePort: 9001,
        activeProfileName: null,
        activeServerUrl: 'http://127.0.0.1:9001',
        zh: false,
      }),
      'Local Service · 127.0.0.1:9001',
    );
    assert.equal(
      formatTitleBarServerLabel({
        mode: 'remote',
        standalonePort: 8787,
        activeProfileName: '家里 NAS',
        activeServerUrl: 'https://mail.home.lan',
        zh: true,
      }),
      '家里 NAS',
    );
  });

  it('formats lifecycle status labels and busy state accurately without low-level jargon', () => {
    assert.equal(isStandaloneBusy({ state: 'initializingDb' }), true);
    assert.equal(isStandaloneBusy({ state: 'startingPostgres' }), true);
    assert.equal(isStandaloneBusy({ state: 'startingServer' }), true);
    assert.equal(isStandaloneBusy({ state: 'upgradingData' }), true);
    assert.equal(isStandaloneBusy({ state: 'stopping' }), true);
    assert.equal(isStandaloneBusy({ state: 'stopped' }), false);
    assert.equal(
      isStandaloneBusy({
        state: 'running',
        port: 8787,
        pgPort: 55432,
        pid: 100,
        mcpUrl: 'http://127.0.0.1:8787/mcp',
        startedAt: 1,
      }),
      false,
    );

    assert.equal(formatStandaloneStatusLabel({ state: 'stopped' }, true), '未启动');
    assert.equal(formatStandaloneStatusLabel({ state: 'stopped' }, false), 'Stopped');
    assert.equal(formatStandaloneStatusLabel({ state: 'initializingDb' }, true), '正在初始化本地数据...');
    assert.equal(formatStandaloneStatusLabel({ state: 'startingPostgres' }, true), '正在启动本地数据库...');
    assert.equal(formatStandaloneStatusLabel({ state: 'startingServer' }, true), '正在启动本机服务...');
    assert.match(formatStandaloneStatusLabel({ state: 'upgradingData' }, true), /正在升级本地数据/);
    assert.match(formatStandaloneStatusLabel({ state: 'upgradingData' }, false), /Upgrading local data/);
    assert.equal(
      formatStandaloneStatusLabel(
        {
          state: 'running',
          port: 8787,
          pgPort: 55432,
          pid: 100,
          mcpUrl: 'http://127.0.0.1:8787/mcp',
          startedAt: 1,
        },
        true,
      ),
      '运行中 · 127.0.0.1:8787',
    );
    assert.equal(
      formatStandaloneStatusLabel(
        {
          state: 'running',
          port: 8787,
          pgPort: 55432,
          pid: 100,
          mcpUrl: 'http://127.0.0.1:8787/mcp',
          startedAt: 1,
        },
        false,
      ),
      'Running · 127.0.0.1:8787',
    );
  });

  it('validates 64-character hex master key input and normalizes lowercase', () => {
    const valid = '0123456789ABCDEF0123456789abcdef0123456789ABCDEF0123456789abcdef';
    assert.deepEqual(validateMasterKeyInput(`  ${valid}  `, true), {
      ok: true,
      key: valid.toLowerCase(),
    });
    assert.equal(validateMasterKeyInput('short', true).ok, false);
    assert.equal(validateMasterKeyInput('g'.repeat(64), false).ok, false);
  });

  it('points desktop about metadata strictly to mimoxh/damail_desktop and filters desktop releases', () => {
    assert.equal(REPO_URL, 'https://github.com/mimoxh/damail_desktop');
    assert.equal(ISSUES_URL, 'https://github.com/mimoxh/damail_desktop/issues');
    assert.equal(RELEASES_URL, 'https://github.com/mimoxh/damail_desktop/releases');

    const filtered = filterDesktopReleases([
      { tag_name: 'v0.5.0', html_url: 'https://github.com/mimoxh/damail_desktop/releases/tag/v0.5.0', assets: [] },
      { tag_name: 'desktop-v0.3.0', html_url: 'u1', draft: true },
      { tag_name: 'desktop-v0.2.0-rc.1', html_url: 'u2', prerelease: true },
      { tag_name: 'desktop-v0.2.0', html_url: 'u3', assets: [{ name: 'DaMail_0.2.0_x64-setup.exe' }] },
      { tag_name: 'v0.1.5', html_url: 'u4', assets: [{ name: 'DaMail_0.1.5_x64-setup.exe' }] },
      { tag_name: 'v0.1.6', html_url: 'u5', assets: [{ name: 'DaMail Desktop_0.1.6_aarch64.dmg' }] },
      { tag_name: 'v0.1.7', html_url: 'u6', assets: [{ name: 'DaMail Desktop_0.1.7_aarch64.app.tar.gz' }] },
    ]);
    assert.deepEqual(
      filtered.map((r) => r.tag_name),
      ['desktop-v0.2.0', 'v0.1.5', 'v0.1.6', 'v0.1.7'],
    );
  });

  it('localizes coded Rust errors cleanly into zh-CN and CJK-free en-US (M-13)', () => {
    const samples = [
      '[dm:standalone_port_conflict|8787] Port 8787 is already in use.',
      '[dm:standalone_crashed] Local service stopped unexpectedly.',
      '[dm:standalone_master_key_decrypt_failed] Master key could not be decrypted.',
      '[dm:probe_redirect_cross_origin|https://mail.example.com] Redirected to https://mail.example.com.',
      '[dm:shortcut_register_failed|Alt+Shift+M] Failed to register shortcut.',
      '[dm:updates_rate_limited] Rate limited.',
      '[dm:config_save_failed|disk full] Failed to save config.',
      '[dm:probe_cross_origin_redirect|https://mail2.example.com] Server redirected to https://mail2.example.com.',
      '[dm:cred_decrypt_failed|access denied] Failed to decrypt local credentials.',
      '[dm:file_write_failed|disk full] Failed to write local file.',
      '[dm:notif_show_failed|denied] Failed to display desktop notification.',
      '[dm:notif_permission_denied] Notification permission is disabled in System Settings.',
      '[dm:notif_bundle_required] Native notifications require running from app bundle.',
      '[dm:standalone_unsupported_platform] Local standalone service is only available on Windows.',
      '[dm:standalone_os_error|access denied] Local service system operation failed.',
    ];

    for (const raw of samples) {
      const zhText = localizeDesktopError(raw, true);
      const enText = localizeDesktopError(raw, false);
      assert.ok(zhText.length > 0);
      assert.ok(enText.length > 0);
      assert.equal(zhText.includes('[dm:'), false, `zh must strip code prefix: ${zhText}`);
      assert.equal(enText.includes('[dm:'), false, `en must strip code prefix: ${enText}`);
      assert.equal(/[\u4e00-\u9fff]/.test(enText), false, `en error must have zero CJK: ${enText}`);
    }

    assert.match(
      formatStandaloneStatusLabel(
        { state: 'error', stage: 'crashed', message: '[dm:standalone_crashed] Local service stopped unexpectedly.' },
        true,
      ),
      /意外停止/,
    );
    assert.equal(
      /[\u4e00-\u9fff]/.test(
        formatStandaloneStatusLabel(
          { state: 'error', stage: 'crashed', message: '[dm:standalone_crashed] Local service stopped unexpectedly.' },
          false,
        ),
      ),
      false,
    );
  });

  it('formats server profile lastStatus cleanly without raw ok(...) strings', () => {
    assert.equal(formatProfileLastStatus('ok (18ms)', true), '18 ms');
    assert.equal(formatProfileLastStatus('ok (18ms)', false), '18 ms');
    assert.equal(formatProfileLastStatus('ok', true), '正常');
    assert.equal(formatProfileLastStatus('ok', false), 'OK');
    assert.equal(formatProfileLastStatus('error: timeout', true), null);
    assert.equal(formatProfileLastStatus(null, true), null);
  });
});
