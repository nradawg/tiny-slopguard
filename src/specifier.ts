/**
 * Sorting an import specifier into the kind of thing it is.
 *
 * Most of this is boring, and one part is not: a bare specifier's PACKAGE
 * NAME and its SUBPATH have to be split correctly, because everything
 * downstream depends on which is which. `@scope/pkg/deep/path` is one
 * package and one subpath; `@scope` alone is not a package at all.
 */

import module from 'node:module';

export class SlopguardError extends Error {
  constructor(
    message: string,
    readonly code: 'badArgs' | 'badSpecifier',
  ) {
    super(message);
    this.name = 'SlopguardError';
  }
}

export type SpecifierKind = 'builtin' | 'relative' | 'absolute' | 'url' | 'bare' | 'internal';

export interface Parsed {
  kind: SpecifierKind;
  specifier: string;
  /** Package name, for bare specifiers. */
  name?: string;
  /** Subpath, always starting with `.` — `.` for the root. */
  subpath?: string;
}

/**
 * Node builtins, with and without the `node:` prefix.
 *
 * A fallback only. The runtime's own `isBuiltin` is used when it exists,
 * because a hand-maintained list is wrong in both directions: it rejects
 * `node:test` and `fs/promises`, which are real, and a naive
 * prefix-then-first-segment check accepts `node:fs/ghost`, which raises
 * ERR_UNKNOWN_BUILTIN_MODULE.
 */
export const BUILTINS: ReadonlySet<string> = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2',
  'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode',
  'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys', 'timers', 'tls',
  'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

const VALID_NAME = /^(?:@[a-z0-9-*~][a-z0-9-*._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** The runtime's answer where available, the list otherwise. */
export function isBuiltinSpecifier(specifier: string): boolean {
  const runtime = (module as unknown as { isBuiltin?: (name: string) => boolean }).isBuiltin;
  if (typeof runtime === 'function') return runtime(specifier);
  const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  // Subpaths like `fs/promises` are real; `fs/ghost` is not, and the list
  // cannot tell them apart — which is why the runtime check comes first.
  return BUILTINS.has(bare);
}

export function parseSpecifier(specifier: string): Parsed {
  if (typeof specifier !== 'string' || specifier.length === 0) {
    throw new SlopguardError('An import specifier must be a non-empty string', 'badArgs');
  }

  if (specifier.startsWith('#')) return { kind: 'internal', specifier };
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
    return { kind: 'relative', specifier };
  }
  if (specifier.startsWith('/')) return { kind: 'absolute', specifier };

  if (specifier.startsWith('node:')) {
    // `node:fs-extra` looks official and resolves to nothing; so does
    // `node:fs/ghost`, which a first-segment check would wave through.
    return isBuiltinSpecifier(specifier)
      ? { kind: 'builtin', specifier }
      : { kind: 'url', specifier };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return { kind: 'url', specifier };
  if (isBuiltinSpecifier(specifier)) return { kind: 'builtin', specifier };

  const parts = specifier.split('/');
  const scoped = specifier.startsWith('@');
  if (scoped && parts.length < 2) {
    throw new SlopguardError(
      `${JSON.stringify(specifier)} is a scope with no package name`,
      'badSpecifier',
    );
  }
  const name = scoped ? `${parts[0]}/${parts[1]}` : parts[0]!;
  const rest = parts.slice(scoped ? 2 : 1).join('/');
  if (!VALID_NAME.test(name)) {
    throw new SlopguardError(
      `${JSON.stringify(name)} is not a valid npm package name, so nothing can resolve it`,
      'badSpecifier',
    );
  }
  return { kind: 'bare', specifier, name, subpath: rest === '' ? '.' : `./${rest}` };
}
