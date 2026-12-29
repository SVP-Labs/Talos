import { describe, expect, it } from 'vitest';
import { diffPackages, type LockfileDiff, lockfileDiffs, lockfileLines } from './lockfiles.js';
import { FakePrGitHub, HEAD } from './test/fake.js';
import type { PullFile } from './types.js';
import type { Locked } from '../checks/supply/lockfiles/index.js';

const MERGE_BASE = 'c'.repeat(40);

const locked = (name: string, version: string): Locked => ({
  ecosystem: 'npm',
  name,
  version,
  source: { kind: 'registry', public: true },
});

function changed(path: string, status = 'modified', previousPath?: string): PullFile {
  return { path, status, previousPath, changes: 10, patch: undefined };
}

const PULL = { baseRef: 'main', headSha: HEAD };

const pnpm = (...packages: string[]): string =>
  [
    "lockfileVersion: '9.0'",
    'packages:',
    ...packages.map((spec) => `  ${spec}:\n    resolution: {integrity: sha512-x}`),
  ].join('\n');

function fake(): FakePrGitHub {
  const github = new FakePrGitHub();
  github.mergeBase = MERGE_BASE;
  return github;
}

describe('diffPackages', () => {
  it('lists the packages added, removed and changed in place, by name', () => {
    const base = [locked('kept', '1.0.0'), locked('bumped', '1.0.0'), locked('gone', '2.0.0')];
    const head = [locked('kept', '1.0.0'), locked('bumped', '1.1.0'), locked('fresh', '0.1.0')];
    expect(diffPackages(base, head)).toEqual({
      added: [{ name: 'fresh', from: [], to: ['0.1.0'] }],
      removed: [{ name: 'gone', from: ['2.0.0'], to: [] }],
      changed: [{ name: 'bumped', from: ['1.0.0'], to: ['1.1.0'] }],
    });
  });

  it('adds a second version of a package beside the one kept, and counts each version once', () => {
    const base = [locked('a', '1.0.0'), locked('a', '1.0.0')];
    const head = [locked('a', '1.0.0'), locked('a', '2.0.0'), locked('a', '2.0.0')];
    expect(diffPackages(base, head)).toEqual({
      added: [{ name: 'a', from: [], to: ['2.0.0'] }],
      removed: [],
      changed: [],
    });
  });
});

describe('lockfileDiffs', () => {
  it('reads each changed lock file at the merge base and the head', async () => {
    const github = fake();
    github.contents.set(`${MERGE_BASE}:pnpm-lock.yaml`, pnpm('a@1.0.0', 'old@1.0.0'));
    github.contents.set(`${HEAD}:pnpm-lock.yaml`, pnpm('a@1.1.0', 'new@3.0.0'));
    github.contents.set(`${HEAD}:web/pnpm-lock.yaml`, pnpm('b@1.0.0'));
    const files = [
      changed('src/a.ts'),
      changed('pnpm-lock.yaml'),
      changed('web/pnpm-lock.yaml', 'added'),
    ];
    const diffs = await lockfileDiffs(github.client(), 'o/r', PULL, files);
    expect(diffs.map((diff) => [diff.path, lockfileLines(diff)])).toEqual([
      ['pnpm-lock.yaml', ['added new 3.0.0', 'removed old 1.0.0', 'changed a 1.0.0 → 1.1.0']],
      ['web/pnpm-lock.yaml', ['added b 1.0.0']],
    ]);
    const reads = github.calls.map((call) => call.path).filter((path) => !path.includes('compare'));
    expect(reads).toEqual([
      `repos/o/r/contents/pnpm-lock.yaml?ref=${MERGE_BASE}`,
      `repos/o/r/contents/pnpm-lock.yaml?ref=${HEAD}`,
      `repos/o/r/contents/web/pnpm-lock.yaml?ref=${HEAD}`,
    ]);
    expect(github.calls[0]?.path).toBe(`repos/o/r/compare/main...${HEAD}?per_page=1`);
    expect(github.writes()).toEqual([]);
  });

  it('reads a renamed lock file at its old path, and a removed one at the base alone', async () => {
    const github = fake();
    github.contents.set(`${MERGE_BASE}:old/pnpm-lock.yaml`, pnpm('a@1.0.0'));
    github.contents.set(`${HEAD}:new/pnpm-lock.yaml`, pnpm('a@1.0.0'));
    github.contents.set(`${MERGE_BASE}:gone/pnpm-lock.yaml`, pnpm('b@1.0.0'));
    const files = [
      changed('new/pnpm-lock.yaml', 'renamed', 'old/pnpm-lock.yaml'),
      changed('gone/pnpm-lock.yaml', 'removed'),
    ];
    const diffs = await lockfileDiffs(github.client(), 'o/r', PULL, files);
    expect(diffs.map(lockfileLines)).toEqual([
      ['no package added, removed or changed'],
      ['removed b 1.0.0'],
    ]);
  });

  it('reads nothing when the PR changes no lock file', async () => {
    const github = fake();
    expect(await lockfileDiffs(github.client(), 'o/r', PULL, [changed('src/a.ts')])).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it('names a lock file it cannot read as not read, never as unchanged', async () => {
    const github = fake();
    github.contents.set(`${MERGE_BASE}:broken/Cargo.lock`, 'package = [');
    github.contents.set(`${HEAD}:broken/Cargo.lock`, 'version = 4\n');
    github.failures.set('GET repos/o/r/contents/big/pnpm-lock.yaml', 403);
    github.contents.set(`${MERGE_BASE}:big/pnpm-lock.yaml`, pnpm('a@1.0.0'));
    const files = [
      changed('go.sum'),
      changed('broken/Cargo.lock'),
      changed('big/pnpm-lock.yaml'),
      changed('pnpm-lock.yaml', 'renamed', 'Gemfile.lock'),
    ];
    const diffs = await lockfileDiffs(github.client(), 'o/r', PULL, files);
    expect(diffs).toEqual<LockfileDiff[]>([
      { path: 'go.sum', notRead: 'Talos does not parse its format' },
      { path: 'broken/Cargo.lock', notRead: 'it could not be parsed at base' },
      {
        path: 'big/pnpm-lock.yaml',
        notRead: 'GitHub did not serve it at base: too large, or refused',
      },
      { path: 'pnpm-lock.yaml', notRead: 'Talos does not parse its format' },
    ]);
    expect(lockfileLines(diffs[0] ?? { path: '', notRead: '' })).toEqual([
      'not read: Talos does not parse its format',
    ]);
  });

  it('reads at most 20 lock files and names the rest as not read', async () => {
    const github = fake();
    const files = Array.from({ length: 21 }, (_, i) => changed(`p${i}/yarn.lock`, 'added'));
    for (const file of files) github.contents.set(`${HEAD}:${file.path}`, '# yarn lockfile v1\n');
    const diffs = await lockfileDiffs(github.client(), 'o/r', PULL, files);
    expect(diffs.filter((diff) => 'packages' in diff)).toHaveLength(20);
    expect(diffs.at(-1)).toEqual({
      path: 'p20/yarn.lock',
      notRead: 'the PR changes more than 20 lock files',
    });
  });

  it('reads through the API with the base branch named in the comparison', async () => {
    const github = fake();
    github.contents.set(`${HEAD}:yarn.lock`, '# yarn lockfile v1\n');
    await lockfileDiffs(github.client(), 'o/r', { baseRef: 'release/1.x', headSha: HEAD }, [
      changed('yarn.lock', 'added'),
    ]);
    expect(github.calls[0]?.path).toBe(`repos/o/r/compare/release/1.x...${HEAD}?per_page=1`);
  });
});
