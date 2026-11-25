import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('checks the annotated tag commit even when a branch has the same name', () => {
  const directory = mkdtempSync(join(tmpdir(), 'emap-release-tag-'));
  const tag = 'v1.2.3';
  const git = (...args: string[]) => {
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: directory, stdio: 'pipe' },
    );
  };
  const check = (candidate: string) =>
    spawnSync(process.execPath, [resolve('scripts/check-release-tag.mjs'), candidate], {
      cwd: directory,
      encoding: 'utf8',
    });
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(directory, 'package.json'), '{"version":"1.2.3"}');
    git('add', 'package.json');
    git('commit', '-qm', 'tagged');
    git('tag', '-a', tag, '-m', tag);
    git('switch', '-qc', tag);
    git('commit', '--allow-empty', '-qm', 'untagged');

    expect(check(tag)).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('checkout does not match'),
    });
    git('checkout', '--detach', `refs/tags/${tag}`);
    expect(check(tag).status).toBe(0);
    expect(check('v1.2.4')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('must match package version'),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
