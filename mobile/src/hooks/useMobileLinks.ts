import { App } from 'antd';
import { useEffect } from 'react';
import { useLocale } from '@web/i18n';
import { localizeMobileError } from '../lib/mobile-errors';
import { hasNativeRuntime, mobileApi } from '../mobile-api';

/**
 * Hands authenticated attachment/raw download links and `mailto:` clicks in the main document to native code.
 * Email bodies are scaled and scrolled by upstream `EmailBody` itself; the client must not touch those
 * iframes, or both sides would keep overwriting each other's width and height.
 */
export function useMobileLinks() {
  const { message } = App.useApp();
  const zh = useLocale() === 'zh-CN';

  useEffect(() => {
    const reportFailure = (err: unknown) => {
      message.error(localizeMobileError(err, zh));
    };

    const onDocClick = (e: MouseEvent) => {
      if (!hasNativeRuntime()) return;
      const target = e.target as Element | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const rawHref = anchor.getAttribute('href')?.trim() ?? '';
      if (!rawHref) return;
      if (/^mailto:/i.test(rawHref)) {
        e.preventDefault();
        void mobileApi.dispatchMailto(rawHref).catch(reportFailure);
        return;
      }
      if (
        /\/api\/v1\/messages\/\d+\/(?:attachments\/\d+(?!.*[?&]inline=1)|raw)(?:$|\?)/.test(
          rawHref,
        )
      ) {
        e.preventDefault();
        void mobileApi.downloadAttachment(rawHref).catch(reportFailure);
      }
    };
    document.addEventListener('click', onDocClick, true);
    return () => document.removeEventListener('click', onDocClick, true);
  }, [message, zh]);
}
