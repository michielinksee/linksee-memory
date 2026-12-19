// read_smart guard: which paths the tool may read.
//
// Reported by Mohamad Njadat (GitHub: njadtmohmad), 2026-11-09: read_smart read any absolute path
// the model passed. A host's own permission rules for its file reader (for example a deny rule on
// ~/.ssh) do not apply to an MCP tool, so a prompt-injected "read ~/.ssh/id_rsa with read_smart"
// went through.
//
// Two checks, both before any stat or read:
//   1. Secret files are refused always. No setting turns this off.
//   2. When the client declares MCP roots, the file must be inside one of them (or inside a directory
//      the user listed in LINKSEE_READ_ROOTS). Fail closed: roots declared but not obtained → refused.
//      A client that does not declare roots gets no directory restriction (there is nothing to check
//      against), unless LINKSEE_READ_ROOTS is set, which then is the whole allowed set.
//
// Both checks run on the path as written (resolved, no filesystem access) and on its real path
// (symlinks, junctions and Windows short names followed), so a link inside a root that points at a
// secret or outside the roots is refused too.

import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';

export type ReadGuardResult =
  | { ok: true; realPath: string | null }
  | { ok: false; reason: 'secret_file' | 'outside_roots' | 'roots_unavailable' | 'bad_path'; error: string };

export interface ReadGuardContext {
  /** Directories the client gave as MCP roots (already converted from file:// URIs). */
  clientRoots: string[];
  /** The client declared the roots capability. */
  clientDeclaresRoots: boolean;
  /** roots/list was asked and failed. */
  rootsFetchFailed: boolean;
  /** Directories from LINKSEE_READ_ROOTS. */
  extraRoots: string[];
  /** Defaults to process.platform; tests pass it. */
  platform?: NodeJS.Platform;
}

const FALLBACK = 'Read it with your host\'s own file reader instead, which applies the user\'s permission rules.';

// A directory with one of these names holds credentials; nothing under it is read.
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.azure', '.password-store']);

// Consecutive path segments (lowercase) that mark a credential store.
const SECRET_SEQUENCES: string[][] = [
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['appdata', 'roaming', 'gcloud'],
  ['appdata', 'roaming', 'github cli'],
  ['library', 'keychains'],
  ['.docker', 'config.json'],
  ['.terraform.d', 'credentials.tfrc.json'],
  ['.claude', '.credentials.json'],
  ['.codex', 'auth.json'],
];

// File names (lowercase) that are credentials wherever they sit.
const SECRET_NAMES = new Set([
  '.netrc', '_netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass', '.htpasswd',
  '.envrc', 'credentials.json', 'service-account.json', 'kubeconfig',
]);

const SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.ppk', '.jks', '.keystore', '.kdbx', '.keychain', '.keychain-db'];

// .env.example and friends are templates checked into repositories, not secrets.
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults)$/;

function segmentsOf(p: string): string[] {
  return p
    .replace(/\\/g, '/')
    .split('/')
    // Windows ignores trailing dots and spaces in a name ("id_rsa." opens "id_rsa").
    .map((s) => s.toLowerCase().replace(/[. ]+$/, (m) => (s.length === m.length ? m : '')))
    .filter((s) => s.length > 0);
}

/** True when the path names a well-known secret file or sits in a credential directory. */
export function isSecretPath(p: string): boolean {
  const segs = segmentsOf(p);
  if (segs.length === 0) return false;

  for (const s of segs) if (SECRET_DIRS.has(s)) return true;

  for (const seq of SECRET_SEQUENCES) {
    for (let i = 0; i + seq.length <= segs.length; i++) {
      if (seq.every((part, j) => segs[i + j] === part)) return true;
    }
  }

  const name = segs[segs.length - 1];
  if (SECRET_NAMES.has(name)) return true;
  if (name === '.env' || (name.startsWith('.env.') && !ENV_TEMPLATE.test(name))) return true;
  // Private keys: id_rsa, id_ed25519, id_ecdsa_sk ... The .pub half is public.
  if (/^id_[a-z0-9_-]+$/.test(name) && !name.endsWith('.pub')) return true;
  if (SECRET_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
  return false;
}

function normForCompare(p: string, platform: NodeJS.Platform): string {
  let n = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (platform === 'win32') n = n.toLowerCase();
  return n;
}

/** True when filePath is dir itself or below it. A sibling sharing a prefix (/work/app2 vs /work/app) is not. */
export function isInsideDir(filePath: string, dir: string, platform: NodeJS.Platform = process.platform): boolean {
  const f = normForCompare(filePath, platform);
  const d = normForCompare(dir, platform);
  if (d.length === 0) return f.startsWith('/'); // dir was "/" (POSIX root)
  return f === d || f.startsWith(d + '/');
}

function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/** Parse LINKSEE_READ_ROOTS: absolute directories separated by the platform path delimiter (; or :). */
export function parseExtraRoots(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(delimiter)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && isAbsolute(s));
}

export function checkReadAllowed(inputPath: unknown, ctx: ReadGuardContext): ReadGuardResult {
  const platform = ctx.platform ?? process.platform;

  if (typeof inputPath !== 'string' || inputPath.length === 0 || inputPath.includes('\0')) {
    return { ok: false, reason: 'bad_path', error: 'path must be a non-empty string' };
  }
  const lexical = resolve(inputPath);

  // Windows alternate data streams ("file::$DATA", "file:stream") name the same file under another spelling.
  if (platform === 'win32' && lexical.replace(/^[A-Za-z]:/, '').replace(/^\\\\[?.]\\[A-Za-z]:/, '').includes(':')) {
    return { ok: false, reason: 'bad_path', error: 'read_smart does not read paths that contain ":" after the drive letter' };
  }

  const real = realOrNull(lexical);

  // 1. Secret files — always.
  if (isSecretPath(lexical) || (real !== null && isSecretPath(real))) {
    return {
      ok: false,
      reason: 'secret_file',
      error: `read_smart does not read credential files (${inputPath}). ${FALLBACK}`,
    };
  }

  // 2. Roots.
  if (ctx.clientDeclaresRoots && ctx.rootsFetchFailed) {
    return {
      ok: false,
      reason: 'roots_unavailable',
      error: `read_smart could not get the workspace roots from the client, so it reads nothing. ${FALLBACK}`,
    };
  }
  const restricted = ctx.clientDeclaresRoots || ctx.extraRoots.length > 0;
  if (restricted) {
    const allowed: string[] = [];
    for (const r of [...ctx.clientRoots, ...ctx.extraRoots]) {
      if (!r || !isAbsolute(r)) continue;
      const rl = resolve(r);
      allowed.push(rl);
      const rr = realOrNull(rl);
      if (rr !== null) allowed.push(rr);
    }
    // An existing file is judged by where it really is; a missing one by the path as written
    // (so "not found" is not an oracle for what exists outside the roots).
    const subject = real ?? lexical;
    const inside = allowed.some((d) => isInsideDir(subject, d, platform));
    if (!inside) {
      return {
        ok: false,
        reason: 'outside_roots',
        error:
          `read_smart reads only inside the workspace roots (${inputPath} is outside). ${FALLBACK} ` +
          'To let read_smart read another directory, the user can list it in LINKSEE_READ_ROOTS.',
      };
    }
  }

  return { ok: true, realPath: real };
}
