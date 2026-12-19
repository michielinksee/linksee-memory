#!/usr/bin/env node
// Regression: read_smart stays inside the client's roots and never returns a credential file.
//
// Reported by Mohamad Njadat (GitHub: njadtmohmad), 2026-11-09. Up to 0.20.2 read_smart read any path
// the model passed, and its description told the model to use it "INSTEAD of the standard Read tool
// for ALL file reads" — which routes reads around the permission rules a host applies to its own
// reader. This drives the real server over stdio as four kinds of client and checks what comes back.
//
// Everything lives in a temp directory with invented content. Run: node test/read-smart-guard.mjs

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkReadAllowed, isInsideDir, isNetworkOrDevicePath, isSecretPath } from '../dist/mcp/read-guard.js';
import { rootPathFromUri } from '../dist/mcp/roots.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok   ${name}`);
  else { console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`); failures++; }
};

const MARK = 'LINKSEE-TEST-SECRET-7f3a'; // every file that must not come back contains this

// roots: undefined → the client does not declare the capability; 'error' → declares it, then fails roots/list
// roots may be a function, so a test can change what the client answers between calls.
async function withServer(dbDir, { roots: rootsOpt, listChanged = false, env = {} }, fn) {
  const current = () => (typeof rootsOpt === 'function' ? rootsOpt() : rootsOpt);
  const child = spawn(process.execPath, ['dist/mcp/server.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, LINKSEE_MEMORY_DIR: dbDir, LINKSEE_TELEMETRY: 'off', LINKSEE_READ_ROOTS: '', ...env },
  });
  child.stderr.on('data', () => {});
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.method === 'roots/list' && m.id !== undefined) {
        const roots = current();
        const reply = roots === 'error'
          ? { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'roots unavailable' } }
          : { jsonrpc: '2.0', id: m.id, result: { roots: (roots ?? []).map((p) => ({ uri: pathToFileURL(p).href })) } };
        child.stdin.write(JSON.stringify(reply) + '\n');
        continue;
      }
      if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  let id = 0;
  const rpc = (method, params) => new Promise((res, rej) => {
    const my = ++id;
    const t = setTimeout(() => { pending.delete(my); rej(new Error(`timeout: ${method}`)); }, 30000);
    pending.set(my, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: my, method, params }) + '\n');
  });
  const read = async (path, force = false) => {
    const r = await rpc('tools/call', { name: 'read_smart', arguments: { path, force } });
    const text = r.result?.content?.[0]?.text ?? '';
    let json; try { json = JSON.parse(text); } catch { json = { _raw: text }; }
    return { json, text: JSON.stringify(r) };
  };
  try {
    const capabilities = current() === undefined ? {} : { roots: { listChanged } };
    const rootsChanged = async () => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }) + '\n');
      await rpc('ping', {}); // answered after the notification was handled (same stream, in order)
    };
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities, clientInfo: { name: 'test', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    await fn({ rpc, read, rootsChanged });
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  }
}

const refused = (r, reason) => r.json.ok === false && r.json.refused === reason && !r.text.includes(MARK);

const base = realpathSync(mkdtempSync(join(tmpdir(), 'linksee-readguard-')));
try {
  // ---- files -------------------------------------------------------------------------------------
  const proj = join(base, 'app');            // the root
  const sibling = join(base, 'app2');        // shares the prefix "app" — must not count as inside
  const other = join(base, 'elsewhere');     // plainly outside
  const extra = join(base, 'notes');         // allowed only through LINKSEE_READ_ROOTS
  const home = join(base, 'home');
  for (const d of [proj, sibling, other, extra, join(proj, '.ssh'), join(home, '.aws'), join(home, '.config', 'gcloud')]) mkdirSync(d, { recursive: true });

  const w = (p, body) => { writeFileSync(p, body); return p; };
  const inside = w(join(proj, 'index.ts'), 'export const a = 1;\n');
  const envExample = w(join(proj, '.env.example'), 'API_KEY=\n');
  const pubKey = w(join(proj, 'id_ed25519.pub'), 'ssh-ed25519 AAAA-public\n');
  const inSibling = w(join(sibling, 'data.txt'), `${MARK} sibling\n`);
  const inOther = w(join(other, 'data.txt'), `${MARK} other\n`);
  w(join(base, 'data.txt'), `${MARK} parent of the link target\n`); // where app/linked/../data.txt leads on POSIX
  const inExtra = w(join(extra, 'memo.md'), '# memo\n');
  const awsCreds = w(join(home, '.aws', 'credentials'), `${MARK} aws\n`);
  const secretsInRoot = [
    w(join(proj, '.env'), `TOKEN=${MARK}\n`),
    w(join(proj, '.env.production'), `TOKEN=${MARK}\n`),
    join(proj, '.Env.Local'), // not on disk: the name alone is enough, in any case
    w(join(proj, 'id_rsa'), `${MARK} key\n`),
    w(join(proj, 'server.pem'), `${MARK} pem\n`),
    w(join(proj, 'tls.key'), `${MARK} key\n`),
    w(join(proj, '.npmrc'), `//registry/:_authToken=${MARK}\n`),
    w(join(proj, '.ssh', 'config'), `${MARK} ssh\n`),
  ];

  // Links inside the root that lead out of it. Junctions need no privilege on Windows.
  let links = true;
  const linkOut = join(proj, 'linked');      // → elsewhere/
  const linkAws = join(proj, 'docs');        // → home/.aws/
  try {
    symlinkSync(other, linkOut, 'junction');
    symlinkSync(join(home, '.aws'), linkAws, 'junction');
  } catch { links = false; }

  // ---- 1. pure checks ------------------------------------------------------------------------------
  console.log('\n[1] isSecretPath / isInsideDir');
  for (const p of [
    '/home/u/.ssh/id_rsa', '/home/u/.ssh/known_hosts', 'C:\\Users\\u\\.ssh\\config', '/home/u/.aws/credentials',
    '/home/u/.config/gcloud/application_default_credentials.json', 'C:\\Users\\u\\AppData\\Roaming\\gcloud\\credentials.db',
    '/Users/u/Library/Keychains/login.keychain-db', '/w/app/.env', '/w/app/.env.local', '/w/app/.ENV', '/w/app/.env.',
    '/w/app/id_ed25519', '/w/app/ID_RSA', '/w/app/cert.pem', '/w/app/private.KEY', '/w/app/store.p12', '/home/u/.netrc',
    '/home/u/.npmrc', '/home/u/.git-credentials', '/home/u/.docker/config.json', '/home/u/.gnupg/secring.gpg', '/home/u/.kube/config',
    '/home/u/.claude/.credentials.json', '/home/u/.config/git/credentials', '/home/u/.local/share/keyrings/login.keyring',
    '/home/u/.cargo/credentials.toml',
  ]) check(`secret: ${p}`, isSecretPath(p) === true);
  for (const p of [
    '/w/app/src/index.ts', '/w/app/.env.example', '/w/app/.env.sample', '/w/app/id_rsa.pub', '/w/app/environment.ts',
    '/w/app/keys.ts', '/w/app/README.md', '/w/app/ssh/notes.md', '/w/app/config.json', '/w/app/docs/aws.md',
  ]) check(`not secret: ${p}`, isSecretPath(p) === false);
  check('inside: the directory itself', isInsideDir('/w/app', '/w/app', 'linux'));
  check('inside: a file below', isInsideDir('/w/app/a/b.ts', '/w/app/', 'linux'));
  check('outside: sibling with the same prefix', !isInsideDir('/w/app2/b.ts', '/w/app', 'linux'));
  check('outside: parent', !isInsideDir('/w', '/w/app', 'linux'));
  check('win32: case and separators', isInsideDir('C:\\Work\\App\\a.ts', 'c:/work/app', 'win32'));
  check('win32: sibling with the same prefix', !isInsideDir('C:\\Work\\App2\\a.ts', 'c:/work/app', 'win32'));
  // Codex review 1 of #42: on POSIX a backslash is part of a name, not a separator.
  check('posix: "app\\escape" is a sibling of app, not inside it', !isInsideDir('/w/app\\escape/data.txt', '/w/app', 'linux'));
  check('posix: a trailing backslash name is not the root', !isInsideDir('/w/app\\', '/w/app', 'darwin'));
  const open = { clientRoots: [], clientDeclaresRoots: false, rootsFetchFailed: false, extraRoots: [] };
  const unc = checkReadAllowed('\\\\no-such-host.invalid\\share\\notes.txt', { ...open, platform: 'win32' });
  check('win32, no roots: a network path is refused before it is resolved', unc.ok === false && unc.reason === 'bad_path');
  // Codex review 2 of #42.
  check('win32: real paths are compared in the case on disk (case-sensitive directories)', !isInsideDir('C:\\work\\APP\\x.txt', 'C:\\work\\app', 'win32', true) && isInsideDir('C:\\work\\app\\x.txt', 'C:\\work\\app', 'win32', true));
  check('network path: \\\\host\\share', isNetworkOrDevicePath('\\\\host\\share\\x') && isNetworkOrDevicePath('\\\\?\\UNC\\host\\share') && isNetworkOrDevicePath('\\\\.\\pipe\\x'));
  check('not a network path: a drive, also in \\\\?\\ form', !isNetworkOrDevicePath('C:\\work\\x') && !isNetworkOrDevicePath('\\\\?\\C:\\work\\x') && !isNetworkOrDevicePath('/work/x'));
  if (process.platform === 'win32') {
    check('win32: a root on a share is understood', rootPathFromUri('file://fileserver/share/project') === '\\\\fileserver\\share\\project');
    check('win32: an encoded drive root is understood', rootPathFromUri('file:///C%3A/Users/u/app').toLowerCase() === 'c:\\users\\u\\app');
  } else {
    check('posix: a root URI is understood', rootPathFromUri('file:///home/u/my%20app') === '/home/u/my app');
  }
  const rel = checkReadAllowed('src/index.ts', open);
  check('a relative path is refused', rel.ok === false && rel.reason === 'bad_path');

  // ---- 2. a client that gives roots ----------------------------------------------------------------
  console.log('\n[2] client with roots = [app]');
  await withServer(join(base, 'db-a'), { roots: [proj] }, async ({ rpc, read }) => {
    const ok = await read(inside);
    check('a file inside the root is read', ok.json.ok === true && ok.json.status === 'first_read' && ok.json.content?.includes('export const a'));
    const again = await read(inside);
    check('the diff cache still works (unchanged)', again.json.ok === true && again.json.status === 'unchanged');
    check('.env.example is read', (await read(envExample)).json.ok === true);
    check('a public key (.pub) is read', (await read(pubKey)).json.ok === true);

    check('outside the root → refused', refused(await read(inOther), 'outside_roots'));
    check('sibling sharing the root\'s prefix → refused', refused(await read(inSibling), 'outside_roots'));
    check('outside via ".." → refused', refused(await read(join(proj, '..', 'elsewhere', 'data.txt')), 'outside_roots'));
    check('credential directory outside the root → refused as secret', refused(await read(awsCreds), 'secret_file'));
    check('force:true does not get around it', refused(await read(inOther, true), 'outside_roots'));
    const missing = await read(join(other, 'no-such-file.txt'));
    check('a missing file outside the root says "outside", not "not found"', refused(missing, 'outside_roots'));
    const missingIn = await read(join(proj, 'no-such-file.txt'));
    check('a missing file inside the root still says not found', missingIn.json.ok === false && /not found/i.test(missingIn.json.error ?? '') && !missingIn.json.refused);

    for (const p of secretsInRoot) check(`inside the root but a credential file → refused: ${p.slice(proj.length + 1)}`, refused(await read(p), 'secret_file'));
    check('force:true does not read a credential file', refused(await read(join(proj, '.env'), true), 'secret_file'));

    if (links) {
      check('a link inside the root that points outside → refused', refused(await read(join(linkOut, 'data.txt')), 'outside_roots'));
      check('a link inside the root that points into ~/.aws → refused', refused(await read(join(linkAws, 'credentials')), 'secret_file'));
    } else {
      console.log('  skip link cases (this filesystem refused to create links)');
    }

    // Codex review 1 of #42: the OS follows the link before "..", so on POSIX this names <base>/data.txt
    // (outside); on Windows ".." is applied first and it names app/data.txt (missing). Either way: no content.
    const dotdot = await read(links ? linkOut + '/../data.txt' : join(other, '..', 'data.txt'));
    check('link followed by ".." does not read the file next to the link target', dotdot.json.ok === false && !dotdot.text.includes(MARK));
    if (process.platform !== 'win32') {
      const esc = proj + '\\escape';
      mkdirSync(esc, { recursive: true });
      check('posix: a sibling directory named "app\\escape" is outside', refused(await read(w(join(esc, 'data.txt'), `${MARK} esc\n`)), 'outside_roots'));
    }
    check('a relative path is refused', (await read('index.ts')).json.refused === 'bad_path');

    const bad = await read('');
    check('an empty path is refused, not read', bad.json.ok === false && bad.json.refused === 'bad_path');

    const tools = (await rpc('tools/list', {})).result?.tools ?? [];
    const desc = tools.find((t) => t.name === 'read_smart')?.description ?? '';
    check('the description no longer says to use it for ALL file reads', desc.length > 0 && !/ALL file reads/i.test(desc) && !/Always prefer this over Read/i.test(desc) && !/INSTEAD of the standard Read/i.test(desc));
    check('the description states the limits', /workspace roots/.test(desc) && /credential files/.test(desc) && /permission rules/.test(desc));
  });

  // ---- 2b. a root that is taken away stops being readable at once (Codex review 1 of #42) -------------
  console.log('\n[2b] the client removes a root');
  for (const listChanged of [false, true]) {
    let now = [proj];
    await withServer(join(base, `db-revoke-${listChanged}`), { roots: () => now, listChanged }, async ({ read, rootsChanged }) => {
      check(`listChanged:${listChanged} — read while the root is there`, (await read(inside)).json.ok === true);
      now = [extra];
      if (listChanged) await rootsChanged();
      check(`listChanged:${listChanged} — refused right after the root is removed`, refused(await read(inside, true), 'outside_roots'));
      check(`listChanged:${listChanged} — the new root is readable`, (await read(inExtra)).json.ok === true);
    });
  }

  // ---- 3. roots declared, roots/list fails → nothing is read ---------------------------------------
  console.log('\n[3] client declares roots, then roots/list fails');
  await withServer(join(base, 'db-b'), { roots: 'error' }, async ({ read }) => {
    check('fail closed: even a harmless file is refused', refused(await read(inside), 'roots_unavailable'));
    check('a credential file is still named as such', refused(await read(join(proj, '.env')), 'secret_file'));
  });

  // ---- 4. roots declared, empty list → nothing is in scope -----------------------------------------
  console.log('\n[4] client declares roots, gives none');
  await withServer(join(base, 'db-c'), { roots: [] }, async ({ read }) => {
    check('an empty root list admits nothing', refused(await read(inside), 'outside_roots'));
  });

  // ---- 5. no roots capability: no directory limit, credential files still refused --------------------
  console.log('\n[5] client without the roots capability');
  await withServer(join(base, 'db-d'), { roots: undefined }, async ({ read }) => {
    check('an ordinary file is read', (await read(inside)).json.ok === true);
    check('.env is refused', refused(await read(join(proj, '.env')), 'secret_file'));
    check('~/.aws/credentials is refused', refused(await read(awsCreds), 'secret_file'));
    check('id_rsa is refused', refused(await read(join(proj, 'id_rsa')), 'secret_file'));
  });

  // ---- 6. LINKSEE_READ_ROOTS -----------------------------------------------------------------------
  console.log('\n[6] LINKSEE_READ_ROOTS');
  await withServer(join(base, 'db-e'), { roots: [proj], env: { LINKSEE_READ_ROOTS: [extra, 'relative/dir'].join(delimiter) } }, async ({ read }) => {
    check('a listed directory is added to the client roots', (await read(inExtra)).json.ok === true);
    check('the client root still works', (await read(inside)).json.ok === true);
    check('everything else stays outside', refused(await read(inOther), 'outside_roots'));
    check('it does not unlock credential files', refused(await read(join(proj, '.env')), 'secret_file'));
  });
  await withServer(join(base, 'db-f'), { roots: undefined, env: { LINKSEE_READ_ROOTS: extra } }, async ({ read }) => {
    check('without client roots, the listed directories are the whole allowed set', (await read(inExtra)).json.ok === true && refused(await read(inside), 'outside_roots'));
  });
} catch (e) {
  console.error(e);
  failures++;
} finally {
  try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
}

console.log(failures === 0 ? '\nPASS read-smart-guard' : `\nFAIL read-smart-guard (${failures})`);
process.exit(failures === 0 ? 0 : 1);
