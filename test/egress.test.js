import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guards the claim the README makes: this tool talks to your Kronk server and
 * to MCP servers you configured, and to nothing else. These are cheap static
 * checks, but they fail loudly the moment someone adds a call to a third party
 * — which is exactly the change that would otherwise slip through review.
 */

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const files = readdirSync(SRC).filter((f) => f.endsWith('.js'));
const sources = files.map((f) => ({ name: f, body: readFileSync(join(SRC, f), 'utf8') }));

/** The only literal endpoint the program may carry. */
const ALLOWED_URLS = new Set(['http://localhost:11435/v1']);

test('src contains no URL literal other than the local default', () => {
  const found = new Set();
  for (const { body } of sources) {
    for (const m of body.matchAll(/https?:\/\/[^'"`\s)]+/g)) found.add(m[0]);
  }
  const unexpected = [...found].filter((u) => !ALLOWED_URLS.has(u));
  assert.deepEqual(unexpected, [],
    `unexpected endpoint(s) in src/: ${unexpected.join(', ')}`);
});

test('the only outbound calls are fetch, and every one uses a configured host', () => {
  const offenders = [];
  for (const { name, body } of sources) {
    for (const [i, line] of body.split('\n').entries()) {
      if (!/\bfetch\(/.test(line)) continue;
      // Permitted targets: the configured Kronk base URL, or an MCP server's url.
      const ok = /fetch\(\s*`\$\{base\(\)\}|fetch\(\s*`\$\{config\.baseUrl\}|fetch\(\s*spec\.url/.test(line);
      if (!ok) offenders.push(`${name}:${i + 1}  ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, [],
    `fetch to something other than the configured host:\n${offenders.join('\n')}`);
});

test('no other network transport is imported', () => {
  const banned = /require\(['"](net|dgram|tls|http|https|node:net|node:dgram|node:tls|node:http|node:https)['"]\)|from\s+['"]node:(net|dgram|tls|http|https)['"]/;
  for (const { name, body } of sources) {
    assert.ok(!banned.test(body), `${name} imports a raw network module`);
  }
});

test('no telemetry-shaped identifiers anywhere in src', () => {
  const smell = /\b(telemetry|analytics|posthog|mixpanel|segment\.io|sentry|amplitude|datadog|bugsnag|phoneHome|beacon)\b/i;
  for (const { name, body } of sources) {
    assert.ok(!smell.test(body), `${name} mentions a telemetry service`);
  }
});

test('the package ships with no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.dependencies ?? {}, {},
    'a runtime dependency can do anything this test forbids; add it deliberately or not at all');
});

test('child processes are only spawned by the tool layer', () => {
  // Match the import, not the word: a file that only *names* the module in a
  // comment cannot spawn anything, and a substring match made that a failure.
  const imports = /from\s+['"](?:node:)?child_process['"]|require\(['"](?:node:)?child_process['"]\)/;
  const spawners = sources
    .filter(({ body }) => imports.test(body))
    .map(({ name }) => name);
  // setup.js is on the list because `kronk-cli setup` drives the kronk binary —
  // pull, server stop, server start — through one helper. Every other file that
  // wants to run a command still has to be added here deliberately.
  //
  // update.js is here because the update check has to ask a package manager
  // (npm view, brew outdated, git fetch/tag) whether a newer kronk-cli
  // exists, and "ask the manager, never the network" is the whole point of
  // that feature — see its own module comment for why this spawning does not
  // belong inside setup.js's `runKronk` (which is specifically the `kronk`
  // binary door) or context.js's `git` calls (which describe the user's
  // project, not this program's own install).
  //
  // rescue.js is here because submitting a job means starting one detached
  // process that outlives the command that submitted it. That door is not a
  // detail of the feature, it is the feature: a caller that had to hold the
  // process open for the whole run is the shape rescue mode exists to replace.
  //
  // hooks.js is here because a hook is a command the user wrote in their own
  // config file and asked to run around a tool call; it is the whole feature,
  // and it runs only after the approval prompt.
  assert.deepEqual(spawners.sort(),
    ['context.js', 'hooks.js', 'mcp.js', 'rescue.js', 'setup.js', 'tools.js', 'update.js'].sort(),
    'a new file gained the ability to run commands');
});

test('warns when the endpoint is remote and unencrypted', async () => {
  const { config, warnIfInsecure } = await import('../src/config.js');
  const seen = [];
  const capture = (m) => seen.push(m);
  const original = config.baseUrl;

  for (const url of ['http://localhost:11435/v1', 'http://127.0.0.1:11435/v1', 'https://kronk.example.com/v1']) {
    config.baseUrl = url;
    seen.length = 0;
    assert.equal(warnIfInsecure(capture), false, `${url} should be accepted quietly`);
  }

  config.baseUrl = 'http://kronk.example.com/v1';
  seen.length = 0;
  assert.equal(warnIfInsecure(capture), true, 'remote plain http must warn');
  assert.match(seen.join(' '), /clear text/);

  config.baseUrl = original;
});
