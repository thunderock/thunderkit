---
name: tk-spec
description: "Use to clarify WHAT a big change delivers before planning: runs a bounded Socratic loop over scope, interfaces, data, done-criteria and edge cases until the ambiguity gate passes, then writes a requirements-only SPEC.md that tk-plan builds on. Thunderkit asks every question itself; it never plans, executes or approves anything."
compatibility: "OpenCode 2 with the Thunderkit plugin, a session bound to the selected planner, and Python 3.11+ standard library for the bundled resolver. Clarification is always Thunderkit's own; no oh-my-openagent skill replaces it."
metadata:
  thunderkit-role: "spec"
  thunderkit-tier: "pre-plan"
  thunderkit-delegates: "none"
  thunderkit-contract: "1"
---

# tk-spec: pin down WHAT, before HOW

Before decomposition, `tk-spec` forces the *what* to be unambiguous: what the change delivers,
what it explicitly does not, and what would make a reviewer reject it. Vague specs produce vague
lanes. The output is a requirements document. It is not a plan, not a task graph, and not
permission to change code.

Model class: **planner**, the resolver's selection (`THUNDERKIT_PLANNER` when set, otherwise
`classes.planner` in the project's `.thunderkit/config.json`), resolved through
`references/models.json`. This skill never picks or substitutes a model; `tk-router` owns that
choice. Answers use `tk-ask` discipline: one closed question per turn, answered by yes/no, one
word, a number, a path, or `unknown`.

Paths use two roots. **Project root** is the repository being specified; it holds
`.thunderkit/config.json`, `.thunderkit/SPEC.md` and `.thunderkit/runs/`. **Skill root** is this
skill's own directory; it holds `references/models.json`, `references/dependencies.json`,
`references/delegation.md` and `scripts/tk-resolve.py`. Nothing here reads `../references` or a
sibling skill's files.

## Ambiguity gate

Five dimensions must each be settled before a spec exists:

| Dimension | Settled when |
|---|---|
| scope | The delivered change and the explicit non-goals are both stated as paths or `none`. |
| interfaces | Every public interface touched is named, and "public API may break?" has a yes/no. |
| data | Data shapes, migrations, and stored state that change are listed, or `none`. |
| done | Every done-criterion is tied to one command that proves it. |
| edge cases | The behaviors that must NOT change and the rejection triggers are listed. |

Score residual ambiguity 0 to 1: how much a competent executor would still have to guess.
**Gate: score at or below 0.20 and all five dimensions settled.** The scalar alone never passes
the gate and is never reported alone. Every report names which dimensions remain open and the
question that would close each one, so a reader sees *what* is uncertain, not just *how much*.

Ask one closed question per turn until the gate passes or **six rounds** have run. A round is one
user question plus its answer. At the bound, stop asking. Do not fill an open dimension with a
guess, a default the user did not choose, or an answer synthesized from the codebase; an open
dimension stays open and is reported as such.

Settled inputs are not questions. Answers already given, the selected model classes, scope
already approved by the user, and a BRIEF produced by `tk-grill` are fixed context. Reopening
them costs a round and produces nothing.

## The questions that matter most

- "What would cause a reviewer to reject this?" (surfaces hidden acceptance criteria)
- "What is explicitly out of scope? [paths/none]"
- "Which existing behavior must NOT change? [paths/none]"
- "One command that proves it's done? [cmd]"
- "Public interface changes? [bool]"

Questions target the change the user asked for. A request to change code does not become a
product or business plan; if a question only makes sense for a roadmap, it is out of scope here.

## Delegation

`tk-spec` delegates nothing. The registry (`references/dependencies.json`) declares no
oh-my-openagent target for `clarify`, so Thunderkit asks every question itself, and the gate, the
dimension table, the settled answers, the score and SPEC.md stay with Thunderkit.
oh-my-openagent's agents and skills load beside this one, and its `ulw-plan` interviews the user
inside its own planning workflow; neither replaces this loop, and nothing they ask or answer
settles a dimension.

Before the first model-bearing question, run the bundled resolver from the skill root. The
project root and config path are the real paths of the project being specified, spelled out;
without `--project-root` the resolver treats the current directory as the project and rejects a
config outside it:

```
cd "<skill root>" && python3 scripts/tk-resolve.py --skill tk-spec --operation clarify \
  --project-root /work/repo \
  --config /work/repo/.thunderkit/config.json --json
```

No capability snapshot is needed: with no target there is nothing native to check, so do not
build one. A `delegate` or `fallback` result would mean the registry declares a target this skill
does not know; treat it as a broken install and stop.

Sibling handoffs are checked, not assumed. Discoverable facts (library behavior, an API contract)
go to `tk-learn` when OpenCode lists it in this session; an incomplete spec routes back to
`tk-router`; a finished spec is read by `tk-plan`. When a sibling is absent, say so in the report
and leave the row tagged `needs:<skill>`. Nothing is installed to close a row.

## Fallback

| Resolver result | What happens |
|---|---|
| `owned` / `owned_policy` or `disabled` | No target is declared for this operation, or the project turned delegation off. Owned loop subject to the bound-planner prerequisite below. No native probe. |
| `blocked` / `invalid_config` | `.thunderkit/config.json` is missing or malformed, or a `THUNDERKIT_*` variable holds an invalid value; that error names the variable, and the fix belongs in the variable, not the file. **Stop.** No model-bearing question is asked. Report the prerequisite: a valid configuration with `classes.planner` selected, owned by `tk-router`. |

Resolver validation proves the planner *choice* is valid, not that a running session is bound to
it. Before any model-bearing work, require an OpenCode session that local delegation policy
(`references/delegation.md`) accepts as **genuinely bound** to the selected `classes.planner`:
one running on the planner's `opencode` provider and model in `references/models.json`, as
OpenCode records them for the session's replies (the session export `tk-test` reads). With
Thunderkit's plugin, OpenCode's default agent is oh-my-openagent's, configured by
oh-my-openagent rather than by `classes.planner`; never use whatever model the session happens
to run on. If no such session is available, block clarification before asking and report the
missing bound-planner prerequisite to `tk-router`; preserve the resolver's `decision` and
`reason_code` unchanged. Otherwise the owned loop honors the same planner, closed-form rule,
ambiguity gate, six-round bound and write boundary.

## Asking the user

When this skill needs a decision from the user, ask through OpenCode's `question` tool as described in `references/asking.md`: one decision per question, two to four options with the recommended one first, free text always accepted. Use the numbered-list fallback only when the tool cannot be used; in a non-interactive run record `unknown` and stop at the gate.

## Output contract

The controller writes results **after** the loop ends, never while it runs.

When the gate passes, write `<project root>/.thunderkit/SPEC.md` with:

- `scope` and `non_goals` as paths or `none`;
- `interfaces` touched, with the public-break answer;
- `data` shapes, migrations and state that change;
- `done`: each criterion paired with the command that proves it;
- `edge_cases`: behaviors that must not change and reviewer rejection triggers;
- `ambiguity`: the score and the line `open: none`;
- `settled`: the inputs passed through unchanged, with `sources` per row (`user`, `config`,
  `brief`);
- `route`: the resolver's unchanged `decision` and `reason_code`.

When the bound is hit with the gate unmet, do **not** write SPEC.md. Record
`spec_status: incomplete` in `<project root>/.thunderkit/runs/<run-id>/spec.json` with the score,
`open: <dimension list>`, the residual question for each open dimension, the rounds used, and the
same `settled` and `route` blocks. Report that to the user and route to `tk-router`. An
incomplete status is not converted into a spec by adding defaults, and neither status is planning
or execution approval.

SPEC.md contains requirements only: no lanes, no task order, no file-level edit list, no
worktree or branch instructions. `tk-plan` reads it and cuts lanes to satisfy it; a lane that does
not trace to a spec line is scope creep.

## When to skip

A small, well-understood change with an obvious done-command can skip straight to `tk-plan`;
`tk-router` decides. Skip is a decision, logged, not a default.
