// suggest_links' matcher (design: docs/superpowers/specs/2026-11-08-suggest-links-existing-pages-design.md,
// sections 3.3 and 3.5). Pure functions with no I/O: they take the draft and the knowledge index's
// titles and say which plain-text mentions could become [[links]]. The words come from item 27's
// tokeniser (`wordSpans`, `STOPWORDS`), so matching and semantic search split text the same way.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { RELATED_LIMIT, RELATED_TEXT_CHARS, RELATED_TOP_K, type SemanticBindings } from "../semantic/config";
import { BindingError } from "../semantic/indexer";
import { STOPWORDS, firstWord, wordSpans } from "../semantic/ranking";
import type { SemanticStore } from "../semantic/store";
import { ToolError, thousands, resolveGraph, runTool, textResult, withCallGraphs } from "./common";
import { type KbTitlesPage, age, loadTitles } from "./kb-index";
import type { OnSuccess } from "./readable";
import { type GraphAccess, graphFetch } from "./semantic";
import { semanticMatches } from "./semantic-search";
import { ALIAS_PATTERN, GRAPH_PARAM_DESCRIPTION, annotationsFor } from "./spec.mjs";

export type { KbTitlesPage };

/**
 * Longest draft accepted, in characters. With 20,000 index pages, parsing the titles key and
 * matching a draft this long takes a median of 9 to 10 ms in scripts/bench-suggest-links.mjs,
 * against the front Worker's 10 ms CPU (spec section 5).
 */
export const TEXT_LIMIT = 10_000;
/** Suggestions returned when the call names no limit, and the most it may name. */
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 50;
/** Most pages `exclude` may name. */
export const EXCLUDE_LIMIT = 50;
/** `related: true`'s limits live with the semantic settings, so SEMANTIC_HELP can name them without an import cycle. */
export { RELATED_LIMIT, RELATED_TEXT_CHARS, RELATED_TOP_K };
/** A one-word title shorter than this is never suggested (stoplist rule 2). Aliases are exempt. */
export const MIN_SINGLE_WORD_CHARS = 4;

/** One-word titles too common in prose to suggest (stoplist rule 4, spec 3.3 d). */
export const COMMON_TITLES: ReadonlySet<string> = new Set(
  "note notes meeting meetings task tasks todo done doing later now idea ideas summary today tomorrow yesterday project projects person people area areas resource resources page journal tag inbox draft archive misc general home index test".split(
    " ",
  ),
);

export interface Span {
  start: number;
  end: number;
  /** 1-based line of `start`. */
  line: number;
  text: string;
}

export interface PageRef {
  uuid: string;
  title: string;
  /** The title the index had, when verify read back a different one (the page was renamed since the index was built). */
  renamed_from?: string;
}

/** A page verify dropped: deleted, hidden or in the Recycle bin, or renamed to a title the span no longer matches (`renamed_to`). */
export interface StalePage extends PageRef {
  renamed_to?: string;
}

export interface Suggestion {
  span: Span;
  page: PageRef;
  link: string;
  reason: string;
  also_mentioned: number;
}

export interface AmbiguousMatch {
  span: Span;
  candidates: PageRef[];
}

export interface MatchResult {
  suggestions: Suggestion[];
  ambiguous: AmbiguousMatch[];
  /** Titles of index pages the draft already links, in draft order. */
  alreadyLinked: string[];
  /** The UUIDs of those pages, in the same order. */
  linkedPages: string[];
  /** Distinct stoplisted titles and aliases the draft mentions. */
  skippedStoplist: number;
  truncated: boolean;
  /**
   * Titles and aliases tokenised to build the candidate map (spec 3.3 c's bound): only those whose
   * first word is in the draft and, for a name of two or more words, whose first two words are
   * next to each other in it.
   */
  tokenised: number;
}

export interface Masks {
  /** Protected [start, end) ranges, sorted and merged. */
  ranges: [number, number][];
  /** The text of every [[link]], #[[tag]], #tag and [text]([[link]]) outside code, in order. */
  linked: string[];
}

// The outline's indentation and `- ` before a line's content.
const OUTLINE_PREFIX = /^[ \t]*(?:-[ \t]+)?/;
const BLOCK_OPEN = /^#\+BEGIN_(SRC|QUOTE|EXPORT)\b/i;
const PROPERTY_KEY = /^[^\s:]+::/;
// Inline masks, tried in this order at each position. Groups: 1 [[link]] text, 2 markdown link
// target, 3 #tag text, 4 the backticks that open inline code (closed by a run of the same length,
// so ``code with ` inside`` is one range).
const INLINE = new RegExp(
  [
    String.raw`\$\$[\s\S]*?\$\$`,
    String.raw`\\\([\s\S]*?\\\)`,
    String.raw`\[\[([^\n]*?)\]\]`,
    String.raw`\[[^\[\]\n]*\]\(([^)\n]*)\)`,
    String.raw`(?<![^\s(])#([^\s#\[\](){},;!?"']+)`,
    String.raw`\(\([^()\n]*\)\)`,
    String.raw`\{\{[^\n]*?\}\}`,
    String.raw`[a-z][a-z0-9+.-]*:\/\/\S+`,
    String.raw`www\.\S+`,
    "(?<!`)(`+)(?!`)[^\\n]*?[^`\\n]\\4(?!`)",
  ].join("|"),
  "giu",
);
const PAGE_LINK = /^\[\[(.*)\]\]$/;
const TAG_TRAILING = /[.:]+$/;
const JOINERS = /^[ \t\u00a0\u2010\u2011-]+$/;
const ALL_DIGITS = /^\p{N}+$/u;
const WORD_CHAR = /^[\p{L}\p{N}]/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The ranges no suggestion may touch (spec 3.3 a), and the link text found outside code. One pass
 * over the lines finds fenced and #+BEGIN_ blocks (an unterminated one runs to the end), quote
 * lines and property keys; between blocks, one regex pass finds the inline forms.
 */
export function maskRanges(text: string): Masks {
  const ranges: [number, number][] = [];
  const linked: string[] = [];

  const inline = (from: number, to: number) => {
    if (from >= to) return;
    for (const m of text.slice(from, to).matchAll(INLINE)) {
      ranges.push([from + m.index, from + m.index + m[0].length]);
      if (m[1] !== undefined) linked.push(m[1]);
      else if (m[2] !== undefined) {
        const page = PAGE_LINK.exec(m[2]);
        if (page) linked.push(page[1]);
      } else if (m[3] !== undefined) linked.push(m[3].replace(TAG_TRAILING, ""));
    }
  };

  let block: { start: number; close: string } | null = null;
  let segment = 0;
  let pos = 0;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(pos, lineEnd);
    const prefix = OUTLINE_PREFIX.exec(line)![0].length;
    const body = line.slice(prefix);
    if (block) {
      if (body.toUpperCase().startsWith(block.close)) {
        ranges.push([block.start, lineEnd]);
        block = null;
        segment = lineEnd;
      }
    } else {
      const open = body.startsWith("```") ? "```" : BLOCK_OPEN.exec(body)?.[1];
      if (open !== undefined) {
        inline(segment, pos);
        block = { start: pos, close: open === "```" ? open : `#+END_${open.toUpperCase()}` };
      } else {
        if (body.startsWith(">")) ranges.push([pos, lineEnd]);
        const key = PROPERTY_KEY.exec(body);
        if (key) ranges.push([pos + prefix, pos + prefix + key[0].length]);
      }
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  if (block) ranges.push([block.start, text.length]);
  else inline(segment, text.length);

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return { ranges: merged, linked };
}

/** Stoplist (spec 3.3 d) over a title's or alias's words. */
function stoplisted(words: string[], alias: boolean): boolean {
  if (words.every((w) => STOPWORDS.has(w))) return true;
  if (!alias && words.length === 1 && words[0].length < MIN_SINGLE_WORD_CHARS) return true;
  if (words.every((w) => ALL_DIGITS.test(w))) return true;
  if (words.length === 1 && COMMON_TITLES.has(words[0])) return true;
  return false;
}

function isAsciiWordChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

// Hashes of lower-cased words (30 bits, so V8 keeps them as small integers), so the walk over every
// title and alias allocates no strings. A hash only rules a name out: a name that passes has its
// first word checked exactly before it is tokenised, and `fits` checks every word.
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function wordHash(word: string): number {
  let h = FNV_OFFSET;
  for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), FNV_PRIME);
  return h & 0x3fffffff;
}

function pairHash(first: number, second: number): number {
  return (Math.imul(first ^ 0x5bd1e995, FNV_PRIME) ^ second) & 0x3fffffff;
}

/** The bounds of the first word `scanLead` passed. */
const lead = { start: 0, end: 0 };

/** What `scanLead` says of a name. */
const NON_ASCII = -1;
const RULED_OUT = 0;
const ONE_WORD = 1;
const MORE_WORDS = 2;

/**
 * Whether `name` could match the draft, by a loop over its ASCII characters that allocates
 * nothing: RULED_OUT when it has no word, its first word's hash is not in `firsts`, or the hash of
 * its first two words is not in `pairs`; else ONE_WORD or MORE_WORDS, with the first word's bounds
 * in `lead`. NON_ASCII when a non-ASCII character comes before the second word ends: the caller
 * then uses `firstWord` and `wordSpans`, which split the same way.
 */
function scanLead(name: string, firsts: Set<number>, pairs: Set<number>): number {
  let i = 0;
  let first = 0;
  for (let found = 0; found < 2; found++) {
    for (; i < name.length; i++) {
      const c = name.charCodeAt(i);
      if (c >= 128) return NON_ASCII;
      if (isAsciiWordChar(c)) break;
    }
    if (i === name.length) return found === 0 ? RULED_OUT : ONE_WORD;
    let h = FNV_OFFSET;
    let j = i;
    for (; j < name.length; j++) {
      const c = name.charCodeAt(j);
      if (c >= 128) return NON_ASCII;
      if (!isAsciiWordChar(c)) break;
      h = Math.imul(h ^ (c >= 65 && c <= 90 ? c + 32 : c), FNV_PRIME);
    }
    h &= 0x3fffffff;
    if (found === 0) {
      if (!firsts.has(h)) return RULED_OUT;
      first = h;
      lead.start = i;
      lead.end = j;
    } else if (!pairs.has(pairHash(first, h))) {
      return RULED_OUT;
    }
    i = j;
  }
  return MORE_WORDS;
}

function isSpace(c: number): boolean {
  return (
    c === 32 ||
    (c >= 9 && c <= 13) ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

function isWordCharAt(text: string, i: number): boolean {
  if (i >= text.length) return false;
  const c = text.charCodeAt(i);
  return c < 128 ? isAsciiWordChar(c) : WORD_CHAR.test(text.slice(i, i + 2));
}

/**
 * Whether a match at [start, end) would sit inside an email address, a domain, a path or an
 * identifier: the rest of its run of non-space characters holds an `@`, `/`, `\`, `_` or a `.`
 * before a letter or digit. One pass builds prefix counts of those characters and each position's
 * run bounds, so each check costs O(1).
 */
function glueCheck(text: string): (start: number, end: number) => boolean {
  const n = text.length;
  const glue = new Int32Array(n + 1);
  const runStart = new Int32Array(n + 1);
  const runEnd = new Int32Array(n + 1);
  let from = 0;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    const marker = c === 64 || c === 47 || c === 92 || c === 95 || (c === 46 && isWordCharAt(text, i + 1));
    glue[i + 1] = glue[i] + (marker ? 1 : 0);
    runStart[i] = from;
    if (isSpace(c)) from = i + 1;
  }
  runStart[n] = from;
  let to = n;
  runEnd[n] = n;
  for (let i = n - 1; i >= 0; i--) {
    if (isSpace(text.charCodeAt(i))) to = i;
    runEnd[i] = to;
  }
  return (start, end) => glue[start] - glue[runStart[start]] > 0 || glue[runEnd[end]] - glue[end] > 0;
}

interface Name {
  uuid: string;
  title: string;
  /** Set when this name is an alias of the page. */
  alias?: string;
  lower: string;
  stop: boolean;
}

interface Candidate {
  /** The prefix, the words with each gap between them (one space for joiners, else the name's own characters), and the suffix. */
  key: string;
  words: string[];
  /** The name's characters before its first word and after its last (spaces at its ends trimmed): "(" and ")" of "(Beta) Notes" or "Example Ltd.". The draft must have them, and the span covers them. */
  prefix: string;
  suffix: string;
  /** `gaps[k]` comes before `words[k + 1]`: " " for joiners, else the characters the name has there. */
  gaps: string[];
  names: Name[];
  /** Every name is stoplisted. */
  stop: boolean;
  /** The pages a match suggests: one is a suggestion, more are ambiguous, none blocks the span. */
  pages: Name[];
}

/**
 * Leftmost-longest, whole-word, case-insensitive matches of the index's titles and aliases in
 * `text` (spec 3.3), once per page, in draft order. `exclude` holds page UUIDs never suggested.
 */
export function matchLinks(
  text: string,
  titles: KbTitlesPage[],
  opts: { exclude: Set<string>; limit: number },
): MatchResult {
  const { ranges, linked } = maskRanges(text);
  const spans = wordSpans(text);
  const masked: boolean[] = [];
  let r = 0;
  for (const s of spans) {
    while (r < ranges.length && ranges[r][1] <= s.start) r++;
    masked.push(r < ranges.length && ranges[r][0] < s.end);
  }

  // Only titles whose first word the draft has (unmasked, or as link text), and whose first two
  // words are next to each other in it, are tokenised.
  const wanted = new Set<string>();
  const wantedHash = new Set<number>();
  const pairsHash = new Set<number>();
  const want = (words: string[], hashes: number[]) => {
    for (let i = 0; i < words.length; i++) {
      wanted.add(words[i]);
      wantedHash.add(hashes[i]);
      if (i + 1 < words.length) pairsHash.add(pairHash(hashes[i], hashes[i + 1]));
    }
  };
  // Runs of unmasked words; a masked word breaks a run, so no pair spans a mask.
  let run: string[] = [];
  let runHashes: number[] = [];
  spans.forEach((s, i) => {
    if (masked[i]) {
      want(run, runHashes);
      run = [];
      runHashes = [];
    } else {
      run.push(s.word);
      runHashes.push(wordHash(s.word));
    }
  });
  want(run, runHashes);
  const linkedLower = linked.map((l) => l.toLowerCase());
  for (const l of linked) {
    const ws = wordSpans(l).slice(0, 2).map((w) => w.word);
    want(ws, ws.map(wordHash));
  }

  const byKey = new Map<string, Candidate>();
  let tokenised = 0;
  const add = (uuid: string, title: string, name: string, alias: string | undefined) => {
    const found = scanLead(name, wantedHash, pairsHash);
    if (found === RULED_OUT) return;
    let first: string | undefined;
    if (found === NON_ASCII) {
      first = firstWord(name);
      if (first === undefined || !wanted.has(first)) return;
    } else {
      first = name.slice(lead.start, lead.end).toLowerCase();
      if (!wanted.has(first)) return;
    }
    // A one-word ASCII name is its first word: no regex needed.
    const ws = found === ONE_WORD ? [{ word: first, start: lead.start, end: lead.end }] : wordSpans(name);
    if (found === NON_ASCII && ws.length > 1 && !pairsHash.has(pairHash(wordHash(ws[0].word), wordHash(ws[1].word)))) return;
    tokenised++;
    const words = ws.map((w) => w.word);
    const gaps: string[] = [];
    const prefix = name.slice(0, ws[0].start).trimStart();
    const suffix = name.slice(ws[ws.length - 1].end).trimEnd();
    let key = prefix + words[0];
    for (let k = 1; k < ws.length; k++) {
      const gap = name.slice(ws[k - 1].end, ws[k].start);
      gaps.push(JOINERS.test(gap) ? " " : gap);
      key += gaps[k - 1] + words[k];
    }
    key += suffix;
    let c = byKey.get(key);
    if (!c) {
      c = { key, words, gaps, prefix, suffix, names: [], stop: false, pages: [] };
      byKey.set(key, c);
    }
    c.names.push({ uuid, title, alias, lower: name.toLowerCase(), stop: stoplisted(words, alias !== undefined) });
  };
  // Indexed loops: destructuring 20,000 entries through the iterator protocol costs milliseconds.
  for (let t = 0; t < titles.length; t++) {
    const page = titles[t];
    add(page[0], page[1], page[1], undefined);
    const aliases = page[2];
    for (let a = 0; a < aliases.length; a++) add(page[0], page[1], aliases[a], aliases[a]);
  }

  // A page whose title is another page's alias is that alias's page, not a candidate of its own.
  const byLower = new Map<string, Name[]>();
  for (const c of byKey.values()) {
    // One name (most candidates) needs no alias rule, and allocates nothing here.
    if (c.names.length > 1) {
      const aliasOwners = new Set(c.names.filter((n) => n.alias !== undefined).map((n) => n.uuid));
      c.names = c.names.filter((n) => n.alias !== undefined || ![...aliasOwners].some((u) => u !== n.uuid));
    }
    const live = c.names.length === 1 ? (c.names[0].stop ? [] : c.names) : c.names.filter((n) => !n.stop);
    c.stop = live.length === 0;
    // A page's title comes before its aliases in `titles`, so a page matched both ways keeps the title.
    const pages = live.length > 1 ? new Map<string, Name>() : null;
    for (const n of live) {
      if (pages && !pages.has(n.uuid)) pages.set(n.uuid, n);
      const same = byLower.get(n.lower);
      if (same) same.push(n);
      else byLower.set(n.lower, [n]);
    }
    c.pages = pages ? [...pages.values()] : live;
  }

  // A [[UUID]] link (the form `link` takes) names its page exactly; one pass over `titles`, only
  // when the draft has such a link.
  const linkedUuids = new Set(linkedLower.filter((l) => UUID.test(l)));
  const byUuid = new Map<string, Name>();
  if (linkedUuids.size > 0) {
    for (let t = 0; t < titles.length; t++) {
      const [uuid, title] = titles[t];
      if (linkedUuids.has(uuid.toLowerCase())) byUuid.set(uuid.toLowerCase(), { uuid, title, lower: uuid, stop: false });
    }
  }

  const linkedPages = new Set<string>();
  const alreadyLinked: string[] = [];
  for (const l of linkedLower) {
    const exact = byUuid.get(l);
    for (const n of exact ? [exact] : (byLower.get(l) ?? [])) {
      if (linkedPages.has(n.uuid)) continue;
      linkedPages.add(n.uuid);
      alreadyLinked.push(n.title);
    }
  }

  const byFirst = new Map<string, Candidate[]>();
  for (const c of byKey.values()) {
    c.pages = c.pages.filter((n) => !opts.exclude.has(n.uuid) && !linkedPages.has(n.uuid));
    const list = byFirst.get(c.words[0]);
    if (list) list.push(c);
    else byFirst.set(c.words[0], [c]);
  }
  // Longest first; among the same words, the one with more of its own punctuation at the ends.
  for (const list of byFirst.values()) {
    list.sort((a, b) => b.words.length - a.words.length || b.prefix.length + b.suffix.length - (a.prefix.length + a.suffix.length));
  }

  // A gap the name fills with joiners takes any joiners; one with its own punctuation (Node.js,
  // R&D) takes exactly those characters.
  let glued: ((start: number, end: number) => boolean) | undefined;
  // Where the last match taken ends, suffix included: a prefix may not reach back into it.
  let lastEnd = 0;
  const fits = (c: Candidate, i: number): boolean => {
    const { words, gaps } = c;
    for (let k = 0; k < words.length; k++) {
      const j = i + k;
      if (j >= spans.length || masked[j] || spans[j].word !== words[k]) return false;
      if (k > 0) {
        const gap = text.slice(spans[j - 1].end, spans[j].start);
        if (gaps[k - 1] === " " ? !JOINERS.test(gap) : gap !== gaps[k - 1]) return false;
      }
    }
    const start = spans[i].start;
    const end = spans[i + words.length - 1].end;
    if (c.prefix !== "" && (start - c.prefix.length < lastEnd || text.slice(start - c.prefix.length, start) !== c.prefix)) return false;
    if (c.suffix !== "" && text.slice(end, end + c.suffix.length) !== c.suffix) return false;
    glued ??= glueCheck(text);
    return !glued(spans[i].start, spans[i + words.length - 1].end);
  };

  let line = 1;
  let counted = 0;
  // The span of candidate `c` matched at word `i`, with the name's prefix and suffix.
  const spanOf = (c: Candidate, i: number): Span => {
    const start = spans[i].start - c.prefix.length;
    const end = spans[i + c.words.length - 1].end + c.suffix.length;
    for (; counted < start; counted++) if (text.charCodeAt(counted) === 10) line++;
    return { start, end, line, text: text.slice(start, end) };
  };

  const suggestions: Suggestion[] = [];
  const suggested = new Map<string, Suggestion>();
  const ambiguous: AmbiguousMatch[] = [];
  const ambiguousKeys = new Set<string>();
  const stopHits = new Set<string>();
  let truncated = false;

  const emit = (c: Candidate, i: number) => {
    if (c.pages.length === 0) return;
    if (c.pages.length > 1) {
      if (ambiguousKeys.has(c.key)) return;
      ambiguousKeys.add(c.key);
      const candidates = c.pages.map((n) => ({ uuid: n.uuid, title: n.title }));
      ambiguous.push({ span: spanOf(c, i), candidates });
      return;
    }
    const n = c.pages[0];
    const earlier = suggested.get(n.uuid);
    if (earlier) {
      earlier.also_mentioned++;
      return;
    }
    if (suggestions.length >= opts.limit) {
      truncated = true;
      return;
    }
    const suggestion: Suggestion = {
      span: spanOf(c, i),
      page: { uuid: n.uuid, title: n.title },
      // By UUID: a bare [[Title]] resolves by name to the oldest page, tag or property with it.
      link: `[[${n.uuid}]]`,
      reason: n.alias === undefined ? "title" : `alias ‘${n.alias}’ of ${n.title}`,
      also_mentioned: 0,
    };
    suggestions.push(suggestion);
    suggested.set(n.uuid, suggestion);
  };

  for (let i = 0; i < spans.length; ) {
    let taken = 1;
    for (const c of byFirst.get(spans[i].word) ?? []) {
      if (!fits(c, i)) continue;
      if (c.stop) {
        stopHits.add(c.key);
        continue;
      }
      emit(c, i);
      taken = c.words.length;
      lastEnd = spans[i + taken - 1].end + c.suffix.length;
      break;
    }
    i += taken;
  }

  return {
    suggestions,
    ambiguous,
    alreadyLinked,
    linkedPages: [...linkedPages],
    skippedStoplist: stopHits.size,
    truncated,
    tokenised,
  };
}

/** `text` with each suggestion's span replaced by its link, spliced from the end so offsets hold. */
export function applyLinks(text: string, suggestions: Pick<Suggestion, "span" | "link">[]): string {
  let out = text;
  for (const s of [...suggestions].sort((a, b) => b.span.start - a.span.start)) {
    out = out.slice(0, s.span.start) + s.link + out.slice(s.span.end);
  }
  return out;
}

/**
 * The page `ref` names (spec 3.5): an exact UUID, else an exact title, else one title equal
 * ignoring case. Two pages sharing the title is `ambiguous`; no page is null. Aliases are not
 * resolved.
 */
export function resolvePageRef(
  titles: KbTitlesPage[],
  ref: string,
): { uuid: string } | { ambiguous: KbTitlesPage[] } | null {
  return pageResolver(titles, [ref])[0];
}

/**
 * `resolvePageRef` for many refs: one pass over `titles` that looks each page up in small maps of
 * the refs, so page plus 50 excludes cost one pass over the index, not three per ref, and build no
 * map of the whole index (r2-correctness-3).
 */
export function pageResolver(
  titles: KbTitlesPage[],
  refs: string[],
): ({ uuid: string } | { ambiguous: KbTitlesPage[] } | null)[] {
  const lowers = refs.map((r) => r.toLowerCase());
  const exact = new Map<string, KbTitlesPage[]>();
  const loose = new Map<string, KbTitlesPage[]>();
  const uuids = new Map<string, string>();
  for (const r of refs) exact.set(r, []);
  for (const l of lowers) loose.set(l, []);
  // Cheap integer checks first, so most titles are never hashed or lower-cased. Lower-casing never
  // shortens a string and lengthens it only at İ (U+0130), so a title can equal a ref ignoring case
  // only when its length is a ref's, or it is shorter and has an İ.
  const lengths = new Set([...refs, ...lowers].map((r) => r.length));
  const longest = Math.max(...lengths);
  // The first two characters of each UUID ref, as one integer: most index UUIDs fail this and are never hashed.
  const uuidHeads = new Set(lowers.filter((l) => UUID.test(l)).map((l) => l.charCodeAt(0) * 128 + l.charCodeAt(1)));
  for (let t = 0; t < titles.length; t++) {
    const p = titles[t];
    // The server writes UUIDs in lower case (str of a uuid), so the index's need no lower-casing.
    const u = p[0];
    if (uuidHeads.has(u.charCodeAt(0) * 128 + u.charCodeAt(1)) && loose.has(u) && !uuids.has(u)) uuids.set(u, u);
    const title = p[1];
    const len = title.length;
    if (lengths.has(len)) {
      exact.get(title)?.push(p);
      loose.get(title.toLowerCase())?.push(p);
    } else if (len < longest && title.includes("\u0130")) {
      loose.get(title.toLowerCase())?.push(p);
    }
  }
  return refs.map((ref, i) => {
    const uuid = uuids.get(lowers[i]);
    if (uuid !== undefined) return { uuid };
    for (const found of [exact.get(ref)!, loose.get(lowers[i])!]) {
      if (found.length === 1) return { uuid: found[0][0] };
      if (found.length > 1) return { ambiguous: found };
    }
    return null;
  });
}

// The tool (spec sections 3.4, 3.5, 3.7, 3.8 and 4). Read-only: it reads the kb_index titles key
// (rebuilding it as kb_index would when stale), matches, and verifies the suggested pages with one
// getBlocks read (the summary view, for their current titles). It never writes to the graph, logs
// no audit entry and never marks the index dirty.

/**
 * verify's one getBlocks read (the summary view, so each page comes back with its current title):
 * the UUIDs the server lists as missing, and each block it returns with its title (null when the
 * block has none).
 */
async function readBack(
  access: GraphAccess,
  alias: string,
  graphId: string,
  pat: string,
  uuids: string[],
): Promise<{ titles: Map<string, string | null>; missing: Set<string> }> {
  const response = await graphFetch(access, alias, pat, {
    method: "GET",
    path: `/api/v1/graphs/${encodeURIComponent(graphId)}/blocks`,
    query: { ids: uuids.join(","), view: "summary" },
  });
  const body = (await response.json()) as { blocks?: unknown; missing?: unknown };
  if (!Array.isArray(body.blocks)) throw new Error("getBlocks returned no blocks array");
  const titles = new Map<string, string | null>();
  for (const b of body.blocks as Record<string, unknown>[]) titles.set(String(b.uuid), typeof b.title === "string" ? b.title : null);
  return { titles, missing: new Set(Array.isArray(body.missing) ? (body.missing as unknown[]).map(String) : []) };
}

/** Whether `title` matches the whole of `span` by the matcher's own rules (words ignoring case, joiners, punctuation, stoplist). */
function spanMatches(span: Span, uuid: string, title: string): boolean {
  const [hit] = matchLinks(span.text, [[uuid, title, []]], { exclude: new Set(), limit: 1 }).suggestions;
  return hit !== undefined && hit.span.start === 0 && hit.span.end === span.text.length;
}

/** Shared with semantic_search's text (`./common`), which cannot import this module without a cycle. */
export { thousands };

export const SUGGEST_LINKS_DESCRIPTION =
  `Suggest [[links]] to pages that already exist for draft markdown you are about to write (up to ${thousands(TEXT_LIMIT)} characters; call it once per part of a longer draft). Read-only: it never writes. ` +
  "Each suggestion gives the matched span (start, end, line, text), the page's title and UUID, the link to write and the reason (its title, or an alias of it). The link is [[page UUID]], which names exactly that page and which Logseq shows as its title; a [[Title]] would go to the oldest page, tag or property with that name. Matching is whole words, ignoring case, longest title first, and once per page (also_mentioned counts the later mentions). Spaces and hyphens between a title's words are interchangeable, but a title's other punctuation, inside it or before or after its words (Node.js, R&D Budget, Example Ltd., Alice (Engineering)), must appear as the title has it, and the span covers it. A page the draft already links, as [[Title]] or [[UUID]], is listed under already_linked. " +
  "Text inside [[links]], tags, block refs, macros, markdown links, URLs, inline code, code blocks, math, quotes and property keys is never matched, nor is a word joined into an email address, domain, path or identifier (by @, /, \\, _ or a dot before a letter or digit), nor are short or common titles (skipped_stoplist counts them). " +
  "Only pages in the knowledge index are suggested: no journals, tags, properties or pages tagged private. Two pages sharing a title are listed under ambiguous and never linked: ask which one is meant. " +
  `page names the page being written (UUID or title), and exclude names up to ${EXCLUDE_LIMIT} more pages never to suggest. limit is at most ${MAX_LIMIT} suggestions (default ${DEFAULT_LIMIT}), in draft order; truncated says when there were more. ` +
  "verify (default true) reads the suggested and related pages back with one getBlocks request. A page deleted since the index was built moves to dropped_stale. A page renamed in the app since then: a title match whose span its new title no longer matches (by the same rules) moves to dropped_stale with renamed_to, because the [[UUID]] link would show the new title in place of the draft's words; an alias match, a related page, or a new title the span still matches is kept, with page.title the current title and renamed_from the old one. verify: false skips that and the first line says the UUIDs are unverified. " +
  "linked_text is the draft with the suggestions applied as [[UUID]] links: show the user each suggestion by its span text and page title, then write linked_text with update_block or insert_block_tree.";

/** `ref` as one index page's UUID, from what `pageResolver` found; null (and a note) when no page has it; refused when several do. */
function resolveRef(
  found: ReturnType<typeof pageResolver>[number],
  ref: string,
  field: string,
  notes: string[],
  unknown: string,
): string | null {
  if (found === null) {
    notes.push(`${field}: no page ‘${ref}’ in the index${unknown}`);
    return null;
  }
  if ("ambiguous" in found) {
    const listed = found.ambiguous.map(([uuid, title]) => `${title} ${uuid}`).join(", ");
    throw new ToolError(`${field}: ${found.ambiguous.length} pages are titled ‘${ref}’ (${listed}); pass the UUID`, "refused");
  }
  return found.uuid;
}

/** `related`'s schema description (spec 2026-12-03 section 4: it queries index sections). */
export const RELATED_DESCRIPTION = `Also list at most ${RELATED_LIMIT} index pages close in meaning to the draft that it does not name, from the ${RELATED_TOP_K} index sections nearest one embedding of its first ${thousands(RELATED_TEXT_CHARS)} characters with links, code and the other masked text removed, each page with its best section's similarity. They are verified with the suggestions and never added to linked_text (default false).`;

export interface RelatedPage {
  page: PageRef;
  similarity: number;
  reason: "related by meaning";
}

/** The draft as `related` embeds it (spec 3.6): masked ranges removed, spaces collapsed, then the first `RELATED_TEXT_CHARS`. */
export function relatedText(text: string): string {
  let out = "";
  let at = 0;
  for (const [start, end] of maskRanges(text).ranges) {
    out += `${text.slice(at, start)} `;
    at = end;
  }
  out += text.slice(at);
  return out.replace(/\s+/g, " ").trim().slice(0, RELATED_TEXT_CHARS);
}

/**
 * Up to `RELATED_LIMIT` index pages close in meaning to the draft (spec 3.6): one embedding, one
 * Vectorize query of `RELATED_TOP_K`, one `sectionsFor` read of the sections by primary key, and a
 * `blocksFor` read only for the ids that are not sections (retired block vectors, during the rebuild
 * after migration 0009; spec 2026-12-03 section 3.5). A stale id maps to no page. Hits are grouped by
 * page, best similarity first; a page not in the titles key (a journal, a page tagged private) or in
 * `skip` is left out.
 */
async function relatedPages(
  semantic: { store: SemanticStore; bindings: SemanticBindings },
  graphId: string,
  text: string,
  pages: KbTitlesPage[],
  skip: Set<string>,
): Promise<RelatedPage[]> {
  const draft = relatedText(text);
  if (draft === "") return [];
  let matches;
  try {
    matches = await semanticMatches(semantic.bindings, graphId, draft, RELATED_TOP_K);
  } catch (error) {
    if (error instanceof BindingError) throw new ToolError(error.message, "binding-error");
    throw error;
  }
  const pageOf = await semantic.store.sectionsFor(graphId, matches.map((m) => m.id));
  const rest = matches.map((m) => m.id).filter((id) => !pageOf.has(id));
  if (rest.length > 0) {
    // A retired block id's page is its own row's; a section member's row is not read here (its section row answered, or it is stale).
    for (const b of await semantic.store.blocksFor(graphId, rest, [])) if (b.retired) pageOf.set(b.vectorId, b.pageId);
  }
  const titleOf = new Map(pages.map(([uuid, title]) => [uuid, title]));
  const related = new Map<string, RelatedPage>();
  for (const m of [...matches].sort((a, b) => b.similarity - a.similarity)) {
    const uuid = pageOf.get(m.id);
    const title = uuid === undefined ? undefined : titleOf.get(uuid);
    if (uuid === undefined || title === undefined || skip.has(uuid) || related.has(uuid)) continue;
    related.set(uuid, { page: { uuid, title }, similarity: Number(m.similarity.toFixed(3)), reason: "related by meaning" });
    if (related.size === RELATED_LIMIT) break;
  }
  return [...related.values()];
}

/**
 * Registers `suggest_links`. `semantic` is the isolate's semantic search (null when off); the
 * `related` leg that uses it is spec section 3.6.
 */
export function registerSuggestLinksTool(
  server: McpServer,
  access: GraphAccess,
  semantic: { store: SemanticStore; bindings: SemanticBindings } | null,
  onSuccess: OnSuccess,
): void {
  const fields = {
    graph: z.string().regex(new RegExp(ALIAS_PATTERN)).describe(GRAPH_PARAM_DESCRIPTION),
    text: z.string().min(1).describe(`The draft markdown, up to ${thousands(TEXT_LIMIT)} characters.`),
    page: z
      .string()
      .min(1)
      .optional()
      .describe("The page being written, by UUID or title; it is never suggested. A title several pages share is refused."),
    exclude: z
      .array(z.string().min(1))
      .optional()
      .describe(`Up to ${EXCLUDE_LIMIT} more pages never to suggest, by UUID or title.`),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(`Most suggestions returned, in draft order (default ${DEFAULT_LIMIT}).`),
    verify: z
      .boolean()
      .optional()
      .describe(
        "Read the suggested pages back with one getBlocks request and drop any deleted, or renamed to a title the span no longer matches, since the index was built (default true).",
      ),
  };
  // With semantic search off, `related` is not in the schema; passthrough keeps a passed one visible so it is refused, not dropped.
  const inputSchema = semantic
    ? z.object({
        ...fields,
        related: z
          .boolean()
          .optional()
          .describe(RELATED_DESCRIPTION),
      })
    : z.object(fields).passthrough();
  server.registerTool(
    "suggest_links",
    {
      description: SUGGEST_LINKS_DESCRIPTION,
      inputSchema,
      annotations: annotationsFor("suggest_links"),
    },
    (args: z.infer<z.ZodObject<typeof fields>> & { related?: unknown }) => {
      const { graph: alias, text, page, exclude = [], limit = DEFAULT_LIMIT, verify = true, related } = args;
      return runTool("suggest_links", alias, () =>
        withCallGraphs(async () => {
          // Input checks run before any KV or sync call.
          if (text.length > TEXT_LIMIT) {
            throw new ToolError(`text: ${thousands(text.length)} characters is over the ${thousands(TEXT_LIMIT)} limit`, "refused");
          }
          if (exclude.length > EXCLUDE_LIMIT) {
            throw new ToolError(`exclude: ${exclude.length} entries is over the ${EXCLUDE_LIMIT} limit`, "refused");
          }
          // related: false is a no-op either way; any other value needs semantic search.
          if (semantic === null && related !== undefined && related !== false) {
            throw new ToolError("related: semantic search is off on this connector", "refused");
          }
          const wantRelated = semantic !== null && related === true;

          const now = Date.now();
          let titles;
          try {
            titles = await loadTitles(access, alias, now);
          } catch (error) {
            if (error instanceof ToolError && error.status === "http-409") {
              throw new ToolError("suggest_links needs the knowledge index, which is unavailable for E2EE graphs", error.status);
            }
            throw error;
          }

          const notes: string[] = [];
          const excluded = new Set<string>();
          // One pass over the index for page and every exclude, and none when the call names neither.
          const refs = page === undefined ? exclude : [page, ...exclude];
          const found = refs.length > 0 ? pageResolver(titles.pages, refs) : [];
          const excludeFound = page === undefined ? found : found.slice(1);
          if (page !== undefined) {
            const uuid = resolveRef(
              found[0],
              page,
              "page",
              notes,
              " (journals and pages tagged private are not in it); nothing was excluded",
            );
            if (uuid !== null) excluded.add(uuid);
          }
          exclude.forEach((ref, i) => {
            const uuid = resolveRef(excludeFound[i], ref, `exclude[${i}]`, [], "");
            if (uuid === null) notes.push(`exclude: no page ‘${ref}’ in the index`);
            else excluded.add(uuid);
          });

          const result = matchLinks(text, titles.pages, { exclude: excluded, limit });
          let suggestions = result.suggestions;
          let graph: Awaited<ReturnType<typeof resolveGraph>> | undefined;
          const resolved = async () => (graph ??= await resolveGraph(access, alias, false));
          let relatedList: RelatedPage[] = [];
          if (wantRelated) {
            // Pages the draft names (suggested, ambiguous, already linked) or the call excludes are not "related".
            const skip = new Set([
              ...excluded,
              ...suggestions.map((s) => s.page.uuid),
              ...result.ambiguous.flatMap((a) => a.candidates.map((c) => c.uuid)),
              ...result.linkedPages,
            ]);
            relatedList = await relatedPages(semantic, (await resolved()).graphId, text, titles.pages, skip);
          }
          const droppedStale: StalePage[] = [];
          let droppedRenamed = 0;
          let keptRenamed = 0;
          if (verify && suggestions.length + relatedList.length > 0) {
            const { graphId, pat } = await resolved();
            const ids = [...suggestions.map((s) => s.page.uuid), ...relatedList.map((r) => r.page.uuid)];
            let found: Awaited<ReturnType<typeof readBack>>;
            try {
              found = await readBack(access, alias, graphId, pat, ids);
            } catch (error) {
              const reason = `verify: getBlocks failed: ${error instanceof Error ? error.message : String(error)}`;
              throw new ToolError(reason, error instanceof ToolError ? error.status : "verify-failed");
            }
            // A page the server lists as missing, or leaves out of blocks, is gone since the index was built.
            const live = (uuid: string) => found.titles.has(uuid) && !found.missing.has(uuid);
            // The page's title now, when it differs from the index's (renamed in the app since the build).
            // A live page read back with no title (null) is taken as unchanged.
            const renamedTo = (page: PageRef) => {
              const current = found.titles.get(page.uuid) ?? null;
              return current !== page.title ? current : null;
            };
            // A link is [[UUID]], which Logseq shows as the page's current title: a title match whose span
            // that title no longer matches would change the draft's words, so it is dropped. An alias match,
            // or a new title the span still matches, links the same page and is kept under its current title.
            const kept: Suggestion[] = [];
            for (const s of suggestions) {
              if (!live(s.page.uuid)) {
                droppedStale.push(s.page);
                continue;
              }
              const current = renamedTo(s.page);
              if (current === null) {
                kept.push(s);
              } else if (s.reason === "title" && !spanMatches(s.span, s.page.uuid, current)) {
                droppedStale.push({ ...s.page, renamed_to: current });
                droppedRenamed++;
              } else {
                // An alias match's reason ends with the page's title (`alias ‘OI’ of <title>`): name the current one.
                const reason = s.reason === "title" ? s.reason : s.reason.slice(0, s.reason.length - s.page.title.length) + current;
                kept.push({ ...s, page: { uuid: s.page.uuid, title: current, renamed_from: s.page.title }, reason });
                keptRenamed++;
              }
            }
            suggestions = kept;
            // Related pages are by meaning, not by name, so a rename keeps them, under the current title.
            for (const r of relatedList) if (!live(r.page.uuid)) droppedStale.push(r.page);
            relatedList = relatedList
              .filter((r) => live(r.page.uuid))
              .map((r) => {
                const current = renamedTo(r.page);
                if (current === null) return r;
                keptRenamed++;
                return { ...r, page: { uuid: r.page.uuid, title: current, renamed_from: r.page.title } };
              });
          }

          const built = new Date(titles.builtAt).toISOString();
          const ago = age(Date.now() - titles.builtAt);
          const count = suggestions.length;
          const summary = [
            `${count} link ${count === 1 ? "suggestion" : "suggestions"} for graph "${alias}" (index built ${built.slice(11, 16)} UTC, ${ago})`,
            `${result.alreadyLinked.length} already linked`,
            `${droppedStale.length} dropped as stale${droppedRenamed > 0 ? ` (${droppedRenamed} renamed)` : ""}`,
            ...(wantRelated ? [`${relatedList.length} related`] : []),
            ...(keptRenamed > 0
              ? [`${keptRenamed} renamed since the index was built, shown by ${keptRenamed === 1 ? "its current title" : "their current titles"}`]
              : []),
            ...(verify ? [] : [`not verified (verify: false): the UUIDs come from the index built ${ago}`]),
            ...notes,
          ].join("; ");
          const body = {
            graph: alias,
            index_built_at: built,
            suggestions,
            ambiguous: result.ambiguous,
            related: relatedList,
            already_linked: result.alreadyLinked,
            dropped_stale: droppedStale,
            skipped_stoplist: result.skippedStoplist,
            truncated: result.truncated,
            linked_text: applyLinks(text, suggestions),
          };
          onSuccess("suggest_links", alias);
          return textResult(`${summary}\n${JSON.stringify(body, null, 2)}`);
        }),
      );
    },
  );
}
