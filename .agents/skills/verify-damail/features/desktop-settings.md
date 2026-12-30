# Desktop settings, about and shell

The desktop shell exposes product settings (startup, tray, shortcuts, updates), the about/changelog pages that prove the running version, the native notification settings page, and the frameless Windows title bar. The about page and the build artifacts must agree on the v0.8.0 version; the macOS build hides the Windows-only standalone entry points.

## Sub-features

- `settings-desktop` opens `/settings/desktop` with launch/minimize-to-tray/close behavior, autostart, global shortcut (default `Alt+Shift+M`), update check and about/changelog links.
- `settings-about` opens `/settings/about` and shows the desktop version `v0.8.0 (<commit>)` from `desktop/package.json` via `__APP_RELEASE__`.
- `settings-changelog` opens `/settings/changelog` with desktop-only release history (`desktop-v*` tags) and no upstream Docker links.
- `settings-notifications` opens `/notify/desktop` with native notification toggles, quiet hours, new-mail filter, per-account mute and `发送测试通知` / test notification.
- `shell-titlebar` covers the frameless title bar minimize / maximize / close controls, tray and close-to-tray behavior.
- `settings-macos-guards` on macOS shows remote-only UI (no local service, no Windows-specific wording).

## How to get to it (user POV)

- Desktop left navigation: `设置` / Settings → `桌面设置` (`/settings/desktop`), `关于` (`/settings/about`), `更新日志` (`/settings/changelog`), `通知` → `本机通知` (`/notify/desktop`) or the `/settings/connection` entry on Windows.
- Title-bar buttons at the top-right: minimize `最小化` / `Minimize`, maximize/restore `最大化`/`还原` (`Maximize`/`Restore`), close `关闭` / `Close`.
- Tray icon menu (Windows): open main window, toggle window, quit.

## Driving it with verify-damail-helper

Preconditions:

- A running Desktop instance in an isolated `DAMAIL_DESKTOP_DATA_DIR` (Standalone or Remote; `doctor` passes). `shortcuts.enabled: false` is seeded so no global hotkey is registered during non-shortcut checks.
- The artifact under test is the v0.8.0 build (`desktop/package.json` `0.8.0`; Windows `desktop/src-tauri/target/release/damail-desktop.exe` or installed copy).

- **About shows the v0.8.0 build.** Open `/settings/about` in the window (navigate via the settings sidebar; computer-use / UIA). The version line reads `v0.8.0 (<short commit>)` (the commit comes from `DAMAIL_DESKTOP_COMMIT` or `git rev-parse --short HEAD` at build time) and the links point to `github.com/mimoxh/damail_desktop`, not `gopkg-dev/damail`. Capture `$EV/screenshots/about.png` and the UIA text excerpt.
- **Changelog is desktop-only.** Open `/settings/changelog`. It lists `desktop-v*` releases (not upstream `v0.8.0` Docker notes) and contains no `docker compose pull` string. Capture `$EV/screenshots/changelog.png`.
- **Desktop settings page.** Open `/settings/desktop`. The toggles exist: launch at login (`开机自启`), start minimized (`开机隐藏托盘`), close behavior (`关闭窗口时最小化到托盘` / `退出`), global shortcut (the seeded config has `shortcuts.enabled: false` — do not toggle it in an isolated run), update check and about/changelog entries. Change a harmless preference (for example `closeBehavior`), confirm `desktop-config.json` under `<DATA>` reflects the new value, then restore it.
- **Notifications page.** Open `/notify/desktop`. The switches are present (new mail, sound, taskbar badge, quiet hours, mail filter mode, per-account mute, event alerts) and the test-notification action is available; triggering it posts a native Windows toast (or macOS notification) and records a `desktop:notifications` entry. Capture a screenshot and check `<DATA>/desktop-config.json` `notifications` after toggling one switch and restoring it.
- **Title-bar controls.** Via computer-use click `最大化` / `Maximize` then `还原` / `Restore`; the window fills the work area and returns (`windowBounds` in `desktop-config.json`, `maximized` flips). Click `最小化` / `Minimize` (or use the system shortcut) and restore from taskbar/tray. With `closeBehavior: "exit"` seeded, clicking `关闭` / `Close` exits the process — verify with the cleanup leftover scan (no `damail-desktop` PID, no engine `node.exe`/`postgres.exe` under the runtime root) and confirm evidence files remain.
- **macOS remote-only guards.** On macOS `/settings/desktop` shows the macOS wording (`隐藏到菜单栏` / `Hide to Menu Bar`, Dock badge wording) and the connection page hides the local-service card; no Windows standalone strings appear. Capture the settings screenshot.
- **Version cross-check.** Compare the About string, `desktop/src-tauri/tauri.conf.json` `version`, `desktop/package.json` `version` and the NSIS/portable artifact names: all must be `0.8.0`. Run `node --test desktop/test/v080-version-single-source.test.ts` for the repository-wide version matrix.
- **Proof.** Screenshots of about/changelog/desktop settings/notifications, UIA text excerpts, before/after `desktop-config.json` diff (redacted), and `$EV/build/sha256.txt`.

## Gotchas

- The `desktop-v*` tag check is strict: the About page filters releases by `desktop-v*` and ignores upstream `v0.8.0` tags; a missing `desktop-v0.8.0` release only hides the changelog/update entry, not the About version string.
- Closing the window minimizes to the tray when `closeBehavior` is `minimizeToTray` (the default); a computer-use "close window" action does not terminate the process. Seed `closeBehavior: "exit"` for teardown tests or use `cleanup --shutdown-engine` plus the recorded PID.
- Do not enable `开机自启` or change the global shortcut in an isolated run unless you restore them: autostart writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\DaMail Desktop` and the shortcut grabs `Alt+Shift+M` system-wide. Back up the previous values if you must test them.
- Native test notifications pop real Windows toasts that may be suppressed by Focus Assist; inspect `desktop-config.json` `notifications` and the app logs as the primary evidence.
- On this repo the desktop settings/about pages are desktop-only overrides (`about-desktop.ts`, `Updates` hooks) that must stay detached from upstream `gopkg-dev/damail` links — `desktop/test/ui-copy-and-layout.test.ts` guards that; a regression there fails the unit suite before UI verification.
