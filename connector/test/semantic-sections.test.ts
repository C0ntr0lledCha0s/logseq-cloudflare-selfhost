import { describe, expect, it } from "vitest";
import { chunkHash, documentText, sectionVectorId, vectorId } from "../src/semantic/document";
import { CRUMB_CHARS, type Chunk, DOCUMENT_CHARS, SECTION_PAGE_ROWS, type SectionRow, buildSections } from "../src/semantic/sections";

// The section builder (spec 2026-12-03 section 3.1). Example data only.

const TITLE = "zz Page";

function row(uuid: string, breadcrumb: string[], text: string): SectionRow {
  return { uuid, breadcrumb, text };
}

/** Each uuid's chunk ordinals; a correct build gives every uuid exactly one. */
function membership(chunks: Chunk[]): Map<string, number[]> {
  const seen = new Map<string, number[]>();
  for (const c of chunks) for (const m of c.members) seen.set(m, [...(seen.get(m) ?? []), c.ordinal]);
  return seen;
}

function expectEachRowInOneChunk(rows: SectionRow[], chunks: Chunk[]): void {
  const seen = membership(chunks);
  expect([...seen.keys()].sort()).toEqual(rows.map((r) => r.uuid).sort());
  for (const [uuid, ordinals] of seen) expect(ordinals, uuid).toHaveLength(1);
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** A small deterministic PRNG (mulberry32), so a failing generated page can be replayed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A page of `n` rows with random nesting, lengths (a few over the limit) and repeated texts. */
function generatedPage(seed: number, n: number): SectionRow[] {
  const rand = prng(seed);
  const words = ["alpha", "beta", "gamma", "delta", "notes", "meetings", "zz"];
  const rows: SectionRow[] = [];
  for (let i = 0; i < n; i++) {
    const parent = rows.length && rand() < 0.7 ? rows[Math.floor(rand() * rows.length)] : null;
    const roll = rand();
    const length = roll < 0.05 ? 1600 + Math.floor(rand() * 1500) : roll < 0.3 ? 200 + Math.floor(rand() * 600) : 1 + Math.floor(rand() * 60);
    const text = rand() < 0.1 ? words[Math.floor(rand() * words.length)] : `${words[i % words.length]} ${i} `.padEnd(length, "x");
    rows.push(row(`u${String(i).padStart(4, "0")}-${Math.floor(rand() * 1e6)}`, parent ? [...parent.breadcrumb, parent.text] : [], text));
  }
  return rows;
}

function shuffled<T>(items: T[], seed: number): T[] {
  const rand = prng(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

describe("section constants", () => {
  it("are the limits the spec names", () => {
    expect(DOCUMENT_CHARS).toBe(1500);
    expect(CRUMB_CHARS).toBe(120);
    expect(SECTION_PAGE_ROWS).toBe(3000);
  });
});

describe("buildSections", () => {
  it("makes one chunk of a label parent and its children, holding the label once", () => {
    const rows = [
      row("a0", [], "Meetings"),
      row("a1", ["Meetings"], "Decided to ship the zz widget"),
      row("a2", ["Meetings"], "Budget agreed"),
      row("a3", ["Meetings"], "Next review in March"),
    ];
    const chunks = buildSections(TITLE, rows);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe(
      "zz Page\n## Meetings\n- Budget agreed\n- Decided to ship the zz widget\n- Next review in March",
    );
    expect(count(chunks[0].text, "Meetings")).toBe(1);
    expect(chunks[0]).toMatchObject({ ordinal: 0, split: false, cut: false });
    expect([...chunks[0].members].sort()).toEqual(["a0", "a1", "a2", "a3"]);
  });

  it("indents descendants two spaces per breadcrumb level below the top", () => {
    const rows = [
      row("b0", [], "Plan"),
      row("b1", ["Plan"], "Phase one"),
      row("b2", ["Plan", "Phase one"], "Hire"),
      row("b3", ["Plan", "Phase one", "Hire"], "Two engineers"),
    ];
    expect(buildSections(TITLE, rows)[0].text).toBe("zz Page\n## Plan\n- Phase one\n  - Hire\n    - Two engineers");
  });

  it("packs a flat page of leaves into one page-level chunk", () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(`f${i}`, [], `leaf ${i}`));
    const chunks = buildSections(TITLE, rows);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text.split("\n")[0]).toBe(TITLE);
    for (let i = 0; i < 10; i++) expect(chunks[0].text).toContain(`## leaf ${i}`);
    expect([...chunks[0].members].sort()).toEqual(rows.map((r) => r.uuid).sort());
    expect(chunks[0]).toMatchObject({ split: false, cut: false });
  });

  it("starts every chunk with the page title", () => {
    const rows = Array.from({ length: 6 }, (_, i) => row(`t${i}`, [], `${i} `.padEnd(700, "y")));
    const chunks = buildSections(TITLE, rows);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.text.startsWith(`${TITLE}\n`), c.text.slice(0, 20)).toBe(true);
  });

  it("returns no chunks for a page with no rows", () => {
    expect(buildSections(TITLE, [])).toEqual([]);
  });

  it("puts two top-level blocks with identical text, one with children, in one group", () => {
    const rows = [
      row("n2", [], "Notes"),
      row("n1", [], "Notes"),
      row("n3", ["Notes"], "first note"),
      row("n4", ["Notes"], "second note"),
      row("o1", [], "Other"),
    ];
    const chunks = buildSections(TITLE, rows);
    expect(chunks).toHaveLength(1);
    expect(count(chunks[0].text, "## Notes")).toBe(1);
    expect(chunks[0].text).toBe("zz Page\n## Notes\n- first note\n- second note\n## Other");
    expectEachRowInOneChunk(rows, chunks);
  });

  it("keeps a group that fits alone whole, moving it to the next chunk rather than dividing it", () => {
    const rows = [
      row("g0", [], "Alpha"),
      row("g1", ["Alpha"], "a".padEnd(600, "a")),
      row("h0", [], "Beta"),
      row("h1", ["Beta"], "b".padEnd(500, "b")),
      row("h2", ["Beta"], "c".padEnd(500, "c")),
    ];
    const chunks = buildSections(TITLE, rows);
    expect(chunks).toHaveLength(2);
    expect([...chunks[0].members].sort()).toEqual(["g0", "g1"]);
    expect([...chunks[1].members].sort()).toEqual(["h0", "h1", "h2"]);
    expect(chunks.every((c) => !c.split && !c.cut)).toBe(true);
  });

  describe("a group at the limit", () => {
    // "zz P\n## Top\n- a\n- b" is 17 characters plus the two children's texts.
    const page = (a: number, b: number) => [
      row("top", [], "Top"),
      row("c1", ["Top"], "a".repeat(a)),
      row("c2", ["Top"], "b".repeat(b)),
    ];

    it("is one chunk at exactly 1,500 characters", () => {
      const chunks = buildSections("zz P", page(741, 742));
      expect(chunks).toHaveLength(1);
      expect(chunks[0].text).toHaveLength(DOCUMENT_CHARS);
      expect(chunks[0]).toMatchObject({ split: false, cut: false });
    });

    it("splits at the next breadcrumb level at 1,501, each sub-chunk led by 'Page > Top'", () => {
      const rows = page(742, 742);
      const chunks = buildSections("zz P", rows);
      expect(chunks).toHaveLength(2);
      expect(chunks[0].text).toBe(`zz P > Top\n## Top\n## ${"a".repeat(742)}`);
      expect(chunks[1].text).toBe(`zz P > Top\n## ${"b".repeat(742)}`);
      expect(chunks.map((c) => [c.split, c.cut])).toEqual([
        [true, false],
        [true, false],
      ]);
      expect([...chunks[0].members].sort()).toEqual(["c1", "top"]);
      expect(chunks[1].members).toEqual(["c2"]);
    });

    it("cuts each crumb of a sub-chunk's lead line to 120 characters", () => {
      const top = "T".repeat(200);
      const rows = [row("top", [], top), row("c1", [top], "a".repeat(900)), row("c2", [top], "b".repeat(900))];
      const chunks = buildSections("zz P", rows);
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) expect(c.text.split("\n")[0]).toBe(`zz P > ${"T".repeat(CRUMB_CHARS)}…`);
      expectEachRowInOneChunk(rows, chunks);
      // The top block's own text is kept whole once, in its own line, not only as a cut crumb.
      expect(chunks.filter((c) => c.text.includes(`## ${top}`))).toHaveLength(1);
    });
  });

  it("splits recursively, then cuts a single over-long block, flagging each chunk", () => {
    const g1 = "a".repeat(900);
    const g2 = "b".repeat(900);
    const g3 = "c".repeat(2000);
    const rows = [
      row("o1", [], "Other"),
      row("t0", [], "Top"),
      row("m0", ["Top"], "Mid"),
      row("m1", ["Top", "Mid"], g1),
      row("m2", ["Top", "Mid"], g2),
      row("m3", ["Top", "Mid"], g3),
      row("s1", ["Top"], "Small"),
    ];
    const chunks = buildSections("zz P", rows);
    expect(chunks.map((c) => c.text.slice(0, 40))).toEqual([
      "zz P\n## Other",
      `zz P > Top > Mid\n## Mid\n## ${"a".repeat(13)}`,
      `zz P > Top > Mid\n## ${"b".repeat(20)}`,
      `zz P > Top > Mid\n## ${"c".repeat(20)}`,
      "zz P > Top\n## Small\n## Top",
    ]);
    expect(chunks.map((c) => [c.split, c.cut])).toEqual([
      [false, false],
      [true, false],
      [true, false],
      [true, true],
      [true, false],
    ]);
    expect(chunks[3].text).toHaveLength(DOCUMENT_CHARS);
    expect(chunks.map((c) => c.ordinal)).toEqual([0, 1, 2, 3, 4]);
    expect(chunks.map((c) => [...c.members].sort())).toEqual([["o1"], ["m0", "m1"], ["m2"], ["m3"], ["s1", "t0"]]);
  });

  it("cuts a single over-long top-level block to the limit and marks it cut, not split", () => {
    const chunks = buildSections(TITLE, [row("x1", [], "z".repeat(3000))]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe(`${TITLE}\n## ${"z".repeat(DOCUMENT_CHARS - TITLE.length - 4)}`);
    expect(chunks[0]).toMatchObject({ split: false, cut: true, members: ["x1"] });
  });

  it("gives every row of a generated page exactly one chunk, every chunk within the limit, in any input order", () => {
    let split = 0;
    let cut = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const n = 1 + Math.floor(prng(seed * 7919)() * 400);
      const rows = generatedPage(seed, n);
      const chunks = buildSections(TITLE, rows);
      expectEachRowInOneChunk(rows, chunks);
      expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i));
      for (const c of chunks) {
        expect(c.text.length, `seed ${seed} chunk ${c.ordinal}`).toBeLessThanOrEqual(DOCUMENT_CHARS);
        expect(c.text.startsWith(TITLE), `seed ${seed}`).toBe(true);
        expect(c.members.length).toBeGreaterThan(0);
      }
      expect(buildSections(TITLE, shuffled(rows, seed)), `seed ${seed}`).toEqual(chunks);
      expect(buildSections(TITLE, [...rows].reverse()), `seed ${seed}`).toEqual(chunks);
      split += chunks.filter((c) => c.split).length;
      cut += chunks.filter((c) => c.cut).length;
    }
    // The generated pages reach the split and cut rules, not only packing.
    expect(split).toBeGreaterThan(0);
    expect(cut).toBeGreaterThan(0);
  });

  it("gives identical chunks for the same rows in another order", () => {
    const rows = [
      row("a0", [], "Meetings"),
      row("a1", ["Meetings"], "one"),
      row("a2", ["Meetings"], "two"),
      row("b0", [], "Ideas"),
      row("b1", ["Ideas"], "three"),
    ];
    expect(buildSections(TITLE, [...rows].reverse())).toEqual(buildSections(TITLE, rows));
    expect(buildSections(TITLE, [rows[2], rows[4], rows[0], rows[3], rows[1]])).toEqual(buildSections(TITLE, rows));
  });

  it("changes only the chunks whose content moved when one group is edited", () => {
    // Four groups of about 700 characters pack two to a chunk: [A, B] and [C, D].
    const group = (key: string, child: string) => [row(`${key}0`, [], key), row(`${key}1`, [key], child)];
    const base = [...group("A", "a".repeat(690)), ...group("B", "b".repeat(690)), ...group("C", "c".repeat(690)), ...group("D", "d".repeat(690))];
    const before = buildSections(TITLE, base);
    expect(before).toHaveLength(2);

    const editD = base.map((r) => (r.uuid === "D1" ? { ...r, text: "e".repeat(690) } : r));
    const afterD = buildSections(TITLE, editD);
    expect(afterD[0].text).toBe(before[0].text);
    expect(afterD[1].text).not.toBe(before[1].text);

    // Growing A pushes B into the next chunk, so both chunks' content moves.
    const growA = base.map((r) => (r.uuid === "A1" ? { ...r, text: "a".repeat(1000) } : r));
    const afterA = buildSections(TITLE, growA);
    expect(afterA[0].text).not.toBe(before[0].text);
    expect(afterA[1].text).not.toBe(before[1].text);
  });
});

describe("section ids and hashes", () => {
  it("chunkHash is deterministic and differs for different text", async () => {
    expect(await chunkHash("zz Page\n## Top")).toBe(await chunkHash("zz Page\n## Top"));
    expect(await chunkHash("zz Page\n## Top")).not.toBe(await chunkHash("zz Page\n## Tip"));
    expect(await chunkHash("zz")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("sectionVectorId is 32 characters, per ordinal, and apart from the block id", async () => {
    const id = await sectionVectorId("g-test", "p-1", 0);
    expect(id).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await sectionVectorId("g-test", "p-1", 0)).toBe(id);
    expect(await sectionVectorId("g-test", "p-1", 1)).not.toBe(id);
    expect(await sectionVectorId("g-other", "p-1", 0)).not.toBe(id);
    expect(await vectorId("g-test", "p-1")).not.toBe(id);
  });

  it("documentText still cuts crumbs and the whole at the shared constants", () => {
    const long = documentText({ pageTitle: "P", breadcrumb: ["x".repeat(500)], text: "y".repeat(5000) });
    expect(long).toHaveLength(DOCUMENT_CHARS);
    expect(long.startsWith(`P > ${"x".repeat(CRUMB_CHARS)}… > y`)).toBe(true);
  });
});
