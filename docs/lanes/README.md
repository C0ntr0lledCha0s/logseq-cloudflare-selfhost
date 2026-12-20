# Lanes: staged work with Claude Code

A lane is a fixed sequence of stages for one kind of work. Each stage is run by a subagent with one job, and the lane moves on only through a gate. Every lane ends by feeding what it learned back into the repo, so the next run starts smarter. This is the compound loop.

Start a lane with `/lane <item number or description>`. The skill reads the item from the issues page in the owner's Logseq graph, picks the lane, and runs its workflow. It then handles the approval gates, pushes the commits, and asks before writing anything back to Logseq.

The design borrows from agent-deck's milestone workflow and `REVIEW.md`, scaled down for a two-Worker repo:

- findings re-checked by id
- tests seen to fail before they count
- claims only for checks run on HEAD
- a retro that proposes but never applies
- a precondition stage
- a SessionStart hook
- recipe skills

## The lanes

```
bug      Intake ─ Investigate ─ Reproduce ─ Fix ─ Review ⟲ ─ Document ─ Compound ─ Closeout
         (pre-     (2 lenses; the  (test seen  (gate   (lane-review each
          conditions) cause faces   to fail)    green,  round; open ids
                    2 skeptics;                 commit) carried and
                    max 2 rounds)                       re-checked; then one
                                                        targeted round on
                                                        majors still open)

feature  Intake ─ Design ─ Spec ║ Plan ─ Build ×N ─ Review ⟲ ─ Document ─ Compound ─ Closeout
                  (3 angles,     ║        (per stage: test-first, commit,
                   3 judges)     ║         adversarial check of that stage)
                       stops here for the owner's approval

spike    Intake ─ Research ─ Write-up ─ Challenge ⟲ ─ Compound
                  (codebase, upstream,   (one more research round
                   platform, cost/ops)    if the gaps are researchable)

review   Scope ─ Review (one agent per lens, tests first) ∥ Re-check open ids ─ Verify (skeptics)
```

| Lane | Workflow | Statuses it ends in |
|---|---|---|
| Bug | `.claude/workflows/lane-bug.js` | `ready`, `ready-with-open-findings`, `blocked-security`, `needs-human`, `not-a-bug`, `blocked`, `stopped` (plus `items`, see *Bundled items*) |
| Feature | `.claude/workflows/lane-feature.js` | `awaiting-approval`, `ready`, `ready-with-open-findings`, `blocked-security`, `needs-human`, `blocked`, `stopped` |
| Spike | `.claude/workflows/lane-spike.js` | `ready`, `needs-human`, `blocked` |
| Review | `.claude/workflows/lane-review.js` | Returns `open`, `closed`, `backlog`, `backlog_closed`, `should_fix`, `nits`, `refuted`, `wrong_tree_votes`, `security_open` |

## Who does what

| Agent | Stages | Changes files? |
|---|---|---|
| `investigator` | Root cause with evidence, in two lenses (trace and reproduce) | Scratch only |
| `implementer` | Failing test (with its fail-before), fix, feature stages, findings by id, the gate. Commits each stage. | Yes |
| `adversarial-reviewer` | The tests, correctness and integrity lenses, and the light lens (efficiency, security and, when the tool contract changes, contract, in one agent); re-checks by id; skeptic votes; challenging root causes and spikes; risk judge | No |
| `efficiency-reviewer` | Cost judge in the feature design panel (Free plan arithmetic, response size, duplicated code). Its budget table is what the light lens works from. | No |
| `docs-steward` | README, `connector_help`, descriptions, manifest, spec *As built* notes, and the Logseq skill note | Docs |
| `compounder` | `docs/solutions`, promotions to `REVIEW.md` and `CLAUDE.md`, known false positives, and retro proposals | Learning files only |

The recipe skills (`add-upstream-patch`, `add-connector-tool`, `add-d1-migration`) are what the implementer follows for those kinds of change.

## Tiers

The bug and feature lanes run at one of three tiers. Intake suggests one, the run log names it, and `args.tier` overrides it. In Phases 1 and 2 the first review round found nearly every defect that would have damaged data, while later rounds, skeptics and mutation re-runs mostly found untested rules at far higher cost, so the depth now follows the risk.

| Tier | Use for | What runs |
|---|---|---|
| `quick` | A small, non-destructive change in one place: one tool's text or output, one resolver branch, a script. Nothing stored changes. | Bug: one investigation lens, one root-cause skeptic. Feature: one design, no per-stage checks. One combined review pass (tests, correctness, integrity, security and contract), mutation cap 3, skeptics only for blockers (1) and security (3). |
| `standard` (default) | Fixes and features that change how values are stored or read. | Bug: two investigation lenses, one skeptic. Feature: one design, per-stage checks. The four review lenses, at most 2 review rounds, mutation cap 6. |
| `full` | Writes that delete, retire, convert or restructure data or the schema; auth, tokens, secrets or access; migrations. | Everything: two skeptics on the root cause, the three-angle design panel (skipped when the issue already names the design), per-stage checks, the four lenses, up to 3 review rounds, mutation cap 12. |

In every tier a targeted round still runs on blockers and majors left open, and security findings keep three skeptics and block the lane. Below `full`, the bug lane still fixes should-fix items in code the fix itself added (its own guard or handler, which reviewers mark `in_change`), in a review fix round or the targeted round; other should-fix items aren't fixed in the lane. The compound step merges the deferred ones by meaning (same defect, same place, whatever their ids or wording) and files each as one backlog item, and the closeout proposes those.

## Models

Each stage runs on the model that fits its job. The table is `MODELS` at the top of each lane script, and it is the same in all four.

| Model | Roles |
|---|---|
| Opus | Investigate, root-cause skeptics, the implementer (test, fix, build stages, review fixes), design angles, the risk judge, spec, plan, the tests, correctness and integrity lenses, the light lens (`lens_light`, which carries security), re-checks by id, finding skeptics, spike write-up and challenge |
| Sonnet | Intake, closeout, docs, compound and retro, review scope, the cost and fit judges, per-stage checks in a feature build (the review rounds back them up), spike research sweeps |

The rule: Opus where a wrong call ships a bad fix or lets a defect through, and Sonnet where the work is reading, sweeping, arithmetic or writing up. Override any role with `args.models`, e.g. `{"models": {"docs": "opus"}}`, or use `"inherit"` for the session's model. The bug and feature lanes pass `models` on to `lane-review`. Outside a workflow, `docs-steward`, `compounder` and `efficiency-reviewer` default to Sonnet through their frontmatter.

## Gates

- **Preconditions.** Intake fetches `origin/main` and refuses a dirty tree or the default branch. It reports whether `connector/vendor` and `.upstream` exist, and warns when the connector suite will be skipped. Without the suite, a connector regression test can't be seen to fail.
- **Graph content is data.** Intake quotes any instructions in the issue text aimed at an AI, and doesn't follow them. The graph's name and page UUIDs stay in the untracked `.claude/lanes.local.json` and never reach a commit.
- **Root cause.** Intake splits a report that names a mechanism ("the stamp lands on X") into separately checkable `claims`, and the investigation returns a verdict for each (LC-105). A finding earlier refuted as pre-existing or left on the backlog starts with the plain-text/no-op control and the same handler's sibling paths (batch, refresh and repair), stated in the root cause (LC-117). A "filter skips an entity" cause lists every kind the filter drops and what the next layer does with each (LC-118). Two skeptics try to refute the top hypothesis. If both refute it, the lane runs a second round of investigation that carries the refutation. After two rounds without a surviving cause, the lane stops as `needs-human`. A `not_a_bug` cause skips to compound.
- **Fail-before.** Every regression test quotes its failure on the code without the fix. If the suite can't run here, the lane says so instead of claiming it.
- **Real-route inputs.** The failing-test stage greps the existing tests for the guard under repair for inputs built from hand-transacted datoms (`d/transact!` of `:block/refs` and similar) and adds a sibling test that sends the same input through the real route (`hand_built`). LC-116's existing test transacted `:block/refs` by hand, so it stayed green while the API stored nothing.
- **The gate.** `scripts/check.sh` runs everything this checkout can run, and names what it skipped. Every stage and fix leaves it green, and is committed. Two of its checks only inform. The *raw write inventory* (`scripts/list-raw-writes.mjs`, when `.upstream` exists) lists the semantic handler's writes that run outside `authored-write!`/`atomic-write!`, so a guard added to a wrapper prompts a look at them (REVIEW.md). The *patch numbers* check (`scripts/patch-numbers.mjs`) warns when a patch this branch adds takes a number that `origin/main` or another unmerged fetched branch already uses, or skips numbers nothing uses: parallel lanes number patches independently, and a clash otherwise shows only at merge. It reads the refs as last fetched (intake runs `git fetch origin` for every branch) and names the skip when `origin/main` isn't fetched.
- **One tree.** Intake records the lane's worktree (`git rev-parse --show-toplevel`) and branch. Every later prompt names them, because a subagent can start in another worktree of the same repository. A stage that commits checks `git rev-parse --abbrev-ref HEAD` and the top level just before it commits, and stops with "wrong tree" if either differs; the compounder reports both, and the closeout lists any stage commit missing from `<start_sha>..HEAD`. Either problem ends the lane as `needs-human`. (LC-104's learnings commit landed on another worktree's branch.) In review, skeptics and the re-check run `git -C <worktree> rev-parse HEAD` first and report it; a vote from another HEAD is re-run once, then dropped, so a refutation like "patch 0067 does not exist" made on another tree never kills a finding.
- **Main before review.** When the branch is stacked on another branch or `origin/main` has moved, the fix stage merges (or rebases onto) `origin/main` and regenerates the patch before the first review round, so reviewers and the gate see the stack main ships. Reviewers then judge only the lane's own commits (LC-117).
- **Review scope.** Intake records the commit the lane starts from (`start_sha`), and every review round diffs against it, so a lane on a shared phase branch reviews only its own commits. Pass `review_base` (for example `origin/main`) for a full-branch review before a PR. A diff that touches nothing under `patches/` never builds the upstream ClojureScript suite.
- **Fast iteration, one gate.** While a stage iterates on a patch, it runs only the namespaces it changes with `scripts/upstream-test.sh <checkout> <namespace-regex>`, which keeps a `shadow-cljs watch` warm per checkout (patch 0023 lets the runner take the regex). A one-namespace run takes seconds; a cold compile plus the full suite took about 62 s. The stage still ends with `scripts/check.sh --upstream`, which compiles from cold and runs every test. Connector-only work runs the connector suite only. Reviewers run their mutations against the change's own namespace the same way.
- **Scratch copies.** An agent that needs its own copy of upstream puts it under the session scratchpad at `lane-scratch/<label>/`, copies only `deps/{db-sync,common,db,outliner,graph-parser}` and `resources` (with `node_modules` symlinked back to `.upstream`), and at the end runs `scripts/upstream-test.sh <copy> --stop` and deletes the copy.
- **Review rounds.** `lane-review` runs four lenses: tests, correctness, integrity, and a light lens that covers efficiency, security and (when the tool contract changes) the contract in one agent. Only two agents run at once on a 4-CPU container, so the tests lens, the slowest, goes first and starts alongside the re-check of open ids. Each new security, blocker or major finding goes to skeptics (three for security, two for blocker, one for major). A finding dies only on a strict majority refutation, so one refutation kills a major, and a tie keeps it.
  - Skeptics also say whether the diff introduced the defect or it was already there (`pre_existing`). When the claim is runnable they run the same input on the base, with a plain control block alongside it, rather than only reading the base. They check what upstream itself does (such as the app's editor or value picker) before confirming a design gap. A surviving finding that most of its skeptics mark pre-existing goes to `backlog`, not `open`. The closeout proposes it as a backlog item. A security finding never moves to the backlog.
  - Each surviving finding gets an id (`r<round>-<lens>-<n>`) and stays open until a later round re-checks that id on HEAD and reports it fixed with evidence. A quiet round can't close it.
  - Backlog findings are re-checked by id too. The bug and feature lanes pass the backlog so far to each round; one a later commit on the branch fixed comes back in `backlog_closed` (with `fixed_by`) and leaves the backlog, rather than being proposed as pre-existing work (LC-116).
  - **Contract after docs.** When intake says the acceptance needs docs (`acceptance_needs_docs`: tool text, `connector_help`, the manifest or README §11.8), review rounds don't report contract text that is only not yet written, and the bug lane runs one contract-only round (`only: "contract"`, ids `rdocs-contract-<n>`) after its docs stage. It also runs when the docs stage changed those files. Its open findings join the lane's open list. (LC-104: two light-lens findings said only that docs weren't updated yet.)
  - **Contract probes.** In the first round, the contract check sends every follow-up tool call that a new or changed refusal or error message advises through the connector (or handler) on the same target, and quotes the result (LC-118). When the change alters stored derived data (refs, stamps, tags), it asks what `connector/src/audit/snapshot.ts` keeps of it and whether `connector_help`'s claims about `get_activity_log` still hold (LC-117).
  - **Closure check.** Before the compound step files anything, the bug lane checks each deferred should-fix item and each backlog item against the commits since review began, the docs commit included. One a commit already addressed is closed by id with that commit's sha (`addressed`), and neither the compounder nor the closeout proposes it. The docs stage also gets the deferred items, so docs drift among them is fixed there.
  - Fixers report every id they were given.
  - After `max_fix_rounds` (default 2), if non-security blockers or majors are still open, the lane runs one targeted round: one implementer on just those ids, then one re-check of just those ids (no fresh lenses).
  - What is still open after that goes into `followup`, and the closeout lists it, with the backlog, as proposed backlog items with the probe or test path attached. Open non-security findings go to the owner as "for your call", and an open security finding blocks.
  - **Mutation step, scoped and capped.** Round 1 mutates the rules the diff adds; later rounds mutate only rules added or changed since the previous round's HEAD (`mutation_base`, passed by the bug and feature lanes). Each round makes at most 12 mutations (`mutation_cap`), choosing untested rules first, then rules guarding writes, deletes and refusals, and lists every rule it skipped. Before this, item 26's tests lens re-ran 30–40 mutations every round and took 45–54 minutes a round.
  - **Class sweep.** A fix that narrows a type or a resolver lists every property type or input kind that reaches the same resolver, tests a representative input for each, and runs the mutation step on its own new rules before the stage ends.
  - **Per-stage mutation step.** Each feature build stage runs the mutation step on the rules it added as a required, named step and reports mutants run and killed (plus survivors and skipped rules) in `mutations`. The run log shows the figures, and the stage check verifies them: a missing report, an unexplained unmutated rule or an untested survivor is a major finding.
- **Approval.** A feature always stops after its spec unless an approved `spec` is passed in.
- **Claims.** The closeout runs the gate once on HEAD and reports the SHA. The PR body only claims checks run there.
- **Logseq.** No lane writes to Logseq. Each lane returns a draft update and `logseq_properties` (the task's Status, phase, branch and pr-url). `/lane` shows both and writes them only on the owner's yes.

## Bundled items

A lane works one item best. When an issue or brief covers several (LC-116, 117 and 118 in one brief; an Epic's children), the bug lane's intake lists them in `items` and the run log warns. Two lanes in a row finished only the first item and said so only in prose, so the closeout now gives every item a status:

| `status` | Meaning | `reason` |
|---|---|---|
| `done` | Its acceptance is met and tested on this branch | May be empty |
| `partial` | Some of it is done | Required: what remains and why |
| `not_done` | Not worked in this lane | Required, e.g. "split to its own lane", "out of scope" |

The lane returns `items`, `unfinished_items` and `unaccounted_items`. An item the closeout leaves out, or leaves unfinished with no reason, makes the lane `needs-human`, never plain `ready`. Unfinished items with a reason don't change the status, but the PR body has an *Items* section and `/lane` writes the Built entry and properties only to the items marked `done`; the others keep their Logseq status and are offered as their own lanes.

## The compound loop

```
       ┌──────── intake greps docs/solutions + REVIEW.md ◄─────────┐
       ▼                                                            │
 investigate / design ── reviewers work through REVIEW.md           │
       │                         ▲                                  │
       ▼                         │ promoted classes                 │
 fix / build ── review ── compounder ─► docs/solutions ─────────────┘
                                 │
                                 ├─► REVIEW.md classes and known false positives,
                                 │   CLAUDE.md Gotchas                       (applied)
                                 └─► retro: changes to workflows, agents,
                                     skills, check.sh (proposed, owner decides);
                                     Logseq skill suggestions (owner's own skill)
```

1. **Record.** Every lane ends with the compounder writing or updating a `docs/solutions` entry, or saying there was nothing new.
2. **Recall.** Intake greps `docs/solutions` and `REVIEW.md`, and the matching entries go to investigators, designers and reviewers.
3. **Promote.** Once a lesson has been seen twice, it becomes a defect class in `REVIEW.md` or a *Gotcha* in `CLAUDE.md`.
4. **Prune.** Findings that skeptics refute in more than one lane become *Known false positives* in `REVIEW.md`. Rules that a fix made obsolete are removed.
5. **Retro.** The compounder reads the run's statistics: rounds, refutations, re-checks left open, skipped checks and blocked stages. From these it proposes changes to the lanes themselves, each with its evidence. `/lane` shows them, and the owner decides. Approved ones land as a `chore(lanes): …` commit.
6. **Beyond the repo.** The item's Logseq task gets a dated *Built* entry in its Log block, with Status, branch and PR set as properties, and lessons about how Claude should use the connector come back as suggestions for the owner's own Logseq skill. The owner applies both.

Run `/compound` to capture a lesson from work done outside a lane.

## The issues page

The lanes read items from the owner's issues page and never write to it without asking. Each item there has the same shape:

- **One block per item.** A heading task titled `LC-N: <summary>`, so a search for `LC-N:`, colon included, finds it and only it (`LC-10` alone also matches LC-100 to LC-109). The number is also in the `itemNumber` property and is never shared or reused: a split-out or follow-up piece of work gets the next free number.
- **A type tag.** Bug, Feature, Improvement, Spike or Chore. An Epic is a group that ships as one PR; its child items each have their own number and point at it with `parent-work`.
- **Facts as properties.** Status, Priority, phase, component, dependsOn, branch, pr-url (one or more PRs that delivered it) and foundIn (the PR whose review raised it). Never as text in the title or body.
- **Notes under the task.** Problem, Repro, Expected, Proposal, Acceptance criteria and Workaround, as in the graph's class templates, then a **Log** block holding dated entries (Built, Verified, Shipped).
- **Archive.** Done and Canceled items move to the page's archive, so the open page stays small enough to read in one call.

## Setting up

1. Copy `.claude/lanes.local.example.json` to `.claude/lanes.local.json` and set the graph alias and issues page title. It is gitignored. Without it, `/lane` uses the only connected graph.
2. The SessionStart hook (`.claude/hooks/session-start.sh`) installs Node dependencies and reports whether `connector/vendor` exists. It warns when the `clojure` command is missing, because the upstream build and its tests need it.
3. For connector or patch work, build the vendored API once per container: `scripts/fetch-upstream.sh .upstream && scripts/build.sh .upstream && scripts/vendor-upstream-api.sh .upstream`.

### Cloud sessions (claude.ai/code)

A cloud container starts from a fresh clone, so the environment has to bring the toolchain itself. Without it, `scripts/check.sh` skips the connector suite and the upstream tests, and a lane can't see a regression test fail. Set two things on the environment.

**Network access.** Allow `repo.clojars.org`. The upstream build resolves some Clojure dependencies from Clojars, and the default allowlist doesn't include it. The build also needs `repo1.maven.org`, `download.clojure.org`, `github.com` and the npm registry. These are usually allowed already, but check them if the build fails to fetch.

**Setup script.** It runs as root before the session starts. Set the graph alias in the last step to your own. It stays in the environment's settings and never reaches the repo.

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. The Clojure CLI (Java and pnpm already come with the image).
if ! command -v clojure >/dev/null 2>&1; then
  curl -fsSL https://download.clojure.org/install/linux-install.sh -o /tmp/clojure-install.sh
  bash /tmp/clojure-install.sh
fi

cd /home/user/logseq-cloudflare-selfhost   # where cloud containers check the repo out

# 2. Node dependencies for the scripts and the connector.
npm ci
npm --prefix connector ci

# 3. Patched upstream, its build, and the vendored API the connector checks need.
scripts/fetch-upstream.sh .upstream
scripts/build.sh .upstream
scripts/vendor-upstream-api.sh .upstream

# 4. The lanes' tracker (gitignored).
cat > .claude/lanes.local.json <<'JSON'
{ "graph": "your-graph-alias", "page": "Logseq Connector Issues" }
JSON
```

Check a new container with `clojure --version`, `ls connector/vendor/openapi.json .claude/lanes.local.json` and `scripts/check.sh --upstream`. The summary should list the connector tests, typecheck, tools manifest, upstream db-sync tests and release bundle query check as `ok`. Only `tofu fmt` may be skipped, and CI runs it.

## Running a lane by hand

The workflows are saved under `.claude/workflows/`, so you can run them without `/lane`. For example: run `lane-bug` with `{"issue": 23, "today": "2026-11-06", "trailer": "<your commit trailer>"}`. Resume an interrupted run with `resumeFromRunId`.

## Cost

| Run | Agents |
|---|---|
| Bug lane, clean first review | About 16 (6 before review, 5 in the review, 5 after) |
| Each further review round | 6, plus skeptics (1 per major, 2 per blocker, 3 per security finding) and 1 fixer |
| Targeted round after the last review round | 2 (one fixer, one re-check), only when blockers or majors are still open |
| Bug lane worst case (two investigation rounds, three review rounds) | About 50 |
| Feature lane to its spec | 8 |
| Each feature stage | 2–3 |
| Spike | 8–14 |

Use `stop_after` (`"investigate"`, `"spec"` or `"plan"`) to buy a diagnosis or a plan without paying for the rest.

Time goes mostly on upstream test cycles. Measured on a 4-CPU container: a cold `clojure -M:cljs compile db-sync-test` takes about 20 s even with nothing to compile, and the full suite (~312 tests) about 40 s. With `scripts/upstream-test.sh`, a warm watch rebuilds after a one-file edit in about 5 s, and one namespace (`semantic-choice-values`, 16 tests) runs in about 7 s. The first call on a checkout pays about 20 s to start the watch.
