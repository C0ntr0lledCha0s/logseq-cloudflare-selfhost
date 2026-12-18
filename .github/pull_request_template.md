<!--
Title: `type(scope): what changed` (scopes: api, sync, connector, semantic, deploy, infra).
Lane runs fill this from their closeout. Delete sections that don't apply, and say "None" where a section applies but nothing changed.
UK/NZ English, plain sentences. No secrets, graph names or page UUIDs: use sync.example.com and mcp.example.com.
-->

## Summary

<!-- What changes and why, in a few sentences. Link the issue (LC-N) or the PR this replaces. -->

## Cause / design

<!-- Bug: the root cause, with evidence. Feature: the chosen approach and why, linking the spec and plan in docs/superpowers/. -->

## Changes

<!-- By patch, file or stage. For patches/: which handler or route, and whether the fix belongs upstream. -->

## Tests

<!-- Each new or changed test, with the failure it gave without the fix, quoted. Tests run the real handler, outliner or SQL, not stubs. -->

## Cost on the Free plan

<!-- For changes to D1, KV, Vectorize, Workers AI, crons or tool responses: rows read and written per request and per cron run, neurons, stored dimensions, CPU. Otherwise "None". -->

## Contract with Claude

<!-- Tool descriptions, connector_help, tools-manifest.json, README §11.8 changed? Otherwise "None". -->

## Logseq skill note

<!-- What the owner's own Logseq skill needs to change, or "None". -->

## Review

<!-- Lane PRs: lenses, rounds, findings closed and refuted, and open findings for the owner's call. Proposed backlog items (proposed, not added). -->

## Verification

<!-- Only checks run on the commit named here. -->
Checks ran on `<sha>`:

- [ ] `scripts/check.sh` (add `--upstream` when `patches/` changed)
- Skipped by `check.sh`, and why:

Not verified:

## Live verification

<!-- Steps for the owner after merge deploys (merging to main deploys). -->
