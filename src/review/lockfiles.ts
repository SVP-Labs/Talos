import { posix } from 'node:path';
import { z } from 'zod';
import { isLockfile } from './prompt.js';
import type { Pull, PullFile } from './types.js';
import { LOCKFILE_NAMES, type Locked, parseLockfile } from '../checks/supply/lockfiles/index.js';
import { type GitHub, GitHubError } from '../github/api.js';
import { readFileAt } from '../github/contents.js';

/**
 * What a pull request moved in each lock file it changes, read through the API at the merge base
 * and the head: the PR's code is never checked out or run.
 */

/** Beyond this many changed lock files, the rest are named as not read. */
const MAX_LOCKFILES = 20;

/** A package whose locked versions the PR moved: the versions it dropped and the ones it added. */
type Moved = {
  readonly name: string;
  readonly from: readonly string[];
  readonly to: readonly string[];
};

export type Packages = {
  readonly added: readonly Moved[];
  readonly removed: readonly Moved[];
  /** Packages locked at both ends with a version dropped and another added. */
  readonly changed: readonly Moved[];
};

/** One changed lock file: its packages' moves, or why Talos could not read it. */
export type LockfileDiff =
  | { readonly path: string; readonly packages: Packages }
  | { readonly path: string; readonly notRead: string };

function versionsByName(locked: readonly Locked[]): Map<string, Set<string>> {
  const versions = new Map<string, Set<string>>();
  for (const entry of locked) {
    versions.set(entry.name, (versions.get(entry.name) ?? new Set()).add(entry.version));
  }
  return versions;
}

const byName = (a: string, b: string): number => a.localeCompare(b);

/** The packages added, removed and changed between a lock file's base and head. */
export function diffPackages(base: readonly Locked[], head: readonly Locked[]): Packages {
  const before = versionsByName(base);
  const after = versionsByName(head);
  const added: Moved[] = [];
  const removed: Moved[] = [];
  const changed: Moved[] = [];
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort(byName)) {
    const had = before.get(name) ?? new Set<string>();
    const has = after.get(name) ?? new Set<string>();
    const from = [...had].filter((version) => !has.has(version));
    const to = [...has].filter((version) => !had.has(version));
    const moved = { name, from, to };
    if (from.length > 0 && to.length > 0) changed.push(moved);
    else if (to.length > 0) added.push(moved);
    else if (from.length > 0) removed.push(moved);
  }
  return { added, removed, changed };
}

/** Why a lock file was not read, in words safe to publish: never its content. */
class NotRead extends Error {
  override readonly name = 'NotRead';
}

async function textAt(
  gh: GitHub,
  repo: string,
  at: { readonly path: string; readonly ref: string; readonly side: string },
): Promise<string | undefined> {
  try {
    return await readFileAt(gh, repo, at.path, at.ref);
  } catch (error) {
    if (error instanceof GitHubError || error instanceof z.ZodError) {
      throw new NotRead(`GitHub did not serve it at ${at.side}: too large, or refused`);
    }
    throw error;
  }
}

/** A lock file's packages; a file that isn't there has none. */
function packagesIn(path: string, text: string | undefined, side: string): Locked[] {
  if (text === undefined) return [];
  try {
    return parseLockfile(path, text);
  } catch {
    throw new NotRead(`it could not be parsed at ${side}`);
  }
}

const parsed = (path: string): boolean => LOCKFILE_NAMES.includes(posix.basename(path));

type Refs = { readonly base: string; readonly head: string };

async function diffOf(gh: GitHub, repo: string, file: PullFile, refs: Refs): Promise<LockfileDiff> {
  const { path } = file;
  const was = file.previousPath ?? path;
  if (!parsed(path) || !parsed(was)) return { path, notRead: 'Talos does not parse its format' };
  try {
    const [before, after] = await Promise.all([
      file.status === 'added'
        ? undefined
        : textAt(gh, repo, { path: was, ref: refs.base, side: 'base' }),
      file.status === 'removed'
        ? undefined
        : textAt(gh, repo, { path, ref: refs.head, side: 'head' }),
    ]);
    const base = packagesIn(was, before, 'base');
    return { path, packages: diffPackages(base, packagesIn(path, after, 'head')) };
  } catch (error) {
    if (error instanceof NotRead) return { path, notRead: error.message };
    throw error;
  }
}

const comparison = z.object({ merge_base_commit: z.object({ sha: z.string().min(1) }) });

/** Where the PR's diff starts: the merge base of its base branch and its head. */
async function mergeBase(gh: GitHub, repo: string, pull: Refs): Promise<string> {
  const base = pull.base.split('/').map(encodeURIComponent).join('/');
  const raw = await gh.request<unknown>(
    'GET',
    `repos/${repo}/compare/${base}...${pull.head}?per_page=1`,
  );
  return comparison.parse(raw).merge_base_commit.sha;
}

/** What the PR moved in each lock file it changes, in the order GitHub lists them. */
export async function lockfileDiffs(
  gh: GitHub,
  repo: string,
  pull: Pick<Pull, 'baseRef' | 'headSha'>,
  files: readonly PullFile[],
): Promise<LockfileDiff[]> {
  const changed = files.filter((file) => isLockfile(file.path));
  if (changed.length === 0) return [];
  const base = await mergeBase(gh, repo, { base: pull.baseRef, head: pull.headSha });
  const refs = { base, head: pull.headSha };
  return Promise.all(
    changed.map((file, index) =>
      index < MAX_LOCKFILES
        ? diffOf(gh, repo, file, refs)
        : Promise.resolve({
            path: file.path,
            notRead: `the PR changes more than ${MAX_LOCKFILES} lock files`,
          }),
    ),
  );
}

const versions = (list: readonly string[]): string => list.join(', ');

function movedLines(packages: Packages): string[] {
  return [
    ...packages.added.map((p) => `added ${p.name} ${versions(p.to)}`),
    ...packages.removed.map((p) => `removed ${p.name} ${versions(p.from)}`),
    ...packages.changed.map((p) => `changed ${p.name} ${versions(p.from)} → ${versions(p.to)}`),
  ];
}

/** A lock file's result, a line per package moved. */
export function lockfileLines(diff: LockfileDiff): string[] {
  if ('notRead' in diff) return [`not read: ${diff.notRead}`];
  const lines = movedLines(diff.packages);
  return lines.length === 0 ? ['no package added, removed or changed'] : lines;
}
