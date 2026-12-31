import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PSSA_ATTEMPTS,
  isParameterRace,
  parsePssa,
  powershell,
  pssaSettings,
} from './powershell.js';
import { infraContext, ok, recording } from './test/context.js';
import type { Call } from './test/context.js';
import { EngineError } from '../../core/check.js';
import type { CheckContext } from '../../core/check.js';
import { silentLogger } from '../../core/log.js';
import { VERDICT_CAPS } from '../../engine/verdict-caps.js';
import { ExecError } from '../../exec/exec.js';
import type { Exec, ExecResult } from '../../exec/exec.js';

/** Talos's runner over PSScriptAnalyzer 1.25.0 in pwsh 7.6.8, messages as printed. */
const RECORDED = JSON.stringify([
  {
    rule: 'PSAvoidUsingWriteHost',
    file: 'scripts/install.ps1',
    line: 3,
    endLine: 3,
    column: 5,
    message:
      "File 'install.ps1' uses Write-Host. Avoid using Write-Host because it might not work in all hosts, does not work when there is no host, and (prior to PS 5.0) cannot be suppressed, captured, or redirected. Instead, use Write-Output, Write-Verbose, or Write-Information.",
  },
  {
    rule: 'PSUseConsistentIndentation',
    file: 'scripts/install.ps1',
    line: 2,
    endLine: 2,
    column: 1,
    message: 'Indentation not consistent',
  },
  {
    rule: 'MissingEndCurlyBrace',
    file: 'scripts/broken.ps1',
    line: 1,
    endLine: 1,
    column: 18,
    message: "Missing closing '}' in statement block or type definition.",
  },
]);

describe('parsePssa', () => {
  it('reports rules and parse errors under their names, with the docs for rules', () => {
    const findings = parsePssa(RECORDED);
    expect(findings[0]).toEqual({
      rule: 'psscriptanalyzer/PSAvoidUsingWriteHost',
      message: "File 'install.ps1' uses Write-Host.",
      location: { file: 'scripts/install.ps1', line: 3, column: 5 },
      docs: 'https://learn.microsoft.com/powershell/utility-modules/psscriptanalyzer/rules/AvoidUsingWriteHost',
    });
    expect(findings[1]?.message).toBe('Indentation not consistent.');
    expect(findings[2]).toEqual({
      rule: 'psscriptanalyzer/MissingEndCurlyBrace',
      message: "Missing closing '}' in statement block or type definition.",
      location: { file: 'scripts/broken.ps1', line: 1, column: 18 },
    });
  });

  it('keeps a span, reads an empty list as clean, and refuses anything else', () => {
    const spanning = JSON.stringify([
      { rule: 'PSX', file: 'a.ps1', line: 2, endLine: 5, column: null, message: 'x' },
    ]);
    expect(parsePssa(spanning)[0]?.location).toEqual({ file: 'a.ps1', line: 2, endLine: 5 });
    expect(parsePssa('﻿[]')).toEqual([]);
    expect(() => parsePssa('')).toThrow(EngineError);
    expect(() => parsePssa('{"rule":1}')).toThrow(EngineError);
  });
});

describe('pssaSettings', () => {
  it('turns on every rule at every severity, and the formatting rules at two spaces', () => {
    const settings = pssaSettings();
    expect(settings).toContain("Severity = @('Error', 'Warning', 'Information', 'ParseError')");
    expect(settings).toContain('IncludeDefaultRules = $true');
    expect(settings).toContain('IndentationSize = 2');
    expect(settings).not.toMatch(/ExcludeRules|Enable = \$false/);
  });
});

/** Where the runner was told to write `flag`'s output. */
const target = (call: Call, flag: string): string => call.args[call.args.indexOf(flag) + 1] ?? '';

/** Answers a run as the runner would: `records` as findings, `failures` as files that threw. */
async function answer(call: Call, records: string, failures: unknown[] = []): Promise<ExecResult> {
  await writeFile(target(call, '-Out'), records);
  await writeFile(target(call, '-Failed'), JSON.stringify(failures));
  return ok('');
}

/** What a null reference's `Exception.ToString()` starts with: its type and message. */
const NULL_LINE =
  'System.NullReferenceException: Object reference not set to an instance of an object.';

/**
 * PSScriptAnalyzer 1.25.0's parameter-lookup race in pwsh 7.5.0, as `Exception.ToString()` prints
 * it, cut after the rule's frame.
 */
const RACE = [
  'System.NullReferenceException: Object reference not set to an instance of an object.',
  '   at System.Management.Automation.CommandInfo.get_Parameters()',
  '   at Microsoft.Windows.PowerShell.ScriptAnalyzer.BuiltinRules.UseCorrectCasing.AnalyzeScript(Ast ast, String fileName)+MoveNext()',
].join('\n');

/** A null reference from elsewhere in the analyser: not the race, so a verdict on the file. */
const OTHER_NULL = [
  'System.NullReferenceException: Object reference not set to an instance of an object.',
  '   at Microsoft.Windows.PowerShell.ScriptAnalyzer.Commands.InvokeScriptAnalyzerCommand.ProcessPath()',
  '   at System.Management.Automation.Cmdlet.DoProcessRecord()',
].join('\n');

const STOPPED =
  'System.Management.Automation.PipelineStoppedException: The pipeline has been stopped.';

describe('isParameterRace', () => {
  it('is a null reference thrown by CommandInfo.get_Parameters itself, and nothing else', () => {
    expect(isParameterRace(RACE)).toBe(true);
    expect(isParameterRace(`${RACE.replaceAll('\n', '\r\n')}\r\n`)).toBe(true);
    expect(isParameterRace(OTHER_NULL)).toBe(false);
    expect(isParameterRace(STOPPED)).toBe(false);
    const deeper = RACE.replace('   at System', '   at System.Foo.Bar()\n   at System');
    expect(isParameterRace(deeper)).toBe(false);
    expect(isParameterRace('')).toBe(false);
  });
});

/** A context over `files` whose warnings land in `warnings`. */
async function warned(
  files: Readonly<Record<string, string>>,
  exec: Exec,
  warnings: string[],
): Promise<CheckContext> {
  const ctx = await infraContext(files, exec);
  return { ...ctx, log: { ...silentLogger, warn: (message) => warnings.push(message) } };
}

describe('powershell', () => {
  it('runs the analyser through pwsh with the module from tools.lock', async () => {
    const { exec, calls } = recording((call) => answer(call, RECORDED));
    const ctx = await infraContext(
      { 'scripts/install.ps1': 'Write-Host x\n', 'PSScriptAnalyzerSettings.psd1': '@{}\n' },
      exec,
    );
    const findings = await powershell(ctx);
    expect(findings).toHaveLength(3);
    expect(calls[0]?.command).toBe('pwsh');
    expect(calls[0]?.args).toEqual(
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '/tools/psscriptanalyzer']),
    );
    expect(await readFile(join(ctx.scratch, 'files.txt'), 'utf8')).toBe('scripts/install.ps1\n');
    expect(await readFile(join(ctx.scratch, 'settings.psd1'), 'utf8')).toBe(pssaSettings());
  });

  it('is an engine error without pwsh, or when the analyser fails', async () => {
    const missing = recording(() => Promise.reject(new ExecError('pwsh could not start: ENOENT')));
    const ctx = await infraContext({ 'a.ps1': 'x\n' }, missing.exec);
    await expect(powershell(ctx)).rejects.toThrow(/needs PowerShell 7 \(pwsh\) on PATH/);
    const failing = recording(() => ({ code: 1, stdout: '', stderr: 'Cannot find path' }));
    const again = await infraContext({ 'a.ps1': 'x\n' }, failing.exec);
    await expect(powershell(again)).rejects.toThrow('PSScriptAnalyzer exited 1:\nCannot find path');
  });

  it('analyses a file again while it hits the race, keeps every run, and warns', async () => {
    const files = { 'a.ps1': 'x\n', 'b.ps1': 'y\n' };
    const lists: string[] = [];
    const warnings: string[] = [];
    const { exec, calls } = recording(async (call) => {
      lists.push(await readFile(target(call, '-List'), 'utf8'));
      if (calls.length === PSSA_ATTEMPTS) return answer(call, RECORDED);
      return answer(call, '[]', [{ file: 'b.ps1', error: RACE }]);
    });
    const findings = await powershell(await warned(files, exec, warnings));
    expect(lists).toEqual(['a.ps1\nb.ps1\n', 'b.ps1\n', 'b.ps1\n']);
    expect(findings).toHaveLength(3);
    const race = "infra/powershell: PSScriptAnalyzer's parameter-lookup race on b.ps1";
    expect(warnings).toEqual([
      `${race}, attempt 1 of 3, analysing it again: ${NULL_LINE}`,
      `${race}, attempt 2 of 3, analysing it again: ${NULL_LINE}`,
    ]);
  });

  it('is a fault naming the file and its whole exception when every attempt hits it', async () => {
    const warnings: string[] = [];
    const { exec, calls } = recording((call) =>
      answer(call, '[]', [{ file: 'scripts/a.ps1', error: `${RACE}\n` }]),
    );
    const ctx = await warned({ 'scripts/a.ps1': 'x\n', 'b.ps1': 'y\n' }, exec, warnings);
    const fault = await powershell(ctx).catch((error: unknown) => error);
    expect(calls).toHaveLength(PSSA_ATTEMPTS);
    expect(warnings).toHaveLength(PSSA_ATTEMPTS - 1);
    expect(fault).toBeInstanceOf(EngineError);
    expect((fault as Error).message).toBe(
      `PSScriptAnalyzer threw on a file on all 3 attempts: scripts/a.ps1: ${NULL_LINE}\n\nscripts/a.ps1:\n${RACE}`,
    );
  });

  it('is a fault at once, without a retry, for any other exception', async () => {
    const both = [
      { file: 'a.ps1', error: STOPPED },
      { file: 'b.ps1', error: RACE },
    ];
    const warnings: string[] = [];
    const { exec, calls } = recording((call) => answer(call, '[]', both));
    const ctx = await warned({ 'a.ps1': 'x\n', 'b.ps1': 'y\n' }, exec, warnings);
    await expect(powershell(ctx)).rejects.toThrow(
      `PSScriptAnalyzer threw on 2 files: a.ps1: ${STOPPED}; b.ps1: ${NULL_LINE}\n\na.ps1:\n${STOPPED}\n\nb.ps1:\n${RACE}`,
    );
    expect(calls).toHaveLength(1);
    expect(warnings).toEqual([]);
    const other = recording((call) => answer(call, '[]', [{ file: 'a.ps1', error: OTHER_NULL }]));
    await expect(powershell(await infraContext({ 'a.ps1': 'x\n' }, other.exec))).rejects.toThrow(
      `PSScriptAnalyzer threw on a file: a.ps1: ${NULL_LINE}`,
    );
    expect(other.calls).toHaveLength(1);
  });

  it('is a fault at once when a retry throws anything but the race', async () => {
    const { exec, calls } = recording((call) =>
      answer(call, '[]', [{ file: 'a.ps1', error: calls.length === 1 ? RACE : STOPPED }]),
    );
    await expect(powershell(await infraContext({ 'a.ps1': 'x\n' }, exec))).rejects.toThrow(
      `PSScriptAnalyzer threw on a file on attempt 2: a.ps1: ${STOPPED}`,
    );
    expect(calls).toHaveLength(2);
  });

  it('ends pwsh with exit code 0 only after both files are written', async () => {
    const { exec } = recording((call) => answer(call, '[]'));
    const ctx = await infraContext({ 'a.ps1': 'x\n' }, exec);
    await powershell(ctx);
    const lines = (await readFile(join(ctx.scratch, 'analyse.ps1'), 'utf8')).trimEnd().split('\n');
    const exit = lines.indexOf('[System.Environment]::Exit(0)');
    expect(exit).toBe(lines.length - 1);
    expect(lines.filter((line) => line.includes('[System.Environment]::Exit'))).toHaveLength(1);
    const writes = lines.flatMap((line, at) => (line.includes('| Set-Content') ? [at] : []));
    expect(writes).toHaveLength(2);
    expect(lines[exit - 1]).toContain('Set-Content -LiteralPath $Failed');
    expect(lines[exit - 2]).toContain('Set-Content -LiteralPath $Out');
    expect(lines.indexOf("$ErrorActionPreference = 'Stop'")).toBeGreaterThan(-1);
    expect(lines.indexOf("$ErrorActionPreference = 'Stop'")).toBeLessThan(writes[0] ?? 0);
  });

  it("names each file's exception type and message within the verdict's reason cap", async () => {
    const files = Object.fromEntries(
      ['scripts/install/windows/first.ps1', 'scripts/install/windows/second.ps1'].map((f) => [
        f,
        'x\n',
      ]),
    );
    const failures = Object.keys(files).map((file) => ({ file, error: RACE }));
    const { exec } = recording((call) => answer(call, '[]', failures));
    const fault = await powershell(await infraContext(files, exec)).catch((e: unknown) => e);
    const reason = (fault as Error).message.slice(0, VERDICT_CAPS.reason);
    for (const file of Object.keys(files)) expect(reason).toContain(`${file}: ${NULL_LINE}`);
  });

  it('is an engine error when the runner writes failures Talos cannot read', async () => {
    const { exec } = recording((call) => answer(call, '[]', [{ file: 'a.ps1' }]));
    const ctx = await infraContext({ 'a.ps1': 'x\n' }, exec);
    await expect(powershell(ctx)).rejects.toThrow(
      'PSScriptAnalyzer wrote failures Talos cannot read',
    );
  });
});
