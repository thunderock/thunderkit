---
name: tk-grill
description: "Use before planning when a request is vague or a plan has gray areas: interrogates the harness and the user with short closed questions (yes/no, one word, a number, a path) until the brief has no unknowns. Thunderkit asks every question itself and keeps the checklist, the decisions and the brief. Never a paragraph."
compatibility: "OpenCode 2 with the Thunderkit plugin, a session bound to the selected planner, and Python 3.11+ standard library for the bundled resolver. The intake is always Thunderkit's own; no oh-my-openagent skill replaces it."
metadata:
  thunderkit-role: "interrogator"
  thunderkit-tier: "intake"
  thunderkit-delegates: "none"
  thunderkit-contract: "1"
---

# tk-grill: interrogate until the brief is complete

Big-repo work fails at intake, not at typing. `tk-grill` turns a fuzzy request into a brief with
**no unknowns** by asking short, closed questions, and by making the *harness* answer in the same
constrained form so its assumptions become visible before they become code.

Answer discipline for every question here is `tk-ask`'s: **yes / no / one word / a number / a
path / `unknown`**. No sentences, no hedging, no "it depends".

Paths in this document use two roots. **Project root** is the repository being worked on; it
holds `.thunderkit/config.json`, `.thunderkit/BRIEF.md` and `.thunderkit/runs/`. **Skill root**
is this skill's own directory; it holds `references/models.json`, `references/dependencies.json`,
`references/delegation.md` and `scripts/tk-resolve.py`. Nothing here reads a sibling skill's
files or assumes another skill is installed next door.

## Two targets

1. **Grill the user**: resolve intent, scope, non-goals, done-state, constraints.
2. **Grill the harness**: force the agent to state, in one-word answers, what it *thinks* it
   knows: which files, which tests, which commands, which model. Every `unknown` becomes a `tk-map`
   task or a user question; nothing stays implicit.

## Question rules

- **Closed form only.** Each question must be answerable by yes/no, one word, a number, or a path.
  "How should auth work?" is banned. "Does auth stay in `src/auth/`? (yes/no)" is allowed.
- **One question per turn** to the user. Batch questions to the harness (it doesn't tire).
- **Offer the default.** Every user question carries the answer you'd pick, so "yes" is enough.
- **Never reopen a settled row.** Answers already given, model classes already selected in
  `.thunderkit/config.json`, and scope already approved are inputs, not questions.
- **Grilling is finite.** One pass over the checklist; a row whose answer is not in the closed
  form gets exactly one re-ask; after that the row is recorded `unknown` and the intake ends
  `incomplete`. Never loop until green, and never fill a row with a default the user has not
  approved.

## The intake checklist (one pass; aim for every row non-`unknown`)

| Key | Question shape | Example answer |
|---|---|---|
| goal | "Goal in ≤7 words?" | `migrate auth to token refresh` |
| scope_roots | "Which top-level dirs change? (paths)" | `src/auth src/api` |
| frozen | "Which dirs must NOT change? (paths/none)" | `src/billing` |
| done_check | "One command that proves done? (cmd)" | `cargo test -p auth` |
| breaking_ok | "Public API may break? (yes/no)" | `no` |
| deadline_layers | "Max dependency layers? (number)" | `3` |
| model_classes | "Keep the configured planner/executors/reviewers? (yes/no)" | `yes` |
| review_families_min | "Keep the configured review-family minimum? (yes/no)" | `yes` |
| unknowns | "Anything you can't answer? (list/none)" | `none` |

The two model rows read `classes.planner`, `classes.executors`, `classes.reviewers` and
`review_families_min` from the project's `.thunderkit/config.json` through
`references/models.json`, with each class a `THUNDERKIT_*` variable sets taken from the
resolver's selection instead (`bindings.sources` says which). They confirm what is already
selected; they never pick a model. A `no`
answer is a finding for `tk-router`, which owns model selection and asks for consent before it
writes. `tk-grill` never rewrites the configuration and never lists provider or wire model names
in a question; catalog keys are the vocabulary. If the configuration is missing or malformed,
the resolver returns `blocked` / `invalid_config` and the intake stops before any
model-bearing question is asked (see Fallback); the report to `tk-router` is the finding.

## Harness grill (batch, answers must be one word / path / number)

```
Files you will edit? (paths)          → src/auth/token.rs src/auth/refresh.rs
Tests that cover them? (paths/none)   → src/auth/tests/token.rs
Command that runs them? (cmd)         → cargo test -p auth
Will you touch anything else? (yes/no)→ no
Confidence in that list? (0-10)       → 7
What is unknown? (word/none)          → retry-policy
```

A `7` or an `unknown` is a *finding*: it goes to `tk-map` (fill the gap) or back to the user (a
question), never silently into the plan.

## Delegation

`tk-grill` delegates nothing. The registry (`references/dependencies.json`) declares no
oh-my-openagent target for `interview`, so Thunderkit asks every question itself, and the
checklist, the answers, the decisions and BRIEF.md stay with Thunderkit. oh-my-openagent's agents
and skills load beside this one, and its `ulw-plan` interviews the user inside its own planning
workflow; neither takes over this intake, and nothing they ask or answer fills a BRIEF.md row.

Before the first model-bearing question, run the bundled resolver from the skill root. It
validates the project's model classes and records the route:

```
python3 scripts/tk-resolve.py --skill tk-grill --operation interview \
  --project-root <project root> --config <project root>/.thunderkit/config.json --json
```

No capability snapshot is needed: with no target there is nothing native to check, so do not
build one. A `delegate` or `fallback` result would mean the registry declares a target this skill
does not know; treat it as a broken install and stop.

Discoverable facts (library behavior, an API contract, a domain rule) are not interview
questions. Route them to `tk-learn` when OpenCode lists it in this session; when it is absent,
record the row as `unknown` with `needs:tk-learn` and say so. Nothing gets installed to make that
row green.

## Fallback

The resolver decisions are not interchangeable. `owned` continues the intake with `tk-grill`
asking the questions itself; `blocked` stops it. Specifically:

| Resolver result | What happens |
|---|---|
| `owned` / `owned_policy` or `disabled` | No target is declared for this operation, or the project turned delegation off. Owned intake; nothing native is probed. |
| `blocked` / `invalid_config` | `.thunderkit/config.json` is missing or malformed, or a `THUNDERKIT_*` variable holds an invalid value; that error names the variable, and the fix belongs in the variable, not the file. **Stop.** No model-bearing question is asked. Report to `tk-router` that a valid model-class configuration is the prerequisite, and end the intake `incomplete`. |

### Owned intake still needs a bound planner

`owned` does not relax the planner rule. Both the model rows and the harness grill are
model-bearing work: the OpenCode session that answers them must be one that local delegation
policy (`references/delegation.md`) accepts as **genuinely bound** to the selected
`classes.planner`, that is, running on the planner's `opencode` provider and model in
`references/models.json`. A valid catalog key in the configuration is a validated *choice*; it
says nothing about which model the current session is actually running on, and neither does an
agent's name or a prompt naming a model. With Thunderkit's plugin, OpenCode's default agent is
oh-my-openagent's, configured by oh-my-openagent rather than by `classes.planner`: check the
provider and model OpenCode records for the session's replies (the session export `tk-test`
reads) instead of proceeding on whatever the session happens to use. If no session bound to the
selected planner is available, the intake stops as `blocked` with the binding gap reported to
`tk-router`, exactly as if the resolver had returned `blocked`. The owned intake otherwise honors
the closed-form rule and the write boundary.

## Asking the user

When this skill needs a decision from the user, ask through OpenCode's `question` tool as described in `references/asking.md`: one decision per question, two to four options with the recommended one first, free text always accepted. Use the numbered-list fallback only when the tool cannot be used; in a non-interactive run record `unknown` and stop at the gate.

## Output contract

The controller writes `<project root>/.thunderkit/BRIEF.md` **after** the intake ends, never
while it runs. BRIEF.md holds:

- the filled checklist, every row non-`unknown` or explicitly `default:<value>`, or, when the
  single pass ended with open rows, `status: incomplete` and those rows left `unknown`;
- the harness grill transcript;
- `settled`: the rows that were already decided before grilling and were passed through
  unchanged;
- `sources`: for each row, `user`, `harness`, `config`, or `default`;
- `unknowns`: rows still open, each tagged `needs:tk-map`, `needs:tk-learn`, or
  `needs:tk-router`;
- `route`: the resolver's `decision` and `reason_code`.

`tk-plan` refuses to plan without a BRIEF whose `unknowns` row is `none`. BRIEF.md is an intake
record; it is not a plan and it is not execution approval. Selected model classes stay in
`.thunderkit/config.json` under `tk-router`'s ownership; BRIEF.md only references them.

## Degrade honestly

If the user says "you decide" for a row, record `default:<value>`: the choice is visible and
reversible, not buried. A default is only ever entered on that explicit say-so; `tk-grill` never
fills a row with its own guess to finish. If the user or the harness can't answer in the closed
form after the single re-ask, record `unknown` and move on to the next row; don't accept a
paragraph as an answer. When the pass ends with open rows, BRIEF.md is written with
`status: incomplete` and the intake stops there. Settled rows are never reopened to try again.

## learn mode (`tk-grill --learn`)

When the intake surfaces something the *project* should know but nobody does (a library's real
behavior, an API contract, a domain rule), don't route that `unknown` to the user as a question.
Route it to `tk-learn`. In `--learn` mode the grill's questions target the *learning goal*, not the
work:

| Key | Question shape | Example |
|---|---|---|
| learn_goal | "What must we learn, in ≤7 words? [word/phrase]" | `stripe webhook idempotency` |
| source_kind | "Which sources count? [enum: docs \| spec \| source \| paper]" | `docs` |
| verify_by | "How will a claim be proven? [cmd/observation]" | `probe against test mode` |
| blocking | "Does planning block on this? [bool]" | `yes` |

The filled learn-brief goes to `tk-learn`, which returns a source-backed note. A `blocking:yes`
unknown holds `tk-plan` until the note exists; a `blocking:no` one is logged and planning proceeds.
The learn-brief is also an intake artifact, never a research run started by `tk-grill` itself.
