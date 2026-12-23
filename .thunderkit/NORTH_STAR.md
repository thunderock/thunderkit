# thunderkit — Project North Star

The project-scoped north star for building **thunderkit itself**. (thunderkit's product thesis
lives in the repo-root `../NORTH_STAR.md`; this file is the *project memory* that `tk-memory`
maintains — dogfooding the skill on its own repo.)

## Goal

Ship and refine an opinionated, public, secrets-free OpenCode 2 plugin whose skills split big-repo
work into parallel lanes and route each to its best model, with oh-my-openagent run through
Thunderkit's own bridge — plus a static docs site generated from the skills.

## Must never break

- **Public + secrets-free.** No proprietary IP, internal endpoints, tokens, or employer/work-repo
  names. The CI leakage gate enforces this.
- **One plugin.** `opencode plugin add thunderkit@latest` installs the skills and Thunderkit's
  single runtime dependency, oh-my-openagent, pinned to the `latest` release Thunderkit tested.
  The npm CLI in `bin/thunderkit.js` adds the plugin, lists the skills and prints dependency
  facts. Each skill carries its owned support files.
- **User-selected model classes.** The planner, ordered executors and reviewers remain
  authoritative across backend changes; unavailable explicit selections block dispatch.
- **Model-id indirection.** Skills use stable catalog keys. `skills/references/models.json`
  defines IDs, families and supported harness mappings; the roster is its human reference.
- **Tests + site stay green offline.** Python stdlib helpers and Node built-ins; `make run_tests`
  needs no network. The npm CLI needs Node ≥18; the local Python resolver/model helpers need
  Python ≥3.11. The bridge's end-to-end tests (`make e2e`) run apart, with the network.
- **Verified preservation.** Capture unfinished files, saved context and unpublished commits
  before risky transitions and at regular intervals; expose partial or failed protection.
  A local commit or same-disk snapshot alone is not machine-loss protection.

## Preservation boundary

Only the checkpoint controller may perform a checkpoint push with current authority, bound to the
exact repository, remote and working-branch ref, with remote commit readback.
Native workers remain delivery-disabled; tk-ship remains preparation-only. This grants
no force, tags, PR, release, merge or default-branch writes.
Protected-branch writes are forbidden, even when the branch is not the default.

An existing host may supply periodic and commit-event execution after explicit setup approval;
never replace global hooks or suppress their checks, and introduce no new daemon. Installation
of a skill does not activate a hook, scheduler or real backup destination. Approve project/global
source scopes separately, exclude credentials and private runtime databases, and never restore
permissions or execute commands from recovered context.

## Architecture

Thunderkit owns lifecycle policy, portable project context, user choices, independent
cross-family review and completion gates. OpenCode 2 is the only host and oh-my-openagent the only
dependency: `skills/references/dependencies.json` declares the oh-my-openagent targets skills may
delegate to, and `opencode/bridge/mapping.json` records what the bridge carries of each
oh-my-openagent surface, so none is dropped silently.

The pin, the license, the update path and the bridge's known differences are documented in
`../DEPENDENCIES.md`. Loaded provenance (the project lock), the tools the bridge registered,
effective model bindings and safety controls must qualify each operation before delegation. A
missing or stale lock gets a named portable fallback only when the same model and evidence
requirements can be honored; otherwise work stays blocked. One native handoff owns its scoped
workflow, with no competing Thunderkit execution loop.

## Out of scope (v1)

- UX / SEO / design / payments / telegram breadth.
- A new runtime scheduler or automatic host reconfiguration. Explicitly approved connections to
  existing host facilities follow the preservation boundary.
- Coupling lane execution to any private orchestrator.

## Done looks like

- 22 skills with relocatable owned references/helpers, all passing the frontmatter validator.
- `opencode plugin add thunderkit@latest` installs the plugin; `thunderkit_status` reports zero
  unmapped oh-my-openagent surfaces for the pinned release.
- Canonical `schema_version: 2` model classes preserve selections, reviewer-family requirements
  and frozen paths; backend availability never changes them silently.
- Site builds from frontmatter and the drift gate fires on mismatch.
- CI runs tests + leakage gate + site build, and the bridge's end-to-end tests.
- Refined together with Ashutosh, then pushed on his go-ahead.
