import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatBytes,
  formatStandaloneStatusLabel,
  formatTitleBarServerLabel,
  isStandaloneBusy,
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

  it('validates standalone TCP ports strictly within 1024..65535', () => {
    assert.deepEqual(validateStandalonePortInput(8787), { ok: true, port: 8787 });
    assert.deepEqual(validateStandalonePortInput('18787'), { ok: true, port: 18787 });
    assert.equal(validateStandalonePortInput(80).ok, false);
    assert.equal(validateStandalonePortInput(1023).ok, false);
    assert.equal(validateStandalonePortInput(70000).ok, false);
    assert.equal(validateStandalonePortInput('abc').ok, false);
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
      'Local Engine · 127.0.0.1:9001',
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

  it('formats lifecycle status labels and busy state accurately', () => {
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
      '本机服务已就绪 · 127.0.0.1:8787',
    );
  });
});
