// Roots block — track the client's working roots (directories the agent is operating in).
//
// The server pulls roots from the client via server.request({method: 'roots/list'}) and caches them.
// Used by recall_file and read_smart to bias path-substring matches toward files inside a current root.
//
// MCP semantics: client owns the root list, server is informed. We refresh on demand
// (lazily on first use) and on roots/list_changed notification.

import { fileURLToPath } from 'node:url';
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

// Bumped whenever the client says its roots changed. An answer that was asked for before the bump
// describes roots that may be gone, so it is never cached or returned (Codex review 2 of #42).
let generation = 0;

async function askClient(server: Server): Promise<{ roots: Root[]; failed: boolean }> {
  try {
    // Protocol.request(request, RESULT schema). This once passed the REQUEST schema, so every client's
    // reply — `{ roots: [...] }` — failed validation, was swallowed by the catch below, and cached as
    // "no roots" for a minute. Roots had been empty for every client until that was fixed.
    const res: any = await (server as any).request({ method: 'roots/list', params: {} }, ListRootsResultSchema);
    return Array.isArray(res?.roots) ? { roots: res.roots, failed: false } : { roots: [], failed: true };
  } catch {
    // Client may not support roots, or did not answer.
    return { roots: [], failed: true };
  }
}

// Roots, and whether the client answered. "The client has no roots" and "we could not ask" are both []
// but only one of them may be read as permission — read_smart needs the difference.
//
// `fresh` skips the one-minute cache. read_smart passes it unless the client promised to send
// roots/list_changed (the server calls invalidateRootsCache on that notification): a root the user
// removed must stop being readable at once, not a minute later.
export async function fetchRootsChecked(server: Server, opts: { fresh?: boolean } = {}): Promise<{ roots: Root[]; failed: boolean }> {
  if (!opts.fresh && cachedRoots && Date.now() - lastFetched < STALE_MS) return { roots: cachedRoots, failed: lastFetchFailed };
  for (let attempt = 0; attempt < 3; attempt++) {
    const asked = generation;
    const answer = await askClient(server);
    if (asked !== generation) continue; // roots changed while we waited: ask again
    cachedRoots = answer.roots;
    lastFetchFailed = answer.failed;
    lastFetched = Date.now();
    return answer;
  }
  return { roots: [], failed: true }; // still changing: no answer we can stand on
}

export async function fetchRoots(server: Server, opts: { fresh?: boolean } = {}): Promise<Root[]> {
  return (await fetchRootsChecked(server, opts)).roots;
}

export function invalidateRootsCache() {
  generation++;
  cachedRoots = null;
  lastFetched = 0;
  lastFetchFailed = false;
}

// Convert "file:///C:/Users/HP/foo" → "C:/Users/HP/foo" (or "/Users/foo" on POSIX)
export function rootPathFromUri(uri: string): string {
  // The standard conversion first: it also handles a share (file://host/share/dir → \\host\share\dir
  // on Windows), which the hand-written path below returned unchanged, so a workspace on a share had no
  // usable root. Falls through when Node refuses the URI (for example a host on POSIX).
  if (/^file:/i.test(uri)) {
    try { return fileURLToPath(uri); } catch { /* fall through */ }
  }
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
