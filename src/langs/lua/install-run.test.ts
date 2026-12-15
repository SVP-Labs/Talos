import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEVTOOLS_ROCKSPEC } from './devtools.js';
import { install, type LuaFetch } from './install.js';
import type { LuaSource } from './source.js';
import { parseConfig } from '../../config/load.js';
import { EngineError, type Os } from '../../core/check.js';
import { silentLogger } from '../../core/log.js';
import type { InstallContext } from '../../core/pack.js';
import type { Exec, ExecResult } from '../../exec/exec.js';
import { MINIMAL_CONFIG, tempRepo } from '../../testing/engine.js';

type Call = { readonly command: string; readonly args: readonly string[]; readonly cwd: string };

const OK: ExecResult = { code: 0, stdout: '', stderr: '' };

const TARBALL = 'lua source\n';

const SOURCE: LuaSource = {
  name: 'lua-source',
  version: '5.4.9',
  file: 'lua-5.4.9.tar.gz',
  sha256: createHash('sha256').update(TARBALL).digest('hex'),
  urls: ['https://lua.example/lua-5.4.9.tar.gz'],
};

const ROCKS_ARCHIVE = 'luarocks source\n';

const ROCKS: LuaSource = {
  name: 'luarocks-source',
  version: '3.13.0',
  file: 'luarocks-3.13.0.tar.gz',
  sha256: createHash('sha256').update(ROCKS_ARCHIVE).digest('hex'),
  urls: ['https://lua.example/luarocks-3.13.0.tar.gz'],
};

/** lua.example serves both archives; any other host times out, as lua.org can. */
const TIMED_OUT: ExecResult = { code: 28, stdout: '', stderr: 'curl: (28) Connection timed out' };

/** Plays curl: writes the archive the URL names where `--output` says, for lua.example. */
async function download(args: readonly string[]): Promise<ExecResult> {
  const url = new URL(args.at(-1) ?? '');
  if (url.hostname !== 'lua.example') return TIMED_OUT;
  const output = args[args.indexOf('--output') + 1];
  const body = url.pathname.endsWith(ROCKS.file) ? ROCKS_ARCHIVE : TARBALL;
  if (output !== undefined) await writeFile(output, body);
  return OK;
}

type Setup = { ctx: InstallContext; calls: Call[]; fetched: string[]; lua: LuaFetch };

async function setup(
  files: Readonly<Record<string, string>>,
  answer: (call: Call) => ExecResult = () => OK,
  os: Os = 'linux',
): Promise<Setup> {
  const calls: Call[] = [];
  const fetched: string[] = [];
  const exec: Exec = (command, args, options) => {
    const call = { command, args, cwd: options.cwd };
    if (command === 'curl') {
      fetched.push(args.at(-1) ?? '');
      return download(args);
    }
    calls.push(call);
    return Promise.resolve(answer(call));
  };
  const ctx: InstallContext = {
    root: await tempRepo(files),
    component: { lang: 'lua', root: 'game', os: ['linux'] },
    config: parseConfig(MINIMAL_CONFIG),
    exec,
    tools: { path: (name) => Promise.resolve(`/tools/${name}`), version: () => '1.0.0' },
    log: silentLogger,
    os,
  };
  const lua = { sources: [SOURCE, ROCKS], cache: await mkdtemp(join(tmpdir(), 'lua-cache-')) };
  return { ctx, calls, fetched, lua };
}

/** Answers every command, and records the archives hererocks finds in its downloads. */
function hererocksSees(handed: string[]): (call: Call) => ExecResult {
  return (call) => {
    if (call.command === '/tools/uv') {
      const downloads = call.args[call.args.indexOf('--downloads') + 1] ?? '';
      const found = readdirSync(downloads).sort((a, b) => a.localeCompare(b));
      handed.push(
        ...found.map((file) => `${file}: ${readFileSync(join(downloads, file), 'utf8')}`),
      );
    }
    return OK;
  };
}

const BOTH = [`${SOURCE.file}: ${TARBALL}`, `${ROCKS.file}: ${ROCKS_ARCHIVE}`];

const PROJECT = {
  'game/game-1.0-1.rockspec': 'package = "game"\n',
  'game/luarocks.lock': 'return {}\n',
};

describe('lua install', () => {
  it("builds the tree, installs Talos's dev tools, then the project's locked dependencies", async () => {
    const { ctx, calls, lua } = await setup(PROJECT);
    await install(ctx, lua);
    const dir = join(ctx.root, 'game');
    const tree = join(dir, '.lua');
    const luarocks = join(tree, 'bin', 'luarocks');
    expect(calls.map((c) => [c.command, c.args.slice(0, 3), c.cwd])).toEqual([
      ['/tools/uv', ['run', '--no-project', '--no-config'], dir],
      [luarocks, ['--tree', tree, 'make'], join(tree, 'talos')],
      [luarocks, ['--tree', tree, 'make'], dir],
    ]);
    expect(calls[1]?.args.at(-1)).toBe(DEVTOOLS_ROCKSPEC);
    expect(calls[2]?.args.at(-1)).toBe('game-1.0-1.rockspec');
    expect(await readFile(join(tree, 'talos', DEVTOOLS_ROCKSPEC), 'utf8')).toContain(
      'dependencies',
    );
    expect(await readFile(join(tree, 'talos', 'luarocks.lock'), 'utf8')).toContain('return');
  });

  it("installs only the dev tools for a component without a rockspec, through LuaRocks' .bat on Windows", async () => {
    const { ctx, calls, lua } = await setup({ 'game/main.lua': 'print(1)\n' }, () => OK, 'windows');
    await install(ctx, lua);
    expect(calls.map((c) => c.command)).toEqual([
      '/tools/uv',
      join(ctx.root, 'game', '.lua', 'bin', 'luarocks.bat'),
    ]);
  });

  it('hands hererocks the verified Lua and LuaRocks archives alone, and removes them afterwards', async () => {
    let downloads = '';
    const handed: string[] = [];
    const sees = hererocksSees(handed);
    const { ctx, lua } = await setup(PROJECT, (call) => {
      if (call.command === '/tools/uv') {
        downloads = call.args[call.args.indexOf('--downloads') + 1] ?? '';
      }
      return sees(call);
    });
    await install(ctx, lua);
    expect(handed).toEqual(BOTH);
    expect(existsSync(downloads)).toBe(false);
  });

  it('builds Lua when the first download times out and the next source serves the tarball', async () => {
    const handed: string[] = [];
    const { ctx, fetched, lua } = await setup(PROJECT, hererocksSees(handed));
    const urls = [
      'https://www.lua.example/lua-5.4.9.tar.gz',
      'https://lua.example/lua-5.4.9.tar.gz',
    ];
    await install(ctx, { ...lua, sources: [{ ...SOURCE, urls }, ROCKS] });
    expect(fetched).toEqual([...urls, ...ROCKS.urls]);
    expect(handed).toEqual(BOTH);
    const cached = join(lua.cache, 'lua-source', '5.4.9', SOURCE.file);
    expect(await readFile(cached, 'utf8')).toBe(TARBALL);
  });

  it('builds Lua and LuaRocks from a warm cache without downloading anything', async () => {
    const first = await setup(PROJECT);
    await install(first.ctx, first.lua);
    expect(first.fetched).toEqual([...SOURCE.urls, ...ROCKS.urls]);
    const rocks = join(first.lua.cache, 'luarocks-source', '3.13.0', ROCKS.file);
    expect(await readFile(rocks, 'utf8')).toBe(ROCKS_ARCHIVE);
    const handed: string[] = [];
    const again = await setup(PROJECT, hererocksSees(handed));
    await install(again.ctx, first.lua);
    expect(again.fetched).toEqual([]);
    expect(handed).toEqual(BOTH);
  });

  it('stops with an engine error naming each source when none serves the tarball', async () => {
    const { ctx, calls, lua } = await setup(PROJECT);
    const source = { ...SOURCE, urls: ['https://www.lua.example/lua-5.4.9.tar.gz'] };
    const installing = install(ctx, { ...lua, sources: [source, ROCKS] });
    await expect(installing).rejects.toThrow(EngineError);
    await expect(installing).rejects.toThrow(
      /^cannot download lua-5\.4\.9\.tar\.gz:\nhttps:\/\/www\.lua\.example\/lua-5\.4\.9\.tar\.gz: curl .* exited 28: curl: \(28\) Connection timed out$/,
    );
    expect(calls).toEqual([]);
  });

  it('refuses more than one rockspec, or a rockspec without its lockfile', async () => {
    const two = await setup({ ...PROJECT, 'game/game-0.9-1.rockspec': '' });
    await expect(install(two.ctx, two.lua)).rejects.toThrow(
      new EngineError(
        'game has game-0.9-1.rockspec, game-1.0-1.rockspec: keep one rockspec in the ' +
          "component's root, and older versions elsewhere",
      ),
    );
    const unlocked = await setup({ 'game/game-1.0-1.rockspec': '' });
    await expect(install(unlocked.ctx, unlocked.lua)).rejects.toThrow(
      'game has game-1.0-1.rockspec but no luarocks.lock',
    );
  });

  it('says which step failed, where, and what it printed', async () => {
    const failing = (call: Call): ExecResult =>
      call.command === '/tools/uv'
        ? { code: 1, stdout: 'building Lua', stderr: 'make: cc: not found' }
        : OK;
    const { ctx, lua } = await setup(PROJECT, failing);
    await expect(install(ctx, lua)).rejects.toThrow(
      /failed in game:\nmake: cc: not found\nbuilding Lua$/,
    );
  });
});
