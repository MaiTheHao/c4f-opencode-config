import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
const PAGE_LIMIT = 100;

/**
 * Thin adapter over the official OpenCode HTTP API.
 * Uses `opencode api get` so service discovery and auth stay owned by OpenCode.
 */
export class OpenCodeApi {
  constructor({ bin = process.env.OPENCODE_BIN || 'opencode' } = {}) {
    this.bin = bin;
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
    try {
      const { stdout } = await execFileAsync(this.bin, ['api', 'get', url], {
        maxBuffer: MAX_BUFFER,
      });
      const trimmed = stdout.trim();
      return trimmed ? JSON.parse(trimmed) : null;
    } catch (error) {
      const detail = [error?.stderr, error?.stdout, error?.message]
        .filter(Boolean)
        .map((part) => String(part).trim())
        .filter(Boolean)
        .join(' | ');
      throw new Error(`OpenCode API GET ${url} failed${detail ? `: ${detail}` : ''}`);
    }
  }

  async getSession(sessionId) {
    const response = await this.get(`/api/session/${encodeURIComponent(sessionId)}`);
    return response?.data ?? response;
  }

  /**
   * Fetches all messages of a session through the paginated message API.
   * The cursor already carries the page direction, so `order` is only sent
   * on the first page.
   */
  async listMessages(sessionId, { type = 'assistant' } = {}) {
    const messages = [];
    let cursor = null;
    const seenCursors = new Set();

    for (let page = 0; page < 1000; page += 1) {
      const query = { limit: PAGE_LIMIT, type };
      if (cursor) query.cursor = cursor;
      else query.order = 'asc';

      const response = await this.get(
        `/api/session/${encodeURIComponent(sessionId)}/message`,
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
