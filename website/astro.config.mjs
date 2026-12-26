// DaMail 官网：首页是自己写的 src/pages（index.astro 英文、zh/index.astro 中文），文档用 Starlight（src/content/docs，英文在根目录，中文在 zh/）。
// 部署到 GitHub Pages，自定义域名 https://damail.app/（public/CNAME；见 .github/workflows/pages.yml）
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';

const REPO = 'https://github.com/gopkg-dev/damail';
const SITE = 'https://damail.app';

const group = (zh, en, items) => ({ label: en, translations: { 'zh-CN': zh }, items });

export default defineConfig({
  site: SITE,
  trailingSlash: 'always',
  devToolbar: { enabled: false },
  integrations: [
    starlight({
      title: 'DaMail',
      description: 'Self-hosted mail hub that gives AI agents safe access to your mail through MCP and a REST API',
      logo: { src: './src/assets/logo.svg', alt: 'DaMail' },
      favicon: '/favicon.svg',
      // Starlight 自带 og:title / og:description / twitter:card，这里补上分享图
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: `${SITE}/og-image.png` } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: `${SITE}/og-image.png` } },
      ],
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        zh: { label: '简体中文', lang: 'zh-CN' },
      },
      social: [{ icon: 'github', label: 'GitHub', href: REPO }],
      editLink: { baseUrl: `${REPO}/edit/main/website/` },
      lastUpdated: true,
      customCss: ['./src/styles/docs.css'],
      sidebar: [
        group('开始', 'Getting started', [{ slug: 'docs' }, { slug: 'docs/quick-start' }, { slug: 'docs/manual-install' }, { slug: 'docs/configuration' }, { slug: 'docs/proxies' }, { slug: 'docs/upgrade' }]),
        group('使用', 'Using DaMail', [{ slug: 'docs/mailboxes' }, { slug: 'docs/mail' }, { slug: 'docs/phishing' }, { slug: 'docs/subscriptions' }, { slug: 'docs/search' }]),
        group('AI 功能', 'AI features', [
          { slug: 'docs/ai/models' },
          { slug: 'docs/ai/analysis' },
          { slug: 'docs/ai/labels' },
          { slug: 'docs/ai/search' },
          { slug: 'docs/ai/assistant' },
          { slug: 'docs/ai/translate' },
          { slug: 'docs/ai/usage' },
        ]),
        group('自动化', 'Automation', [
          { slug: 'docs/automation/rules' },
          { slug: 'docs/automation/notifications' },
          { slug: 'docs/automation/reports' },
          { slug: 'docs/automation/follow-ups' },
        ]),
        group('接入 AI Agent', 'AI agents', [{ slug: 'docs/assistants' }, { slug: 'docs/mcp' }, { slug: 'docs/oauth' }, { slug: 'docs/cli' }, { slug: 'docs/rest-api' }]),
        group('参与开发', 'Contributing', [{ slug: 'docs/development' }, { slug: 'docs/releasing' }]),
      ],
    }),
  ],
});
