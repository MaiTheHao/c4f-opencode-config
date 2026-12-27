import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

export const DEFAULT_PAGE_LIMIT = 100;
export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_PAGES = 1000;

function stdoutOf(result) {
  if (typeof result === 'string' || Buffer.isBuffer(result)) return String(result);
  return result?.stdout;
}

/**
 * Thin adapter over stable OpenCode HTTP endpoints via `opencode api get`.
 * Uses the CLI for service discovery/auth so plugin code stays deployment-neutral.
 */
export class OpenCodeApi {
  constructor({
    bin = 'opencode',
    execFileFn = execFileAsync,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pageLimit = DEFAULT_PAGE_LIMIT,
  } = {}) {
    this.bin = bin;
    this.execFileFn = execFileFn;
    this.timeoutMs = timeoutMs;
    this.pageLimit = pageLimit;
  }

  async get(path, query) {
    let url = path;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') {
          params.set(key, String(value));
        }
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }
    let stdout;
    try {
      const result = await this.execFileFn(this.bin, ['api', 'get', url], {
        maxBuffer: MAX_BUFFER,
        timeout: this.timeoutMs,
        encoding: 'utf8',
      });
      stdout = stdoutOf(result);
    } catch (error) {
      const detail = [error?.stderr, error?.stdout, error?.message]
        .filter(Boolean)
        .map((part) => String(part).trim())
        .filter(Boolean)
        .join(' | ');
      throw new Error(`OpenCode API GET ${url} failed${detail ? `: ${detail}` : ''}`);
    }
    const trimmed = String(stdout ?? '').trim();
    return trimmed ? JSON.parse(trimmed) : null;
  }

  async getSession(sessionID) {
    const response = await this.get(`/api/session/${encodeURIComponent(sessionID)}`);
    return response?.data ?? response;
  }

  async listModels() {
    const response = await this.get('/api/model');
    if (Array.isArray(response)) return response;
    return Array.isArray(response?.data) ? response.data : [];
  }

  async listRecentAssistantMessages(sessionID, limit = 2) {
    const response = await this.get(`/api/session/${encodeURIComponent(sessionID)}/message`, {
      limit,
      type: 'assistant',
      order: 'desc',
    });
    return Array.isArray(response?.data) ? response.data : [];
  }

  /**
   * Fetches all assistant messages through the paginated message API.
   * The cursor already carries the page direction, so `order` is sent only
   * on the first page.
   */
  async listMessages(sessionID, { type = 'assistant' } = {}) {
    const messages = [];
    let cursor = null;
    const seenCursors = new Set();

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = { limit: this.pageLimit, type };
      if (cursor) query.cursor = cursor;
      else query.order = 'asc';

      const response = await this.get(
        `/api/session/${encodeURIComponent(sessionID)}/message`,
        query,
      );
      const data = Array.isArray(response?.data) ? response.data : [];
      messages.push(...data);

      const next = response?.cursor?.next ?? null;
      if (!next || data.length === 0 || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    return messages;
  }
}

export function createOpenCodeApi(options = {}) {
  return new OpenCodeApi(options);
}
