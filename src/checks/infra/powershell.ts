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
`;

/**
 * How many times a file is analysed before its exception counts as a fault. PSScriptAnalyzer
 * 1.25.0 throws at random on files it passes on the next run, and each retry starts a fresh pwsh,
 * so no state from the run that threw carries over.
 */
export const PSSA_TRIES = 3;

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

/** A fault for the files that threw on every try, each with its exception whole. */
function failedEveryTry(failures: readonly Failure[]): EngineError {
  const each = failures.map((f) => `${f.file}:\n${f.error.trim()}`);
  const which = failures.length === 1 ? 'a file' : `${String(failures.length)} files`;
  const what = `PSScriptAnalyzer threw on ${which} on all ${String(PSSA_TRIES)} tries`;
  return new EngineError(`${what}: ${each.join('\n\n')}`);
}

/**
 * PSScriptAnalyzer from `tools.lock`, run through pwsh with the settings Talos writes into its
 * scratch directory, over every `.ps1`, `.psm1` and `.psd1` but the generated settings file. Files
 * whose analysis throws are analysed again, up to `PSSA_TRIES` runs in all.
 */
export async function powershell(ctx: CheckContext): Promise<Finding[]> {
  const files = powershellFiles(ctx.facts.files);
  if (files.length === 0) return [];
  const module = await ctx.tools.path('psscriptanalyzer');
  await writeFile(join(ctx.scratch, 'settings.psd1'), pssaSettings());
  await writeFile(join(ctx.scratch, 'analyse.ps1'), PSSA_RUNNER);
  const findings: Finding[] = [];
  let pending: readonly string[] = files;
  let failures: Failure[] = [];
  for (let tries = 0; tries < PSSA_TRIES && pending.length > 0; tries += 1) {
    const run = await analyse(ctx, module, pending);
    findings.push(...run.findings);
    failures = run.failures;
    pending = failures.map((f) => f.file);
  }
  if (failures.length > 0) throw failedEveryTry(failures);
  return findings;
}
