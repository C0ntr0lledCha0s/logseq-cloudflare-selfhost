import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listRawWrites, SEMANTIC_PATH } from "./list-raw-writes.mjs";

const script = join(resolve(dirname(fileURLToPath(import.meta.url))), "list-raw-writes.mjs");

// A cut-down semantic.cljs: the two wrappers as upstream defines them, a handler that deletes a
// page outside them (as delete-node! did before LC-104), and handlers that write only through them.
const SOURCE = `(ns logseq.db-sync.worker.handler.semantic
  (:require [datascript.core :as d]
            [logseq.db :as ldb]
            [logseq.outliner.page :as outliner-page]
            [logseq.outliner.property :as outliner-property]))

;; A comment that names (ldb/transact! conn tx) is not a call.
(defn- authored-write! [conn creator mutate & args]
  (ldb/batch-transact-with-temp-conn!
   conn nil
   (fn [tx-conn tx-data]
     (apply mutate tx-conn args)
     (ldb/transact! tx-conn [{:db/id 1}]))))

(defn- atomic-write! [conn creator dry-run? outliner-op mutate]
  (authored-write! conn creator ldb/batch-transact-with-temp-conn! {:outliner-op outliner-op}
                   (fn [temp-conn _] (mutate temp-conn))))

(defn- delete-node! [conn entity]
  (let [msg "(outliner-page/delete! conn x) in a string is not a call"
        c \\(]
    (outliner-page/delete! conn (:block/uuid entity))))

(defn- set-value! [conn creator uuid v]
  (authored-write! conn creator outliner-property/set-block-property! uuid :p v))

(defn- convert! [conn creator dry-run?]
  (atomic-write! conn creator dry-run? :convert
                 (fn [temp-conn]
                   (outliner-property/remove-block-property! temp-conn 1 :p)
                   (d/transact! temp-conn [[:db/retract 1 :p]]))))

(defn- reorder-helper! [tx-conn uuids]
  (ldb/transact! tx-conn (mapv (fn [u] [:db/add [:block/uuid u] :block/order "a"]) uuids)))

(defn- seed-sorting! [conn id]
  #(d/transact! conn [[:db/add id :logseq.property.table/sorting []]]))
`;

test("lists raw writes outside authored-write! and atomic-write!, naming the handler and line", () => {
  const found = listRawWrites(SOURCE);
  assert.deepEqual(
    found.map(f => [f.handler, f.call, f.conn]),
    [
      ["delete-node!", "outliner-page/delete!", "conn"],
      ["seed-sorting!", "d/transact!", "conn"],
    ],
  );
  const del = found[0];
  assert.equal(SOURCE.split("\n")[del.line - 1].trim().startsWith("(outliner-page/delete! conn"), true, `line ${del.line}`);
});

test("ignores writes inside the wrappers, on their temp connection, and in strings or comments", () => {
  const handlers = listRawWrites(SOURCE).map(f => f.handler);
  for (const h of ["authored-write!", "atomic-write!", "set-value!", "convert!", "reorder-helper!"]) {
    assert.ok(!handlers.includes(h), `${h} should not be listed`);
  }
});

test("matches every outliner namespace and the transact family, and nothing else", () => {
  const src = `(defn- f [conn]
  (outliner-core/delete-blocks! conn [1] {})
  (outliner-property/upsert-property! conn :p {})
  (ldb/batch-transact-with-temp-conn! conn nil (fn [c _] nil))
  (outliner-core/block-with-updated-at {})
  (d/entity @conn 1)
  (ldb/get-page @conn "x"))`;
  assert.deepEqual(
    listRawWrites(src).map(f => f.call),
    ["outliner-core/delete-blocks!", "outliner-property/upsert-property!", "ldb/batch-transact-with-temp-conn!"],
  );
});

test("CLI prints one line per raw write, and exits 2 naming the path when semantic.cljs is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "raw-writes-"));
  try {
    const missing = spawnSync("node", [script, dir], { encoding: "utf8" });
    assert.equal(missing.status, 2, missing.stdout + missing.stderr);
    assert.match(missing.stderr, /handler\/semantic\.cljs/);

    const file = join(dir, SEMANTIC_PATH);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, SOURCE);
    const r = spawnSync("node", [script, dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = r.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 2, r.stdout);
    assert.match(lines[0], /^  - delete-node! \(semantic\.cljs:\d+\): outliner-page\/delete! conn$/);
    assert.match(lines[1], /^  - seed-sorting! \(semantic\.cljs:\d+\): d\/transact! conn$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a helper reached only from inside a wrapper is covered; one reached from outside is listed with its caller", () => {
  const src = `(defn- set-tags! [conn uuid v]
  (outliner-property/set-block-property! conn uuid :block/tags v))

(defn- set-all! [conn uuids v]
  (doseq [u uuids] (set-tags! conn u v)))

(defn- clear! [conn uuid]
  (outliner-property/remove-block-property! conn uuid :p))

(defn- handle-tags [conn creator dry-run? body]
  (atomic-write! conn creator dry-run? :set-tags (fn [temp-conn] (set-all! temp-conn (:uuids body) (:v body))))
  (authored-write! conn creator clear! (:uuid body)))

(defn- handle-reset [conn body]
  (clear! conn (:uuid body)))`;
  assert.deepEqual(
    listRawWrites(src).map(f => [f.handler, f.call, f.via]),
    [["clear!", "outliner-property/remove-block-property!", ["handle-reset"]]],
  );
});
