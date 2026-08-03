import { describe, expect, it } from 'vitest';
import {
  SlopguardError,
  checkAll,
  checkSpecifier,
  maskLiterals,
  parseSpecifier,
  resolveExports,
  scanSource,
  type PackageManifest,
  type Project,
  type RegistryProbe,
} from '../src/index.js';

const project = (over: Partial<Project> = {}): Project => ({
  manifest: { dependencies: { ky: '^1.0.0', lodash: '^4.0.0' } },
  installed: new Map<string, PackageManifest>([
    ['ky', { name: 'ky', exports: { '.': './dist/index.js' } }],
    ['lodash', { name: 'lodash', main: './lodash.js' }],
  ]),
  ...over,
});

// ---------------------------------------------------------------------------
// The distinction that must not collapse
// ---------------------------------------------------------------------------

describe('missing versus invented', () => {
  it('calls a declared-but-uninstalled package missing, and safe to install', () => {
    const stale = project({ installed: new Map() });
    const result = checkSpecifier('ky', stale);
    expect(result.verdict.kind).toBe('missing');
    expect(result.safeToInstall).toBe(true);
  });

  it('will NOT call an undeclared, uninstalled name missing', () => {
    // Auto-installing this is the attack.
    const result = checkSpecifier('react-use-debounce-hook', project());
    expect(result.verdict.kind).toBe('unverified');
    expect(result.safeToInstall).toBe(false);
  });

  it('says so plainly when the registry has never heard of it', () => {
    const absent: RegistryProbe = () => 'absent';
    const result = checkSpecifier('react-use-debounce-hook', project(), { probe: absent });
    expect(result.verdict.kind).toBe('hallucinated');
    expect(result.safeToInstall).toBe(false);
    expect(result.detail).toMatch(/Do not install it/);
  });

  it('still refuses to auto-install a name that merely exists', () => {
    // Existing on the registry is not the same as anyone having chosen it
    // — that is precisely what a squatted name looks like.
    const exists: RegistryProbe = () => 'exists';
    const result = checkSpecifier('reqeusts', project(), { probe: exists });
    expect(result.verdict.kind).toBe('unverified');
    expect(result.safeToInstall).toBe(false);
  });

  it('does not read an unreachable registry as evidence either way', () => {
    const offline: RegistryProbe = () => 'unknown';
    const result = checkSpecifier('whatever-pkg', project(), { probe: offline });
    expect(result.verdict).toEqual({ kind: 'unverified', name: 'whatever-pkg', probe: 'unknown' });
  });

  it('flags an installed package nobody declared', () => {
    // It resolves because something else pulled it in.
    const phantom = project({
      installed: new Map([['chalk', { name: 'chalk', exports: { '.': './index.js' } }]]),
    });
    const result = checkSpecifier('chalk', phantom);
    expect(result.verdict.kind).toBe('undeclared');
    expect(result.safeToInstall).toBe(true);
  });

  it('accepts a declared, installed package', () => {
    const result = checkSpecifier('ky', project());
    expect(result.verdict.kind).toBe('ok');
    expect(result.problem).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// exports maps
// ---------------------------------------------------------------------------

describe('exports resolution', () => {
  const withExports = (exportsField: unknown) =>
    project({
      manifest: { dependencies: { pkg: '^1.0.0' } },
      installed: new Map([['pkg', { name: 'pkg', exports: exportsField as never }]]),
    });

  it('refuses a subpath the map does not expose', () => {
    // The file is on disk. Node refuses it anyway.
    const result = checkSpecifier('pkg/internal/secret', withExports({ '.': './index.js' }));
    expect(result.verdict.kind).toBe('notExported');
    expect(result.problem).toBe(true);
  });

  it('accepts a subpath the map does expose', () => {
    const result = checkSpecifier(
      'pkg/sub',
      withExports({ '.': './index.js', './sub': './lib/sub.js' }),
    );
    expect(result.verdict).toMatchObject({ kind: 'ok', target: './lib/sub.js' });
  });

  it('expands a wildcard', () => {
    const result = checkSpecifier('pkg/features/a', withExports({ './features/*': './src/f/*.js' }));
    expect(result.verdict).toMatchObject({ kind: 'ok', target: './src/f/a.js' });
  });

  it('prefers the longest matching pattern, not the first', () => {
    // A blanket wildcard would otherwise open every path the specific
    // rule was written to close.
    const map = { './*': './public/*.js', './internal/*': null };
    const result = checkSpecifier('pkg/internal/db', withExports(map));
    expect(result.verdict).toMatchObject({ kind: 'notExported', blocked: true });
  });

  it('treats a null target as a refusal, not an absence', () => {
    const result = checkSpecifier('pkg/private', withExports({ './private': null }));
    expect(result.verdict).toMatchObject({ kind: 'notExported', blocked: true });
  });

  it('honours the caller condition order', () => {
    const map = { '.': { require: './cjs.js', import: './esm.js', default: './fallback.js' } };
    expect(resolveExports(map, '.', { conditions: ['import', 'default'] })).toEqual({
      ok: true,
      target: './esm.js',
    });
    expect(resolveExports(map, '.', { conditions: ['require', 'default'] })).toEqual({
      ok: true,
      target: './cjs.js',
    });
  });

  it('falls back to default when no condition matches', () => {
    expect(resolveExports({ '.': { browser: './b.js', default: './d.js' } }, '.', {
      conditions: ['node'],
    })).toEqual({ ok: true, target: './d.js' });
  });

  it('exposes only the root when exports is a bare string', () => {
    expect(resolveExports('./index.js', '.')).toEqual({ ok: true, target: './index.js' });
    expect(resolveExports('./index.js', './sub')).toEqual({ ok: false, reason: 'notExported' });
  });

  it('reports no map at all as a distinct answer', () => {
    expect(resolveExports(undefined, './anything')).toEqual({ ok: false, reason: 'noExports' });
  });

  it('refuses a map that mixes subpaths with conditions', () => {
    // Guessing which half was meant is how a private path reads as public.
    expect(() => resolveExports({ '.': './a.js', import: './b.js' }, '.')).toThrow(/mixes/);
  });

  it('takes the first array alternative that resolves', () => {
    expect(resolveExports({ '.': [null, './second.js'] }, '.')).toEqual({
      ok: false,
      reason: 'blocked',
    });
    expect(resolveExports({ '.': [{ browser: './b.js' }, './second.js'] }, '.', {
      conditions: ['node'],
    })).toEqual({ ok: true, target: './second.js' });
  });

  it('falls back to main when a package has no exports map', () => {
    const result = checkSpecifier('lodash', project());
    expect(result.verdict).toMatchObject({ kind: 'ok', target: './lodash.js' });
  });

  it('reports a missing file when the filesystem is known', () => {
    const known = project({ files: new Set(['lodash/lodash.js']) });
    expect(checkSpecifier('lodash/nope', known).verdict.kind).toBe('notExported');
    expect(checkSpecifier('lodash', known).verdict.kind).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// Specifiers
// ---------------------------------------------------------------------------

describe('specifiers', () => {
  it('splits a scoped package from its subpath', () => {
    expect(parseSpecifier('@scope/pkg/deep/path')).toEqual({
      kind: 'bare',
      specifier: '@scope/pkg/deep/path',
      name: '@scope/pkg',
      subpath: './deep/path',
    });
  });

  it('treats a bare package as the root subpath', () => {
    expect(parseSpecifier('ky').subpath).toBe('.');
  });

  it('refuses a scope with no package', () => {
    expect(() => parseSpecifier('@scope')).toThrow(/scope with no package/);
  });

  it('does not accept node: on a name that is not a builtin', () => {
    // `node:fs-extra` looks official and resolves to nothing.
    expect(parseSpecifier('node:fs').kind).toBe('builtin');
    expect(parseSpecifier('node:fs-extra').kind).not.toBe('builtin');
    expect(checkSpecifier('node:fs-extra', project()).problem).toBe(true);
  });

  it('recognises builtins with and without the prefix', () => {
    expect(checkSpecifier('fs', project()).verdict.kind).toBe('builtin');
    expect(checkSpecifier('node:path', project()).verdict.kind).toBe('builtin');
  });

  it('refuses an invalid package name', () => {
    expect(() => parseSpecifier('Foo Bar')).toThrow(/not a valid npm package name/);
    expect(() => parseSpecifier('')).toThrow(SlopguardError);
  });

  it('passes a relative import through', () => {
    expect(checkSpecifier('./local.js', project()).verdict.kind).toBe('relative');
  });

  it('reports a relative import that is not there', () => {
    const known = project({ files: new Set(['./there.js']) });
    expect(checkSpecifier('./missing.js', known).problem).toBe(true);
  });

  it('does not pretend to resolve package-internal imports', () => {
    expect(checkSpecifier('#internal', project()).verdict).toMatchObject({ kind: 'unsupported' });
  });

  it('rejects a URL specifier as a package', () => {
    expect(checkSpecifier('https://cdn.example/x.js', project()).problem).toBe(true);
  });

  it('refuses a project without an installed map', () => {
    expect(() => checkSpecifier('ky', {} as Project)).toThrow(/installed. Map is required/);
  });
});

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

describe('scanning', () => {
  it('finds every import form', () => {
    const source = [
      "import a from 'alpha';",
      "export { b } from 'beta';",
      "const c = await import('gamma');",
      "const d = require('delta');",
    ].join('\n');
    expect(scanSource(source).map((each) => each.specifier)).toEqual([
      'alpha',
      'beta',
      'gamma',
      'delta',
    ]);
  });

  it('does not find an import inside a comment', () => {
    // A false positive here is reported as an invented package.
    const source = "// import x from 'ghost';\nimport y from 'real';";
    expect(scanSource(source).map((each) => each.specifier)).toEqual(['real']);
  });

  it('does not find an import inside a block comment', () => {
    const source = "/* import x from 'ghost'; */\nimport y from 'real';";
    expect(scanSource(source).map((each) => each.specifier)).toEqual(['real']);
  });

  it('does not find an import inside a string', () => {
    const source = `const doc = "import x from 'ghost'";\nimport y from 'real';`;
    expect(scanSource(source).map((each) => each.specifier)).toEqual(['real']);
  });

  it('reports the line an import sat on', () => {
    const source = "\n\nimport a from 'alpha';";
    expect(scanSource(source)[0]!.line).toBe(3);
  });

  it('keeps offsets when masking', () => {
    const source = "// hidden\nimport a from 'alpha';";
    expect(maskLiterals(source)).toHaveLength(source.length);
  });

  it('handles an unterminated comment without hanging', () => {
    expect(scanSource("/* never closed\nimport a from 'alpha';")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Batch
// ---------------------------------------------------------------------------

describe('checkAll', () => {
  it('keeps the caller order and separates the verdicts', () => {
    const results = checkAll(['fs', 'ky', 'nope-pkg'], project());
    expect(results.map((each) => each.verdict.kind)).toEqual(['builtin', 'ok', 'unverified']);
  });

  it('never marks an unverified name safe to install', () => {
    const results = checkAll(['a-pkg', 'b-pkg', 'ky'], project({ installed: new Map() }));
    expect(results.filter((each) => each.safeToInstall).map((each) => each.specifier)).toEqual(['ky']);
  });
});
