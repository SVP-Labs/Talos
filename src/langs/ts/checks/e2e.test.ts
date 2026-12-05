import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  errorLine,
  failureFindings,
  parseJunitFailures,
  playwrightSuites,
  playwrightTool,
} from './e2e.js';
import { parseConfig } from '../../../config/load.js';
import { EngineError } from '../../../core/check.js';
import { repoFacts } from '../../../repo/facts.js';
import { tempRepo } from '../../../testing/engine.js';

/** Recorded from @playwright/test 1.56.1 --reporter=junit, one test failing. */
const RECORDED = `<testsuites id="" name="" tests="2" failures="1" skipped="0" errors="0" time="0.74">
<testsuite name="home.spec.ts" timestamp="2026-10-23T11:46:10.340Z" hostname="" tests="2" failures="1" skipped="0" time="0.018" errors="0">
<testcase name="adds up" classname="home.spec.ts" time="0.013">
</testcase>
<testcase name="fails on purpose" classname="home.spec.ts" time="0.005">
<failure message="home.spec.ts:7:1 fails on purpose" type="FAILURE">
<![CDATA[  home.spec.ts:7:1 › fails on purpose ─────────────

    Error: expect(received).toBe(expected) // Object.is equality

    Expected: 3
    Received: 2
]]>
</failure>
</testcase>
</testsuite>
</testsuites>`;

/** A Playwright failure body for a locator that never showed, as the JUnit reporter writes it. */
const LOCATOR_BODY = `  walking-skeleton.spec.ts:4:1 › signs in and sees the inbox ─────────────

    Error: expect(locator).toBeVisible() failed

    Locator:  getByRole('heading', { name: 'Inbox' })
    Expected: visible
    Received: <element(s) not found>
    Timeout:  5000ms

    Call log:
      - Expect "toBeVisible" with timeout 5000ms
      - waiting for getByRole('heading', { name: 'Inbox' })


      21 |   await page.getByRole('button', { name: 'Sign in' }).click();
    > 22 |   await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
         |                                                              ^
      23 | });

        at /home/runner/work/web/e2e/walking-skeleton.spec.ts:22:62
        at helper (/home/runner/work/web/e2e/steps.ts:9:3)
`;

/** A JUnit report of one failed test, `t` in walking-skeleton.spec.ts. */
function report(summary: string, body: string): string {
  return (
    `<testsuites><testsuite name="s"><testcase name="t" classname="walking-skeleton.spec.ts">` +
    `<failure message="${summary}"><![CDATA[${body}]]></failure></testcase></testsuite></testsuites>`
  );
}

function context(yml: string, files: readonly string[]) {
  const config = parseConfig(yml);
  const component = config.components[0];
  return {
    facts: repoFacts(files, []),
    config,
    side: 'alone' as const,
    tiers: ['head' as const],
    ...(component === undefined ? {} : { component }),
  };
}

describe('playwrightSuites', () => {
  const yml =
    'name: T\nprefix: T\ncomponents: [{ lang: ts }]\ntests: { full: [apps/web/e2e, apps/hub/test/db] }\n';

  it('finds the nearest Playwright config for each tests.full path', () => {
    const ctx = context(yml, [
      'apps/web/playwright.config.ts',
      'apps/web/e2e/home.spec.ts',
      'apps/hub/test/db/a.test.ts',
    ]);
    expect(playwrightSuites(ctx)).toEqual([
      { path: 'apps/web/e2e', config: 'apps/web/playwright.config.ts' },
    ]);
  });

  it('finds none without a Playwright config', () => {
    expect(playwrightSuites(context(yml, ['apps/web/e2e/home.spec.ts']))).toEqual([]);
  });
});

describe('playwrightTool', () => {
  const manifest = (version: string): string =>
    JSON.stringify({ version, bin: { playwright: 'cli.js' } });
  const suite = { path: 'apps/web/e2e', config: 'apps/web/playwright.config.ts' };
  const ctx = (root: string) => ({
    root,
    component: { lang: 'ts' as const, root: '.', os: ['linux' as const] },
  });

  it("finds Playwright in the workspace package holding the suite's config", async () => {
    const root = await tempRepo({
      'package.json': '{}',
      'apps/web/package.json': '{}',
      'apps/web/node_modules/@playwright/test/package.json': manifest('1.56.1'),
    });
    expect((await playwrightTool(ctx(root), suite)).script).toBe(
      join(root, 'apps/web/node_modules/@playwright/test/cli.js'),
    );
  });

  it('looks upward from that package, to the one the workspace hoists', async () => {
    const root = await tempRepo({
      'apps/web/package.json': '{}',
      'node_modules/playwright/package.json': manifest('1.56.1'),
    });
    expect((await playwrightTool(ctx(root), suite)).script).toBe(
      join(root, 'node_modules/playwright/cli.js'),
    );
  });

  it('names the fix when no package up from the config has it', async () => {
    const root = await tempRepo({ 'apps/web/package.json': '{}' });
    await expect(playwrightTool(ctx(root), suite)).rejects.toThrow(EngineError);
  });
});

describe('parseJunitFailures', () => {
  it('reads the failed tests with where they failed and the error', () => {
    expect(parseJunitFailures(RECORDED)).toEqual([
      {
        name: 'fails on purpose',
        file: 'home.spec.ts',
        line: 7,
        message: 'Error: expect(received).toBe(expected) // Object.is equality',
      },
    ]);
  });

  it("places a failure at its spec's first frame rather than at the test", () => {
    expect(parseJunitFailures(report('walking-skeleton.spec.ts:4:1 t', LOCATOR_BODY))).toEqual([
      expect.objectContaining({ file: 'walking-skeleton.spec.ts', line: 22 }),
    ]);
  });

  it('takes the line from the frame when the summary names no place', () => {
    expect(parseJunitFailures(report('t', LOCATOR_BODY))).toEqual([
      expect.objectContaining({ file: 'walking-skeleton.spec.ts', line: 22 }),
    ]);
  });

  it("keeps the test's line when the first frame is in another file", () => {
    const body = 'Error: boom\n  at helper (/w/e2e/steps.ts:9:3)\n';
    expect(parseJunitFailures(report('walking-skeleton.spec.ts:4:1 t', body))).toEqual([
      expect.objectContaining({ file: 'walking-skeleton.spec.ts', line: 4 }),
    ]);
  });

  it('reads a passing report as no failure', () => {
    expect(
      parseJunitFailures(
        '<testsuites><testsuite name="a"><testcase name="ok"/></testsuite></testsuites>',
      ),
    ).toEqual([]);
  });

  it('takes the error line, or else the first line', () => {
    expect(errorLine('  a › b\n\n  Error: boom\n')).toBe('Error: boom');
    expect(errorLine('\n timed out\n')).toBe('timed out');
  });

  it("adds the failing locator and the first frame to a Playwright failure's error line", () => {
    expect(errorLine(LOCATOR_BODY)).toBe(
      [
        'Error: expect(locator).toBeVisible() failed',
        "Locator:  getByRole('heading', { name: 'Inbox' })",
        'at /home/runner/work/web/e2e/walking-skeleton.spec.ts:22:62',
      ].join('\n'),
    );
  });

  it('takes a frame that names its function', () => {
    expect(errorLine('Error: boom\n  at fill (C:\\w\\e2e\\a.spec.ts:3:7)\n')).toBe(
      'Error: boom\nat fill (C:\\w\\e2e\\a.spec.ts:3:7)',
    );
  });
});

describe('failureFindings', () => {
  const yml = 'name: T\nprefix: T\ncomponents: [{ lang: ts }]\ntests: { full: [e2e] }\n';
  const ctx = context(yml, ['playwright.config.ts', 'e2e/home.spec.ts']);
  const suite = { path: 'e2e', config: 'playwright.config.ts' };

  it('places a failure at its test in the tracked spec', () => {
    const [failed] = parseJunitFailures(RECORDED);
    expect(failed && failureFindings(ctx, suite, [failed])).toEqual([
      {
        rule: 'playwright/failed',
        message:
          'The end-to-end test "fails on purpose" fails: Error: expect(received).toBe(expected) // Object.is equality',
        location: { file: 'e2e/home.spec.ts', line: 7 },
      },
    ]);
  });

  it("puts the finding on the failing frame's line, not the spec's first", () => {
    const ctx = context(yml, ['playwright.config.ts', 'e2e/walking-skeleton.spec.ts']);
    const failed = parseJunitFailures(report('t', LOCATOR_BODY));
    expect(failureFindings(ctx, suite, failed)).toMatchObject([
      { location: { file: 'e2e/walking-skeleton.spec.ts', line: 22 } },
    ]);
  });

  it('keys a failure it cannot place by suite and test', () => {
    expect(failureFindings(ctx, suite, [{ name: 'lost', message: 'x' }])).toMatchObject([
      { rule: 'playwright/failed', key: 'e2e lost' },
    ]);
  });
});
