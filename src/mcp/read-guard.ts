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
// Order matters (Codex review 1 of #42):
//   - The path as written is judged first, with no filesystem access. Only a path that passes is
//     resolved, so a refused path (for example \\some-host\share\x on Windows) is never touched.
//   - Then its real path (symlinks, junctions, Windows short names followed) is judged the same way,
//     and THAT is the path the caller must read. Reading the written path again would let
//     "root/link/../x" be judged as root/x and read as <link target>/../x.
//   - "\" is a separator on Windows only. On POSIX it is an ordinary character in a name
//     ("/work/app\x" is a sibling of /work/app, not a file inside it).

import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';

export type ReadGuardResult =
  /** realPath is the file to read (null: nothing exists there). Never read the written path. */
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

// Deliberately treats "\" as a separator on every platform: for the secret check, reading too much
// into a name only refuses more.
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
  if (platform === 'win32') return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return p.replace(/\/+$/, '');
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
  if (!isAbsolute(inputPath)) {
    return { ok: false, reason: 'bad_path', error: 'read_smart needs an absolute path' };
  }
  const lexical = resolve(inputPath);

  // Windows alternate data streams ("file::$DATA", "file:stream") name the same file under another spelling.
  if (platform === 'win32' && lexical.replace(/^[A-Za-z]:/, '').replace(/^\\\\[?.]\\[A-Za-z]:/, '').includes(':')) {
    return { ok: false, reason: 'bad_path', error: 'read_smart does not read paths that contain ":" after the drive letter' };
  }

  const refuseSecret = (): ReadGuardResult => ({
    ok: false,
    reason: 'secret_file',
    error: `read_smart does not read credential files (${inputPath}). ${FALLBACK}`,
  });
  const refuseOutside = (): ReadGuardResult => ({
    ok: false,
    reason: 'outside_roots',
    error:
      `read_smart reads only inside the workspace roots (${inputPath} is outside). ${FALLBACK} ` +
      'To let read_smart read another directory, the user can list it in LINKSEE_READ_ROOTS.',
  });

  // ---- A. the path as written: no filesystem access for the requested path up to here -------------
  if (isSecretPath(inputPath) || isSecretPath(lexical)) return refuseSecret();

  if (ctx.clientDeclaresRoots && ctx.rootsFetchFailed) {
    return {
      ok: false,
      reason: 'roots_unavailable',
      error: `read_smart could not get the workspace roots from the client, so it reads nothing. ${FALLBACK}`,
    };
  }

  const restricted = ctx.clientDeclaresRoots || ctx.extraRoots.length > 0;
  const allowed: string[] = [];
  if (restricted) {
    // Roots come from the client and the user, not from the model, so resolving them is fine.
    for (const r of [...ctx.clientRoots, ...ctx.extraRoots]) {
      if (!r || !isAbsolute(r)) continue;
      const rl = resolve(r);
      allowed.push(rl);
      const rr = realOrNull(rl);
      if (rr !== null) allowed.push(rr);
    }
    if (!allowed.some((d) => isInsideDir(lexical, d, platform))) return refuseOutside();
  } else if (platform === 'win32' && /^[\\/]{2}/.test(inputPath)) {
    // No roots to hold it to: a network or device path (\\host\share, \\?\, \\.\) would make the
    // server reach out to whatever host the model was told to name.
    return { ok: false, reason: 'bad_path', error: `read_smart does not read network or device paths (${inputPath}). ${FALLBACK}` };
  }

  // ---- B. where the path really leads ----------------------------------------------------------------
  // Resolved from the path as written, not from `lexical`: the OS follows a link before it applies "..".
  const real = realOrNull(inputPath);
  if (real === null) return { ok: true, realPath: null };

  if (isSecretPath(real)) return refuseSecret();
  if (restricted && !allowed.some((d) => isInsideDir(real, d, platform))) return refuseOutside();

  return { ok: true, realPath: real };
}
