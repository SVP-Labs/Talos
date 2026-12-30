import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { decisionInput, type ReviewFacts, ticketIssue } from './assemble.js';
import { codeOwnersAt } from './codeowners.js';
import { decide, type DecisionState } from './conditions.js';
import {
  closingIssues,
  getPull,
  listIssueEvents,
  listPullCommits,
  listPullFiles,
  listLookRuns,
  listReviews,
  LOOK_RUN,
  repoProperties,
} from './github.js';
import { extensionFiles } from './guard.js';
import { type LockfileDiff, lockfileDiffs, publishLockfiles } from './lockfiles.js';
import { claudeCodeModel } from './model.js';
import {
  CHECK_NAME,
  checkFields,
  errorFields,
  reviewerOutcome,
  unadoptedFields,
} from './report.js';
import { type ReviewerDeps, type ReviewerRun, runReviewer, type SecondLook } from './reviewer.js';
import type { ListedReview, Pull } from './types.js';
import { CONFIG_FILE, ConfigError } from '../config/load.js';
import type { TalosConfig } from '../config/schema.js';
import { PACKS } from '../core/registry.js';
import { exec } from '../exec/exec.js';
import { type GitHub, GitHubError } from '../github/api.js';
import {
  type CheckRun,
  type CheckRunFields,
  createCheckRun,
  listCheckRuns,
  updateCheckRun,
} from '../github/checks.js';
import { DEPENDABOT, type Identities, sameLogin } from '../github/identities.js';
import type { JobContext, JobOutcome } from '../jobs/context.js';
import { fileAt, getIssue } from '../ticket/github.js';
import { isTrusted } from '../ticket/trust.js';
import { assetsDir } from '../version/self.js';

export type ReviewDeps = ReviewerDeps & {
  /** The tool-config extension files the packs declare, for the guard list. */
  readonly extensions: readonly string[];
};

/** Where the event points: a PR, and for a merge group the group's own commits. */
type Target = {
  readonly pr: number;
  /** The head the payload names, so a check still reports when reading the PR fails. */
  readonly sha: string;
  readonly group: { readonly headSha: string; readonly baseSha: string } | undefined;
};

export type Routed = { readonly target: Target } | { readonly skip: string };

const NOT_ADOPTED = `${CONFIG_FILE} is not on the base branch: the repository is not adopted`;
const ADOPTION = `${CONFIG_FILE} is not on the base branch: this adoption PR needs the owner's merge`;

const REVIEWED_ACTIONS: ReadonlySet<string> = new Set([
  'opened',
  'synchronize',
  'reopened',
  'ready_for_review',
  'edited',
]);

const pullRef = z.object({
  number: z.number().int().positive(),
  head: z.object({ sha: z.string().min(1) }),
});

const pullEvent = z.object({ action: z.string(), pull_request: pullRef });

const reviewEvent = z.object({
  action: z.string(),
  review: z.object({
    user: z.object({ login: z.string() }).nullable().optional(),
    author_association: z.string().optional(),
  }),
  pull_request: pullRef,
});

const groupEvent = z.object({
  action: z.string(),
  merge_group: z.object({ head_sha: z.string(), head_ref: z.string(), base_sha: z.string() }),
});

/** The PR a merge queue's branch is for: `gh-readonly-queue/<base>/pr-<N>-<sha>`. */
export function pullOfQueueRef(ref: string): number | undefined {
  const match = /(?:^|\/)gh-readonly-queue\/.+\/pr-([1-9]\d*)-[0-9a-f]{40}$/.exec(ref);
  return match === null ? undefined : Number(match[1]);
}

function routeGroup(payload: unknown): Routed {
  const parsed = groupEvent.safeParse(payload);
  if (!parsed.success) return { skip: 'unreadable merge_group payload' };
  const group = parsed.data.merge_group;
  if (parsed.data.action !== 'checks_requested') {
    return { skip: `merge_group ${parsed.data.action}` };
  }
  const pr = pullOfQueueRef(group.head_ref);
  if (pr === undefined) return { skip: 'the merge group names no PR' };
  return {
    target: {
      pr,
      sha: group.head_sha,
      group: { headSha: group.head_sha, baseSha: group.base_sha },
    },
  };
}

/**
 * The PR an event asks `talos/review` about. Reviews by strangers end here, whatever the
 * dispatcher did, and so do the reviewer's own, which would only start it again.
 */
export function routeEvent(event: string, payload: unknown, who: Identities): Routed {
  if (event === 'merge_group') return routeGroup(payload);
  if (event === 'pull_request_target') {
    const parsed = pullEvent.safeParse(payload);
    if (!parsed.success) return { skip: 'unreadable pull_request_target payload' };
    const { action, pull_request: pull } = parsed.data;
    if (!REVIEWED_ACTIONS.has(action)) return { skip: `pull_request_target ${action}` };
    return { target: { pr: pull.number, sha: pull.head.sha, group: undefined } };
  }
  if (event === 'pull_request_review') {
    const parsed = reviewEvent.safeParse(payload);
    if (!parsed.success) return { skip: 'unreadable pull_request_review payload' };
    const { review, pull_request: pull } = parsed.data;
    const login = review.user?.login;
    if (sameLogin(login, who.reviewer)) return { skip: "the reviewer's own review" };
    if (!isTrusted({ login, association: review.author_association }, who)) {
      return { skip: 'review author not trusted' };
    }
    return { target: { pr: pull.number, sha: pull.head.sha, group: undefined } };
  }
  return { skip: `no review on ${event}` };
}

/**
 * The base branch has no `talos.yml`: Talos's adoption has not landed in the repository.
 * `adoption` says the PR's head adds one, so the PR is the one that adopts Talos.
 */
class NotAdopted extends Error {
  override readonly name = 'NotAdopted';
  readonly base: string;
  readonly adoption: boolean;

  constructor(base: string, adoption: boolean) {
    super(`${CONFIG_FILE} is not on ${base}: the repository is not adopted`);
    this.base = base;
    this.adoption = adoption;
  }
}

/**
 * `talos.yml` where the review reads it. When it can't be read there and the base has none
 * either, the repository is not adopted yet, which is no fault of the PR.
 */
async function configFor(
  gh: GitHub,
  ctx: JobContext,
  target: Target,
  pull: Pull,
): Promise<TalosConfig> {
  try {
    return await ctx.config(target.group?.headSha ?? pull.baseRef);
  } catch (error) {
    const base = target.group?.baseSha ?? pull.baseRef;
    if ((await fileAt(gh, ctx.repo, CONFIG_FILE, base)) !== undefined) throw error;
    const adds =
      target.group === undefined &&
      (await fileAt(gh, ctx.repo, CONFIG_FILE, pull.headSha)) !== undefined;
    throw new NotAdopted(pull.baseRef, adds);
  }
}

async function gather(
  gh: GitHub,
  ctx: JobContext,
  target: Target,
  deps: ReviewDeps,
): Promise<ReviewFacts & { readonly reviews: readonly ListedReview[] }> {
  const { repo } = ctx;
  const pull = await getPull(gh, repo, target.pr);
  const [config, files, reviews, commits, pullEvents, closing, properties, owners] =
    await Promise.all([
      configFor(gh, ctx, target, pull),
      listPullFiles(gh, repo, pull.number),
      listReviews(gh, repo, pull.number),
      listPullCommits(gh, repo, pull.number),
      listIssueEvents(gh, repo, pull.number),
      closingIssues(gh, repo, pull.number),
      repoProperties(gh, repo),
      codeOwnersAt(gh, repo, target.group?.baseSha ?? pull.baseRef),
    ]);
  const ticket = ticketIssue(closing, repo);
  const issue = ticket === undefined ? undefined : await getIssue(gh, repo, ticket.number);
  const issueEvents = issue === undefined ? [] : await listIssueEvents(gh, repo, issue.number);
  return {
    repo,
    who: ctx.who,
    config,
    agentsOn: properties.agentsOn,
    onChannel: properties.onChannel,
    pull,
    files,
    reviews,
    commits,
    pullEvents,
    closing,
    issue,
    issueEvents,
    owners,
    extensions: deps.extensions,
  };
}

/** What failed, in words safe to publish: never a response body or repository content. */
function safeDetail(error: unknown): string {
  if (error instanceof GitHubError) return `GitHub refused a request: ${error.message}`;
  if (error instanceof ConfigError) return 'talos.yml is invalid';
  if (error instanceof z.ZodError) return 'a response from GitHub had an unexpected shape';
  return error instanceof Error
    ? `${error.name} while reading the PR`
    : 'an error while reading the PR';
}

/** The reviewer's `talos/review` run still in progress on a commit, when there is one. */
async function openRun(
  gh: GitHub,
  ctx: JobContext,
  headSha: string,
): Promise<CheckRun | undefined> {
  const runs = await listCheckRuns(gh, ctx.repo, headSha, {
    name: CHECK_NAME,
    app: ctx.who.reviewer,
  });
  return runs.find((run) => run.status !== 'completed');
}

/**
 * Publishes `talos/review` on a commit: into the reviewer's run still in progress there, so a
 * commit never keeps a waiting run behind a newer one, or as a new run where none is.
 */
async function publish(
  gh: GitHub,
  ctx: JobContext,
  headSha: string,
  fields: CheckRunFields,
): Promise<void> {
  const open = await openRun(gh, ctx, headSha);
  if (open === undefined) {
    await createCheckRun(gh, ctx.repo, { name: CHECK_NAME, headSha, ...fields });
  } else {
    await updateCheckRun(gh, ctx.repo, open.id, fields);
  }
}

const LOOKING: CheckRunFields = {
  status: 'in_progress',
  externalId: LOOK_RUN,
  output: {
    title: 'The reviewer looks at the head again',
    summary: 'Its findings on this head got replies: it reviews the head again with them.',
  },
};

const REPLACED: CheckRunFields = {
  conclusion: 'skipped',
  output: {
    title: 'Replaced by a newer talos/review run',
    summary: 'The reviewer opened a new run on this head to look at it again.',
  },
};

/**
 * Opens a new run for a second look, never reusing one: GitHub keeps a run's first `started_at`,
 * and the look's own start is when it reads the replies. A run still in progress on the head is
 * completed first, so the head keeps no waiting run behind the new one.
 */
async function openLook(gh: GitHub, ctx: JobContext, headSha: string): Promise<void> {
  const open = await openRun(gh, ctx, headSha);
  if (open !== undefined) await updateCheckRun(gh, ctx.repo, open.id, REPLACED);
  await createCheckRun(gh, ctx.repo, { name: CHECK_NAME, headSha, ...LOOKING });
}

/** The reviewer's `talos/review` runs on the head, for a second look there. */
function secondLook(gh: GitHub, ctx: JobContext, headSha: string): SecondLook {
  return {
    looks: () => listLookRuns(gh, ctx.repo, headSha, { name: CHECK_NAME, app: ctx.who.reviewer }),
    begin: () => openLook(gh, ctx, headSha),
  };
}

type Lockfiles = { readonly diffs: readonly LockfileDiff[]; readonly outcomes: JobOutcome[] };

const NO_LOCKFILES: Lockfiles = { diffs: [], outcomes: [] };

/**
 * What each lock file the PR changes moved, published as `talos/lockfiles` on a PR. That run only
 * informs, so a failure here is reported as a job of its own and never keeps `talos/review` from
 * being decided; the reviewer then sees the lock files it could not read named as such, and a
 * Dependabot bump without them waits for the owner.
 */
async function lockfilesOf(
  gh: GitHub,
  ctx: JobContext,
  facts: ReviewFacts,
  publish: boolean,
): Promise<Lockfiles> {
  let diffs: readonly LockfileDiff[] = [];
  try {
    diffs = await lockfileDiffs(gh, ctx.repo, facts.pull, facts.files);
    if (publish) {
      await publishLockfiles(gh, ctx.repo, ctx.who.reviewer, { sha: facts.pull.headSha, diffs });
    }
    return { diffs, outcomes: [] };
  } catch (error) {
    const what = publish ? 'talos/lockfiles not published' : 'lock files not read';
    const detail = `${what}: ${safeDetail(error)}`;
    return { diffs, outcomes: [{ job: 'lockfiles', result: 'failed', detail }] };
  }
}

/**
 * On a PR every lock file is read and published. In the merge queue they are read again only for
 * a Dependabot PR, whose landing without the owner depends on them, and published nowhere.
 */
function lockfilesFor(
  gh: GitHub,
  ctx: JobContext,
  target: Target,
  facts: ReviewFacts,
): Promise<Lockfiles> {
  if (target.group === undefined) return lockfilesOf(gh, ctx, facts, true);
  if (sameLogin(facts.pull.author, DEPENDABOT)) return lockfilesOf(gh, ctx, facts, false);
  return Promise.resolve(NO_LOCKFILES);
}

async function decideAndPublish(
  gh: GitHub,
  ctx: JobContext,
  target: Target,
  deps: ReviewDeps,
): Promise<JobOutcome[]> {
  const facts = await gather(gh, ctx, target, deps);
  if (facts.pull.state !== 'open') {
    return [{ job: 'review', result: 'skipped', detail: 'the PR is closed' }];
  }
  const lockfiles = await lockfilesFor(gh, ctx, target, facts);
  const run: ReviewerRun | undefined =
    target.group === undefined
      ? await runReviewer(
          gh,
          { ...facts, lockfiles: lockfiles.diffs },
          deps,
          secondLook(gh, ctx, facts.pull.headSha),
        )
      : undefined;
  const decision = decide(decisionInput(facts, run, lockfiles.diffs));
  const state: DecisionState =
    target.group !== undefined && decision.state === 'wait' ? 'fail' : decision.state;
  const headSha = target.group?.headSha ?? facts.pull.headSha;
  await publish(gh, ctx, headSha, checkFields(decision, state, run));
  const where = target.group === undefined ? `#${target.pr}` : `#${target.pr} in the merge queue`;
  return [
    ...lockfiles.outcomes,
    ...(run === undefined ? [] : [reviewerOutcome(run)]),
    { job: 'review', result: 'done', detail: `${CHECK_NAME} ${state} on ${where}` },
  ];
}

/** `reviewJob` with its model, prompts and guard list of the caller's choosing (tests). */
export async function reviewJobWith(ctx: JobContext, deps: ReviewDeps): Promise<JobOutcome[]> {
  if (ctx.phase !== 'act') {
    return [{ job: 'review', result: 'skipped', detail: 'runs in the act phase' }];
  }
  const gh = ctx.gh;
  if (gh === undefined) return [{ job: 'review', result: 'failed', detail: 'no reviewer token' }];
  const routed = routeEvent(ctx.event, ctx.payload, ctx.who);
  if ('skip' in routed) return [{ job: 'review', result: 'skipped', detail: routed.skip }];
  const { target } = routed;
  try {
    return await decideAndPublish(gh, ctx, target, deps);
  } catch (error) {
    if (error instanceof NotAdopted) {
      await publish(gh, ctx, target.sha, unadoptedFields(error.base, error.adoption));
      const detail = error.adoption ? ADOPTION : NOT_ADOPTED;
      return [{ job: 'review', result: 'skipped', detail }];
    }
    const detail = safeDetail(error);
    await publish(gh, ctx, target.sha, errorFields(detail)).catch(() => undefined);
    throw error;
  }
}

async function readText(url: URL, fallback: string): Promise<string> {
  try {
    return await readFile(url, 'utf8');
  } catch {
    return fallback;
  }
}

export function defaultReviewDeps(env: Readonly<Record<string, string | undefined>>): ReviewDeps {
  return {
    model: claudeCodeModel({ exec, env }),
    extensions: extensionFiles(PACKS),
    rubric: () => readFile(new URL('prompts/review.md', assetsDir()), 'utf8'),
    engineering: () =>
      readText(
        new URL('../../ENGINEERING.md', import.meta.url),
        '(ENGINEERING.md is not available.)',
      ),
  };
}

/**
 * `talos/review` for the event in `ctx`: the reviewer's AI review where agents are on, the
 * owner's approval, the debt-and-chore conditions or the Dependabot ones, published as a check
 * run on the PR's head or the merge group's head.
 */
export function reviewJob(ctx: JobContext): Promise<JobOutcome[]> {
  return reviewJobWith(ctx, defaultReviewDeps(ctx.env));
}
