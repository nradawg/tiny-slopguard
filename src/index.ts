/**
 * tiny-slopguard — check that every import resolves, and refuse to guess.
 *
 * The verdict that matters is the one most tools collapse. "This import
 * does not resolve" covers two situations that could not be more
 * different:
 *
 *   A REAL PACKAGE that is not installed. It is in package.json, a human
 *   vetted the name at some point, node_modules is stale. Installing it
 *   is a convenience.
 *
 *   A NAME THAT EXISTS NOWHERE. A model produced it because it sounds
 *   like a package that ought to exist. Installing it is the slopsquatting
 *   attack — an attacker registers the plausible name models keep
 *   inventing and waits for a tool exactly like this one to fetch it.
 *
 * So they never share a verdict, and nothing here suggests installing a
 * name whose existence has not been established by something other than a
 * failed resolution.
 *
 * The second problem is quieter: `exports`. A package with an exports map
 * has declared its public surface, and everything else is private however
 * plainly it sits on disk — so "is it in node_modules?" passes imports
 * that Node will refuse.
 */

export * from './specifier.js';
export * from './exports.js';
export * from './verify.js';
export * from './scan.js';
