import { CompressOutlined, ExclamationCircleOutlined, ExpandOutlined, PictureOutlined } from '@ant-design/icons';
import { App, Button, Typography, theme } from 'antd';
import DOMPurify from 'dompurify';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { attachmentUrl, type MessageDetail } from '../api';
import { useIsMobile } from '../hooks/viewport';
import { t } from '../i18n';
import { rewriteCids } from '../lib/cid';
import { checkLinkClick, splitUrlHighlight } from '../lib/securityLink';
import scrollbarStyles from '../scrollbars.css?inline';

const REMOTE_PATTERN = /(?:src|background|srcset)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\//i;
const MIN_SCALE = 0.45;
const OVERFLOW_THRESHOLD = 8;

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function textToHtml(text: string) {
  const escaped = escapeHtml(text);
  const linked = escaped.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, '<a href="$1">$1</a>');
  return `<pre style="white-space:pre-wrap;word-break:break-word;font-family:inherit;margin:0">${linked}</pre>`;
}

/**
 * 构建 iframe srcdoc：
 * - DOMPurify 清洗（去脚本、事件属性等）
 * - cid: 内嵌图片改写为同源附件地址
 * - 用 CSP 拦截远程资源（追踪像素），用户点击后才放行
 * - iframe 不给 allow-scripts，即使清洗遗漏也无法执行脚本
 */
function buildSrcDoc(message: MessageDetail, allowRemote: boolean, isMobile: boolean) {
  const html = rewriteCids(message.html ?? textToHtml(message.text ?? ''), message.attachments, (index) => attachmentUrl(message.id, index, true));
  const clean = DOMPurify.sanitize(html, {
    FORCE_BODY: true,
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select'],
  });
  const remote = allowRemote ? ' https: http:' : '';
  const csp = `default-src 'none'; img-src 'self' data:${remote}; style-src 'unsafe-inline'${remote}; font-src data:${remote}; media-src 'self'${remote}`;
  const tableRule = isMobile ? '' : '\n  table{max-width:100%}';
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<base target="_blank">
<style>
  ${scrollbarStyles}
  *{box-sizing:border-box}
  html{-webkit-text-size-adjust:100%;margin:0;padding:0;background:#fff}
  body{margin:0;padding:0;background:#fff}
  #dm-root{padding:16px;font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f1f1f;word-break:break-word;overflow-wrap:anywhere}
  img,video,svg{max-width:100%;height:auto}${tableRule}
  pre{max-width:100%;overflow-x:auto}
  blockquote{margin:0 0 0 8px;padding-left:12px;border-left:3px solid #ddd;color:#555}
  a{color:#1677ff}
</style></head><body><div id="dm-root">${clean}</div></body></html>`;
}

export function EmailBody({ message }: { message: MessageDetail }) {
  const { modal } = App.useApp();
  const { token } = theme.useToken();
  const isMobile = useIsMobile();
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const [allowRemote, setAllowRemote] = useState(false);
  const [fitMode, setFitMode] = useState(true);
  const [isWide, setIsWide] = useState(false);
  const [height, setHeight] = useState(120);
  const [frameWidth, setFrameWidth] = useState<string | undefined>(undefined);
  const wrapRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const rootRoRef = useRef<ResizeObserver | null>(null);
  const wrapRoRef = useRef<ResizeObserver | null>(null);
  const docCleanupRef = useRef<(() => void) | null>(null);
  const measuringRef = useRef(false);
  const fitModeRef = useRef(fitMode);
  fitModeRef.current = fitMode;
  const layoutRef = useRef({ containerWidth: 0, naturalWidth: 0, appliedRootHeight: 0, scale: 1 });
  const securityRef = useRef(message.security);
  securityRef.current = message.security;

  const hasRemote = useMemo(() => Boolean(message.html && REMOTE_PATTERN.test(message.html)), [message.html]);
  const srcDoc = useMemo(() => buildSrcDoc(message, allowRemote, isMobile), [message, allowRemote, isMobile]);

  useEffect(() => {
    setFitMode(true);
  }, [message.id]);

  useEffect(() => {
    if (!isMobile) {
      setIsWide(false);
      setFrameWidth(undefined);
    }
  }, [isMobile]);

  useEffect(
    () => () => {
      rootRoRef.current?.disconnect();
      wrapRoRef.current?.disconnect();
      docCleanupRef.current?.();
    },
    [],
  );

  const applyLayout = useCallback((forceRemeasureWidth: boolean) => {
    if (measuringRef.current) return;
    const wrap = wrapRef.current;
    const frame = frameRef.current;
    const doc = frame?.contentDocument;
    const root = doc?.getElementById('dm-root');
    if (!wrap || !frame || !doc || !root) return;

    const containerWidth = Math.floor(wrap.clientWidth);
    if (containerWidth <= 0) return;

    measuringRef.current = true;
    try {
      // 桌面端与平板 (>= 768px) 保持与原版完全一致：不做等比缩放、不显示切换胶囊，由 table{max-width:100%} 自然排版
      if (!isMobileRef.current) {
        doc.documentElement.style.overflow = '';
        doc.body.style.overflow = '';
        root.style.width = '';
        root.style.transform = '';
        root.style.transformOrigin = '';
        frame.style.width = '100%';
        const nextHeight = Math.max(60, Math.ceil(doc.documentElement.scrollHeight));
        frame.style.height = `${nextHeight}px`;
        layoutRef.current = { containerWidth, naturalWidth: containerWidth, appliedRootHeight: nextHeight, scale: 1 };
        setIsWide((prev) => (prev ? false : prev));
        setFrameWidth((prev) => (prev !== undefined ? undefined : prev));
        setHeight((prev) => (Math.abs(prev - nextHeight) <= 1 ? prev : nextHeight));
        return;
      }

      let naturalWidth = layoutRef.current.naturalWidth;
      let needsScale = naturalWidth > containerWidth + OVERFLOW_THRESHOLD;

      if (forceRemeasureWidth || naturalWidth <= 0) {
        // 暂时还原宽度与缩放以测量未缩放自然宽度（避免 ResizeObserver 循环）
        frame.style.width = `${containerWidth}px`;
        root.style.transform = '';
        root.style.transformOrigin = '';
        root.style.width = '';
        doc.documentElement.style.overflow = '';
        doc.body.style.overflow = '';

        const rawWidth = Math.ceil(Math.max(root.scrollWidth, doc.body.scrollWidth));
        needsScale = rawWidth > containerWidth + OVERFLOW_THRESHOLD;
        if (needsScale) {
          const cs = doc.defaultView?.getComputedStyle(root);
          const padRight = parseFloat(cs?.paddingRight || '0') || 0;
          naturalWidth = Math.ceil(rawWidth + padRight);
        } else {
          naturalWidth = containerWidth;
        }
      }

      const fit = fitModeRef.current;
      let nextScale = 1;
      let nextFrameWidth: string | undefined;

      if (needsScale) {
        doc.documentElement.style.overflow = 'hidden';
        doc.body.style.overflow = 'hidden';
        root.style.width = `${naturalWidth}px`;
        if (fit) {
          nextScale = Math.max(MIN_SCALE, containerWidth / naturalWidth);
          root.style.transformOrigin = 'top left';
          root.style.transform = `scale(${nextScale})`;
          const scaledWidth = Math.ceil(naturalWidth * nextScale);
          nextFrameWidth = scaledWidth > containerWidth + 1 ? `${scaledWidth}px` : undefined;
        } else {
          nextScale = 1;
          root.style.transform = '';
          root.style.transformOrigin = '';
          nextFrameWidth = `${naturalWidth}px`;
        }
      } else {
        doc.documentElement.style.overflow = '';
        doc.body.style.overflow = '';
        root.style.width = '';
        root.style.transform = '';
        root.style.transformOrigin = '';
        nextFrameWidth = undefined;
      }

      const unscaledHeight = Math.ceil(root.scrollHeight);
      const nextHeight = Math.max(60, Math.ceil(unscaledHeight * nextScale));

      frame.style.width = nextFrameWidth ?? '100%';
      frame.style.height = `${nextHeight}px`;

      layoutRef.current = {
        containerWidth,
        naturalWidth,
        appliedRootHeight: unscaledHeight,
        scale: nextScale,
      };

      setIsWide((prev) => (prev === needsScale ? prev : needsScale));
      setFrameWidth((prev) => (prev === nextFrameWidth ? prev : nextFrameWidth));
      setHeight((prev) => (Math.abs(prev - nextHeight) <= 1 ? prev : nextHeight));
    } finally {
      measuringRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (isMobile) applyLayout(true);
  }, [fitMode, isMobile, applyLayout]);

  // allow-same-origin 让父页面能读取高度、监听链接点击并携带登录态加载内嵌图片；不开 allow-scripts，邮件内容无法执行任何脚本
  const onLoad = () => {
    const doc = frameRef.current?.contentDocument;
    const root = doc?.getElementById('dm-root');
    if (!doc || !root) return;

    layoutRef.current = { containerWidth: 0, naturalWidth: 0, appliedRootHeight: 0, scale: 1 };
    applyLayout(true);

    // 只观察 #dm-root 和外层容器，绝不观察 doc.body；rootRo 仅更新高度不改宽度，杜绝任何 ResizeObserver 循环
    rootRoRef.current?.disconnect();
    rootRoRef.current = new ResizeObserver(() => {
      if (measuringRef.current) return;
      const curDoc = frameRef.current?.contentDocument;
      const curRoot = curDoc?.getElementById('dm-root');
      if (!curDoc || !curRoot) return;
      const last = layoutRef.current;
      const curH = Math.ceil(isMobileRef.current ? curRoot.scrollHeight : curDoc.documentElement.scrollHeight);
      if (curH === last.appliedRootHeight) return;
      last.appliedRootHeight = curH;
      const nextHeight = Math.max(60, Math.ceil(curH * last.scale));
      if (frameRef.current) frameRef.current.style.height = `${nextHeight}px`;
      setHeight((prev) => (Math.abs(prev - nextHeight) <= 1 ? prev : nextHeight));
    });
    rootRoRef.current.observe(root);

    wrapRoRef.current?.disconnect();
    if (wrapRef.current) {
      wrapRoRef.current = new ResizeObserver(() => {
        if (measuringRef.current || !wrapRef.current) return;
        const w = Math.floor(wrapRef.current.clientWidth);
        if (w > 0 && Math.abs(w - layoutRef.current.containerWidth) >= 2) {
          applyLayout(true);
        }
      });
      wrapRoRef.current.observe(wrapRef.current);
    }

    docCleanupRef.current?.();
    const renderHighlightedUrl = (href: string) => {
      const parts = splitUrlHighlight(href);
      return (
        <div
          style={{
            padding: '8px 10px',
            borderRadius: token.borderRadius,
            background: token.colorFillTertiary,
            fontFamily: token.fontFamilyCode,
            fontSize: 12,
            wordBreak: 'break-all',
            marginBottom: 10,
          }}
        >
          <span>{parts.before}</span>
          <span>{parts.sub}</span>
          <strong
            style={{
              color: token.colorError,
              background: token.colorErrorBg,
              padding: '0 3px',
              borderRadius: 3,
            }}
          >
            {parts.main}
          </strong>
          <span>{parts.after}</span>
        </div>
      );
    };

    const handleLink = (e: MouseEvent) => {
      // 跨 iframe 边界不能用 instanceof Element，按 nodeType 判断元素节点
      const rawTarget = e.target as Node | null;
      const el = rawTarget?.nodeType === 1 ? (rawTarget as Element) : (rawTarget?.parentElement ?? null);
      const anchor = el?.closest('a[href], area[href]');
      if (!anchor) return;
      const rawHref = anchor.getAttribute('href')?.trim() ?? '';
      if (!rawHref) return;
      const linkText = anchor.tagName.toLowerCase() === 'area' ? (anchor.getAttribute('alt') ?? '') : (anchor.textContent ?? '');

      const info = checkLinkClick(rawHref, linkText, securityRef.current);
      if (!info) return;

      e.preventDefault();
      e.stopPropagation();

      const reasons: string[] = [];
      if (info.isDangerousMail) reasons.push(t.security.linkConfirmDangerous);
      for (const flag of info.flags) {
        if (flag === 'mismatch') reasons.push(t.security.linkFlags.mismatch(info.shownHost ?? '', info.host));
        else reasons.push(t.security.linkFlags[flag]);
      }

      modal.confirm({
        title: t.security.linkConfirmTitle,
        icon: <ExclamationCircleOutlined style={{ color: token.colorError }} />,
        okText: t.security.linkConfirmOk,
        cancelText: t.security.linkConfirmCancel,
        okButtonProps: { danger: true },
        content: (
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
              {t.security.linkConfirmUrl}
            </Typography.Text>
            {renderHighlightedUrl(info.href)}
            {info.target && (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                  {t.security.linkConfirmTarget}
                </Typography.Text>
                {renderHighlightedUrl(info.target)}
              </>
            )}
            {reasons.length > 0 && (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                  {t.security.linkConfirmReasons}
                </Typography.Text>
                <ul style={{ margin: 0, paddingInlineStart: 18 }}>
                  {reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ),
        onOk: () => {
          window.open(info.href, '_blank', 'noopener,noreferrer');
        },
      });
    };
    // 中键点击（auxclick button === 1）同样需要拦截确认
    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 1) handleLink(e);
    };
    const onMediaLoad = () => {
      if (!measuringRef.current) applyLayout(true);
    };
    doc.addEventListener('click', handleLink, true);
    doc.addEventListener('auxclick', onAuxClick, true);
    doc.addEventListener('load', onMediaLoad, true);
    docCleanupRef.current = () => {
      doc.removeEventListener('click', handleLink, true);
      doc.removeEventListener('auxclick', onAuxClick, true);
      doc.removeEventListener('load', onMediaLoad, true);
    };
  };

  const onShowImages = () => {
    if (message.security?.verdict === 'dangerous') {
      modal.confirm({
        title: t.security.imagesConfirmTitle,
        icon: <ExclamationCircleOutlined style={{ color: token.colorError }} />,
        content: t.security.imagesConfirmContent,
        okText: t.security.imagesConfirmOk,
        cancelText: t.security.linkConfirmCancel,
        okButtonProps: { danger: true },
        onOk: () => setAllowRemote(true),
      });
      return;
    }
    setAllowRemote(true);
  };

  return (
    <div className="email-body-root">
      {hasRemote && !allowRemote && (
        <div className="remote-blocked">
          <PictureOutlined />
          <span>{t.editor.imagesBlocked}</span>
          <Button type="link" size="small" onClick={onShowImages}>
            {t.editor.showImages}
          </Button>
        </div>
      )}
      {isMobile && isWide && (
        <div className="email-scale-bar">
          <Button
            size="small"
            type="text"
            className="email-scale-pill"
            icon={fitMode ? <ExpandOutlined /> : <CompressOutlined />}
            onClick={() => setFitMode((v) => !v)}
          >
            {fitMode ? t.reader.actualSize : t.reader.fitToScreen}
          </Button>
        </div>
      )}
      <div ref={wrapRef} className={`email-frame-wrap${isMobile && isWide && (!fitMode || Boolean(frameWidth)) ? ' is-scrollable' : ''}`}>
        <iframe
          ref={frameRef}
          title={`message-${message.id}`}
          className="email-frame"
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          srcDoc={srcDoc}
          onLoad={onLoad}
          style={{ height, width: isMobile ? (frameWidth ?? '100%') : '100%' }}
        />
      </div>
    </div>
  );
}
