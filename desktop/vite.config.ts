import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { releaseInfo } from '../web/scripts/release-info.mjs';

const release = releaseInfo();

export default defineConfig({
  root: '.',
  base: '/',
  plugins: [react()],
  define: {
    __APP_RELEASE__: JSON.stringify(release),
  },
  resolve: {
    alias: {
      '@web': path.resolve(import.meta.dirname, '../web/src'),
    },
    dedupe: [
      'react',
      'react-dom',
      'react-router',
      'antd',
      '@ant-design/icons',
      '@ant-design/x',
      '@ant-design/x-markdown',
      '@ant-design/x-sdk',
      '@tanstack/react-query',
      'dayjs',
      'dompurify',
    ],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    port: 1420,
    strictPort: true,
    fs: {
      allow: [path.resolve(import.meta.dirname, '..')],
    },
  },
});
