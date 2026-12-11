import {
  ApiOutlined,
  BellOutlined,
  BugOutlined,
  CloudServerOutlined,
  GithubOutlined,
  MailFilled,
  RobotOutlined,
  SafetyOutlined,
  StarFilled,
} from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Button, Flex, Tag } from 'antd';
import { Link } from 'react-router';
import { SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { mobileApi } from '../mobile-api';
import {
  APP_COMMIT,
  ISSUES_URL,
  MOBILE_REPO,
  REPO_URL,
  githubRepo,
} from '../lib/about-mobile';
import { useNewRelease } from '../lib/updates-mobile';
import type { MobileState } from '../types';

const formatStars = (n: number) =>
  n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;

function useRepoStars() {
  const repo = githubRepo(REPO_URL) ?? MOBILE_REPO;
  return useQuery({
    queryKey: ['mobile-github-stars', repo],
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

interface MobileAboutPageProps {
  mobileState: MobileState;
}

export function MobileAboutPage({ mobileState }: MobileAboutPageProps) {
  const zh = useLocale() === 'zh-CN';
  const stars = useRepoStars();
  const newRelease = useNewRelease();

  const repoUrl = `https://github.com/${mobileState.repo || MOBILE_REPO}`;
  const issuesUrl = mobileState.issuesUrl || ISSUES_URL;
  const version = mobileState.appVersion || '0.6.0';

  const features = zh
    ? [
        {
          icon: <CloudServerOutlined />,
          title: '多服务器自由切换',
          desc: '随时连接并切换多个自托管 DaMail 服务器，每个服务器的登录会话严格独立隔离。',
        },
        {
          icon: <BellOutlined />,
          title: '实时邮件与验证码提醒',
          desc: '支持新邮件、验证码、待审批发信提醒，以及免打扰时段与分邮箱静音控制。',
        },
        {
          icon: <RobotOutlined />,
          title: 'AI 分拣与随时对话',
          desc: '自动分类、识别待回复与重要邮件，随时在手机上与 AI 助手协作处理收件箱。',
        },
        {
          icon: <ApiOutlined />,
          title: '移动端审批与协同',
          desc: '第一时间审批外部 AI 助手提交的待发草稿，重要邮件决策不耽误。',
        },
        {
          icon: <SafetyOutlined />,
          title: '本地加密与隐私保护',
          desc: '登录状态在设备本地加密保存，不经过任何第三方中转服务，邮件正文隔离渲染。',
        },
      ]
    : [
        {
          icon: <CloudServerOutlined />,
          title: 'Multi-Server Support',
          desc: 'Connect and switch between multiple self-hosted DaMail servers with isolated sessions.',
        },
        {
          icon: <BellOutlined />,
          title: 'Real-Time Alerts & Codes',
          desc: 'Instant alerts for new mail, verification codes, and pending approvals with quiet hours and per-mailbox mutes.',
        },
        {
          icon: <RobotOutlined />,
          title: 'AI Triage & Assistant',
          desc: 'Automatic categorization, priority highlights, and mobile AI assistant right in your pocket.',
        },
        {
          icon: <ApiOutlined />,
          title: 'On-the-Go Approval Gate',
          desc: 'Review and approve outgoing AI drafts anywhere without waiting for a computer.',
        },
        {
          icon: <SafetyOutlined />,
          title: 'Local Encryption & Privacy',
          desc: 'Sessions stay encrypted locally on your device with no third-party relay and isolated email rendering.',
        },
      ];

  return (
    <SettingsPage
      title={zh ? '关于 DaMail' : 'About DaMail'}
      description={zh ? '版本信息、仓库与问题反馈' : 'Version information, repository, and feedback'}
    >
      <div className="about-page">
        <section className="about-hero">
          <span className="app-logo about-logo" aria-hidden>
            <MailFilled />
          </span>
          <div className="about-hero-text">
            <Flex align="center" gap={8} wrap>
              <span className="about-name">DaMail</span>
              <Tag style={{ marginInlineEnd: 0 }}>
                {zh ? `版本 v${version}` : `Version v${version}`}
              </Tag>
              {APP_COMMIT && <Tag style={{ marginInlineEnd: 0 }}>{APP_COMMIT}</Tag>}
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
                ? '社区跨端移动客户端：连接你的自托管 DaMail 服务器，随时随地安全收发多邮箱、接收验证码与审批草稿。'
                : 'Community mobile client for DaMail: connect to your self-hosted servers for secure multi-mailbox reading, codes, and draft approvals.'}
            </p>
            <Flex gap={8} wrap style={{ marginTop: 12 }}>
              <Button
                className="about-github"
                icon={<GithubOutlined />}
                onClick={() => void mobileApi.openExternalUrl(repoUrl)}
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
                onClick={() => void mobileApi.openExternalUrl(issuesUrl)}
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
            ? '基于 gopkg-dev/damail（MIT，Copyright (c) 2026 Karen）构建的社区移动版，客户端问题请反馈至 mimoxh/damail_desktop。'
            : 'Community mobile edition based on gopkg-dev/damail (MIT, Copyright (c) 2026 Karen). Report client issues to mimoxh/damail_desktop.'}
        </p>
      </div>
    </SettingsPage>
  );
}
