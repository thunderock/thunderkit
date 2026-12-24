---
name: tk-debug
description: "Use when a lane fails, behavior is wrong or a crash has no obvious cause: preserve symptoms, falsifiable hypotheses, executed probes, a demonstrated root cause and a minimal fix with failing-before/passing-after regression evidence. Separates native investigation advice from executed debugging."
compatibility: "Python 3.11+ standard library for the bundled resolver; channels bound to the selected planner and executors, plus the tools each probe needs. Optional handoff to oh-my-openagent's debugging inside OpenCode 2 through Thunderkit's plugin, which needs the OMO tools it calls and the project's OMO lock. No automatic debugger installation or host reconfiguration."
metadata:
  thunderkit-role: "debug"
  thunderkit-tier: "verify"
  thunderkit-delegates: "omo:debugging"
  thunderkit-contract: "1"
---

# tk-debug — scientific-method debugging

When execution or verification fails without an obvious cause, investigate instead of guessing:
symptoms → hypotheses → executed probe → confirmed root cause → minimal fix → regression proof.
Keep a resumable debug record; an investigation plan is not an executed investigation or repair.

## Scope and model contract

Default to **`general`**. Select **`native-fault`** explicitly only for genuine native crashes:
segfaults, native extensions or FFI failures requiring native symbols, stack inspection or DAP.
A business-logic error, wrong response or ordinary failed test is not a native fault. If an
explicit native-fault request does not fit, report the scope mismatch before invoking anything
and correct the classification to general. Both operations resolve to the same OMO target: the
operation records the scope, it does not select another owner.

Use **planner** for hypotheses and root-cause reasoning; use **executors** for running probes,
instrumentation, reproductions, applying the fix and regression commands. Validate all three
class selections through this skill's [config contract](references/config.schema.json) and
[model roster](references/model-roster.md), including on owned routes or with delegation off.
Preserve the single planner, ordered plural selections, literal reviewers `"all"`, frozen paths
and review-family policy. Missing choices are not defaults; a valid legacy preview is not
permission to rewrite config.

Prove a supported channel's actual binding for every class it uses, including the owner/root.
Record the selected catalog member, effective host descriptor, provider/model and supported
effort; preserve each selected executor's association without collapsing the set. A bounded run
need not exercise every executor. A role doing both reasoning and execution must satisfy both
class selections; do not pretend that loading a skill switches its model. Prompt labels or
valid config alone are not binding proof, and no arbitrary current agent substitutes for a
selected model. Missing or mismatched bindings leave an investigation/fix gap and block that work.
Debug reasoning, even from an Oracle, does not count as independent cross-family review.

Record the actual project, source/base identity, approved lane/worktree, permitted files,
frozen paths and finite probe/time budget. Inspect existing work and owner/session state before
starting. All probes and fixes use the approved worktree as their working directory; no edits
outside its authorized scope, automatic worktree replacement or delivery. Missing permission
for a required probe or fix is a gap, not permission to expand the task.

## Delegation

Read the installed skill's [registry](references/dependencies.json),
[delegation contract](references/delegation.md) and [catalog](references/models.json).
Set `SKILL_ROOT` to the directory containing this loaded file, and `PROJECT_ROOT` to the actual
repository under investigation, not the skill installation or an incidental shell directory.
Resolve only its own `references/` and `scripts/`; missing local assets block routing rather
than triggering a parent-directory or sibling-installation search.

For enabled delegation, collect current loaded-source, tool and effective-binding evidence
without credentials or configuration changes. Set `CAPABILITIES_PATH` to that explicit file
inside the project, listing only the tools this OpenCode session offers, and `OPERATION` to the
validated general or native-fault selection. Pass the project's OMO lock as the OMO lock
section below describes:

```sh
python3 "$SKILL_ROOT/scripts/tk-resolve.py" --skill tk-debug --operation "$OPERATION" \
  --project-root "$PROJECT_ROOT" --config "$PROJECT_ROOT/.thunderkit/config.json" \
  --capabilities "$CAPABILITIES_PATH" --lock "$PROJECT_ROOT/.thunderkit/peers.lock.json" --json
```

Config, capability and lock files must resolve inside the actual project, without traversal or
symlink escape. With delegation off or no enabled ecosystems, omit capabilities and the lock and
perform no native discovery, loading, routing or installer calls. Config remains required.

| Qualified target | Operation | Mode | Registry requirements |
|---|---|---|---|
| `omo:debugging` | general, native-fault | handoff | `tool:skill`, `tool:task`, `model-binding:planner` |

OpenCode 2 is the only host and oh-my-openagent (OMO) the only peer: installing Thunderkit's
plugin installs OMO at the version Thunderkit pins, and the plugin runs it through its bridge.
OpenCode lists OMO's `task` tool only once the bridge has registered it; without it the route is
`fallback` / `capability_missing` and the owned loop runs. The address identifies a source, not
a slash command: load only the verified selector `debugging` through OMO's `skill` tool, after
the package/version, loaded entrypoint and every required file's real bytes match the registry
and the lock. OMO's entire declared `debugging` reference and script tree is required.
An installed package, same-name file, self-reported hash or `ready` flag is not proof. Never
install, render peer code or change host/provider/auth configuration to qualify it.

Keep the resolver record unchanged: `schema_version`, `skill`, `operation`, `decision`,
`reason_code`, `detail`, `target`, `bindings`, `runtime_home`, `evidence_paths`. Exit 0 means
routing was computed, not that a probe or native workflow ran. Blocked is exit 1; invalid input
is exit 2. Only `delegate/compatible` admits a native candidate, subject to the additional
scope, role, permission and ownership gates below. Record later invocation failures separately;
never rewrite a compatible routing reason to explain a failed run. A corrected input produces
a new record without overwriting the earlier decision.

## OMO lock

The resolver trusts OMO's files only through the project's lock, `.thunderkit/peers.lock.json`:
the OMO version the bridge loaded, its `gitHead` and the SHA-256 of each skill file
([delegation.md](references/delegation.md) has the schema). The lock is machine-local; never
commit it. When the lock exists, every resolver call that passes `--capabilities` also passes
`--lock "$PROJECT_ROOT/.thunderkit/peers.lock.json"`. The lock needs writing when it is:

- **Missing**: the file does not exist. Do not pass its path, which the resolver refuses
  (`blocked` / `invalid_config`).
- **Stale**: the resolver returned `fallback` / `version_mismatch` (OMO changed since the lock
  was written), or `fallback` / `peer_unlocked` although the lock was passed (it does not cover
  every file the target needs, or it names a host or peer the registry no longer pairs).

Then ask the user one question, as [asking.md](references/asking.md) describes: may Thunderkit
record the OMO it has loaded as this project's lock? With consent, call the bridge's
`thunderkit_lock` tool with `{ "consent": true }`; it writes the lock, and nothing is written
without that input. Then resolve again with `--lock`, once. Without consent, in a
non-interactive run, or when OpenCode lists no `thunderkit_lock` tool, write nothing and keep
the `fallback` route: a stale lock keeps its reason, and a missing lock resolves without
`--lock` to `peer_unlocked`. Then run the owned loop.

`source_mismatch` is not a stale lock: the bytes OMO loaded differ from the bytes the lock
recorded for that version. Never re-lock to clear it, which would trust the changed bytes; keep
the fallback and report the file the resolver names.

## Native handoff

OMO `debugging` is **one owner for the scoped investigation and fix**, not a component inside
another debug loop. Before handoff, verify the actual native root, hypothesis/synthesis and
Oracle reasoning channels against the selected planner, and every probe/reproduction/fix
channel against the selected executors, including conditional roles the native workflow may use.
The registry checks planner only; a compatible result does not prove these additional roles.
Inspect actual host descriptors and effective agent/category mappings. OMO `task()` has no model
parameter and `load_skills` only supplies instructions. An opaque, unrepresentable or mismatched
role blocks the handoff; do not silently fall back around a model-binding failure or assume a
running root changes after a config edit. Report the operator action needed for fresh proof.

Pass the scoped symptoms, source/worktree identity, selected classes, bounded permissions and
required evidence to that single owner. It follows its own applicable runtime/tool references
and native journal-before-modification discipline. Respect its **no-commit rule**: no `git commit`
inside native debugging. No push, PR, publish or merge either. Thunderkit must not launch its
portable loop in parallel, create a second native owner or mirror the native state machine.

The owner retains its real `.debug-journal.md` and other native artifact locations and handles
only its own authorized temporary instrumentation/process cleanup. Request the actual native
session ID, journal/artifact paths and verified SHA-256 digests with the probe and regression
outputs. Capture the journal identity before native cleanup; if the owner removes it as part
of that cleanup, record its removal and last verified digest with the returned native evidence.
Do not recreate, rename or copy the journal into Thunderkit state, invent a digest, or remove
the user's existing work. After a known return, the controller references native evidence in
the debug record and checks the output contract; it does not turn native success text into proof.

## Fallback

For `owned` or `fallback`, retain the specific resolver reason and use the bounded loop below
only with valid model selections and genuinely bound planner/executor channels for their work.
A missing OMO skill, tool (`capability_missing`) or source companion, or a missing or stale
lock may allow owned work; missing selected channels do not.
A `blocked` result stops dispatch and is never reinterpreted as fallback permission. Record a
separate blocked outcome when a post-resolution gate fails without changing the routing record.

Uncertain, timed-out or in-flight native work still owns its scope. Preserve the real session
identity, artifacts and worktree; inspect that same session before considering fallback.
History metadata alone is not evidence that it can be resumed. Unknown terminal state remains
blocked/unknown, with no duplicate owner or blind retry. Never clear a captured ID just because
the run timed out. A known failed owner must be explicitly retired, with its work preserved,
before a replacement starts under fresh gates; no reset, stash or cleanup to conceal failure.

Missing a required debugger, DAP adapter, symbols/source maps, reproducible input or access leaves
an explicit investigation/fix gap. Keep any partial evidence but do not claim an executed probe
or verified fix. No auto-install, permission bypass, global reconfiguration or unapproved model
substitution. Use an available alternative probe only if it genuinely tests the same hypothesis
within the approved scope; do not replace missing runtime evidence with a plausible story.

## The loop

Use this only for owned work, never alongside the OMO owner. Stop at the agreed budget with the
remaining gap, not a guessed fix.

1. **Symptoms** — capture the exact failing command/input, cwd, source/build identity, exit or
   signal, output and expected versus actual behavior. Preserve diagnostic values; redact secrets.
   Verify the runtime and required probe tools before using them, without installing anything.
2. **Hypotheses** — the selected planner records 2–4 distinct, falsifiable causes. For each, name
   the smallest discriminating probe, predicted confirming/refuting observations and prerequisites.
   Keep proposed probes distinct from executed ones; a proposed probe never fills a result.
3. **Probe** — a selected executor runs the approved experiment in the approved worktree. Record
   exact invocation, timestamp, source/session identity, exit/signal and observed values/output.
   The planner updates each hypothesis from those results; an unavailable probe stays not executed.
   Recheck live target/session state before any side-effecting inspection or continuation.
4. **Root cause** — require an executed discriminating probe that demonstrates the mechanism,
   not merely a surviving guess or agreement between models. Reproduce the observation and,
   within approved reversible scope, toggle the suspected cause to show the failure changes with
   it. If that causal evidence is missing or contradictory, retain an unconfirmed hypothesis.
5. **Fix** — establish and record the failing regression first, then let a selected executor
   make the smallest cause-targeted change in the approved lane. Respect frozen paths and
   preserve unrelated work. No adjacent refactor, masking the symptom or delivery. Remove only
   owned temporary instrumentation with a scoped undo that preserves the real fix and test.
6. **Regression proof** — run the same regression test against the unfixed and fixed source,
   recording both identities, exact command/cwd, failure-before and pass-after outputs. Reuse the
   captured pre-fix failure rather than destructive source switching. Run the relevant existing
   suite and the original reproduction too. Never weaken, skip, quarantine or delete a failing
   test to force green. Any failed or unavailable required check leaves the fix unverified.

## Output contract

Write `.thunderkit/debug/<slug>.md`, using a safe single-segment slug and a project-contained path:

- Symptoms and source/build/base/worktree identity, scope, permissions and probe/time budget.
- Hypothesis ledger with predictions, each probe's planned/executed/not-executed status, actual
  results and evidence paths. Separate raw observations from the planner's interpretation.
- Confirmed root cause and causal probe evidence, or an explicit unconfirmed investigation gap.
- Minimal fix with file/diff identity, or not applied/unverified with the reason.
- Before/after regression command, cwd, source identities and both outputs; relevant suite and
  original-reproduction results, with failures and unavailable checks retained.
- Immutable routing record plus separate invocation/verification outcomes; requested, effective
  and actually observed models/effort; qualified native source/version, real journal/artifact
  path and SHA-256, and genuine session/resume identity. Preserve a captured ID; use null/unverified
  only for unavailable facts. Do not derive observed identity from config or a prompt.

For delegated work retain the common run fields from `references/delegation.md`, including
`artifact`, `artifact_sha256`, `session_id`, `status` and `evidence_paths`. Record native cleanup
without fabricating a still-existing artifact. A proposed plan, process exit, model assertion,
compile check or stale test result cannot satisfy executed-probe or fix evidence. Changed
source/diff, inputs, artifacts or model bindings invalidate the dependent evidence and readiness.

Resume by re-reading this record and its real native references, inspecting ownership and
freshness before continuing; do not restart an uncertain investigation. Keep the debug record
with the project's committed `.thunderkit` context; writing it grants no commit or delivery
authority. Native debugging does not commit, and this workflow never pushes, opens a PR or merges.
Check sibling availability before any transition to `tk-execute`, `tk-review` or `tk-plan`.
A missing sibling is a named prerequisite, not an implicit installation or presumed file path.
Hand a demonstrated fix to an available `tk-review`; native completion does not replace its
independent review gate. Broader work needs separate scope approval, not an expanded debug loop.
