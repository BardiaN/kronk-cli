import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * `new URL(x, import.meta.url).pathname` is not a file path: it keeps
 * percent-escapes, so an install under a folder with a space in its name
 * yields `.../My%20Tools/...`, and on Windows it yields `/C:/...`. Code that
 * spawns or reads a sibling file must use fileURLToPath. src/rescue.js once
 * spawned its worker this way and failed for exactly those installs.
 */
const SRC = fileURLToPath(new URL('../src/', import.meta.url));

test('no source file turns an import.meta.url URL into a path with .pathname', () => {
  const offenders = readdirSync(SRC)
    .filter((f) => f.endsWith('.js'))
    .filter((f) => /import\.meta\.url\s*\)\s*\.pathname/.test(readFileSync(SRC + f, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('fileURLToPath decodes what .pathname leaves escaped', () => {
  // An absolute path on this platform (a drive letter on Windows), so the URL
  // round-trips there too.
  const real = join(resolve('/'), 'My Tools', 'kronk-cli', 'src', 'index.js');
  const url = pathToFileURL(real);
  assert.match(url.pathname, /My%20Tools/);
  assert.equal(fileURLToPath(url), real);
});
