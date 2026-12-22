---
name: tk-fast
description: "Use when a change is trivial and local (a typo, a rename, a one-line fix, a config value): edit inline in the current session with no model selection, plan, subagents or review, run the targeted test and make one atomic commit; escalate to tk-quick when it stops being trivial."
compatibility: "OpenCode 2 with a shell and git; Python 3.11+ for the bundled resolver. No oh-my-openagent skill is a fast-edit target, so the edit always runs inline in the current session."
metadata:
  thunderkit-role: "fast"
  thunderkit-tier: "execute"
  thunderkit-delegates: "none"
  thunderkit-contract: "1"
---

# tk-fast: trivial edits, inline

`tk-fast` is the smallest path through thunderkit. It is for a change you can describe in one
sentence and verify with one command: a typo, a rename inside one module, a one-line fix, a
config value. It does not choose a model, write a plan, spawn subagents or ask for a review.
The current session does the edit.

## When to use

All of these must hold before starting:

- the change touches at most 3 files;
- no path listed in `frozen_paths` in `.thunderkit/config.json` is touched;
- one targeted test or check command can show the change works.

## Escalation

Stop and hand the task to `tk-quick` (or `tk-router` for larger work) when any of these becomes
true during the edit:

- a fourth file needs changing;
- a frozen path would change;
- the targeted test still fails after one fix attempt.

Report the escalation with the files touched so far; do not commit partial work.

## Delegation

`tk-fast` delegates nothing (`thunderkit-delegates: none`). oh-my-openagent ships no fast-edit
skill, so the registry declares no target for `edit` and the current session does the work. Do not
hand the edit to an OMO agent or `task()`. Check the route first:

```
python3 scripts/tk-resolve.py --skill tk-fast --operation edit --config .thunderkit/config.json --json
```

`owned` / `owned_policy`, or `owned` / `disabled` with `delegation: off`, means use the inline
procedure below. `blocked` means stop and report the reason. With no target to qualify, the route
needs no capability snapshot and no OMO lock. The resolver result is a routing decision, not
evidence that an edit happened.

## Fallback

1. Read the files you will change.
2. Make the edit.
3. Run the targeted test or check.
4. Make one atomic Conventional Commit containing only this change.

The edit stage permits no push, PR, tag or publish. Never skip the test to make the path faster.
Save current context and unfinished changes before escalation or pause, then have the approved
checkpoint controller run `checkpoint_cli.py capture` under the
[shared preservation rule](references/delegation.md#approved-preservation-checkpoints).
Only that separate controller has the scoped checkpoint exception; native workers remain
delivery-disabled. Preservation does not require a plan, model selection or a partial commit.

## Output contract

```
change: <one sentence>
files: <paths>
check: <command> -> <exit code>
commit: <sha> <subject> | none (escalated)
route: inline (<reason_code>) | escalated -> tk-quick
```
