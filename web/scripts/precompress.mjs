// 构建后给文本类产物生成 .br / .gz，服务端 serveStatic 按 Accept-Encoding 直接返回，不在请求时压缩
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const TEXT = /\.(js|css|html|svg|json|webmanifest)$/;
const MIN_BYTES = 1024;
const br = promisify(brotliCompress);
const gz = promisify(gzip);

const entries = await readdir(dist, { recursive: true, withFileTypes: true });
await Promise.all(
  entries
    .filter((e) => e.isFile() && TEXT.test(e.name))
    .map(async (e) => {
      const file = path.join(e.parentPath, e.name);
      const body = await readFile(file);
      if (body.length < MIN_BYTES) return;
      await Promise.all([
        br(body, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY } }).then((out) => writeFile(`${file}.br`, out)),
        gz(body, { level: 9 }).then((out) => writeFile(`${file}.gz`, out)),
      ]);
    }),
);
