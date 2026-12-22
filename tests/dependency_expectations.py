"""Independent expectations for the native-peer contract tests."""

import re
from typing import Final

CHANNELS: Final = {"omo": ("oh-my-openagent", "dist-tag:latest")}
HOST_PEERS: Final = {"opencode": "omo"}
TARGET_ECOSYSTEMS: Final = frozenset({"omo"})
STATIC_PIN_FIELDS: Final = ("version", "integrity", "registry", "source_commit", "license_url")
OPERATIONS: Final = {
    "tk-router": ("route", ("bootstrap", "route")),
    "tk-test": ("preflight", ("preflight",)),
    "tk-ask": ("validate", ("validate",)),
    "tk-grill": ("interview", ("interview",)),
    "tk-spec": ("clarify", ("clarify",)),
    "tk-map": ("map", ("map",)),
    "tk-discuss": ("discuss", ("discuss",)),
    "tk-research": ("research", ("research",)),
    "tk-learn": ("research", ("research", "discover")),
    "tk-plan": ("plan", ("plan",)),
    "tk-execute": ("execute", ("execute",)),
    "tk-review": ("diff", ("diff", "plan")),
    "tk-verify-work": ("cli", ("cli", "api", "visual")),
    "tk-debug": ("general", ("general", "native-fault")),
    "tk-ship": ("prepare", ("prepare",)),
    "tk-docs": ("docs", ("docs",)),
    "tk-audit": ("audit", ("audit",)),
    "tk-memory": ("view", ("view", "save")),
    "tk-handoff": ("save", ("save", "restore", "lookup")),
    "tk-restore": ("load", ("load", "preview", "export")),
    "tk-fast": ("edit", ("edit",)),
    "tk-quick": ("quick", ("quick",)),
}
ROOT_KINDS: Final = {"omo": "package"}
SKILL_PREFIXES: Final = {"omo": "packages/shared-skills/skills"}
PEER_ROOTS: Final = {
    "omo": ("package", "node_modules/oh-my-opencode", "package.json", {"name": "oh-my-opencode"},
            "packages/shared-skills/skills/<skill_name>/SKILL.md"),
}
TARGET_KEYS: Final = frozenset({
    "ecosystem", "skill_name", "selector", "mode", "operations", "requires", "notes", "provenance",
})
NATIVE_ROLES: Final = {
    ("omo", "ulw-plan"): {
        "root": "planner", "explore": "executors", "librarian": "executors", "metis": "executors",
        "momus": "reviewers", "oracle": "reviewers",
    },
    ("omo", "ulw-execute"): {
        "root": "executors", "worker": "executors", "explore": "executors", "librarian": "executors",
        "gate-reviewer": "reviewers",
    },
}
SINGLE_CLASS: Final = {
    "tk-map": "executors", "tk-research": "executors", "tk-learn": "executors", "tk-verify-work": "reviewers",
    "tk-debug": "planner",
}
SHA256: Final = re.compile(r"[0-9a-f]{64}")
# Skill-local files of oh-my-opencode 5.1.164, listed by tools/omo_files.py from the pinned package and
# expanded to identity-root-relative paths below.
_LOCAL_COMPANIONS: Final[dict[tuple[str, str], frozenset[str]]] = {
    ("omo", "ulw-research"): frozenset({
        "AGENTS.md", "ATTRIBUTION.md", "references/deliverable-phase.md", "references/fact-ledger-grammar.md",
        "references/fact-ledger.md", "references/fidelity-claim-kinds.md", "references/markdown-blocks.md",
        "references/report-gates.md", "references/report-visualization.md", "references/research-collection.md",
        "references/research-delivery.md", "references/unit-rules.md", "scripts/claim-kinds.mjs",
        "scripts/claims-index.mjs", "scripts/cli-support.mjs", "scripts/contracts.mjs",
        "scripts/conversion-probe.mjs", "scripts/css-hiding.mjs", "scripts/css-lite.mjs", "scripts/design-spec.mjs",
        "scripts/entities.mjs", "scripts/entry-guard.mjs", "scripts/fact-commands-fill.mjs",
        "scripts/fact-commands-meaning.mjs", "scripts/fact-commands-polish.mjs", "scripts/fact-commands-verify.mjs",
        "scripts/fact-commands.mjs", "scripts/fact-derive.mjs", "scripts/fact-expr.mjs", "scripts/fact-fill.mjs",
        "scripts/fact-ledger-kinds.mjs", "scripts/fact-ledger-schema.mjs", "scripts/fact-ledger.mjs",
        "scripts/fact-locate.mjs", "scripts/fact-pairs.mjs", "scripts/fact-recompute.mjs",
        "scripts/fidelity-binding.mjs", "scripts/fidelity-brief.mjs", "scripts/fidelity-claims.mjs",
        "scripts/fidelity-csv.mjs", "scripts/fidelity-lexicon.mjs", "scripts/fidelity-originals.mjs",
        "scripts/fidelity-policy.mjs", "scripts/fidelity-records.mjs", "scripts/fidelity-snapshot-readability.mjs",
        "scripts/fidelity-sources.mjs", "scripts/fidelity-state.mjs", "scripts/fidelity-trace.mjs",
        "scripts/fidelity-value-unit.mjs", "scripts/fidelity-values.mjs", "scripts/format-extract-css.mjs",
        "scripts/format-extract.mjs", "scripts/gates-fidelity.mjs", "scripts/gates-figures.mjs",
        "scripts/gates-layout.mjs", "scripts/gates-static.mjs", "scripts/gates-structure.mjs",
        "scripts/gates-text.mjs", "scripts/html-foreign-object.mjs", "scripts/html-lite.mjs",
        "scripts/html-markup.mjs", "scripts/html-text-map.mjs", "scripts/layout-probe.mjs", "scripts/lexicon.mjs",
        "scripts/markdown-closers.mjs", "scripts/md-lite.mjs", "scripts/meaning-check.mjs",
        "scripts/number-grammar.mjs", "scripts/numerals.mjs", "scripts/outcome-start.mjs", "scripts/outcome.mjs",
        "scripts/particles-ko.mjs", "scripts/placeholder.mjs", "scripts/polish-apply.mjs", "scripts/polish-diff.mjs",
        "scripts/polish-project.mjs", "scripts/polish-rules.mjs", "scripts/rational.mjs", "scripts/raw-decode.mjs",
        "scripts/raw-locator.mjs", "scripts/repair-tracker.mjs", "scripts/report-tools-commands.mjs",
        "scripts/report-tools.mjs", "scripts/sentence-split.mjs", "scripts/source-commands.mjs",
        "scripts/source-refresh.mjs", "scripts/source-snapshot.mjs", "scripts/source-view.mjs",
        "scripts/sources-citation.mjs", "scripts/text-normalize.mjs", "scripts/text-similarity.mjs",
        "scripts/unit-algebra.mjs", "scripts/unit-errors.mjs", "scripts/unit-metadata.mjs", "scripts/unit-pairs.mjs",
        "scripts/unit-precision.mjs", "scripts/unit-rules-shapes.mjs", "scripts/unit-rules.mjs", "scripts/units.mjs"}),
    ("omo", "ulw-plan"): frozenset({
        "agents/openai.yaml", "references/full-workflow.md", "references/intent-clear.md",
        "references/intent-unclear.md", "scripts/plan-templates.mjs", "scripts/scaffold-plan.mjs"}),
    ("omo", "ulw-execute"): frozenset(),
    ("omo", "visual-qa"): frozenset({
        "AGENTS.md", "references/behaviour-evidence.md", "references/browser-setup.md", "scripts/ansi.ts",
        "scripts/cli.ts", "scripts/east-asian-width.ts", "scripts/image-diff.ts", "scripts/png-crc.ts",
        "scripts/png-decode.ts", "scripts/png-synth.ts", "scripts/tui-grid.ts", "scripts/types.ts",
        "scripts/visual-qa.mjs"}),
    ("omo", "debugging"): frozenset({
        "references/methodology/00-setup.md", "references/methodology/02-investigate.md",
        "references/methodology/03-flaky-triage.md", "references/methodology/04-oracle-triple.md",
        "references/methodology/05-escalate.md", "references/methodology/06-fix.md",
        "references/methodology/08-qa.md", "references/methodology/09-cleanup.md",
        "references/methodology/partial-runtime-evidence.md", "references/runtimes/bundled-js-binary.md",
        "references/runtimes/go.md", "references/runtimes/native-binary.md", "references/runtimes/node.md",
        "references/runtimes/python.md", "references/runtimes/rust.md", "references/scripts/dap.mjs",
        "references/scripts/fixture-adapter.mjs", "references/tools/browser-qa.md", "references/tools/dap.md",
        "references/tools/frida.md", "references/tools/ghidra.md", "references/tools/pwndbg.md",
        "references/tools/pwntools.md"}),
    ("omo", "coding-agent-sessions"): frozenset({
        "AGENTS.md", "agents/openai.yaml", "references/agy.md", "references/all-platforms.md", "references/claude.md",
        "references/codex.md", "references/omo-harness.md", "references/opencode.md", "references/senpi.md",
        "scripts/cli.ts", "scripts/package.json", "scripts/sdk.ts", "scripts/src/finder.ts", "scripts/src/fsx.ts",
        "scripts/src/json.ts", "scripts/src/ops.ts", "scripts/src/results.ts", "scripts/src/rows.ts",
        "scripts/src/runtime.ts", "scripts/src/scanners.ts", "scripts/src/sources/agy.ts",
        "scripts/src/sources/aider-kiro.ts", "scripts/src/sources/aside.ts", "scripts/src/sources/claude.ts",
        "scripts/src/sources/codex.ts", "scripts/src/sources/common.ts", "scripts/src/sources/json-stores.ts",
        "scripts/src/sources/jsonl-stores.ts", "scripts/src/sources/message-stores.ts",
        "scripts/src/sources/omo-harness.ts", "scripts/src/sources/opencode-files.ts",
        "scripts/src/sources/opencode.ts", "scripts/src/sources/pi-family.ts", "scripts/src/sources/sqlite-stores.ts",
        "scripts/src/sqlite.ts", "scripts/src/time.ts", "scripts/src/transcript-fold.ts",
        "scripts/src/transcript-read.ts", "scripts/src/transcript.ts", "scripts/src/types.ts", "scripts/surface.ts",
        "scripts/tsconfig.json", "scripts/vendor/surface/SOURCE.json", "scripts/vendor/surface/cli.ts",
        "scripts/vendor/surface/flags.ts", "scripts/vendor/surface/help.ts", "scripts/vendor/surface/http.ts",
        "scripts/vendor/surface/index.ts", "scripts/vendor/surface/mcp.ts", "scripts/vendor/surface/pick.ts",
        "scripts/vendor/surface/schema.ts", "scripts/vendor/surface/stdio.ts", "scripts/vendor/surface/surface.ts",
        "scripts/vendor/surface/tools.ts"}),
}
COMPANIONS: Final = {
    (ecosystem, selector): frozenset(f"{SKILL_PREFIXES[ecosystem]}/{selector}/{path}" for path in paths)
    for (ecosystem, selector), paths in _LOCAL_COMPANIONS.items()
}
TARGETS: Final = {
    "tk-map": {("omo", "ulw-research", "component", ("map",))},
    "tk-research": {("omo", "ulw-research", "handoff", ("research",))},
    "tk-learn": {("omo", "ulw-research", "component", ("research",))},
    "tk-plan": {("omo", "ulw-plan", "handoff", ("plan",))},
    "tk-execute": {("omo", "ulw-execute", "handoff", ("execute",))},
    "tk-verify-work": {("omo", "visual-qa", "component", ("visual",))},
    "tk-debug": {("omo", "debugging", "handoff", ("general", "native-fault"))},
    "tk-handoff": {("omo", "coding-agent-sessions", "component", ("lookup",))},
}
