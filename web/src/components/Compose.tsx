import { App, Button } from 'antd';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, lazy, Suspense } from 'react';
import { api, type ComposeMode, type Draft } from '../api';
import { t } from '../i18n';
import { formatSendAt } from '../lib/format';
import { SendCountdown } from './SendCountdown';
import { LoadBoundary } from './LoadBoundary';

type OpenOptions = { draftId: number } | { mode: ComposeMode; sourceMessageId?: number; accountId?: number };

const ComposeContext = createContext<(opts: OpenOptions) => void>(() => {});

export const useCompose = () => useContext(ComposeContext);

// 写信窗口带着富文本编辑器，体积大：第一次写信时才加载，空闲时和悬停「写邮件」时预加载
const loadDrawer = () => import('./ComposeDrawer');
const ComposeDrawer = lazy(() => loadDrawer().then((m) => ({ default: m.ComposeDrawer })));
export const preloadCompose = () => void loadDrawer().catch(() => {});

/** 全局写信入口：任何地方调用 useCompose()({ mode: 'reply', sourceMessageId }) 打开写信抽屉 */
export function ComposeProvider({ children }: { children: ReactNode }) {
  const { message, notification } = App.useApp();
  const [current, setCurrent] = useState<{ id: number; fresh: boolean } | null>(null);
  // 刚发出的邮件，发送成功或失败时提醒
  const watching = useRef(new Set<number>());

  const openCompose = useCallback(
    async (opts: OpenOptions) => {
      if ('draftId' in opts) return setCurrent({ id: opts.draftId, fresh: false });
      try {
        const d = await api<Draft>('/api/v1/drafts', { method: 'POST', body: opts });
        setCurrent({ id: d.id, fresh: true });
      } catch (e) {
        message.error((e as Error).message);
      }
    },
    [message],
  );

  const onSent = useCallback(
    (d: Draft, scheduled = false) => {
      const key = `send-${d.id}`;
      if (scheduled && d.sendAt) {
        notification.success({
          key,
          title: t.compose.scheduledAt(formatSendAt(d.sendAt)),
          description: d.subject || t.compose.noSubject,
          actions: (
            <Button
              size="small"
              onClick={async () => {
                try {
                  await api(`/api/v1/drafts/${d.id}/cancel`, { method: 'POST' });
                  notification.destroy(key);
                  setCurrent({ id: d.id, fresh: false });
                } catch (e) {
                  message.error((e as Error).message);
                }
              }}
            >
              {t.compose.cancelSchedule}
            </Button>
          ),
        });
        watching.current.add(d.id);
        return;
      }
      const delay = d.sendDelaySec ?? 10;
      watching.current.add(d.id);
      notification.info({
        key,
        title: delay > 0 ? <SendCountdown draftId={d.id} seconds={delay} /> : t.compose.sending,
        description: d.subject || t.compose.noSubject,
        duration: delay > 0 ? delay : 3,
        showProgress: delay > 0,
        actions:
          delay > 0 ? (
            <Button
              size="small"
              onClick={async () => {
                try {
                  await api(`/api/v1/drafts/${d.id}/cancel`, { method: 'POST' });
                  watching.current.delete(d.id);
                  notification.destroy(key);
                  setCurrent({ id: d.id, fresh: false });
                } catch (e) {
                  message.error((e as Error).message);
                }
              }}
            >
              {t.compose.undo}
            </Button>
          ) : undefined,
      });
    },
    [message, notification],
  );

  useEffect(() => {
    const onDraft = (e: Event) => {
      const { draftId, status } = (e as CustomEvent<{ draftId: number; status: string }>).detail;
      if (!watching.current.has(draftId)) return;
      if (status === 'sent') {
        watching.current.delete(draftId);
        message.success(t.compose.sent);
      } else if (status === 'failed') {
        watching.current.delete(draftId);
        notification.error({
          key: `send-${draftId}`,
          title: t.compose.sendFailed,
          description: t.compose.sendFailedDesc,
          duration: 0,
          actions: (
            <Button size="small" onClick={() => (notification.destroy(`send-${draftId}`), setCurrent({ id: draftId, fresh: false }))}>
              {t.compose.open}
            </Button>
          ),
        });
      }
    };
    window.addEventListener('damail:draft', onDraft);
    return () => window.removeEventListener('damail:draft', onDraft);
  }, [message, notification]);

  return (
    <ComposeContext.Provider value={openCompose}>
      {children}
      {current && (
        <LoadBoundary key={current.id}>
          <Suspense fallback={null}>
            <ComposeDrawer
              draftId={current.id}
              fresh={current.fresh}
              onSent={onSent}
              onClosed={() => setCurrent((c) => (c?.id === current.id ? null : c))}
            />
          </Suspense>
        </LoadBoundary>
      )}
    </ComposeContext.Provider>
  );
}
