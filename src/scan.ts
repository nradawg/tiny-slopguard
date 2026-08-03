/**
 * Pulling specifiers out of source, without inventing any and without
 * missing any.
 *
 * A regex over raw source finds `import x from "pkg"` inside a comment and
 * inside a string, and this tool reacts to an unresolvable specifier by
 * calling it invented — so false positives here train people to ignore
 * the output.
 *
 * Missing one is worse. A template literal looks like inert text and is
 * not: `${await import("ghost")}` is executable code inside it, and a
 * masker that blanks the whole template lets a hallucinated package
 * through with no finding at all.
 *
 * This is still not a parser. It does not know JSX, decorators, or the
 * regex-literal division ambiguity — see the README.
 */

const IMPORT_PATTERNS: readonly { pattern: RegExp; syntax: Syntax }[] = [
  // `(?<![.\w$])` on every keyword. Without it `loader.import("ghost")`
  // and `this.require("ghost")` are read as imports, and an ordinary
  // method call is reported as a hallucinated package — a false finding
  // that blocks a project which is perfectly fine.
  { pattern: /(?<![.\w$])import\s+(?:[\w*{},\s$]+\s+from\s+)?(['"])([^'"]+)\1/g, syntax: 'import' },
  { pattern: /(?<![.\w$])export\s+(?:[\w*{},\s$]+\s+)?from\s+(['"])([^'"]+)\1/g, syntax: 'import' },
  // `[,)]` and not `)`: `import("ghost", { with: … })` is valid and
  // executes, and a pattern demanding the closing paren finds nothing.
  { pattern: /(?<![.\w$])import\s*\(\s*(['"])([^'"]+)\1\s*[,)]/g, syntax: 'dynamic' },
  { pattern: /(?<![.\w$])require\s*\(\s*(['"])([^'"]+)\1\s*[,)]/g, syntax: 'require' },
];

/**
 * How the import was written.
 *
 * It decides which conditions apply. A package whose `require` target is
 * missing and whose `import` target is fine resolves differently for the
 * two, and a checker that always assumes `import` calls the broken one
 * healthy.
 */
export type Syntax = 'import' | 'dynamic' | 'require';

export interface Analysis {
  /** Source with comments and template text blanked, offsets preserved. */
  masked: string;
  /** String-literal spans, so a match inside one can be dropped. */
  ranges: [number, number][];
}

/**
 * Blank comments and template TEXT, descend into template expressions.
 *
 * String bodies are deliberately left intact: an import specifier is
 * itself a string, and blanking it would erase the thing being looked
 * for. Their spans are recorded instead.
 */
export function analyze(source: string): Analysis {
  const out = source.split('');
  const ranges: [number, number][] = [];
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to && i < out.length; i++) if (out[i] !== '\n') out[i] = ' ';
  };

  const walk = (start: number, stop: number, depth: number): void => {
    let index = start;
    while (index < stop) {
      const two = source.slice(index, index + 2);
      if (two === '//') {
        const end = source.indexOf('\n', index);
        const to = end === -1 || end > stop ? stop : end;
        blank(index, to);
        index = to;
        continue;
      }
      if (two === '/*') {
        const end = source.indexOf('*/', index + 2);
        const to = end === -1 || end + 2 > stop ? stop : end + 2;
        blank(index, to);
        index = to;
        continue;
      }
      const quote = source[index]!;
      if (quote === '"' || quote === "'") {
        const end = skipQuoted(source, index, stop);
        ranges.push([index, end]);
        index = end;
        continue;
      }
      if (quote === '`') {
        index = walkTemplate(index, stop, depth);
        continue;
      }
      index++;
    }
  };

  /**
   * Template TEXT is blanked, so it needs no string range — and recording
   * one would span the `${}` expressions too, hiding the very code the
   * descent exists to find.
   */
  const walkTemplate = (start: number, stop: number, depth: number): number => {
    let index = start + 1;
    let textFrom = index;
    while (index < stop) {
      const char = source[index]!;
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '`') {
        blank(textFrom, index);
        return index + 1;
      }
      if (char === '$' && source[index + 1] === '{') {
        blank(textFrom, index);
        const end = matchBrace(source, index + 1, stop);
        // The expression is CODE. Blanking it is how `${await
        // import("ghost")}` disappears without a finding.
        if (depth < 16) walk(index + 2, end, depth + 1);
        index = end + 1;
        textFrom = index;
        continue;
      }
      index++;
    }
    blank(textFrom, stop);
    return stop;
  };

  walk(0, source.length, 0);
  return { masked: out.join(''), ranges };
}

function skipQuoted(source: string, at: number, stop: number): number {
  const quote = source[at]!;
  let cursor = at + 1;
  while (cursor < stop) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (source[cursor] === quote) return cursor + 1;
    if (source[cursor] === '\n' && quote !== '`') return cursor;
    cursor++;
  }
  return stop;
}

/**
 * Index of the `}` closing the `{` at `at`, counting nesting.
 *
 * Comments are skipped, not counted. A brace inside one — `${ /* } *\/
 * import("ghost") }` — ends the expression early otherwise, and the code
 * after it is never scanned at all.
 */
function matchBrace(source: string, at: number, stop: number): number {
  let depth = 0;
  for (let index = at; index < stop; index++) {
    const two = source.slice(index, index + 2);
    if (two === '//') {
      const end = source.indexOf('\n', index);
      index = (end === -1 || end > stop ? stop : end) - 1;
      continue;
    }
    if (two === '/*') {
      const end = source.indexOf('*/', index + 2);
      index = (end === -1 || end + 2 > stop ? stop : end + 2) - 1;
      continue;
    }
    const char = source[index]!;
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) return index;
    } else if (char === '"' || char === "'" || char === '`') {
      index = skipQuoted(source, index, stop) - 1;
    }
  }
  return stop;
}

/** Kept for callers that only want the masked text. */
export function maskLiterals(source: string): string {
  return analyze(source).masked;
}

export function stringRanges(source: string): [number, number][] {
  return analyze(source).ranges;
}

export interface Found {
  specifier: string;
  /** 1-based line, for diagnostics. */
  line: number;
  /** How it was written, which decides the resolution conditions. */
  syntax: Syntax;
}

/** Every import specifier in a source file, in order of appearance. */
export function scanSource(source: string): Found[] {
  if (typeof source !== 'string') return [];
  const { masked, ranges } = analyze(source);
  const inString = (at: number): boolean => ranges.some(([from, to]) => at > from && at < to);
  const found: { specifier: string; line: number; syntax: Syntax; at: number }[] = [];
  const seen = new Set<number>();

  for (const { pattern, syntax } of IMPORT_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(masked)) !== null) {
      // The match must START outside every string; the specifier itself is
      // a string, so testing its position would reject every real import.
      if (inString(match.index) || seen.has(match.index)) continue;
      seen.add(match.index);
      const line = masked.slice(0, match.index).split('\n').length;
      found.push({ specifier: match[2]!, line, syntax, at: match.index });
    }
  }
  return found
    .sort((a, b) => a.at - b.at)
    .map(({ specifier, line, syntax }) => ({ specifier, line, syntax }));
}

/** Node's condition set for a given syntax. */
export function conditionsFor(syntax: Syntax): string[] {
  // `node-addons` is on unless Node is run with --no-addons, and a map
  // that lists it before `default` resolves to the native target. Leaving
  // it out reports the fallback as the answer and calls a missing .node
  // file healthy.
  return syntax === 'require'
    ? ['node', 'node-addons', 'require', 'default']
    : ['node', 'node-addons', 'import', 'default'];
}
