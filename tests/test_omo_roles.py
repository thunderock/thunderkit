"""tools/omo_roles.py on a synthetic package; no OMO text is copied."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Final
import unittest

from resolution_fixtures import SCRATCH
from tools.omo_roles import role_pattern

ROOT: Final = Path(__file__).resolve().parents[1]
OMO_ROLES: Final = ROOT / "tools/omo_roles.py"
SKILLS: Final = "packages/shared-skills/skills"


class OmoRolesTests(unittest.TestCase):
    def setUp(self) -> None:
        SCRATCH.mkdir(parents=True, exist_ok=True)
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=SCRATCH)))
        self.package = self.root / "package"
        self.write("package.json", json.dumps({"name": "omo-core", "version": "9.1.2"}))
        self.write(f"{SKILLS}/plan/SKILL.md", 'Send `scout` to map the code, then ask the "Critic" agent.\n')
        self.write(f"{SKILLS}/plan/references/review.md", "Spawn `critic` once.\n")
        self.write(f"{SKILLS}/build/SKILL.md", "Hand each item to `acme-worker-<low|high>`; the `acme-gate-reviewer` agent confirms.\n")
        self.roles = {"tk-a": {"root": "planner", "scout": "executors", "critic": "reviewers"},
                      "tk-b": {"root": "executors", "worker": "executors", "gate-reviewer": "reviewers"},
                      "tk-c": {}}
        self.manifest = self.root / "dependencies.json"
        self.write_manifest()

    def write(self, relative: str, content: str) -> None:
        path = self.package / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def write_manifest(self) -> None:
        selectors = {"tk-a": "plan", "tk-b": "build", "tk-c": "build"}
        self.manifest.write_text(json.dumps({
            "ecosystems": {"omo": {"provenance_root": {"identity_fields": {"name": "omo-core"},
                                                       "entrypoint_pattern": f"{SKILLS}/<skill_name>/SKILL.md"}}},
            "skills": {skill: {"targets": [{"ecosystem": "omo", "selector": selector, "native_roles": self.roles[skill]},
                                           {"ecosystem": "other", "selector": selector, "native_roles": {"ghost": "executors"}}]}
                       for skill, selector in selectors.items()}}), encoding="utf-8")

    def run_tool(self, *extra: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run([sys.executable, "-B", str(OMO_ROLES), str(self.package), "--manifest", str(self.manifest), *extra],
                              capture_output=True, text=True, timeout=30, check=False)

    def test_a_role_is_named_as_an_identifier_with_a_prefix_or_more_after_it_and_not_in_prose(self) -> None:
        for role, text in (("worker", "use `worker`"), ("worker", 'the "Workers"'), ("worker", "`acme-worker-<low|high>`"),
                           ("explore", "an `explorer`"), ("explore", 'subagent_type="explore"'), ("explore", "`agents/explore`"),
                           ("gate-reviewer", "'acme-gate-reviewer'"), ("gate-reviewer", "`GATE-REVIEWER`")):
            self.assertIsNotNone(role_pattern(role).search(text), (role, text))
        for role, text in (("worker", "a worker"), ("explore", "Explore-first, then explore a lot"), ("worker", "`coworker`"),
                           ("oracle", "`oracle_x`"), ("gate-reviewer", "a gate reviewer"), ("gate-reviewer", "`gate reviewer`")):
            self.assertIsNone(role_pattern(role).search(text), (role, text))

    def test_lists_each_target_with_its_roles_other_than_root(self) -> None:
        result = self.run_tool()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"package": "omo-core", "version": "9.1.2", "skills": {
            "tk-a omo:plan": {"critic": True, "scout": True},
            "tk-b omo:build": {"gate-reviewer": True, "worker": True},
            "tk-c omo:build": {}}})

    def test_check_passes_when_every_role_is_named(self) -> None:
        result = self.run_tool("--check")
        self.assertEqual((result.returncode, json.loads(result.stdout)), (0, {}), result.stderr)

    def test_check_reports_a_role_no_file_of_its_skill_names(self) -> None:
        # Given a role the registry still lists after the release dropped it, and one the skill names only in prose.
        self.roles["tk-a"]["librarian"] = "executors"
        self.roles["tk-a"]["worker"] = "executors"
        self.write_manifest()
        self.write(f"{SKILLS}/plan/SKILL.md", "Send `scout` to map the code; a worker helps.\n")
        result = self.run_tool("--check")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"tk-a omo:plan": ["librarian", "worker"]})

    def test_invalid_input_exits_two(self) -> None:
        def refused(culprit: str) -> None:
            result = self.run_tool("--check")
            self.assertEqual(result.returncode, 2, result.stdout)
            self.assertRegex(result.stderr, r"^omo_roles: ")
            self.assertIn(culprit, result.stderr)

        entry = self.package / SKILLS / "build/SKILL.md"
        entry.rename(self.root / "SKILL.md")
        refused("build/SKILL.md")
        (self.root / "SKILL.md").rename(entry)
        self.write("package.json", json.dumps({"name": "other", "version": "9.1.2"}))
        refused("is not an extracted omo-core package")
        self.write("package.json", json.dumps({"name": "omo-core", "version": "9.1.2"}))
        self.roles["tk-a"] = ["scout"]  # type: ignore[assignment]
        self.write_manifest()
        refused("native_roles must be an object")


if __name__ == "__main__":
    unittest.main()
