import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePssa, powershell, pssaSettings } from './powershell.js';
import { infraContext, ok, recording } from './test/context.js';
import type { Call } from './test/context.js';
import { EngineError } from '../../core/check.js';
import { VERDICT_CAPS } from '../../engine/verdict-caps.js';
import { ExecError } from '../../exec/exec.js';
import type { ExecResult } from '../../exec/exec.js';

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

/** A null reference shaped as `Exception.ToString()` prints one: type, message, then stack. */
const NULL_REFERENCE = [
  'System.NullReferenceException: Object reference not set to an instance of an object.',
  '   at Microsoft.Windows.PowerShell.ScriptAnalyzer.Commands.InvokeScriptAnalyzerCommand.ProcessPath()',
  '   at System.Management.Automation.Cmdlet.DoProcessRecord()',
].join('\n');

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

  it('analyses again only the file that threw, and keeps the findings of every run', async () => {
    const files = { 'a.ps1': 'x\n', 'b.ps1': 'y\n' };
    const lists: string[] = [];
    const { exec, calls } = recording(async (call) => {
      lists.push(await readFile(target(call, '-List'), 'utf8'));
      if (calls.length > 1) return answer(call, RECORDED);
      return answer(call, '[]', [{ file: 'b.ps1', error: NULL_REFERENCE }]);
    });
    const findings = await powershell(await infraContext(files, exec));
    expect(lists).toEqual(['a.ps1\nb.ps1\n', 'b.ps1\n']);
    expect(findings).toHaveLength(3);
  });

  it('is a fault naming the file and its whole exception when the retry throws too', async () => {
    const { exec, calls } = recording((call) =>
      answer(call, '[]', [{ file: 'scripts/a.ps1', error: `${NULL_REFERENCE}\n` }]),
    );
    const ctx = await infraContext({ 'scripts/a.ps1': 'x\n', 'b.ps1': 'y\n' }, exec);
    const fault = await powershell(ctx).catch((error: unknown) => error);
    expect(calls).toHaveLength(2);
    expect(fault).toBeInstanceOf(EngineError);
    expect((fault as Error).message).toBe(
      `PSScriptAnalyzer threw on a file again on its retry: scripts/a.ps1: ${NULL_LINE}\n\nscripts/a.ps1:\n${NULL_REFERENCE}`,
    );
  });

  it('names every file that threw again on its retry', async () => {
    const both = [
      {
        file: 'a.ps1',
        error:
          'System.Management.Automation.PipelineStoppedException: The pipeline has been stopped.',
      },
      { file: 'b.ps1', error: NULL_REFERENCE },
    ];
    const { exec } = recording((call) => answer(call, '[]', both));
    const ctx = await infraContext({ 'a.ps1': 'x\n', 'b.ps1': 'y\n' }, exec);
    await expect(powershell(ctx)).rejects.toThrow(
      `PSScriptAnalyzer threw on 2 files again on its retry: a.ps1: ${both[0]?.error ?? ''}; b.ps1: ${NULL_LINE}\n\na.ps1:\n${both[0]?.error ?? ''}\n\nb.ps1:\n${NULL_REFERENCE}`,
    );
  });

  it("names each file's exception type and message within the verdict's reason cap", async () => {
    const files = Object.fromEntries(
      ['scripts/install/windows/first.ps1', 'scripts/install/windows/second.ps1'].map((f) => [
        f,
        'x\n',
      ]),
    );
    const failures = Object.keys(files).map((file) => ({ file, error: NULL_REFERENCE }));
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
