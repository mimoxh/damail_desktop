#!/usr/bin/env node
/**
 * DaMail verification helper (cross-platform: Windows / macOS / Linux; Node.js 22+).
 *
 * Subcommands:
 *   doctor     Read-only readiness probe for a running DaMail server (or the local standalone engine):
 *              /healthz + /api/auth/status + optional data-dir marker/config + runtime bundle version.
 *   setup      First-run admin creation: POST /api/auth/setup, save the dm_session cookie to a cookie jar.
 *   login      Password login: POST /api/auth/login, save the dm_session cookie to a cookie jar.
 *   mcp-probe  MCP Streamable HTTP probe: initialize + tools/list + tools/call get_capabilities,
 *              asserts version/tools and writes JSON evidence.
 *   cleanup    Stop a Desktop instance this run started: `<exe> --shutdown-engine`, stop the recorded
 *              app PID only when its image path matches, then report leftover node.exe/postgres.exe only
 *              under the runtime/install roots and msedgewebview2.exe only with this data dir's
 *              --user-data-dir. NEVER kills by process name.
 *
 * Run with `--help` for options. Exits 0 on pass, 1 on failed checks, 2 on usage errors.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_TIMEOUT_MS = 20_000;
const MCP_ACCEPT = 'application/json, text/event-stream';

function usage() {
  console.log(
    [
      'Usage: node verify-damail-helper.mjs <command> [options]',
      '',
      '  doctor --url <http://127.0.0.1:8787> [--data-dir <dir>] [--runtime-dir <standalone>]',
      '         [--expect-version 0.8.0] [--expect-migration 0035_message_grams] [--json]',
      '  setup  --url <http://127.0.0.1:8787> --username <user> --password <pass> [--cookie-jar <file>] [--json]',
      '  login  --url <http://127.0.0.1:8787> --username <user> --password <pass> [--cookie-jar <file>] [--json]',
      '  mcp-probe --url <http://127.0.0.1:8787> --cookie-jar <file> [--expect-version 0.8.0]',
      '            [--expect-tool wait_for_email]... [--out-dir <dir>] [--json]',
      '  cleanup --exe <damail-desktop(.exe)> --data-dir <dir> [--app-pid <pid>] [--runtime-root <dir>] [--json]',
      '',
      'Notes: session-cookie requests to /mcp and other non-GET endpoints must send `x-damail: 1`',
      '       (v0.8.0 CSRF guard); /api/auth/login allows 10 failed attempts per IP per 10 minutes.',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  const multi = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      let value = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          value = next;
          i++;
        } else {
          value = true;
        }
      }
      flags[key] = value;
      if (key === 'expect-tool') {
        multi['expect-tool'] = [...(multi['expect-tool'] ?? []), String(value)];
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0], flags, multi };
}

function fail(message, code = 2) {
  console.error(`[verify-damail-helper] ${message}`);
  process.exit(code);
}

function normalizeBaseUrl(raw) {
  if (!raw || raw === true) fail('--url is required');
  return String(raw).replace(/\/+$/, '');
}

async function fetchResponse(url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let res;
  let text = '';
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    text = await res.text();
  } catch (err) {
    return { ok: false, status: 0, contentType: '', text: '', body: null, setCookies: [], error: String(err?.message ?? err) };
  }
  let body = null;
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return {
    ok: res.ok,
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    text,
    body,
    setCookies,
    error: null,
  };
}

function readCookieJar(file) {
  if (!file || file === true) return {};
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (parsed.cookies && typeof parsed.cookies === 'object') return parsed.cookies;
      return parsed;
    }
  } catch {
    // fall through: treat as raw Cookie header text
  }
  const cookies = {};
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return cookies;
}

function writeCookieJar(file, cookies) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ cookies }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function cookieHeader(cookies) {
  return Object.entries(cookies)
    .map(([key, value]) => `${key}=${value}`)
    .join('; ');
}

function sessionCookieFrom(setCookies) {
  for (const header of setCookies) {
    const pair = header.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq).trim() === 'dm_session') {
      return { name: 'dm_session', value: pair.slice(eq + 1).trim() };
    }
  }
  return null;
}

function embeddedVersion(bundlePath) {
  const text = fs.readFileSync(bundlePath, 'utf8');
  const match = /["']?version["']?\s*:\s*["']([^"']+)["']/.exec(text);
  return match ? match[1] : null;
}

async function cmdDoctor(flags) {
  const baseUrl = normalizeBaseUrl(flags.url);
  const problems = [];
  const report = { command: 'doctor', url: baseUrl, checks: {} };

  const health = await fetchResponse(`${baseUrl}/healthz`);
  const healthOk = health.status === 200 && health.body && health.body.ok === true;
  report.checks.healthz = { ok: healthOk, status: health.status, body: health.body, error: health.error };
  if (!healthOk) problems.push(`/healthz not ready (status=${health.status}${health.error ? `, ${health.error}` : ''})`);

  const auth = await fetchResponse(`${baseUrl}/api/auth/status`);
  const authOk = auth.status === 200 && auth.body && typeof auth.body === 'object' && typeof auth.body.needsSetup === 'boolean';
  report.checks.authStatus = {
    ok: authOk,
    status: auth.status,
    needsSetup: authOk ? auth.body.needsSetup : null,
    loggedIn: authOk ? Boolean(auth.body.user) : false,
    user: authOk ? auth.body.user?.username ?? null : null,
    error: auth.ok ? null : auth.body?.error ?? auth.error,
  };
  if (!authOk) problems.push(`/api/auth/status failed (status=${auth.status})`);

  if (flags['data-dir'] && flags['data-dir'] !== true) {
    const dataDir = path.resolve(String(flags['data-dir']));
    const detail = { exists: fs.existsSync(dataDir), configMode: null, standalonePort: null, gatewayPort: null, migratedSchema: null };
    if (!detail.exists) {
      problems.push(`data dir does not exist: ${dataDir}`);
    } else {
      const configPath = path.join(dataDir, 'desktop-config.json');
      if (fs.existsSync(configPath)) {
        try {
          const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
          detail.configMode = config.mode ?? null;
          detail.standalonePort = config.standalone?.port ?? null;
          detail.gatewayPort = config.gatewayPort ?? null;
        } catch (err) {
          problems.push(`desktop-config.json is unreadable: ${err.message}`);
        }
      } else {
        problems.push(`desktop-config.json missing under ${dataDir}`);
      }
      const markerPath = path.join(dataDir, 'standalone', 'migrated-schema');
      if (fs.existsSync(markerPath)) detail.migratedSchema = fs.readFileSync(markerPath, 'utf8').trim();
      const pidPath = path.join(dataDir, 'standalone', 'server.pid');
      if (fs.existsSync(pidPath)) detail.serverPid = Number(fs.readFileSync(pidPath, 'utf8').trim()) || null;
    }
    report.checks.dataDir = detail;
    if (flags['expect-migration'] && flags['expect-migration'] !== true) {
      const expected = String(flags['expect-migration']);
      const markerOk = detail.migratedSchema === expected;
      report.checks.migrationMarker = { ok: markerOk, expected, actual: detail.migratedSchema };
      if (!markerOk) problems.push(`migrated-schema is ${JSON.stringify(detail.migratedSchema)}, expected ${JSON.stringify(expected)}`);
    }
    if (flags['runtime-dir'] && flags['runtime-dir'] !== true) {
      const bundlePath = path.join(path.resolve(String(flags['runtime-dir'])), 'server', 'index.js');
      if (!fs.existsSync(bundlePath)) {
        problems.push(`runtime bundle missing: ${bundlePath}`);
      } else {
        const version = embeddedVersion(bundlePath);
        report.checks.runtimeBundle = { ok: true, path: bundlePath, embeddedVersion: version };
        if (flags['expect-version'] && flags['expect-version'] !== true) {
          const expected = String(flags['expect-version']);
          const versionOk = version === expected;
          report.checks.runtimeBundle.ok = versionOk;
          report.checks.runtimeBundle.expected = expected;
          if (!versionOk) problems.push(`runtime bundle embeds version ${JSON.stringify(version)}, expected ${JSON.stringify(expected)}`);
        }
      }
    }
  } else if (flags['expect-version'] && flags['expect-version'] !== true) {
    problems.push('--expect-version requires --data-dir and --runtime-dir (server/index.js)');
  }

  report.ok = problems.length === 0;
  report.problems = problems;
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

async function cmdAuth(command, flags) {
  const baseUrl = normalizeBaseUrl(flags.url);
  const username = flags.username;
  const password = flags.password;
  if (!username || username === true || !password || password === true) {
    fail(`${command} requires --username and --password`);
  }
  const route = command === 'setup' ? '/api/auth/setup' : '/api/auth/login';
  const res = await fetchResponse(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: String(username), password: String(password) }),
  });
  const session = sessionCookieFrom(res.setCookies);
  const result = {
    command,
    url: `${baseUrl}${route}`,
    status: res.status,
    ok: res.ok,
    body: res.body,
    error: res.error,
    cookieSaved: false,
    cookieJar: null,
  };
  if (session && flags['cookie-jar'] && flags['cookie-jar'] !== true) {
    const jar = readCookieJar(String(flags['cookie-jar']));
    jar[session.name] = session.value;
    writeCookieJar(String(flags['cookie-jar']), jar);
    result.cookieSaved = true;
    result.cookieJar = path.resolve(String(flags['cookie-jar']));
  } else if (res.ok && !session) {
    result.note = 'no dm_session Set-Cookie returned';
  }
  console.log(JSON.stringify(result, null, 2));
  return res.ok ? 0 : 1;
}

function parseMcpBody(contentType, raw, requestId) {
  if (contentType.includes('text/event-stream')) {
    const events = [];
    for (const block of raw.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter(Boolean);
      if (!dataLines.length) continue;
      try {
        events.push(JSON.parse(dataLines.join('\n')));
      } catch {
        // ignore keepalive / non-JSON events
      }
    }
    return events.find((event) => event && event.id === requestId) ?? events.at(-1) ?? null;
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function mcpCall(baseUrl, cookieHeaderValue, payload, timeoutMs = 45_000) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: MCP_ACCEPT,
    'x-damail': '1',
  };
  if (cookieHeaderValue) headers.Cookie = cookieHeaderValue;
  const res = await fetchResponse(
    `${baseUrl}/mcp`,
    { method: 'POST', headers, body: JSON.stringify(payload) },
    timeoutMs,
  );
  return {
    status: res.status,
    ok: res.status === 200,
    contentType: res.contentType,
    raw: res.text,
    parsed: parseMcpBody(res.contentType, res.text, payload.id),
    error: res.error,
  };
}

function parseToolResult(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = result.content?.find?.((item) => item?.type === 'text')?.text;
  if (typeof text === 'string') {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return null;
}

async function cmdMcpProbe(flags, multi) {
  const baseUrl = normalizeBaseUrl(flags.url);
  if (!flags['cookie-jar'] || flags['cookie-jar'] === true) fail('mcp-probe requires --cookie-jar <file>');
  const cookies = readCookieJar(String(flags['cookie-jar']));
  const cookieValue = cookieHeader(cookies);
  if (!cookieValue) fail(`cookie jar has no cookies: ${flags['cookie-jar']}`);

  const problems = [];
  const outDir = flags['out-dir'] && flags['out-dir'] !== true ? path.resolve(String(flags['out-dir'])) : null;
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  const writeJson = (name, value) => {
    if (outDir) fs.writeFileSync(path.join(outDir, name), JSON.stringify(value, null, 2) + '\n', 'utf8');
  };

  const init = await mcpCall(baseUrl, cookieValue, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'verify-damail-helper', version: '1.0.0' },
    },
  });
  writeJson('initialize.json', { status: init.status, contentType: init.contentType, response: init.parsed ?? init.raw });
  if (!init.ok || !init.parsed || init.parsed.error) {
    problems.push(`initialize failed (status=${init.status}${init.parsed?.error ? `, ${JSON.stringify(init.parsed.error)}` : ''})`);
  }

  const list = await mcpCall(baseUrl, cookieValue, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  writeJson('tools-list.json', { status: list.status, contentType: list.contentType, response: list.parsed ?? list.raw });
  const tools = Array.isArray(list.parsed?.result?.tools) ? list.parsed.result.tools.map((tool) => tool.name) : [];
  if (!list.ok || !list.parsed || list.parsed.error) {
    problems.push(`tools/list failed (status=${list.status})`);
  } else if (!tools.length) {
    problems.push('tools/list returned no tools');
  }

  const call = await mcpCall(baseUrl, cookieValue, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_capabilities', arguments: {} },
  });
  const capabilities = parseToolResult(call.parsed?.result);
  writeJson('get-capabilities.json', {
    status: call.status,
    contentType: call.contentType,
    response: call.parsed ?? call.raw,
    capabilities,
  });
  if (!call.ok || !call.parsed || call.parsed.error) {
    problems.push(`tools/call get_capabilities failed (status=${call.status}${call.parsed?.error ? `, ${JSON.stringify(call.parsed.error)}` : ''})`);
  } else if (!capabilities) {
    problems.push('get_capabilities returned no structured content');
  }

  const serverVersion = init.parsed?.result?.serverInfo?.version ?? null;
  const expectedVersion = flags['expect-version'] && flags['expect-version'] !== true ? String(flags['expect-version']) : null;
  if (expectedVersion) {
    if (serverVersion !== expectedVersion) {
      problems.push(`initialize serverInfo.version is ${JSON.stringify(serverVersion)}, expected ${JSON.stringify(expectedVersion)}`);
    }
    if (capabilities && capabilities.version !== expectedVersion) {
      problems.push(`get_capabilities version is ${JSON.stringify(capabilities.version)}, expected ${JSON.stringify(expectedVersion)}`);
    }
  }
  const expectedTools = multi['expect-tool'] ?? [];
  for (const tool of expectedTools) {
    if (!tools.includes(tool)) problems.push(`tools/list is missing expected tool: ${tool}`);
  }

  const summary = {
    command: 'mcp-probe',
    url: `${baseUrl}/mcp`,
    ok: problems.length === 0,
    problems,
    serverInfo: init.parsed?.result?.serverInfo ?? null,
    protocolVersion: init.parsed?.result?.protocolVersion ?? null,
    tools,
    capabilities: capabilities
      ? {
          version: capabilities.version ?? null,
          commit: capabilities.commit ?? null,
          authKind: capabilities.authKind ?? null,
          scopes: capabilities.scopes ?? null,
          authorizedTools: capabilities.authorizedTools ?? null,
        }
      : null,
    expectedVersion,
    expectedTools,
  };
  writeJson('summary.json', summary);
  console.log(JSON.stringify(summary, null, 2));
  return summary.ok ? 0 : 1;
}

function normalizeWinPath(p) {
  return String(p)
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

function isPathUnderAnyRoot(candidate, roots) {
  const normalized = normalizeWinPath(candidate);
  if (!normalized) return false;
  return roots.some((root) => {
    const normalizedRoot = normalizeWinPath(root);
    return Boolean(normalizedRoot) && (normalized === normalizedRoot || normalized.startsWith(normalizedRoot + '\\'));
  });
}

function runPowerShellJson(script) {
  if (process.platform !== 'win32') return { ok: false, data: null, error: 'not windows' };
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  const stdout = (res.stdout ?? '').trim();
  if (!stdout) return { ok: true, data: null, error: res.stderr?.trim() || null };
  try {
    return { ok: true, data: JSON.parse(stdout), error: null };
  } catch (err) {
    return { ok: false, data: null, error: `invalid JSON from PowerShell: ${err.message}` };
  }
}

function windowsProcesses() {
  const script =
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('node.exe','postgres.exe','msedgewebview2.exe') } | " +
    'Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress';
  const out = runPowerShellJson(script);
  if (!out.ok) return [];
  if (!out.data) return [];
  return Array.isArray(out.data) ? out.data : [out.data];
}

function scanLeftovers({ roots, webviewDataDir }) {
  if (process.platform !== 'win32') {
    return { scanned: false, note: 'path-scoped leftover scan implemented for Windows (Win32_Process); check recorded PIDs manually on this OS', leftovers: [] };
  }
  const normalizedWebview = webviewDataDir ? normalizeWinPath(webviewDataDir) : null;
  const leftovers = [];
  for (const proc of windowsProcesses()) {
    const name = String(proc.Name ?? '').toLowerCase();
    const exePath = proc.ExecutablePath ? String(proc.ExecutablePath) : '';
    const cmd = proc.CommandLine ? String(proc.CommandLine) : '';
    if ((name === 'node.exe' || name === 'postgres.exe') && isPathUnderAnyRoot(exePath, roots)) {
      leftovers.push({ pid: proc.ProcessId, name: proc.Name, executablePath: exePath });
    } else if (name === 'msedgewebview2.exe' && normalizedWebview) {
      const normalizedCmd = cmd.replace(/\//g, '\\').toLowerCase();
      if (normalizedCmd.includes(`--user-data-dir=${normalizedWebview}`) || normalizedCmd.includes(`--user-data-dir="${normalizedWebview}"`)) {
        leftovers.push({ pid: proc.ProcessId, name: proc.Name, executablePath: exePath });
      }
    }
  }
  return { scanned: true, note: null, leftovers };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cmdCleanup(flags) {
  const exe = flags.exe && flags.exe !== true ? path.resolve(String(flags.exe)) : null;
  const dataDir = flags['data-dir'] && flags['data-dir'] !== true ? path.resolve(String(flags['data-dir'])) : null;
  if (!exe || !dataDir) fail('cleanup requires --exe <damail-desktop(.exe)> and --data-dir <dir>');

  const problems = [];
  const roots = [];
  if (fs.existsSync(exe)) roots.push(path.dirname(exe));
  if (flags['runtime-root'] && flags['runtime-root'] !== true) roots.push(path.resolve(String(flags['runtime-root'])));
  if (!fs.existsSync(exe)) problems.push(`executable not found: ${exe}`);

  let shutdown = { status: null, stdout: '', stderr: '', error: null };
  if (fs.existsSync(exe)) {
    const res = spawnSync(exe, ['--shutdown-engine'], {
      env: { ...process.env, DAMAIL_DESKTOP_DATA_DIR: dataDir },
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    shutdown = {
      status: res.status,
      stdout: (res.stdout ?? '').trim().slice(0, 4000),
      stderr: (res.stderr ?? '').trim().slice(0, 4000),
      error: res.error ? String(res.error.message ?? res.error) : null,
    };
    if (res.status !== 0) problems.push(`--shutdown-engine exited with ${res.status}`);
  }

  let stoppedAppPid = null;
  const appPidRaw = flags['app-pid'];
  if (appPidRaw !== undefined && appPidRaw !== true) {
    const appPid = Number(appPidRaw);
    if (!Number.isInteger(appPid) || appPid <= 0) {
      problems.push(`invalid --app-pid: ${appPidRaw}`);
    } else if (process.platform === 'win32') {
      const info = runPowerShellJson(
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${appPid}"; if ($p) { [pscustomobject]@{ ProcessId=$p.ProcessId; Name=$p.Name; ExecutablePath=$p.ExecutablePath } | ConvertTo-Json -Compress }`,
      );
      if (info.ok && info.data) {
        const actual = normalizeWinPath(info.data.ExecutablePath ?? '');
        if (actual && actual === normalizeWinPath(exe)) {
          spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${appPid} -Force`], {
            encoding: 'utf8',
            timeout: 20_000,
            windowsHide: true,
          });
          stoppedAppPid = appPid;
        } else {
          problems.push(`app pid ${appPid} image path does not match ${exe}; not stopping it`);
        }
      }
    } else {
      try {
        process.kill(appPid, 'SIGTERM');
        stoppedAppPid = appPid;
      } catch {
        // already gone
      }
    }
  }

  const webviewDataDir = path.join(dataDir, 'webview2');
  let scan = { scanned: false, note: 'pending', leftovers: [] };
  for (let attempt = 0; attempt < 6; attempt++) {
    scan = scanLeftovers({ roots, webviewDataDir });
    if (!scan.leftovers.length) break;
    await sleep(500);
  }
  if (scan.leftovers.length) {
    problems.push(`leftover processes remain: ${scan.leftovers.map((p) => `${p.name}:${p.pid}`).join(', ')}`);
  }

  const result = {
    command: 'cleanup',
    ok: problems.length === 0,
    problems,
    exe,
    dataDir,
    roots,
    shutdown,
    stoppedAppPid,
    scan,
  };
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

async function main() {
  const { command, flags, multi } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    usage();
    return command ? 0 : 2;
  }
  switch (command) {
    case 'doctor':
      return cmdDoctor(flags);
    case 'setup':
    case 'login':
      return cmdAuth(command, flags);
    case 'mcp-probe':
      return cmdMcpProbe(flags, multi);
    case 'cleanup':
      return cmdCleanup(flags);
    default:
      console.error(`[verify-damail-helper] unknown command: ${command}`);
      usage();
      return 2;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`[verify-damail-helper] fatal: ${err?.stack ?? err}`);
    process.exitCode = 1;
  });
