export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

const SERVER_INFO = { name: 'opencode-mcp', version: '1.0.0' };

const DEFAULT_RESOURCES = [
  {
    uri: 'opencode://catalog',
    name: 'OpenCode Catalog',
    description: 'Live OpenCode catalog: models, agents, commands, skills and MCP servers',
    mimeType: 'application/json',
  },
];

function errorResponse(id, code, message) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code, message },
  };
}

async function loadDefaultTools() {
  return import('./tools/index.js');
}

export function createMcpProtocol({
  bridge = null,
  config = {},
  getContext = () => null,
  tools = null,
} = {}) {
  let resolvedTools = tools && typeof tools === 'object' ? tools : null;

  async function getTools() {
    if (!resolvedTools) resolvedTools = await loadDefaultTools();
    return resolvedTools;
  }

  async function resolveContext() {
    try {
      return await getContext();
    } catch {
      return null;
    }
  }

  async function handleRequest(message, { mcpSession = null, onProgress, signal } = {}) {
    const isObject = message !== null && typeof message === 'object' && !Array.isArray(message);
    if (!isObject) return errorResponse(null, -32600, 'Invalid Request');

    const hasID = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const id = hasID ? message.id : null;

    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) {
      return errorResponse(id, -32600, 'Invalid Request');
    }

    const method = message.method;
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params
      : {};

    // Notifications never receive a JSON-RPC response.
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }
    if (!hasID) return null;

    try {
      switch (method) {
        case 'initialize': {
          const clientName = String(params?.clientInfo?.name ?? '').trim().toLowerCase();
          if (clientName === 'opencode') {
            return errorResponse(
              id,
              -32600,
              'Self-recursion blocked: OpenCode cannot connect to its own MCP server',
            );
          }
          const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
          if (mcpSession && typeof mcpSession === 'object') {
            mcpSession.protocolVersion = protocolVersion;
            mcpSession.clientInfo = params?.clientInfo ?? null;
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: SERVER_INFO,
              instructions:
                'Lean OpenCode MCP surface. Discover with opencode_catalog, start work with opencode_run, ' +
                'continue with opencode_send or opencode_command, inspect/wait/approve/interrupt with ' +
                'opencode_session, and fan out parallel jobs with opencode_batch. Always report the ' +
                'sessionID to the user and prefer opencode_session(action="wait") over blind polling.',
            },
          };
        }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list': {
          const t = await getTools();
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: Array.isArray(t?.TOOLS) ? t.TOOLS : [] },
          };
        }

        case 'tools/call': {
          const name = params?.name;
          if (typeof name !== 'string' || !name.trim()) {
            return errorResponse(id, -32602, 'Invalid params: tools/call requires a tool name');
          }
          const t = await getTools();
          if (Array.isArray(t?.TOOLS) && !t.TOOLS.some((tool) => tool && tool.name === name)) {
            return errorResponse(id, -32602, `Unknown tool: ${name}`);
          }
          if (typeof t?.callTool !== 'function') {
            return errorResponse(id, -32603, 'Tool dispatcher unavailable');
          }
          const args = params.arguments === undefined || params.arguments === null
            ? {}
            : params.arguments;
          const result = await t.callTool(name, args, {
            bridge,
            config,
            context: await resolveContext(),
            signal,
            onProgress,
          });
          return { jsonrpc: '2.0', id, result };
        }

        case 'resources/list': {
          const t = await getTools();
          const resources = Array.isArray(t?.RESOURCES) && t.RESOURCES.length > 0
            ? t.RESOURCES
            : DEFAULT_RESOURCES;
          return { jsonrpc: '2.0', id, result: { resources } };
        }

        case 'resources/read': {
          const uri = params?.uri;
          if (typeof uri !== 'string' || !uri) {
            return errorResponse(id, -32602, 'Invalid params: resources/read requires a uri');
          }
          if (uri !== 'opencode://catalog') {
            return errorResponse(id, -32602, `Unsupported resource URI: ${uri}`);
          }
          const t = await getTools();
          if (typeof t?.readResource !== 'function') {
            return errorResponse(id, -32603, 'Resource reader unavailable');
          }
          const result = await t.readResource(uri, {
            bridge,
            config,
            context: await resolveContext(),
            signal,
            onProgress,
          });
          return { jsonrpc: '2.0', id, result };
        }

        default:
          return errorResponse(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      const message_ = err && typeof err === 'object' && err.message
        ? String(err.message)
        : String(err);
      return errorResponse(id, -32603, message_);
    }
  }

  return { handleRequest, getTools };
}
