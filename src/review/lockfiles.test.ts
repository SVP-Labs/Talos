import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  bumpCheck,
  diffPackages,
  type LockfileDiff,
  lockfileDiffs,
  lockfileLines,
  publishLockfiles,
} from './lockfiles.js';
import { FakePrGitHub, HEAD } from './test/fake.js';
import type { PullFile } from './types.js';
import type { Locked } from '../checks/supply/lockfiles/index.js';

const MERGE_BASE = 'c'.repeat(40);

const locked = (name: string, version: string, ...requires: string[]): Locked => ({
  ecosystem: 'npm',
  name,
  version,
  source: { kind: 'registry', public: true },
  ...(requires.length === 0 ? {} : { requires }),
});

function changed(path: string, status = 'modified', previousPath?: string): PullFile {
  return { path, status, previousPath, changes: 10, patch: undefined };
}

const PULL = { baseRef: 'main', headSha: HEAD, changedFiles: 0 };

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
      added: [{ name: 'fresh', from: [], to: ['0.1.0'], requiredBy: [] }],
      removed: [{ name: 'gone', from: ['2.0.0'], to: [], requiredBy: [] }],
      changed: [{ name: 'bumped', from: ['1.0.0'], to: ['1.1.0'], requiredBy: [] }],
    });
  });

  it('adds a second version of a package beside the one kept, and counts each version once', () => {
    const base = [locked('a', '1.0.0'), locked('a', '1.0.0')];
    const head = [locked('a', '1.0.0'), locked('a', '2.0.0'), locked('a', '2.0.0')];
    expect(diffPackages(base, head)).toEqual({
      added: [{ name: 'a', from: [], to: ['2.0.0'], requiredBy: [] }],
      removed: [],
      changed: [],
    });
  });
});

describe('the packages requiring one', () => {
  it('lists, for each package added or changed, the packages requiring it at head', () => {
    const base = [locked('app', '1.0.0', 'lib'), locked('lib', '1.0.0'), locked('gone', '1.0.0')];
    const head = [
      locked('app', '1.0.0', 'lib'),
      locked('lib', '2.0.0', 'fresh', 'helper'),
      locked('tool', '3.0.0', 'fresh'),
      locked('fresh', '0.1.0'),
    ];
    const { added, removed, changed } = diffPackages(base, head);
    expect(added).toEqual([
      { name: 'fresh', from: [], to: ['0.1.0'], requiredBy: ['lib 2.0.0', 'tool 3.0.0'] },
      { name: 'tool', from: [], to: ['3.0.0'], requiredBy: [] },
    ]);
    expect(changed).toEqual([
      { name: 'lib', from: ['1.0.0'], to: ['2.0.0'], requiredBy: ['app 1.0.0'] },
    ]);
    expect(removed).toEqual([{ name: 'gone', from: ['1.0.0'], to: [], requiredBy: [] }]);
    const packages = { added, removed, changed };
    expect(lockfileLines({ path: 'pnpm-lock.yaml', packages })).toEqual([
      'added fresh 0.1.0 (required by lib 2.0.0, tool 3.0.0)',
      'added tool 3.0.0 (required by no other locked package)',
      'removed gone 1.0.0',
      'changed lib 1.0.0 → 2.0.0 (required by app 1.0.0)',
    ]);
  });

  it("matches a Python dependency's name however its requirement spells it", () => {
    const python = (name: string, version: string, ...requires: string[]): Locked => ({
      ...locked(name, version, ...requires),
      ecosystem: 'pypi',
    });
    const head = [python('Typing_Extensions', '4.0'), python('app', '1', 'typing.extensions')];
    const typing = diffPackages([], head).added.find((p) => p.name === 'Typing_Extensions');
    expect(typing?.requiredBy).toEqual(['app 1']);
  });

  it('names ten of the packages requiring one, and counts the rest', () => {
    const users = Array.from({ length: 12 }, (_, i) => `user${String(i).padStart(2, '0')}`);
    const head = [locked('core', '1.0.0'), ...users.map((user) => locked(user, '1.0.0', 'core'))];
    const [line] = lockfileLines({ path: 'yarn.lock', packages: diffPackages([], head) });
    const named = users.slice(0, 10).map((user) => `${user} 1.0.0`);
    expect(line).toBe(`added core 1.0.0 (required by ${named.join(', ')}, 2 more)`);
  });
});

describe('bumpCheck', () => {
  const read = (base: Locked[], head: Locked[], path = 'pnpm-lock.yaml'): LockfileDiff => ({
    path,
    packages: diffPackages(base, head),
  });

  it('takes patch and minor moves as bumps', () => {
    const base = [locked('a', '1.2.3'), locked('b', '2.0.0'), locked('kept', '1.0.0')];
    const head = [locked('a', '1.2.4'), locked('b', '2.5.0'), locked('kept', '1.0.0')];
    expect(bumpCheck([read(base, head)])).toEqual({
      read: 1,
      notRead: [],
      bumped: 2,
      beyond: [],
    });
  });

  it('takes a patch move below 1.0.0, a v prefix and fewer than three numbers', () => {
    const base = [locked('zero', '0.4.1'), locked('v', 'v1.0.0'), locked('py', '2.1')];
    const head = [locked('zero', '0.4.9'), locked('v', 'v1.1.0'), locked('py', '2.3')];
    expect(bumpCheck([read(base, head)]).beyond).toEqual([]);
  });

  it('takes the packages a bump requires at head, through each other', () => {
    const base = [locked('app', '1.0.0')];
    const head = [
      locked('app', '1.1.0', 'helper'),
      locked('helper', '3.0.0', 'deep'),
      locked('deep', '0.1.0'),
    ];
    expect(bumpCheck([read(base, head)])).toMatchObject({ bumped: 1, beyond: [] });
  });

  it('takes a second release line bumped beside the first', () => {
    const base = [locked('a', '1.0.0'), locked('a', '2.0.0')];
    const head = [locked('a', '1.0.1'), locked('a', '2.1.0')];
    expect(bumpCheck([read(base, head)])).toMatchObject({ bumped: 1, beyond: [] });
  });

  it.each([
    ['a major move', '1.9.0', '2.0.0'],
    ['a minor move below 1.0.0', '0.4.1', '0.5.0'],
    ['a downgrade', '1.2.0', '1.1.9'],
    ['a version without numbers', '1.0.0', 'next'],
  ])('names %s as beyond a bump', (_name, from, to) => {
    const check = bumpCheck([read([locked('a', from)], [locked('a', to)])]);
    expect(check).toMatchObject({ bumped: 0 });
    expect(check.beyond).toEqual([`a ${from} → ${to} is not a patch or minor move`]);
  });

  it('names a package added that no bump requires, and one removed', () => {
    const base = [locked('a', '1.0.0'), locked('gone', '1.0.0')];
    const head = [locked('a', '1.0.1'), locked('stray', '1.0.0'), locked('other', '1.0.0', 'x')];
    expect(bumpCheck([read(base, head)]).beyond).toEqual([
      'other 1.0.0 is added and no bump requires it',
      'stray 1.0.0 is added and no bump requires it',
      'gone 1.0.0 is removed',
    ]);
  });

  it('takes nothing a major move requires as pulled in by a bump', () => {
    const base = [locked('a', '1.0.0')];
    const head = [locked('a', '2.0.0', 'fresh'), locked('fresh', '1.0.0')];
    expect(bumpCheck([read(base, head)]).beyond).toEqual([
      'a 1.0.0 → 2.0.0 is not a patch or minor move',
      'fresh 1.0.0 is added and no bump requires it',
    ]);
  });

  it('names the lock files it could not read', () => {
    const diffs: LockfileDiff[] = [
      read([locked('a', '1.0.0')], [locked('a', '1.0.1')]),
      { path: 'yarn.lock', notRead: 'it could not be parsed at head' },
    ];
    expect(bumpCheck(diffs)).toMatchObject({ read: 1, notRead: ['yarn.lock'] });
  });

  it('counts the lock files read across the PR', () => {
    const one = read([locked('a', '1.0.0')], [locked('a', '1.0.1')]);
    const two = read([locked('b', '1.0.0')], [locked('b', '1.1.0')], 'apps/web/pnpm-lock.yaml');
    expect(bumpCheck([one, two])).toEqual({ read: 2, notRead: [], bumped: 2, beyond: [] });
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
      [
        'pnpm-lock.yaml',
        [
          'added new 3.0.0 (required by no other locked package)',
          'removed old 1.0.0',
          'changed a 1.0.0 → 1.1.0 (required by no other locked package)',
        ],
      ],
      ['web/pnpm-lock.yaml', ['added b 1.0.0 (required by no other locked package)']],
    ]);
    const reads = github.calls.map((call) => call.path).filter((path) => !path.includes('compare'));
    expect(reads).toEqual([
      `repos/o/r/contents/pnpm-lock.yaml?ref=${MERGE_BASE}`,
      `repos/o/r/contents/pnpm-lock.yaml?ref=${HEAD}`,
      `repos/o/r/contents/web/pnpm-lock.yaml?ref=${HEAD}`,
    ]);
    expect(github.calls[0]?.path).toBe(`repos/o/r/compare/main...${HEAD}?per_page=1&page=2`);
    expect(github.writes()).toEqual([]);
  });

  it('shows what a bump pulled in, from the dependencies the head records', async () => {
    const github = fake();
    github.contents.set(`${MERGE_BASE}:pnpm-lock.yaml`, pnpm('a@1.0.0'));
    const head = `${pnpm('a@2.0.0', 'b@1.0.0')}\nsnapshots:\n  a@2.0.0:\n    dependencies:\n      b: 1.0.0`;
    github.contents.set(`${HEAD}:pnpm-lock.yaml`, head);
    const [diff] = await lockfileDiffs(github.client(), 'o/r', PULL, [changed('pnpm-lock.yaml')]);
    expect(lockfileLines(diff ?? { path: '', notRead: '' })).toEqual([
      'added b 1.0.0 (required by a 2.0.0)',
      'changed a 1.0.0 → 2.0.0 (required by no other locked package)',
    ]);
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

  it('names every lock file as not read when GitHub does not report the merge base', async () => {
    const github = fake();
    github.failures.set(`GET repos/o/r/compare/main...${HEAD}`, 502);
    const files = [changed('pnpm-lock.yaml'), changed('web/yarn.lock')];
    const diffs = await lockfileDiffs(github.client(), 'o/r', PULL, files);
    const notRead = 'GitHub did not report the merge base to read it at';
    expect(diffs).toEqual([
      { path: 'pnpm-lock.yaml', notRead },
      { path: 'web/yarn.lock', notRead },
    ]);
    expect(github.calls.filter((c) => c.path.includes('/contents/'))).toEqual([]);
  });

  it('names the files GitHub did not list, a lock file among them unread', async () => {
    const github = fake();
    const notRead = 'a lock file among them could not be found';
    const listed = [changed('src/a.ts')];
    const pull = { ...PULL, changedFiles: 3002 };
    expect(await lockfileDiffs(github.client(), 'o/r', pull, listed)).toEqual([
      { path: '(3001 changed files GitHub did not list)', notRead },
    ]);
    github.contents.set(`${HEAD}:yarn.lock`, '# yarn lockfile v1\n');
    const diffs = await lockfileDiffs(github.client(), 'o/r', { ...PULL, changedFiles: 3 }, [
      changed('yarn.lock', 'added'),
      changed('src/a.ts'),
    ]);
    expect(diffs.at(-1)).toEqual({ path: '(1 changed file GitHub did not list)', notRead });
    expect(diffs[0]).toMatchObject({ path: 'yarn.lock', packages: {} });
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
    await lockfileDiffs(github.client(), 'o/r', { ...PULL, baseRef: 'release/1.x' }, [
      changed('yarn.lock', 'added'),
    ]);
    expect(github.calls[0]?.path).toBe(`repos/o/r/compare/release/1.x...${HEAD}?per_page=1&page=2`);
  });
});

describe('publishLockfiles', () => {
  it("cuts a summary at a whole line within GitHub's limit, saying so", async () => {
    const github = fake();
    const name = (i: number) => `package-${String(i).padStart(5, '0')}-${'x'.repeat(60)}`;
    const added = Array.from({ length: 2000 }, (_, i) => ({
      name: name(i),
      from: [],
      to: ['1.0.0'],
      requiredBy: [],
    }));
    const diffs = [{ path: 'yarn.lock', packages: { added, removed: [], changed: [] } }];
    await publishLockfiles(github.client(), 'o/r', 'talos-reviewer[bot]', { sha: HEAD, diffs });
    const [run] = github.bodies('POST', 'repos/o/r/check-runs');
    const output = z.object({ title: z.string(), summary: z.string() }).parse(run?.output);
    expect(output.title).toBe('1 lock file: 2000 added, 0 removed, 0 changed');
    expect(output.summary.length).toBeLessThan(65_535);
    expect(output.summary).toMatch(
      /\(required by no other locked package\)\n\(cut: this run shows at most 60000 characters of packages\)\n```$/,
    );
  });
});
