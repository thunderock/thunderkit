# Dependencies

Thunderkit is an OpenCode 2 plugin with one runtime dependency, oh-my-openagent (OMO). One plugin
entry loads Thunderkit's skills and runs OMO's OpenCode 1.x runtime through a bridge that Thunderkit
owns. **Thunderkit is MIT; installing it installs oh-my-openagent under SUL-1.0.**

The registry [`skills/references/dependencies.json`](skills/references/dependencies.json) records the
host and its dependency, the OMO skills each Thunderkit skill may delegate to, the files each of those
targets loads, and each skill's owned fallback. What the bridge carries of OMO is recorded in
`opencode/bridge/mapping.json`, and the `thunderkit_status` tool reports it.

## oh-my-openagent

| Package | Version | License | Source |
|---|---|---|---|
| `oh-my-openagent` | exact pin in `package.json` `dependencies`: the npm `latest` Thunderkit tested | SUL-1.0 | [code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) |

`oh-my-openagent` depends on `oh-my-opencode` at the identical version; the runtime and the skills
ship in `oh-my-opencode`. Thunderkit ships none of OMO's files: your package manager fetches both from
npm when OpenCode installs Thunderkit. Thunderkit follows OMO's `latest` dist-tag, never `beta`.

### License

Thunderkit's MIT license covers Thunderkit only; it does not relicense OMO or grant rights OMO's
license withholds. OMO's Sustainable Use License (SUL-1.0) lets you use or modify OMO only for your
own internal business purposes or for non-commercial or personal use, and distribute it only free of
charge for non-commercial purposes. Those limits apply to everyone who installs Thunderkit. Read OMO's
`LICENSE.md` (in the installed `oh-my-opencode` package and in OMO's repository) before installing.

### Telemetry

Thunderkit leaves OMO's own telemetry at OMO's default: OMO reports a daily-active event to PostHog
(`us.i.posthog.com`), identified by a hashed install or device id. Thunderkit itself sends no
telemetry. To turn OMO's off, start OpenCode with `OMO_DISABLE_TELEMETRY=1` in its environment (OMO
also honours `DO_NOT_TRACK=1`). Thunderkit's own tests run with `OMO_DISABLE_TELEMETRY=1`.

## Install

```sh
opencode plugin add thunderkit@latest

# the same command through Thunderkit's npm CLI
npx thunderkit install
```

OpenCode's configuration then lists `"plugins": ["thunderkit@latest"]`. OMO comes with it: do not
list `oh-my-openagent` or `oh-my-opencode` beside `thunderkit` (oh-my-opencode-slim, the user's own
plugin, may be listed with the `orchestrator` option below). With `oh-my-openagent` listed as well,
OMO's own OpenCode 2 entry loads beside the bridge without its runtime; `thunderkit_status` warns about
it, and every agent, tool, command, skill and MCP server still appears once. Remove that entry.

| Surface | Requirement |
|---|---|
| The plugin | OpenCode 2 (CI tests 2.6.6 and 2.6.7) |
| The skills' local helpers (resolver, model configuration, preflight, recovery) | Python ≥3.11 |
| `npx thunderkit` (install, list, deps, peers) | Node ≥18 |

At start OpenCode installs the plugin and OMO, registers Thunderkit's skills, then loads OMO: its
agents, tools, commands, skills and MCP servers. OMO's agents get OpenCode's default model and
providers once OpenCode lists them, a moment after start; a prompt or one of OMO's commands sent before
that waits for them (up to 10 seconds). OMO's default agent (Sisyphus) replaces the default agent you
configured, because OpenCode 2 gives plugins no way to read your agent settings; choose another agent
per session when you want one.

With the plugin option `{"orchestrator": "slim"}` (the README's
[Install](README.md#two-choices-of-orchestrator) section shows the entry), Thunderkit registers its
skills and `thunderkit_status` only, beside the user's own oh-my-opencode-slim, and never loads OMO:
OMO stays installed as the dependency, and the skills run their Thunderkit-owned procedures in place of
their OMO handoffs ([Fallback and ownership](#fallback-and-ownership)). With oh-my-opencode-slim listed
and no option, both orchestrators load side by side; the server log (once) and `thunderkit_status`
warn about it.

### OMO's configuration

OMO reads its own files, as on OpenCode 1.x: `~/.omo/omo.jsonc` (or the directory `OMO_HOME` names),
then each `.omo/omo.jsonc` from the farthest ancestor of the project directory to the nearest. Settings
OMO keeps for OpenCode only, such as `disabled_agents`, `disabled_hooks` and `disabled_mcps`, go under
`"[opencode]"`; OMO rejects them at the top level:

```jsonc
{
  "[opencode]": { "disabled_agents": ["oracle"] }
}
```

### Display the dependency facts

```sh
npx thunderkit deps
npx thunderkit deps --json
npx thunderkit peers --host opencode   # resolves OMO's npm latest; prints, never installs

# Existing checkout: no npx package retrieval
node bin/thunderkit.js deps --json
```

`deps` prints the registry's host and dependency records; it runs no installer, doctor or model.
`npx thunderkit list` lists the skills the plugin registers.

## Staying on oh-my-openagent's latest

Thunderkit pins the exact OMO release it tested. A scheduled workflow (`omo-follow.yml`, every 6
hours) tests each new OMO `latest` with the offline suite, the bridge's end-to-end tests and the
conformance check that every OMO surface has a state in the bridge's mapping. When every check passes,
it commits the pin bump to `master` and dispatches the Release workflow, which publishes a Thunderkit
patch release. When a check fails, it opens an issue with the failing checks and Thunderkit stays on
its tested pin; a new OpenCode release that fails the bridge's end-to-end tests opens an issue too.

OpenCode updates a `thunderkit@latest` entry on startup and every 24 hours and reloads it; if the new
version fails to load, the previous one keeps running. So a new OMO `latest` reaches users within the
job interval plus a day. OpenCode updates the plugin, not its dependencies: OMO moves only with a
Thunderkit release. `opencode plugin check` reports a newer release and `opencode plugin update`
installs it at once; an exact entry (`thunderkit@<version>`) stays pinned.

OMO's own update checker stays off under the bridge, so the release Thunderkit pinned is the one that
runs. When OMO's npm `latest` differs from the running release, `thunderkit_status` names both and
says Thunderkit adopts the newer one only once the follow checks pass; it reports "latest unknown" when
the registry does not answer within about 3 seconds.

## The bridge

OMO is written for OpenCode 1.x's plugin API; OpenCode 2 runs plugins on a new one. The bridge loads
OMO's runtime and carries each part of it to OpenCode 2:

- OMO sees OpenCode 1.19.6, the last 1.x release, whose plugin surface the bridge reproduces.
- OMO's tools replace OpenCode's tools of the same name, as they did on 1.x: `glob`, `grep` and `skill`, and OMO's `task` replaces OpenCode 2's `subagent`. OMO's `goal` command replaces OpenCode's. The server log names each replacement.
- Every tool the bridge registers is offered to the model directly, outside OpenCode's Code Mode.
- OMO's own HTTP clients reach a loopback responder of the bridge that answers 404 to every route, so OMO falls back to what the bridge serves in-process; nothing of OMO's calls OpenCode 2's server.
- Credentials come from OpenCode 2's providers, handed to OMO in memory as OpenCode 1.x did; the bridge never reads `auth.json` and writes no key to OMO's provider cache.
- OMO's runtime fallback: once its attempts are spent, OpenCode 1.x went on retrying the last model; the bridge stops the session and shows an error naming the models tried (a toast and a server log line), so no model of the chain is asked twice.
- During a fallback walk the bridge puts OpenCode 2's own retry of a refused model off to at least 2 s (OpenCode's session `retry` hook), so a provider asking for a retry at once (`retry-after-ms`, `retry-after`) still leaves OMO time to prompt the next model and the bridge time to end a spent chain first. Another plugin whose `retry` hook runs after Thunderkit's and sets the delay itself can shorten that again.
- Every agent walks the chain OMO's configuration gives it: under `"[opencode]"`, `agents.<name>` with `model` (the model OpenCode runs the agent on) and `fallback_models` (or `models`, or its `category`'s `fallback_models`), while `runtime_fallback` is on. Name the `model` too: OMO reads `model` and `fallback_models` as one list whose first entry is the agent's model. A session whose agent has no chain keeps OpenCode's own retry of its model, and so does a refusal during compaction.
- OMO's runtime fallback walks only the agents its resolver names: its own agents and OpenCode's `general`, `build` and `plan` (a name holding one of those as a word reads as that one, so an agent named `docs-plan-checker` gets `plan`'s chain). For every other agent, from OpenCode's `agents` configuration or an agent file (`mode: subagent` or primary, as installers of agent sets write them), the bridge walks the chain itself: it stops the refused request and prompts the session again on the next model with the turn's last user message and the same agent, one request per model, within `max_fallback_attempts`, then ends a spent chain with the same error. It reads OMO's configuration files as OMO does; when the environment sets an agent directory (`OMO_CODING_AGENT_DIR`), the configuration names models through its `models` catalog, a file does not parse, or an agent distributes its models round robin, the server log says why and those agents keep OpenCode's own retry. While `task.allowedProviders` is set, OMO keeps a delegated session's chain to the providers it allows; the bridge does not walk the delegated sessions of these agents then, and they keep OpenCode's own retry.
- Permissions: OpenCode 2 adds the global `permissions` of its configuration to every agent after the agent's own rules; the bridge puts each OMO agent's own rules after them again, as OpenCode 1.x ordered them, so a global rule (such as an `ask` for every call) does not loosen the denies of oracle, explore and OMO's other read-only agents. Rules you give an agent under `agents.<id>.permissions` still come after them and decide.

### What the bridge carries

| OMO area | State | Notes |
|---|---|---|
| Agents (`config` hook) | partial | OMO's agents with their prompts, models, variants, permissions and settings, and its default agent; OMO never sees your own agent, command, MCP or skill entries |
| Skills | bridged | OMO's bundled skills and the ones its configuration publishes, served by OMO's `skill` tool beside Thunderkit's |
| Tools and `tool.definition` | bridged | OMO's tools, with `interactive_bash` when tmux is on `PATH` |
| Tool hooks (`tool.execute.before`, `tool.execute.after`) | bridged | they act on OpenCode's own tools too; `read` keeps OpenCode 2's output layout (unavailable to OMO's read enhancer) |
| Prompt and request hooks (`chat.message`, `chat.params`, `chat.headers`, system and message transforms) | bridged; `chat.message` partial | a model or variant switch applies within the session's provider only |
| Events | bridged | OpenCode 2's events become the 1.x events OMO reads, sessions with their permission rules; message removals (reverts) are unavailable; 1.x's newer `session.next.*` events and `session.stop` are absent, as on 1.19.6, which does not publish them by default |
| Session reads and prompts (`session.*` client calls) | bridged | answered from a transcript of the events since the server started |
| Todos (`todowrite`, `todoread`, `session.todo`) | bridged | kept in Thunderkit's plugin storage per session and deleted with the session |
| Commands (`command.execute.before`) | partial | OMO's commands are OpenCode commands; the hook runs for OMO's commands, not OpenCode's own |
| MCP servers | bridged | your same-named server keeps your entry |
| Subagents and background tasks | bridged | tmux child-session and team-mode panes are unavailable (OpenCode 2 has no `attach`) |
| Toasts (`tui.showToast`) | bridged | shown by the terminal UI and written to the server log |
| Compaction (`experimental.session.compacting`, `session.summarize`, autocontinue) | bridged; `session.summarize` and autocontinue partial | OpenCode compacts with the session's model |
| Configuration read (`config.get`) | partial | answers only OpenCode's default model |
| `model.list` | absent | OpenCode 1.19.6's plugin client had none either |
| OMO's update checker | partial; self-update and model capabilities unavailable | off: the bridge writes OMO's provider cache from OpenCode's providers, and OMO neither updates itself nor refreshes its model capabilities |

### Status

Ask the agent to run the `thunderkit_status` tool. It reports the OMO release the bridge runs (version
and gitHead), the state of each OMO surface with its reason, warnings, every known difference from
OpenCode 1.x, and what the bridge logged that you need to know: MCP servers, the loopback responder,
prompts not sent, replaced tools and commands, and skills. With `{"section": "tools"}` it lists every
tool OpenCode serves with a digest of its definition. The states:

| State | Meaning |
|---|---|
| `bridged` | OpenCode 2 carries it the way OpenCode 1.19.6 did |
| `partial` | carried, with the differences its reason names |
| `unavailable` | OMO uses it and the bridge cannot carry it on OpenCode 2; the reason says what is lost |
| `absent` | OpenCode 1.19.6 did not offer it either, so OMO takes its 1.19.6 path |
| `unmapped` | a surface of the running OMO that the mapping does not name |

An unmapped surface is never dropped silently: status and the server log report it, and the
conformance check that gates every pin bump fails on it. Status also warns when `oh-my-openagent` is
listed as a plugin beside Thunderkit and when the running OMO is not the release the mapping describes.

### The project lock

Skills with an OMO target (tk-map, tk-research, tk-learn, tk-plan, tk-execute, tk-verify-work,
tk-debug, tk-handoff) delegate only with a project lock that matches the OMO OpenCode loaded. The
`thunderkit_lock` tool writes it:

- Consent: the input is `{"consent": true}`, sent only once you agreed. Anything else writes nothing and answers why.
- Where: `.thunderkit/peers.lock.json` in the project directory (the repository); outside a repository, in the directory OpenCode runs in. It creates `.thunderkit/` when missing.
- What it records: OMO's package and version, the release's gitHead (taken from the registry when Thunderkit pinned it), the install root and the SHA-256 of every file of the OMO skills Thunderkit delegates to. A stale lock is replaced. The answer lists what it recorded; `notInstalled` names a delegated skill the install lacks.
- Refusals: the installed OMO is not the version OpenCode loaded (restart OpenCode), its skills package is not the expected one, none of the delegated skills is installed, or the running release is not the one the bridge's mapping describes (its gitHead is unknown).
- The lock is machine-local: it names this machine's install paths and digests. The tool does not add it to `.gitignore`; keep it out of commits yourself.

Without a lock a skill's resolver falls back with `peer_unlocked`; with a stale one, with
`version_mismatch`. Lock again, with consent, after Thunderkit updates.

### Known differences from OpenCode 1.x

`thunderkit_status` lists each of these under its own key.

- Models: a model you configure that models.dev does not know gets OpenCode 2's default limits (context 200000, output 32000) and capabilities (image input on), so OMO caps its agents on it at 32000 output tokens, counts preemptive compaction against 200000 and treats it as image-capable. Set the model's `limit` and `modalities` in OpenCode's configuration; that fixes OpenCode and OMO alike.
- OMO's provider cache is written from OpenCode's providers and models after each start, one cache per user as on 1.x: the first start in a fresh environment runs without OMO's model filtering, later starts with it. OMO uses the model-capabilities snapshot its release bundles.
- A command's agent and model stay on the session afterwards (OpenCode 2's own behaviour), and so does an agent switch from one of OMO's prompts. OpenCode's own configured commands that name one of OMO's agents cannot be held at start: sent in the first moment, they keep the model OpenCode resolved for that agent before OMO's configuration ran again.
- OMO's `task` replaces `subagent`, and each `subagent` permission rule, yours included, is followed by the same rule for `task`, so your `subagent` rules govern OMO's `task`.
- OpenCode's in-app browser plugin (`opencode.browser`) denies the `browser` skill to every agent, after your own permission rules, so OMO's `browser` skill answers "Permission denied" and a `permissions` rule cannot allow it. To use OMO's, turn that plugin off: `"plugins": ["thunderkit@latest", "-opencode.browser"]`.
- OMO's `skill` tool also serves OpenCode 2's own skills without a file (`opencode`, `report`) by name, after the same permission check; its description lists only skills with a file, so a model learns of those from OpenCode's skill listing. OMO's skill wins a name clash.
- OpenCode's `skill.use` and `mcp.use` policies apply to OMO's skills and MCP servers as to your own; OMO's built-in skills without a file are outside `skill.use`.
- A stopped OMO tool call ends at once as an error: a tool that would have returned a partial result on stop loses it.
- OMO's hooks read edit failures in 1.x wording (the model still reads OpenCode's own); other native output, such as `read`'s, keeps OpenCode 2's layout.
- Commands: subtask commands are refused with a logged reason (none of OMO's is one by default); `@file` references in a command template are not attached (OpenCode 2's own runner does not attach them either); template shell commands run with `$SHELL`, else `/bin/sh`.
- Subagents: for each finished OMO child session OpenCode 2 also sends its own `<background-result kind="subagent">` notice and wake, so the parent's model sees two messages per child. tmux child-session panes are unavailable; `interactive_bash` works.
- MCP: a server in OMO's disabled list is absent from `opencode mcp list`, as on 1.x; define it as disabled in OpenCode's own configuration to see it listed as disabled. A server of the same name in your OpenCode configuration keeps your entry: OMO's disabled list no longer removes it, and servers OMO loads from plugins no longer override it.
- Toasts: OMO's toasts show in the terminal UI and the server log. Toasts sent while no terminal UI listens are not replayed (the log keeps them); OpenCode shows one toast at a time, so toasts sent together replace each other; each terminal UI shows only its own project's toasts. The missing-folder `Skill load error` toasts come from OMO's own skill discovery.
- Compaction: OpenCode 2 continues its own automatic compactions without asking OMO's autocontinue hook; an OMO agent's `compaction.model` is not applied, since OpenCode compacts with the session's model; OMO's `summarize` may return before the continued run ends; a prompt OMO's compacting hook sets in place of OpenCode's summary instruction is not used.
- Sessions: OMO's session reads come from a transcript of the events since the server started, so `session_read` of an older session reports "Session not found"; `session_list` also lists OpenCode 1.x sessions left in OpenCode's data directory.
- OMO reads OpenCode 1.x's `auth.json` from OpenCode's data directory while it starts (only which credential types it holds). OpenCode 2 keeps no such file; delete one 1.x left once you no longer use 1.x.

## Models remain the user's choice

[`models.json`](skills/references/models.json) defines the model catalog. Every model runs through
OpenCode, as the provider and model pair `opencode models` lists:

| Model key | Family | OpenCode provider and model |
|---|---|---|
| `fable51` | Anthropic | `amazon-bedrock` `us.anthropic.claude-fable-5-1` |
| `opus5` | Anthropic | `amazon-bedrock` `us.anthropic.claude-opus-5` |
| `sol` | OpenAI | `openai` `gpt-5.6-sol` |

All other models are unsupported by this catalog, not guessed aliases. `opus48` left the catalog; a
configuration that names it fails and names `opus5`, its replacement.

The three required choices are `classes.planner` (one key), `classes.executors` (a nonempty
unique list), and `classes.reviewers` (`"all"` or a nonempty unique list). No backend chooses
these for the user. `"all"` considers every catalog model, including those outside the other
classes; preflight reports unavailable optional candidates. Explicit selections must succeed,
and responding reviewers must independently meet `review_families_min` (at least two).
Two Anthropic models are still one family.

Native roles must honor the selected classes through effective OpenCode configuration, not prompt
labels. OMO `task()` has no model parameter; `load_skills` injects instructions, not model bindings.
A configuration change or restart remains an operator action, not proof that an existing root session
switched models. Native internal critique is not automatically an independent cross-family review.

## Fallback and ownership

The resolver returns `delegate`, `owned`, `fallback`, or `blocked`. It validates configuration,
operation, source identity, the locked version and required file bytes, the OMO tools the bridge
registered, effective model bindings and safety boundaries before a native invocation. A successful
resolver exit means a routing decision was computed, not that work completed.

- **Owned:** no target is declared, or `delegation: "off"` disables native invocation.
- **Fallback:** the lock is missing or stale, OMO's files or tools do not match, or the evidence is insufficient, and the skill's documented Thunderkit-owned procedure can meet the same constraints.
- **Blocked:** no compliant procedure can honor explicit models, review families or safety requirements. Report what is missing; never silently substitute a model.

A bounded native component returns findings while Thunderkit owns the stage. A full planning
or execution handoff has one native owner, retaining its native artifacts and approvals;
execution remains a separate approved stage. Completion checks use actual model identities,
artifact/diff identities and genuine session evidence. Missing resume IDs stay explicitly
unavailable. Changed artifacts invalidate dependent gates, and uncertain in-flight timeouts
do not authorize duplicate execution or a competing fallback loop.

OMO execution must honor an explicit no-push/no-PR/no-publish/no-merge-to-master boundary and
stop at verified commits on the named feature branch; omitting delivery flags alone is not
enough. See the [delegation contract](skills/references/delegation.md) for full gates.

## Recovery and checkpoint connections

Recovery and preservation helpers are Thunderkit-owned, model-free software, not native-peer
workflows. `tk-restore` load/preview/export uses Python ≥3.11 and supported Linux/POSIX no-follow
filesystem operations; bundled-history verification/export additionally needs local Git and
bounded writable scratch. Recovery can read an explicit snapshot without the original checkout
or model config. Export and checkpoint writes each require their own explicit approval.
See the [recovery and preservation guide](README.md#recovery-and-preservation) for actual commands.

`checkpoint_cli.py preview`, `setup` and `resume-setup` are project-only. Setup writes inert
private settings and a first verified snapshot, not host connections or publication authority.
`resume-setup` needs fresh approval for the exact failed local claim with unchanged scope and
ownership evidence; it is not an adoption or cleanup command. Retain the actual successful
setup stdout using `umask 077` in a new user-owned mode-0600 file outside capture sources.
`--setup-result` requires that exact successful `SetupResult` JSON, not a fabricated example,
serialized executable grant or saved approval. See the
[setup and receipt commands](README.md#preview-project-setup-and-capture-a-checkpoint).

`capture --scope global --global-config` supports independently approved global files with an
exact identity, matching backup root and a selected subset of `global.approved_sources`.
Global capture has no project root, branch history or push. Its versioned nested policy must
validate too; see the [global settings example](README.md#capture-an-independently-approved-global-scope).
`global-setup` records actual storage qualification and a verified snapshot. Preserve its
successful private JSON stdout for `global-preview` and separately approved `global-install`.
The global wrapper pins the selected interpreter/helpers, source subset, policy and backing
identity; it installs no Git hook and launches no subprocess during a tick. `global-remove`
requires fresh approval and confirms removal of the owned schedule before deleting its
unchanged private integration files. Snapshots and preexisting cadence state survive.
Both scheduler qualification flags below are required. Changed or disabled global policy
refuses capture; reconfiguration requires reviewed reinstall. See the
[global schedule commands](README.md#configure-an-independent-global-schedule).

`host-preview` and separately approved `host-install` bind the exact unchanged setup scope
and recorded storage identity, verified snapshot and explicit trusted `--python`. A replaced
store is refused without requalifying the replacement. Installation activates only the
repository-local `reference-transaction` hook; foreign hooks and external hook managers are
refused, not replaced. `schedule-preview`, `schedule-install` and `schedule-remove` use an
explicit trusted `--crontab` and require both `--service-qualified` and `--exclusive-writer`,
backed by actual operator evidence of a qualified running service and exclusive-writer
authority. Binary presence and those flags alone do not establish these conditions.
The driver preserves unrelated crontab bytes with read/compare-and-swap replacement.

Remove the schedule before `host-remove`; both removals require fresh approval and reload
private ownership records. Retain blocked/uncertain ownership state for inspected recovery;
do not delete it to force success. Changed files and snapshots are not cleanup targets.
Portable `backup.enabled: false` is checked at the installed project host boundary and stops
capture without removing the connection. Other installed settings remain frozen and need
reviewed reinstall. See the [host commands](README.md#host-connections-require-separate-qualification)
and [schedule/removal commands](README.md#preview-install-and-remove-the-project-schedule).

A generated periodic command is not scheduler activation or observed idle coverage. Loading a
skill creates no authority or daemon activation; full host activation requires separate
approval and real qualification. No new daemon, replacement global hook manager, automatic
model selection or credential copying is part of this setup.

The [approved checkpoint controller exception](skills/references/delegation.md#approved-preservation-checkpoints)
does not relax native `delivery:disabled` or preparation-only `tk-ship`. A default-on push
preference cannot replace a fresh exact-repository/remote/ref `PushGrant` from current in-process
authority after the captured commit's review/test and ownership gates. Never save or restore
that grant. Ref-event capture and reachable-history reconciliation do not prove preservation of
transient unreachable commits; real storage durability and host cadence need separate evidence.

## Context cost and skill payloads

OMO loads its agents' prompts, tools and skills in-process, so a small Thunderkit skill does not
guarantee a small total prompt or a low runtime cost; no numeric context budget is specified here.
Discovery, loaded instructions, tools and companion references all affect context usage.

Each Thunderkit skill carries local copies of its owned references and helpers, not any upstream
catalog, so it runs from its own directory in the installed package. Keep project context committed
as described in the [README](README.md#project-memory--thunderkit).
