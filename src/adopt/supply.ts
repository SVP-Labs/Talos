import { posix } from 'node:path';
import { Document, isMap, isScalar, parseDocument } from 'yaml';
import { isFixture } from './dependabot.js';
import type { Draft } from './draft.js';
import { npmLock, npmLockStep } from './tool-pins.js';
import type { Component } from '../core/check.js';
import { repoFacts } from '../repo/facts.js';

/**
 * pnpm's own supply-chain settings in each `pnpm-workspace.yaml` beside a pnpm lockfile (or where
 * one will be): releases at least a day old, no git or tarball dependency of a dependency, and
 * no release with less provenance than the ones before it. npm and Yarn have no such settings;
 * Talos checks their lockfiles against the registry instead.
 */

/**
 * The patch earlier releases of Talos wrote for Stryker's Vitest runner 10.0.0, and where. The
 * runner Talos pins selects tests under Vitest 5 itself, and pnpm refuses to install while a
 * patch names a version nothing installs, so adoption takes both out again.
 */
const STALE_PATCH_KEY = '@stryker-mutator/vitest-runner@10.0.0';
const STALE_PATCH = 'patches/@stryker-mutator__vitest-runner@10.0.0.patch';

const GUARDS_NOTE = [
  ' Supply-chain guards: a release waits a day before it can be installed, no dependency of a',
  ' dependency comes from git or a tarball URL, and a release with less provenance than the',
  " ones before it stops the install. A day, not Semgrep's week: hijacked releases are mostly",
  ' pulled within hours, and a week would hold back security fixes as long.',
].join('\n');

function addPair(doc: Document, key: string, value: unknown, note?: string): void {
  if (!isMap(doc.contents)) return;
  const keyNode = doc.createNode(key);
  if (note !== undefined) {
    keyNode.commentBefore = note;
    keyNode.spaceBefore = doc.contents.items.length > 0;
  }
  doc.contents.items.push(doc.createPair(keyNode, value));
}

/** Sets the three guards that don't hold yet; `true` when something changed. */
function guard(doc: Document): boolean {
  const age = Number(doc.get('minimumReleaseAge'));
  const wrong = {
    minimumReleaseAge: Number.isNaN(age) || age < 1440,
    blockExoticSubdeps: doc.get('blockExoticSubdeps') !== true,
    trustPolicy: doc.get('trustPolicy') !== 'no-downgrade',
  };
  const values = {
    minimumReleaseAge: 1440,
    blockExoticSubdeps: true,
    trustPolicy: 'no-downgrade',
  };
  let note: string | undefined = Object.keys(wrong).every((key) => !doc.has(key))
    ? GUARDS_NOTE
    : undefined;
  for (const key of ['minimumReleaseAge', 'blockExoticSubdeps', 'trustPolicy'] as const) {
    if (!wrong[key]) continue;
    if (doc.has(key)) doc.set(key, values[key]);
    else addPair(doc, key, values[key], note);
    note = undefined;
  }
  return Object.values(wrong).some(Boolean);
}

/** Takes out the stale runner patch's entry, and the key when nothing else is patched. */
function retire(doc: Document): boolean {
  const patched = doc.get('patchedDependencies', true);
  if (!isMap(patched) || patched.get(STALE_PATCH_KEY) !== STALE_PATCH) return false;
  patched.delete(STALE_PATCH_KEY);
  if (patched.items.length === 0) doc.delete('patchedDependencies');
  return true;
}

/**
 * The workspace file's new text, or `undefined` when it is right already or can't be read as a
 * mapping. A project's own keys and comments stay.
 */
export function pnpmWorkspace(text: string | undefined): string | undefined {
  const parsed = parseDocument(text ?? '');
  if (parsed.errors.length > 0) return undefined;
  const empty =
    parsed.contents === null || (isScalar(parsed.contents) && parsed.contents.value === null);
  const doc: Document = empty ? new Document({}) : parsed;
  if (empty) doc.commentBefore = parsed.commentBefore ?? parsed.comment;
  if (!isMap(doc.contents)) return undefined;
  const guarded = guard(doc);
  const retired = retire(doc);
  return guarded || retired ? doc.toString({ lineWidth: 0, singleQuote: true }) : undefined;
}

/** Whether the workspace file still patches the runner with the stale patch. */
function pointsAtStalePatch(text: string | undefined): boolean {
  if (text === undefined) return false;
  return parseDocument(text).getIn(['patchedDependencies', STALE_PATCH_KEY]) === STALE_PATCH;
}

/** Where each TypeScript component's pnpm settings live: beside its pnpm lockfile, or will. */
function pnpmDirs(
  draft: Draft,
  components: readonly Component[],
  exclude: readonly string[],
): Set<string> {
  const files = repoFacts(draft.files(), exclude).files.filter((file) => !isFixture(file));
  const dirs = new Set(
    files.filter((f) => posix.basename(f) === 'pnpm-lock.yaml').map((f) => posix.dirname(f)),
  );
  for (const component of components.filter((c) => c.lang === 'ts')) {
    const lock = npmLock(component.root, files);
    if (lock !== undefined && lock.lock !== 'pnpm-lock.yaml') continue;
    dirs.add(lock?.dir ?? component.root);
  }
  return dirs;
}

/** One workspace file's guards, without the stale runner patch, which goes from beside it too. */
function guardDir(draft: Draft, dir: string): void {
  const path = posix.join(dir, 'pnpm-workspace.yaml');
  const text = draft.read(path);
  const next = pnpmWorkspace(text);
  if (next === undefined) {
    if (text !== undefined && parseDocument(text).errors.length > 0) {
      draft.next(
        `in ${dir}: pnpm-workspace.yaml is not YAML Talos can read; set its guards by hand`,
      );
    }
  } else {
    draft.write(path, next, 'supply-chain');
    // pnpm records its patches in the lockfile, so a frozen install fails until it is refreshed.
    if (pointsAtStalePatch(text)) draft.next(npmLockStep(dir, draft.files()));
  }
  const patchPath = posix.join(dir, STALE_PATCH);
  if (draft.has(patchPath) && !pointsAtStalePatch(draft.read(path))) {
    draft.remove(patchPath, 'migrated');
  }
}

/** pnpm's guards beside each TypeScript component's lockfile. */
export function supplyChain(
  draft: Draft,
  components: readonly Component[],
  exclude: readonly string[],
): void {
  for (const dir of pnpmDirs(draft, components, exclude)) guardDir(draft, dir);
}
