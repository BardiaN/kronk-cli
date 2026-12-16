import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  const url = new URL('file:///opt/My%20Tools/kronk-cli/src/index.js');
  assert.equal(url.pathname, '/opt/My%20Tools/kronk-cli/src/index.js');
  // Separators differ on Windows; the decoding is what matters.
  assert.match(fileURLToPath(url), /My Tools[\\/]kronk-cli/);
});
