#!/usr/bin/env node
// Usage: list-raw-writes.mjs <upstream-checkout>
// Lists every write in the patched semantic handler (deps/db-sync/.../handler/semantic.cljs) that
// can run outside authored-write! and atomic-write!. A write is a call to d/transact!,
// ldb/transact!, ldb/batch-transact…! or any outliner-*/…! function. It is covered when it sits
// inside one of the wrappers, runs on the wrapper's temp connection (tx-conn, temp-conn), or sits
// in a helper whose every caller or reference is itself covered. The rest are listed, each with
// the functions that reach it unwrapped. A guard or stamp added to a wrapper does not reach them,
// so a change to a wrapper should prompt a look at each one (LC-104: delete-node! sat outside
// authored-write! from patch 0011 until PR 39's review).
// It prints one line per write and exits 0; it exits 2 when semantic.cljs is missing.
// scripts/check.sh runs it when .upstream exists and prints the list in its summary.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SEMANTIC_PATH = "deps/db-sync/src/logseq/db_sync/worker/handler/semantic.cljs";
const WRAPPERS = new Set(["authored-write!", "atomic-write!"]);
// The wrappers hand the mutation their temporary connection under these names.
const TEMP_CONNS = new Set(["tx-conn", "temp-conn"]);
const WRITE = /^(?:(?:d|ldb)\/(?:batch-)?transact[\w-]*!|outliner-[\w-]+\/[\w-]+!)$/;
const DEFINES = /^(?:defn-?|defmacro|defmulti|defmethod|def)$/;
const DELIMS = new Set(["(", ")", "[", "]", "{", "}", '"', ";", "\\"]);

// One pass over the source: every top-level definition's name, the writes in it that no wrapper
// or temp connection covers lexically, and every symbol, with whether it sits in covered code.
function scan(source) {
  const defs = new Map(); // name -> {writes: [{line, call, conn}]}
  const refs = []; // {name, from, covered}
  const stack = []; // open forms: {head, covered}
  let line = 1;
  let top = null;
  const readSymbol = i => {
    let j = i;
    while (j < source.length && !/[\s,]/.test(source[j]) && !DELIMS.has(source[j])) j++;
    return [source.slice(i, j), j];
  };
  const skipSpace = i => {
    while (i < source.length && /[\s,]/.test(source[i])) i++;
    return i;
  };
  // The symbol after the head of the form opened at i (a definition's name, a call's first arg).
  const firstArg = i => {
    let [, j] = readSymbol(skipSpace(i + 1));
    return readSymbol(skipSpace(j))[0];
  };
  const inCovered = () => WRAPPERS.has(top) || (stack.length > 0 && stack[stack.length - 1].covered);
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\n") { line++; continue; }
    if (/[\s,]/.test(c)) continue;
    if (c === ";") { while (i + 1 < source.length && source[i + 1] !== "\n") i++; continue; }
    if (c === "\\") { i++; continue; } // a character literal such as \( or \"
    if (c === '"') {
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === "\n") line++;
      }
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      const head = c === "(" ? readSymbol(skipSpace(i + 1))[0] || null : null;
      // A new top-level form names its definition before coverage is judged, so it doesn't
      // inherit the previous definition's (a wrapper's own body is covered).
      if (stack.length === 0) {
        top = DEFINES.test(head) ? firstArg(i) : null;
        if (top && !defs.has(top)) defs.set(top, { writes: [] });
      }
      let covered = inCovered();
      if (c === "(") {
        const arg = firstArg(i);
        if (head && WRITE.test(head) && !covered && !TEMP_CONNS.has(arg) && top) {
          defs.get(top).writes.push({ line, call: head, conn: arg || "" });
        }
        // A call on the temp connection is covered; so is all of a wrapper's form.
        if (WRAPPERS.has(head) || TEMP_CONNS.has(arg)) covered = true;
      }
      stack.push({ head, covered });
      continue;
    }
    if (c === ")" || c === "]" || c === "}") { stack.pop(); continue; }
    const [sym, j] = readSymbol(i);
    if (sym && top) refs.push({ name: sym, from: top, covered: inCovered() });
    i = Math.max(i, j - 1);
  }
  return { defs, refs };
}

// Returns [{line, handler, call, conn, via}] in source order, where via names the functions that
// reach the handler outside a wrapper (empty for a function nothing in the file refers to).
export function listRawWrites(source) {
  const { defs, refs } = scan(source);
  const callers = new Map(); // name -> refs to it from other definitions
  for (const r of refs) {
    if (!defs.has(r.name) || r.name === r.from) continue;
    if (!callers.has(r.name)) callers.set(r.name, []);
    callers.get(r.name).push(r);
  }
  // A definition is covered when something refers to it and every reference is covered, or comes
  // from a covered definition. Grows to a fixed point; recursion with no outside caller stays uncovered.
  const covered = new Set();
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, rs] of callers) {
      if (covered.has(name)) continue;
      if (rs.every(r => r.covered || covered.has(r.from))) {
        covered.add(name);
        changed = true;
      }
    }
  }
  const found = [];
  for (const [name, def] of defs) {
    if (covered.has(name) || WRAPPERS.has(name)) continue;
    const via = [...new Set((callers.get(name) || []).filter(r => !r.covered && !covered.has(r.from)).map(r => r.from))];
    for (const w of def.writes) found.push({ ...w, handler: name, via });
  }
  return found.sort((a, b) => a.line - b.line);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const checkout = process.argv[2] || ".upstream";
  const file = join(checkout, SEMANTIC_PATH);
  if (!existsSync(file)) {
    console.error(`list-raw-writes: ${file} not found (run scripts/fetch-upstream.sh ${checkout})`);
    process.exit(2);
  }
  for (const f of listRawWrites(readFileSync(file, "utf8"))) {
    const via = f.via.length ? ` (reached from ${f.via.join(", ")})` : "";
    console.log(`  - ${f.handler} (semantic.cljs:${f.line}): ${f.call} ${f.conn}`.trimEnd() + via);
  }
}
