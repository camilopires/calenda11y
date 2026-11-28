// Runs after every build. Some packages are old-style CommonJS that call
// require() on packages that can only be imported (ES modules). Node 24
// allows that, but Vercel's function loader doesn't, so loading them at
// runtime fails only once deployed (it broke the scheduler's tick). They're
// bundled into the server code instead (vite.ssr.noExternal in
// astro.config.mjs); this fails the build if one is loaded at runtime again.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Packages that must be bundled, never loaded from node_modules at runtime. */
export const MUST_BUNDLE = ['sanitize-html', 'htmlparser2'] as const;

type Token = { type: 'name' | 'string' | 'punct' | 'other'; value: string };

// After these, a "/" starts a regular expression rather than a division.
const BEFORE_REGEX = new Set([
  'return',
  'typeof',
  'case',
  'do',
  'else',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'instanceof',
  'yield',
  'await',
]);

/**
 * Splits JavaScript into names, string literals and punctuation, skipping
 * comments and the text of templates and regular expressions, so only real
 * code is matched. (Code inside a template's ${…} is still read.)
 */
function tokenize(code: string): Token[] {
  const out: Token[] = [];
  const templateDepths: number[] = []; // brace depth at which each open template resumes
  let depth = 0;
  let i = 0;
  const last = () => out[out.length - 1];
  const regexAllowed = () => {
    const t = last();
    if (!t) return true;
    if (t.type === 'name') return BEFORE_REGEX.has(t.value);
    if (t.type === 'punct') return !')]}'.includes(t.value);
    return false;
  };
  // Reads template text from i up to the closing backtick or the next ${.
  const templateText = () => {
    while (i < code.length) {
      const c = code[i]!;
      if (c === '\\') i += 2;
      else if (c === '`') {
        i++;
        out.push({ type: 'other', value: '`' });
        return;
      } else if (c === '$' && code[i + 1] === '{') {
        i += 2;
        templateDepths.push(depth);
        out.push({ type: 'punct', value: '${' });
        return;
      } else i++;
    }
  };
  while (i < code.length) {
    const c = code[i]!;
    const next = code[i + 1];
    if (/\s/.test(c)) i++;
    else if (c === '/' && next === '/') while (i < code.length && code[i] !== '\n') i++;
    else if (c === '/' && next === '*') {
      const close = code.indexOf('*/', i + 2);
      i = close === -1 ? code.length : close + 2;
    } else if (c === "'" || c === '"') {
      let value = '';
      i++;
      while (i < code.length && code[i] !== c) {
        if (code[i] === '\\') i++;
        value += code[i++] ?? '';
      }
      i++;
      out.push({ type: 'string', value });
    } else if (c === '`') {
      i++;
      templateText();
    } else if (c === '/' && regexAllowed()) {
      let inClass = false;
      i++;
      while (i < code.length) {
        const r = code[i]!;
        if (r === '\\') i += 2;
        else if (r === '[' || r === ']') {
          inClass = r === '[';
          i++;
        } else if (r === '/' && !inClass) break;
        else if (r === '\n') break;
        else i++;
      }
      i++;
      while (i < code.length && /[\w$]/.test(code[i]!)) i++;
      out.push({ type: 'other', value: 'regex' });
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < code.length && /[\w$]/.test(code[i]!)) i++;
      out.push({ type: 'name', value: code.slice(start, i) });
    } else if (/[0-9]/.test(c)) {
      while (i < code.length && /[\w.]/.test(code[i]!)) i++;
      out.push({ type: 'other', value: 'number' });
    } else if (c === '}' && templateDepths.length && templateDepths[templateDepths.length - 1] === depth) {
      templateDepths.pop();
      i++;
      templateText();
    } else {
      if (c === '{') depth++;
      if (c === '}') depth--;
      out.push({ type: 'punct', value: c });
      i++;
    }
  }
  return out;
}

const REQUIRES = new Set(['require', '__require']);

/** Every module specifier this code loads: import/export … from, import(), require() and the bundler's __require(). */
function loadedSpecifiers(code: string): string[] {
  const t = tokenize(code);
  const found: string[] = [];
  for (let k = 0; k < t.length; k++) {
    const a = t[k]!;
    const b = t[k + 1];
    const c = t[k + 2];
    if (a.type !== 'name') continue;
    if ((a.value === 'from' || a.value === 'import') && b?.type === 'string') found.push(b.value);
    else if ((a.value === 'import' || REQUIRES.has(a.value)) && b?.value === '(' && c?.type === 'string')
      found.push(c.value);
  }
  return found;
}

const isPackage = (specifier: string, name: string) =>
  specifier === name || specifier.startsWith(`${name}/`) || specifier.includes(`/node_modules/${name}/`);

/** The must-bundle packages this code loads at runtime. */
export function runtimeLoads(code: string): string[] {
  const found = new Set<string>();
  for (const specifier of loadedSpecifiers(code)) {
    for (const name of MUST_BUNDLE) if (isPackage(specifier, name)) found.add(name);
  }
  return [...found];
}

function jsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...jsFiles(path));
    else if (/\.(?:m|c)?js$/.test(entry)) out.push(path);
  }
  return out;
}

/** Problems with a build's server output; empty when it's fine. */
export function checkBundle(dir: string): string[] {
  if (!existsSync(dir)) return [`${dir} not found: build first`];
  const files = jsFiles(dir);
  if (files.length === 0) return [`${dir} has no JavaScript files: is this the server output?`];
  const problems: string[] = [];
  for (const file of files) {
    for (const name of runtimeLoads(readFileSync(file, 'utf8'))) {
      problems.push(`${relative(dir, file)} loads ${name} at runtime; it must be bundled (astro.config.mjs)`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const dir = process.argv[2] ?? (process.env.ADAPTER === 'node' ? 'dist/server' : '.vercel/output/functions');
  const problems = checkBundle(dir);
  if (problems.length) {
    console.error(`Server bundle check failed:\n  - ${problems.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(`Server bundle OK (${dir})`);
}
