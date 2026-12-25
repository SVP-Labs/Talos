import { readFile } from 'node:fs/promises';
import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { dependabotYml, ecosystems, fixturePaths, parseDefaults } from './dependabot.js';
import { dependabotGaps } from '../checks/supply/dependabot.js';
import { assetsDir } from '../version/self.js';

const DEFAULTS = parseDefaults(
  'schedule: { interval: weekly, day: monday }\ncooldown: { default-days: 1 }\n' +
    'groups:\n  all: { applies-to: version-updates, patterns: ["*"], update-types: [minor, patch] }\n',
);
const GROUPS = {
  all: { 'applies-to': 'version-updates', patterns: ['*'], 'update-types': ['minor', 'patch'] },
};

describe('ecosystems', () => {
  it('lists every ecosystem present with its directories', () => {
    const found = ecosystems(
      [
        { lang: 'ts', root: '.', os: ['linux'] },
        { lang: 'ts', root: 'web', os: ['linux'] },
        { lang: 'py', root: 'api', os: ['linux'] },
        { lang: 'py', root: 'tools', os: ['linux'] },
        { lang: 'php', root: 'site', os: ['linux'] },
        { lang: 'lua', root: 'mods', os: ['linux'] },
        { lang: 'rust', root: 'apps/desktop', os: ['linux'] },
      ],
      ['api/uv.lock', 'Dockerfile', 'api/Dockerfile.dev', 'web/x.Dockerfile'],
    );
    expect(found).toEqual([
      { ecosystem: 'npm', directories: ['/', '/web'] },
      { ecosystem: 'uv', directories: ['/api'] },
      { ecosystem: 'pip', directories: ['/tools'] },
      { ecosystem: 'composer', directories: ['/site'] },
      { ecosystem: 'cargo', directories: ['/apps/desktop'] },
      { ecosystem: 'docker', directories: ['/', '/api'] },
      { ecosystem: 'github-actions', directories: ['/'] },
    ]);
  });
});

function fresh(): string {
  return (
    dependabotYml(
      undefined,
      [
        { ecosystem: 'npm', directories: ['/'] },
        { ecosystem: 'github-actions', directories: ['/'] },
      ],
      DEFAULTS,
    ) ?? ''
  );
}

describe('dependabotYml', () => {
  const present = [
    { ecosystem: 'npm', directories: ['/'] },
    { ecosystem: 'github-actions', directories: ['/'] },
  ];

  it('writes every ecosystem a Monday, a one-day cooldown and a group, without anchors', () => {
    expect(fresh()).not.toContain('&');
    expect(parse(dependabotYml(undefined, present, DEFAULTS) ?? '')).toEqual({
      version: 2,
      updates: [
        {
          'package-ecosystem': 'npm',
          directories: ['/'],
          schedule: { interval: 'weekly', day: 'monday' },
          cooldown: { 'default-days': 1 },
          groups: GROUPS,
        },
        {
          'package-ecosystem': 'github-actions',
          directories: ['/'],
          schedule: { interval: 'weekly', day: 'monday' },
          cooldown: { 'default-days': 1 },
          groups: GROUPS,
          'exclude-paths': ['.github/workflows/talos.yml'],
        },
      ],
    });
  });

  it("leaves the caller's pins to Talos and watches every other workflow", () => {
    const made = dependabotYml(undefined, present, DEFAULTS, ['test-projects/**']) ?? '';
    const parsed = parse(made) as { updates: Record<string, unknown>[] };
    const [npm, actions] = parsed.updates;
    expect(npm?.['exclude-paths']).toEqual(['test-projects/**']);
    expect(actions).toMatchObject({
      directories: ['/'],
      'exclude-paths': ['test-projects/**', '.github/workflows/talos.yml'],
    });
    const excluded = picomatch((actions?.['exclude-paths'] as string[] | undefined) ?? [], {
      dot: true,
    });
    expect(excluded('.github/workflows/talos.yml')).toBe(true);
    for (const other of ['.github/workflows/ci.yml', '.github/workflows/talos-e2e.yml']) {
      expect(excluded(other)).toBe(false);
    }
  });

  it('keeps existing entries and comments, adding the cooldown and missing ecosystems', () => {
    const existing =
      '# ours\nversion: 2\nupdates:\n  - package-ecosystem: npm # main app\n    directory: /\n    schedule:\n      interval: daily\n  - package-ecosystem: bundler\n    directory: /\n    schedule: { interval: daily }\n    cooldown:\n      default-days: 3\n';
    const out = dependabotYml(existing, present, DEFAULTS) ?? '';
    expect(out).toContain('# ours');
    expect(out).toContain('# main app');
    const parsed = parse(out) as { updates: Record<string, unknown>[] };
    expect(parsed.updates.map((u) => u['package-ecosystem'])).toEqual([
      'npm',
      'bundler',
      'github-actions',
    ]);
    expect(parsed.updates.map((u) => u.cooldown)).toEqual([
      { 'default-days': 1 },
      { 'default-days': 3 },
      { 'default-days': 1 },
    ]);
    expect(dependabotYml(out, present, DEFAULTS)).toBeUndefined();
  });

  it('adds a cooldown to an entry without one, and leaves one it cannot read alone', () => {
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: npm\n    schedule: { interval: daily }\n' +
      '  - package-ecosystem: github-actions\n    cooldown: { semver-major-days: 7 }\n' +
      '  - package-ecosystem: pip\n    cooldown: 3\n  - just text\n';
    const parsed = parse(dependabotYml(existing, present, DEFAULTS) ?? '') as {
      updates: Record<string, unknown>[];
    };
    expect(parsed.updates.map((u) => (typeof u === 'object' ? u.cooldown : u))).toEqual([
      { 'default-days': 1 },
      { 'semver-major-days': 7, 'default-days': 1 },
      3,
      'just text',
    ]);
    expect(dependabotYml(fresh(), present, DEFAULTS)).toBeUndefined();
  });

  it('adds the caller to an existing github-actions entry, keeping what it sets', () => {
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: github-actions # workflows\n' +
      '    directory: /\n    schedule: { interval: daily }\n    cooldown: { default-days: 3 }\n' +
      '    labels: [deps]\n    groups:\n      actions: { patterns: ["*"] }\n' +
      '    exclude-paths:\n      - .github/workflows/legacy.yml\n' +
      '  - package-ecosystem: npm\n    directory: /\n    cooldown: { default-days: 1 }\n';
    const out = dependabotYml(existing, present, DEFAULTS, ['test-projects/**']) ?? '';
    expect(out).toContain('# workflows');
    expect(parse(out)).toEqual({
      version: 2,
      updates: [
        {
          'package-ecosystem': 'github-actions',
          directory: '/',
          schedule: { interval: 'daily' },
          cooldown: { 'default-days': 3 },
          labels: ['deps'],
          groups: { actions: { patterns: ['*'] } },
          'exclude-paths': [
            '.github/workflows/legacy.yml',
            'test-projects/**',
            '.github/workflows/talos.yml',
          ],
        },
        {
          'package-ecosystem': 'npm',
          directory: '/',
          cooldown: { 'default-days': 1 },
          groups: GROUPS,
          'exclude-paths': ['test-projects/**'],
        },
      ],
    });
    expect(dependabotYml(out, present, DEFAULTS, ['test-projects/**'])).toBeUndefined();
  });

  it('adds the caller to a github-actions entry without exclusions, once', () => {
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n' +
      '    cooldown: { default-days: 1 }\n';
    const out = dependabotYml(existing, present.slice(1), DEFAULTS) ?? '';
    expect(parse(out)).toMatchObject({
      updates: [{ 'exclude-paths': ['.github/workflows/talos.yml'] }],
    });
    expect(dependabotYml(out, present.slice(1), DEFAULTS)).toBeUndefined();
  });

  it('excludes the caller by its root path in entries for any directory', () => {
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n' +
      '    directory: /.github/workflows\n    cooldown: { default-days: 1 }\n' +
      '  - package-ecosystem: github-actions\n    directories: [/, /.github/actions/*]\n' +
      '    cooldown: { default-days: 1 }\n';
    const out = dependabotYml(existing, present.slice(1), DEFAULTS) ?? '';
    expect(parse(out)).toMatchObject({
      updates: [
        { directory: '/.github/workflows', 'exclude-paths': ['.github/workflows/talos.yml'] },
        {
          directories: ['/', '/.github/actions/*'],
          'exclude-paths': ['.github/workflows/talos.yml'],
        },
      ],
    });
    expect(dependabotYml(out, present.slice(1), DEFAULTS)).toBeUndefined();
  });

  it('replaces a file without an updates list', () => {
    expect(parse(dependabotYml('version: 2\n', present, DEFAULTS) ?? '')).toMatchObject({
      version: 2,
    });
  });
});

describe('grouping an existing file', () => {
  const present = [{ ecosystem: 'npm', directories: ['/'] }];
  const rerun = (entry: string): Record<string, unknown> | undefined => {
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n' +
      `    cooldown: { default-days: 1 }\n${entry}`;
    const out = dependabotYml(existing, present, DEFAULTS);
    if (out === undefined) return undefined;
    expect(dependabotYml(out, present, DEFAULTS)).toBeUndefined();
    return (parse(out) as { updates: Record<string, unknown>[] }).updates[0];
  };

  it('gives an entry without groups the group, and a weekly one without a day Monday', () => {
    expect(rerun('    schedule: { interval: weekly }\n')).toMatchObject({
      schedule: { interval: 'weekly', day: 'monday' },
      groups: GROUPS,
    });
    expect(
      rerun('    schedule:\n      interval: weekly\n      day:\n    groups: {}\n'),
    ).toMatchObject({
      schedule: { interval: 'weekly', day: 'monday' },
      groups: GROUPS,
    });
  });

  it('keeps the groups, days and intervals the file sets', () => {
    const groups = '    groups: { ours: { patterns: ["*"] } }\n';
    expect(rerun(`    schedule: { interval: weekly, day: friday }\n${groups}`)).toBeUndefined();
    expect(rerun(`    schedule: { interval: monthly }\n${groups}`)).toBeUndefined();
    expect(rerun(`    schedule: { interval: weekly }\n${groups}`)).toMatchObject({
      schedule: { interval: 'weekly', day: 'monday' },
      groups: { ours: { patterns: ['*'] } },
    });
    expect(rerun('    schedule: { interval: daily }\n')).toMatchObject({
      schedule: { interval: 'daily' },
      groups: GROUPS,
    });
  });

  it('adds no group to an entry a multi-ecosystem group gathers', () => {
    expect(
      rerun('    schedule: { interval: daily }\n    multi-ecosystem-group: all\n'),
    ).toBeUndefined();
  });
});

describe('holding and fixtures', () => {
  const present = [{ ecosystem: 'npm', directories: ['/'] }];

  it('holds every day count at least a day, and exempts no dependency', () => {
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n' +
      '    cooldown:\n      default-days: 0\n      semver-major-days: 0\n' +
      '      semver-minor-days: 3\n      exclude: ["react"]\n';
    const out = dependabotYml(existing, present, DEFAULTS) ?? '';
    expect(parse(out)).toMatchObject({
      updates: [
        {
          cooldown: { 'default-days': 1, 'semver-major-days': 1, 'semver-minor-days': 3 },
        },
      ],
    });
    expect(out).not.toContain('exclude');
    expect(dependabotYml(out, present, DEFAULTS)).toBeUndefined();
  });

  it('leaves the test fixtures out of every entry, new or existing', () => {
    const made = dependabotYml(undefined, present, DEFAULTS, ['test-projects/**']) ?? '';
    expect(parse(made)).toMatchObject({ updates: [{ 'exclude-paths': ['test-projects/**'] }] });
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n' +
      '    cooldown: { default-days: 1 }\n    exclude-paths: [docs/**]\n' +
      '  - package-ecosystem: pip\n    cooldown: { default-days: 1 }\n    exclude-paths: x\n';
    const out = dependabotYml(existing, present, DEFAULTS, ['test-projects/**', 'docs/**']) ?? '';
    expect(parse(out)).toMatchObject({
      updates: [{ 'exclude-paths': ['docs/**', 'test-projects/**'] }, { 'exclude-paths': 'x' }],
    });
    expect(dependabotYml(out, present, DEFAULTS, ['test-projects/**'])).toBeUndefined();
  });

  it('finds the fixture folders that hold manifests', () => {
    expect(
      fixturePaths([
        'test-projects/ts/clean/package.json',
        'test-projects/py/clean/uv.lock',
        'src/version/fixtures/pkg/package.json',
        'src/fixtures/readme.md',
        'tests/testdata/Dockerfile.dev',
        'tests/testdata/x/requirements-dev.txt',
        'lua/__fixtures__/a.rockspec',
        'package.json',
      ]),
    ).toEqual([
      'lua/__fixtures__/**',
      'src/version/fixtures/**',
      'test-projects/**',
      'tests/testdata/**',
    ]);
  });
});

describe('what the checks make of it', () => {
  const present = [
    { ecosystem: 'npm', directories: ['/'] },
    { ecosystem: 'github-actions', directories: ['/'] },
  ];

  it('leaves supply/dependabot nothing to report, fresh or rerun', async () => {
    const defaults = parseDefaults(
      await readFile(new URL('dependabot/update.yml', assetsDir()), 'utf8'),
    );
    const made = dependabotYml(undefined, present, defaults, ['test-projects/**']) ?? '';
    expect(dependabotGaps(made, present)).toEqual([]);
    const existing =
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n' +
      '    schedule: { interval: daily }\n    exclude-paths: [docs/**]\n';
    const rerun = dependabotYml(existing, present, defaults, ['test-projects/**']) ?? '';
    expect(dependabotGaps(rerun, present)).toEqual([]);
  });
});

describe('the shipped defaults', () => {
  it('hold every update a day', async () => {
    const text = await readFile(new URL('dependabot/update.yml', assetsDir()), 'utf8');
    expect(parseDefaults(text).cooldown['default-days']).toBe(1);
  });

  it('gather patch and minor updates of every dependency on Monday, never a major', async () => {
    const text = await readFile(new URL('dependabot/update.yml', assetsDir()), 'utf8');
    const defaults = parseDefaults(text);
    expect(defaults.schedule).toEqual({ interval: 'weekly', day: 'monday' });
    expect(Object.values(defaults.groups)).toEqual([
      { 'applies-to': 'version-updates', patterns: ['*'], 'update-types': ['minor', 'patch'] },
    ]);
    expect(() => parseDefaults(text.replace('- minor', '- major'))).toThrow();
  });

  it('refuse a group that takes security updates', async () => {
    const text = await readFile(new URL('dependabot/update.yml', assetsDir()), 'utf8');
    const security = text.replace('applies-to: version-updates', 'applies-to: security-updates');
    expect(security).not.toBe(text);
    expect(() => parseDefaults(security)).toThrow();
  });
});
