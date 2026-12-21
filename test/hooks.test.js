import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHooks, matching, decide, runHook, runPre, runPost, runInterrupt, drainInterrupts, trackTool, safeName, toolInFlight, resetTools } from '../src/hooks.js';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const node = (code) => `node -e ${JSON.stringify(code)}`;
const hooks = (pre = [], post = []) => parseHooks({ pre, post });
const readStdin = 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);';

test('parseHooks keeps valid entries, applies defaults, drops broken ones', () => {
  const h = parseHooks({ pre: [
    { match: 'bash', command: 'true' },
    { match: '(', command: 'true' },
    { match: 'x' },
    { command: 'true', timeout: 3, onFailure: 'block' },
  ] });
  assert.equal(h.pre.length, 2);
  assert.equal(h.dropped, 2);
  assert.equal(h.pre[0].onFailure, 'allow');
  assert.equal(h.pre[0].timeoutMs, 10_000);
  assert.equal(h.pre[1].timeoutMs, 3_000);
  assert.equal(h.pre[1].onFailure, 'block');
  assert.deepEqual(parseHooks(undefined).pre, []);
});

test('matching is a regex over the tool name, and an empty match hits everything', () => {
  const h = hooks([{ match: 'bash|write_file', command: 'a' }, { command: 'b' }]);
  assert.equal(matching(h, 'pre', 'bash').length, 2);
  assert.equal(matching(h, 'pre', 'read_file').length, 1);
  assert.equal(matching(h, 'post', 'bash').length, 0);
});

test('decide maps exit codes, timeouts and onFailure', () => {
  assert.equal(decide({ code: 0 }).action, 'continue');
  assert.deepEqual(decide({ code: 2, stderr: ' no \n' }), { action: 'block', message: 'no' });
  assert.equal(decide({ code: 1 }, 'allow').action, 'continue');
  assert.ok(decide({ code: 1 }, 'allow').warning);
  assert.equal(decide({ code: 1, stderr: 'boom' }, 'block').action, 'block');
  assert.equal(decide({ timedOut: true }, 'block').action, 'block');
  assert.equal(decide({ timedOut: true }).action, 'continue');
});

test('runHook feeds the payload on stdin and KRONK_TOOL in the env', async () => {
  const h = hooks([{ command: node(`${readStdin}console.log(j.tool+'|'+j.args.cmd+'|'+process.env.KRONK_TOOL)})`) }]).pre[0];
  const r = await runHook(h, { tool: 'bash', args: { cmd: 'ls' }, cwd: '.' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), 'bash|ls|bash');
});

test('runHook kills a hook that outlives its timeout', async () => {
  const h = { command: node('setTimeout(()=>{},5000)'), timeoutMs: 200 };
  const r = await runHook(h, { tool: 'bash', args: {} });
  assert.equal(r.timedOut, true);
});

test('runPre: exit 2 blocks with the hook stderr; exit 0 passes', async () => {
  const block = hooks([{ match: 'bash', command: node('console.error("no rm -rf");process.exit(2)') }]);
  const r = await runPre(block, 'bash', { cmd: 'rm -rf /' });
  assert.deepEqual([r.blocked, r.message], [true, 'no rm -rf']);
  assert.equal((await runPre(block, 'read_file', {})).blocked, false);
  assert.equal((await runPre(hooks([{ command: 'true' }]), 'bash', {})).blocked, false);
});

test('runPre: a crashing hook follows onFailure', async () => {
  const bad = node('process.exit(1)');
  const r = await runPre(hooks([{ command: bad }]), 'bash', {});
  assert.equal(r.blocked, false);
  assert.equal(r.warnings.length, 1);
  assert.equal((await runPre(hooks([{ command: bad, onFailure: 'block' }]), 'bash', {})).blocked, true);
});

test('runPost: output is ignored, exit 2 becomes a note, result and ok are sent', async () => {
  const quiet = hooks([], [{ command: node('console.log("chatter")') }]);
  assert.equal((await runPost(quiet, 'bash', {}, 'fine')).note, '');
  const loud = hooks([], [{ command: node(`${readStdin}console.error(j.result+" ok="+j.ok);process.exit(2)})`) }]);
  assert.equal((await runPost(loud, 'bash', {}, 'error: x')).note, '[hook] error: x ok=false');
});

test('runHook returns at the timeout even when a grandchild holds the pipes open', async () => {
  const h = { command: `${node('setTimeout(()=>{},5000)')} | cat`, timeoutMs: 300 };
  const t = Date.now();
  const r = await runHook(h, { tool: 'bash', args: {} });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t < 2000, 'the hook outlived its timeout');
});

test('parseHooks reads interrupt hooks, ignores match, counts malformed ones', () => {
  const h = parseHooks({ interrupt: [
    { command: 'a', timeout: 2 },
    { match: '(', command: 'b' },
    { command: '  ' },
    { match: 'x' },
  ] });
  assert.equal(h.interrupt.length, 2);
  assert.equal(h.interrupt[0].timeoutMs, 2_000);
  assert.equal(h.interrupt[1].timeoutMs, 10_000);
  assert.equal(h.dropped, 2);
  assert.deepEqual(parseHooks({}).interrupt, []);
});

test('runInterrupt sends the event payload and KRONK_EVENT', async () => {
  const h = parseHooks({ interrupt: [{ command: node(
    `${readStdin}console.error(JSON.stringify({j,e:process.env.KRONK_EVENT,t:process.env.KRONK_TOOL||null}));process.exit(0)})`) }] });
  const [hook] = h.interrupt;
  const run = await runHook(hook, { event: 'interrupt', cwd: '/w', model: 'm', tool: 'bash' });
  const seen = JSON.parse(run.stderr);
  assert.deepEqual(seen.j, { event: 'interrupt', cwd: '/w', model: 'm', tool: 'bash' });
  assert.equal(seen.e, 'interrupt');
  assert.equal(seen.t, 'bash');
  const idle = JSON.parse((await runHook(hook, { event: 'interrupt', cwd: '/w', model: 'm', tool: null })).stderr);
  assert.equal(idle.j.tool, null);
  assert.equal(idle.t, null);
});

test('runInterrupt kills a slow hook and its grandchildren at the timeout, and never rejects', async () => {
  const h = parseHooks({ interrupt: [{ command: 'sleep 30 | cat; exit 7', timeout: 0.2 }, { command: 'exit 1' }] });
  const t0 = Date.now();
  await runInterrupt(h, { tool: 'bash', model: 'm' });
  assert.ok(Date.now() - t0 < 5_000);
  await drainInterrupts();
});

test('runInterrupt with no interrupt hooks does nothing; tool tracking reports the outermost call', async () => {
  await runInterrupt(parseHooks({ pre: [{ command: 'false' }] }), {});
  resetTools();
  assert.equal(toolInFlight(), null);
  const known = new Set(['task', 'bash']);
  const end = trackTool('task', known);
  const endInner = trackTool('bash', known);
  assert.equal(toolInFlight(), 'task');
  endInner(); end();
  assert.equal(toolInFlight(), null);
});

test('a hook-free turn never runs interrupt hooks: only runInterrupt does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kronk-int-'));
  const marker = join(dir, 'ran');
  const h = parseHooks({ interrupt: [{ command: `touch ${marker}` }], pre: [{ command: 'true' }], post: [{ command: 'true' }] });
  await runPre(h, 'bash', {});
  await runPost(h, 'bash', {}, 'ok');
  assert.equal(existsSync(marker), false);
  await runInterrupt(h, { tool: null });
  assert.equal(existsSync(marker), true);
});

test('a tool name the model invented is never recorded, and env names are sanitised', async () => {
  resetTools();
  const end = trackTool('rm -rf /;x', new Set(['bash']));
  assert.equal(toolInFlight(), null);
  end();
  assert.equal(safeName('a b$(x)'), 'a_b__x_');
  assert.equal(safeName('x'.repeat(300)).length, 128);
  assert.equal(safeName(''), null);
  const hook = parseHooks({ pre: [{ command: node('console.error(process.env.KRONK_TOOL)') }] }).pre[0];
  const run = await runHook(hook, { tool: 'evil;name\nx', args: {}, cwd: '.' });
  assert.equal(run.stderr.trim(), 'evil_name_x');
});

test('a still-running interrupt hook is killed when the process exits', {
  skip: process.platform === 'win32' && 'the hook is a POSIX shell line (echo $$, sleep) and the kill check uses POSIX signal 0',
}, async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'kronk-exit-'));
  const pidFile = join(dir, 'pid');
  const src = fileURLToPath(new URL('../src/hooks.js', import.meta.url));
  const script = `import { parseHooks, runInterrupt } from ${JSON.stringify(pathToFileURL(src).href)};
    const h = parseHooks({ interrupt: [{ command: 'echo $$ > ${pidFile}; sleep 30', timeout: 60 }] });
    runInterrupt(h, {}); setTimeout(() => process.exit(0), 700);`;
  spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 10_000 });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  await new Promise((r) => setTimeout(r, 200));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false);
});
