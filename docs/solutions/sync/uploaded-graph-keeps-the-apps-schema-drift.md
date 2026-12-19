---
title: A graph uploaded from the app keeps the app's stored schema, where a many attribute can be cardinality one; read it from datoms and repair it on open
area: sync
tags: [schema, cardinality, upload, snapshot, closed-value-property, edit-stamps, convert-values, datoms, check-and-fix-schema]
seen:
  - 2026-11-08 – edit stamp 409 hotfix, patch 0034 amended
  - 2026-11-19 – item 27, the same 409 re-reported as an "orphaned claude choice"; already fixed on main, patch 0041 added
  - 2026-11-22 – item 52, patch 0054: the risk that the new AVET holder read of a node property would miss on an uploaded graph was tested and did not hold (holders via :avet equal the :aevt scan, 3 and 3, on the opened connection and on one whose schema still drifts). Test a new index read on an upload-path graph anyway
promoted_to: ["REVIEW.md", "CLAUDE.md Gotchas"]
---

## Symptom

On a graph first synced from the Logseq app, the first flagged write succeeded and every later one answered `409 edit stamps: the claude choice's UUID (3072a652-18e8-4dcb-bb37-e1aa38c8e3e9) is held by a choice of  (), not by editedBy`. The owner and its ident were empty. The same graph also failed `convert_values` and showed no owner in the graph-health `mismatched-choice-values` check. Graphs created on the server did not show any of this, so the server's own tests passed.

## Cause

The app's upload (`<prepare-upload-temp-sqlite!`) builds a temporary connection with the client's `(d/schema @source-conn)` and re-adds every datom with `{:initial-db? true}`. The built-in property entity for `:block/closed-value-property` carries `[30 :db/cardinality :db.cardinality/one]`, because `built-in-properties` gives it no `:cardinality :many`. The datascript fork treats that datom as a schema entry and overwrites the attribute's cardinality to one. The uploaded rows hold that schema, and the server's `storage/open-conn` restores it (`d/restore-conn` ignores the `db-schema/schema` argument). The app repairs this on every open with `frontend.worker.db.fix/check-and-fix-schema!`. The server never ran it.

The stored datoms were correct. Only reads changed: `(:block/closed-value-property choice)` returned one entity instead of a set, so `(map :db/ident …)` and `first` walked the owner entity's attribute pairs and gave nil.

## Fix

Patch 0034 (amended, no new number, because the repair and the stamp ship together):

- `storage/repair-schema!` compares the built-in attributes' schema with `db-schema/schema` in memory and transacts one logged tx only when they differ. It is called by the semantic and sync `ensure-conn!`, not by `open-conn`, so the read-only node scripts never write. It was meant to be skipped while a snapshot upload is importing, but the upload's reset clears that flag in the same request that sets it (patch 0066 removed the dead check), so an open between the upload's requests can meet a partly imported graph; there the transact fails, and the repair catches it, logs `schema repair skipped`, and the open answers as it did before. The first open after the upload finishes repairs. `open-between-upload-requests-succeeds-and-writes-nothing-test` drives the real two-request upload (before the catch, that open threw `No protocol method INode.node-conj defined for type null`). It costs no D1 rows.
- `choice-owners` reads a choice's owners from `:eavt` datoms. `stamp-choice-conflict`, `convert_values`' `choice?` and the health check's `value-property` use it, so they are right before the first open repairs the schema.

## How to catch it next time

- Test on a graph built through the upload path (conn created with the client's full schema, then `storage/open-conn`), as well as a server-created one. The shared fixture `logseq.db-sync.test-uploaded-graph` (patch 0065, LC-89) builds one: `uploaded-graph` imports the app's upload rows through the real handler, `with-uploaded` opens it (and, with `:stale? true`, runs again on a conn whose schema still drifts), and `stale-schema!` puts named attributes back at cardinality one. A graph made by the server's own `create-conn` has the right schema and hides this.
- Don't read a many attribute through an entity set when a datoms read gives the same answer. Reverse reads (`:block/_closed-value-property`) always return a set and are safe.
- Check `(:schema @conn)` for the attribute when a many attribute misbehaves on one graph only.
- Data effect: before this fix, `convert_values` on an uploaded graph could delete the property's own choice and answer 500 (the choice was not recognised as the property's own). The owner may want to check past `convert_values` calls on uploaded graphs in the audit log.
- The repair runs on the first request after deploy. The datom reads cover stamps whether or not the repair has run.
- Follow-up from review, resolved by patch 0064 (LC-131): `repair-schema!` kept its own copy of the snapshot-upload meta key (`:snapshot-uploading?`), so a rename in the sync handler would have dropped that check silently. Both now use `storage/snapshot-uploading-meta-key`. The upload's own reset (`reset-import!`) deletes `sync_meta`, so the flag the reset request sets is gone before the import runs; the catch, not the flag, is what keeps an open between the upload's requests from failing. Patch 0066 removed the check from `repair-schema!` as dead code. `an-open-at-any-point-of-an-upload-answers-test` drives the real upload split at six points: while rows are missing the repair fails, is skipped and writes nothing; once every row is in but the finishing request hasn't come, it repairs early (the same tx the first open after the upload writes). When a guard keys on state set elsewhere, test it by driving the real handler that sets the state (as the upload test now does), and reference the one constant instead of copying it.
- Second sighting (item 27): the 409 was filed as an orphaned or nameless choice and the issue guessed the wrong cause. The empty `choice of  ()` text comes only from a truthy owner with no title and no ident, which is what the cardinality-one entity read gives. A real ownerless choice prints `held by a block`. Read the exact message against the code branch that prints it before accepting a reported cause, then reproduce on a graph built through the upload path with a stale-schema conn. The stored data was never damaged, because the old precheck refused before it wrote.
