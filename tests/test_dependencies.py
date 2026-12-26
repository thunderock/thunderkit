"""Validate the pinned, qualified native-peer manifest without external packages."""

import copy
from collections.abc import Iterator
from contextlib import contextmanager
import json
import re
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Final
from unittest.mock import patch

from dependency_contract import (
    JsonObject, JsonValue, json_array, json_object, json_string,
    validate_manifest, validate_provenance, validate_role,
)
from dependency_expectations import (
    CHANNELS, COMPANIONS, HOST_PEERS, NATIVE_ROLES, ROOT_KINDS, SINGLE_CLASS, STATIC_PIN_FIELDS,
)
from resolution_fixtures import SCRATCH
from tools.omo_requires import OMO_TOOLS, named_tools

ROOT: Final = Path(__file__).resolve().parents[1]
MANIFEST: Final = ROOT / "skills/references/dependencies.json"
SKILLS: Final = "packages/shared-skills/skills"
OMO_REQUIRES: Final = ROOT / "tools/omo_requires.py"
# Tool requirements of the skills the pinned oh-my-opencode release ships, derived by tools/omo_requires.py from the pinned
# package: tool:skill loads the skill, the others are the OMO tools its SKILL.md or its references/ files name.
OMO_TOOL_REQUIREMENTS: Final = {
    "ulw-research": frozenset({"tool:skill", "tool:background_output", "tool:call_omo_agent", "tool:task"}),
    "ulw-plan": frozenset({"tool:skill", "tool:task"}),
    "ulw-execute": frozenset({"tool:skill", "tool:background_output", "tool:task"}),
    "visual-qa": frozenset({"tool:skill", "tool:look_at", "tool:task"}),
    "debugging": frozenset({"tool:skill", "tool:task"}),
    "coding-agent-sessions": frozenset({"tool:skill"}),
}
# The project lock every resolver call of a skill with an oh-my-openagent target passes, which the bridge's
# thunderkit_lock tool writes once the user consents.
PROJECT_LOCK: Final = "$PROJECT_ROOT/.thunderkit/peers.lock.json"
CONSENT_INPUT: Final = re.compile(r'\{\s*"consent":\s*true\s*\}')


def resolver_commands(body: str) -> list[dict[str, str]]:
    """The options of each tk-resolve.py command in a skill body's fenced code blocks, continuation lines joined."""
    commands: list[dict[str, str]] = []
    for block in re.findall(r"^```[a-z]*\n(.*?)^```", body, re.MULTILINE | re.DOTALL):
        for line in block.replace("\\\n", " ").splitlines():
            words = shlex.split(line) if "tk-resolve.py" in line else []
            if not words:
                continue
            options = words[[index for index, word in enumerate(words) if word.endswith("tk-resolve.py")][0] + 1:]
            parsed: dict[str, str] = {}
            while options:
                name = options.pop(0)
                parsed[name] = "" if name == "--json" or not options else options.pop(0)
            commands.append(parsed)
    return commands


class DependencyTests(unittest.TestCase):
    def setUp(self) -> None:
        # Given: a fresh mutable JSON fixture, independent of other cases.
        self.doc = json_object(json.loads(MANIFEST.read_text(encoding="utf-8")))
        self.skills = json_object(self.doc["skills"])
        self.peers = json_object(self.doc["ecosystems"])
        self.skill_dirs = {path.name for path in (ROOT / "skills").glob("tk-*") if path.is_dir()}
        self.plan = self._first_target("tk-plan")
        self.provenance = json_object(self.plan["provenance"])
        self.files = json_array(self.provenance["files"])
        self.entrypoint = json_string(self.provenance["entrypoint"])

    @contextmanager
    def _extra_file(self, path: JsonValue) -> Iterator[None]:
        self.files.append(path)
        try:
            yield
        finally:
            self.files.pop()

    def _targets(self, skill: str) -> list[JsonObject]:
        return [json_object(item) for item in json_array(json_object(self.skills[skill])["targets"])]

    def _first_target(self, skill: str, index: int = 0) -> JsonObject:
        return self._targets(skill)[index]

    def assert_invalid(self, reason: str) -> None:
        # When / Then: validating the changed fixture must reject the named violation.
        with self.assertRaisesRegex(AssertionError, reason):
            validate_manifest(self.doc, self.skill_dirs)

    def test_manifest(self) -> None:
        validate_manifest(self.doc, self.skill_dirs)

    def test_roles_match_skill_frontmatter(self) -> None:
        for name, skill in self.skills.items():
            with self.subTest(skill=name):
                text = (ROOT / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
                validate_role(text, json_string(json_object(skill)["role"]))

    def test_single_pin_follows_latest_and_reads_skills_from_its_identity_package(self) -> None:
        self.assertEqual(self.doc["hosts"], {"opencode": "omo"})
        self.assertEqual(list(self.peers), ["omo"])
        pin = json_object(self.peers["omo"])
        self.assertEqual((pin["package"], pin["channel"], pin["hosts"]), ("oh-my-openagent", "dist-tag:latest", ["opencode"]))
        root = json_object(pin["provenance_root"])
        self.assertEqual((root["identity_root"], root["identity_fields"]), ("node_modules/oh-my-opencode", {"name": "oh-my-opencode"}))
        self.assertEqual(root["entrypoint_pattern"], f"{SKILLS}/<skill_name>/SKILL.md")
        self.assertEqual(self.entrypoint, f"{SKILLS}/ulw-plan/SKILL.md")

    def test_every_native_target_lists_lockable_provenance_paths(self) -> None:
        seen: set[tuple[str, str]] = set()
        for name in self.skills:
            for target in self._targets(name):
                key = (json_string(target["ecosystem"]), json_string(target["selector"]))
                with self.subTest(skill=name, target=key):
                    provenance = json_object(target["provenance"])
                    self.assertEqual(provenance["root_kind"], ROOT_KINDS[key[0]])
                    self.assertIn(json_string(provenance["entrypoint"]), json_array(provenance["files"]))
                    seen.add(key)
        self.assertEqual(seen, set(COMPANIONS))

    def test_same_selector_targets_share_identical_provenance(self) -> None:
        by_selector: dict[tuple[str, str], set[str]] = {}
        for name in self.skills:
            for target in self._targets(name):
                key = (json_string(target["ecosystem"]), json_string(target["selector"]))
                by_selector.setdefault(key, set()).add(json.dumps(target["provenance"], sort_keys=True))
        for key, records in by_selector.items():
            with self.subTest(target=key):
                self.assertEqual(len(records), 1)

    def test_rejects_missing_provenance(self) -> None:
        del self.plan["provenance"]
        self.assert_invalid("unqualified target")

    def test_rejects_missing_entrypoint_path(self) -> None:
        self.files.remove(self.entrypoint)
        self.assert_invalid("provenance entrypoint missing")

    def test_rejects_relocated_entrypoint(self) -> None:
        for path in (f"{SKILLS}/ulw-plan/README.md", "dist/skills/ulw-plan/SKILL.md"):
            with self.subTest(path=path), patch.dict(self.provenance, entrypoint=path):
                self.assert_invalid("provenance entrypoint location")

    def test_rejects_missing_companion(self) -> None:
        self.files.remove(f"{SKILLS}/ulw-plan/references/full-workflow.md")
        self.assert_invalid("frozen companion set mismatch")

    def test_rejects_escaping_paths(self) -> None:
        for path in (f"../{SKILLS}/ulw-plan/x.md", f"/{SKILLS}/ulw-plan/x.md", f"{SKILLS}/ulw-plan/./x.md",
                     f"{SKILLS}/ulw-plan/x.md".replace("/", "\\"), f"{SKILLS}/ulw-plan/x:y.md", f"{SKILLS}/ulw-plan/\x01.md"):
            with self.subTest(path=path), self._extra_file(path):
                self.assert_invalid("escaping provenance path")

    def test_rejects_unknown_companion(self) -> None:
        for path in (f"{SKILLS}/ulw-research/SKILL.md", f"{SKILLS}/ulw-plan/unknown.md", "dist/skills/ulw-plan/agents/openai.yaml"):
            with self.subTest(path=path), self._extra_file(path):
                self.assert_invalid("frozen companion set mismatch")

    def test_rejects_duplicate_or_non_string_provenance_paths(self) -> None:
        for extra in (self.entrypoint, None, 1):
            with self.subTest(extra=extra), self._extra_file(extra):
                self.assert_invalid("duplicate provenance path|expected JSON string")

    def test_rejects_digest_maps_in_provenance(self) -> None:
        self.provenance["files"] = {path: "0" * 64 for path in self.files}
        self.assert_invalid("expected JSON array")

    def test_rejects_swapped_root_kind(self) -> None:
        self.provenance["root_kind"] = "manifest"
        self.assert_invalid("provenance root_kind mismatch")

    def test_rejects_canonical_names_on_package_targets(self) -> None:
        for container in (self.provenance, self.plan):
            with self.subTest(container=list(container)), patch.dict(container, canonical_name="ralplan"):
                self.assert_invalid("provenance shape|unqualified target")

    def test_rejects_peers_beyond_the_single_pin(self) -> None:
        with patch.dict(self.peers, other=copy.deepcopy(self.peers["omo"])):
            self.assert_invalid("ecosystems must be exactly omo")
        with patch.dict(self.peers, clear=True):
            self.assert_invalid("ecosystems must be exactly omo")

    def test_rejects_target_on_an_unpinned_ecosystem(self) -> None:
        self.plan["ecosystem"] = "other"
        self.assert_invalid("ineligible target ecosystem")

    def test_rejects_categorized_selectors(self) -> None:
        self.plan["selector"] = "planner/ulw-plan"
        self.assert_invalid("selector must be the skill name")

    def test_rejects_static_peer_pins(self) -> None:
        for ecosystem in CHANNELS:
            for field in STATIC_PIN_FIELDS:
                with self.subTest(ecosystem=ecosystem, field=field), patch.dict(json_object(self.peers[ecosystem]), {field: "1.0.0"}):
                    self.assert_invalid("static peer pin")

    def test_host_map_routes_only_opencode_to_its_peer(self) -> None:
        self.assertEqual(self.doc["hosts"], HOST_PEERS)
        self.assertEqual(self.doc["excluded"], ["omc"])
        for host, peer in (("opencode", "other"), ("default", "omo"), ("other-host", "omo")):
            with self.subTest(host=host), patch.dict(json_object(self.doc["hosts"]), {host: peer}):
                self.assert_invalid("host peer map mismatch")

    def test_rejects_wrong_peer_channel(self) -> None:
        for channel in ("max-prerelease:5.x:beta", "dist-tag:beta"):
            with self.subTest(channel=channel), patch.dict(json_object(self.peers["omo"]), channel=channel):
                self.assert_invalid("peer channel mismatch")

    def test_rejects_duplicate_target(self) -> None:
        json_array(json_object(self.skills["tk-plan"])["targets"]).append(copy.deepcopy(self.plan))
        self.assert_invalid("duplicate qualified target")

    def test_rejects_unqualified_duplicate_target(self) -> None:
        target = copy.deepcopy(self.plan)
        target["ecosystem"] = ""
        json_array(json_object(self.skills["tk-plan"])["targets"]).append(target)
        self.assert_invalid("ineligible target ecosystem")

    def test_rejects_excluded_target(self) -> None:
        self.plan["ecosystem"] = json_string(json_array(self.doc["excluded"])[0]).upper()
        self.assert_invalid("ineligible target ecosystem")

    def test_rejects_excluded_fallback(self) -> None:
        for excluded in json_array(self.doc["excluded"]):
            with self.subTest(excluded=excluded):
                json_object(self.skills["tk-docs"])["fallback"] = json_string(excluded).upper()
                self.assert_invalid("excluded reference")

    def test_rejects_excluded_install_hint(self) -> None:
        for excluded in json_array(self.doc["excluded"]):
            with self.subTest(excluded=excluded):
                json_object(self.peers["omo"])["install_hint"] = json_string(excluded).upper()
                self.assert_invalid("excluded reference")

    def test_rejects_peer_root_drift(self) -> None:
        root = json_object(json_object(self.peers["omo"])["provenance_root"])
        for key, value in (("root_kind", "skills_root"), ("identity_root", "."), ("identity_root", "node_modules/oh-my-openagent"),
                           ("identity_file", "../package.json"), ("identity_fields", {"name": "oh-my-openagent"}),
                           ("entrypoint_pattern", "dist/skills/<skill_name>/SKILL.md")):
            with self.subTest(field=key, value=value), patch.dict(root, {key: value}):
                self.assert_invalid("peer provenance root mismatch")

    def test_targets_name_skills_by_their_bare_selector(self) -> None:
        for name in self.skills:
            for target in self._targets(name):
                with self.subTest(skill=name, selector=target["selector"]):
                    self.assertNotIn("canonical_name", target)
                    self.assertEqual(target["skill_name"], target["selector"])
                    self.assertEqual(set(json_object(target["provenance"])), {"root_kind", "entrypoint", "files"})

    def test_skills_with_an_omo_target_resolve_with_the_project_lock_and_name_the_lock_tool(self) -> None:
        owners = [name for name in self.skills if any(target["ecosystem"] == "omo" for target in self._targets(name))]
        self.assertTrue(owners)
        for name in owners:
            with self.subTest(skill=name):
                body = (ROOT / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
                commands = [command for command in resolver_commands(body) if command.get("--skill") == name]
                evidence = [command for command in commands if "--capabilities" in command]
                self.assertTrue(evidence, "no resolver command passes --capabilities")
                for command in evidence:
                    self.assertEqual(command.get("--lock"), PROJECT_LOCK)
                default = json_string(json_object(self.skills[name])["default_operation"])
                locked = {command.get("--operation", default) for command in evidence}
                for target in self._targets(name):
                    for operation in json_array(target["operations"]) if target["ecosystem"] == "omo" else []:
                        self.assertTrue(operation in locked or any(value.startswith("$") for value in locked),
                                        f"no locked resolver command for {operation}")
                self.assertIn("`thunderkit_lock`", body)
                self.assertRegex(body, CONSENT_INPUT)

    def test_omo_targets_require_every_omo_tool_their_pinned_skill_names(self) -> None:
        seen: set[str] = set()
        for name in self.skills:
            for target in self._targets(name):
                selector = json_string(target["selector"])
                tools = {json_string(cap) for cap in json_array(target["requires"]) if json_string(cap).startswith("tool:")}
                with self.subTest(skill=name, selector=selector):
                    named = OMO_TOOL_REQUIREMENTS[selector]
                    self.assertEqual(sorted(named - tools), [], "requires lacks an OMO tool the pinned SKILL.md names")
                    self.assertEqual(sorted(tools - named), [], "requires names a tool the pinned SKILL.md does not use")
                    seen.add(selector)
        self.assertEqual(seen, set(OMO_TOOL_REQUIREMENTS))

    def test_native_roles_and_binding_classes_are_exact(self) -> None:
        for name in self.skills:
            for target in self._targets(name):
                key = (json_string(target["ecosystem"]), json_string(target["selector"]))
                roles = NATIVE_ROLES.get(key)
                expected = set(roles.values()) if roles else {SINGLE_CLASS[name]} if name in SINGLE_CLASS else set()
                with self.subTest(skill=name, target=key):
                    self.assertEqual(target.get("native_roles"), roles)
                    self.assertEqual({json_string(cap).removeprefix("model-binding:") for cap in json_array(target["requires"])
                                      if json_string(cap).startswith("model-binding:")}, expected)

    def test_rejects_joint_role_and_requirement_removal(self) -> None:
        for name in ("tk-plan", "tk-execute"):
            for target in self._targets(name):
                roles = NATIVE_ROLES[(json_string(target["ecosystem"]), json_string(target["selector"]))]
                for model_class in set(roles.values()):
                    with self.subTest(skill=name, peer=target["ecosystem"], model_class=model_class), patch.dict(target, copy.deepcopy(target), clear=True):
                        actual = json_object(target.get("native_roles", {}))
                        for slot in (slot for slot, bound in roles.items() if bound == model_class):
                            actual.pop(slot, None)
                        target["requires"] = [cap for cap in json_array(target["requires"]) if cap != f"model-binding:{model_class}"]
                        self.assert_invalid("native role map mismatch|model binding class mismatch")

    def test_rejects_missing_binding_requirements(self) -> None:
        for name in self.skills:
            for target in self._targets(name):
                requires = json_array(target["requires"])
                for cap in (cap for cap in requires if json_string(cap).startswith("model-binding:")):
                    with self.subTest(skill=name, peer=target["ecosystem"], cap=cap), patch.dict(target, requires=[c for c in requires if c != cap]):
                        self.assert_invalid("model binding class mismatch")

    def test_rejects_malformed_native_roles(self) -> None:
        cases: tuple[JsonValue, ...] = (None, [], {}, {"root": "reviewers"}, {"root": "planner", "unknown": "executors"})
        for roles in cases:
            with self.subTest(roles=roles), patch.dict(self.plan, {"native_roles": roles}):
                self.assert_invalid("native role map mismatch")

    def test_accepts_declared_peer_root_relative_companion(self) -> None:
        provenance = json_object(self._first_target("tk-execute")["provenance"])
        companion = f"{SKILLS}/ulw-research/SKILL.md"
        json_array(provenance["files"]).append(companion)
        with patch.dict(COMPANIONS, {("omo", "ulw-execute"): frozenset({companion})}):
            validate_provenance("omo", "ulw-execute", provenance)

    def test_rejects_malformed_json_shapes(self) -> None:
        mutations: tuple[tuple[str, JsonValue], ...] = (("ecosystems", None), ("skills", False))
        for key, value in mutations:
            with self.subTest(field=key), patch.dict(self.doc, {key: value}):
                self.assert_invalid("expected JSON object")

    def test_rejects_a_distribution_cli_entry(self) -> None:
        with patch.dict(self.doc, {"distribution_cli": {"package": "skills", "version": "1.7.0"}}):
            self.assert_invalid("no distribution CLI")

    def test_accepts_flat_and_legacy_headers(self) -> None:
        for metadata in ('  thunderkit-role: "planner"\n', "  thunderkit:\n    role: planner\n    tier: plan\n"):
            text = "---\nname: tk-plan\ndescription: Plan work.\nmetadata:\n" + metadata + "---\n"
            with self.subTest(metadata=metadata):
                validate_role(text + "metadata:\n  thunderkit:\n    role: executor\n", "planner")

    def test_rejects_role_mismatches_and_body_lookalikes(self) -> None:
        for header in ("", 'metadata:\n  thunderkit-role: "executor"\n', "metadata:\n  thunderkit:\n    role: executor\n"):
            text = "---\nname: tk-plan\ndescription: Plan work.\n" + header + "---\n"
            with self.subTest(header=header), self.assertRaisesRegex(AssertionError, "skill role mismatch"):
                validate_role(text + "metadata:\n  thunderkit:\n    role: planner\n", "planner")

    def test_decision_example_preserves_model_selections(self) -> None:
        text = (ROOT / "skills/references/delegation.md").read_text(encoding="utf-8")
        block = re.search(r"```json\n(.*?)\n```", text, re.DOTALL)
        assert block is not None
        record = json_object(json.loads(block[1]))
        bindings = json_object(record["bindings"])
        requested = json_object(bindings["requested"])
        checks: dict[str, tuple[JsonValue, JsonValue]] = {
            "schema_version": (record.get("schema_version"), 1),
            "planner": (requested.get("planner"), "opus5"),
            "executors": (requested.get("executors"), ["fable51", "opus5"]),
            "reviewers": (requested.get("reviewers"), ["sol", "opus5"]),
            "observed": (bindings.get("observed"), None),
        }
        for field, (actual, expected) in checks.items():
            with self.subTest(field=field):
                self.assertEqual(actual, expected)
        self.assertEqual(set(record), {"schema_version", "skill", "operation", "decision", "reason_code", "detail",
                                       "target", "bindings", "runtime_home", "evidence_paths"})


class OmoRequiresTests(unittest.TestCase):
    """tools/omo_requires.py on a synthetic package; no OMO text is copied."""

    def setUp(self) -> None:
        SCRATCH.mkdir(parents=True, exist_ok=True)
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=SCRATCH)))
        self.package = self.root / "package"
        self.write("package.json", json.dumps({"name": "omo-core", "version": "9.1.2"}))
        self.write(f"{SKILLS}/plan/SKILL.md", 'Spawn with `task(category="quick", ...)`, then read background_output(id="1").\n')
        self.write(f"{SKILLS}/probe/SKILL.md", "Open each capture with `look_at`.\n")
        self.requires = {"tk-a": ["tool:skill", "tool:background_output", "tool:task", "model-binding:planner"],
                         "tk-b": ["tool:skill", "tool:look_at"], "tk-c": ["tool:skill", "tool:look_at"]}
        self.manifest = self.root / "dependencies.json"
        self.write_manifest()

    def write(self, relative: str, content: str) -> None:
        path = self.package / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def write_manifest(self) -> None:
        selectors = {"tk-a": "plan", "tk-b": "probe", "tk-c": "probe"}
        self.manifest.write_text(json.dumps({
            "ecosystems": {"omo": {"provenance_root": {"identity_fields": {"name": "omo-core"},
                                                       "entrypoint_pattern": f"{SKILLS}/<skill_name>/SKILL.md"}}},
            "skills": {skill: {"targets": [{"ecosystem": "omo", "selector": selector, "requires": self.requires[skill]}]}
                       for skill, selector in selectors.items()}}), encoding="utf-8")

    def run_tool(self, *extra: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run([sys.executable, "-B", str(OMO_REQUIRES), str(self.package), "--manifest", str(self.manifest), *extra],
                              capture_output=True, text=True, timeout=30, check=False)

    def test_named_tools_when_written_as_calls_or_code_spans(self) -> None:
        text = ('Use task(category="deep") and `call_omo_agent(...)`; read ``background_output`` later.\n'
                "Prose about a task, the skill or grep stays prose; tool.look_at(), spawn_agent(...),\n"
                "`team_*(...)`, `monitor`, `todo` and subtask(1) name no OMO tool.\n")
        self.assertEqual(named_tools(text), {"background_output", "call_omo_agent", "task"})
        self.assertEqual(named_tools("No tool here.\n"), set())

    def test_lists_the_tool_requirements_of_each_wrapped_skill(self) -> None:
        result = self.run_tool()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"package": "omo-core", "version": "9.1.2", "skills": {
            "plan": ["tool:background_output", "tool:skill", "tool:task"], "probe": ["tool:look_at", "tool:skill"]}})

    def test_counts_tools_named_in_references_but_not_in_other_skill_files(self) -> None:
        # Given files under references/, which the skill loads, and other files of the skill, which it does not.
        self.write(f"{SKILLS}/probe/references/deep/flow.mjs", "await grep(pattern);\n")
        self.write(f"{SKILLS}/probe/references/notes.md", "Track the steps with `todowrite`.\n")
        self.write(f"{SKILLS}/probe/scripts/run.mjs", "session_list();\n")
        self.write(f"{SKILLS}/probe/AGENTS.md", "Call `skill_mcp`.\n")
        result = self.run_tool()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["skills"]["probe"],
                         ["tool:grep", "tool:look_at", "tool:skill", "tool:todowrite"])
        result = self.run_tool("--check")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "tk-b omo:probe": {"missing": ["tool:grep", "tool:todowrite"], "extra": []},
            "tk-c omo:probe": {"missing": ["tool:grep", "tool:todowrite"], "extra": []}})

    def test_check_passes_when_every_target_requires_what_its_skill_names(self) -> None:
        result = self.run_tool("--check")
        self.assertEqual((result.returncode, json.loads(result.stdout)), (0, {}), result.stderr)

    def test_check_reports_missing_and_extra_tool_requirements_per_target(self) -> None:
        self.requires["tk-a"].remove("tool:task")
        self.requires["tk-c"].append("tool:grep")
        self.write_manifest()
        result = self.run_tool("--check")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"tk-a omo:plan": {"missing": ["tool:task"], "extra": []},
                                                     "tk-c omo:probe": {"missing": [], "extra": ["tool:grep"]}})

    def test_invalid_packages_exit_two(self) -> None:
        def refused(culprit: str = "") -> None:
            result = self.run_tool("--check")
            self.assertEqual(result.returncode, 2, result.stdout)
            self.assertRegex(result.stderr, r"^omo_requires: ")
            self.assertIn(culprit, result.stderr)

        entry = self.package / SKILLS / "probe/SKILL.md"
        entry.rename(self.root / "SKILL.md")
        refused("probe/SKILL.md")
        entry.symlink_to(self.root / "SKILL.md")
        refused("probe/SKILL.md")
        entry.unlink()
        (self.root / "SKILL.md").rename(entry)
        references = self.package / SKILLS / "probe/references"
        self.write(f"{SKILLS}/probe/references/notes.md", "fixture\n")
        (references / "link.md").symlink_to(references / "notes.md")
        refused("references/link.md")
        (references / "link.md").unlink()
        (references / "notes.md").write_bytes(b"\xff\xfe fixture\n")
        refused("references/notes.md")
        (references / "notes.md").unlink()
        references.rmdir()
        references.symlink_to(self.package / SKILLS / "plan")
        refused("probe/references")
        references.unlink()
        for identity in ('{"name": "other", "version": "9.1.2"}', '{"name": "omo-core"}', "{"):
            with self.subTest(identity=identity):
                self.write("package.json", identity)
                refused()

    def test_omo_tools_are_the_runtime_tools_of_the_pin_and_the_todo_tools(self) -> None:
        scan = json.loads((ROOT / "tests/bridge/fixtures/omo-latest.surfaces.json").read_text(encoding="utf-8"))
        self.assertEqual(OMO_TOOLS, {*scan["tools"], "todoread", "todowrite"})


if __name__ == "__main__":
    unittest.main()
