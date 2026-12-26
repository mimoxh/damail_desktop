import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';

// 服务端单次暂停的时长；网页断开不再续期时，最多再等这么久就照常发出
const HOLD_SEC = 30;
const RENEW_MS = 10_000;

const hold = (draftId: number, seconds: number) =>
  api(`/api/v1/drafts/${draftId}/hold`, { method: 'POST', body: { seconds: Math.max(1, Math.round(seconds)) } }).then(
    () => true,
    () => false,
  );

/**
 * 「邮件将在 N 秒后发出」：秒数实时倒数，鼠标停在提示上时暂停，同时让服务端推迟发送。
 * 之前只有提示的进度条暂停，服务端照常按时发出，点撤销时会提示已经发出。
 * 监听器直接挂在提示元素上：antd 会用自己的处理函数覆盖 notification({ props }) 里的 onMouseEnter / onMouseLeave。
 */
export function SendCountdown({ draftId, seconds }: { draftId: number; seconds: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [left, setLeft] = useState(seconds * 1000);

  useEffect(() => {
    const s = { left: seconds * 1000, hovering: false, done: false, last: Date.now() };
    const tick = setInterval(() => {
      const now = Date.now();
      if (!s.hovering) s.left = Math.max(0, s.left - (now - s.last));
      s.last = now;
      setLeft(s.left);
    }, 200);
    let renew: ReturnType<typeof setInterval> | undefined;
    const stopRenew = () => {
      clearInterval(renew);
      renew = undefined;
    };
    const lease = () => void hold(draftId, HOLD_SEC).then((ok) => !ok && ((s.done = true), stopRenew()));
    const enter = () => {
      if (s.done || s.hovering || s.left <= 0) return;
      s.hovering = true;
      lease();
      renew = setInterval(lease, RENEW_MS);
    };
    const leave = () => {
      if (!s.hovering) return;
      s.hovering = false;
      stopRenew();
      // 离开后按剩余秒数发出，和界面上的倒数一致
      if (!s.done) void hold(draftId, s.left / 1000).then((ok) => !ok && (s.done = true));
    };
    const el = ref.current?.closest('.ant-notification-notice') ?? ref.current?.parentElement;
    el?.addEventListener('mouseenter', enter);
    el?.addEventListener('mouseleave', leave);
    return () => {
      clearInterval(tick);
      stopRenew();
      el?.removeEventListener('mouseenter', enter);
      el?.removeEventListener('mouseleave', leave);
    };
  }, [draftId, seconds]);

  return <span ref={ref}>{t.compose.sendIn(Math.ceil(left / 1000))}</span>;
}
