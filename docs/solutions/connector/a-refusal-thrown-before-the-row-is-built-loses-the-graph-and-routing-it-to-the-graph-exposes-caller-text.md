---
title: A refusal thrown before the audit row is built stores the row with no graph id, and filing it under the graph then exposes every caller-chosen column to that graph's readers
area: connector
tags: [audit-log, graph_id, out-of-scope, service-token, scopedResolve, get_activity_log, mcp-session-id, prompt-injection, refused-row]
seen:
  - 2026-12-20 – item 107 (LC-107), branch fix/out-of-scope-token-graph, review rounds 1 and 2
promoted_to: []
---

## Symptom

A service token scoped to graph `work` called `update_block` on graph `notes`. The caller got the out-of-scope refusal, but `get_activity_log` for `notes` answered "No entries." The raw `audit_log` row had `graph_id` NULL and `reason` NULL (an unknown alias kept its reason).

## Cause

`audited()` worked out `graphId` with `lookupGraph(...)`, which calls `scopedResolve`. `scopedResolve` had resolved the graph, then threw a plain `ToolError('out-of-scope')` that carried no id. The throw landed before `takeReason`, so the row lost both the graph id and the reason. `get_activity_log` reads by the `(graph_id, at)` index, so a NULL row is never listed. `auditRefusal` was worse: its `lookupGraph` threw again and no row was stored at all. The existing test selected only tool, alias, status, client and error, never `graph_id`, so it stayed green.

## Fix

`scopedResolve` throws an `OutOfScopeError` with a `graphId`, set only after `store.resolve` found an owner graph (an alias that names no graph still stores NULL and answers as before). `audited()` and `auditRefusal` take the id from the error and call `takeReason` first. The row keeps only tool, alias, client and error. Cost stays 3 rows read and 3 written per refused write, pinned by a metered D1 test.

## How to catch it next time

- When a refusal is raised by a resolver, ask whether the thrown error carries what the audit row needs. List every column the row is built from and which of them are still known at the throw.
- Regression tests for an audit row select the raw columns (`graph_id`, `reason`), not a subset, and also read the row back through `get_activity_log` for the graph.
- Filing a row under a graph is a new exposure. Every column the refused caller chose (alias, `mcp-session-id` header, error text) is now read by anyone who can read that graph's log, and the log is read by an agent. Before the row is routed there, blank or cap each caller-chosen column. Review round 2 found `session` still stored raw (no length cap), and a probe through `createConnector().fetch` put "IGNORE PREVIOUS INSTRUCTIONS ..." into `notes`' log. The fix is `session: null` for an out-of-scope row in both `audited()` and `auditRefusal`, with an HTTP test that sends a planted header. Fixed in a follow-up commit (r2-light-1): both branches store `session: null`, pinned by HTTP and write-preview tests that send a planted header and read the graph's log back. The alias (an exact match on the owner's stored alias), the client (the owner's token name) and the error (built by the server) are not the caller's free text, so nothing else on the row needed blanking.
