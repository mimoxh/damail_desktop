import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatBytes,
  formatStandaloneStatusLabel,
  formatTitleBarServerLabel,
  isStandaloneBusy,
  shouldAutoStartStandalone,
  validateStandalonePortInput,
} from '../src/standalone-helpers.ts';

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
});
