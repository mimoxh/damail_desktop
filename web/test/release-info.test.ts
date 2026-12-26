import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isNewerRelease } from '../src/lib/version.ts';

function checkout(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'damail-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  cpSync(new URL('../scripts', import.meta.url), join(cwd, 'web/scripts'), { recursive: true });
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '0.1.0' }));
  // 隔离调用方的仓库、签名设置和提交钩子。
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: tmpdir() };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, env });
  const read = () => JSON.parse(execFileSync(process.execPath, ['web/scripts/release-info.mjs'], { cwd, env, encoding: 'utf8' }));
  return { cwd, git, read };
}

test('没有 Git 历史和版本文件时不把 package.json 的初始版本当成正式版本', (t) => {
  const { read } = checkout(t);
  assert.deepEqual(read(), { version: 'dev', tag: null, commit: null, releases: [], unreleased: [] });
});

test('构建时保存的标签、日志和提交偏移量在没有 Git 的环境中仍可用于检查更新', (t) => {
  const { cwd, git, read } = checkout(t);
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'initial');
  git('tag', '-a', 'v1.2.3', '-m', 'Release notes');
  const tagged = read();
  assert.equal(tagged.version, 'v1.2.3');
  assert.equal(tagged.releases[0].tag, 'v1.2.3');
  assert.deepEqual(tagged.releases[0].notes.en.intro, ['Release notes']);

  git('commit', '--allow-empty', '-qm', 'next');
  const ahead = read();
  assert.equal(ahead.version, 'v1.2.3+1');
  assert.equal(ahead.unreleased[0].subject, 'next');
  writeFileSync(join(cwd, 'web/release.json'), JSON.stringify(ahead));
  rmSync(join(cwd, '.git'), { recursive: true });
  const saved = read();
  assert.deepEqual(saved, ahead);
  assert.equal(isNewerRelease('v1.2.4', saved.tag), true);
  assert.equal(isNewerRelease('v1.2.3', saved.tag), false);
});
