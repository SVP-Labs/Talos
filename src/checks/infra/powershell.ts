import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { powershellFiles } from './files.js';
import { parseJson, sentence, toolFailed } from './report.js';
import { EngineError } from '../../core/check.js';
import type { CheckContext } from '../../core/check.js';
import type { Finding } from '../../core/finding.js';
import type { ExecResult } from '../../exec/exec.js';

/**
 * PSScriptAnalyzer's settings: every rule at every severity, parse errors included, and the
 * formatting rules that are off by default, at two spaces with braces on the same line.
 */
export function pssaSettings(): string {
  return [
    '@{',
    "  Severity = @('Error', 'Warning', 'Information', 'ParseError')",
    '  IncludeDefaultRules = $true',
    '  Rules = @{',
    '    PSAvoidExclaimOperator = @{ Enable = $true }',
    '    PSAvoidSemicolonsAsLineTerminators = @{ Enable = $true }',
    '    PSPlaceCloseBrace = @{ Enable = $true; IgnoreOneLineBlock = $true }',
    '    PSPlaceOpenBrace = @{ Enable = $true; OnSameLine = $true; IgnoreOneLineBlock = $true }',
    '    PSUseConsistentIndentation = @{',
    '      Enable = $true',
    '      IndentationSize = 2',
    "      Kind = 'space'",
    "      PipelineIndentation = 'IncreaseIndentationForFirstPipeline'",
    '    }',
    '    PSUseConsistentWhitespace = @{ Enable = $true }',
    '    PSUseCorrectCasing = @{ Enable = $true }',
    '  }',
    '}',
    '',
  ].join('\n');
}

/**
 * Analyses each listed file with the module imported by path, and writes the results as JSON to
 * `$Out`, each naming the file as listed. A file whose analysis throws goes to `$Failed` with the
 * exception whole (type, message, inner exceptions and stack) and adds no results, so a retry of
 * that file cannot report any twice.
 *
 * Every `Invoke-ScriptAnalyzer` opens a pool of PowerShell sessions it never disposes, and after
 * the parameter-lookup race that pool's foreground threads can keep pwsh alive once the script
 * ends. So the runner ends the process itself, with exit code 0, only after `Set-Content` has
 * written and closed both files. Any error before that stops the script under
 * `$ErrorActionPreference = 'Stop'`, and pwsh exits non-zero.
 */
const PSSA_RUNNER = String.raw`param(
  [Parameter(Mandatory)][string] $Module,
  [Parameter(Mandatory)][string] $Settings,
  [Parameter(Mandatory)][string] $List,
  [Parameter(Mandatory)][string] $Out,
  [Parameter(Mandatory)][string] $Failed
)
$ErrorActionPreference = 'Stop'
Import-Module -Name $Module -Force
$records = [System.Collections.Generic.List[object]]::new()
$failures = [System.Collections.Generic.List[object]]::new()
foreach ($file in Get-Content -LiteralPath $List) {
  try {
    $found = @(Invoke-ScriptAnalyzer -Path $file -Settings $Settings)
  } catch {
    $failures.Add([ordered]@{ file = $file; error = $_.Exception.ToString() })
    continue
  }
  foreach ($record in $found) {
    $records.Add([ordered]@{
        rule = $record.RuleName
        file = $file
        line = $record.Line
        endLine = if ($record.Extent) { $record.Extent.EndLineNumber } else { $null }
        column = $record.Column
        message = $record.Message
      })
  }
}
ConvertTo-Json -InputObject $records.ToArray() -Depth 3 | Set-Content -LiteralPath $Out -Encoding utf8
ConvertTo-Json -InputObject $failures.ToArray() -Depth 3 | Set-Content -LiteralPath $Failed -Encoding utf8
[System.Environment]::Exit(0)
`;

/**
 * How many runs a file gets while it throws nothing but the parameter-lookup race: the first and
 * two retries. Each fresh pwsh hits the race independently of the runs before it.
 */
export const PSSA_ATTEMPTS = 3;

const failure = z.object({ file: z.string(), error: z.string() });

type Failure = z.infer<typeof failure>;

const record = z.object({
  rule: z.string(),
  file: z.string(),
  line: z.number().int(),
  endLine: z.number().int().nullable(),
  column: z.number().int().nullable(),
  message: z.string(),
});

function docsFor(rule: string): string | undefined {
  return rule.startsWith('PS')
    ? `https://learn.microsoft.com/powershell/utility-modules/psscriptanalyzer/rules/${rule.slice(2)}`
    : undefined;
}

/** The runner's JSON as findings. */
export function parsePssa(text: string): Finding[] {
  const parsed = z.array(record).safeParse(parseJson(text, 'PSScriptAnalyzer'));
  if (!parsed.success) throw new EngineError('PSScriptAnalyzer wrote JSON Talos cannot read');
  return parsed.data.map((r) => {
    const docs = docsFor(r.rule);
    return {
      rule: `psscriptanalyzer/${r.rule}`,
      message: sentence(r.message),
      location: {
        file: r.file,
        line: r.line,
        ...(r.endLine !== null && r.endLine > r.line ? { endLine: r.endLine } : {}),
        ...(r.column === null ? {} : { column: r.column }),
      },
      ...(docs === undefined ? {} : { docs }),
    };
  });
}

async function pwsh(ctx: CheckContext, args: readonly string[]): Promise<ExecResult> {
  try {
    return await ctx.exec('pwsh', args, {
      cwd: ctx.root,
      env: { NO_COLOR: '1', POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off' },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new EngineError(`infra/powershell needs PowerShell 7 (pwsh) on PATH: ${reason}`);
  }
}

/** The runner's list of files whose analysis threw. */
function parseFailures(text: string): Failure[] {
  const parsed = z.array(failure).safeParse(parseJson(text, 'PSScriptAnalyzer'));
  if (!parsed.success) throw new EngineError('PSScriptAnalyzer wrote failures Talos cannot read');
  return parsed.data;
}

/** One pwsh run of the runner over `files`: the findings, and the files whose analysis threw. */
async function analyse(
  ctx: CheckContext,
  module: string,
  files: readonly string[],
): Promise<{ findings: Finding[]; failures: Failure[] }> {
  const at = (name: string): string => join(ctx.scratch, name);
  await Promise.all([rm(at('out.json'), { force: true }), rm(at('failed.json'), { force: true })]);
  await writeFile(at('files.txt'), `${files.join('\n')}\n`);
  const args = ['-NoProfile', '-NonInteractive', '-File', at('analyse.ps1'), '-Module', module];
  const more = ['-Settings', at('settings.psd1'), '-List', at('files.txt')];
  const out = ['-Out', at('out.json'), '-Failed', at('failed.json')];
  const result = await pwsh(ctx, [...args, ...more, ...out]);
  if (result.code !== 0) throw toolFailed('PSScriptAnalyzer', result);
  const read = (name: string): Promise<string> => readFile(at(name), 'utf8').catch(() => '');
  const [records, failed] = await Promise.all([read('out.json'), read('failed.json')]);
  return { findings: parsePssa(records), failures: parseFailures(failed) };
}

/** An exception's first line, as `Exception.ToString()` prints it: its type and message. */
function headline(error: string): string {
  return (error.trim().split(/\r?\n/)[0] ?? '').trim();
}

/**
 * Whether an exception is PSScriptAnalyzer's parameter-lookup race rather than a verdict on the
 * file. Its rules run on worker threads and read `CommandInfo.Parameters` of commands it looked up
 * in PowerShell sessions of its own. For a cmdlet with dynamic parameters PowerShell hands that
 * read to the session's own thread through an engine event, and when that hand-off comes back
 * empty the getter dereferences the missing metadata: a null reference thrown by
 * `CommandInfo.get_Parameters()` itself, on a file that analyses cleanly in a fresh pwsh. Nothing
 * else is taken for it.
 */
export function isParameterRace(error: string): boolean {
  const [type, top] = error.trim().split(/\r?\n/);
  return (
    type?.startsWith('System.NullReferenceException:') === true &&
    top?.trim() === 'at System.Management.Automation.CommandInfo.get_Parameters()'
  );
}

/**
 * A fault naming each file with its exception's type and message first, so a clipped reason still
 * says what was thrown where, then each exception whole.
 */
function threw(failures: readonly Failure[], when: string): EngineError {
  const which = failures.length === 1 ? 'a file' : `${String(failures.length)} files`;
  const named = failures.map((f) => `${f.file}: ${headline(f.error)}`).join('; ');
  const whole = failures.map((f) => `${f.file}:\n${f.error.trim()}`).join('\n\n');
  return new EngineError(`PSScriptAnalyzer threw on ${which}${when}: ${named}\n\n${whole}`);
}

/**
 * PSScriptAnalyzer from `tools.lock`, run through pwsh with the settings Talos writes into its
 * scratch directory, over every `.ps1`, `.psm1` and `.psd1` but the generated settings file.
 *
 * A file whose analysis throws is a fault, but for PSScriptAnalyzer's parameter-lookup race: when
 * every file that threw hit only that, those files are analysed again in a fresh pwsh, which shares
 * no state with the run that threw, up to `PSSA_ATTEMPTS` runs in all. Each retry is a warning
 * naming the file, the attempt and the exception. Any other exception, on any run, is a fault at
 * once, and so is the race on the last attempt.
 */
export async function powershell(ctx: CheckContext): Promise<Finding[]> {
  const files = powershellFiles(ctx.facts.files);
  if (files.length === 0) return [];
  const module = await ctx.tools.path('psscriptanalyzer');
  await writeFile(join(ctx.scratch, 'settings.psd1'), pssaSettings());
  await writeFile(join(ctx.scratch, 'analyse.ps1'), PSSA_RUNNER);
  const findings: Finding[] = [];
  let pending: readonly string[] = files;
  for (let attempt = 1; ; attempt += 1) {
    const run = await analyse(ctx, module, pending);
    findings.push(...run.findings);
    if (run.failures.length === 0) return findings;
    const on = attempt === 1 ? '' : ` on attempt ${String(attempt)}`;
    if (!run.failures.every((f) => isParameterRace(f.error))) throw threw(run.failures, on);
    if (attempt >= PSSA_ATTEMPTS) throw threw(run.failures, ` on all ${String(attempt)} attempts`);
    const of = `attempt ${String(attempt)} of ${String(PSSA_ATTEMPTS)}`;
    for (const f of run.failures) {
      const what = `PSScriptAnalyzer's parameter-lookup race on ${f.file}, ${of}`;
      ctx.log.warn(`infra/powershell: ${what}, analysing it again: ${headline(f.error)}`);
    }
    pending = run.failures.map((f) => f.file);
  }
}
