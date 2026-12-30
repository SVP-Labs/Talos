import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { startDraft } from './draft.js';
import { pnpmWorkspace, supplyChain } from './supply.js';
import { pnpmSettings, PNPM_GUARDS } from '../checks/supply/pnpm-settings.js';
import type { Component } from '../core/check.js';

const STALE = 'patches/@stryker-mutator__vitest-runner@10.0.0.patch';
const GUARDED = 'minimumReleaseAge: 1440\nblockExoticSubdeps: true\ntrustPolicy: no-downgrade\n';

const holds = (text: string | undefined): boolean =>
  PNPM_GUARDS.every((guard) => guard.holds(pnpmSettings(text, undefined)));

describe('pnpmWorkspace', () => {
  it('writes the guards the supply check reads, with why a day and not a week', () => {
    const text = pnpmWorkspace(undefined);
    expect(holds(text)).toBe(true);
    expect(text).toMatch(/^# Supply-chain guards/);
    expect(text).toContain('minimumReleaseAge: 1440\n');
    expect(text).not.toContain('nosemgrep');
    expect(text).not.toContain('patchedDependencies');
  });

  it("merges into the project's file, keeping its keys, comments and longer age", () => {
    const own = [
      'packages:',
      '  - apps/*',
      '',
      '# Fixed releases.',
      'overrides:',
      '  a>b: 1.0.0',
      '',
      'minimumReleaseAge: 10080',
      'trustPolicy: off',
      '',
    ].join('\n');
    const text = pnpmWorkspace(own) ?? '';
    expect(parse(text)).toEqual({
      packages: ['apps/*'],
      overrides: { 'a>b': '1.0.0' },
      minimumReleaseAge: 10080,
      trustPolicy: 'no-downgrade',
      blockExoticSubdeps: true,
    });
    expect(text).toContain('# Fixed releases.\noverrides:');
    expect(pnpmWorkspace(text)).toBeUndefined();
  });

  it('takes out the runner patch Talos wrote, with its key when nothing else is patched', () => {
    const written = [
      GUARDED,
      "# Stryker's Vitest runner predates Vitest 5.",
      'patchedDependencies:',
      `  '@stryker-mutator/vitest-runner@10.0.0': ${STALE}`,
      '',
    ].join('\n');
    const text = pnpmWorkspace(written) ?? '';
    expect(parse(text)).toEqual(parse(GUARDED));
    expect(text).not.toContain('Stryker');
    const beside = `${written}  x@1.0.0: patches/x.patch\n`;
    expect(parse(pnpmWorkspace(beside) ?? '')).toHaveProperty('patchedDependencies', {
      'x@1.0.0': 'patches/x.patch',
    });
  });

  it("leaves a project's own patches, of the runner too", () => {
    const theirs = `${GUARDED}patchedDependencies:\n  '@stryker-mutator/vitest-runner@10.0.0': p.patch\n`;
    const other = `${GUARDED}patchedDependencies:\n  x@1.0.0: patches/x.patch\n`;
    expect(pnpmWorkspace(theirs)).toBeUndefined();
    expect(pnpmWorkspace(other)).toBeUndefined();
    expect(pnpmWorkspace(GUARDED)).toBeUndefined();
  });

  it('keeps the comments of a file with nothing else in it', () => {
    expect(pnpmWorkspace('# Ours.\n')).toMatch(/^# Ours\.\n\n# Supply-chain/);
  });

  it("can't merge into a file that isn't a YAML mapping", () => {
    expect(pnpmWorkspace('- a\n')).toBeUndefined();
    expect(pnpmWorkspace('a: [\n')).toBeUndefined();
  });
});

describe('supplyChain', () => {
  const web: Component = { lang: 'ts', root: 'web', os: ['linux'] };
  const pinsRunner = '{"devDependencies":{"@stryker-mutator/vitest-runner":"10.2.0"}}';

  function run(texts: Record<string, string>, components: Component[], exclude: string[] = []) {
    const draft = startDraft(Object.keys(texts), (path) => texts[path]);
    supplyChain(draft, components, exclude);
    return { ...draft.done(), read: draft.read };
  }

  it('guards pnpm beside each lockfile, and patches no runner a component pins', () => {
    const out = run(
      {
        'pnpm-lock.yaml': '',
        'web/package.json': pinsRunner,
        'docs/pnpm-lock.yaml': '',
        'vendor/pnpm-lock.yaml': '',
      },
      [web],
      ['vendor'],
    );
    expect(out.write.map((f) => `${f.why} ${f.path}`)).toEqual([
      'supply-chain pnpm-workspace.yaml',
      'supply-chain docs/pnpm-workspace.yaml',
    ]);
    expect(out.delete).toEqual([]);
    expect(out.next).toEqual([]);
  });

  it('removes the runner patch Talos wrote and its entry, and asks for a fresh lockfile', () => {
    const workspace = `${GUARDED}patchedDependencies:\n  '@stryker-mutator/vitest-runner@10.0.0': ${STALE}\n`;
    const out = run(
      {
        'pnpm-lock.yaml': '',
        'web/package.json': pinsRunner,
        'pnpm-workspace.yaml': workspace,
        [STALE]: 'the patch\n',
      },
      [web],
    );
    expect(out.write.map((f) => f.path)).toEqual(['pnpm-workspace.yaml']);
    expect(parse(out.read('pnpm-workspace.yaml') ?? '')).toEqual(parse(GUARDED));
    expect(out.delete).toEqual([{ path: STALE, why: 'migrated' }]);
    expect(out.next).toEqual(['in .: pnpm install --lockfile-only']);
  });

  it('removes a stale runner patch nothing points at, and keeps one a project still uses', () => {
    const left = run({ 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': GUARDED, [STALE]: 'x' }, []);
    expect(left.delete).toEqual([{ path: STALE, why: 'migrated' }]);
    expect(left.next).toEqual([]);
    const unreadable = `${GUARDED}patchedDependencies:\n  '@stryker-mutator/vitest-runner@10.0.0': ${STALE}\nx: [\n`;
    const kept = run({ 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': unreadable, [STALE]: 'x' }, []);
    expect(kept.delete).toEqual([]);
  });

  it('guards where pnpm will put a component without a lockfile, and not npm or Yarn', () => {
    expect(run({ 'web/package.json': '{}' }, [web]).write.map((f) => f.path)).toEqual([
      'web/pnpm-workspace.yaml',
    ]);
    expect(
      run({ 'web/package-lock.json': '', 'web/package.json': pinsRunner }, [web]).write,
    ).toEqual([]);
  });

  it('says so when the workspace file is not YAML it can read', () => {
    const out = run({ 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': 'a: [\n' }, []);
    expect(out.next).toEqual([
      'in .: pnpm-workspace.yaml is not YAML Talos can read; set its guards by hand',
    ]);
  });
});
