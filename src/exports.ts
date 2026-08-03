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
   * Conditions to match, in priority order.
   *
   * Order is the caller's, not the map's — `["import", "node"]` and
   * `["node", "import"]` can legitimately resolve to different files.
   */
  conditions?: readonly string[];
}

export type ExportsResult =
  | { ok: true; target: string }
  /** The map exists and does not expose this subpath. */
  | { ok: false; reason: 'notExported' }
  /** The map explicitly blocks it with a `null` target. */
  | { ok: false; reason: 'blocked' }
  /** No `exports` field at all — fall back to the filesystem. */
  | { ok: false; reason: 'noExports' };

const DEFAULT_CONDITIONS = ['node', 'import', 'default'];

function isConditionMap(value: ExportsObject): boolean {
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  // A map whose keys all start with `.` is a subpath map; anything else is
  // a set of conditions for the root. Node treats a MIXED map as an error,
  // and so does this — guessing which half was meant is how a private path
  // gets treated as exported.
  const subpaths = keys.filter((key) => key.startsWith('.'));
  if (subpaths.length === keys.length) return false;
  if (subpaths.length === 0) return true;
  throw new TypeError('An exports map mixes subpath keys with condition keys');
}

/** Follow conditions down to a string target, or nothing. */
function pick(
  value: ExportsField,
  conditions: readonly string[],
  depth = 0,
): string | null | undefined {
  if (depth > 32) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const each of value) {
      const found = pick(each, conditions, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const object = value as ExportsObject;
  for (const condition of conditions) {
    if (Object.hasOwn(object, condition)) {
      const found = pick(object[condition]!, conditions, depth + 1);
      if (found !== undefined) return found;
    }
  }
  if (Object.hasOwn(object, 'default')) return pick(object['default']!, conditions, depth + 1);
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
    // Node honours only the FIRST `*`; a second is literal.
    const base = key.slice(0, star);
    const tail = key.slice(star + 1);
    if (!subpath.startsWith(base)) continue;
    if (!subpath.endsWith(tail)) continue;
    if (subpath.length < base.length + tail.length) continue;
    if (base.length > bestBase) {
      bestBase = base.length;
      best = key;
    }
  }
  return best;
}

export function resolveExports(
  exportsField: ExportsField | undefined,
  subpath: string,
  options: ResolveOptions = {},
): ExportsResult {
  if (exportsField === undefined) return { ok: false, reason: 'noExports' };
  const conditions = options.conditions ?? DEFAULT_CONDITIONS;

  // A bare string or an array exposes ONLY the root.
  if (typeof exportsField === 'string' || Array.isArray(exportsField) || exportsField === null) {
    if (subpath !== '.') return { ok: false, reason: 'notExported' };
    const target = pick(exportsField, conditions);
    if (target === null) return { ok: false, reason: 'blocked' };
    return target === undefined ? { ok: false, reason: 'notExported' } : { ok: true, target };
  }

  const object = exportsField as ExportsObject;
  if (isConditionMap(object)) {
    if (subpath !== '.') return { ok: false, reason: 'notExported' };
    const target = pick(object, conditions);
    if (target === null) return { ok: false, reason: 'blocked' };
    return target === undefined ? { ok: false, reason: 'notExported' } : { ok: true, target };
  }

  const key = bestKey(object, subpath);
  if (key === undefined) return { ok: false, reason: 'notExported' };
  const target = pick(object[key]!, conditions);
  // A `null` target is not an absence. It is a package saying "not this
  // one" about a path some wildcard above it would otherwise expose.
  if (target === null) return { ok: false, reason: 'blocked' };
  if (target === undefined) return { ok: false, reason: 'notExported' };

  const star = key.indexOf('*');
  if (star === -1) return { ok: true, target };

  const captured = subpath.slice(star, subpath.length - (key.length - star - 1));
  return { ok: true, target: target.replace(/\*/g, captured) };
}
