#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEngine } from './engine.mjs';
import { startStdioMcpServer } from './mcp/server.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'direct', 'help', 'h']);
const VALUE_FLAGS = new Set([
  'dir',
  'domain',
  'cwd',
  'repo',
  'bot',
  'group',
  'max-tokens',
  'limit',
  'title',
  'l0',
  'category',
  'overview',
  'details',
  'tags',
  'author',
]);

export const HELP_TEXT = `cortex-md - Local-first algorithmic context engine & MCP server

Usage:
  cortex-md <command> [options]

Commands:
  init [--dir <path>]
      Initialize data directory, default aliases.json, and SQLite index.

  sync [--dir <path>]
      Incrementally sync Markdown files into the derived SQLite index.

  recall <query> [--domain <d>] [--max-tokens <n>] [--limit <n>] [--json] [--dir <path>]
      Retrieve ranked, token-budgeted context entries for a query.

  read <id> [--dir <path>]
      Read full L2 document content by ID or ctx:// URI (reinforces ACT-R).

  index [--domain <d>] [--dir <path>]
      Print global INDEX.md and optionally a domain INDEX.md.

  write --title <t> --l0 <summary> [--domain <d>] [--category <c>]
        [--overview <text>] [--details <text>] [--tags <a,b>] [--direct] [--dir <path>]
      Write a new note to inbox/ (or directly to domain and sync with --direct).

  stats [--json] [--dir <path>]
      Show store, index, and inbox statistics.

  mcp [--dir <path>]
      Start the zero-dependency JSON-RPC 2.0 MCP server over stdio.

Options:
  -h, --help      Show this help message.
  --dir <path>    Override data directory (default: $CORTEX_MD_HOME, $LOCAL_CONTEXT_HOME, or ~/.cortex-md).
`;

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const positionals = [];
  const flags = {};
  let command = null;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];

    if (token === '--') {
      for (let j = i + 1; j < args.length; j += 1) {
        if (!command) command = args[j];
        else positionals.push(args[j]);
      }
      break;
    }

    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawName = eqIdx !== -1 ? token.slice(2, eqIdx) : token.slice(2);

      if (BOOLEAN_FLAGS.has(rawName)) {
        if (eqIdx !== -1) {
          const v = token.slice(eqIdx + 1).toLowerCase();
          flags[rawName] = v !== 'false' && v !== '0';
        } else {
          flags[rawName] = true;
        }
        continue;
      }

      if (VALUE_FLAGS.has(rawName)) {
        if (eqIdx !== -1) {
          flags[rawName] = token.slice(eqIdx + 1);
        } else {
          if (i + 1 >= args.length) {
            throw new Error(`Missing value for --${rawName}`);
          }
          flags[rawName] = args[i + 1];
          i += 1;
        }
        continue;
      }

      throw new Error(`Unknown option: --${rawName}`);
    }

    if (!command) {
      command = token;
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

function parsePositiveIntFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  const parsed = Number.parseInt(flags[name], 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== String(flags[name]).trim()) {
    throw new Error(`Invalid integer for --${name}: ${flags[name]}`);
  }
  return parsed;
}

export async function runCli(
  argv,
  {
    createEngineFn = createEngine,
    startMcpFn = startStdioMcpServer,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${err.message}\n\n${HELP_TEXT}`);
    return 1;
  }

  const { command, positionals, flags } = parsed;

  if (flags.help || !command || command === 'help') {
    stdout.write(HELP_TEXT);
    return 0;
  }

  const engine = createEngineFn({ dataDir: flags.dir });
  let keepOpen = false;

  try {
    switch (command) {
      case 'init': {
        const res = await engine.init();
        if (flags.json) {
          stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          stdout.write(`Initialized cortex-md at ${res.dataDir}\n`);
        }
        return 0;
      }

      case 'sync': {
        const res = await engine.sync();
        if (flags.json) {
          stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          const added = res?.added ?? 0;
          const updated = res?.updated ?? 0;
          const deleted = res?.deleted ?? 0;
          const unchanged = res?.unchanged ?? 0;
          const total = res?.total ?? added + updated + unchanged;
          const duration = res?.durationMs !== undefined ? ` in ${res.durationMs}ms` : '';
          stdout.write(
            `Synced ${total} docs (added=${added}, updated=${updated}, deleted=${deleted}, unchanged=${unchanged})${duration}\n`,
          );
        }
        return 0;
      }

      case 'recall': {
        const query = positionals.join(' ').trim();
        if (!query) {
          stderr.write('Error: recall requires a <query> argument.\n');
          return 1;
        }
        const maxTokens = parsePositiveIntFlag(flags, 'max-tokens');
        const limit = parsePositiveIntFlag(flags, 'limit');
        const res = await engine.recall({
          query,
          domain: flags.domain,
          cwd: flags.cwd || process.cwd(),
          repo: flags.repo,
          bot: flags.bot,
          group: flags.group,
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        if (flags.json) {
          stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          stdout.write(`${res.contextText}\n`);
        }
        return 0;
      }

      case 'read': {
        const id = positionals[0];
        if (!id) {
          stderr.write('Error: read requires an <id> argument.\n');
          return 1;
        }
        const res = await engine.read({ id });
        if (!res || !res.doc) {
          stderr.write(`Error: Document not found: ${id}\n`);
          return 1;
        }
        if (flags.json) {
          stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          stdout.write(`${res.l2Text}\n`);
        }
        return 0;
      }

      case 'index': {
        const res = await engine.index({ domain: flags.domain });
        if (flags.json) {
          stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          stdout.write(`${res.text || 'No index available.'}\n`);
        }
        return 0;
      }

      case 'write': {
        if (!flags.title) {
          stderr.write('Error: write requires --title <title>.\n');
          return 1;
        }
        if (!flags.l0) {
          stderr.write('Error: write requires --l0 <summary>.\n');
          return 1;
        }
        const res = await engine.write({
          title: flags.title,
          l0: flags.l0,
          domain: flags.domain,
          category: flags.category,
          overview: flags.overview,
          details: flags.details,
          tags: flags.tags,
          direct: Boolean(flags.direct),
          author: flags.author,
        });
        if (flags.json) {
          stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          const target = res.path || res.filename || res.id || 'note';
          stdout.write(`Wrote ${target}${res.direct ? ' (direct, synced)' : ' (inbox)'}\n`);
        }
        return 0;
      }

      case 'stats': {
        const res = await engine.stats();
        if (flags.json) {
          stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          const lines = Object.entries(res).map(([k, v]) =>
            `${k}: ${typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`,
          );
          stdout.write(`${lines.join('\n')}\n`);
        }
        return 0;
      }

      case 'mcp': {
        keepOpen = true;
        startMcpFn(engine);
        return 0;
      }

      default:
        stderr.write(`Error: Unknown command "${command}".\n\n${HELP_TEXT}`);
        return 1;
    }
  } catch (err) {
    stderr.write(`Error: ${err?.message || String(err)}\n`);
    return 1;
  } finally {
    if (!keepOpen && typeof engine.close === 'function') {
      await engine.close();
    }
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const argvUrl = pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;
    const metaUrl = pathToFileURL(fs.realpathSync(new URL(import.meta.url))).href;
    return argvUrl === metaUrl;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedDirectly()) {
  const code = await runCli(process.argv.slice(2));
  if (code !== 0) {
    process.exitCode = code;
  }
}
