/**
 * Basic HarmonyOS 2in1 keyboard shortcuts layered on top of the unmodified desktop UI:
 * - Ctrl/Cmd+R  reload
 * - Ctrl/Cmd+Q  quit app
 * - Ctrl/Cmd+K or `/` (outside text fields) focus mail search
 * `mailto:` links and external URLs are intercepted by ArkTS `onLoadIntercept`.
 */
export function installHarmonyShortcuts(): void {
  window.addEventListener(
    'keydown',
    (event) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && !event.altKey && !event.shiftKey && key === 'r') {
        event.preventDefault();
        window.location.reload();
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && key === 'q') {
        event.preventDefault();
        window.dmNative?.quitApp?.();
        return;
      }
      const target = event.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      const searchShortcut =
        (mod && !event.altKey && key === 'k') ||
        (!mod && !event.altKey && !event.shiftKey && event.key === '/' && !typing);
      if (searchShortcut) {
        event.preventDefault();
        focusSearch(0);
        console.info('[DaMail Harmony] search shortcut');
      }
    },
    true,
  );
}

function findSearchInput(): HTMLInputElement | null {
  return (
    document.querySelector<HTMLInputElement>('input.mail-search') ??
    document.querySelector<HTMLInputElement>('.mail-search-box input') ??
    null
  );
}

function focusSearch(attempt: number): void {
  const input = findSearchInput();
  if (input) {
    input.focus();
    input.select();
    console.info('[DaMail Harmony] search focused');
    return;
  }
  if (attempt < 25) {
    window.setTimeout(() => focusSearch(attempt + 1), 120);
  }
}
