import { parse } from 'yaml';
import { z } from 'zod';
import {
  before,
  dependencyTable,
  fromFile,
  fromGit,
  fromUrl,
  LOCAL,
  type Locked,
  npmSource,
  PUBLIC_REGISTRY,
  requiring,
  tableNames,
  type Source,
  splitSpec,
} from './locked.js';

const resolution = z.looseObject({
  type: z.string().optional(),
  tarball: z.string().optional(),
  repo: z.string().optional(),
  directory: z.string().optional(),
});

const tables = { dependencies: dependencyTable, optionalDependencies: dependencyTable };

const entry = z.looseObject({
  resolution: resolution.optional(),
  version: z.string().optional(),
  ...tables,
});

const snapshot = z.looseObject(tables);

const lockfile = z.looseObject({
  packages: z.record(z.string(), entry).nullish(),
  snapshots: z.record(z.string(), snapshot).nullish(),
});

type Tables = z.infer<typeof snapshot>;

type Entry = z.infer<typeof entry>;

const PLAIN_VERSION = /^\d[\w.+-]*$/;

function sourceOf(name: string, keyVersion: string, locked: Entry): Source {
  const found = locked.resolution;
  if (found?.type === 'git') return fromGit(found.repo ?? keyVersion);
  if (found?.type === 'directory') return LOCAL;
  if (found?.tarball !== undefined) {
    if (found.tarball.startsWith('file:')) return fromFile(found.tarball.slice('file:'.length));
    if (!PLAIN_VERSION.test(keyVersion)) return fromUrl(found.tarball);
    return npmSource(name, keyVersion, found.tarball);
  }
  if (!PLAIN_VERSION.test(keyVersion)) return fromUrl(keyVersion);
  return PUBLIC_REGISTRY;
}

/** A key without version 6's leading `/` or the `(…)` naming the peers it was resolved with. */
const packageKey = (key: string): string => before(key.replace(/^\//, ''), ['(']);

/** Version 9 keeps dependencies in `snapshots`, one per set of peers; version 6 in `packages`. */
function snapshotsByPackage(snapshots: Readonly<Record<string, Tables>>): Map<string, Tables[]> {
  const byPackage = new Map<string, Tables[]>();
  for (const [key, found] of Object.entries(snapshots)) {
    byPackage.set(packageKey(key), [...(byPackage.get(packageKey(key)) ?? []), found]);
  }
  return byPackage;
}

/**
 * `pnpm-lock.yaml` (lockfile versions 6 and 9): every package under `packages`, keyed
 * `name@version`, where a git or tarball dependency's version is its URL.
 */
export function parsePnpmLock(text: string): Locked[] {
  const parsed = lockfile.parse(parse(text));
  const snapshots = snapshotsByPackage(parsed.snapshots ?? {});
  return Object.entries(parsed.packages ?? {}).map(([key, found]) => {
    const { name, rest: keyVersion } = splitSpec(packageKey(key));
    const all = [found, ...(snapshots.get(packageKey(key)) ?? [])];
    return {
      ecosystem: 'npm',
      name,
      version: found.version ?? keyVersion,
      source: sourceOf(name, keyVersion, found),
      ...requiring(all.flatMap((t) => tableNames(t.dependencies, t.optionalDependencies))),
    };
  });
}
