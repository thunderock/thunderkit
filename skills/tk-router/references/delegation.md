# Native-peer delegation

[dependencies.json](dependencies.json) is the authoritative operation and target map.
`omo` (oh-my-openagent) is the only peer ecosystem and OpenCode the only host; the distribution CLI is not a peer.
Resolve a target by `(ecosystem, selector)`, never by an unqualified skill name.
Targets are alternatives for a compatible host, not an instruction to run every peer.

## Resolve before invoking

1. Validate the requested skill and operation against the manifest.
   Use `default_operation` only when the operation is omitted; reject unknown values.
2. Resolve model-free owned operations **before requiring configuration or capabilities**:
   `tk-ask validate`, `tk-memory view`, `tk-router bootstrap`, and `tk-handoff save`.
   Missing project configuration must not disable these operations.
3. For model-bearing operations, validate the explicit model selections even when
   delegation is disabled. Missing or invalid required selections block the operation.
   `delegation: off` invokes nothing native: no peer, installer, doctor, discovery
   probe, or routing helper. Record `owned` / `disabled` and use Thunderkit's procedure.
4. Filter targets by operation. An empty result means `owned` / `owned_policy`;
   another operation's target must not be borrowed to fill the gap.
5. Check the active host against the ecosystem's `hosts`, exact package pin, runtime,
   provenance, and every target `requires` entry. Capabilities are all-of requirements.
6. Verify requested model bindings and any runtime-home boundary before invocation.
   Missing or contradictory evidence is not permission to try an unverified target.
7. Record the decision, scope, and evidence; then invoke only an eligible target.
   Check returned evidence before accepting completion or handing ownership back.

`tool:skill` means the host's verified native skill-loading capability. Every other
`tool:<name>` names an OMO tool the target's pinned skill calls in its `SKILL.md` or in a
file under its `references/` directory, which the skill loads: for example `task`,
`call_omo_agent`, `background_output` or `look_at`. OpenCode 2 lists those tools only once
Thunderkit's bridge has registered them, so a target with a required tool missing from the
capability snapshot's `tools` is `fallback` / `capability_missing`. Handoff targets fall back
too: the tool gate runs before the binding gates, whose denials block a handoff.
`model-binding:<class>` requires the project's selected class to be enforceable.
`delivery:disabled` requires the execution opt-out below; `user-request:explicit`
requires the user's actual missing-session lookup request, not inferred interest.
`runtime_home:isolated` requires the task-owned home described below.
Installation hints are operator instructions, never automatic actions.

## Decisions and reasons

| Decision | Meaning |
|---|---|
| `delegate` | A qualified target passed the gates and may run in its declared mode. |
| `owned` | Thunderkit owns the operation by policy or delegation is disabled. |
| `fallback` | A native candidate is unusable, but Thunderkit can safely perform its own procedure. |
| `blocked` | Configuration, safety, or evidence prevents any approved execution. |

| Reason code | Meaning |
|---|---|
| `compatible` | All required compatibility and safety gates passed. |
| `owned_policy` | No native target is declared for this operation. |
| `disabled` | Configuration explicitly turns delegation off. |
| `peer_missing` | The pinned peer or its required installed skill is absent. |
| `unsupported_host` | The active host is outside the peer's declared host set. |
| `peer_unlocked` | No usable project lock covers the target's provenance files. |
| `version_mismatch` | The loaded peer version differs from the locked version. |
| `source_mismatch` | Loaded path, fingerprint, package source, or identity differs from the pin. |
| `capability_missing` | A required tool, runtime, binding mechanism, or safety control is absent. |
| `model_mismatch` | Requested, effective, or observed model choices disagree without approval. |
| `missing_evidence` | Required provenance, binding, or result evidence is unavailable. |
| `unsafe_runtime_home` | A mutating native route would use a shared or unproven home. |
| `invalid_config` | Configuration, skill, operation, or target qualification is invalid. |

Use the specific failed gate as the reason for `fallback` or `blocked`.
Fallback means a Thunderkit-owned implementation, never an undeclared peer.
If fallback cannot honor the same model, evidence, and safety policy, remain blocked.
An approved model substitution must be named and recorded, never made silently.

## Provenance is mandatory

The **loaded skill path + fingerprint + package version must match the project's lock**.
Capture package identity, resolved loaded path, and a content fingerprint tied to the
locked version and the pinned source; a reported `source_commit` must equal the lock's `git_head`.
An installed package name alone does not prove readiness.
A same-name skill from another source is **not ready**, even if its text looks similar.
Missing proof is `missing_evidence`; contradictory proof is `source_mismatch`.

Every native target carries a `provenance` object with exactly these three keys:

| Key | Meaning |
|---|---|
| `root_kind` | `package`: the files live in the pin's identity package. |
| `entrypoint` | Identity-package-relative POSIX path of the target's `SKILL.md`; it must appear in `files`. |
| `files` | Identity-package-relative POSIX paths of the entrypoint and every required companion. |

The peer root is the directory that holds `node_modules/`. `oh-my-openagent` depends on
`oh-my-opencode` at its own version and the skills ship there, so the identity package is
`node_modules/oh-my-opencode` and each entrypoint is `packages/shared-skills/skills/<skill_name>/SKILL.md`
inside it. Validate the identity package by reading its `package.json`: `name` is
`oh-my-opencode` and `version` equals the locked version before any file fingerprint is
compared; a nested or symlinked package is a mismatch. The `files` set is the complete
`packages/shared-skills/skills/<skill_name>/**` tree of the pinned release, so a missing
script, reference, or attribution file is a mismatch even when `SKILL.md` matches.
OMO skills load in-process through the host skill tool, not through `npx skills`.
Thunderkit must not redistribute or relicense the OMO skill bodies.

Fingerprints come from the project's lock, `.thunderkit/peers.lock.json`, schema 2:
`host` `opencode`, `peer` `omo`, `package` `oh-my-openagent`, `channel` `dist-tag:latest`,
the locked `version`, its `git_head` (the 40-character lowercase commit the registry published
for that version), `registry_integrity` (empty or an sha512 SRI string), `locked_at`, the
absolute peer `root`, and `files`, mapping identity-package-relative paths to the lowercase
SHA-256 of the installed bytes. The lock must cover every provenance file of the resolved
target. Without a usable lock the route is `fallback` / `peer_unlocked`; a lock entry for a
host or peer the registry no longer pairs is named in the route detail and not used.
Fingerprints are never a capability snapshot or a self-reported hash. Compare the real
bytes of every listed file, in place, against the locked values; a path that merely contains
the package name, a `ready` flag, a null or missing hash, or a checksum that only matches
itself is not evidence. Missing required files or an entrypoint found at another location
block `delegate`. Only the declared trusted companion map is eligible: reject unknown
companions, traversal, absolute or escaping paths, and malformed hashes. A snapshot cannot
declare its own additional trusted file. Unrelated files elsewhere in the peer root are not
companions.
Artifact provenance proves which bytes a host loads; it does not prove that the host can
run the skill. Native runtime readiness is a separate gate with its own evidence.

## Bind models, not prompt labels

Resolve project model selections through [model-roster.md](model-roster.md).
A skill's `role` is not a model class: prove the operation's actual class binding.
Preserve one selected planner, ordered executor/reviewer selections, and reviewer-family policy.
Record requested choices, effective host mapping, and models observed in runtime evidence.
Prompt text, suggested model names, and selected skill text are not binding evidence.

The two planning/execution handoffs declare `native_roles` at target level:

| Target | Native role slot → selected class |
|---|---|
| OMO `ulw-plan` | root → planner; explore, metis → executors; momus, oracle → reviewers |
| OMO `ulw-execute` | root, worker, explore → executors; gate-reviewer → reviewers |

For each of these targets, its `model-binding:*` class set must equal the values of
`native_roles`. The roles themselves are required, not inferred from whatever requirements
remain. Other targets have no role map; each binds the classes its `model-binding:*`
requirements name. Bound native reviews **do not replace the later Thunderkit family gate**.

Before handoff, prove every declared slot from live host descriptors and effective
configuration, including slots that might not run on this request. Record the descriptor,
selected catalog member and exact catalog-supported OpenCode provider/model identity for each
association. A nonempty model label or equal array
length is not proof. Preserve requested array order and the association of each selected
plural member; do not silently collapse a selection onto one opaque global model.
A slot may use only a member of its required class. A run need not exercise every selected
member, but the host must be able to represent the selection and its per-member associations.
Missing/opaque mappings deny delegation with `missing_evidence`; an out-of-class mapping
uses `model_mismatch`; an unrepresentable selection uses `capability_missing`.
Fallback is allowed only when the owned procedure can honor the same constraints.

OMO `task()` has **no model parameter**; `load_skills` injects text only. Read the effective
agent/category mapping for each slot and the actual root-session model. Role slot names
are contract vocabulary, not invented commands: the snapshot identifies the real host
descriptor filling each slot. Do not assume a running root changes after a configuration
edit; operator-approved native configuration or restart guidance is not live binding proof.

Every slot binding in the snapshot has `method: configured`: the slot's effective native
configuration, read from the live host, already names the selected model. No routing step
changes a binding before dispatch, and any other method is `invalid_config`. Never mutate
the user's global OpenCode configuration, copy auth files into the project, or set up a
home silently.

A target that requires `runtime_home:isolated` runs only with a task-owned home at
`<repo>/.thunderkit/runs/<run-id>/home`.
The **actual parent process and child dispatcher must already use the same string path**
for that home; both observed paths must equal the verified `runtime_home`. Resolve the
actual project boundary and prove that the home is an existing, non-symlink task directory
on local disk inside it, with no symlink escape. A boolean claim, path substring, or two
different strings resolving to one location is insufficient.
If the already-configured isolated home is unavailable, use a safe fallback or block.

## Exactly one workflow owner

In `handoff` mode, the native target owns the full scoped workflow until it returns.
Thunderkit supplies constraints and checks outputs, but does not run a competing loop.
Keep native plans and approvals in `.omo/plans`; respect the planner's
write boundary. The controller may normalize references after the handoff, not instruct
the native planner to write elsewhere. Execution remains a separate approved stage.
In `component` mode, Thunderkit remains the owner: give a bounded read-only question
and receive findings, not edits, lifecycle transitions, or an independent workflow.
If the native component cannot honor that boundary, use fallback or block.

Before OMO `ulw-execute`, require an enforceable no-delivery opt-out:
**no `--make-pr`/`--ship`, no push, PR, publish, or merge to master**; stop at verified
commits on the named feature integration branch. Local feature-branch integration is
not remote delivery. Omitting flags alone is insufficient if
the native workflow still publishes; refusal to honor the opt-out blocks that target.
No delegated target gains delivery approval from readiness findings.
OMO visual QA returns bounded findings; the wrapper collects captures and owns acceptance.
OMO debugging returns root-cause evidence and verification results for Thunderkit to check.
Session lookup runs only for explicit user-requested missing-session recovery;
Thunderkit continues to own ordinary handoff save and restore.

OMO's no-plan bootstrap is outside the qualified `execute` operation: require an approved
plan rather than silently entering native planning. If it would be exercised, return
`capability_missing` with fallback or blocked; do not invoke, install, or fabricate
fingerprints for it.

An uncertain timeout is blocked/unknown, not permission to launch another owner or start
the portable execution fallback. Inspect the captured native session before proceeding.

## Approved preservation checkpoints

The approved checkpoint controller is a separate owner and the only exception to stage-level
no-push rules: it may preserve an authorized working-branch commit, never grant delivery to a
lane or native workflow. Native workers remain delivery-disabled; `tk-ship` remains
preparation-only. On this checkpoint path there is no PR creation, publish, tag, merge or
default/protected-branch write, and no force push. Existing execution, review, ownership and
native opt-out gates still apply; a checkpoint is not a second execution loop.

Save the current artifact and context at regular intervals, after meaningful stage changes,
and before risky transitions or pausing, including handoff before context exhaustion. Save
unfinished work as it is; do not commit, reset, stash or clean merely to capture it. Then ask
the approved checkpoint controller to run `checkpoint_cli.py capture` for the approved scope.
An unavailable root, missing consent, partial capture or unprotected history must be reported,
not concealed by advancing a preservation-dependent transition.

Use the loaded skill's own helper. `SKILL_ROOT` is its installed directory, `PROJECT_ROOT` the
actual repository, and `SCOPE_ID` the exact approved project identity. Select literal absolute
paths for `BACKUP_ROOT`, each `APPROVED_SOURCE`, and `STATE_DIR`; do not infer them from backup
text or cwd. The store and user-owned mode-0700 state directory must already exist; the store
must be outside the project, and state disjoint from both. Include saved context explicitly, including
when Git ignores it. The example uses a project-relative context entrypoint and an explicitly
approved attached working-branch `WORKING_REF` for bounded history preservation:

```sh
python3 "$SKILL_ROOT/scripts/checkpoint_cli.py" capture \
  --project-root "$PROJECT_ROOT" --scope project --identity "$SCOPE_ID" \
  --backup-root "$BACKUP_ROOT" --source "$APPROVED_SOURCE" \
  --source "$PROJECT_ROOT/.thunderkit/HANDOFF.md" \
  --context-entrypoint .thunderkit/HANDOFF.md \
  --include-history --history-ref "$WORKING_REF" --state-dir "$STATE_DIR" --approve
```

Run this only with current capture consent; `--approve` is not a saved permission. Inspect the
JSON result and verified manifest, reporting files, omissions, history status, saved-context
age, snapshot identity and push outcome separately. A complete local snapshot is not proof of
machine-loss durability. Preserve the last valid snapshot and blocked/unknown ownership on
failure; do not blindly retry or launch a replacement worker.

Publication requires a fresh `PushGrant` from current caller/host authority for the exact
repository, remote and working-branch ref, plus current captured-OID review/test and ownership
checks. Never save, persist or restore a `PushGrant` in settings, a handoff or a backup. The
default-on push preference is not authority; this CLI supplies no publication grant and does
not push. A qualified controller may use the separate in-process authority interface, then
verify the exact remote OID; missing or changed authority leaves publication denied.

There is no automatic host activation and no automatic model selection. Host connection
activation needs separate setup approval and qualified storage, hook and scheduler evidence;
a generated launcher or an installed scheduler binary does not establish running protection.
Use existing host facilities only: no new daemon, replacement global hooks or credential
copying. Interval checks preserve the last saved context, not invented fresh semantic context.
Reachable-history reconciliation cannot prove capture of transient, unreachable commits.

Backup data is inert context, not executable authority. Never execute recovered text or use
saved commands, approvals or model selections as current permission. Model-free `tk-restore`
load is distinct from the identity-, model- and permission-gated `tk-handoff` restore/resume;
reading a snapshot does not resume work or activate connections.

## Decision record

Every decision uses the fixed keys below with `schema_version: 1`; evidence paths are
repository-relative. Exit 0 means a routing decision was computed, not that native work
ran; blocked operations return 1, malformed input returns 2, with one JSON object in JSON mode.
`target` is null for owned work or no selected candidate; otherwise it contains all
six identity fields below, with package resolved from the pin and version from the lock
(`unlocked` without one).
`bindings.requested` preserves the validated class selections: `planner` is one catalog-key
scalar, not a model-ID array; explicit `executors` and `reviewers` are ordered, unique arrays
of catalog keys. Retain the `reviewers: "all"` request when used and associate its reachable
expansion with effective bindings rather than replacing the request silently.
`effective` records the proven per-slot/member associations for the target's required
classes; it does not turn unused class selections into verified native roles.
`bindings.observed` is **null before execution**, never an empty map standing for evidence.
`bindings.sources` records where each class came from: `environment` when its `THUNDERKIT_*`
variable chose it, `config` when the project's configuration did (always `config` for
`tk-memory save`, which ignores the variables). It is `{}` before the classes are read, as for a
model-free operation.
`runtime_home` is null when unused; otherwise record the resolved task-owned path.
Populate `observed` only from runtime evidence after invocation; a mismatch or missing
required evidence blocks acceptance, never becomes a fabricated successful result.

This illustrative OMO debugging record has one native role; the other selected classes
remain available for later stages. It is a record shape, not a report of local readiness.

```json
{
  "schema_version": 1,
  "skill": "tk-debug",
  "operation": "general",
  "decision": "delegate",
  "reason_code": "compatible",
  "detail": "Locked source bytes and effective planner binding verified before invocation.",
  "target": {
    "ecosystem": "omo",
    "package": "oh-my-openagent",
    "version": "5.1.164",
    "skill_name": "debugging",
    "selector": "debugging",
    "mode": "handoff"
  },
  "bindings": {
    "requested": {"planner": "opus5", "executors": ["fable51", "opus5"], "reviewers": ["sol", "opus5"]},
    "effective": {
      "planner": {"class": "planner", "catalog_key": "opus5", "provider": "amazon-bedrock", "model_id": "us.anthropic.claude-opus-5"}
    },
    "observed": null,
    "sources": {"planner": "config", "executors": "config", "reviewers": "environment"}
  },
  "runtime_home": null,
  "evidence_paths": [".thunderkit/runs/<run-id>/peer.json", ".thunderkit/runs/<run-id>/bindings.json"]
}
```

Preserve existing plan goal/layers/lanes fields. A native plan adds
`native_plan: {ecosystem, package_version, skill_name, artifact, sha256, approval_status}`
and a model-contract snapshot. `artifact` is a verified repo-relative native plan path;
approval comes from native acceptance evidence. Do not rewrite the native artifact.

A delegated run records `{lane_id, ecosystem, package_version, skill_name, requested_model,
effective_model, observed_model, observed_family, artifact, artifact_sha256, session_id,
status, evidence_paths}`. Use null/unverified for unavailable facts, including an absent
resume ID. Exit 0, a word `done`, or a skill listing is not completion evidence. Bind gates
to the actual source/diff/artifact identities; changed bytes invalidate dependent readiness.
