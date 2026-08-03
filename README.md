# tiny-slopguard

Check that every import resolves — and refuse to guess when it doesn't.

```ts
import { scanSource, checkAll } from 'tiny-slopguard';

const found = scanSource(source);
const results = checkAll(found.map((f) => f.specifier), project, {
  from: 'src/worker.ts',
  trusted: lockfileNames,
  probe: registryProbe,
});

results.filter((r) => r.problem);
results.filter((r) => r.safeToInstall);   // ← never a name nobody vetted
```

## Two verdicts that must never share a bucket

"This import does not resolve" covers two situations that could not be more different:

**A real package that is not installed.** `ky` is in package.json, node_modules is stale, `npm install` fixes it.

**A name that exists nowhere.** A model produced `react-use-debounce-hook` because it sounds like a package that ought to exist.

Auto-installing the first is a convenience. **Auto-installing the second is the slopsquatting attack** — an attacker registers the plausible name models keep inventing and waits for a tool exactly like this one to fetch it. So they never share a verdict:

| verdict | meaning |
|---|---|
| `missing` | declared in package.json, absent from node_modules |
| `unverified` | not installed, not declared, nothing has established it exists |
| `hallucinated` | the registry probe says there is no such package |
| `undeclared` | in node_modules, not in package.json — works here, breaks elsewhere |

Establishing existence needs the registry, which is a network call this module does not make on its own. Without a probe, an unknown name is `unverified` — **never** `missing`, and never a suggestion to install.

### A package.json line is not evidence anyone chose it

This was the first thing the adversarial review took away. In a project an agent wrote, the same model produced the import *and* the dependency line under it. `safeToInstall` is therefore only ever true for a name in `trusted` — a lockfile entry with integrity metadata, an approved allowlist, or a person.

## `exports` is the other half, and it is quieter

"Is it in node_modules?" passes imports that Node refuses. A package with an `exports` map has declared its public surface; everything else is private however plainly it sits on disk.

The map is not a lookup table:

- **Conditions are a set, and the map's key order decides.** A resolver honouring the *caller's* order predicts a runtime that does not exist.
- **`node-addons` is active** unless Node runs with `--no-addons`, so a map listing it before `default` resolves to the native target.
- **A `null` inside an array is a skipped alternative; a `null` under an object key is a refusal** — that is how a package closes a path a wildcard above it opened.
- **An invalid array alternative is skipped, not fatal.** Node catches the invalid target and tries the next, so `["../invalid.js", "./valid.js"]` resolves.
- **Longest base wins, and on a tie the longer key wins.** `{"./*": "./general/*.js", "./*.js": null}` must send `./x.js` to the blocking rule.
- **Targets are validated after URL-decoding.** `./%2e%2e/outside.js` escapes the package, `%2f` smuggles a separator past a naive split, and `node_modules` is matched case-insensitively.

`imports` maps (`#alias`) are resolved the same way — with `#` as the subpath prefix instead of `.`, since the two maps have identical shape and different keys.

## The scanner tries not to invent, and not to miss

A false positive here is reported as a hallucinated package, which trains people to ignore the output. A false negative lets one through with no finding at all.

- Comments and string literals are masked, so `// import x from 'ghost'` is not a finding.
- **Template expressions are descended into.** A template looks like inert text and is not: `` `${await import("ghost")}` `` is executable.
- **Brace matching skips comments.** `` `${ /* } */ import("ghost") }` `` otherwise ends traversal at the commented brace.
- **Keywords are anchored.** `loader.import("ghost")` is a method call, not an import.
- `import("x", { with: … })` is found — a pattern demanding the closing paren finds nothing.
- Each occurrence records its **syntax**, because `require` and `import` select different conditions, and a package whose `require` target is missing resolves fine under `import`.

## It says when it did not actually check

Without a `files` inventory, an installed package returns `unchecked` with `problem: true`. The answer would otherwise be a reading of two manifests, and a consumer filtering on `problem` would approve an import whose file may not exist. `verified` says whether the disk was consulted.

For `require`, CommonJS extension and directory fallbacks apply — `pkg/lib/foo` finds `foo.js`, `foo.json`, `foo/index.js`. ESM paths stay exact.

Relative imports resolve against the **importing file**. Without it, `./config.js` in `src/worker.js` verifies against a root `config.js` that has nothing to do with it.

## Known limitations

**The scanner is not a parser.** It masks comments, strings, and template text, anchors its keywords, and descends into template expressions — and it still does not know JSX, decorators, or the regex-literal-versus-division ambiguity. For a guarantee rather than a good scan, feed specifiers from a real AST and use `checkSpecifier` directly.

**Registry probing is the caller's.** `unknown` is a real answer: an unreachable registry is not evidence a name is fake, and certainly not evidence it is real.

**`exports` resolution is a model of Node, not Node.** It follows the documented algorithm for conditions, patterns, and target validation, but the runtime is the only authority.

**A name existing on the registry still is not trust.** That is precisely what a squatted name looks like — so `exists` yields `unverified`, not approval.

## What the adversarial review caught

Five rounds, and the findings split cleanly into false approvals and false accusations:

- A package.json entry was treated as proof a human vetted the name.
- Conditions were resolved in the caller's priority order rather than the map's declaration order.
- An `exports` match was reported `ok` without checking the target file exists.
- `#imports` specifiers were waved through as non-problems.
- `node:fs/ghost` passed as a builtin; `node:test` and `fs/promises` were rejected.
- `{"exports": "../outside.js"}` resolved successfully.
- `${await import("ghost")}` produced no finding at all, and later so did `${ /* } */ import("ghost") }`.
- `import("ghost", {})` bypassed the scanner entirely.
- A cyclic `{"#a": "#a"}` overflowed the stack instead of returning a verdict.
- `loader.import("ghost")` was reported as a hallucinated package.

## Test

```bash
npm install
npm test   # 69 tests: verdict separation, exports semantics, scanning, resolution
```

## License

MIT
