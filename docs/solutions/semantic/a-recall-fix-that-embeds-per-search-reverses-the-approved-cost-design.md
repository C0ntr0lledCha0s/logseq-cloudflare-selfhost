---
title: A section hit mapped back to one block by word overlap lost recall; the fix re-embedded members on every search, a cost the owner had not approved
area: semantic
tags: [sections, pickMember, recall, eval, neurons, workers-ai, approved-decision, uncounted-budget]
seen:
  - 2026-12-18 – section-level semantic embeddings (stage 3 s-stage-3-1, review r1-light-2)
promoted_to: []
---

## Symptom

Stage 3 of the section-embeddings build ended with `semantic-eval.test.ts` red: hybrid recall@5 and MRR fell from 1.00 and 0.85 to 0.58, and "What did we decide about pricing?" returned no expected block. Commit fa747c4 shipped that way and said so. Commit 10d0765 turned the eval green by embedding the member blocks of the nearest sections inside every `semantic_search` (up to 50 blocks, 20,000 characters, about 9 neurons against about 0.2 for the query alone). Review then found the cost uncounted by `embeds_today` and `DAILY_EMBED_CHUNKS`, and found it reversed the owner's approved answer to spec 11.1 (pickMember alone).

## Cause

Several topics pack into one section, and `pickMember` falls back to the longest member when the question shares no literal word with any member, so the hit lands on the wrong block. Word overlap cannot stand in for similarity when a section holds unrelated topics. The cheapest repair that restores recall (member similarity at query time) moves cost from the cron, which has a daily budget, to the request path, which has none. The spec had named this option and left it to the owner.

## Fix

Open at the end of the lane: the owner decides between keeping the per-search member embedding (and then counting or capping it, and sizing `DAILY_EMBED_CHUNKS` with it) and reverting to pickMember with a different recall fix. Reverting alone turns the eval red (recall 0.58). Meanwhile the cost is written in `config.ts`, README 11.11 and the spec (5.3, 11.1, 11.7).

## How to catch it next time

- Run the eval on the first stage that changes what a hit means, not at the end; a red eval is a design finding, and weakening the floor is never the answer.
- When a design leaves a question to the owner ("pickMember, or re-embed per query"), a fix that picks the other option stops and asks, even if it is the only green path.
- After any fix to a ranking or recall regression, redo the per-request arithmetic (neurons, rows read, subrequests) and check each cost has a counter. A cost on a request path with no counter is invisible to the daily budget.
- Spec 5.2's query-path row said "neurons unchanged"; a table like that needs revisiting whenever the query path gains a call.
