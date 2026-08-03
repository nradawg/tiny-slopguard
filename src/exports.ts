/**
 * Resolving a subpath through a package's `exports` map.
 *
 * "Is the file in node_modules?" is the check everyone writes, and it is
 * wrong in the direction that matters. A package with an `exports` map has
 * declared its public surface: everything not listed is private, and
 * importing it fails at runtime under Node's own resolver even though the
 * file is sitting right there on disk. So a check that stats the path
 * passes an import that will not run.
 *
 * The map is also not a lookup table. It has conditions, wildcards, and a
 * longest-match rule, and `null` targets that exist specifically to block
 * a path a wildcard would otherwise open.
 */

export type ExportsField = string | null | ExportsArray | ExportsObject;
interface ExportsArray extends ReadonlyArray<ExportsField> {}
interface ExportsObject {
  readonly [key: string]: ExportsField;
}

export interface ResolveOptions {
  /**
   * Conditions that are active. A SET, not a priority list.
   *
   * Which target wins is decided by the map's key order, because that is
   * what Node does — a resolver that honours the caller's order instead
   * predicts a runtime that does not exist.
   */
  conditions?: readonly string[];
  /**
   * What a subpath key looks like: `.` for `exports`, `#` for `imports`.
   *
   * The two maps have identical shape and different key prefixes, so a
   * detector hard-coded to `.` reads every `imports` map as a set of
   * conditions and resolves nothing.
   */
  keyPrefix?: '.' | '#';
}

export type ExportsResult =
  | { ok: true; target: string }
  /** The map names a target Node refuses: outside the package, or bare. */
  | { ok: false; reason: 'invalidTarget'; target: string }
  /** The map exists and does not expose this subpath. */
  | { ok: false; reason: 'notExported' }
  /** The map explicitly blocks it with a `null` target. */
  | { ok: false; reason: 'blocked' }
  /** No `exports` field at all — fall back to the filesystem. */
  | { ok: false; reason: 'noExports' };

// `node-addons` is active unless Node runs with --no-addons.
const DEFAULT_CONDITIONS = ['node', 'node-addons', 'import', 'default'];

function isConditionMap(value: ExportsObject, prefix: string): boolean {
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  // A map whose keys all start with `.` is a subpath map; anything else is
  // a set of conditions for the root. Node treats a MIXED map as an error,
  // and so does this — guessing which half was meant is how a private path
  // gets treated as exported.
  const subpaths = keys.filter((key) => key.startsWith(prefix));
  if (subpaths.length === keys.length) return false;
  if (subpaths.length === 0) return true;
  throw new TypeError('An exports map mixes subpath keys with condition keys');
}

/**
 * Follow conditions down to a string target, the way Node does.
 *
 * Two details that a straightforward reading gets backwards:
 *
 *   CONDITIONS ARE A SET, and the map's key ORDER decides. Iterating the
 *   caller's condition list instead makes `["import","node"]` and
 *   `["node","import"]` resolve differently against a map that expresses
 *   no such preference — so this resolver disagrees with the runtime it
 *   is predicting.
 *
 *   A `null` INSIDE AN ARRAY is a skipped alternative, not a refusal.
 *   Treating it as terminal rejects maps Node accepts. A `null` reached
 *   through an object key IS a refusal — that is how a package closes a
 *   path some wildcard above it opened.
 */
function pick(
  value: ExportsField,
  conditions: ReadonlySet<string>,
  prefix: string,
  depth = 0,
): string | null | undefined {
  if (depth > 32) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const each of value) {
      const found = pick(each, conditions, prefix, depth + 1);
      if (found === undefined || found === null) continue;
      // An INVALID alternative is skipped too. Node catches the invalid
      // package target and tries the next one, so rejecting the whole
      // array turns a compatibility fallback into a failure.
      if (!validTarget(found, prefix)) continue;
      return found;
    }
    return undefined;
  }
  const object = value as ExportsObject;
  for (const key of Object.keys(object)) {
    if (key !== 'default' && !conditions.has(key)) continue;
    const found = pick(object[key]!, conditions, prefix, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The `exports` key that governs `subpath`.
 *
 * Node's rule is longest-base-first among patterns, not first-listed. A
 * map with both `./*` and `./internal/*` must send `./internal/x` to the
 * second, or a blanket wildcard silently opens every private path the
 * specific rule was written to close.
 */
function bestKey(map: ExportsObject, subpath: string): string | undefined {
  if (Object.hasOwn(map, subpath)) return subpath;

  let best: string | undefined;
  let bestBase = -1;
  for (const key of Object.keys(map)) {
    const star = key.indexOf('*');
    if (star === -1) continue;
    // A key with two wildcards is not a pattern Node supports, and
    // guessing one is how an unintended path opens.
    if (key.indexOf('*', star + 1) !== -1) continue;
    const base = key.slice(0, star);
    const tail = key.slice(star + 1);
    if (!subpath.startsWith(base)) continue;
    if (!subpath.endsWith(tail)) continue;
    if (subpath.length < base.length + tail.length) continue;
    // Longest base wins; on a tie the LONGER KEY wins. Keeping the first
    // declaration instead sends `./x.js` through `./*` when `./*.js` was
    // written specifically to block it.
    if (base.length > bestBase || (base.length === bestBase && best !== undefined && key.length > best.length)) {
      bestBase = base.length;
      best = key;
    }
  }
  return best;
}

/**
 * Whether Node would accept this target string.
 *
 * `exports` targets must stay inside the package: `./`-relative, no `..`
 * segments, no `node_modules`. `imports` may additionally name another
 * package. A resolver that returns any selected string reports
 * `{"exports": "../outside.js"}` as resolvable when Node throws
 * ERR_INVALID_PACKAGE_TARGET.
 */
function validTarget(target: string, prefix: string): boolean {
  if (prefix === '#' && !target.startsWith('./') && !target.startsWith('/') && !target.startsWith('../')) {
    // An internal alias may point at another package.
    return true;
  }
  if (!target.startsWith('./')) return false;
  // A backslash is a separator on Windows and Node rejects it outright.
  if (target.includes('\\')) return false;

  // Decoded first. Node compares segments AFTER URL decoding, so
  // `./%2e%2e/outside.js` escapes the package while a literal-segment
  // check waves it through — and `%2f` smuggles a separator past the
  // split entirely.
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return false;
  }
  if (decoded.includes('\\')) return false;
  const segments = decoded.slice(2).split('/');
  return !segments.some(
    (segment) =>
      segment === '..' ||
      segment === '.' ||
      // Case-insensitive: the check is about the directory, and the
      // filesystem underneath may not care about case.
      segment.toLowerCase() === 'node_modules',
  );
}

export function resolveExports(
  exportsField: ExportsField | undefined,
  subpath: string,
  options: ResolveOptions = {},
): ExportsResult {
  if (exportsField === undefined) return { ok: false, reason: 'noExports' };
  const conditions = new Set(options.conditions ?? DEFAULT_CONDITIONS);
  const prefix = options.keyPrefix ?? '.';

  // A bare string or an array exposes ONLY the root.
  if (typeof exportsField === 'string' || Array.isArray(exportsField) || exportsField === null) {
    if (subpath !== '.') return { ok: false, reason: 'notExported' };
    const target = pick(exportsField, conditions, prefix);
    if (target === null) return { ok: false, reason: 'blocked' };
    if (target === undefined) return { ok: false, reason: 'notExported' };
    return validTarget(target, prefix)
      ? { ok: true, target }
      : { ok: false, reason: 'invalidTarget', target };
  }

  const object = exportsField as ExportsObject;
  if (isConditionMap(object, prefix)) {
    if (subpath !== '.') return { ok: false, reason: 'notExported' };
    const target = pick(object, conditions, prefix);
    if (target === null) return { ok: false, reason: 'blocked' };
    if (target === undefined) return { ok: false, reason: 'notExported' };
    return validTarget(target, prefix)
      ? { ok: true, target }
      : { ok: false, reason: 'invalidTarget', target };
  }

  const key = bestKey(object, subpath);
  if (key === undefined) return { ok: false, reason: 'notExported' };
  const target = pick(object[key]!, conditions, prefix);
  // A `null` target is not an absence. It is a package saying "not this
  // one" about a path some wildcard above it would otherwise expose.
  if (target === null) return { ok: false, reason: 'blocked' };
  if (target === undefined) return { ok: false, reason: 'notExported' };

  const star = key.indexOf('*');
  const expanded =
    star === -1
      ? target
      : target.replace(
          /\*/g,
          subpath.slice(star, subpath.length - (key.length - star - 1)),
        );
  // Checked AFTER expansion: a wildcard can produce `..` from a subpath
  // the caller supplied.
  return validTarget(expanded, prefix)
    ? { ok: true, target: expanded }
    : { ok: false, reason: 'invalidTarget', target: expanded };
}
