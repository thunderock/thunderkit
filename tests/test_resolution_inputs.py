from __future__ import annotations

from copy import deepcopy
import os
from pathlib import Path
from typing import Final
import unittest

from resolution_fixtures import (CLASS_VARIABLES, CONFIGLESS_ROWS, JsonValue, Launch, ResolverCliCase, make_unreadable,
                                 mapping, text, write_json)

# The fixture's own classes, spelled with the whitespace the variables may carry.
EVERY_CLASS: Final = {"THUNDERKIT_PLANNER": " opus5 ", "THUNDERKIT_EXECUTORS": "fable51",
                      "THUNDERKIT_REVIEWERS": "fable51, opus5"}
CHOSEN: Final = Launch(variables=EVERY_CLASS)
FROM_ENVIRONMENT: Final = {"planner": "environment", "executors": "environment", "reviewers": "environment"}
FROM_CONFIG: Final = {"planner": "config", "executors": "config", "reviewers": "config"}


def named(detail: JsonValue) -> set[str]:
    return {variable for variable in CLASS_VARIABLES if variable in text(detail)}


def with_config(args: list[str], path: str | None) -> list[str]:
    """The arguments with --config naming another path, or without --config when path is None."""
    index = args.index("--config")
    return [*args[:index], *([] if path is None else ["--config", path]), *args[index + 2:]]


class ClassVariableTests(ResolverCliCase):
    def test_variables_choose_every_class_when_config_is_omitted_or_absent(self) -> None:
        args = self.fixture.arguments()
        for path in (None, str(self.root / ".thunderkit/config.json"), ".thunderkit/config.json"):
            with self.subTest(config=path):
                result = self.cli(with_config(args, path), launch=CHOSEN)
                bindings = mapping(result["bindings"])
                self.assertEqual((result["decision"], result["reason_code"]), ("delegate", "compatible"))
                self.assertEqual((bindings["requested"], bindings["sources"]), (self.fixture.config["classes"], FROM_ENVIRONMENT))
                self.assertEqual(result["evidence_paths"], ["capabilities.json", "lock.json"])

    def test_variables_replace_the_classes_of_an_existing_config(self) -> None:
        chosen = deepcopy(self.fixture.config["classes"])
        self.fixture.config["classes"] = {"planner": "sol", "executors": ["sol"], "reviewers": ["sol"]}
        result = self.cli(self.fixture.arguments(), launch=CHOSEN)
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], bindings["requested"], bindings["sources"]), ("delegate", chosen, FROM_ENVIRONMENT))
        self.assertEqual(result["evidence_paths"], ["config.json", "capabilities.json", "lock.json"])

    def test_sources_are_mixed_when_variables_choose_some_classes(self) -> None:
        self.fixture.arguments()
        route = ["--skill", "tk-router", "--operation", "route", "--config", "config.json", "--project-root", str(self.root)]
        result = self.cli(route, launch=Launch(variables={"THUNDERKIT_REVIEWERS": " all "}))
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], result["evidence_paths"]), ("owned", ["config.json"]))
        self.assertEqual(bindings["requested"], {"planner": "opus5", "executors": ["fable51"], "reviewers": "all"})
        self.assertEqual(bindings["sources"], {**FROM_CONFIG, "reviewers": "environment"})

    def test_partial_variables_without_a_config_file_name_each_missing_variable(self) -> None:
        args = self.fixture.arguments()
        absent = str(self.root / ".thunderkit/config.json")
        for path, context in ((None, "--config"), (absent, absent)):
            with self.subTest(config=path):
                result = self.cli(with_config(args, path), 2, Launch(variables={"THUNDERKIT_PLANNER": "opus5"}))
                situation, _, reason = text(result["detail"]).partition("; ")
                self.assertIn(context, situation)
                self.assertEqual(named(reason), {"THUNDERKIT_EXECUTORS", "THUNDERKIT_REVIEWERS"})
                self.assertEqual((result["evidence_paths"], mapping(result["bindings"])["sources"]), ([], {}))

    def test_invalid_variable_is_named_first_with_or_without_a_config(self) -> None:
        args = self.fixture.arguments()
        for variable, value in (("THUNDERKIT_PLANNER", "bogus"), ("THUNDERKIT_EXECUTORS", "fable51,,opus5"),
                                ("THUNDERKIT_REVIEWERS", "all,sol")):
            for path, evidence in ((str(self.root / "config.json"), ["config.json"]), (None, []),
                                   (str(self.root / ".thunderkit/config.json"), [])):
                with self.subTest(variable=variable, config=path):
                    result = self.cli(with_config(args, path), 2, Launch(variables={**EVERY_CLASS, variable: value}))
                    self.assertTrue(text(result["detail"]).startswith(variable), result["detail"])
                    self.assertEqual((result["evidence_paths"], mapping(result["bindings"])["sources"]), (evidence, {}))

    def test_empty_variables_leave_the_config_classes(self) -> None:
        blank = Launch(variables={**dict.fromkeys(CLASS_VARIABLES, " \t"), "THUNDERKIT_PLANNER": ""})
        result = self.cli(self.fixture.arguments(), launch=blank)
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], bindings["requested"], bindings["sources"]),
                         ("delegate", self.fixture.config["classes"], FROM_CONFIG))

    def test_memory_save_validates_its_candidate_without_the_variables(self) -> None:
        save = ["--skill", "tk-memory", "--operation", "save", "--project-root", str(self.root)]
        valid_planner = Launch(variables={**EVERY_CLASS, "THUNDERKIT_PLANNER": "sol"})
        self.fixture.arguments()
        result = self.cli([*save, "--config", "config.json"], launch=valid_planner)
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], bindings["requested"], bindings["sources"]),
                         ("owned", self.fixture.config["classes"], FROM_CONFIG))
        mapping(self.fixture.config["classes"])["planner"] = "bogus"
        self.fixture.arguments()
        invalid = self.cli([*save, "--config", "config.json"], 2, valid_planner)
        self.assertTrue(text(invalid["detail"]).startswith("classes.planner"), invalid["detail"])
        for config in ([], ["--config", ".thunderkit/config.json"]):
            with self.subTest(config=config):
                missing = self.cli([*save, *config], 2, CHOSEN)
                self.assertEqual((named(missing["detail"]), missing["evidence_paths"]), (set(), []))

    def test_model_free_routes_read_no_classes_when_variables_are_set(self) -> None:
        for skill, operation in CONFIGLESS_ROWS:
            with self.subTest(skill=skill):
                result = self.cli(["--skill", skill, "--operation", operation], launch=CHOSEN)
                self.assertEqual(result["bindings"], {"requested": {}, "effective": {}, "observed": None, "sources": {}})


class ProjectFileTests(ResolverCliCase):
    def route(self, config: str) -> list[str]:
        return ["--skill", "tk-router", "--operation", "route", "--config", config, "--project-root", str(self.root)]

    def project_config(self) -> Path:
        """Write the project's own config, which turns native delegation off, and return its directory."""
        directory = self.root / ".thunderkit"
        directory.mkdir()
        write_json(directory / "config.json", {**self.fixture.config, "delegation": "off"})
        return directory

    def test_unreadable_project_config_is_reported_rather_than_read_as_missing(self) -> None:
        make_unreadable(self, self.project_config())
        for launch in (Launch(), CHOSEN):
            with self.subTest(variables=launch.variables):
                result = self.cli(self.route(str(self.root / ".thunderkit/config.json")), 2, launch)
                self.assertEqual((named(result["detail"]), result["evidence_paths"]), (set(), []))

    def test_unreadable_project_config_file_is_reported_whether_named_or_omitted(self) -> None:
        config = self.project_config() / "config.json"
        if os.geteuid() == 0:
            self.skipTest("permission bits do not bind root")
        self.addCleanup(config.chmod, 0o600)
        config.chmod(0)
        omitted = ["--skill", "tk-router", "--operation", "route", "--project-root", str(self.root)]
        for args in (self.route(str(config)), omitted):
            with self.subTest(args=args):
                result = self.cli(args, 2, CHOSEN)
                self.assertEqual((result["decision"], result["evidence_paths"]), ("blocked", []))

    def test_absent_project_config_behind_a_linked_directory_leaves_the_classes_to_the_variables(self) -> None:
        (self.root / "settings").mkdir()
        (self.root / ".thunderkit").symlink_to(self.root / "settings", target_is_directory=True)
        result = self.cli(self.route(str(self.root / ".thunderkit/config.json")), launch=CHOSEN)
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], bindings["sources"], result["evidence_paths"]), ("owned", FROM_ENVIRONMENT, []))

    def test_target_of_a_dangling_project_config_link_is_not_taken_for_the_absent_config(self) -> None:
        link = self.root / ".thunderkit" / "config.json"
        link.parent.mkdir()
        elsewhere = self.root.parent / f"{self.root.name}-elsewhere" / "config.json"
        for target in (self.root / "settings" / "config.json", elsewhere):
            with self.subTest(target=target):
                link.unlink(missing_ok=True)
                link.symlink_to(target)
                result = self.cli(self.route(str(target)), 2, CHOSEN)
                self.assertEqual((result["decision"], result["evidence_paths"]), ("blocked", []))

    def test_missing_config_keeps_its_error_unless_it_is_the_absent_project_default(self) -> None:
        args = self.fixture.arguments()
        (self.root / ".thunderkit").mkdir()
        (self.root / ".thunderkit/config.json").symlink_to(self.root / "nowhere.json")
        outside = f"{self.root.name}-absent.json"
        for path in (str(self.root.parent / outside), f"../{outside}", str(self.root / "other.json"),
                     ".thunderkit/confg.json", str(self.root / ".thunderkit/config.json")):
            with self.subTest(config=path):
                result = self.cli(with_config(args, path), 2, CHOSEN)
                self.assertIn("must be inside --project-root", text(result["detail"]))
                self.assertEqual(result["evidence_paths"], [])

    def test_omitted_config_still_requires_it_while_the_project_has_its_own(self) -> None:
        self.project_config()
        route = ["--skill", "tk-router", "--operation", "route", "--project-root", str(self.root)]
        result = self.cli(route, 2, CHOSEN)
        self.assertEqual((result["detail"], result["evidence_paths"]),
                         ("--config is required for model-bearing operation tk-router route", []))

    def test_relative_project_config_from_a_subdirectory_does_not_drop_the_root_config(self) -> None:
        self.project_config()
        (self.root / "sub").mkdir()
        result = self.cli(self.route(".thunderkit/config.json"), 2, Launch(variables=EVERY_CLASS, cwd=self.root / "sub"))
        self.assertIn("must be inside --project-root", text(result["detail"]))
        self.assertEqual(result["evidence_paths"], [])

    def test_directory_named_as_evidence_must_be_a_regular_file(self) -> None:
        args = self.fixture.arguments()
        for field, evidence in (("config", []), ("capabilities", ["config.json"]), ("lock", ["config.json", "capabilities.json"])):
            with self.subTest(field=field):
                directory = self.root / f"{field}-directory"
                directory.mkdir()
                index = args.index(f"--{field}")
                result = self.cli([*args[:index + 1], str(directory), *args[index + 2:]], 2)
                self.assertEqual((result["detail"], result["evidence_paths"]), (f"--{field} must be a regular file", evidence))


if __name__ == "__main__":
    unittest.main()
