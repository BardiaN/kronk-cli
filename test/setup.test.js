import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODEL } from '../src/config.js';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../src/index.js', import.meta.url));

const BASE = 'unsloth/Qwen3.6-35B-A3B-UD-Q4_K_M';
/** Nothing listens here. */
const NO_SERVER = 'http://127.0.0.1:9/v1';
/** The kronk stub is a POSIX shell script; Windows spawns only .exe by bare name, so it cannot be put on PATH. */
const NO_STUB = process.platform === 'win32' && 'the kronk stub is a POSIX shell script, which Windows cannot spawn by bare name';

/** The block setup writes for the default model, as it must appear on disk. */
const ENTRY = [
  `  ${DEFAULT_MODEL}:`,
  '    context-window: 131072',
  '    nseq-max: 2',
  '    chat-template-kwargs:',
  '      preserve_thinking: true',
  '    sampling-parameters:',
  '      max_tokens: 16384',
];

/**
 * A stand-in for the `kronk` binary. It records the argv of every invocation,
 * so a test can prove what setup spawned — and, for --dry-run, that it spawned
 * nothing at all. `catalog show` is the only call whose output is parsed.
 */
const STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$KRONK_STUB_LOG"
if [ "$1 $2" = "catalog show" ]; then
  echo "Total Size:     21.45 GB"
  echo "Downloaded:     $KRONK_STUB_DOWNLOADED"
fi
exit \${KRONK_STUB_EXIT:-0}
`;

/** Minimal Kronk: enough for the server check and the post-restart poll. */
function startStub() {
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: BASE, object: 'model' }] }));
    }
    // Everything else 404s: modelLimits treats that as "native maximum unknown".
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `no route for ${url}` } }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/v1`,
      close: () => { server.closeAllConnections(); server.close(); },
    }));
  });
}

/**
 * A throwaway world: its own HOME, its own model_config.yaml, and a PATH that
 * contains nothing but the stub. The real ~/.kronk and the real kronk binary
 * are unreachable from here by construction.
 */
function world({ yaml, downloaded = 'true', kronk = true, models = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kronk-setup-'));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const modelsDir = join(dir, 'models');
  mkdirSync(home);
  mkdirSync(bin);
  if (models) mkdirSync(modelsDir);
  if (kronk) writeFileSync(join(bin, 'kronk'), STUB, { mode: 0o755 });

  const cfg = join(modelsDir, 'model_config.yaml');
  if (yaml !== undefined) writeFileSync(cfg, yaml);
  const log = join(dir, 'argv.log');

  return {
    dir, cfg, log,
    env: {
      PATH: bin,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: '1',
      KRONK_MODEL_CONFIG: cfg,
      KRONK_STUB_LOG: log,
      KRONK_STUB_DOWNLOADED: downloaded,
    },
    read: () => readFileSync(cfg, 'utf8'),
    /** The argv of every kronk invocation, one line each. */
    spawned: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
    backups: () => [1, 2, 3].map((n) => `${cfg}.bak${n === 1 ? '' : n}`).filter(existsSync),
  };
}

/** Run the CLI as a subprocess and report the exit code rather than throwing. */
async function cli(args, w, url, stdin = '') {
  const p = run(process.execPath, [CLI, ...args], {
    env: { ...w.env, KRONK_URL: url },
    timeout: 30_000,
  });
  p.child.stdin.end(stdin);
  try { return { code: 0, ...(await p) }; }
  catch (e) { return { code: e.code, stdout: e.stdout, stderr: e.stderr }; }
}

/** startStub + cli + close, since every test but the first wants exactly that. */
async function setup(args, w, stdin = '') {
  const stub = await startStub();
  try { return await cli(['setup', ...args], w, stub.url, stdin); }
  finally { stub.close(); }
}

// ---- 1. the server -------------------------------------------------------

test('setup with no server exits non-zero on the shared "Cannot reach" copy', async () => {
  const w = world();
  const r = await cli(['setup', '-y'], w, NO_SERVER);

  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Cannot reach Kronk at/);
  assert.match(r.stderr, /kronk server start --detach/);
  assert.deepEqual(w.spawned(), [], 'the binary is not touched before the server answers');
});

// ---- 2. nothing to do ----------------------------------------------------

test('an already-downloaded model with its profile in place changes nothing', { skip: NO_STUB }, async () => {
  const yaml = `version: 1\n\nmodels:\n${ENTRY.join('\n')}\n`;
  const w = world({ yaml });
  const r = await setup(['-y'], w);

  assert.equal(r.code, 0);
  assert.equal(w.read(), yaml, 'the file must not be rewritten');
  assert.deepEqual(w.backups(), [], 'no write, no backup');
  assert.match(r.stdout, /already downloaded/);
  assert.match(r.stdout, /already a profile/);
  assert.deepEqual(w.spawned(), [`catalog show ${BASE} --local`],
    'the presence check is the only thing that runs');
});

// ---- 3. the insertion ----------------------------------------------------

const ORIGINAL = `version: 1

# a comment that must survive
kms: {}

models:
  # chat profile
  other/Model-Q8:
    context-window: 32768

trailing: true
`;

const EXPECTED = `version: 1

# a comment that must survive
kms: {}

models:
${ENTRY.join('\n')}

  # chat profile
  other/Model-Q8:
    context-window: 32768

trailing: true
`;

test('the entry is inserted under the one models: key and nothing else moves', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL, downloaded: 'false' });
  const r = await setup(['-y'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.read(), EXPECTED);
  assert.deepEqual(w.backups(), [`${w.cfg}.bak`]);
  assert.equal(readFileSync(`${w.cfg}.bak`, 'utf8'), ORIGINAL, 'the backup is the file as it was');

  assert.deepEqual(w.spawned(), [
    `catalog show ${BASE} --local`,
    `model pull ${BASE}`,
    'server stop',
    'server start --detach',
  ]);
  assert.match(r.stdout, /server is back/);
});

test('an existing backup is never overwritten', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL });
  writeFileSync(`${w.cfg}.bak`, 'an older backup someone still wants\n');
  const r = await setup(['-y'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(`${w.cfg}.bak`, 'utf8'), 'an older backup someone still wants\n');
  assert.equal(readFileSync(`${w.cfg}.bak2`, 'utf8'), ORIGINAL);
  assert.match(r.stdout, /model_config\.yaml\.bak2/);
});

// ---- 4. no file ----------------------------------------------------------

test('a missing model_config.yaml is created with version, models and the entry', { skip: NO_STUB }, async () => {
  const w = world();
  const r = await setup(['-y'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.read(), `version: 1\n\nmodels:\n${ENTRY.join('\n')}\n`);
  assert.deepEqual(w.backups(), [], 'there was nothing to back up');
});

test('a missing ~/.kronk/models directory stops setup instead of creating one', { skip: NO_STUB }, async () => {
  const w = world({ models: false });
  const r = await setup(['-y'], w);

  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Kronk has never run here/);
  assert.equal(existsSync(w.cfg), false);
});

// ---- 5. no models: key ---------------------------------------------------

test('a file with no models: key gets the key and the entry appended', { skip: NO_STUB }, async () => {
  const w = world({ yaml: 'version: 1\nkms: {}\n' });
  const r = await setup(['-y'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.read(), `version: 1\nkms: {}\n\nmodels:\n${ENTRY.join('\n')}\n`);
  assert.equal(w.read().match(/^models:/gm).length, 1, 'exactly one models: key');
});

// ---- 6. two models: keys -------------------------------------------------

test('two top-level models: keys are refused, and the file is left alone', { skip: NO_STUB }, async () => {
  const yaml = `version: 1
models:
  a/b:
    context-window: 4096
version: 1
models:
  c/d:
    context-window: 4096
`;
  const w = world({ yaml });
  const r = await setup(['-y'], w);

  assert.notEqual(r.code, 0);
  assert.equal(w.read(), yaml, 'not one byte may change');
  assert.deepEqual(w.backups(), []);
  assert.match(r.stderr, new RegExp(`Refusing to edit ${w.cfg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(r.stderr, /2 top-level "models:" keys/);
  // The block is still printed so the user can paste it into the right section.
  assert.match(r.stdout + r.stderr, /preserve_thinking: true/);
});

// ---- 7. dry run ----------------------------------------------------------

test('--dry-run writes nothing, spawns nothing, and exits 0', async () => {
  const w = world({ yaml: ORIGINAL });
  const r = await setup(['--dry-run'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.read(), ORIGINAL);
  assert.deepEqual(w.backups(), []);
  assert.deepEqual(w.spawned(), [], 'a dry run starts no subprocess');
  assert.match(r.stdout, /would run: kronk model pull/);
  assert.match(r.stdout, /would run: kronk server start --detach/);
  assert.match(r.stdout, /nothing was written/);

  // It must not conjure a file either.
  const fresh = world();
  const second = await setup(['--dry-run'], fresh);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(existsSync(fresh.cfg), false);
});

// ---- declining ------------------------------------------------------------

test('declining the pull is not an error — it prints the command and exits 0', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL, downloaded: 'false' });
  const r = await setup([], w, 'n\n');

  assert.equal(r.code, 0);
  assert.equal(w.read(), ORIGINAL, 'declining stops before the file is touched');
  assert.deepEqual(w.spawned(), [`catalog show ${BASE} --local`], 'no pull was started');
  assert.match(r.stdout, new RegExp(`kronk model pull ${BASE}`));
});

test('the file write is a confirmation of its own, and declining it writes nothing', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL });
  const r = await setup([], w, 'n\n');

  assert.equal(r.code, 0);
  assert.equal(w.read(), ORIGINAL);
  assert.deepEqual(w.backups(), []);
  assert.match(r.stdout, /Nothing was written/);
  assert.ok(!w.spawned().includes('server stop'), 'and certainly no restart');
});

test('an input that has already ended declines instead of hanging or exiting quietly', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL });
  // Two questions, no stdin at all: the write, then — had it got that far — the
  // restart. Nothing may be written, and the walk must say why it stopped.
  const r = await setup([], w, '');

  assert.equal(r.code, 0);
  assert.equal(w.read(), ORIGINAL);
  assert.deepEqual(w.backups(), []);
  assert.match(r.stdout, /Nothing was written/);
});

// ---- 8. idempotence ------------------------------------------------------

test('a second run in a row changes nothing and exits 0', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL });
  const first = await setup(['-y'], w);
  assert.equal(first.code, 0, first.stderr);
  const after = w.read();

  const second = await setup(['-y'], w);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(w.read(), after, 'the second run is a no-op');
  assert.deepEqual(w.backups(), [`${w.cfg}.bak`], 'and takes no second backup');
  assert.match(second.stdout, /already a profile/);
});

// ---- 9. --model ----------------------------------------------------------

test('--model writes the overridden id and pulls its base', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL, downloaded: 'false' });
  const r = await setup(['-y', '--model', 'unsloth/Qwen3-0.6B-Q8_0/AGENT'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.match(w.read(), /^ {2}unsloth\/Qwen3-0\.6B-Q8_0\/AGENT:$/m);
  assert.doesNotMatch(w.read(), new RegExp(`^ {2}${DEFAULT_MODEL}:$`, 'm'));
  assert.ok(w.spawned().includes('model pull unsloth/Qwen3-0.6B-Q8_0'),
    'the profile suffix is stripped for the catalog id');
});

test('--context overrides the window that is written', { skip: NO_STUB }, async () => {
  const w = world();
  const r = await setup(['-y', '--context', '65536'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.match(w.read(), /^ {4}context-window: 65536$/m);
});

// ---- 10. no kronk on PATH ------------------------------------------------

test('a missing kronk binary is explained, not thrown, and nothing is written', async () => {
  const w = world({ yaml: ORIGINAL, kronk: false });
  const r = await setup(['-y'], w);

  assert.notEqual(r.code, 0);
  assert.equal(w.read(), ORIGINAL);
  assert.match(r.stderr, /No `kronk` binary on PATH/);
  assert.match(r.stderr, new RegExp(`kronk model pull ${BASE}`));
  assert.match(r.stderr, /kronk server start --detach/);
  assert.match(r.stderr, /preserve_thinking: true/, 'the block is printed to paste by hand');
});

// ---- 11. models: with no children ----------------------------------------

test('a childless models: key adopts the entry as its first child', { skip: NO_STUB }, async () => {
  const w = world({ yaml: 'version: 1\n\nmodels:\n' });
  const r = await setup(['-y'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.read(), `version: 1\n\nmodels:\n${ENTRY.join('\n')}\n`);
  assert.equal(w.read().match(/^models:/gm).length, 1, 'no second models: key');
});

// ---- line endings --------------------------------------------------------

test('a CRLF file keeps CRLF, on the old lines and the new ones alike', { skip: NO_STUB }, async () => {
  const crlf = 'version: 1\r\n\r\nmodels:\r\n  a/b:\r\n    context-window: 4096\r\n';
  const w = world({ yaml: crlf });
  const r = await setup(['-y'], w);

  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.read(),
    `version: 1\r\n\r\nmodels:\r\n${ENTRY.join('\r\n')}\r\n\r\n  a/b:\r\n    context-window: 4096\r\n`);
  assert.equal(w.read().includes('\n\n'), false, 'no bare LF may be introduced');
});

// ---- dispatch ------------------------------------------------------------

test('setup is dispatched as a subcommand, never sent to the model as a prompt', async () => {
  const w = world();
  const r = await cli(['setup', 'extra'], w, NO_SERVER);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /setup takes no arguments/);
});

// ---- the target id, the restart race, and the help -----------------------

import {
  setupTarget, needsAgentProfile, waitForStop, readPid, kronkBasePath, processAlive,
} from '../src/setup.js';
import { spawn } from 'node:child_process';

test('setupTarget: a bare id gets /AGENT, a fragment resolves like -m, a profile id is kept', () => {
  const served = ['unsloth/Qwen4-35B-A3B-UD-Q2_K_XL', BASE, `${BASE}/AGENT`];
  assert.deepEqual(setupTarget(undefined, served), { id: DEFAULT_MODEL, note: null });
  assert.equal(setupTarget('unsloth/Qwen4-35B-A3B-UD-Q2_K_XL', served).id, 'unsloth/Qwen4-35B-A3B-UD-Q2_K_XL/AGENT');
  assert.match(setupTarget('unsloth/Qwen4-35B-A3B-UD-Q2_K_XL', served).note, /added \/AGENT/);
  assert.equal(setupTarget('Qwen4', served).id, 'unsloth/Qwen4-35B-A3B-UD-Q2_K_XL/AGENT');
  assert.equal(setupTarget('Qwen3.6', served).id, `${BASE}/AGENT`, 'an existing profile is preferred');
  assert.deepEqual(setupTarget(`${BASE}/FAST`, served), { id: `${BASE}/FAST`, note: null });
  assert.equal(setupTarget('unsloth/Qwen3-0.6B-Q8_0', served).id, 'unsloth/Qwen3-0.6B-Q8_0/AGENT',
    'a model not served yet keeps its full id, plus /AGENT');
  assert.match(setupTarget('Qwen9', served).error, /full catalog id/);
});

test('--model with a bare id writes an /AGENT profile, not settings on the model itself', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL, downloaded: 'false' });
  const r = await setup(['-y', '--model', 'unsloth/Qwen3-0.6B-Q8_0'], w);
  assert.equal(r.code, 0, r.stderr);
  assert.match(w.read(), /^ {2}unsloth\/Qwen3-0\.6B-Q8_0\/AGENT:$/m);
  assert.doesNotMatch(w.read(), /^ {2}unsloth\/Qwen3-0\.6B-Q8_0:$/m);
  assert.match(r.stdout, /added \/AGENT/);
});

test('--model with a fragment of a served id resolves it; one matching nothing is refused', { skip: NO_STUB }, async () => {
  const w = world({ yaml: ORIGINAL });
  const r = await setup(['-y', '--model', 'Qwen3.6'], w);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(w.read().split('\n').includes(`  ${BASE}/AGENT:`), w.read());

  const w2 = world({ yaml: ORIGINAL });
  const r2 = await setup(['-y', '--model', 'NoSuchModel'], w2);
  assert.equal(r2.code, 2);
  assert.match(r2.stderr, /full catalog id/);
  assert.deepEqual(w2.spawned(), [], 'nothing was pulled or restarted');
  assert.equal(w2.read(), ORIGINAL);
});

test('waitForStop waits for the PID to go, gives up at the timeout, and has nothing to wait for without one', async () => {
  let left = 3;
  assert.equal(await waitForStop(42, { pollMs: 1, alive: () => left-- > 0 }), true);
  assert.equal(left, -1);
  assert.equal(await waitForStop(42, { timeoutMs: 20, pollMs: 5, alive: () => true }), false);
  assert.equal(await waitForStop(null, { alive: () => { throw new Error('not called'); } }), true);
  assert.equal(processAlive(process.pid), true);
});

test('readPid reads Kronk\'s pid file under KRONK_BASE_PATH, else ~/.kronk, and distrusts junk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kronk-pid-'));
  assert.equal(kronkBasePath({ KRONK_BASE_PATH: dir }), dir);
  assert.match(kronkBasePath({}), /\.kronk$/);
  const f = join(dir, 'kronk.pid');
  writeFileSync(f, '14826\n');
  assert.equal(readPid(f), 14826);
  writeFileSync(f, 'garbage');
  assert.equal(readPid(f), null);
  assert.equal(readPid(join(dir, 'missing.pid')), null);
});

test('the restart starts the new server only after the old process has exited', { skip: NO_STUB }, async () => {
  // The old "server": a real process that takes a while to exit once told to,
  // the way Kronk holds its database lock while it shuts down.
  const w = world({ yaml: ORIGINAL });
  const kronkDir = join(w.env.HOME, '.kronk');
  mkdirSync(kronkDir);
  const old = spawn(process.execPath, ['-e', `
    const { appendFileSync } = require('node:fs');
    process.on('SIGTERM', () => setTimeout(() => { appendFileSync(process.argv[1], 'old server exited\\n'); process.exit(0); }, 800));
    setInterval(() => {}, 1000);
  `, w.log], { stdio: 'ignore' });
  writeFileSync(join(kronkDir, 'kronk.pid'), `${old.pid}\n`);
  // The stub's `server stop` signals it and returns at once, as the real one does.
  writeFileSync(join(w.dir, 'bin', 'kronk'), STUB.replace(
    'exit ${KRONK_STUB_EXIT:-0}',
    'if [ "$1 $2" = "server stop" ]; then read p < "$HOME/.kronk/kronk.pid"; kill "$p"; fi\nexit ${KRONK_STUB_EXIT:-0}',
  ), { mode: 0o755 });
  try {
    const r = await setup(['-y'], w);
    assert.equal(r.code, 0, r.stderr);
    const lines = w.spawned().filter((l) => l.startsWith('server ') || l === 'old server exited');
    assert.deepEqual(lines, ['server stop', 'old server exited', 'server start --detach']);
  } finally { old.kill('SIGKILL'); }
});

test('needsAgentProfile: a bare agent-capable id with no /AGENT beside it', () => {
  const ids = ['a/x', 'a/x/AGENT', 'a/y', 'a/tiny'];
  assert.equal(needsAgentProfile('a/x', ids), false);
  assert.equal(needsAgentProfile('a/x/AGENT', ids), false);
  assert.equal(needsAgentProfile('a/y', ids), true);
  assert.equal(needsAgentProfile('a/tiny', ids, false), false);
});

test('setup --help prints setup\'s own usage, not the general help', async () => {
  const w = world({ yaml: ORIGINAL });
  const r = await cli(['setup', '--help'], w, NO_SERVER);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /kronk-cli setup \[--model <id>\]/);
  assert.match(r.stdout, /\/AGENT is added when the id has no profile suffix/);
  assert.doesNotMatch(r.stdout, /SUBCOMMANDS/);
});
