import type { ReviewerState } from './conditions.js';
import { listReviewComments, type LookRun, type ReviewComment, submitReview } from './github.js';
import { defused, type Finding, parseHeader, reviewBody, type Verdict } from './header.js';
import { fileChange } from './integrity.js';
import { type LockfileDiff, lockfileLines } from './lockfiles.js';
import type { ModelResult, ReviewModel } from './model.js';
import {
  type Answered,
  buildPrompt,
  LIMITS,
  oversize,
  type PromptInput,
  readable,
} from './prompt.js';
import type { ListedReview, Pull, PullFile, Review, ThreadComment } from './types.js';
import { type GitHub, GitHubError } from '../github/api.js';
import { readFileAt } from '../github/contents.js';
import { DEPENDABOT, type Identities, sameLogin } from '../github/identities.js';
import { addLabels } from '../ticket/github.js';
import { clip } from '../ticket/payload.js';
import type { Issue } from '../ticket/schemas.js';
import { isTrusted } from '../ticket/trust.js';

/**
 * The reviewer's AI review, where agents are on: once per head commit, and once more on the same
 * head when its findings there get a reply; at most five rounds of REQUEST_CHANGES on a PR, and a
 * sixth would-be request labels the work `needs-human` instead.
 */

const NEEDS_HUMAN = 'needs-human';

/** How many rounds of changes the reviewer may request before a person takes over. */
const MAX_ROUNDS = 5;

const COMMENT_MAX = 4000;
const FETCHED_FILES = 30;

export type ReviewerRun =
  | { readonly kind: 'reviewed'; readonly review: Review }
  /** A sixth request, not submitted: the would-be review's body, when there was one. */
  | { readonly kind: 'needs-human'; readonly body?: string }
  | { readonly kind: 'no-verdict'; readonly reason: string }
  | { readonly kind: 'skipped'; readonly reason: string };

export type ReviewerFacts = {
  readonly repo: string;
  readonly who: Identities;
  readonly agentsOn: boolean;
  readonly pull: Pull;
  readonly files: readonly PullFile[];
  readonly reviews: readonly ListedReview[];
  /** The one issue the PR closes in this repository, when it closes exactly one. */
  readonly issue: Issue | undefined;
  /** What the PR moved in each lock file it changes. */
  readonly lockfiles: readonly LockfileDiff[];
};

export type ReviewerDeps = {
  readonly model: ReviewModel;
  rubric(): Promise<string>;
  engineering(): Promise<string>;
};

/** What a second look at a head needs from `talos/review`'s check runs there. */
export type SecondLook = {
  /** The runs earlier second looks opened on the head. */
  looks(): Promise<readonly LookRun[]>;
  /** Opens a new run on the head, marked as a second look's, before the look reads replies. */
  begin(): Promise<void>;
};

function byReviewer<R extends Review>(reviews: readonly R[], reviewer: string): R[] {
  return reviews.filter((r) => sameLogin(r.author, reviewer) && r.state !== 'PENDING');
}

/** The reviewer's latest review of the head commit. */
export function reviewOfHead<R extends Review>(
  reviews: readonly R[],
  reviewer: string,
  head: string,
): R | undefined {
  return byReviewer(reviews, reviewer)
    .filter((r) => r.commitId === head)
    .at(-1);
}

/** How many rounds of changes the reviewer has requested on the PR, dismissed ones included. */
export function requestedRounds(reviews: readonly Review[], reviewer: string): number {
  return byReviewer(reviews, reviewer).filter((r) => {
    const verdict = parseHeader(r.body)?.verdict;
    return verdict === undefined ? r.state === 'CHANGES_REQUESTED' : verdict === 'REQUEST_CHANGES';
  }).length;
}

/** Whether the work already waits for a person: its issue or the PR is labelled `needs-human`. */
export function waitsForPerson(facts: Pick<ReviewerFacts, 'pull' | 'issue'>): boolean {
  return (
    facts.pull.labels.includes(NEEDS_HUMAN) || (facts.issue?.labels.includes(NEEDS_HUMAN) ?? false)
  );
}

export type StateInput = {
  readonly agentsOn: boolean;
  readonly reviews: readonly Review[];
  readonly reviewer: string;
  readonly head: string;
  readonly run: ReviewerRun | undefined;
  readonly waitsForPerson: boolean;
};

/** A review's state, its round from its header (or counted, for a review without one). */
function stateOfReview(review: Review, requested: number): ReviewerState {
  const header = parseHeader(review.body);
  if (review.state === 'APPROVED') {
    return { kind: 'approved', round: header?.round ?? requested + 1 };
  }
  if (review.state === 'CHANGES_REQUESTED') {
    return { kind: 'changes', round: header?.round ?? requested, findings: header?.findings ?? 0 };
  }
  if (review.state === 'DISMISSED') {
    return { kind: 'waiting', reason: 'its review of the head was dismissed' };
  }
  return { kind: 'waiting', reason: 'it left no verdict on the head' };
}

/**
 * Where the reviewer stands on the head, from its reviews and this run's outcome. A run that
 * looked at a head it had reviewed before, and left no review, outranks that earlier review, and
 * so does a `needs-human` label over a request for changes.
 */
export function reviewerState(input: StateInput): ReviewerState {
  if (!input.agentsOn) return { kind: 'off' };
  const { run } = input;
  if (run?.kind === 'needs-human') return { kind: 'needs-human' };
  if (run?.kind === 'no-verdict') return { kind: 'no-verdict', reason: run.reason };
  const review = reviewOfHead(input.reviews, input.reviewer, input.head);
  if (review !== undefined) {
    const state = stateOfReview(review, requestedRounds(input.reviews, input.reviewer));
    return state.kind === 'changes' && input.waitsForPerson ? { kind: 'needs-human' } : state;
  }
  if (input.waitsForPerson) return { kind: 'needs-human' };
  if (run?.kind === 'skipped') return { kind: 'waiting', reason: run.reason };
  return { kind: 'waiting', reason: 'it has not reviewed the head yet' };
}

export type AnsweredFinding = {
  readonly finding: ThreadComment;
  readonly replies: readonly ThreadComment[];
};

const time = (at: string | undefined): number => Date.parse(at ?? '');

/**
 * When the reviewer last read the replies on the head, in milliseconds: the latest start of a run
 * a second look opened, or the latest of its reviews there that no such run was open for, since
 * a first review reads none. Runs that didn't look never count: they publish only once they end.
 */
export function lastLook(reviews: readonly Review[], looks: readonly LookRun[]): number {
  const during = (review: Review, look: LookRun) =>
    time(look.startedAt) <= time(review.submittedAt) &&
    time(review.submittedAt) <=
      (look.completedAt === undefined ? Infinity : time(look.completedAt));
  const reads = [
    ...looks.map((look) => time(look.startedAt)),
    ...reviews
      .filter((r) => !looks.some((look) => during(r, look)))
      .map((r) => time(r.submittedAt)),
  ];
  return Math.max(-Infinity, ...reads.filter((t) => !Number.isNaN(t)));
}

type ReplyInput = Pick<ReviewerFacts, 'pull' | 'who' | 'reviews'> & {
  readonly comments: readonly ThreadComment[];
  /** When the reviewer last looked at the head, as `lastLook` gives it. */
  readonly since: number;
};

/**
 * The reviewer's findings on the head, from any of its reviews there, with the replies the PR's
 * author or the owner posted since it last looked. GitHub's times have whole seconds, so a reply
 * in the second a look started counts: it gets a look rather than none.
 */
export function answeredFindings(input: ReplyInput): AnsweredFinding[] {
  const { pull, who, comments } = input;
  const ofHead = new Set(
    byReviewer(input.reviews, who.reviewer)
      .filter((r) => r.commitId === pull.headSha)
      .map((r) => r.id),
  );
  const findings = comments.filter(
    (c) =>
      c.reviewId !== undefined &&
      ofHead.has(c.reviewId) &&
      c.replyTo === undefined &&
      sameLogin(c.author, who.reviewer),
  );
  const answers = (c: ThreadComment) =>
    (sameLogin(c.author, pull.author) || sameLogin(c.author, who.owner)) &&
    time(c.createdAt) >= input.since;
  return findings.flatMap((finding) => {
    const replies = comments.filter((c) => c.replyTo === finding.id && answers(c));
    return replies.length === 0 ? [] : [{ finding, replies }];
  });
}

/**
 * Why the reviewer doesn't review now, or `undefined` when it should. `replied` says replies to
 * its findings wait for a look at a head it already reviewed.
 */
export function notToReview(facts: ReviewerFacts, replied = false): ReviewerRun | undefined {
  const { pull, who } = facts;
  if (!facts.agentsOn) return { kind: 'skipped', reason: 'agents are off here' };
  if (pull.state !== 'open') return { kind: 'skipped', reason: 'the PR is closed' };
  if (pull.draft) {
    return { kind: 'skipped', reason: 'the PR is a draft; the review starts when it is ready' };
  }
  if (!replied && reviewOfHead(facts.reviews, who.reviewer, pull.headSha) !== undefined) {
    return { kind: 'skipped', reason: 'it already reviewed the head' };
  }
  if (waitsForPerson(facts)) return { kind: 'needs-human' };
  const author = { login: pull.author, association: pull.association };
  if (pull.author !== DEPENDABOT && !isTrusted(author, who)) {
    return { kind: 'skipped', reason: "the PR's author is not a member or collaborator" };
  }
  return undefined;
}

/**
 * The replies a second look at the head answers. The comments are read only when the reviewer
 * would review and its latest review of the head requests changes, and read again once the look
 * has opened its run. A reply posted after that start is left for the next look, and a run that
 * doesn't look moves no look time, so a reply posted while it runs is left there too.
 */
async function dueReplies(
  gh: GitHub,
  facts: ReviewerFacts,
  look: SecondLook,
): Promise<AnsweredFinding[]> {
  const { reviews, who, pull } = facts;
  const review = reviewOfHead(reviews, who.reviewer, pull.headSha);
  if (review?.state !== 'CHANGES_REQUESTED' || notToReview(facts, true) !== undefined) return [];
  const ofHead = byReviewer(reviews, who.reviewer).filter((r) => r.commitId === pull.headSha);
  const since = lastLook(ofHead, await look.looks());
  const read = async () => {
    const comments = await listReviewComments(gh, facts.repo, pull.number);
    return answeredFindings({ ...facts, comments, since });
  };
  if ((await read()).length === 0) return [];
  await look.begin();
  return read();
}

/** The lines of the head each changed file's diff shows, where an inline comment can sit. */
export function diffLines(
  files: readonly PullFile[],
): Map<string, { start: number; end: number }[]> {
  const lines = new Map<string, { start: number; end: number }[]>();
  for (const file of files) {
    const change = file.status === 'removed' ? undefined : fileChange(file);
    if (file.patch !== undefined && change !== undefined) lines.set(file.path, [...change.added]);
  }
  return lines;
}

/** Findings that can be inline comments, on a line the diff shows; the rest stay in the body. */
export function inlineComments(
  findings: readonly Finding[],
  files: readonly PullFile[],
): ReviewComment[] {
  const lines = diffLines(files);
  return findings.flatMap((f) => {
    const { path, line } = f;
    if (path === undefined || line === undefined) return [];
    const ranges = lines.get(path) ?? [];
    return ranges.some((r) => r.start <= line && line <= r.end)
      ? [{ path, line, body: clip(defused(f.body), COMMENT_MAX) }]
      : [];
  });
}

type Judged = {
  readonly verdict: Verdict;
  readonly summary: string;
  readonly findings: readonly Finding[];
};

async function contentsAtHead(gh: GitHub, facts: ReviewerFacts): Promise<PromptInput['contents']> {
  const contents: { path: string; text: string }[] = [];
  let budget: number = LIMITS.contents;
  const candidates = readable(facts.files).filter((f) => f.status !== 'removed');
  for (const file of candidates.slice(0, FETCHED_FILES)) {
    const text = await readFileAt(gh, facts.repo, file.path, facts.pull.headSha);
    if (text === undefined || text.length > LIMITS.file || text.length > budget) continue;
    budget -= text.length;
    contents.push({ path: file.path, text });
  }
  return contents;
}

function answered(threads: readonly AnsweredFinding[]): Answered[] {
  return threads.map(({ finding, replies }) => ({
    path: finding.path,
    line: finding.line,
    finding: finding.body,
    replies: replies.map((r) => ({ author: r.author, body: r.body })),
  }));
}

async function askModel(
  gh: GitHub,
  facts: ReviewerFacts,
  deps: ReviewerDeps,
  replies: readonly AnsweredFinding[],
): Promise<ModelResult> {
  const [rubric, engineering, claudeMd, contents] = await Promise.all([
    deps.rubric(),
    deps.engineering(),
    readFileAt(gh, facts.repo, 'CLAUDE.md', facts.pull.baseRef),
    contentsAtHead(gh, facts),
  ]);
  const { issue } = facts;
  const prompt = buildPrompt({
    repo: facts.repo,
    pull: facts.pull,
    files: facts.files,
    issue:
      issue === undefined
        ? undefined
        : { number: issue.number, title: issue.title, body: issue.body },
    contents,
    lockfiles: facts.lockfiles.map((diff) => ({
      path: diff.path,
      text: lockfileLines(diff).join('\n'),
    })),
    answered: answered(replies),
    rubric,
    engineering,
    claudeMd,
  });
  try {
    return await deps.model.review(prompt);
  } catch {
    return { ok: false, reason: 'the model run did not finish' };
  }
}

async function judge(
  gh: GitHub,
  facts: ReviewerFacts,
  deps: ReviewerDeps,
  replies: readonly AnsweredFinding[],
): Promise<Judged | string> {
  const tooLarge = oversize(facts.files, facts.pull.changedFiles);
  if (tooLarge !== undefined) {
    const finding = `${tooLarge} Split it into smaller PRs, each closing its own issue.`;
    return {
      verdict: 'REQUEST_CHANGES',
      summary: 'This PR is too large to review.',
      findings: [{ body: finding }],
    };
  }
  const result = await askModel(gh, facts, deps, replies);
  if (!result.ok) return result.reason;
  const { verdict, summary, comments } = result.answer;
  return { verdict, summary, findings: comments };
}

async function submit(
  gh: GitHub,
  facts: ReviewerFacts,
  judged: Judged,
  body: string,
): Promise<Review> {
  const review = {
    commitId: facts.pull.headSha,
    event: judged.verdict,
    body,
    comments: inlineComments(judged.findings, facts.files),
  };
  try {
    return await submitReview(gh, facts.repo, facts.pull.number, review);
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 422) || review.comments.length === 0) {
      throw error;
    }
    return submitReview(gh, facts.repo, facts.pull.number, { ...review, comments: [] });
  }
}

/** Reviews the head when it should, and submits the verdict as a real review. */
export async function runReviewer(
  gh: GitHub,
  facts: ReviewerFacts,
  deps: ReviewerDeps,
  look: SecondLook,
): Promise<ReviewerRun> {
  const replies = await dueReplies(gh, facts, look);
  const skip = notToReview(facts, replies.length > 0);
  if (skip !== undefined) return skip;
  const judged = await judge(gh, facts, deps, replies);
  if (typeof judged === 'string') return { kind: 'no-verdict', reason: judged };
  const prior = requestedRounds(facts.reviews, facts.who.reviewer);
  const header = { verdict: judged.verdict, round: prior + 1, findings: judged.findings.length };
  const body = reviewBody(header, judged.summary, judged.findings);
  if (judged.verdict === 'REQUEST_CHANGES' && prior >= MAX_ROUNDS) {
    await addLabels(gh, facts.repo, facts.issue?.number ?? facts.pull.number, [NEEDS_HUMAN]);
    return { kind: 'needs-human', body };
  }
  return { kind: 'reviewed', review: await submit(gh, facts, judged, body) };
}
