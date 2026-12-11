const SERVER_INFO = {
  name: 'cortex-md',
  version: '0.1.0',
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
]);

export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

export const TOOLS = [
  {
    name: 'context_recall',
    description:
      'Retrieve relevant local context entries using hybrid BM25 + vector search, domain prior, ACT-R activation, MMR diversity, and MCKP token-budget assembly.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query describing the needed context.',
        },
        domain: {
          type: 'string',
          description: 'Explicit domain override (e.g. "global", "repo-name").',
        },
        cwd: {
          type: 'string',
          description: 'Current working directory for automatic domain resolution.',
        },
        repo: {
          type: 'string',
          description: 'Repository name or URL for automatic domain resolution.',
        },
        bot: {
          type: 'string',
          description: 'Bot or agent identifier for domain resolution.',
        },
        max_tokens: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum token budget for assembled context (default: 1600).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of context items to return (default: 10).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'context_read',
    description:
      'Read the full L2 Markdown content of a context document by ID or ctx:// URI. Reinforces ACT-R memory activation.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Document ID or ctx:// URI (e.g. "ctx://global/architecture").',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'context_index',
    description:
      'Return the global INDEX.md and, if specified, the requested domain INDEX.md.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          description: 'Optional domain name whose INDEX.md should also be included.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'context_write',
    description:
      'Write a new context note to inbox/ (default) or directly into a domain directory and sync the index when direct=true.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short descriptive title for the note.',
        },
        l0: {
          type: 'string',
          description: 'One-line L0 summary used in compact recall tiers.',
        },
        domain: {
          type: 'string',
          description: 'Target domain (default: "global").',
        },
        category: {
          type: 'string',
          description: 'Note category (e.g. "decision", "fact", "event", "preference", "note").',
        },
        overview: {
          type: 'string',
          description: 'L1 overview section text.',
        },
        details: {
          type: 'string',
          description: 'Full L2 details section text.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of tags.',
        },
        direct: {
          type: 'boolean',
          description: 'If true, write directly to the domain directory and sync immediately.',
        },
      },
      required: ['title', 'l0'],
      additionalProperties: false,
    },
  },
  {
    name: 'context_stats',
    description:
      'Return statistics about the cortex-md store, index, and pending inbox count.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
];

function jsonRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: err,
  };
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isPositiveInteger(val) {
  return typeof val === 'number' && Number.isInteger(val) && val > 0;
}

/**
 * Create a pure async JSON-RPC 2.0 request handler for MCP.
 * Returns a JSON-RPC response object, or `null` for notifications (no `id`).
 */
export function createMcpHandler(engine) {
  if (!engine) {
    throw new Error('createMcpHandler requires an engine instance');
  }

  async function handleToolCall(id, params) {
    if (!params || typeof params !== 'object' || !isNonEmptyString(params.name)) {
      return jsonRpcError(id, -32602, 'Invalid params: tools/call requires a non-empty tool name');
    }

    const { name, arguments: rawArgs } = params;
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return jsonRpcError(id, -32602, 'Invalid params: tool arguments must be an object');
    }
    const args = rawArgs || {};

    try {
      switch (name) {
        case 'context_recall': {
          if (!isNonEmptyString(args.query)) {
            return jsonRpcError(id, -32602, 'Invalid params: context_recall requires a non-empty string "query"');
          }
          if (args.max_tokens !== undefined && !isPositiveInteger(args.max_tokens)) {
            return jsonRpcError(id, -32602, 'Invalid params: "max_tokens" must be a positive integer');
          }
          if (args.limit !== undefined && !isPositiveInteger(args.limit)) {
            return jsonRpcError(id, -32602, 'Invalid params: "limit" must be a positive integer');
          }
          const result = await engine.recall({
            query: args.query,
            domain: args.domain,
            cwd: args.cwd,
            repo: args.repo,
            bot: args.bot,
            maxTokens: args.max_tokens,
            limit: args.limit,
          });
          return jsonRpcResult(id, {
            content: [{ type: 'text', text: result.contextText }],
          });
        }

        case 'context_read': {
          if (!isNonEmptyString(args.id)) {
            return jsonRpcError(id, -32602, 'Invalid params: context_read requires a non-empty string "id"');
          }
          const result = await engine.read({ id: args.id });
          if (!result || !result.doc) {
            return jsonRpcResult(id, {
              content: [{ type: 'text', text: `Document not found: ${args.id}` }],
              isError: true,
            });
          }
          return jsonRpcResult(id, {
            content: [{ type: 'text', text: result.l2Text }],
          });
        }

        case 'context_index': {
          if (args.domain !== undefined && typeof args.domain !== 'string') {
            return jsonRpcError(id, -32602, 'Invalid params: "domain" must be a string');
          }
          const result = await engine.index({ domain: args.domain });
          return jsonRpcResult(id, {
            content: [{ type: 'text', text: result.text || 'No index available.' }],
          });
        }

        case 'context_write': {
          if (!isNonEmptyString(args.title)) {
            return jsonRpcError(id, -32602, 'Invalid params: context_write requires a non-empty string "title"');
          }
          if (!isNonEmptyString(args.l0)) {
            return jsonRpcError(id, -32602, 'Invalid params: context_write requires a non-empty string "l0"');
          }
          if (args.tags !== undefined && (!Array.isArray(args.tags) || !args.tags.every((t) => typeof t === 'string'))) {
            return jsonRpcError(id, -32602, 'Invalid params: "tags" must be an array of strings');
          }
          if (args.direct !== undefined && typeof args.direct !== 'boolean') {
            return jsonRpcError(id, -32602, 'Invalid params: "direct" must be a boolean');
          }
          const result = await engine.write({
            title: args.title,
            l0: args.l0,
            domain: args.domain,
            category: args.category,
            overview: args.overview,
            details: args.details,
            tags: args.tags,
            direct: args.direct,
          });
          return jsonRpcResult(id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        }

        case 'context_stats': {
          const result = await engine.stats();
          return jsonRpcResult(id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        }

        default:
          return jsonRpcResult(id, {
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
            isError: true,
          });
      }
    } catch (err) {
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: `Tool error (${name}): ${err?.message || String(err)}` }],
        isError: true,
      });
    }
  }

  return async function handleMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const id = hasId ? message.id : null;
    const method = message.method;

    if (typeof method !== 'string' || !method) {
      if (!hasId) return null;
      return jsonRpcError(id, -32600, 'Invalid Request: missing method');
    }

    // Notifications (no id, or notifications/*)
    if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
      return null;
    }

    switch (method) {
      case 'initialize': {
        const requestedVersion = message.params?.protocolVersion;
        const protocolVersion =
          typeof requestedVersion === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
            ? requestedVersion
            : DEFAULT_PROTOCOL_VERSION;
        return jsonRpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        });
      }

      case 'ping':
        return jsonRpcResult(id, {});

      case 'tools/list':
        return jsonRpcResult(id, { tools: TOOLS });

      case 'tools/call':
        return handleToolCall(id, message.params);

      default:
        if (!hasId) return null;
        return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  };
}

/**
 * Stateful parser supporting both newline-delimited JSON and Content-Length framed JSON-RPC.
 */
export function createStdioMessageParser(onMessage) {
  let buffer = Buffer.alloc(0);

  function push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);

    while (buffer.length > 0) {
      // Skip leading CR/LF between messages
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
      }
      if (buffer.length === 0) break;

      // Check for Content-Length framing
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^content-length\s*:/i.test(headPreview)) {
        let sepIdx = buffer.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buffer.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx === -1) break;

        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const match = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          onMessage({ error: 'Invalid Content-Length header', framing: 'content-length' });
          continue;
        }

        const contentLength = Number.parseInt(match[1], 10);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLength) {
          break;
        }

        const raw = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        onMessage({ raw, framing: 'content-length' });
        continue;
      }

      // Newline-delimited JSON framing
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) break;

      const raw = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (raw.length > 0) {
        onMessage({ raw, framing: 'ndjson' });
      }
    }
  }

  return { push };
}

function writeFramedResponse(output, response, framing) {
  const payload = JSON.stringify(response);
  if (framing === 'content-length') {
    const bytes = Buffer.byteLength(payload, 'utf8');
    output.write(`Content-Length: ${bytes}\r\n\r\n${payload}`);
  } else {
    output.write(`${payload}\n`);
  }
}

/**
 * Start a zero-dependency stdio MCP server connected to `input` and `output`.
 */
export function startStdioMcpServer(
  engine,
  { input = process.stdin, output = process.stdout } = {},
) {
  const handleMessage = createMcpHandler(engine);
  let queue = Promise.resolve();

  const parser = createStdioMessageParser(({ raw, error, framing }) => {
    queue = queue.then(async () => {
      if (error) {
        writeFramedResponse(output, jsonRpcError(null, -32700, error), framing);
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        writeFramedResponse(output, jsonRpcError(null, -32700, 'Parse error'), framing);
        return;
      }

      try {
        const response = await handleMessage(parsed);
        if (response !== null && response !== undefined) {
          writeFramedResponse(output, response, framing);
        }
      } catch (err) {
        const id = parsed && typeof parsed === 'object' ? parsed.id ?? null : null;
        writeFramedResponse(
          output,
          jsonRpcError(id, -32603, `Internal error: ${err?.message || String(err)}`),
          framing,
        );
      }
    });
  });

  const onData = (chunk) => parser.push(chunk);
  const onEnd = () => {
    queue = queue.finally(async () => {
      if (typeof engine.close === 'function') {
        await engine.close();
      }
    });
  };

  input.on('data', onData);
  input.on('end', onEnd);

  return {
    stop() {
      input.off('data', onData);
      input.off('end', onEnd);
    },
    flush() {
      return queue;
    },
  };
}
