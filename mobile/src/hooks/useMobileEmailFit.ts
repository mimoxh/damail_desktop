import { useEffect } from 'react';
import { hasNativeRuntime, mobileApi } from '../mobile-api';

const STYLE_MARKER = 'data-damail-mobile-fit';

const MOBILE_EMAIL_FIT_CSS = `
html, body {
  max-width: 100% !important;
  overflow-x: auto !important;
  -webkit-overflow-scrolling: touch !important;
  box-sizing: border-box !important;
}
body {
  padding: 12px !important;
  word-break: break-word !important;
  overflow-wrap: anywhere !important;
}
img, video, svg, canvas {
  max-width: 100% !important;
  height: auto !important;
}
table {
  max-width: 100% !important;
  height: auto !important;
}
pre {
  max-width: 100% !important;
  overflow-x: auto !important;
  white-space: pre-wrap !important;
  word-break: break-word !important;
}
.damail-mobile-table-scroll {
  width: 100% !important;
  max-width: 100% !important;
  overflow-x: auto !important;
  -webkit-overflow-scrolling: touch !important;
}
`;

/**
 * Injects narrow-screen responsive CSS into same-origin `.email-frame` (`srcDoc`) iframes
 * without modifying upstream `web/src/components/EmailBody.tsx`.
 * Wide HTML tables become smoothly horizontally scrollable inside the email frame while
 * keeping the outer viewport strictly free of horizontal overflow (`scrollWidth <= clientWidth`).
 */
export function fitEmailIframe(frame: HTMLIFrameElement) {
  let doc: Document | null = null;
  try {
    doc = frame.contentDocument;
  } catch {
    return;
  }
  if (!doc || !doc.head || !doc.body) return;

  if (!doc.head.querySelector(`style[${STYLE_MARKER}]`)) {
    const style = doc.createElement('style');
    style.setAttribute(STYLE_MARKER, '1');
    style.textContent = MOBILE_EMAIL_FIT_CSS;
    doc.head.appendChild(style);
  }

  // Wrap overflowing top-level wide HTML tables in a local horizontal scroll container
  // so complex newsletter layouts remain readable without pushing the iframe wider than viewport.
  const frameWidth = frame.clientWidth || window.innerWidth || 375;
  const tables = Array.from(doc.body.querySelectorAll('table'));
  for (const table of tables) {
    if (table.parentElement?.classList.contains('damail-mobile-table-scroll')) continue;
    // Skip nested inner tables; wrapping outermost wide table suffices
    if (table.parentElement?.closest('table')) continue;
    const declaredWidth = Number.parseInt(table.getAttribute('width') || '0', 10);
    if (declaredWidth > frameWidth - 24 || table.scrollWidth > frameWidth - 20) {
      const wrapper = doc.createElement('div');
      wrapper.className = 'damail-mobile-table-scroll';
      table.parentNode?.insertBefore(wrapper, table);
      wrapper.appendChild(table);
    }
  }

  // Re-adjust iframe height to accommodate wrapped content & images
  const measured = Math.max(60, doc.documentElement.scrollHeight);
  frame.style.height = `${measured}px`;
  frame.style.maxWidth = '100%';
  frame.style.width = '100%';
}

/**
 * Observes DOM mutations for `.email-frame` elements and binds `load` handlers so every
 * rendered email message (including cid: inline images and wide marketing tables) fits mobile screens.
 */
export function useMobileEmailFit() {
  useEffect(() => {
    const bound = new WeakSet<HTMLIFrameElement>();

    const attach = (frame: HTMLIFrameElement) => {
      if (!bound.has(frame)) {
        bound.add(frame);
        frame.addEventListener('load', () => {
          fitEmailIframe(frame);
          // Second pass after inline cid: images finish layout
          window.setTimeout(() => fitEmailIframe(frame), 180);
        });
      }
      fitEmailIframe(frame);
    };

    const scan = (root: ParentNode) => {
      const frames = root.querySelectorAll<HTMLIFrameElement>('iframe.email-frame');
      for (const f of frames) attach(f);
    };

    scan(document);

    const mo = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          const el = node as Element;
          if (el.tagName === 'IFRAME' && el.classList.contains('email-frame')) {
            attach(el as HTMLIFrameElement);
          } else {
            scan(el);
          }
        }
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });

    // Intercept authenticated attachment/raw download links and mailto: clicks in the main document
    const onDocClick = (e: MouseEvent) => {
      if (!hasNativeRuntime()) return;
      const target = e.target as Element | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const rawHref = anchor.getAttribute('href')?.trim() ?? '';
      if (!rawHref) return;
      if (/^mailto:/i.test(rawHref)) {
        e.preventDefault();
        void mobileApi.dispatchMailto(rawHref);
        return;
      }
      if (
        /\/api\/v1\/messages\/\d+\/(?:attachments\/\d+(?!.*[?&]inline=1)|raw)(?:$|\?)/.test(
          rawHref,
        )
      ) {
        e.preventDefault();
        void mobileApi.downloadAttachment(rawHref);
      }
    };
    document.addEventListener('click', onDocClick, true);

    return () => {
      mo.disconnect();
      document.removeEventListener('click', onDocClick, true);
    };
  }, []);
}
