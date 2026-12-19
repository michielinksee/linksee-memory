// Roots block — track the client's working roots (directories the agent is operating in).
//
// The server pulls roots from the client via server.request({method: 'roots/list'}) and caches them.
// Used by recall_file and read_smart to bias path-substring matches toward files inside a current root.
//
// MCP semantics: client owns the root list, server is informed. We refresh on demand
// (lazily on first use) and on roots/list_changed notification.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListRootsRequestSchema, ListRootsResultSchema } from '@modelcontextprotocol/sdk/types.js';

interface Root {
  uri: string; // typically "file:///abs/path"
  name?: string;
}

let cachedRoots: Root[] | null = null;
let lastFetched = 0;
let lastFetchFailed = false;
const STALE_MS = 60_000; // re-fetch at most once a minute

export async function fetchRoots(server: Server, opts: { fresh?: boolean } = {}): Promise<Root[]> {
  const now = Date.now();
  if (!opts.fresh && cachedRoots && now - lastFetched < STALE_MS) return cachedRoots;
  try {
    // Protocol.request(request, RESULT schema). This passed the REQUEST schema, so every client's
    // reply — `{ roots: [...] }` — failed validation against a shape expecting `{ method: 'roots/list' }`,
    // was swallowed by the catch below, and cached as "no roots" for a minute. Roots had been empty
    // for every client since this was written; where_am_i's root inference never once fired.
    const res: any = await (server as any).request({ method: 'roots/list', params: {} }, ListRootsResultSchema);
    cachedRoots = Array.isArray(res?.roots) ? res.roots : [];
    lastFetched = now;
    lastFetchFailed = !Array.isArray(res?.roots);
  } catch {
    // Client may not support roots; treat as empty.
    cachedRoots = [];
    lastFetched = now;
    lastFetchFailed = true;
  }
  return cachedRoots ?? [];
}

// Same as fetchRoots, but also says whether the client answered. read_smart needs the difference:
// "the client has no roots" and "we could not ask" both look like [] above, and only one of them
// may be read as permission.
//
// `fresh` skips the one-minute cache. read_smart passes it unless the client promised to send
// roots/list_changed (the server drops the cache on that notification): a root the user removed must
// stop being readable at once, not a minute later.
export async function fetchRootsChecked(server: Server, opts: { fresh?: boolean } = {}): Promise<{ roots: Root[]; failed: boolean }> {
  const roots = await fetchRoots(server, opts);
  return { roots, failed: lastFetchFailed };
}

export function invalidateRootsCache() {
  cachedRoots = null;
  lastFetched = 0;
  lastFetchFailed = false;
}

// Convert "file:///C:/Users/HP/foo" → "C:/Users/HP/foo" (or "/Users/foo" on POSIX)
export function rootPathFromUri(uri: string): string {
  if (uri.startsWith('file:///')) {
    let p = uri.slice('file:///'.length);
    // Windows: convert "C:/Users/..." (already POSIX-ish) — leave as-is, caller normalizes.
    if (process.platform === 'win32') {
      // also handle "C%3A/" encoding
      p = p.replace(/^([A-Za-z])(?:%3A|:)\//, '$1:/');
    } else {
      p = '/' + p;
    }
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  }
  return uri;
}

// Returns true if filePath is inside any of the roots (case-insensitive on win32).
export function isInsideRoots(filePath: string, roots: Root[]): boolean {
  if (roots.length === 0) return true; // no roots → no filtering
  const norm = process.platform === 'win32' ? filePath.toLowerCase().replace(/\\/g, '/') : filePath;
  return roots.some((r) => {
    const rp = rootPathFromUri(r.uri);
    const rpn = process.platform === 'win32' ? rp.toLowerCase().replace(/\\/g, '/') : rp;
    // Whole path segments only: root /work/app must not admit /work/app2/secret.
    const base = rpn.replace(/\/+$/, '');
    return norm === base || norm.startsWith(base + '/');
  });
}
