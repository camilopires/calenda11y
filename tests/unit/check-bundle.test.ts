import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBundle, runtimeLoads } from '../../scripts/check-bundle.ts';

describe('runtimeLoads', () => {
  it.each([
    [`import sanitizeHtml from 'sanitize-html';`, 'sanitize-html'],
    [`import { Parser } from "htmlparser2";`, 'htmlparser2'],
    [`export * from 'htmlparser2/dist/index.js';`, 'htmlparser2'],
    [`const m = await import('sanitize-html');`, 'sanitize-html'],
    [`const p = require("htmlparser2");`, 'htmlparser2'],
    [
      `require('/var/task/node_modules/.pnpm/htmlparser2@12.0.0/node_modules/htmlparser2/dist/index.js')`,
      'htmlparser2',
    ],
    [`import x from "../../node_modules/sanitize-html/index.js";`, 'sanitize-html'],
    // The bundler's own require helper (createRequire under the hood).
    [`var p = __require("htmlparser2");`, 'htmlparser2'],
    // Comment markers inside strings don't hide a real import.
    [`const a = '/*'; import s from 'sanitize-html'; const b = '*/';`, 'sanitize-html'],
    [`const t = \`//\`; const p = require("htmlparser2");`, 'htmlparser2'],
    // A regular expression with quotes in it doesn't start a string.
    [`const re = /['"]/g; import s from 'sanitize-html';`, 'sanitize-html'],
  ])('flags %s', (code, name) => {
    expect(runtimeLoads(code)).toEqual([name]);
  });

  it.each([
    `// sanitize-html is bundled here, so nothing loads 'htmlparser2' at runtime`,
    `/* require('htmlparser2') */`,
    `const name = 'sanitize-html-options';`,
    `function sanitizeHtml(html) { return html; }`,
    `import { createRequire } from 'node:module';`,
    // Text that only mentions a load, inside a string or template.
    `const example = "require('htmlparser2')";`,
    `const doc = \`import s from 'sanitize-html'\`;`,
    `const msg = 'from "sanitize-html"';`,
    // Division isn't a regular expression.
    `const half = total / 2; const r = "require('htmlparser2')" / 3;`,
  ])('ignores %s', (code) => {
    expect(runtimeLoads(code)).toEqual([]);
  });
});

describe('checkBundle', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const make = (files: Record<string, string>) => {
    dir = mkdtempSync(join(tmpdir(), 'bundle-'));
    for (const [path, code] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), code);
    }
    return dir;
  };

  it('passes a build with nothing loaded at runtime', () => {
    expect(checkBundle(make({ 'entry.mjs': 'export {}', 'chunks/a.mjs': 'const x = 1;' }))).toEqual([]);
  });

  it('reports each file that loads a package at runtime', () => {
    const problems = checkBundle(
      make({ 'entry.mjs': 'export {}', 'chunks/normalise.mjs': `import s from 'sanitize-html';` }),
    );
    expect(problems).toEqual([expect.stringMatching(/chunks\/normalise\.mjs loads sanitize-html/)]);
  });

  it('skips copied node_modules and source maps', () => {
    expect(
      checkBundle(
        make({
          'entry.mjs': 'export {}',
          'node_modules/sanitize-html/index.js': `require('htmlparser2')`,
          'chunks/a.mjs.map': `{"sources":["sanitize-html"],"x":"require('htmlparser2')"}`,
        }),
      ),
    ).toEqual([]);
  });

  it('fails when the output is missing or has no JavaScript', () => {
    expect(checkBundle('/does/not/exist')).toEqual([expect.stringMatching(/not found/)]);
    expect(checkBundle(make({ 'readme.txt': 'x' }))).toEqual([expect.stringMatching(/no JavaScript/)]);
  });
});
