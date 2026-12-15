import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { LUA_VERSION, LUAROCKS_VERSION } from './devtools.js';
import { EngineError, type Os } from '../../core/check.js';
import type { InstallContext } from '../../core/pack.js';
import type { Exec } from '../../exec/exec.js';
import { fetchInto } from '../../tools/fetch.js';
import type { FileTool } from '../../tools/lockfile.js';
import { ensureDir } from '../../tools/store.js';
import { cacheRoot } from '../../version/cache.js';

/**
 * Where an archive hererocks builds from comes from, tried in order, and the sha256 every copy
 * of it must have. Each URL is one that serves the file.
 */
export type LuaSource = {
  /** Names the download in messages, and its directory in the tool cache. */
  readonly name: string;
  readonly version: string;
  readonly file: string;
  readonly sha256: string;
  readonly urls: readonly string[];
};

export const LUA_SOURCE: LuaSource = {
  name: 'lua-source',
  version: LUA_VERSION,
  file: `lua-${LUA_VERSION}.tar.gz`,
  sha256: '2335b6c582a52654f94612bf10d2f4672805d05329aa6568b1d8cd9e5c6fb8e6',
  urls: [
    `https://www.lua.org/ftp/lua-${LUA_VERSION}.tar.gz`,
    // Fedora's lookaside cache is addressed by the file's sha512, so it can only serve this file.
    `https://src.fedoraproject.org/repo/pkgs/lua/lua-${LUA_VERSION}.tar.gz/sha512/` +
      'b112bd3f0d47043568ef52928853ef692554378a5e368d420b589babf606a82c' +
      'e05fca781f5401c3565171800b39322141ee500e53e813d1a4ccc5d3a05879b1' +
      `/lua-${LUA_VERSION}.tar.gz`,
  ],
};

/**
 * LuaRocks's archive under the name and checksum hererocks expects for it: a zip on Windows, a
 * tarball elsewhere. Both URLs serve the same bytes; the first is the one hererocks uses.
 */
export function luarocksSource(os: Os): LuaSource {
  const file =
    os === 'windows'
      ? `luarocks-${LUAROCKS_VERSION}-win32.zip`
      : `luarocks-${LUAROCKS_VERSION}.tar.gz`;
  return {
    name: 'luarocks-source',
    version: LUAROCKS_VERSION,
    file,
    sha256:
      os === 'windows'
        ? '97606881b49d944f9febf1f7ae62fa2c2274ccf583ed9dda8fe6170c3e6128e1'
        : '245bf6ec560c042cb8948e3d661189292587c5949104677f1eecddc54dbe7e37',
    urls: [
      `https://luarocks.github.io/luarocks/releases/${file}`,
      `https://luarocks.org/releases/${file}`,
    ],
  };
}

/**
 * Puts the archive in `dir` under its own name, from the first URL that serves it with
 * the pinned sha256. Each URL goes through the engine's own download, the one `tools.lock`'s
 * tools take: curl with its retries and timeout, then the sha256 check. Any failure, a file
 * curl never wrote included, moves on to the next URL, and a refused file is never kept.
 */
export async function fetchSource(exec: Exec, source: LuaSource, dir: string): Promise<string> {
  const ctx = { exec, platform: process.platform, env: process.env };
  const failures: string[] = [];
  for (const url of source.urls) {
    const download = { url, sha256: source.sha256, path: source.file };
    const tool: FileTool = {
      version: source.version,
      kind: 'binary',
      platforms: { any: download },
    };
    try {
      await fetchInto(ctx, { name: source.name, tool, download, work: dir });
      return join(dir, source.file);
    } catch (error) {
      await rm(join(dir, '.download'), { force: true });
      failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new EngineError(`cannot download ${source.file}:\n${failures.join('\n')}`);
}

/** Talos's tool cache: `tools` in `TALOS_CACHE`, else in the user's cache directory. */
export function toolCache(): string {
  return join(cacheRoot(process.env), 'tools');
}

/**
 * The verified archive in the tool cache, under `<name>/<version>`, fetched only when the cache
 * has no complete copy with the pinned sha256.
 */
export async function cachedSource(
  ctx: Pick<InstallContext, 'exec' | 'log'>,
  source: LuaSource,
  cache: string,
): Promise<string> {
  const dir = join(cache, source.name, source.version);
  await ensureDir(dir, source.sha256, async (work) => {
    ctx.log.info(`downloading ${source.file}`);
    await fetchSource(ctx.exec, source, work);
  });
  return join(dir, source.file);
}
