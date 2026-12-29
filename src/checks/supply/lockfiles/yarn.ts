import { parse } from 'yaml';
import { z } from 'zod';
import {
  before,
  dependencyTable,
  fromFile,
  fromGit,
  fromUrl,
  LOCAL,
  type Locked,
  npmSource,
  PUBLIC_REGISTRY,
  requiring,
  tableNames,
  type Source,
  splitSpec,
} from './locked.js';

function unquote(text: string): string {
  return text.trim().replace(/^"(.*)"$/, '$1');
}

type Block = { name: string; version?: string; resolved?: string; requires: string[] };

/** Reads one indented line into its block: a field, a dependency table's start, or an entry. */
function readLine(block: Block, line: string, inTable: boolean): boolean {
  const field = /^ {2}(version|resolved) (.+)$/.exec(line);
  if (field?.[1] !== undefined && field[2] !== undefined) {
    block[field[1] === 'version' ? 'version' : 'resolved'] = unquote(field[2]);
    return false;
  }
  if (/^ {2}(?:dependencies|optionalDependencies):$/.test(line)) return true;
  const dependency = /^ {4}("[^"]+"|\S+) /.exec(line);
  if (inTable && dependency?.[1] !== undefined) {
    block.requires.push(unquote(dependency[1]));
    return true;
  }
  return false;
}

function v1Blocks(text: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | undefined;
  let inTable = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^[^\s#].*:$/.test(line)) {
      const first = unquote(line.slice(0, -1).split(', ')[0] ?? '');
      current = { name: splitSpec(first).name, requires: [] };
      blocks.push(current);
      inTable = false;
      continue;
    }
    if (current !== undefined) inTable = readLine(current, line, inTable);
  }
  return blocks;
}

/** Yarn 1's own format: blocks of `version` and `resolved`, a registry URL ending `#<sha1>`. */
function parseV1(text: string): Locked[] {
  return v1Blocks(text).map((block) => {
    const version = block.version ?? '0.0.0';
    const resolved = block.resolved?.replace(/^(https?:.*)#[0-9a-f]{40}$/, '$1');
    return {
      ecosystem: 'npm',
      name: block.name,
      version,
      source: resolved === undefined ? PUBLIC_REGISTRY : npmSource(block.name, version, resolved),
      ...requiring(block.requires),
    };
  });
}

const berryEntry = z.looseObject({
  version: z.string().optional(),
  resolution: z.string().optional(),
  dependencies: dependencyTable,
  optionalDependencies: dependencyTable,
});

const LOCAL_PROTOCOLS = ['workspace:', 'portal:', 'link:'];

/** A Yarn 2+ resolution's protocol: `npm:`, `workspace:`, `patch:` around another, a URL, git. */
function berrySource(name: string, version: string, reference: string): Source {
  if (reference.startsWith('npm:')) return PUBLIC_REGISTRY;
  if (LOCAL_PROTOCOLS.some((protocol) => reference.startsWith(protocol))) return LOCAL;
  if (reference.startsWith('patch:')) {
    const inner = decodeURIComponent(before(reference.slice('patch:'.length), ['#']));
    return berrySource(name, version, splitSpec(inner).rest);
  }
  if (reference.startsWith('file:')) return fromFile(before(reference.slice(5), ['#', ':']));
  if (/#commit=|\.git(?:#|$)|^(?:git[+:@]|github:)/.test(reference)) return fromGit(reference);
  if (/^https?:/.test(reference)) return npmSource(name, version, reference);
  return fromUrl(reference);
}

function parseBerry(text: string): Locked[] {
  const entries = z.record(z.string(), z.unknown()).parse(parse(text));
  return Object.entries(entries).flatMap(([key, value]): Locked[] => {
    if (key === '__metadata') return [];
    const entry = berryEntry.parse(value);
    if (entry.resolution === undefined) return [];
    const { name, rest } = splitSpec(entry.resolution);
    const version = entry.version ?? '0.0.0';
    return [
      {
        ecosystem: 'npm',
        name,
        version,
        source: berrySource(name, version, rest),
        ...requiring(tableNames(entry.dependencies, entry.optionalDependencies)),
      },
    ];
  });
}

/** `yarn.lock` from Yarn 1 or from Yarn 2 and later, which writes YAML. */
export function parseYarnLock(text: string): Locked[] {
  return /^__metadata:/m.test(text) ? parseBerry(text) : parseV1(text);
}
