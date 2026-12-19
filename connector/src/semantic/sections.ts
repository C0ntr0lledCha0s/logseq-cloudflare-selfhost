// Sections: what the semantic index embeds (spec 2026-12-03-section-level-semantic-embeddings-design,
// section 3.1). A page's stored rows become chunks of at most DOCUMENT_CHARS characters: a top-level
// block and its subtree form a group, groups pack greedily, and a group too long for one chunk splits
// at its next breadcrumb level. Each block is a member of exactly one chunk.
//
// No runtime imports and erasable TypeScript only: scripts/measure-sections.mjs loads this file
// with Node's type stripping, which can't resolve the connector's extensionless imports.

/** Characters embedded per document: stays under the model's 512 tokens. */
export const DOCUMENT_CHARS = 1500;
/** Characters kept of each crumb (an ancestor's text) before it is cut with an ellipsis. */
export const CRUMB_CHARS = 120;
/** Pages with more indexed blocks than this are not sectioned: bounds one page's read and hashing in a run. */
export const SECTION_PAGE_ROWS = 3000;

/** One stored block of a page: its ancestors' texts (outermost first) and its own text. */
export interface SectionRow {
  uuid: string;
  breadcrumb: string[];
  text: string;
}

/**
 * One section of a page. `members` are the blocks whose own line it holds. `split` marks a chunk
 * from a group too long for one chunk; `cut` marks a chunk truncated to DOCUMENT_CHARS because a
 * single block's line was over the limit.
 */
export interface Chunk {
  ordinal: number;
  text: string;
  members: string[];
  split: boolean;
  cut: boolean;
}

/** An ancestor's text as a crumb: cut to CRUMB_CHARS with an ellipsis. */
export function cutCrumb(crumb: string): string {
  return crumb.length > CRUMB_CHARS ? `${crumb.slice(0, CRUMB_CHARS)}…` : crumb;
}

interface Group {
  key: string;
  /** The header line and the descendants' lines, in order. */
  lines: string[];
  /** The rows whose own line is the header (several when top-level texts are identical). */
  tops: SectionRow[];
  /** The rows below the header. */
  below: SectionRow[];
}

interface Draft {
  lines: string[];
  /** The length of `lines` joined by newlines. */
  chars: number;
  members: string[];
  split: boolean;
  cut: boolean;
}

const SEP = "\u0000";

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Groups rows at breadcrumb `level`: the key is the ancestor at that level, or the row's own text
 * for a row with no ancestor there (the group's top). Groups come in key order; within a group,
 * lines come by joined breadcrumb and text, then uuid. This is not reading order: the feed carries
 * no sibling order.
 */
function groupsAt(rows: SectionRow[], level: number): Group[] {
  const byKey = new Map<string, SectionRow[]>();
  for (const r of rows) {
    const key = r.breadcrumb.length > level ? r.breadcrumb[level] : r.text;
    const list = byKey.get(key);
    if (list) list.push(r);
    else byKey.set(key, [r]);
  }
  return [...byKey.keys()].sort(compare).map((key) => {
    const members = byKey.get(key) ?? [];
    const tops = members.filter((r) => r.breadcrumb.length <= level).sort((a, b) => compare(a.uuid, b.uuid));
    const below = members
      .filter((r) => r.breadcrumb.length > level)
      .map((r) => ({ r, path: [...r.breadcrumb, r.text].join(SEP) }))
      .sort((a, b) => compare(a.path, b.path) || compare(a.r.uuid, b.r.uuid))
      .map(({ r }) => r);
    const lines = [`## ${key}`, ...below.map((r) => `${"  ".repeat(r.breadcrumb.length - level - 1)}- ${r.text}`)];
    return { key, lines, tops, below };
  });
}

function length(lines: string[]): number {
  return lines.reduce((n, l) => n + l.length, 0) + Math.max(0, lines.length - 1);
}

/**
 * Packs `rows` (all under the crumbs `prefix`) into drafts led by `head`. A group that doesn't fit
 * alone splits at the next level, with its key appended to the crumbs; a group with nothing below
 * its header is cut.
 */
function pack(pageTitle: string, rows: SectionRow[], level: number, prefix: string[]): Draft[] {
  const head = level === 0 ? pageTitle : [pageTitle, ...prefix.map(cutCrumb)].join(" > ");
  const split = level > 0;
  const drafts: Draft[] = [];
  let current: Draft | null = null;
  for (const group of groupsAt(rows, level)) {
    const members = [...group.tops, ...group.below].map((r) => r.uuid);
    const chars = length(group.lines);
    if (current && current.chars + 1 + chars <= DOCUMENT_CHARS) {
      current.lines.push(...group.lines);
      current.chars += 1 + chars;
      current.members.push(...members);
      continue;
    }
    if (current) drafts.push(current);
    current = null;
    if (head.length + 1 + chars <= DOCUMENT_CHARS) {
      current = { lines: [head, ...group.lines], chars: head.length + 1 + chars, members, split, cut: false };
    } else if (group.below.length > 0) {
      // Every row of the group goes down a level: the tops become a group of their own text there,
      // so their line is kept whole once and their crumb is never a member.
      drafts.push(...pack(pageTitle, [...group.tops, ...group.below], level + 1, [...prefix, group.key]));
    } else {
      drafts.push({ lines: [head, ...group.lines], chars: head.length + 1 + chars, members, split, cut: true });
    }
  }
  if (current) drafts.push(current);
  return drafts;
}

/** The chunks of one page, numbered from 0. The same rows in any order give the same chunks. */
export function buildSections(pageTitle: string, rows: SectionRow[]): Chunk[] {
  return pack(pageTitle, rows, 0, []).map((d, ordinal) => ({
    ordinal,
    text: d.lines.join("\n").slice(0, DOCUMENT_CHARS),
    members: d.members,
    split: d.split,
    cut: d.cut,
  }));
}
