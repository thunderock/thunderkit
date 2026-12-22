from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Final
import unittest

ROOT: Final = Path(__file__).resolve().parents[1]
TOOL: Final = ROOT / "tools" / "upstream_coverage.py"
OMO_FILES: Final = ROOT / "tools" / "omo_files.py"


def scratch_root() -> str:
    for name in ("THUNDERKIT_TEST_TMPDIR", "TMPDIR"):
        if value := os.environ.get(name):
            return value
    fallback = ROOT / ".omo-tmp"
    fallback.mkdir(exist_ok=True)
    return str(fallback)


class UpstreamCoverageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=scratch_root())))

    def skill(self, relative: str) -> None:
        path = self.root / relative / "SKILL.md"
        path.parent.mkdir(parents=True)
        path.write_text("# fixture\n", encoding="utf-8")

    def run_tool(self, *inventories: str) -> subprocess.CompletedProcess[str]:
        argv = [sys.executable, "-B", str(TOOL)]
        for item in inventories:
            argv += ["--inventory", item]
        return subprocess.run(argv, capture_output=True, text=True, timeout=30, check=False)

    def test_reports_present_missing_and_unwrapped_per_layout(self) -> None:
        for name in ("ulw-plan", "ulw-execute", "ulw-research", "visual-qa", "debugging", "refactor"):
            self.skill(f"omo/dist/skills/{name}")
        self.skill("omh/skills/ultrawork/ulw-plan")
        commands = self.root / "gsd/commands/gsd"
        commands.mkdir(parents=True)
        for name in ("fast", "debug", "explore", "quick"):
            (commands / f"{name}.md").write_text("x\n", encoding="utf-8")
        result = self.run_tool(*(f"{peer}={self.root / peer}" for peer in ("omo", "omh", "gsd")))
        self.assertEqual(result.returncode, 1, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["omo"]["wrapped_missing"], ["coding-agent-sessions"])
        self.assertEqual(report["omo"]["unwrapped"], ["refactor"])
        self.assertIn("ultrawork/ulw-plan", report["omh"]["wrapped_present"])
        self.assertIn("reviewer/omh-code-review", report["omh"]["wrapped_missing"])
        self.assertEqual(report["gsd"], {"wrapped_present": ["gsd-debug", "gsd-explore", "gsd-fast"],
                                         "wrapped_missing": [], "unwrapped": ["gsd-quick"]})

    def test_complete_inventory_exits_zero(self) -> None:
        for name in ("gsd-fast", "gsd-debug", "gsd-explore"):
            self.skill(f"gsd/skills/{name}")
        result = self.run_tool(f"gsd={self.root / 'gsd'}")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["gsd"]["wrapped_missing"], [])

    def test_invalid_inventories_exit_two(self) -> None:
        for item in ("omo", f"unknown={self.root}", f"omo={self.root / 'absent'}"):
            with self.subTest(item=item):
                self.assertEqual(self.run_tool(item).returncode, 2)


class OmoFilesTests(unittest.TestCase):
    PREFIX: Final = "packages/shared-skills/skills"

    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=scratch_root())))
        self.package = self.root / "package"
        self.package.mkdir()
        (self.package / "package.json").write_text(json.dumps({"name": "omo-core", "version": "9.1.2"}), encoding="utf-8")
        self.files = {"plan": [f"{self.PREFIX}/plan/SKILL.md", f"{self.PREFIX}/plan/references/flow.md"],
                      "probe": [f"{self.PREFIX}/probe/SKILL.md"]}
        self.manifest = self.root / "dependencies.json"
        self.manifest.write_text(json.dumps({
            "ecosystems": {"omo": {"provenance_root": {"identity_fields": {"name": "omo-core"},
                                                       "entrypoint_pattern": f"{self.PREFIX}/<skill_name>/SKILL.md"}}},
            "skills": {"tk-a": {"targets": [{"ecosystem": "omo", "selector": "plan",
                                             "provenance": {"files": self.files["plan"]}}]},
                       "tk-b": {"targets": [{"ecosystem": "omo", "selector": "probe",
                                             "provenance": {"files": self.files["probe"]}}]}}}), encoding="utf-8")
        for path in (*self.files["plan"], *self.files["probe"], f"{self.PREFIX}/unwrapped/SKILL.md", "dist/index.js"):
            (self.package / path).parent.mkdir(parents=True, exist_ok=True)
            (self.package / path).write_text("fixture\n", encoding="utf-8")

    def run_tool(self, *extra: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run([sys.executable, "-B", str(OMO_FILES), str(self.package), "--manifest", str(self.manifest), *extra],
                              capture_output=True, text=True, timeout=30, check=False)

    def test_lists_every_file_of_each_wrapped_skill_relative_to_the_package(self) -> None:
        result = self.run_tool()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"package": "omo-core", "version": "9.1.2", "skills": self.files})

    def test_check_passes_when_the_registry_lists_match_the_package(self) -> None:
        result = self.run_tool("--check")
        self.assertEqual((result.returncode, json.loads(result.stdout)), (0, {}), result.stderr)

    def test_check_reports_added_and_removed_files_per_skill(self) -> None:
        (self.package / f"{self.PREFIX}/plan/references/flow.md").unlink()
        (self.package / f"{self.PREFIX}/probe/scripts").mkdir()
        (self.package / f"{self.PREFIX}/probe/scripts/run.mjs").write_text("fixture\n", encoding="utf-8")
        result = self.run_tool("--check")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "plan": {"added": [], "removed": [f"{self.PREFIX}/plan/references/flow.md"]},
            "probe": {"added": [f"{self.PREFIX}/probe/scripts/run.mjs"], "removed": []}})

    def test_check_reports_a_wrapped_skill_the_package_no_longer_ships(self) -> None:
        for path in self.files["probe"]:
            (self.package / path).unlink()
        result = self.run_tool("--check")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"probe": {"added": [], "removed": self.files["probe"]}})

    def test_invalid_packages_exit_two(self) -> None:
        def refused() -> None:
            result = self.run_tool()
            self.assertEqual(result.returncode, 2, result.stdout)
            self.assertRegex(result.stderr, r"^omo_files: ")

        link = self.package / f"{self.PREFIX}/plan/link.md"
        link.symlink_to(self.package / "dist/index.js")
        refused()
        link.unlink()
        for identity in ('{"name": "other", "version": "9.1.2"}', '{"name": "omo-core"}', None):
            with self.subTest(identity=identity):
                if identity is None:
                    (self.package / "package.json").unlink()
                else:
                    (self.package / "package.json").write_text(identity, encoding="utf-8")
                refused()


if __name__ == "__main__":
    unittest.main()
