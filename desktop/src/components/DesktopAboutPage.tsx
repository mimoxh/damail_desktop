import {
  ApiOutlined,
  BugOutlined,
  DesktopOutlined,
  GithubOutlined,
  MailFilled,
  RobotOutlined,
  SafetyOutlined,
  StarFilled,
  SyncOutlined,
} from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Button, Flex, Tag } from 'antd';
import { Link } from 'react-router';
import { SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { desktopApi } from '../desktop-api';
import {
  APP_COMMIT,
  DESKTOP_REPO,
  ISSUES_URL,
  REPO_URL,
  githubRepo,
} from '../lib/about-desktop';
import { useNewRelease } from '../lib/updates-desktop';
import type { DesktopState } from '../types';

const formatStars = (n: number) =>
  n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;

function useDesktopStars() {
  const repo = githubRepo(REPO_URL) ?? DESKTOP_REPO;
  return useQuery({
    queryKey: ['desktop-github-stars', repo],
    queryFn: async () => {
      const res = await fetch(`https://api.github.com/repos/${repo}`, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) throw new Error(String(res.status));
      return ((await res.json()) as { stargazers_count: number }).stargazers_count;
    },
    enabled: Boolean(repo),
    staleTime: 60 * 60_000,
    retry: false,
  });
}

interface DesktopAboutPageProps {
  desktopState: DesktopState;
}

/**
 * Settings -> About (`/settings/about`):
 * Visual 1:1 match with upstream `AboutPage`, strictly pointed to `mimoxh/damail_desktop`
 * with zero links routing desktop users to upstream issues or repositories.
 */
export function DesktopAboutPage({ desktopState }: DesktopAboutPageProps) {
  const zh = useLocale() === 'zh-CN';
  const isMac = desktopState.platform === 'macos';
  const standaloneSupported = desktopState.standaloneSupported ?? true;
  const stars = useDesktopStars();
  const newRelease = useNewRelease();

  const repoUrl = `https://github.com/${desktopState.desktopRepo || DESKTOP_REPO}`;
  const issuesUrl = desktopState.desktopIssuesUrl || ISSUES_URL;
  const version = desktopState.desktopVersion || '0.1.0';

  const features = zh
    ? [
        standaloneSupported
          ? {
              icon: <DesktopOutlined />,
              title: '本机与远程双模式',
              desc: '既可直接在本机独立运行、数据保存在当前电脑，也可连接自建远程服务器。',
            }
          : {
              icon: <DesktopOutlined />,
              title: '多服务器自由切换',
              desc: '随时连接并切换多个自托管 DaMail 服务器，每个服务器会话严格独立隔离。',
            },
        {
          icon: <SyncOutlined />,
          title: '多邮箱实时同步',
          desc: isMac
            ? '统一收发多个邮箱，支持菜单栏常驻、程序坞角标、原生系统通知与验证码提醒。'
            : '统一收发多个邮箱，支持系统托盘常驻、桌面通知与验证码提醒。',
        },
        {
          icon: <RobotOutlined />,
          title: 'AI 分拣与摘要',
          desc: '自动分类、识别待回复邮件、提取验证码和待办事项，按日生成简报。',
        },
        {
          icon: <ApiOutlined />,
          title: 'MCP 安全接入',
          desc: standaloneSupported
            ? '通过本地或远程 MCP 地址将邮箱安全开放给 AI 助手，发信前由你审批。'
            : '通过远程服务器 MCP 地址将邮箱安全开放给 AI 助手，发信前由你审批。',
        },
        {
          icon: <SafetyOutlined />,
          title: '本地凭据保护',
          desc: '登录会话与邮箱凭据按当前系统账户加密保存，邮件正文在隔离环境渲染。',
        },
      ]
    : [
        standaloneSupported
          ? {
              icon: <DesktopOutlined />,
              title: 'Local & Remote Modes',
              desc: 'Run directly on this computer with local storage, or connect to your self-hosted server.',
            }
          : {
              icon: <DesktopOutlined />,
              title: 'Multi-Server Support',
              desc: 'Connect and switch between multiple self-hosted DaMail servers with isolated sessions.',
            },
        {
          icon: <SyncOutlined />,
          title: 'Real-time Mailbox Sync',
          desc: isMac
            ? 'Manage multiple mailboxes together with menu bar presence, Dock badges, native alerts, and code notifications.'
            : 'Manage multiple mailboxes together with tray presence, desktop alerts, and code notifications.',
        },
        {
          icon: <RobotOutlined />,
          title: 'AI Sorting & Summaries',
          desc: 'Categorizes incoming mail, highlights replies needed, extracts codes and tasks, and builds daily briefs.',
        },
        {
          icon: <ApiOutlined />,
          title: 'Safe MCP Access',
          desc: standaloneSupported
            ? 'Connect AI assistants via your local or remote MCP endpoint while keeping outgoing approval in your hands.'
            : 'Connect AI assistants via your remote MCP endpoint while keeping outgoing approval in your hands.',
        },
        {
          icon: <SafetyOutlined />,
          title: 'Protected Local Credentials',
          desc: 'Session cookies and mailbox credentials stay encrypted under your current system account.',
        },
      ];

  return (
    <SettingsPage
      title={zh ? '关于 DaMail Desktop' : 'About DaMail Desktop'}
      description={zh ? '版本信息、仓库与问题反馈' : 'Version information, repository, and feedback'}
    >
      <div className="about-page">
        <section className="about-hero">
          <span className="app-logo about-logo" aria-hidden>
            <MailFilled />
          </span>
          <div className="about-hero-text">
            <Flex align="center" gap={8} wrap>
              <span className="about-name">DaMail Desktop</span>
              <Tag style={{ marginInlineEnd: 0 }}>
                {zh ? `版本 v${version}` : `Version v${version}`}
              </Tag>
              {APP_COMMIT && (
                <Tag style={{ marginInlineEnd: 0 }}>{APP_COMMIT}</Tag>
              )}
              {newRelease && (
                <Link to="/settings/changelog">
                  <Tag color="error" style={{ marginInlineEnd: 0 }}>
                    {zh ? `新版本 ${newRelease.tag}` : `New: ${newRelease.tag}`}
                  </Tag>
                </Link>
              )}
              <Link to="/settings/changelog" style={{ fontSize: 13 }}>
                {zh ? '更新日志' : 'Changelog'}
              </Link>
            </Flex>
            <p className="about-tagline">
              {zh
                ? standaloneSupported
                  ? 'Windows & macOS 社区桌面客户端：开箱即用的本机邮箱服务与远程连接体验，支持 MCP 与 AI 助手安全协作。'
                  : 'Windows & macOS 社区桌面客户端：原生桌面体验，支持多服务器连接、系统通知、验证码助手与 MCP 安全协作。'
                : standaloneSupported
                  ? 'Community desktop client for DaMail (Windows & macOS) with local and remote server modes plus safe MCP access.'
                  : 'Community desktop client for DaMail (Windows & macOS) with multi-server connections, native alerts, and safe MCP access.'}
            </p>
            <Flex gap={8} wrap style={{ marginTop: 12 }}>
              <Button
                className="about-github"
                icon={<GithubOutlined />}
                onClick={() => void desktopApi.openExternalUrl(repoUrl)}
              >
                GitHub
                {stars.data !== undefined && (
                  <span
                    className="about-star-count"
                    title={
                      zh
                        ? `${stars.data} 人在 GitHub 上点了 Star`
                        : `${stars.data} stars on GitHub`
                    }
                  >
                    <StarFilled />
                    {formatStars(stars.data)}
                  </span>
                )}
              </Button>
              <Button
                icon={<BugOutlined />}
                onClick={() => void desktopApi.openExternalUrl(issuesUrl)}
              >
                {zh ? '反馈问题' : 'Report an issue'}
              </Button>
            </Flex>
          </div>
        </section>

        <h3 className="about-section-title">{zh ? '主要特性' : 'Highlights'}</h3>
        <div className="about-features">
          {features.map((f) => (
            <div key={f.title} className="about-feature">
              <span className="about-feature-icon">{f.icon}</span>
              <div>
                <div className="pref-title">{f.title}</div>
                <div className="pref-desc">{f.desc}</div>
              </div>
            </div>
          ))}
        </div>

        <p className="about-foot">
          {zh
            ? '基于 gopkg-dev/damail（MIT，Copyright (c) 2026 Karen）构建的社区桌面版，桌面端问题请反馈至 mimoxh/damail_desktop。'
            : 'Community desktop edition based on gopkg-dev/damail (MIT, Copyright (c) 2026 Karen). Report desktop issues to mimoxh/damail_desktop.'}
        </p>
      </div>
    </SettingsPage>
  );
}
