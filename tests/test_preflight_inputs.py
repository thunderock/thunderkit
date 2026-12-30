from __future__ import annotations

import json
from typing import Final
import unittest

from preflight_fixtures import PreflightFixture, config, mapping, write_json
from resolution_fixtures import make_unreadable

EVERY_CLASS: Final = {"THUNDERKIT_PLANNER": "sol", "THUNDERKIT_EXECUTORS": " opus5 ", "THUNDERKIT_REVIEWERS": "opus5,sol"}
FROM_CONFIG: Final = {"planner": "config", "executors": "config", "reviewers": "config"}


class ClassVariableTests(PreflightFixture):
    def test_absent_default_config_when_variables_choose_every_class_probes_their_models(self) -> None:
        # Given no .thunderkit/config.json, with every class chosen by the environment.
        self.config = self.sandbox / ".thunderkit" / "config.json"
        self.env.update(EVERY_CLASS)
        self.fleet()
        # When probing the fleet.
        result = self.cli(["--json"])
        # Then the environment's classes are probed and reported as its own.
        report = mapping(json.loads(result.stdout))
        self.assertEqual((result.returncode, report["status"]), (0, "passed"))
        self.assertEqual(report["classes"], {"planner": "sol", "executors": ["opus5"], "reviewers": ["opus5", "sol"]})
        self.assertEqual(report["class_sources"], dict.fromkeys(FROM_CONFIG, "environment"))
        self.assertEqual(list(mapping(report["models"])), ["sol", "opus5"])

    def test_absent_default_config_when_variables_are_partial_launches_nothing(self) -> None:
        # Given no .thunderkit/config.json and only the planner chosen by the environment.
        self.config = self.sandbox / ".thunderkit" / "config.json"
        self.env["THUNDERKIT_PLANNER"] = "sol"
        self.fleet()
        # When probing.
        result = self.cli(["--json"])
        # Then the missing variables are named and no model starts.
        self.assertEqual((result.returncode, self.launches()), (2, []))
        self.assertEqual(mapping(json.loads(result.stdout))["reason_code"], "invalid_config")
        self.assertIn("THUNDERKIT_EXECUTORS", result.stderr)
        self.assertIn("THUNDERKIT_REVIEWERS", result.stderr)

    def test_config_without_variables_reports_config_sources(self) -> None:
        # Given a project config and no class variables.
        self.fleet()
        # When probing.
        result = self.cli(["--json"])
        # Then the configured classes stand, attributed to the config.
        report = mapping(json.loads(result.stdout))
        self.assertEqual((report["classes"], report["class_sources"]), (config(["opus5"])["classes"], FROM_CONFIG))

    def test_invalid_variable_value_launches_nothing(self) -> None:
        # Given a reviewer variable that mixes all with a key.
        self.env["THUNDERKIT_REVIEWERS"] = "all,sol"
        self.fleet()
        # When probing.
        result = self.cli(["--json"])
        # Then the variable is named and no model starts.
        self.assertEqual((result.returncode, self.launches()), (2, []))
        self.assertEqual(mapping(json.loads(result.stdout))["reason_code"], "invalid_config")
        self.assertIn("THUNDERKIT_REVIEWERS[0]", result.stderr)

    def test_text_report_names_the_source_of_each_class(self) -> None:
        # Given a project config whose reviewers the environment replaces.
        self.env["THUNDERKIT_REVIEWERS"] = "opus5, sol"
        self.fleet()
        # When printing the human report.
        result = self.cli()
        # Then the classes and their sources are both reported.
        lines = {line.partition(": ")[0]: line.partition(": ")[2] for line in result.stdout.splitlines()}
        self.assertEqual(json.loads(lines["classes"]), dict(mapping(config(["opus5"])["classes"]), reviewers=["opus5", "sol"]))
        self.assertEqual(json.loads(lines["class sources"]), dict(FROM_CONFIG, reviewers="environment"))


class ConfigPathTests(PreflightFixture):
    def test_missing_config_outside_the_default_path_launches_nothing(self) -> None:
        # Given every class chosen by the environment and a --config naming a file that is not there.
        self.config = self.sandbox / "other.json"
        self.env.update(EVERY_CLASS)
        self.fleet()
        # When probing.
        result = self.cli(["--json"])
        # Then the named file is reported missing and no model starts.
        self.assertEqual((result.returncode, self.launches()), (2, []))
        self.assertEqual(mapping(json.loads(result.stdout))["reason_code"], "invalid_config")
        self.assertIn(f"preflight: {self.config}", result.stderr)

    def test_unusable_default_config_is_invalid_with_its_reason(self) -> None:
        # Given every class chosen by the environment, and default configs that exist but cannot be read as files.
        self.env.update(EVERY_CLASS)
        self.fleet()
        directory, dangling, unreadable = (self.sandbox / name / ".thunderkit" for name in ("directory", "dangling", "unreadable"))
        (directory / "config.json").mkdir(parents=True)
        dangling.mkdir(parents=True)
        (dangling / "config.json").symlink_to(self.sandbox / "nowhere.json")
        unreadable.mkdir(parents=True)
        write_json(unreadable / "config.json", config())
        make_unreadable(self, unreadable)
        for folder, reason in ((directory, "regular file"), (dangling, "regular file"), (unreadable, "PermissionError")):
            with self.subTest(config=folder.parent.name):
                self.config = folder / "config.json"
                # When probing.
                result = self.cli(["--json"])
                # Then the config is invalid with its reason, without a traceback, and no model starts.
                self.assertEqual((result.returncode, self.launches()), (2, []), result.stderr)
                self.assertEqual(mapping(json.loads(result.stdout))["reason_code"], "invalid_config")
                self.assertIn(f"preflight: {self.config}", result.stderr)
                self.assertIn(reason, result.stderr)
                self.assertNotIn("Traceback", result.stderr)


if __name__ == "__main__":
    unittest.main()
