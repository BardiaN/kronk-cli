import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStub } from './fixtures/kronk-stub.js';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32' && 'Windows has no SIGINT delivery to a child: kill() terminates it outright';

/**
 * A one-shot run that Ctrl-C stopped must say so in its exit status (130), and
 * only after the interrupt hook has finished. A run that was not interrupted
 * still exits 0. Real CLI, real SIGINT, stubbed Kronk.
 */

const CLI = fileURLToPath(new URL('../src/index.js', import.meta.url));

function setup(stubUrl, hookCmd) {
  const dir = mkdtempSync(join(tmpdir(), 'kronk-sigint-'));
  const cfg = join(dir, 'rc.json');
  writeFileSync(cfg, JSON.stringify(hookCmd ? { hooks: { interrupt: [{ command: hookCmd, timeout: 10 }] } } : {}));
  const env = {
    ...process.env, KRONK_URL: stubUrl, KRONK_CONFIG: cfg, HOME: dir, USERPROFILE: dir, NO_COLOR: '1', KRONK_MODEL: 'stub/small',
  };
  for (const k of ['KRONK_WARM', 'KRONK_NO_THINK', 'KRONK_PRESERVE_THINKING']) delete env[k];
  return { dir, env };
}

/** Spawn the CLI; resolves with the exit status and signal once it ends. */
function run(env, args, { onStart } = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.resume();
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  onStart?.(child);
  return done;
}

test('SIGINT mid-stream exits 130, after the interrupt hook has finished', { skip: WIN }, async (t) => {
  let arrived;
  const inFlight = new Promise((res) => { arrived = res; });
  const stub = await startStub({ ids: ['stub/small'], delayMs: 20_000, onChat: () => arrived() });
  t.after(() => stub.close());
  const dir = mkdtempSync(join(tmpdir(), 'kronk-sigint-marker-'));
  const marker = join(dir, 'hook-done.txt');
  const { env } = setup(stub.url, `sleep 0.5; echo done > '${marker}'`);

  const r = await run(env, ['--yes', '--no-warm', 'say hi'], {
    onStart: (child) => { inFlight.then(() => child.kill('SIGINT')); },
  });
  assert.equal(r.signal, null, r.stderr);
  assert.equal(r.code, 130, r.stderr);
  assert.ok(existsSync(marker), 'the interrupt hook must have finished before the process exited');
  assert.equal(readFileSync(marker, 'utf8').trim(), 'done');
});

test('a one-shot run that completes normally still exits 0', { skip: WIN }, async (t) => {
  const stub = await startStub({ ids: ['stub/small'] });
  t.after(() => stub.close());
  const { env } = setup(stub.url);
  const r = await run(env, ['--yes', '--no-warm', 'say hi']);
  assert.equal(r.code, 0, r.stderr);
});

test('a second SIGINT while the hook is still running stops at once with 130', { skip: WIN }, async (t) => {
  let arrived;
  const inFlight = new Promise((res) => { arrived = res; });
  const stub = await startStub({ ids: ['stub/small'], delayMs: 20_000, onChat: () => arrived() });
  t.after(() => stub.close());
  const { env } = setup(stub.url, 'sleep 30');

  const t0 = Date.now();
  const r = await run(env, ['--yes', '--no-warm', 'say hi'], {
    onStart: (child) => {
      inFlight.then(() => {
        child.kill('SIGINT');
        setTimeout(() => child.kill('SIGINT'), 500);
      });
    },
  });
  assert.equal(r.code, 130, r.stderr);
  assert.ok(Date.now() - t0 < 10_000, 'the second Ctrl-C must not wait for the hook');
});
