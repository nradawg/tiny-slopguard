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
  // A file inventory by default: without one nothing has looked at the
  // disk, and the verifier says so rather than approving.
  files: new Set([
    'ky/dist/index.js',
    'lodash/lodash.js',
    'pkg/index.js',
    'pkg/lib/sub.js',
    'pkg/src/f/a.js',
    'pkg/dist/index.js',
    'chalk/index.js',
  ]),
  ...over,
});

// ---------------------------------------------------------------------------
// The distinction that must not collapse
// ---------------------------------------------------------------------------

describe('missing versus invented', () => {
  it('calls a declared-but-uninstalled package missing', () => {
    const stale = project({ installed: new Map() });
    const result = checkSpecifier('ky', stale);
    expect(result.verdict.kind).toBe('missing');
  });

  it('does not treat a package.json line as evidence anyone chose it', () => {
    // In a project an agent wrote, the same model produced the import and
    // the dependency line under it.
    const stale = project({ installed: new Map() });
    expect(checkSpecifier('ky', stale).safeToInstall).toBe(false);
    expect(checkSpecifier('ky', stale).detail).toMatch(/not evidence that anyone chose it/);
  });

  it('installs only what an outside source vouched for', () => {
    const stale = project({ installed: new Map() });
    const fromLockfile = { trusted: new Set(['ky']) };
    expect(checkSpecifier('ky', stale, fromLockfile).safeToInstall).toBe(true);
    expect(checkSpecifier('lodash', stale, fromLockfile).safeToInstall).toBe(false);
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
    expect(result.safeToInstall).toBe(false);
    expect(checkSpecifier('chalk', phantom, { trusted: new Set(['chalk']) }).safeToInstall).toBe(true);
  });

  it('reports a resolved target that is not on disk', () => {
    // An exports map can point at a file the tarball does not contain.
    const broken = project({
      manifest: { dependencies: { pkg: '^1.0.0' } },
      installed: new Map([['pkg', { name: 'pkg', exports: { '.': './missing.js' } }]]),
    });
    expect(checkSpecifier('pkg', broken).verdict.kind).toBe('targetMissing');
  });

  it('follows CommonJS extension and index fallbacks', () => {
    // `require("pkg/lib/sub")` resolves `pkg/lib/sub.js`.
    const cjs = project({
      manifest: { dependencies: { pkg: '^1.0.0' } },
      installed: new Map([['pkg', { name: 'pkg', main: './index.js' }]]),
    });
    expect(checkSpecifier('pkg/lib/sub', cjs, { syntax: 'require' }).verdict.kind).toBe('ok');
    expect(checkSpecifier('pkg/lib/nope', cjs, { syntax: 'require' }).verdict.kind).toBe(
      'targetMissing',
    );
  });

  it('will not approve an import it never checked', () => {
    // Without a file inventory the answer is a reading of two manifests,
    // and a consumer filtering on `problem` would approve an import whose
    // file may not be there at all.
    const blind = project({ files: undefined });
    const result = checkSpecifier('ky', blind);
    expect(result.verdict.kind).toBe('unchecked');
    expect(result.problem).toBe(true);
    expect(result.verified).toBe(false);
    expect(checkSpecifier('ky', project()).verified).toBe(true);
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

  it('lets the MAP order decide, not the caller list order', () => {
    // Node evaluates the map's keys in declaration order against the set
    // of active conditions. A resolver that honours the caller's order
    // predicts a runtime that does not exist.
    const map = { '.': { require: './cjs.js', import: './esm.js', default: './fallback.js' } };
    expect(resolveExports(map, '.', { conditions: ['import', 'require'] })).toEqual({
      ok: true,
      target: './cjs.js',
    });
    expect(resolveExports(map, '.', { conditions: ['require', 'import'] })).toEqual({
      ok: true,
      target: './cjs.js',
    });
    expect(resolveExports(map, '.', { conditions: ['import'] })).toEqual({
      ok: true,
      target: './esm.js',
    });
  });

  it('treats a null reached through an object key as a refusal', () => {
    expect(resolveExports({ './p': { node: null, default: './p.js' } }, './p', {
      conditions: ['node'],
    })).toEqual({ ok: false, reason: 'blocked' });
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

  it('refuses a target that escapes the package', () => {
    // Node throws ERR_INVALID_PACKAGE_TARGET.
    expect(resolveExports('../outside.js', '.')).toMatchObject({ reason: 'invalidTarget' });
    expect(resolveExports('dep', '.')).toMatchObject({ reason: 'invalidTarget' });
    expect(resolveExports({ './a': './x/../../y.js' }, './a')).toMatchObject({
      reason: 'invalidTarget',
    });
    expect(resolveExports({ './n': './node_modules/x.js' }, './n')).toMatchObject({
      reason: 'invalidTarget',
    });
  });

  it('refuses encoded traversal and case-variant node_modules', () => {
    // Node compares segments after URL decoding, and the directory check
    // is not case-sensitive.
    for (const target of ['./%2e%2e/outside.js', './NODE_MODULES/x.js', './a\\b.js', './%2f..%2fx.js']) {
      expect(resolveExports({ './t': target }, './t'), target).toMatchObject({
        reason: 'invalidTarget',
      });
    }
  });

  it('checks a wildcard target AFTER expansion', () => {
    expect(resolveExports({ './*': './lib/*.js' }, './../escape')).toMatchObject({
      reason: 'invalidTarget',
    });
  });

  it('prefers the longer key when wildcard prefixes tie', () => {
    // `./*.js` was written specifically to block what `./*` opens.
    const map = { './*': './general/*.js', './*.js': null };
    expect(resolveExports(map, './x.js')).toEqual({ ok: false, reason: 'blocked' });
    expect(resolveExports(map, './x')).toEqual({ ok: true, target: './general/x.js' });
  });

  it('selects the node-addons target when it is listed first', () => {
    // Node picks it unless run with --no-addons; resolving to the
    // fallback calls a missing .node file healthy.
    const map = { '.': { 'node-addons': './native.node', default: './fallback.js' } };
    expect(resolveExports(map, '.')).toEqual({ ok: true, target: './native.node' });
    expect(resolveExports(map, '.', { conditions: ['node', 'default'] })).toEqual({
      ok: true,
      target: './fallback.js',
    });
  });

  it('skips an invalid array alternative rather than failing the map', () => {
    // Node catches the invalid target and tries the next one.
    expect(resolveExports({ '.': ['../invalid.js', './valid.js'] }, '.')).toEqual({
      ok: true,
      target: './valid.js',
    });
  });

  it('ignores a key with two wildcards', () => {
    expect(resolveExports({ './*/*': './a/*.js' }, './x/y')).toEqual({
      ok: false,
      reason: 'notExported',
    });
  });

  it('reports no map at all as a distinct answer', () => {
    expect(resolveExports(undefined, './anything')).toEqual({ ok: false, reason: 'noExports' });
  });

  it('refuses a map that mixes subpaths with conditions', () => {
    // Guessing which half was meant is how a private path reads as public.
    expect(() => resolveExports({ '.': './a.js', import: './b.js' }, '.')).toThrow(/mixes/);
  });

  it('skips a null inside an array rather than stopping at it', () => {
    // A null alternative is a skipped option, not a refusal — treating it
    // as terminal rejects maps Node accepts.
    expect(resolveExports({ '.': [null, './second.js'] }, '.')).toEqual({
      ok: true,
      target: './second.js',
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
    expect(checkSpecifier('lodash/nope', known).verdict.kind).toBe('targetMissing');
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

  it('resolves a relative import against the file that wrote it', () => {
    // Without the importer, `./config.js` in src/worker.js verifies
    // against a root config.js that has nothing to do with it.
    const withFiles = project({ files: new Set(['src/worker.js', 'config.js']) });
    expect(checkSpecifier('./config.js', withFiles, { from: 'src/worker.js' }).problem).toBe(true);
    expect(checkSpecifier('./config.js', withFiles, { from: 'other.js' }).problem).toBe(false);
  });

  it('normalises a parent-relative import', () => {
    const withFiles = project({ files: new Set(['src/config.js']) });
    expect(
      checkSpecifier('../src/config.js', withFiles, { from: 'test/unit.js' }).verdict,
    ).toMatchObject({ kind: 'relative', resolved: 'src/config.js' });
  });

  it('picks conditions from how the import was written', () => {
    const dual = project({
      manifest: { dependencies: { pkg: '^1.0.0' } },
      installed: new Map([
        ['pkg', { name: 'pkg', exports: { '.': { require: './cjs.js', import: './esm.js' } } }],
      ]),
      files: new Set(['pkg/esm.js']),
    });
    expect(checkSpecifier('pkg', dual, { syntax: 'import' }).verdict.kind).toBe('ok');
    // The CommonJS target is not on disk; assuming `import` calls it fine.
    expect(checkSpecifier('pkg', dual, { syntax: 'require' }).verdict.kind).toBe('targetMissing');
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

  it('accepts real builtin subpaths and refuses invented ones', () => {
    // `node:fs/ghost` raises ERR_UNKNOWN_BUILTIN_MODULE; a first-segment
    // check waves it through.
    expect(checkSpecifier('node:fs/promises', project()).verdict.kind).toBe('builtin');
    expect(checkSpecifier('node:fs/ghost', project()).problem).toBe(true);
    expect(checkSpecifier('node:test', project()).verdict.kind).toBe('builtin');
  });

  it('does not let a root file vouch for an importer-relative path', () => {
    const files = new Set(['src/worker.js', 'config.js', './config.js']);
    const withFiles = project({ files });
    expect(checkSpecifier('./config.js', withFiles, { from: 'src/worker.js' }).problem).toBe(true);
  });

  it('returns a verdict rather than overflowing on a cyclic alias', () => {
    const cyclic = project({
      manifest: { dependencies: {}, imports: { '#a': '#a' } },
    });
    const result = checkSpecifier('#a', cyclic);
    expect(result.problem).toBe(true);
    expect(result.detail).toMatch(/cycle/);
  });

  it('handles a longer alias cycle', () => {
    const cyclic = project({
      manifest: { dependencies: {}, imports: { '#a': '#b', '#b': '#c', '#c': '#a' } },
    });
    expect(checkSpecifier('#a', cyclic).problem).toBe(true);
  });

  it('refuses an invalid package name', () => {
    expect(() => parseSpecifier('Foo Bar')).toThrow(/not a valid npm package name/);
    expect(() => parseSpecifier('')).toThrow(SlopguardError);
  });

  it('passes a relative import through', () => {
    const withLocal = project({ files: new Set(['./local.js']) });
    expect(checkSpecifier('./local.js', withLocal).verdict.kind).toBe('relative');
  });

  it('reports a relative import that is not there', () => {
    const known = project({ files: new Set(['./there.js']) });
    expect(checkSpecifier('./missing.js', known).problem).toBe(true);
  });

  it('does not wave a package-internal import through', () => {
    // Node raises ERR_PACKAGE_IMPORT_NOT_DEFINED; reporting it as fine
    // hides a typo or a blocked alias.
    const result = checkSpecifier('#internal', project());
    expect(result.problem).toBe(true);
    expect(result.detail).toMatch(/no imports map/);
  });

  it('resolves an internal import through the project imports map', () => {
    const withImports = project({
      manifest: {
        dependencies: { ky: '^1.0.0' },
        imports: { '#db': './src/db.js' },
      },
      files: new Set(['./src/db.js', 'ky/dist/index.js']),
    });
    expect(checkSpecifier('#db', withImports).verdict).toMatchObject({
      kind: 'relative',
      resolved: './src/db.js',
    });
    expect(checkSpecifier('#missing', withImports).problem).toBe(true);
  });

  it('follows an internal alias that points at a package', () => {
    const aliased = project({
      manifest: { dependencies: { ky: '^1.0.0' }, imports: { '#http': 'ky' } },
    });
    expect(checkSpecifier('#http', aliased).verdict.kind).toBe('ok');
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

  it('finds a dynamic import inside a template expression', () => {
    // A template looks like inert text and is not.
    const source = 'const x = `value: ${await import("ghost")}`;';
    expect(scanSource(source).map((each) => each.specifier)).toEqual(['ghost']);
  });

  it('still ignores the literal text of a template', () => {
    const source = 'const doc = `import x from "ghost"`;\nimport y from "real";';
    expect(scanSource(source).map((each) => each.specifier)).toEqual(['real']);
  });

  it('descends into a nested template expression', () => {
    const source = 'const x = `a ${`b ${require("deep")}`}`;';
    expect(scanSource(source).map((each) => each.specifier)).toEqual(['deep']);
  });

  it('does not read a method call as an import', () => {
    // `loader.import("ghost")` is an ordinary call, and reporting it as a
    // hallucinated package blocks a project that is perfectly fine.
    expect(scanSource('loader.import("ghost");').map((e) => e.specifier)).toEqual([]);
    expect(scanSource('this.require("ghost");').map((e) => e.specifier)).toEqual([]);
    expect(scanSource('const x = obj.import("ghost");').map((e) => e.specifier)).toEqual([]);
    // The real forms still land.
    expect(scanSource('require("real");').map((e) => e.specifier)).toEqual(['real']);
  });

  it('finds a dynamic import that carries options', () => {
    // `import("ghost", { with: … })` is valid and executes.
    expect(scanSource('await import("ghost", {});').map((e) => e.specifier)).toEqual(['ghost']);
    expect(
      scanSource('await import("g2", { with: { type: "json" } });').map((e) => e.specifier),
    ).toEqual(['g2']);
  });

  it('does not let a comment brace close a template expression', () => {
    // The `}` inside the comment ends traversal early, and everything
    // after it is never scanned.
    const source = 'const x = `a ${ /* } */ import("ghost-package") }`;';
    expect(scanSource(source).map((e) => e.specifier)).toEqual(['ghost-package']);
  });

  it('records how each import was written', () => {
    const source = "import a from 'alpha';\nconst b = require('beta');\nimport('gamma');";
    expect(scanSource(source).map((each) => each.syntax)).toEqual(['import', 'require', 'dynamic']);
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
    const results = checkAll(['a-pkg', 'b-pkg', 'ky'], project({ installed: new Map() }), {
      trusted: new Set(['ky', 'a-pkg']),
    });
    // `a-pkg` is in the trusted set and is still not a declared dependency
    // of this project, so it is not something to install on a resolution
    // failure either.
    expect(results.filter((each) => each.safeToInstall).map((each) => each.specifier)).toEqual(['ky']);
  });
});
