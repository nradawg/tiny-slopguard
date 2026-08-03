/**
 * Pulling specifiers out of source, without inventing any.
 *
 * A regex over raw source finds `import x from "pkg"` inside a comment and
 * inside a string literal, and this tool reacts to a specifier it cannot
 * resolve by calling it invented. False positives here are noisy in a way
 * that trains people to ignore the output, so comments and strings are
 * skipped properly rather than hoped over.
 *
 * This is not a parser. It does not know about JSX, decorators, or
 * regex-literal division ambiguity, and it says so — see the README.
 */

const IMPORT_PATTERNS: readonly RegExp[] = [
  /\bimport\s+(?:[\w*{},\s$]+\s+from\s+)?(['"])([^'"]+)\1/g,
  /\bexport\s+(?:[\w*{},\s$]+\s+)?from\s+(['"])([^'"]+)\1/g,
  /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
  /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
];

/**
 * Blank out comments, keeping every offset.
 *
 * Replacing rather than removing keeps the source's length, so a later
 * match still points at the right line for a diagnostic. String bodies
 * are NOT blanked here — an import specifier is itself a string, and
 * blanking it would erase the thing being looked for. Strings are handled
 * by {@link stringRanges} instead, which lets a match be rejected for
 * sitting inside one without destroying the ones that are not.
 */
export function maskLiterals(source: string): string {
  const out = source.split('');
  let index = 0;
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to && i < out.length; i++) if (out[i] !== '\n') out[i] = ' ';
  };

  while (index < source.length) {
    const two = source.slice(index, index + 2);
    if (two === '//') {
      const end = source.indexOf('\n', index);
      blank(index, end === -1 ? source.length : end);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (two === '/*') {
      const end = source.indexOf('*/', index + 2);
      blank(index, end === -1 ? source.length : end + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    const quote = source[index]!;
    if (quote === '"' || quote === "'" || quote === '`') {
      index = skipString(source, index);
      continue;
    }
    index++;
  }
  return out.join('');
}

/** Index just past the closing quote of the string starting at `at`. */
function skipString(source: string, at: number): number {
  const quote = source[at]!;
  let cursor = at + 1;
  while (cursor < source.length) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (source[cursor] === quote) return cursor + 1;
    cursor++;
  }
  return source.length;
}

/**
 * Where the string literals are, so a match inside one can be dropped.
 *
 * `const doc = "import x from \'ghost\'"` contains a perfectly good import
 * statement and imports nothing. Reporting it means reporting `ghost` as
 * a package that does not exist, and a tool whose false positives are
 * indistinguishable from its true ones gets ignored.
 */
export function stringRanges(masked: string): [number, number][] {
  const ranges: [number, number][] = [];
  let index = 0;
  while (index < masked.length) {
    const quote = masked[index]!;
    if (quote === '"' || quote === "'" || quote === '`') {
      const end = skipString(masked, index);
      ranges.push([index, end]);
      index = end;
      continue;
    }
    index++;
  }
  return ranges;
}

export interface Found {
  specifier: string;
  /** 1-based line, for diagnostics. */
  line: number;
}

/** Every import specifier in a source file, in order of appearance. */
export function scanSource(source: string): Found[] {
  if (typeof source !== 'string') return [];
  const masked = maskLiterals(source);
  const ranges = stringRanges(masked);
  const inString = (at: number): boolean =>
    ranges.some(([from, to]) => at > from && at < to);
  const found: Found[] = [];
  const seen = new Set<string>();

  for (const pattern of IMPORT_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(masked)) !== null) {
      // The match must START outside every string. The specifier itself
      // is a string, so testing the specifier's position would reject
      // every real import.
      if (inString(match.index)) continue;
      const specifier = match[2]!;
      const key = `${match.index}:${specifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const line = masked.slice(0, match.index).split('\n').length;
      found.push({ specifier, line });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}
