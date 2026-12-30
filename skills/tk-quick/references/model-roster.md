# Model Roster

[`models.json`](models.json) is the source of truth for model data; this roster is its human
reference. Skills resolve user-selected keys through the catalog rather than hardcoding IDs.

Model ids below are **public** provider ids only. thunderkit ships no private endpoints,
tokens, or org-internal routing.

## Machine-readable contracts

[`models.json`](models.json) is the machine-readable source of truth for model keys, provider
ids, portable harness mappings, families, and class cardinalities. [`config.schema.json`](config.schema.json)
defines the canonical project configuration and its recognized legacy mapping. The provider
ids below must match `models.json` byte-for-byte; keep the catalog and this human roster synchronized.
Every model runs through OpenCode: its `opencode` mapping is the provider/model pair that
`opencode models` lists.

Menus list catalog entries and annotate observed local availability, using `unknown` when not
probed. Listing choices requires no paid call and selects nothing. Use only documented harness
mappings; the catalog implies no undocumented effort choices.

## The fleet (today)

| Short name | Config key | Provider id | Harness(es) | Auth | Character |
|---|---|---|---|---|---|
| **Fable 5.1** | `fable51` | `us.anthropic.claude-fable-5-1` (OpenCode `amazon-bedrock`) | opencode | Bedrock bearer token (login-free) | Fast, cheap, wide. Breadth, retrieval, cleanup, exploration. |
| **Opus 5** | `opus5` | `us.anthropic.claude-opus-5` (OpenCode `amazon-bedrock`) | opencode | Bedrock bearer token (login-free) | Strongest coder on the critical path, login-free. Also a strong second reviewer. |
| **Sol** | `sol` | `gpt-5.6-sol` (OpenCode `openai`) | opencode | OpenAI login (ChatGPT or API key) | Different family. The cross-family reviewer. Best-effort (credit-capped). |

`Config key` is what `.thunderkit/config.json` stores; it is stable across provider renames.
`opus48` (Opus 4.8) left the catalog: it had no OpenCode mapping. A configuration that still
names it fails, and the error names `opus5`, its replacement.

> An unavailable explicitly selected model blocks dispatch. Report the failure and ask the user
> to choose another model; naming an automatic replacement does not make it an approved choice.

## The three model classes (what tk-router asks for)

Every run picks three classes. `tk-router` asks once per project and stores them in
`.thunderkit/config.json`:

| Class | Cardinality | Role | Example choice (requires confirmation) |
|---|---|---|---|
| **Planner** | exactly one catalog key | spec, discuss, plan, debug-reasoning | `opus5` |
| **Executors** | nonempty unique array of catalog keys | map, research, implement, docs-write | `["opus5", "fable51"]` |
| **Reviewers + verifiers** | `"all"` or a nonempty unique array of catalog keys | plan-check, review, verify, UAT, audit, docs-verify | `"all"` |

The planner is one best brain (planning is a single point of failure); executors are many hands
matched to lane weight (throughput); reviewers are every family (blind-spot coverage). A model
appears in more than one class — the strongest model plans *and* takes the heaviest execution
lane *and* reviews.

All three classes are required choices, not reader defaults. A blank or partial configuration
cannot pass by inheriting the examples above. `reviewers: "all"` considers **every catalog
model**, including models not selected as planner or executor. Preflight reports unavailable
optional candidates and forms the reviewer set from successful responses. Explicit selections
must all succeed, and the reachable reviewer set must independently meet `review_families_min`.
`opus5` and `fable51` are one `anthropic` family; `sol` is `openai`.

## Configuration readers and legacy previews

Canonical writes use `schema_version: 2` and `classes.planner/executors/reviewers`. Existing
`classes` configurations may omit the version. Only missing operational fields receive these
defaults **in memory**, without changing the file or replacing an explicit value:

| Field | Default when missing | Constraint |
|---|---|---|
| `schema_version` | `2` | Explicit canonical version must be integer `2` |
| `review_families_min` | `2` | Integer ≥2; booleans and floats are invalid |
| `max_layers` | `3` | Integer ≥1; booleans and floats are invalid |
| `frozen_paths` | `[]` | Literal repository-relative POSIX paths |
| `ecosystems` | `["omo"]` | Unique list containing `omo`; `[]` disables delegation. Readers drop any other entry with one warning, without changing the file |
| `delegation` | `"auto"` | `"auto"` or `"off"` |

`decided_at` is optional for readers. Preserve a supplied string, including an empty string;
never fabricate a date or placeholder. The choice writer records the user's decision date.

Only a complete, valid legacy `models` object is recognized:

| Legacy field | Normalized field |
|---|---|
| `models.plan` | `classes.planner` (one catalog key) |
| `models.critical_path` | `classes.executors` (wrap the one catalog key in an array) |
| `models.review` | `classes.reviewers` (retain `"all"` or a nonempty unique catalog-key array) |

Legacy input may omit `schema_version` or specify integer `1` or `2`. Preserve known operational
fields and any supplied `decided_at`, and return a migration warning with the normalized preview.
Saving the preview requires the user's normal config-write approval; reading it never saves it.

Reject mixed `models`/`classes`, incomplete roles, unknown model keys, malformed choices, and
unknown object keys at the root or inside `classes`/legacy `models`. `critical_model` and
`review_families` are not supported aliases. Reject duplicate JSON keys before constructing
dictionaries, and reject non-finite numbers (`NaN`, `Infinity`, `-Infinity`, or numeric overflow).
Reject repeated model keys in class arrays and duplicate ecosystems rather than deduplicating.

Frozen paths must be nonempty and use forward slashes. Reject absolute paths, Windows drive
prefixes, any `..` segment, backslashes anywhere, and ASCII controls (U+0000–U+001F or U+007F).
Do not expand `~` or environment variables. `src/config.json`, `src/my file.py`, `.`, and `./src`
are relative paths; `src/../outside`, `C:relative`, and `src\config.json` are invalid.
Invalid input must produce an actionable error before any subprocess starts.

**Environment overrides.** Three variables replace a class for the process whose environment
sets them, without changing the file:

| Variable | Replaces | Value | Example |
|---|---|---|---|
| `THUNDERKIT_PLANNER` | planner | One catalog key | `sol` |
| `THUNDERKIT_EXECUTORS` | executors | Comma-separated catalog keys, order kept | `opus5,fable51` |
| `THUNDERKIT_REVIEWERS` | reviewers | `all` or comma-separated catalog keys | `sol,opus5` |

Whitespace around the value and around each item is ignored; an unset or empty variable selects
nothing. Precedence is per class: a set variable replaces that class, and every class whose
variable is unset comes from `.thunderkit/config.json`. With all three set, the project's own
`.thunderkit/config.json` may be absent, and while it is absent the resolver's `--config` may be
omitted. Operational fields never come from the environment; they come from the file or the
in-memory defaults above.

In a session, the variables come from the environment of the OpenCode server that loads
Thunderkit. By default a plain `opencode` attaches to OpenCode's background service, starting it
when none runs, and the service keeps the environment it started with: a variable set on a later
`opencode` command does not reach it, while one in the environment of the command that starts it
holds for every session attached to it. Defaults therefore belong in the environment the service
starts with (`opencode service set env THUNDERKIT_PLANNER sol` stores one, applied at the service's
next start).
A session gets its own classes only from a server it starts itself, such as
`THUNDERKIT_PLANNER=sol opencode --standalone` or `opencode serve`; for a server started that
way, an empty value clears an inherited default.

A legacy `models` configuration is converted first and must still be complete and valid, even
for a class a variable replaces; the variables then apply per class. In a `classes`
configuration, a class the environment replaces is not read, and every class must come from the
file or the environment. A variable that fails validation produces an error naming it: an
unknown key, a retired key (the error names its replacement), an empty list item, a duplicate,
a comma in `THUNDERKIT_PLANNER`, or `all` mixed with keys.

Nothing writes an environment class to `config.json`. `tk-memory save` validates its candidate
file alone and ignores the variables, so keeping an environment choice means saving its explicit
values with the user's normal approval. The resolver records where each class came from in
`bindings.sources` (`{"planner": "environment"|"config", ...}`, or `{}` when no classes were
read); `tk-test` reports the same mapping as `class_sources`.

## Work type → routing

| Work type | Class | Preferred within class | Why |
|---|---|---|---|
| **Route / classify** (tk-router) | planner | Opus 5 | Routing is reasoning; get it right once. |
| **Spec / discuss / plan** (tk-spec, tk-discuss, tk-plan) | planner | Opus 5 | Load-bearing; one best brain. |
| **Repo recon / research** (tk-map, tk-research) | executors | Fable 5.1 | Wide, mechanical, cost-sensitive — fan out. |
| **Critical-path implementation** (tk-execute) | executors | Opus 5 | The hardest lane wants the strongest coder. |
| **Breadth / cleanup / docs write** (tk-execute, tk-docs) | executors | Fable 5.1 | Parallel-wide, cost-sensitive. |
| **Plan-check / review / verify / UAT / audit** (tk-review, tk-verify-work, tk-audit) | reviewers | Sol + Opus 5 | ≥2 families; at least one ≠ author. |
| **Verification commands** (tk-review evidence half) | reviewers | Fable 5.1 | Running commands is cheap. |

**tk-router asks the user for the three classes before dispatching**, then assigns each work
type within its selected class and reports the pick. The preferences above never override a
user's selections or authorize substitution when a selected model is unavailable.

## OpenCode dispatch reference

thunderkit runs lanes through OpenCode's CLI (no private orchestrator). Each dispatch must
capture a **resumable id** so a stalled lane can be steered or resumed:

| Harness | One-shot dispatch (JSON) | Resumable id | Resume |
|---|---|---|---|
| **OpenCode** | `opencode run --format json -m <provider>/<model> "<prompt>"` | `sessionID` from the JSON events | `opencode run -s <session_id>`, after `opencode session export --sanitize <session_id>` finds it (`-s` starts a new session for an unknown id) |

Grant the executor every permission the lane needs before the dispatch (the project's OpenCode
permission configuration, or `--auto`, which approves what is not explicitly denied): a permission
denial in a non-interactive run repeats identically on retry. Prove the grant with a scratch-edit
probe before the real dispatch on a fresh machine.

## Updating this file

When a provider renames a model, update its ID and documented harness mappings in `models.json`,
then synchronize **The fleet** table. Keep its config key stable so existing user choices are
preserved. When a model leaves the catalog, list its key under `retired` in `models.json` with the
key that replaces it, so a configuration that names it fails with that replacement. Add a row to
the project decision log (`.thunderkit/DECISIONS.md`) noting the swap.
