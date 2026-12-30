import { posix } from 'node:path';
import { z } from 'zod';
import { cutAtLine, fence, isLockfile } from './prompt.js';
import type { Pull, PullFile } from './types.js';
import { LOCKFILE_NAMES, type Locked, parseLockfile } from '../checks/supply/lockfiles/index.js';
import { type GitHub, GitHubError } from '../github/api.js';
import { type CheckRunFields, createCheckRun, listCheckRuns } from '../github/checks.js';
import { readFileAt } from '../github/contents.js';

/**
 * What a pull request moved in each lock file it changes, read through the API at the merge base
 * and the head: the PR's code is never checked out or run.
 */

const LOCKFILES_CHECK = 'talos/lockfiles';

/** Beyond this many changed lock files, the rest are named as not read. */
const MAX_LOCKFILES = 20;

/** The lines a `talos/lockfiles` summary shows, well within GitHub's 65,535 characters. */
const MAX_SUMMARY_TEXT = 60_000;

/** The packages requiring one that are named; the rest are counted. */
const MAX_DEPENDENTS = 10;

/**
 * A package whose locked versions the PR moved: the versions it dropped and the ones it added,
 * and for one added or changed, the packages at head requiring it, as `name version`.
 */
type Moved = {
  readonly name: string;
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly requiredBy: readonly string[];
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

/** Python's tools write a dependency's name as its requirement spells it, not normalised. */
function nameKey(ecosystem: Locked['ecosystem'], name: string): string {
  return ecosystem === 'pypi' ? name.toLowerCase().replaceAll(/[-_.]+/g, '-') : name;
}

/**
 * The packages requiring each name. A lock file records a dependency by name and range, so every
 * version of the name counts as required.
 */
function dependentsByName(head: readonly Locked[]): Map<string, Set<string>> {
  const dependents = new Map<string, Set<string>>();
  for (const entry of head) {
    for (const name of entry.requires ?? []) {
      const key = nameKey(entry.ecosystem, name);
      dependents.set(key, (dependents.get(key) ?? new Set()).add(`${entry.name} ${entry.version}`));
    }
  }
  return dependents;
}

function moveOf(
  name: string,
  had: ReadonlySet<string>,
  has: ReadonlySet<string>,
  dependents: ReadonlySet<string> | undefined,
): Moved {
  const from = [...had].filter((version) => !has.has(version));
  const to = [...has].filter((version) => !had.has(version));
  const requiredBy = to.length === 0 ? [] : [...(dependents ?? [])].toSorted(byName);
  return { name, from, to, requiredBy };
}

/** The packages added, removed and changed between a lock file's base and head. */
export function diffPackages(base: readonly Locked[], head: readonly Locked[]): Packages {
  const before = versionsByName(base);
  const after = versionsByName(head);
  const dependents = dependentsByName(head);
  const ecosystem = head[0]?.ecosystem ?? base[0]?.ecosystem ?? 'npm';
  const names = [...new Set([...before.keys(), ...after.keys()])].toSorted(byName);
  const moves = names.map((name) =>
    moveOf(
      name,
      before.get(name) ?? new Set(),
      after.get(name) ?? new Set(),
      dependents.get(nameKey(ecosystem, name)),
    ),
  );
  return {
    added: moves.filter((move) => move.from.length === 0 && move.to.length > 0),
    removed: moves.filter((move) => move.from.length > 0 && move.to.length === 0),
    changed: moves.filter((move) => move.from.length > 0 && move.to.length > 0),
  };
}

const versions = (list: readonly string[]): string => list.join(', ');

/** A version's numbers, and the release line a patch or minor move stays on. */
type Release = { readonly numbers: readonly number[]; readonly line: string };

const RELEASE = /^v?(\d+(?:\.\d+)*)/;

/** Below 1.0.0 a minor move may break, so the line is the minor there. */
function releaseOf(version: string): Release | undefined {
  const digits = RELEASE.exec(version)?.[1];
  if (digits === undefined) return undefined;
  const numbers = digits.split('.').map(Number);
  const [major = 0, minor = 0] = numbers;
  return { numbers, line: major === 0 ? `0.${minor}` : String(major) };
}

function notLower(to: readonly number[], from: readonly number[]): boolean {
  for (let index = 0; index < Math.max(to.length, from.length); index += 1) {
    const [a = 0, b = 0] = [to[index], from[index]];
    if (a !== b) return a > b;
  }
  return true;
}

/** Each version added replaces a version on its release line that is not newer than it. */
function isPatchOrMinor(move: Moved): boolean {
  return move.to.every((version) => {
    const to = releaseOf(version);
    if (to === undefined) return false;
    return move.from.some((old) => {
      const from = releaseOf(old);
      return from?.line === to.line && notLower(to.numbers, from.numbers);
    });
  });
}

/**
 * The packages added that a bump requires at head, directly or through another one added: the
 * packages changed in place by a patch or minor move are the bumps.
 */
function pulledIn(packages: Packages): Set<string> {
  const at = new Set(
    packages.changed.filter(isPatchOrMinor).flatMap((p) => p.to.map((v) => `${p.name} ${v}`)),
  );
  const pulled = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const added of packages.added) {
      if (pulled.has(added.name) || !added.requiredBy.some((entry) => at.has(entry))) continue;
      pulled.add(added.name);
      for (const version of added.to) at.add(`${added.name} ${version}`);
      grew = true;
    }
  }
  return pulled;
}

/** What a dependency bump's lock files show, for landing it without the owner. */
export type BumpCheck = {
  /** The lock files Talos read, and those it named as not read. */
  readonly read: number;
  readonly notRead: readonly string[];
  /** How many packages moved by a patch or minor version. */
  readonly bumped: number;
  /** Every other move, one short phrase each. */
  readonly beyond: readonly string[];
};

function beyondIn(packages: Packages): string[] {
  const pulled = pulledIn(packages);
  return [
    ...packages.changed
      .filter((p) => !isPatchOrMinor(p))
      .map((p) => `${p.name} ${versions(p.from)} → ${versions(p.to)} is not a patch or minor move`),
    ...packages.added
      .filter((p) => !pulled.has(p.name))
      .map((p) => `${p.name} ${versions(p.to)} is added and no bump requires it`),
    ...packages.removed.map((p) => `${p.name} ${versions(p.from)} is removed`),
  ];
}

/** Reads the lock file results of a dependency bump. */
export function bumpCheck(diffs: readonly LockfileDiff[]): BumpCheck {
  const read = diffs.flatMap((diff) => ('packages' in diff ? [diff.packages] : []));
  return {
    read: read.length,
    notRead: diffs.flatMap((diff) => ('notRead' in diff ? [diff.path] : [])),
    bumped: read.reduce((sum, p) => sum + p.changed.filter(isPatchOrMinor).length, 0),
    beyond: read.flatMap(beyondIn),
  };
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

/**
 * Where the PR's diff starts: the merge base of its base branch and its head. The first page of a
 * comparison lists up to 300 changed files with their patches; any later page leaves the files
 * out and still names the merge base, so this asks for the second page of one commit each.
 */
async function mergeBase(gh: GitHub, repo: string, pull: Refs): Promise<string> {
  const base = pull.base.split('/').map(encodeURIComponent).join('/');
  const raw = await gh.request<unknown>(
    'GET',
    `repos/${repo}/compare/${base}...${pull.head}?per_page=1&page=2`,
  );
  return comparison.parse(raw).merge_base_commit.sha;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** GitHub lists at most 3,000 of a PR's files: a lock file among the rest can't be found. */
function unlisted(pull: Pick<Pull, 'changedFiles'>, files: readonly PullFile[]): LockfileDiff[] {
  const missing = pull.changedFiles - files.length;
  if (missing <= 0) return [];
  const path = `(${count(missing, 'changed file')} GitHub did not list)`;
  return [{ path, notRead: 'a lock file among them could not be found' }];
}

/**
 * What the PR moved in each lock file it changes, in the order GitHub lists them. Without the
 * merge base nothing can be compared, so every lock file is named as not read.
 */
export async function lockfileDiffs(
  gh: GitHub,
  repo: string,
  pull: Pick<Pull, 'baseRef' | 'headSha' | 'changedFiles'>,
  files: readonly PullFile[],
): Promise<LockfileDiff[]> {
  const changed = files.filter((file) => isLockfile(file.path));
  const beyond = unlisted(pull, files);
  if (changed.length === 0) return beyond;
  let base: string;
  try {
    base = await mergeBase(gh, repo, { base: pull.baseRef, head: pull.headSha });
  } catch {
    const notRead = 'GitHub did not report the merge base to read it at';
    return [...changed.map((file) => ({ path: file.path, notRead })), ...beyond];
  }
  const refs = { base, head: pull.headSha };
  const diffs = await Promise.all(
    changed.map((file, index) =>
      index < MAX_LOCKFILES
        ? diffOf(gh, repo, file, refs)
        : Promise.resolve({
            path: file.path,
            notRead: `the PR changes more than ${MAX_LOCKFILES} lock files`,
          }),
    ),
  );
  return [...diffs, ...beyond];
}

function requiredBy(moved: Moved): string {
  const { requiredBy: all } = moved;
  if (all.length === 0) return 'required by no other locked package';
  const more = all.length > MAX_DEPENDENTS ? [`${all.length - MAX_DEPENDENTS} more`] : [];
  return `required by ${[...all.slice(0, MAX_DEPENDENTS), ...more].join(', ')}`;
}

function movedLines(packages: Packages): string[] {
  return [
    ...packages.added.map((p) => `added ${p.name} ${versions(p.to)} (${requiredBy(p)})`),
    ...packages.removed.map((p) => `removed ${p.name} ${versions(p.from)}`),
    ...packages.changed.map(
      (p) => `changed ${p.name} ${versions(p.from)} → ${versions(p.to)} (${requiredBy(p)})`,
    ),
  ];
}

/** A lock file's result, a line per package moved. */
export function lockfileLines(diff: LockfileDiff): string[] {
  if ('notRead' in diff) return [`not read: ${diff.notRead}`];
  const lines = movedLines(diff.packages);
  return lines.length === 0 ? ['no package added, removed or changed'] : lines;
}

function title(diffs: readonly LockfileDiff[]): string {
  const read = diffs.flatMap((diff) => ('packages' in diff ? [diff.packages] : []));
  const total = (key: keyof Packages) => read.reduce((sum, p) => sum + p[key].length, 0);
  const notRead = diffs.length - read.length;
  const moved = `${total('added')} added, ${total('removed')} removed, ${total('changed')} changed`;
  const missing = notRead === 0 ? '' : `; ${notRead} not read`;
  return `${count(diffs.length, 'lock file')}: ${moved}${missing}`;
}

const SUMMARY_CUT = `(cut: this run shows at most ${MAX_SUMMARY_TEXT} characters of packages)`;

/** `talos/lockfiles`: neutral whatever moved, since it informs and never blocks. */
function lockfilesFields(diffs: readonly LockfileDiff[]): CheckRunFields {
  const text = diffs
    .flatMap((diff) => [diff.path, ...lockfileLines(diff).map((line) => `  ${line}`)])
    .join('\n');
  return {
    conclusion: 'neutral',
    output: {
      title: title(diffs),
      summary: [
        'The packages each lock file this PR changes adds, removes and changes, read through the',
        'API at the merge base and the head. A lock file named as not read was not compared.',
        '',
        fence(cutAtLine(text, MAX_SUMMARY_TEXT, SUMMARY_CUT), 'text'),
      ].join('\n'),
    },
  };
}

/**
 * Publishes `talos/lockfiles` on the head when the PR changes a lock file, once per head: a later
 * event on the same head reads the same files.
 */
export async function publishLockfiles(
  gh: GitHub,
  repo: string,
  app: string,
  head: { readonly sha: string; readonly diffs: readonly LockfileDiff[] },
): Promise<void> {
  if (head.diffs.length === 0) return;
  const runs = await listCheckRuns(gh, repo, head.sha, { name: LOCKFILES_CHECK, app });
  if (runs.length > 0) return;
  const fields = lockfilesFields(head.diffs);
  await createCheckRun(gh, repo, { name: LOCKFILES_CHECK, headSha: head.sha, ...fields });
}
