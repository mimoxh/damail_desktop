/**
 * HarmonyOS 2in1 window dragging: the Tauri runtime that handles `data-tauri-drag-region` is absent
 * and ArkWeb covers the hidden system title bar, so the page starts the native move itself.
 * Waiting for a small movement keeps plain clicks on the title bar's server button working;
 * double-click toggles maximize outside controls.
 */
const DRAG_THRESHOLD_PX = 4;

export function installHarmonyWindowDrag(): void {
  let press: { id: number; x: number; y: number } | null = null;
  let dragged = false;

  window.addEventListener(
    'pointerdown',
    (event) => {
      if (!event.isPrimary) return;
      dragged = false;
      const onTitlebar = event.target instanceof Element && !!event.target.closest('.win-titlebar');
      press =
        onTitlebar && event.button === 0
          ? { id: event.pointerId, x: event.clientX, y: event.clientY }
          : null;
    },
    true,
  );
  window.addEventListener(
    'pointermove',
    (event) => {
      if (!press || event.pointerId !== press.id) return;
      if (!(event.buttons & 1)) {
        press = null;
        return;
      }
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD_PX) return;
      press = null;
      dragged = true;
      window.dmNative?.startWindowDrag?.();
    },
    true,
  );
  const release = (event: PointerEvent) => {
    if (event.pointerId === press?.id) press = null;
  };
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  // A drag released over the server button must not also activate it (keyboard clicks have detail 0).
  window.addEventListener(
    'click',
    (event) => {
      if (!dragged || event.detail === 0) return;
      dragged = false;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  window.addEventListener('dblclick', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('.win-titlebar')) return;
    if (event.target.closest('button, a, input, select, textarea, [role="button"]')) return;
    window.dmNative?.toggleWindowMaximize?.();
  });
}
