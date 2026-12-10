import { ArrowUpOutlined, DownloadOutlined, GithubOutlined, SyncOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { App, Button, Flex, Spin, Tag, Timeline } from 'antd';
import { useState } from 'react';
import { SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { fromNow } from '@web/lib/format';
import { mobileApi } from '../mobile-api';
import {
  APP_COMMIT,
  MOBILE_REPO,
  RELEASES_URL,
  filterMobileReleases,
  type MobileGithubRelease,
} from '../lib/about-mobile';
import { localizeMobileError } from '../lib/mobile-errors';
import { useCheckUpdates, useNewRelease, useUpdateStatus } from '../lib/updates-mobile';
import type { MobileState } from '../types';

interface MobileChangelogPageProps {
  mobileState: MobileState;
}

export function MobileChangelogPage({ mobileState }: MobileChangelogPageProps) {
  const zh = useLocale() === 'zh-CN';
  const { message } = App.useApp();
  const status = useUpdateStatus();
  const next = useNewRelease();
  const check = useCheckUpdates();
  const [checking, setChecking] = useState(false);

  const repo = mobileState.repo || MOBILE_REPO;
  const releasesUrl = mobileState.releasesUrl || RELEASES_URL;
  const currentVersion = mobileState.appVersion || '0.1.0';

  const releasesQuery = useQuery<MobileGithubRelease[]>({
    queryKey: ['mobile-github-releases', repo],
    queryFn: async () => {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=20`, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = (await res.json()) as MobileGithubRelease[];
      return filterMobileReleases(Array.isArray(list) ? list : []);
    },
    staleTime: 15 * 60_000,
    retry: false,
  });

  const onCheck = async () => {
    setChecking(true);
    try {
      const res = await check();
      if (res.error) {
        const errText = localizeMobileError(res.error, zh);
        message.error(zh ? `检查失败：${errText}` : `Check failed: ${errText}`);
      } else if (res.hasUpdate && res.latest) {
        message.success(
          zh ? `发现新版本 ${res.latest.tag}` : `New version ${res.latest.tag} available`,
        );
      } else {
        message.success(
          zh ? `当前已是最新版本 v${currentVersion}` : `Up to date: v${currentVersion}`,
        );
      }
    } catch (err) {
      message.error(localizeMobileError(err, zh));
    } finally {
      setChecking(false);
    }
  };

  const checkedText = status.data?.checkedAt
    ? zh
      ? `上次检查 ${fromNow(status.data.checkedAt)}`
      : `Last checked ${fromNow(status.data.checkedAt)}`
    : null;

  const remoteReleases = releasesQuery.data ?? [];

  const timelineItems =
    remoteReleases.length > 0
      ? remoteReleases.map((rel, idx) => {
          const isCurrent =
            rel.tag_name.replace(/^(?:mobile|desktop)-/i, '').replace(/^v/i, '') ===
            currentVersion.replace(/^v/i, '');
          const date = rel.published_at ? rel.published_at.slice(0, 10) : undefined;
          const bodyLines = (rel.body ?? '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);

          return {
            color: isCurrent || idx === 0 ? 'blue' : 'gray',
            content: (
              <>
                <div className="changelog-head">
                  <span className="changelog-tag">{rel.name || rel.tag_name}</span>
                  {date && <span className="changelog-date">{date}</span>}
                  {isCurrent && (
                    <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                      {zh ? '当前版本' : 'Current'}
                    </Tag>
                  )}
                  <Button
                    type="link"
                    onClick={() => void mobileApi.openExternalUrl(rel.html_url)}
                    style={{ paddingInline: 4 }}
                  >
                    GitHub
                  </Button>
                </div>
                {bodyLines.length > 0 && (
                  <ul className="changelog-commits">
                    {bodyLines.slice(0, 12).map((line, i) => (
                      <li key={i}>
                        <span>{line.replace(/^[-*•]\s*/, '')}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ),
          };
        })
      : [
          {
            color: 'blue',
            content: (
              <>
                <div className="changelog-head">
                  <span className="changelog-tag">{`DaMail v${currentVersion}`}</span>
                  {APP_COMMIT && <Tag style={{ marginInlineEnd: 0 }}>{APP_COMMIT}</Tag>}
                  <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                    {zh ? '当前版本' : 'Current'}
                  </Tag>
                </div>
                <p className="changelog-intro">
                  {zh
                    ? '当前版本为首个移动端跨平台预览版本，可在上方查看完整发布记录。'
                    : 'Initial cross-platform mobile edition. Check GitHub Releases above for updates.'}
                </p>
              </>
            ),
          },
        ];

  return (
    <SettingsPage
      title={zh ? '更新日志' : 'Changelog'}
      description={
        zh
          ? '客户端版本更新与发布记录（mimoxh/damail_desktop）'
          : 'Client releases and changelog from mimoxh/damail_desktop'
      }
      extra={
        <Button
          icon={<GithubOutlined />}
          onClick={() => void mobileApi.openExternalUrl(releasesUrl)}
        >
          {zh ? '所有版本' : 'All Releases'}
        </Button>
      }
    >
      {next ? (
        <section className="update-card">
          <div className="changelog-head">
            <ArrowUpOutlined className="update-card-icon" />
            <span className="changelog-tag">
              {zh ? `有新版本 ${next.tag}` : `${next.tag} is available`}
            </span>
            {next.publishedAt && (
              <span className="changelog-date">{next.publishedAt.slice(0, 10)}</span>
            )}
            <span style={{ flex: 1 }} />
            <Button
              type="primary"
              icon={<DownloadOutlined />}
              onClick={() => void mobileApi.openExternalUrl(next.url)}
            >
              {zh ? '下载新版本' : 'Download Update'}
            </Button>
          </div>
          {next.body && (
            <p className="changelog-intro" style={{ whiteSpace: 'pre-line', marginTop: 8 }}>
              {next.body.trim().slice(0, 600)}
            </p>
          )}
          <div className="update-status">
            {checkedText && <span>{checkedText}</span>}
            <Button
              type="text"
              icon={<SyncOutlined spin={checking} />}
              disabled={checking}
              onClick={() => void onCheck()}
            >
              {zh ? '检查更新' : 'Check for updates'}
            </Button>
          </div>
        </section>
      ) : (
        <Flex align="center" gap={8} wrap className="update-status" style={{ marginBottom: 16 }}>
          <span>
            {status.data?.error
              ? zh
                ? `检查失败：${localizeMobileError(status.data.error, zh)}`
                : `Check failed: ${localizeMobileError(status.data.error, zh)}`
              : zh
                ? `当前已是最新版本 v${currentVersion}`
                : `Up to date (v${currentVersion})`}
          </span>
          {checkedText && <span>· {checkedText}</span>}
          <Button
            type="text"
            icon={<SyncOutlined spin={checking} />}
            disabled={checking}
            onClick={() => void onCheck()}
          >
            {zh ? '检查更新' : 'Check for updates'}
          </Button>
        </Flex>
      )}

      {releasesQuery.isLoading ? (
        <Spin />
      ) : (
        <div className="changelog">
          <Timeline items={timelineItems} />
        </div>
      )}
    </SettingsPage>
  );
}
