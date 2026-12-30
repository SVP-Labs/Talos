import { describe, expect, it } from 'vitest';
import { defaultReviewDeps, pullOfQueueRef, reviewJob, reviewJobWith, routeEvent } from './job.js';
import type { ModelResult, ReviewModel } from './model.js';
import { app, BASE, type FakePrGitHub, type FakeUser, HEAD, person } from './test/fake.js';
import {
  APPROVE,
  debtScenario,
  deps,
  fakeModel,
  ISSUE,
  jobContext,
  OWNER,
  PR,
  pullPayload,
  REVIEWER,
  reviewPayload,
  THEA,
} from './test/scenario.js';
import { ConfigError } from '../config/load.js';
import { github, GitHubError } from '../github/api.js';
import { identities } from '../github/identities.js';
import { runJobs } from '../jobs/dispatch.js';
import { configAt } from '../ticket/github.js';

const WHO = identities({});
const GROUP_SHA = 'd'.repeat(40);

/** What `talos/review` published, in order: each new run's body, and each update's. */
function checkRuns(fake: FakePrGitHub): Record<string, unknown>[] {
  return fake.calls
    .filter(
      (c) =>
        (c.method === 'POST' && c.path === 'repos/o/r/check-runs') ||
        (c.method === 'PATCH' && c.path.startsWith('repos/o/r/check-runs/')),
    )
    .map((c): Record<string, unknown> =>
      typeof c.body === 'object' && c.body !== null ? { ...c.body } : {},
    );
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return input instanceof Request ? input.url : input.toString();
}

function lastCheck(fake: FakePrGitHub): Record<string, unknown> {
  const runs = checkRuns(fake);
  expect(runs).not.toHaveLength(0);
  return runs.at(-1) ?? {};
}

function output(check: Record<string, unknown>): { title: string; summary: string; text?: string } {
  const value = check.output;
  if (typeof value !== 'object' || value === null) throw new Error('no output');
  const title = 'title' in value && typeof value.title === 'string' ? value.title : '';
  const summary = 'summary' in value && typeof value.summary === 'string' ? value.summary : '';
  const text = 'text' in value && typeof value.text === 'string' ? value.text : undefined;
  return { title, summary, ...(text === undefined ? {} : { text }) };
}

function submitted(fake: FakePrGitHub): Record<string, unknown>[] {
  return fake.bodies('POST', `repos/o/r/pulls/${PR}/reviews`);
}

describe('reviewJob on a pull request', () => {
  it('reviews the head, approves, and passes debt work without the owner', async () => {
    const fake = debtScenario();
    const model = fakeModel(APPROVE);
    const ctx = jobContext(fake);
    const outcomes = await reviewJobWith(ctx, deps(model));
    expect(outcomes).toEqual([
      { job: 'reviewer', result: 'done', detail: 'approved the head' },
      { job: 'review', result: 'done', detail: `talos/review pass on #${PR}` },
    ]);
    expect(model.prompts).toHaveLength(1);
    expect(submitted(fake)).toEqual([
      {
        commit_id: HEAD,
        event: 'APPROVE',
        body: 'talos-review/1 verdict=APPROVE round=1 findings=0\n\nThe constant is named and tested.',
        comments: [],
      },
    ]);
    const check = lastCheck(fake);
    expect(check).toMatchObject({ name: 'talos/review', head_sha: HEAD, conclusion: 'success' });
    expect(output(check).title).toBe('Passes as debt or chore work, without the owner');
    expect(output(check).summary).toContain('- [x] the reviewer approved the head (round 1)');
    expect(output(check).summary).toContain('- [ ] the owner has not approved the head');
    expect(ctx.configRefs).toEqual(['main']);
    expect(fake.calls.every((c) => c.login === REVIEWER)).toBe(true);
  });

  it('gives the model the issue, the PR, the diff and the files, and CLAUDE.md from the base', async () => {
    const fake = debtScenario();
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake), deps(model));
    const [prompt] = model.prompts;
    expect(prompt?.system).toContain('Keep functions small.');
    expect(prompt?.system).toContain('# ENGINEERING');
    expect(prompt?.user).toContain(`## The issue it closes: #${ISSUE}`);
    expect(prompt?.user).toContain('- `src/a/util.ts`');
    expect(prompt?.user).toContain('+export const a = 2;');
    expect(prompt?.user).toContain('### src/a/util.ts');
    expect(fake.calls.some((c) => c.path.startsWith(`repos/o/r/contents/CLAUDE.md?ref=main`))).toBe(
      true,
    );
  });

  it('requests changes with inline comments where the diff shows the line', async () => {
    const fake = debtScenario();
    const model = fakeModel({
      ok: true,
      answer: {
        verdict: 'REQUEST_CHANGES',
        summary: 'Two problems.',
        comments: [
          { path: 'src/a/util.ts', line: 2, body: 'Name it after what it means, @SvenPGH agrees.' },
          { path: 'src/a/util.ts', line: 40, body: 'Outside the diff.' },
        ],
      },
    });
    const outcomes = await reviewJobWith(jobContext(fake), deps(model));
    expect(outcomes[0]).toEqual({
      job: 'reviewer',
      result: 'done',
      detail: 'changes_requested the head',
    });
    const [review] = submitted(fake);
    expect(review).toMatchObject({ event: 'REQUEST_CHANGES', commit_id: HEAD });
    expect(review?.comments).toEqual([
      {
        path: 'src/a/util.ts',
        line: 2,
        side: 'RIGHT',
        body: 'Name it after what it means, @​SvenPGH agrees.',
      },
    ]);
    expect(String(review?.body)).toBe(
      [
        'talos-review/1 verdict=REQUEST_CHANGES round=1 findings=2',
        '',
        'Two problems.',
        '',
        '- `src/a/util.ts:2` Name it after what it means, @​SvenPGH agrees.',
        '- `src/a/util.ts:40` Outside the diff.',
      ].join('\n'),
    );
    const check = lastCheck(fake);
    expect(check.conclusion).toBe('failure');
    expect(output(check).title).toBe('Fails: the reviewer requested changes (round 1, 2 findings)');
  });

  it('counts the round from its earlier requests', async () => {
    const fake = debtScenario();
    fake.reviews.set(PR, [
      {
        user: app(REVIEWER),
        state: 'CHANGES_REQUESTED',
        commit_id: 'c'.repeat(40),
        submitted_at: '2026-10-22T10:00:00Z',
        body: 'talos-review/1 verdict=REQUEST_CHANGES round=1 findings=1\n\nx',
      },
    ]);
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(String(submitted(fake)[0]?.body)).toMatch(
      /^talos-review\/1 verdict=APPROVE round=2 findings=0\n/,
    );
  });

  it('labels the issue needs-human instead of a sixth request, and submits nothing', async () => {
    const fake = debtScenario();
    const earlier = (round: number, sha: string) => ({
      user: app(REVIEWER),
      state: round === 1 ? 'DISMISSED' : 'CHANGES_REQUESTED',
      commit_id: sha,
      submitted_at: `2026-10-2${round}T10:00:00Z`,
      body: `talos-review/1 verdict=REQUEST_CHANGES round=${round} findings=1\n\nx`,
    });
    fake.reviews.set(PR, [
      earlier(1, 'c'.repeat(40)),
      earlier(2, 'd'.repeat(40)),
      earlier(3, 'e'.repeat(40)),
      earlier(4, 'f'.repeat(40)),
      earlier(5, 'g'.repeat(40)),
    ]);
    const model = fakeModel({
      ok: true,
      answer: {
        verdict: 'REQUEST_CHANGES',
        summary: 'Still wrong.',
        comments: [{ path: 'src/a/util.ts', line: 2, body: 'Again.' }],
      },
    });
    const outcomes = await reviewJobWith(jobContext(fake), deps(model));
    expect(outcomes[0]).toEqual({
      job: 'reviewer',
      result: 'done',
      detail: 'five rounds already: labelled needs-human',
    });
    expect(submitted(fake)).toEqual([]);
    expect(fake.bodies('POST', `repos/o/r/issues/${ISSUE}/labels`)).toEqual([
      { labels: ['needs-human'] },
    ]);
    const check = lastCheck(fake);
    expect(check.conclusion).toBe('failure');
    expect(output(check).title).toBe(
      'Fails: the reviewer requested changes five times already: needs a person',
    );
    expect(output(check).text).toContain(
      'talos-review/1 verdict=REQUEST_CHANGES round=6 findings=1',
    );
    expect(output(check).text).toContain('- `src/a/util.ts:2` Again.');
  });

  it('asks no model once the work waits for a person', async () => {
    const fake = debtScenario();
    fake.issues.get(ISSUE)?.labels.push('needs-human');
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake), deps(model));
    expect(model.prompts).toEqual([]);
    expect(output(lastCheck(fake)).title).toBe(
      'Fails: the reviewer requested changes five times already: needs a person',
    );
  });

  it('reviews a head once', async () => {
    const fake = debtScenario();
    fake.reviews.set(PR, [
      {
        user: app(REVIEWER),
        state: 'APPROVED',
        commit_id: HEAD,
        submitted_at: '2026-10-23T11:00:00Z',
        body: 'talos-review/1 verdict=APPROVE round=1 findings=0\n\nok',
      },
    ]);
    const model = fakeModel(APPROVE);
    const outcomes = await reviewJobWith(
      jobContext(fake, { payload: pullPayload('edited') }),
      deps(model),
    );
    expect(model.prompts).toEqual([]);
    expect(outcomes[0]).toEqual({
      job: 'reviewer',
      result: 'skipped',
      detail: 'it already reviewed the head',
    });
    expect(lastCheck(fake).conclusion).toBe('success');
  });

  it('waits on a draft without asking the model', async () => {
    const fake = debtScenario();
    const pull = fake.pulls.get(PR);
    if (pull !== undefined) pull.draft = true;
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake), deps(model));
    expect(model.prompts).toEqual([]);
    const check = lastCheck(fake);
    expect(check.status).toBe('in_progress');
    expect(check.conclusion).toBeUndefined();
    expect(output(check).title).toBe(
      'Waits: the reviewer waits: the PR is a draft; the review starts when it is ready',
    );
  });

  it('skips the AI review where agents are off, and still decides', async () => {
    const fake = debtScenario();
    fake.properties = { talos: 'stable', 'talos-agents': 'false' };
    const model = fakeModel(APPROVE);
    const outcomes = await reviewJobWith(jobContext(fake), deps(model));
    expect(model.prompts).toEqual([]);
    expect(outcomes[0]).toEqual({
      job: 'reviewer',
      result: 'skipped',
      detail: 'agents are off here',
    });
    expect(lastCheck(fake).conclusion).toBe('success');
  });

  it("never asks the model about a stranger's PR", async () => {
    const fake = debtScenario();
    const pull = fake.pulls.get(PR);
    if (pull !== undefined) pull.user = person('stranger');
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake), deps(model));
    expect(model.prompts).toEqual([]);
    expect(output(lastCheck(fake)).title).toBe(
      "Waits: the reviewer waits: the PR's author is not a member or collaborator",
    );
  });

  it('asks to split a PR too large to review, without the model', async () => {
    const fake = debtScenario();
    const pull = fake.pulls.get(PR);
    if (pull !== undefined) pull.changed_files = 150;
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake), deps(model));
    expect(model.prompts).toEqual([]);
    expect(String(submitted(fake)[0]?.body)).toBe(
      [
        'talos-review/1 verdict=REQUEST_CHANGES round=1 findings=1',
        '',
        'This PR is too large to review.',
        '',
        '- It changes 150 files; the reviewer reads at most 100. Split it into smaller PRs, each closing its own issue.',
      ].join('\n'),
    );
  });

  it('fails with no verdict when the answer is unreadable, and never approves', async () => {
    const fake = debtScenario();
    const outcomes = await reviewJobWith(
      jobContext(fake),
      deps(fakeModel({ ok: false, reason: 'the answer holds no JSON object' })),
    );
    expect(outcomes[0]).toEqual({
      job: 'reviewer',
      result: 'failed',
      detail: 'no verdict: the answer holds no JSON object',
    });
    expect(submitted(fake)).toEqual([]);
    const check = lastCheck(fake);
    expect(check.conclusion).toBe('failure');
    expect(output(check).title).toBe(
      'Fails: the reviewer gave no verdict: the answer holds no JSON object',
    );
  });

  it('turns a model run that throws into no verdict', async () => {
    const fake = debtScenario();
    const model = { review: () => Promise.reject(new Error('spawn npx ENOENT')) };
    const outcomes = await reviewJobWith(jobContext(fake), deps(model));
    expect(outcomes[0]).toEqual({
      job: 'reviewer',
      result: 'failed',
      detail: 'no verdict: the model run did not finish',
    });
  });

  it('submits without inline comments when GitHub refuses them', async () => {
    const fake = debtScenario();
    let refused = false;
    const refusing: typeof fetch = (input, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (!refused && urlOf(input).endsWith(`/pulls/${PR}/reviews`) && body.includes('"side"')) {
        refused = true;
        return Promise.resolve(new Response('{"message":"Unprocessable"}', { status: 422 }));
      }
      return fake.fetch(input, init);
    };
    const model = fakeModel({
      ok: true,
      answer: {
        verdict: 'REQUEST_CHANGES',
        summary: 'x',
        comments: [{ path: 'src/a/util.ts', line: 2, body: 'y' }],
      },
    });
    await reviewJobWith(
      jobContext(fake, { gh: github(REVIEWER, { fetch: refusing }) }),
      deps(model),
    );
    expect(refused).toBe(true);
    expect(submitted(fake).map((r) => r.comments)).toEqual([[]]);
  });

  it('lets any other refusal of the review fail the job', async () => {
    const fake = debtScenario();
    fake.failures.set(`POST repos/o/r/pulls/${PR}/reviews`, 403);
    await expect(reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)))).rejects.toBeInstanceOf(
      GitHubError,
    );
    expect(output(lastCheck(fake)).title).toBe('Could not decide');
  });

  it("waits for the owner on a feature, and passes on the owner's APPROVE of the head", async () => {
    const fake = debtScenario();
    const issue = fake.issues.get(ISSUE);
    if (issue !== undefined) issue.labels = ['feature'];
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    const waiting = lastCheck(fake);
    expect(waiting.status).toBe('in_progress');
    expect(output(waiting).title).toBe("Waits for the owner's approval");
    expect(output(waiting).summary).toContain('- [ ] #12 is feature, not chore or debt work');
    fake.reviews.get(PR)?.push({
      user: person(OWNER),
      state: 'APPROVED',
      commit_id: HEAD,
      submitted_at: '2026-10-23T12:30:00Z',
      body: '',
    });
    const ctx = jobContext(fake, {
      event: 'pull_request_review',
      payload: reviewPayload(OWNER, 'OWNER'),
    });
    await reviewJobWith(ctx, deps(fakeModel(APPROVE)));
    expect(lastCheck(fake)).toMatchObject({ conclusion: 'success' });
    expect(output(lastCheck(fake)).summary).toContain(
      '- [x] the owner approved: @SvenPGH on GitHub',
    );
  });

  it('decides again into the run still waiting on the head, never beside it', async () => {
    const fake = debtScenario();
    const issue = fake.issues.get(ISSUE);
    if (issue !== undefined) issue.labels = ['feature'];
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    await reviewJobWith(
      jobContext(fake, { event: 'pull_request_target', payload: pullPayload('edited') }),
      deps(fakeModel(APPROVE)),
    );
    expect(fake.writes().filter((w) => w.includes('check-runs'))).toEqual([
      'POST repos/o/r/check-runs',
      'PATCH repos/o/r/check-runs/9001',
    ]);
    expect(fake.checkRuns).toHaveLength(1);
    expect(fake.checkRuns[0]).toMatchObject({ head_sha: HEAD, status: 'in_progress' });
    expect(output(lastCheck(fake)).title).toBe("Waits for the owner's approval");

    fake.reviews.get(PR)?.push({
      user: person(OWNER),
      state: 'APPROVED',
      commit_id: HEAD,
      submitted_at: '2026-10-23T12:30:00Z',
      body: '',
    });
    await reviewJobWith(
      jobContext(fake, { event: 'pull_request_review', payload: reviewPayload(OWNER, 'OWNER') }),
      deps(fakeModel(APPROVE)),
    );
    expect(fake.checkRuns).toHaveLength(1);
    expect(fake.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it('starts a new run once the one on the head has completed', async () => {
    const fake = debtScenario();
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(fake.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'success' });
    await reviewJobWith(
      jobContext(fake, { event: 'pull_request_target', payload: pullPayload('edited') }),
      deps(fakeModel(APPROVE)),
    );
    expect(fake.checkRuns).toHaveLength(2);
    expect(fake.writes().some((w) => w.startsWith('PATCH'))).toBe(false);
  });

  it('never takes over a talos/review in progress that another App published', async () => {
    const fake = debtScenario();
    fake.checkRuns.push({
      id: 77,
      name: 'talos/review',
      head_sha: HEAD,
      status: 'in_progress',
      conclusion: null,
      app: { id: 3, slug: 'someone-else' },
    });
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    const list = fake.calls.find((c) => c.method === 'GET' && c.path.includes('/check-runs'));
    const name = encodeURIComponent('talos/review');
    expect(list?.path).toBe(
      `repos/o/r/commits/${HEAD}/check-runs?filter=latest&check_name=${name}&per_page=100`,
    );
    expect(fake.writes().filter((w) => w.includes('check-runs'))).toEqual([
      'POST repos/o/r/check-runs',
    ]);
    expect(fake.checkRuns[0]).toMatchObject({ id: 77, status: 'in_progress' });
  });

  it("voids the owner's approval with a later force-push", async () => {
    const fake = debtScenario();
    const issue = fake.issues.get(ISSUE);
    if (issue !== undefined) issue.labels = ['feature'];
    fake.reviews.set(PR, [
      {
        user: app(REVIEWER),
        state: 'APPROVED',
        commit_id: HEAD,
        submitted_at: '2026-10-23T09:00:00Z',
        body: 'talos-review/1 verdict=APPROVE round=1 findings=0\n\nok',
      },
      {
        user: person(OWNER),
        state: 'APPROVED',
        commit_id: HEAD,
        submitted_at: '2026-10-23T10:00:00Z',
        body: '',
      },
    ]);
    fake.pullEvents.set(PR, [
      { event: 'head_ref_force_pushed', actor: app(THEA), created_at: '2026-10-23T11:00:00Z' },
    ]);
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(output(lastCheck(fake)).title).toBe("Waits for the owner's approval");
  });

  it("passes on Thea's talos-approve card, except on a protected path", async () => {
    const card = {
      user: app(THEA),
      state: 'COMMENTED',
      commit_id: HEAD,
      submitted_at: '2026-10-23T12:30:00Z',
      body: `talos-approve card-9 ${HEAD}`,
    };
    const fake = debtScenario();
    const issue = fake.issues.get(ISSUE);
    if (issue !== undefined) issue.labels = ['feature'];
    fake.reviews.set(PR, [card]);
    const ctx = jobContext(fake, {
      event: 'pull_request_review',
      payload: reviewPayload(THEA, 'NONE', 'commented'),
    });
    await reviewJobWith(ctx, deps(fakeModel(APPROVE)));
    expect(lastCheck(fake).conclusion).toBe('success');
    expect(output(lastCheck(fake)).summary).toContain(
      '- [x] the owner approved: card card-9 through Thea',
    );

    const risky = debtScenario();
    risky.files.get(PR)?.push({
      filename: 'src/risk/rules.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: UTIL_LIKE,
    });
    risky.reviews.set(PR, [card]);
    await reviewJobWith(
      jobContext(risky, { event: 'pull_request_review', payload: reviewPayload(THEA, 'NONE') }),
      deps(fakeModel(APPROVE)),
    );
    expect(output(lastCheck(risky)).title).toBe("Waits for the owner's approval");
    expect(output(lastCheck(risky)).summary).toContain(
      "- [ ] the owner's card doesn't count here: they approve on GitHub",
    );
    expect(output(lastCheck(risky)).summary).toContain(
      '- [ ] touches protected paths: src/risk/rules.ts',
    );
  });

  it("passes the owner's own signed PR at evaluate, and lands no debt work or card there", async () => {
    const owned = debtScenario();
    owned.properties = { talos: 'evaluate', 'talos-agents': 'false' };
    const pull = owned.pulls.get(PR);
    if (pull !== undefined) {
      pull.user = person(OWNER);
      pull.author_association = 'OWNER';
    }
    owned.commits.set(PR, [
      { sha: HEAD, verified: true, author: person(OWNER), committer: person(OWNER) },
    ]);
    await reviewJobWith(jobContext(owned), deps(fakeModel(APPROVE)));
    expect(lastCheck(owned)).toMatchObject({ head_sha: HEAD, conclusion: 'success' });
    expect(output(lastCheck(owned)).title).toBe('Passes: the owner approved');
    expect(output(lastCheck(owned)).summary).toContain(
      '- [x] the owner approved: @SvenPGH wrote and signed every commit',
    );

    const debt = debtScenario();
    debt.properties = { talos: 'evaluate', 'talos-agents': 'true' };
    await reviewJobWith(jobContext(debt), deps(fakeModel(APPROVE)));
    expect(submitted(debt)).toMatchObject([{ event: 'APPROVE' }]);
    expect(lastCheck(debt).status).toBe('in_progress');
    expect(output(lastCheck(debt)).title).toBe("Waits for the owner's approval");
    expect(output(lastCheck(debt)).summary).toContain(
      '- [ ] the repository is at evaluate: every PR needs the owner',
    );

    const carded = debtScenario();
    carded.properties = { talos: 'evaluate', 'talos-agents': 'false' };
    carded.reviews.set(PR, [
      {
        user: app(THEA),
        state: 'COMMENTED',
        commit_id: HEAD,
        submitted_at: '2026-10-23T12:30:00Z',
        body: `talos-approve card-9 ${HEAD}`,
      },
    ]);
    await reviewJobWith(jobContext(carded), deps(fakeModel(APPROVE)));
    expect(lastCheck(carded).status).toBe('in_progress');
    expect(output(lastCheck(carded)).summary).toContain(
      "- [ ] the owner's card doesn't count here: they approve on GitHub",
    );
  });

  it('reads a repository whose channel is unset as at evaluate', async () => {
    const fake = debtScenario();
    fake.properties = { 'talos-agents': 'false' };
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(lastCheck(fake).status).toBe('in_progress');
    expect(output(lastCheck(fake)).summary).toContain(
      '- [ ] the repository is at evaluate: every PR needs the owner',
    );
  });

  it('needs the owner for every PR in the Talos repository', async () => {
    const fake = debtScenario();
    await reviewJobWith(
      jobContext(fake, { who: { ...WHO, talosRepo: 'o/r' } }),
      deps(fakeModel(APPROVE)),
    );
    expect(output(lastCheck(fake)).summary).toContain(
      '- [ ] the Talos repository: every PR needs the owner',
    );
    expect(lastCheck(fake).status).toBe('in_progress');
  });

  it('fails a PR whose branch is no ticket, whatever else holds', async () => {
    const fake = debtScenario();
    const pull = fake.pulls.get(PR);
    if (pull !== undefined) pull.head.ref = 'thea/fix';
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(lastCheck(fake).conclusion).toBe('failure');
    expect(output(lastCheck(fake)).title).toBe(
      'Fails: branch thea/fix is not a ticket branch T-<N>',
    );
  });

  it('skips a closed PR without a check', async () => {
    const fake = debtScenario();
    const pull = fake.pulls.get(PR);
    if (pull !== undefined) pull.state = 'closed';
    expect(await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)))).toEqual([
      { job: 'review', result: 'skipped', detail: 'the PR is closed' },
    ]);
    expect(checkRuns(fake)).toEqual([]);
  });

  it("publishes a red check when it can't read the PR, and rethrows", async () => {
    const fake = debtScenario();
    fake.failures.set(`GET repos/o/r/pulls/${PR}`, 502);
    await expect(reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)))).rejects.toBeInstanceOf(
      GitHubError,
    );
    const check = lastCheck(fake);
    expect(check).toMatchObject({ name: 'talos/review', head_sha: HEAD, conclusion: 'failure' });
    expect(output(check).title).toBe('Could not decide');
    expect(output(check).summary).toBe(
      `GitHub refused a request: GET repos/o/r/pulls/${PR}: 502\n\nIt decides again on the next push, review or re-run.`,
    );
  });
});

describe('reviewJob when a finding gets a reply on the same head', () => {
  const finding = (body: string): ModelResult => ({
    ok: true,
    answer: {
      verdict: 'REQUEST_CHANGES',
      summary: 'One problem.',
      comments: [{ path: 'src/a/util.ts', line: 2, body }],
    },
  });

  /** The reviewer's request on the head, and the id of its one inline finding, a minute ago. */
  async function requested(fake: FakePrGitHub, body = 'Name the constant.'): Promise<number> {
    await reviewJobWith(jobContext(fake), deps(fakeModel(finding(body))));
    fake.tick();
    const id = fake.comments.get(PR)?.findLast((c) => c.body === body)?.id;
    if (id === undefined) throw new Error('no finding');
    return id;
  }

  /** One run of the job a minute on, on a review event from `user`, as an inline reply sends. */
  async function runOn<M extends ReviewModel>(
    fake: FakePrGitHub,
    user: FakeUser,
    association: string,
    model: M,
  ) {
    fake.tick();
    const payload = reviewPayload(user.login, association, 'commented');
    const ctx = jobContext(fake, { event: 'pull_request_review', payload });
    const outcomes = await reviewJobWith(ctx, deps(model));
    return { model, outcomes };
  }

  it.each([
    ['author', app(THEA), 'NONE'],
    ['owner', person(OWNER), 'OWNER'],
  ] as const)("looks again when the PR's %s replies, as the next round", async (_, user, assoc) => {
    const fake = debtScenario();
    const id = await requested(fake);
    fake.comment(PR, user, 'Line 1 names it already.', id);
    const { model, outcomes } = await runOn(fake, user, assoc, fakeModel(APPROVE));
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]?.user).toContain(
      [
        '### Your finding on `src/a/util.ts` line 2',
        '',
        '```text\nName the constant.\n```',
        '',
        `A reply from \`${user.login}\`:`,
        '',
        '```text\nLine 1 names it already.\n```',
      ].join('\n'),
    );
    expect(outcomes[0]).toEqual({ job: 'reviewer', result: 'done', detail: 'approved the head' });
    expect(String(submitted(fake)[1]?.body)).toMatch(/^talos-review\/1 verdict=APPROVE round=2 /);
    expect(lastCheck(fake).conclusion).toBe('success');
  });

  it('labels needs-human instead of a sixth request on the same head', async () => {
    const fake = debtScenario();
    fake.reviews.set(
      PR,
      [1, 2, 3, 4].map((round) => ({
        user: app(REVIEWER),
        state: 'CHANGES_REQUESTED',
        commit_id: String(round).repeat(40),
        body: `talos-review/1 verdict=REQUEST_CHANGES round=${round} findings=1\n\nx`,
      })),
    );
    fake.comment(PR, app(THEA), 'Done.', await requested(fake));
    const { outcomes } = await runOn(fake, app(THEA), 'NONE', fakeModel(finding('Still unnamed.')));
    expect(outcomes[0]?.detail).toBe('five rounds already: labelled needs-human');
    expect(submitted(fake)).toHaveLength(1);
    expect(fake.bodies('POST', `repos/o/r/issues/${ISSUE}/labels`)).toEqual([
      { labels: ['needs-human'] },
    ]);
    expect(output(lastCheck(fake)).text).toContain('verdict=REQUEST_CHANGES round=6 findings=1');
    const again = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(again.model.prompts).toEqual([]);
    expect(output(lastCheck(fake)).title).toContain('needs a person');
  });

  it.each([
    ['a reply by anyone else', (f, id) => f.comment(PR, person('helper'), 'No.', id), app(THEA)],
    ["the reviewer's own reply", (f, id) => f.comment(PR, app(REVIEWER), 'Also.', id), app(THEA)],
    ['a comment replying to nothing', (f) => f.comment(PR, app(THEA), 'Hm.'), app(THEA)],
    [
      'a reply in a thread the reviewer did not start',
      (f) => f.comment(PR, app(THEA), 'Yes.', f.comment(PR, person(OWNER), 'Why?').id),
      person(OWNER),
      'OWNER',
    ],
  ] as [string, (f: FakePrGitHub, id: number) => unknown, FakeUser, string?][])(
    'never looks again on %s',
    async (_, act, user, association = 'NONE') => {
      const fake = debtScenario();
      act(fake, await requested(fake));
      const { model, outcomes } = await runOn(fake, user, association, fakeModel(APPROVE));
      expect(model.prompts).toEqual([]);
      expect(outcomes[0]?.detail).toBe('it already reviewed the head');
    },
  );

  it('never looks again on an approval by the owner', async () => {
    const fake = debtScenario();
    await requested(fake);
    fake.reviews.get(PR)?.push({
      user: person(OWNER),
      state: 'APPROVED',
      commit_id: HEAD,
      submitted_at: fake.now,
      body: '',
    });
    const model = fakeModel(APPROVE);
    const payload = reviewPayload(OWNER, 'OWNER', 'approved');
    const ctx = jobContext(fake, { event: 'pull_request_review', payload });
    const outcomes = await reviewJobWith(ctx, deps(model));
    expect(model.prompts).toEqual([]);
    expect(outcomes[0]?.detail).toBe('it already reviewed the head');
  });

  it('never looks again on an edit of the body or title', async () => {
    const fake = debtScenario();
    await requested(fake);
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake, { payload: pullPayload('edited') }), deps(model));
    expect(model.prompts).toEqual([]);
  });

  it('looks again for a reply posted while it looked', async () => {
    const fake = debtScenario();
    const id = await requested(fake);
    fake.comment(PR, app(THEA), 'Named.', id);
    const looking: ReviewModel = {
      review: () => {
        fake.tick();
        fake.comment(PR, app(THEA), 'Also tested.', id);
        fake.tick();
        return Promise.resolve(finding('Name it better.'));
      },
    };
    await runOn(fake, app(THEA), 'NONE', looking);
    expect(fake.checkRuns.at(-1)?.status).toBe('completed');
    const next = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(next.model.prompts).toHaveLength(1);
    expect(next.model.prompts[0]?.user).toContain('Also tested.');
    expect(next.model.prompts[0]?.user).not.toContain('Named.');
  });

  /** Posts a reply to the first finding as the next run is published, after `talos/review` read. */
  function replyAsItPublishes(fake: FakePrGitHub, body: string): void {
    fake.before = (call) => {
      if (call.method !== 'POST' || call.path !== 'repos/o/r/check-runs') return;
      fake.before = undefined;
      fake.tick();
      fake.comment(PR, app(THEA), body, fake.comments.get(PR)?.[0]?.id);
      fake.tick();
    };
  }

  it('looks at a reply posted while a run that does not look is in flight', async () => {
    const fake = debtScenario();
    await requested(fake);
    replyAsItPublishes(fake, 'Fixed the body, and named it.');
    const edit = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake, { payload: pullPayload('edited') }), deps(edit));
    expect(edit.prompts).toEqual([]);
    const next = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(next.model.prompts[0]?.user).toContain('Fixed the body, and named it.');
  });

  it('looks at a reply posted between its first review and the run it publishes', async () => {
    const fake = debtScenario();
    replyAsItPublishes(fake, 'Named already.');
    await reviewJobWith(jobContext(fake), deps(fakeModel(finding('Name the constant.'))));
    const next = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(next.model.prompts[0]?.user).toContain('Named already.');
  });

  it('opens a run of its own for a look, never one left in progress', async () => {
    const fake = debtScenario();
    const id = await requested(fake);
    fake.checkRuns.push({
      id: 77,
      name: 'talos/review',
      head_sha: HEAD,
      status: 'in_progress',
      conclusion: null,
      started_at: fake.now,
      completed_at: null,
      external_id: null,
      app: { id: 2, slug: 'talos-reviewer' },
    });
    fake.tick();
    fake.comment(PR, app(THEA), 'Named.', id);
    const look = await runOn(fake, app(THEA), 'NONE', fakeModel(finding('Name it better.')));
    expect(look.model.prompts).toHaveLength(1);
    expect(fake.checkRuns.find((r) => r.id === 77)).toMatchObject({
      status: 'completed',
      conclusion: 'skipped',
    });
    const again = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(again.model.prompts).toEqual([]);
    fake.tick();
    const latest = fake.comments.get(PR)?.findLast((c) => c.body === 'Name it better.')?.id;
    fake.comment(PR, app(THEA), 'Renamed.', latest);
    const next = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(next.model.prompts[0]?.user).toContain('Renamed.');
  });

  it('takes a look without a verdict as a look: a body edit then starts none', async () => {
    const fake = debtScenario();
    fake.comment(PR, app(THEA), 'Named.', await requested(fake));
    const failed = fakeModel({ ok: false, reason: 'the model run did not finish' });
    const first = await runOn(fake, app(THEA), 'NONE', failed);
    expect(failed.prompts).toHaveLength(1);
    expect(first.outcomes[0]?.result).toBe('failed');
    fake.tick();
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake, { payload: pullPayload('edited') }), deps(model));
    expect(model.prompts).toEqual([]);
  });

  it.each([
    [
      'a draft',
      (f: FakePrGitHub) => {
        const pull = f.pulls.get(PR);
        if (pull !== undefined) pull.draft = true;
      },
    ],
    [
      'a repository with agents off',
      (f: FakePrGitHub) => {
        f.properties['talos-agents'] = 'false';
      },
    ],
  ])('reads no review comments on %s', async (_, change) => {
    const fake = debtScenario();
    fake.comment(PR, app(THEA), 'Named.', await requested(fake));
    change(fake);
    await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(fake.calls.filter((c) => c.path.startsWith(`repos/o/r/pulls/${PR}/comments`))).toEqual(
      [],
    );
  });

  it('looks once per reply, and its own new review starts no run', async () => {
    const fake = debtScenario();
    fake.comment(PR, app(THEA), 'Named.', await requested(fake));
    const second = await runOn(fake, app(THEA), 'NONE', fakeModel(finding('Name it better.')));
    expect(second.model.prompts).toHaveLength(1);
    const own = jobContext(fake, {
      event: 'pull_request_review',
      payload: reviewPayload(REVIEWER, 'NONE', 'changes_requested'),
    });
    expect(await reviewJobWith(own, deps(fakeModel(APPROVE)))).toEqual([
      { job: 'review', result: 'skipped', detail: "the reviewer's own review" },
    ]);
    const stale = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(stale.model.prompts).toEqual([]);
    const latest = fake.comments.get(PR)?.findLast((c) => c.body === 'Name it better.')?.id;
    fake.tick();
    fake.comment(PR, app(THEA), 'Renamed in the body.', latest);
    const third = await runOn(fake, app(THEA), 'NONE', fakeModel(APPROVE));
    expect(third.model.prompts[0]?.user).toContain('Renamed in the body.');
    expect(third.model.prompts[0]?.user).not.toContain('Named.\n');
    expect(String(submitted(fake).at(-1)?.body)).toMatch(/ round=3 /);
  });
});

describe('talos/lockfiles', () => {
  const LOCK_BASE =
    "lockfileVersion: '9.0'\npackages:\n  a@1.0.0:\n    resolution: {integrity: x}\n";
  const LOCK_HEAD = [
    "lockfileVersion: '9.0'",
    'packages:',
    '  a@2.0.0:',
    '    resolution: {integrity: x}',
    '  b@1.0.0:',
    '    resolution: {integrity: x}',
    'snapshots:',
    '  a@2.0.0:',
    '    dependencies:',
    '      b: 1.0.0',
  ].join('\n');

  /** The debt scenario, its PR also changing a lock file at `path`. */
  function withLockfile(path = 'pnpm-lock.yaml'): FakePrGitHub {
    const fake = debtScenario();
    const files = fake.files.get(PR) ?? [];
    const lock = { filename: path, status: 'modified', additions: 9, deletions: 4, changes: 13 };
    fake.files.set(PR, [...files, lock]);
    fake.contents.set(`${BASE}:${path}`, LOCK_BASE);
    fake.contents.set(`${HEAD}:${path}`, LOCK_HEAD);
    return fake;
  }

  const lockRuns = (fake: FakePrGitHub) =>
    fake.bodies('POST', 'repos/o/r/check-runs').filter((run) => run.name === 'talos/lockfiles');

  it("publishes a neutral run on the PR's head with what each lock file moved", async () => {
    const fake = withLockfile();
    const pull = fake.pulls.get(PR);
    if (pull !== undefined) pull.draft = true;
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    const [run] = lockRuns(fake);
    expect(run).toMatchObject({ head_sha: HEAD, conclusion: 'neutral' });
    expect(output(run ?? {}).title).toBe('1 lock file: 1 added, 0 removed, 1 changed');
    expect(output(run ?? {}).summary).toContain(
      [
        '```text',
        'pnpm-lock.yaml',
        '  added b 1.0.0 (required by a 2.0.0)',
        '  changed a 1.0.0 → 2.0.0 (required by no other locked package)',
        '```',
      ].join('\n'),
    );
    expect(fake.calls.filter((c) => c.path.includes('pnpm-lock.yaml')).map((c) => c.path)).toEqual([
      `repos/o/r/contents/pnpm-lock.yaml?ref=${BASE}`,
      `repos/o/r/contents/pnpm-lock.yaml?ref=${HEAD}`,
    ]);
  });

  it('names a lock file it cannot read as not read', async () => {
    const fake = withLockfile('go.sum');
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    const [run] = lockRuns(fake);
    expect(output(run ?? {}).title).toBe('1 lock file: 0 added, 0 removed, 0 changed; 1 not read');
    expect(output(run ?? {}).summary).toContain(
      'go.sum\n  not read: Talos does not parse its format',
    );
  });

  it("gives the reviewer's prompt the same packages, in place of the lock file's diff", async () => {
    const fake = withLockfile();
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake), deps(model));
    expect(model.prompts[0]?.user).toContain(
      [
        '(a lock file: 13 lines changed; its packages, as Talos read them at base and head:)',
        'added b 1.0.0 (required by a 2.0.0)',
        'changed a 1.0.0 → 2.0.0 (required by no other locked package)',
      ].join('\n'),
    );
  });

  it('still decides talos/review when talos/lockfiles cannot be published', async () => {
    const fake = withLockfile();
    fake.before = (call) => {
      const body = call.body;
      const named = typeof body === 'object' && body !== null && 'name' in body;
      if (named && body.name === 'talos/lockfiles') throw new TypeError('fetch failed');
    };
    const model = fakeModel(APPROVE);
    const outcomes = await reviewJobWith(jobContext(fake), deps(model));
    expect(outcomes[0]).toEqual({
      job: 'lockfiles',
      result: 'failed',
      detail: 'talos/lockfiles not published: TypeError while reading the PR',
    });
    expect(outcomes.at(-1)).toMatchObject({ job: 'review', result: 'done' });
    expect(lastCheck(fake)).toMatchObject({ name: 'talos/review', head_sha: HEAD });
    expect(model.prompts[0]?.user).toContain('added b 1.0.0 (required by a 2.0.0)');
  });

  it('shows the reviewer an unread lock file as such when reading lock files fails', async () => {
    const fake = withLockfile();
    fake.before = (call) => {
      if (call.path.startsWith('repos/o/r/contents/pnpm-lock.yaml')) throw new TypeError('timeout');
    };
    const model = fakeModel(APPROVE);
    const outcomes = await reviewJobWith(jobContext(fake), deps(model));
    expect(outcomes[0]).toMatchObject({ job: 'lockfiles', result: 'failed' });
    expect(lockRuns(fake)).toEqual([]);
    expect(model.prompts[0]?.user).toContain(
      '(a lock file: 13 lines changed; Talos did not read its packages)',
    );
    expect(lastCheck(fake)).toMatchObject({ name: 'talos/review', head_sha: HEAD });
  });

  it('publishes once per head', async () => {
    const fake = withLockfile();
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    const edited = { payload: pullPayload('edited') };
    await reviewJobWith(jobContext(fake, edited), deps(fakeModel(APPROVE)));
    expect(lockRuns(fake)).toHaveLength(1);
  });

  it('publishes nothing when the PR changes no lock file, nor in the merge queue', async () => {
    const fake = debtScenario();
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(lockRuns(fake)).toEqual([]);
    expect(fake.calls.some((c) => c.path.includes('/compare/'))).toBe(false);
    const queued = withLockfile();
    const payload = {
      action: 'checks_requested',
      merge_group: {
        head_sha: GROUP_SHA,
        head_ref: `refs/heads/gh-readonly-queue/main/pr-${PR}-${BASE}`,
        base_sha: BASE,
      },
    };
    await reviewJobWith(
      jobContext(queued, { event: 'merge_group', payload }),
      deps(fakeModel(APPROVE)),
    );
    expect(lockRuns(queued)).toEqual([]);
  });
});

describe('reviewJob on a Dependabot bump', () => {
  const DEPENDABOT = 'dependabot[bot]';
  const lock = (...specs: string[]): string =>
    [
      "lockfileVersion: '9.0'",
      'packages:',
      ...specs.map((spec) => `  ${spec}:\n    resolution: {integrity: x}`),
    ].join('\n');
  const MANIFEST_PATCH =
    '@@ -2,3 +2,3 @@\n   "dependencies": {\n-    "a": "1.2.3"\n+    "a": "1.2.4"\n   }';

  /** A Dependabot PR bumping `a` from 1.2.3 to `to` in package.json and pnpm-lock.yaml. */
  function bumpScenario(to = '1.2.4'): FakePrGitHub {
    const fake = debtScenario();
    const pull = fake.pulls.get(PR);
    if (pull !== undefined) {
      pull.user = app(DEPENDABOT);
      pull.title = `Bump a from 1.2.3 to ${to}`;
      pull.body = `Bumps a from 1.2.3 to ${to}.`;
      pull.head = { sha: HEAD, ref: `dependabot/npm_and_yarn/a-${to}` };
    }
    fake.files.set(PR, [
      {
        filename: 'package.json',
        status: 'modified',
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: MANIFEST_PATCH,
      },
      { filename: 'pnpm-lock.yaml', status: 'modified', additions: 2, deletions: 2, changes: 4 },
    ]);
    fake.commits.set(PR, [
      { sha: HEAD, verified: true, author: app(DEPENDABOT), committer: app(DEPENDABOT) },
    ]);
    fake.closing.set(PR, []);
    fake.contents.set(`${BASE}:pnpm-lock.yaml`, lock('a@1.2.3'));
    fake.contents.set(`${HEAD}:pnpm-lock.yaml`, lock(`a@${to}`));
    return fake;
  }

  const queue = {
    event: 'merge_group',
    payload: {
      action: 'checks_requested',
      merge_group: {
        head_sha: GROUP_SHA,
        head_ref: `refs/heads/gh-readonly-queue/main/pr-${PR}-${BASE}`,
        base_sha: BASE,
      },
    },
  };

  const approvedHead = {
    user: app(REVIEWER),
    state: 'APPROVED',
    commit_id: HEAD,
    submitted_at: '2026-10-23T11:00:00Z',
    body: 'talos-review/1 verdict=APPROVE round=1 findings=0\n\nok',
  };

  it("waits for the owner on a commit made through the API in Dependabot's name", async () => {
    const fake = bumpScenario();
    fake.commits.set(PR, [
      { sha: HEAD, verified: true, author: app(DEPENDABOT), committer: person('web-flow') },
    ]);
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(lastCheck(fake)).toMatchObject({ head_sha: HEAD, status: 'in_progress' });
    expect(output(lastCheck(fake)).summary).toContain(
      "- [ ] 1 of 1 commits are not Dependabot's with a verified signature",
    );
  });

  it('waits for the owner on a grouped update with a manifest beside no changed lock file', async () => {
    const fake = bumpScenario();
    const tools = {
      filename: 'tools/package.json',
      status: 'modified',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: '@@ -2 +2 @@\n-    "b": "^1.0.0"\n+    "b": "^2.0.0"',
    };
    fake.files.set(PR, [...(fake.files.get(PR) ?? []), tools]);
    fake.pulls.get(PR)!.changed_files = 3;
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(lastCheck(fake)).toMatchObject({ head_sha: HEAD, status: 'in_progress' });
    expect(output(lastCheck(fake)).summary).toContain(
      '- [ ] touches other files: tools/package.json',
    );
  });

  it('passes a patch bump the reviewer approved, without the owner', async () => {
    const fake = bumpScenario();
    const outcomes = await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(outcomes.at(-1)).toEqual({
      job: 'review',
      result: 'done',
      detail: `talos/review pass on #${PR}`,
    });
    const check = lastCheck(fake);
    expect(check).toMatchObject({ head_sha: HEAD, conclusion: 'success' });
    const { title, summary } = output(check);
    expect(title).toBe('Passes as a Dependabot patch or minor bump, without the owner');
    expect(summary.split('\n').slice(-11)).toEqual([
      'Without the owner, a Dependabot patch or minor bump lands when all of these hold:',
      '',
      '- [x] opened by dependabot[bot]',
      "- [x] every commit is Dependabot's, with a verified signature",
      '- [x] touches only lock files Talos reads and their manifests',
      '- [x] Talos read every lock file it changes',
      '- [x] its lock files move only patch or minor versions, and what those require',
      '- [x] the reviewer approved the head',
      '- [x] touches no protected path',
      '- [x] not the Talos repository',
      '- [x] the repository is on a channel',
    ]);
    expect(summary).toContain('- [ ] closes 0 issues; debt and chore work closes exactly one');
  });

  it('lists the Dependabot conditions unmet on any other PR', async () => {
    const fake = debtScenario();
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    const { summary } = output(lastCheck(fake));
    expect(summary).toContain('- [ ] opened by thea-svp[bot], not Dependabot');
    expect(summary).toContain('- [ ] touches other files: src/a/util.ts, src/a/util.test.ts');
  });

  const waits = async (fake: FakePrGitHub): Promise<void> => {
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(lastCheck(fake)).toMatchObject({ head_sha: HEAD, status: 'in_progress' });
    expect(lastCheck(fake)).not.toHaveProperty('conclusion');
  };

  it('waits for the owner on a major bump, saying which condition is unmet', async () => {
    const fake = bumpScenario('2.0.0');
    await waits(fake);
    const { title, summary } = output(lastCheck(fake));
    expect(title).toBe("Waits for the owner's approval");
    expect(summary).toContain(
      '- [ ] moves more than a patch or minor bump: a 1.2.3 → 2.0.0 is not a patch or minor move',
    );
  });

  it('waits for the owner on a minor bump below 1.0.0', async () => {
    const fake = bumpScenario('0.5.0');
    fake.contents.set(`${BASE}:pnpm-lock.yaml`, lock('a@0.4.1'));
    await waits(fake);
  });

  it('waits for the owner on a commit by anyone else', async () => {
    const fake = bumpScenario();
    fake.pulls.get(PR)!.commits = 2;
    fake.commits.set(PR, [
      ...(fake.commits.get(PR) ?? []),
      { sha: 'e'.repeat(40), verified: true, author: person(OWNER), committer: person(OWNER) },
    ]);
    await waits(fake);
  });

  it('waits for the owner on a commit Dependabot authored that a person committed', async () => {
    const fake = bumpScenario();
    fake.commits.set(PR, [
      { sha: HEAD, verified: true, author: app(DEPENDABOT), committer: person(OWNER) },
    ]);
    await waits(fake);
  });

  it('waits for the owner on a commit Dependabot authored but did not sign', async () => {
    const fake = bumpScenario();
    fake.commits.set(PR, [
      { sha: HEAD, verified: false, author: app(DEPENDABOT), committer: app(DEPENDABOT) },
    ]);
    await waits(fake);
  });

  it('waits for the owner when GitHub lists fewer files than the PR changes', async () => {
    const fake = bumpScenario();
    fake.pulls.get(PR)!.changed_files = 4;
    await waits(fake);
    const { summary } = output(lastCheck(fake));
    expect(summary).toContain('- [ ] touches other files: 2 changed files GitHub did not list');
    const one = bumpScenario();
    one.pulls.get(PR)!.changed_files = 3;
    await waits(one);
    expect(output(lastCheck(one)).summary).toContain(
      '- [ ] touches other files: 1 changed file GitHub did not list',
    );
  });

  it('waits for the owner on a workflow beside the lock file', async () => {
    const fake = bumpScenario();
    const workflow = {
      filename: '.github/workflows/ci.yml',
      status: 'modified',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: '@@ -1 +1 @@\n-uses: a@v1\n+uses: a@v2',
    };
    fake.files.set(PR, [...(fake.files.get(PR) ?? []), workflow]);
    fake.pulls.get(PR)!.changed_files = 3;
    await waits(fake);
  });

  it('fails in the merge queue when the lock files cannot be read there', async () => {
    const fake = bumpScenario();
    fake.reviews.set(PR, [approvedHead]);
    fake.before = (call) => {
      if (call.path.startsWith('repos/o/r/compare/')) throw new TypeError('timeout');
    };
    await reviewJobWith(jobContext(fake, queue), deps(fakeModel(APPROVE)));
    expect(lastCheck(fake)).toMatchObject({ head_sha: GROUP_SHA, conclusion: 'failure' });
  });

  it('passes in the merge queue, reading the lock files again without publishing them', async () => {
    const fake = bumpScenario();
    fake.reviews.set(PR, [approvedHead]);
    const outcomes = await reviewJobWith(jobContext(fake, queue), deps(fakeModel(APPROVE)));
    expect(outcomes).toEqual([
      { job: 'review', result: 'done', detail: `talos/review pass on #${PR} in the merge queue` },
    ]);
    expect(lastCheck(fake)).toMatchObject({ head_sha: GROUP_SHA, conclusion: 'success' });
    expect(fake.calls.some((c) => c.path.includes('/compare/'))).toBe(true);
    const runs = fake.bodies('POST', 'repos/o/r/check-runs').map((run) => run.name);
    expect(runs).not.toContain('talos/lockfiles');
  });
});

describe('reviewJob on a merge group', () => {
  const groupPayload = (action = 'checks_requested') => ({
    action,
    merge_group: {
      head_sha: GROUP_SHA,
      head_ref: `refs/heads/gh-readonly-queue/main/pr-${PR}-${BASE}`,
      base_sha: BASE,
      base_ref: 'refs/heads/main',
    },
    repository: { full_name: 'o/r', default_branch: 'main' },
  });

  it("recomputes for the PR and posts on the group's head, reading talos.yml there", async () => {
    const fake = debtScenario();
    fake.reviews.set(PR, [
      {
        user: app(REVIEWER),
        state: 'APPROVED',
        commit_id: HEAD,
        submitted_at: '2026-10-23T11:00:00Z',
        body: 'talos-review/1 verdict=APPROVE round=1 findings=0\n\nok',
      },
    ]);
    fake.contents.set(`${BASE}:.github/CODEOWNERS`, `* @${OWNER}\n`);
    const model = fakeModel(APPROVE);
    const ctx = jobContext(fake, { event: 'merge_group', payload: groupPayload() });
    const outcomes = await reviewJobWith(ctx, deps(model));
    expect(outcomes).toEqual([
      { job: 'review', result: 'done', detail: `talos/review pass on #${PR} in the merge queue` },
    ]);
    expect(model.prompts).toEqual([]);
    expect(ctx.configRefs).toEqual([GROUP_SHA]);
    expect(lastCheck(fake)).toMatchObject({ head_sha: GROUP_SHA, conclusion: 'success' });
    expect(
      fake.calls.some((c) => c.path === `repos/o/r/contents/.github/CODEOWNERS?ref=${BASE}`),
    ).toBe(true);
  });

  it('fails rather than waits in the queue', async () => {
    const fake = debtScenario();
    const ctx = jobContext(fake, { event: 'merge_group', payload: groupPayload() });
    await reviewJobWith(ctx, deps(fakeModel(APPROVE)));
    expect(lastCheck(fake)).toMatchObject({ head_sha: GROUP_SHA, conclusion: 'failure' });
    expect(submitted(fake)).toEqual([]);
  });

  it('ignores a destroyed group', async () => {
    const fake = debtScenario();
    const ctx = jobContext(fake, { event: 'merge_group', payload: groupPayload('destroyed') });
    expect(await reviewJobWith(ctx, deps(fakeModel(APPROVE)))).toEqual([
      { job: 'review', result: 'skipped', detail: 'merge_group destroyed' },
    ]);
    expect(fake.calls).toEqual([]);
  });
});

describe('reviewJob refuses', () => {
  it('reviews by strangers and by the reviewer itself, before any call', async () => {
    for (const [login, association, detail] of [
      ['stranger', 'NONE', 'review author not trusted'],
      [REVIEWER, 'NONE', "the reviewer's own review"],
    ] as const) {
      const fake = debtScenario();
      const ctx = jobContext(fake, {
        event: 'pull_request_review',
        payload: reviewPayload(login, association),
      });
      expect(await reviewJobWith(ctx, deps(fakeModel(APPROVE)))).toEqual([
        { job: 'review', result: 'skipped', detail },
      ]);
      expect(fake.calls).toEqual([]);
    }
  });

  it('the analyze phase, and an act phase without the reviewer token', async () => {
    const fake = debtScenario();
    expect(
      await reviewJobWith(jobContext(fake, { phase: 'analyze' }), deps(fakeModel(APPROVE))),
    ).toEqual([{ job: 'review', result: 'skipped', detail: 'runs in the act phase' }]);
    const { gh: _gh, ...withoutToken } = jobContext(fake);
    expect(await reviewJobWith(withoutToken, deps(fakeModel(APPROVE)))).toEqual([
      { job: 'review', result: 'failed', detail: 'no reviewer token' },
    ]);
    expect(fake.calls).toEqual([]);
  });
});

describe('routeEvent', () => {
  it('reviews the PR actions that change what it judges', () => {
    for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'edited']) {
      expect(routeEvent('pull_request_target', pullPayload(action), WHO)).toEqual({
        target: { pr: PR, sha: HEAD, group: undefined },
      });
    }
    expect(routeEvent('pull_request_target', pullPayload('labeled'), WHO)).toEqual({
      skip: 'pull_request_target labeled',
    });
  });

  it('admits reviews from the owner, members, collaborators and Thea', () => {
    for (const [login, association] of [
      [OWNER, 'OWNER'],
      ['member', 'MEMBER'],
      ['helper', 'COLLABORATOR'],
      [THEA, 'NONE'],
    ] as const) {
      expect(
        routeEvent('pull_request_review', reviewPayload(login, association), WHO),
      ).toHaveProperty('target');
    }
  });

  it('skips unreadable payloads and other events', () => {
    expect(routeEvent('pull_request_target', {}, WHO)).toEqual({
      skip: 'unreadable pull_request_target payload',
    });
    expect(routeEvent('pull_request_review', { action: 'submitted' }, WHO)).toEqual({
      skip: 'unreadable pull_request_review payload',
    });
    expect(routeEvent('merge_group', { merge_group: {} }, WHO)).toEqual({
      skip: 'unreadable merge_group payload',
    });
    expect(routeEvent('issues', {}, WHO)).toEqual({ skip: 'no review on issues' });
  });

  it('skips a merge group whose branch names no PR', () => {
    const payload = {
      action: 'checks_requested',
      merge_group: { head_sha: GROUP_SHA, head_ref: 'refs/heads/main', base_sha: BASE },
    };
    expect(routeEvent('merge_group', payload, WHO)).toEqual({
      skip: 'the merge group names no PR',
    });
  });
});

describe('pullOfQueueRef', () => {
  it("reads the PR from the queue's branch, whatever the base is called", () => {
    expect(pullOfQueueRef(`refs/heads/gh-readonly-queue/main/pr-20-${BASE}`)).toBe(20);
    expect(pullOfQueueRef(`gh-readonly-queue/release/2.x/pr-7-${BASE}`)).toBe(7);
    expect(
      pullOfQueueRef(`refs/heads/gh-readonly-queue/main/pr-20-${BASE.slice(0, 7)}`),
    ).toBeUndefined();
    expect(pullOfQueueRef(`refs/heads/feature/pr-20-${BASE}`)).toBeUndefined();
    expect(pullOfQueueRef(`refs/heads/gh-readonly-queue/main/pr-0-${BASE}`)).toBeUndefined();
  });
});

const UTIL_LIKE = '@@ -1 +1 @@\n-const x = 1;\n+const x = 2;';

describe('reviewJob as shipped', () => {
  it('reads the rubric from the assets and the guard list from the packs', async () => {
    const shipped = defaultReviewDeps({});
    expect(await shipped.rubric()).toContain('# Review a pull request');
    expect(await shipped.engineering()).toContain('# Engineering standard');
    expect(shipped.extensions).toEqual(
      expect.arrayContaining(['eslint.project.js', 'tsconfig.json']),
    );
  });

  it('keeps the signature the dispatcher calls', async () => {
    expect(await reviewJob(jobContext(debtScenario(), { phase: 'analyze' }))).toEqual([
      { job: 'review', result: 'skipped', detail: 'runs in the act phase' },
    ]);
  });
});

describe('reviewJob where the base branch has no talos.yml', () => {
  /** The repository before its adoption lands: `talos.yml` read through the API, as shipped. */
  function unadopted(overrides: Parameters<typeof jobContext>[1] = {}) {
    const fake = debtScenario();
    fake.contents.delete('main:talos.yml');
    fake.contents.delete(`${BASE}:talos.yml`);
    const ctx = jobContext(fake, {
      config: (ref) => configAt(fake.client(), 'o/r', ref),
      ...overrides,
    });
    return { fake, ctx };
  }

  it('ends skipped with a neutral talos/review naming the cause, never failed', async () => {
    const { fake, ctx } = unadopted();
    const model = fakeModel(APPROVE);
    expect(await reviewJobWith(ctx, deps(model))).toEqual([
      {
        job: 'review',
        result: 'skipped',
        detail: 'talos.yml is not on the base branch: the repository is not adopted',
      },
    ]);
    const check = lastCheck(fake);
    expect(check).toMatchObject({ name: 'talos/review', head_sha: HEAD, conclusion: 'neutral' });
    expect(output(check).title).toBe('Not adopted: talos.yml is not on main');
    expect(output(check).summary).toContain('main has no talos.yml');
    expect(model.prompts).toEqual([]);
    expect(submitted(fake)).toEqual([]);
  });

  it("explains that the PR adding talos.yml is the adoption PR, which needs the owner's merge", async () => {
    const { fake, ctx } = unadopted();
    fake.contents.set(`${HEAD}:talos.yml`, 'name: Loose\nprefix: L\n');
    const model = fakeModel(APPROVE);
    expect(await reviewJobWith(ctx, deps(model))).toEqual([
      {
        job: 'review',
        result: 'skipped',
        detail: "talos.yml is not on the base branch: this adoption PR needs the owner's merge",
      },
    ]);
    const check = lastCheck(fake);
    expect(check).toMatchObject({ name: 'talos/review', head_sha: HEAD, conclusion: 'neutral' });
    expect(output(check).title).toBe("Adoption PR: it needs the owner's merge");
    expect(output(check).summary).toContain('main has no talos.yml yet, and this PR adds it.');
    expect(output(check).summary).toContain('the owner reviews the adoption PR and merges it');
    expect(model.prompts).toEqual([]);
    expect(submitted(fake)).toEqual([]);
  });

  it("leaves the act job no failed outcome on any PR, the adoption PR's included", async () => {
    for (const adds of [false, true]) {
      const { fake, ctx } = unadopted();
      if (adds) fake.contents.set(`${HEAD}:talos.yml`, 'name: Loose\nprefix: L\n');
      const outcomes = await runJobs(ctx, {
        review: (job) => reviewJobWith(job, deps(fakeModel(APPROVE))),
        labels: () => Promise.resolve([]),
      });
      expect(outcomes.map((o) => `${o.job} ${o.result}`)).toEqual(['review skipped']);
      expect(outcomes[0]?.detail).toMatch(/^talos\.yml is not on the base branch: /);
      expect(lastCheck(fake).conclusion).toBe('neutral');
    }
  });

  it('ends neutral in the merge queue too, on the group head', async () => {
    const payload = {
      action: 'checks_requested',
      merge_group: {
        head_sha: GROUP_SHA,
        head_ref: `refs/heads/gh-readonly-queue/main/pr-${PR}-${BASE}`,
        base_sha: BASE,
      },
    };
    const { fake, ctx } = unadopted({ event: 'merge_group', payload });
    const outcomes = await reviewJobWith(ctx, deps(fakeModel(APPROVE)));
    expect(outcomes.map((o) => o.result)).toEqual(['skipped']);
    expect(lastCheck(fake)).toMatchObject({ head_sha: GROUP_SHA, conclusion: 'neutral' });
  });

  it('still fails when the base has a talos.yml it cannot read', async () => {
    const { fake, ctx } = unadopted();
    fake.contents.set('main:talos.yml', 'prefix: [');
    await expect(reviewJobWith(ctx, deps(fakeModel(APPROVE)))).rejects.toBeInstanceOf(ConfigError);
    expect(lastCheck(fake).conclusion).toBe('failure');
  });

  it('still fails when the merge group removes the talos.yml its base has', async () => {
    const payload = {
      action: 'checks_requested',
      merge_group: {
        head_sha: GROUP_SHA,
        head_ref: `refs/heads/gh-readonly-queue/main/pr-${PR}-${BASE}`,
        base_sha: BASE,
      },
    };
    const { fake, ctx } = unadopted({ event: 'merge_group', payload });
    fake.contents.set(`${BASE}:talos.yml`, 'name: Test\nprefix: T\n');
    await expect(reviewJobWith(ctx, deps(fakeModel(APPROVE)))).rejects.toThrow(
      `talos.yml not found at ${GROUP_SHA}`,
    );
    expect(lastCheck(fake)).toMatchObject({ head_sha: GROUP_SHA, conclusion: 'failure' });
  });
});

describe('when talos/review cannot decide', () => {
  it.each([
    ['an invalid talos.yml', new ConfigError('prefix: must be capitals'), 'talos.yml is invalid'],
    ['an unexpected error', new TypeError('x is undefined'), 'TypeError while reading the PR'],
    ['a thrown value', { reason: 'boom' }, 'an error while reading the PR'],
  ])('says so for %s, without its message', async (_name, error, detail) => {
    const fake = debtScenario();
    const thrown: unknown = error;
    const ctx = jobContext(fake, {
      config: async () => {
        await Promise.resolve();
        throw thrown;
      },
    });
    await expect(reviewJobWith(ctx, deps(fakeModel(APPROVE)))).rejects.toBe(error);
    expect(output(lastCheck(fake)).summary.split('\n')[0]).toBe(detail);
  });

  it('says so for a response of the wrong shape', async () => {
    const fake = debtScenario();
    const odd: typeof fetch = (input, init) =>
      urlOf(input).endsWith(`/pulls/${PR}`)
        ? Promise.resolve(
            new Response('{"number":"twenty"}', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          )
        : fake.fetch(input, init);
    const ctx = jobContext(fake, { gh: github(REVIEWER, { fetch: odd }) });
    await expect(reviewJobWith(ctx, deps(fakeModel(APPROVE)))).rejects.toThrow();
    expect(output(lastCheck(fake)).summary.split('\n')[0]).toBe(
      'a response from GitHub had an unexpected shape',
    );
  });

  it('never reads unreadable agent settings as off', async () => {
    const fake = debtScenario();
    fake.failures.set('GET repos/o/r/properties/values', 403);
    const model = fakeModel(APPROVE);
    await expect(reviewJobWith(jobContext(fake), deps(model))).rejects.toMatchObject({
      status: 403,
    });
    expect(model.prompts).toEqual([]);
    expect(lastCheck(fake).conclusion).toBe('failure');
  });

  it('still rethrows when even the red check fails', async () => {
    const fake = debtScenario();
    fake.failures.set(`GET repos/o/r/pulls/${PR}`, 502);
    fake.failures.set('POST repos/o/r/check-runs', 403);
    await expect(reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)))).rejects.toMatchObject({
      status: 502,
    });
  });
});

describe('reviewJob without a single debt issue', () => {
  it('fails a PR that closes no issue, and holds every file outside a scope', async () => {
    const fake = debtScenario();
    fake.closing.set(PR, []);
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    const { title, summary } = output(lastCheck(fake));
    expect(title).toBe('Fails: branch T-12 closes no issue; it must close #12 only');
    expect(summary).toContain('- [ ] closes 0 issues; debt and chore work closes exactly one');
    expect(summary).toContain(
      '- [ ] touches files its issue does not name: src/a/util.ts, src/a/util.test.ts',
    );
  });

  it('holds an issue with two type labels to the owner', async () => {
    const fake = debtScenario();
    const issue = fake.issues.get(ISSUE);
    if (issue !== undefined) issue.labels = ['chore', 'feature'];
    await reviewJobWith(jobContext(fake), deps(fakeModel(APPROVE)));
    expect(output(lastCheck(fake)).summary).toContain(
      '- [ ] no record of who labelled #12 no single type',
    );
  });

  it('stops at a needs-human label on the PR itself', async () => {
    const fake = debtScenario();
    fake.pulls.get(PR)?.labels.push('needs-human');
    const model = fakeModel(APPROVE);
    await reviewJobWith(jobContext(fake), deps(model));
    expect(model.prompts).toEqual([]);
    expect(lastCheck(fake).conclusion).toBe('failure');
  });

  it('labels the PR when a sixth request has no issue to label', async () => {
    const fake = debtScenario();
    fake.closing.set(PR, []);
    const earlier = (round: number) => ({
      user: app(REVIEWER),
      state: 'CHANGES_REQUESTED',
      commit_id: `${round}`.repeat(40),
      submitted_at: `2026-10-2${round}T10:00:00Z`,
      body: `talos-review/1 verdict=REQUEST_CHANGES round=${round} findings=1`,
    });
    fake.reviews.set(PR, [earlier(1), earlier(2), earlier(3), earlier(4), earlier(5)]);
    fake.issues.set(PR, { number: PR, title: 'the PR', body: '', labels: [], events: [] });
    const model = fakeModel({
      ok: true,
      answer: { verdict: 'REQUEST_CHANGES', summary: 'x', comments: [] },
    });
    await reviewJobWith(jobContext(fake), deps(model));
    expect(fake.bodies('POST', `repos/o/r/issues/${PR}/labels`)).toEqual([
      { labels: ['needs-human'] },
    ]);
  });
});
