import { useEffect } from 'react';
import { hasNativeRuntime, mobileApi } from '../mobile-api';

/**
 * Hands authenticated attachment/raw download links and `mailto:` clicks in the main document to native code.
 * Email bodies are scaled and scrolled by upstream `EmailBody` itself; the client must not touch those
 * iframes, or both sides would keep overwriting each other's width and height.
 */
export function useMobileLinks() {
  useEffect(() => {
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
    return () => document.removeEventListener('click', onDocClick, true);
  }, []);
}
