import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
// 版本号（git 标签）和更新日志（标签附注），见 scripts/release-info.mjs
import { releaseInfo } from './scripts/release-info.mjs';

const release = releaseInfo();

export default defineConfig({
  plugins: [react()],
  define: { __APP_RELEASE__: JSON.stringify(release) },
  build: {
    rolldownOptions: {
      output: {
        // 首屏用到的第三方库合成两个长期缓存的分包；只被按需页面用到的依旧随页面拆分（'$initial' 只匹配首屏静态依赖）
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/, tags: ['$initial'], priority: 2 },
            { name: 'vendor', test: /node_modules[\\/]/, tags: ['$initial'], priority: 1 },
          ],
        },
      },
    },
  },
  server: {
    port: Number(process.env.PORT ?? 5180),
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false },
      '/mcp': { target: 'http://127.0.0.1:8787', changeOrigin: false },
    },
  },
});
