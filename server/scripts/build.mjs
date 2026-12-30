import { build } from 'esbuild';
import { releaseInfo } from '../../web/scripts/release-info.mjs';

// 和网页使用同一份标签或 Docker 构建时的 release.json。服务端只需要版本和提交号。
const { version, commit } = releaseInfo();
await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['pg-native'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  define: { __DAMAIL_BUILD__: JSON.stringify({ version, commit }) },
});
