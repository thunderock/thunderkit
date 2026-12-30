from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy
from itertools import product
from types import MappingProxyType
from typing import Final
import unittest

from model_config_fixtures import LIVE, SENSITIVE, JsonObject, JsonValue, ModelConfigCase

PLANNER, EXECUTORS, REVIEWERS = "THUNDERKIT_PLANNER", "THUNDERKIT_EXECUTORS", "THUNDERKIT_REVIEWERS"
EVERY_CLASS: Final = {PLANNER: " sol ", EXECUTORS: "sol,opus5", REVIEWERS: "all"}
CHOSEN: Final[JsonObject] = {"planner": "sol", "executors": ["sol", "opus5"], "reviewers": "all"}
DEFAULTS: Final[JsonObject] = {"schema_version": 2, "review_families_min": 2, "max_layers": 3,
                               "frozen_paths": [], "ecosystems": ["omo"], "delegation": "auto"}
FROM_CONFIG: Final = {"planner": "config", "executors": "config", "reviewers": "config"}


class ModelConfigNormalizationTests(ModelConfigCase):
    def test_live_choices_are_retained_when_version_is_absent(self) -> None:
        normalized, warnings = self.normalize(deepcopy(LIVE))
        self.assertEqual(normalized, {**LIVE, "schema_version": 2,
                                      "ecosystems": ["omo"], "delegation": "auto"})
        self.assertEqual(warnings, ["schema_version absent; assuming 2"])

    def test_defaults_do_not_choose_models_when_only_classes_are_supplied(self) -> None:
        classes: JsonObject = {"planner": "sol", "executors": ["opus5"], "reviewers": ["fable51"]}
        normalized, _ = self.normalize({"classes": classes})
        self.assertEqual(normalized, {"schema_version": 2, "classes": classes,
                                      "review_families_min": 2, "max_layers": 3,
                                      "frozen_paths": [], "ecosystems": ["omo"],
                                      "delegation": "auto"})

    def test_explicit_options_are_retained_when_they_differ_from_defaults(self) -> None:
        raw: JsonObject = {**deepcopy(LIVE), "schema_version": 2, "review_families_min": 4,
                           "max_layers": 1, "ecosystems": [], "delegation": "off", "decided_at": "",
                           "frozen_paths": [".", "./src/file", "folder/file", "name..md", "資料/file"]}
        normalized, warnings = self.normalize(raw)
        self.assertEqual(normalized, raw)
        self.assertEqual(warnings, [])

    def test_output_is_detached_when_caller_changes_a_normalized_list(self) -> None:
        raw = deepcopy(LIVE)
        normalized, _ = self.normalize(raw)
        classes = normalized["classes"]
        assert isinstance(classes, dict)
        executors = classes["executors"]
        assert isinstance(executors, list)
        executors.append("sol")
        self.assertEqual(raw, LIVE)

    def test_frozen_paths_are_rejected_when_containing_ascii_controls(self) -> None:
        path = f"src/{SENSITIVE}/file"
        for codepoint, offset in product((*range(32), 127), (0, 4, len(path))):
            with self.subTest(codepoint=codepoint, offset=offset):
                raw: JsonObject = {**deepcopy(LIVE), "frozen_paths": [
                    "LICENSE", path[:offset] + chr(codepoint) + path[offset:]]}

                detail = self.error_detail(lambda: self.normalize(raw))

                self.assertIn("frozen_paths[1]", detail)
                self.assertNotIn(chr(codepoint), detail)

    def test_frozen_paths_are_preserved_when_valid_repo_relative_names(self) -> None:
        for path in (".", "./src", "資料/file", "café/😀.txt", "folder/file name",
                     " leading/trailing ", " ", "name..md", "src/.../file",
                     "src/~file", "src/\u0080file", "src/\u00a0file"):
            with self.subTest(path=path):
                raw: JsonObject = {**deepcopy(LIVE), "schema_version": 2,
                                   "ecosystems": ["omo"], "delegation": "off", "frozen_paths": [path]}

                normalized, warnings = self.normalize(raw)

                self.assertEqual(normalized, raw)
                self.assertEqual(warnings, [])

    def test_complete_legacy_schema_is_converted_only_in_memory(self) -> None:
        reviews: tuple[JsonValue, ...] = (["sol", "opus5"], "all")
        for review, version, date in product(reviews, (None, 1, 2), (None, "", "2026-09-04")):
            with self.subTest(review=review, version=version, date=date):
                raw = {key: value for key, value in deepcopy(LIVE).items()
                       if key not in ("classes", "decided_at")}
                raw["models"] = {"plan": "opus5", "critical_path": "fable51", "review": review}
                if version is not None:
                    raw["schema_version"] = version
                if date is not None:
                    raw["decided_at"] = date
                normalized, warnings = self.normalize(raw)
                expected = {key: value for key, value in raw.items() if key != "models"}
                self.assertEqual(normalized, {**expected, "schema_version": 2,
                    "classes": {"planner": "opus5", "executors": ["fable51"], "reviewers": review},
                    "ecosystems": ["omo"], "delegation": "auto"})
                self.assertEqual(warnings, ["legacy models schema converted (preview only; not saved)"])

    def test_invalid_fields_report_the_key_without_side_effects(self) -> None:
        cases: dict[str, list[JsonValue]] = {
            "schema_version": [1, 3, "2", 2.0, True, None],
            "classes": [None, [], {}],
            "classes.planner": [None, [], {}, 42, "", "missing", SENSITIVE],
            "classes.executors": [None, "opus5", [], ["opus5", "opus5"], [1], [[]], ["missing"]],
            "classes.reviewers": [None, "opus5", [], ["sol", "sol"], [True], ["all"], ["missing"]],
            "review_families_min": [1, "2", 2.0, True, None, float("nan"), float("inf")],
            "max_layers": [0, "1", 1.0, True, None, float("nan"), float("-inf")],
            "frozen_paths": ["LICENSE", ["../x"], ["a/../x"], ["/abs"], ["a\\..\\x"],
                             ["C:\\x"], ["C:x"], [""], ["\u0000"], [2], [None],
                             ["src\\x.py"], ["folder\\file"], ["a/.."], [".."],
                             ["//server/share"], ["C:/x"], ["src/" + SENSITIVE + "/../x"]],
            "ecosystems": ["omo", [False], None, ["omo", "omo"], ["retired", "omo", "retired"]],
            "delegation": ["maybe", None, True, []],
            "decided_at": [20260904, None],
        }
        for field, values in cases.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    raw = deepcopy(LIVE)
                    parent = raw["classes"] if field.startswith("classes.") else raw
                    assert isinstance(parent, dict)
                    parent[field.split(".")[-1]] = value
                    self.assertIn(field, self.error_detail(lambda: self.normalize(raw)))

    def test_ecosystems_other_than_omo_are_dropped_with_one_warning(self) -> None:
        warning = ("ecosystems: entries other than 'omo' dropped; oh-my-openagent is the only ecosystem "
                   "(preview only; not saved)")
        cases: tuple[tuple[list[JsonValue], list[JsonValue]], ...] = (
            (["omo", "retired-peer", "another-peer"], ["omo"]), (["retired-peer"], []), ([SENSITIVE, "omo"], ["omo"]))
        for ecosystems, kept in cases:
            with self.subTest(ecosystems=ecosystems):
                # Given a canonical config that still lists ecosystems Thunderkit no longer has.
                raw: JsonObject = {**deepcopy(LIVE), "schema_version": 2, "ecosystems": ecosystems}
                # When reading it.
                normalized, warnings = self.normalize(raw)
                # Then only omo stays, with one warning that echoes no entry, and the source is unchanged.
                self.assertEqual(normalized["ecosystems"], kept)
                self.assertEqual(warnings, [warning])
                self.assertNotIn(SENSITIVE, " ".join(warnings))
        normalized, warnings = self.normalize({**deepcopy(LIVE), "schema_version": 2, "ecosystems": ["omo"]})
        self.assertEqual((normalized["ecosystems"], warnings), (["omo"], []))

    def test_mixed_or_incomplete_legacy_schema_is_rejected(self) -> None:
        complete: JsonObject = {"plan": "opus5", "critical_path": "fable51", "review": ["sol"]}
        cases: list[JsonObject] = [{**deepcopy(LIVE), "models": complete}, {"models": None}]
        cases.extend({"models": {key: value for key, value in complete.items() if key != absent}}
                     for absent in complete)
        for raw in cases:
            with self.subTest(raw=raw):
                self.assertEqual(self.error_detail(lambda: self.normalize(raw)),
                                 "mixed or incomplete legacy schema")

    def test_unknown_keys_are_rejected_in_every_config_object(self) -> None:
        for extra in ("critical_model", "review_families", SENSITIVE):
            cases: list[JsonObject] = [
                {**LIVE, extra: "sol"},
                {"classes": {"planner": "sol", "executors": ["sol"], "reviewers": "all", extra: 1}},
                {"models": {"plan": "sol", "critical_path": "sol", "review": "all", extra: 1}}]
            for raw in cases:
                with self.subTest(extra=extra, raw=raw):
                    self.assertIn("unknown", self.error_detail(lambda: self.normalize(raw)))

    def test_invalid_complete_legacy_fields_name_the_original_key(self) -> None:
        cases: tuple[tuple[str, JsonValue], ...] = (
            ("plan", "missing"), ("critical_path", ["opus5"]), ("review", []))
        for key, value in cases:
            with self.subTest(key=key):
                models: JsonObject = {"plan": "opus5", "critical_path": "fable51", "review": "all"}
                models[key] = value
                self.assertIn(f"models.{key}", self.error_detail(lambda: self.normalize({"models": models})))

    def test_catalog_and_missing_classes_are_validated(self) -> None:
        self.assertIn("classes", self.error_detail(lambda: self.normalize({"schema_version": 2})))
        for absent in ("planner", "executors", "reviewers"):
            classes: JsonObject = {"planner": "sol", "executors": ["sol"], "reviewers": "all"}
            del classes[absent]
            with self.subTest(absent=absent):
                self.assertIn("classes." + absent, self.error_detail(lambda: self.normalize({"classes": classes})))
        invalid_models: tuple[JsonValue, ...] = (None, [], "opus5")
        for models in invalid_models:
            with self.subTest(models=models):
                self.catalog = {"models": models}
                self.assertIn("catalog.models", self.error_detail(lambda: self.normalize(deepcopy(LIVE))))


class ClassVariableTests(ModelConfigCase):
    def sources(self, environ: Mapping[str, str] | None) -> dict[str, str]:
        result: dict[str, str] = self.api.class_sources(environ)
        return result

    def classes(self, raw: JsonObject | None, environ: Mapping[str, str]) -> JsonValue:
        return self.normalize(raw, environ)[0]["classes"]

    def test_class_variables_name_one_environment_variable_per_class(self) -> None:
        self.assertEqual(self.api.CLASS_VARIABLES, {"planner": PLANNER, "executors": EXECUTORS, "reviewers": REVIEWERS})

    def test_config_reads_as_before_when_no_class_variable_is_set(self) -> None:
        legacy: JsonObject = {"models": {"plan": "opus5", "critical_path": "fable51", "review": "all"}}
        invalid: JsonObject = {"classes": {"planner": "missing", "executors": ["sol"], "reviewers": "all"}}
        for environ in (None, {}, {"THUNDERKIT_HOME": "sol"}):
            for raw in (deepcopy(LIVE), {"classes": deepcopy(CHOSEN), "max_layers": 2}, legacy):
                with self.subTest(environ=environ, raw=raw):
                    self.assertEqual(self.normalize(raw, environ), self.normalize(raw))
            self.assertEqual(self.error_detail(lambda: self.normalize(invalid, environ)),
                             self.error_detail(lambda: self.normalize(invalid)))
            self.assertEqual(self.sources(environ), FROM_CONFIG)

    def test_each_class_variable_replaces_only_its_own_class(self) -> None:
        today, warnings = self.normalize(deepcopy(LIVE))
        classes = LIVE["classes"]
        assert isinstance(classes, dict)
        for cls, variable, value, chosen in (("planner", PLANNER, "sol", "sol"), ("executors", EXECUTORS, "sol", ["sol"]),
                                             ("reviewers", REVIEWERS, "all", "all")):
            with self.subTest(variable=variable):
                expected = {**today, "classes": {**classes, cls: chosen}}
                self.assertEqual(self.normalize(deepcopy(LIVE), {variable: value}), (expected, warnings))
                self.assertEqual(self.sources({variable: value}), {**FROM_CONFIG, cls: "environment"})

    def test_executors_keep_their_order_without_surrounding_whitespace(self) -> None:
        environ = {PLANNER: "\tfable51 ", EXECUTORS: " sol , opus5,fable51 "}
        self.assertEqual(self.classes(deepcopy(LIVE), environ), {
            "planner": "fable51", "executors": ["sol", "opus5", "fable51"], "reviewers": ["opus5", "fable51", "sol"]})

    def test_reviewers_take_all_or_a_list_of_keys(self) -> None:
        for value, reviewers in ((" all\n", "all"), ("sol", ["sol"]), ("sol, opus5", ["sol", "opus5"])):
            with self.subTest(value=value):
                classes = self.classes(deepcopy(LIVE), {REVIEWERS: value})
                assert isinstance(classes, dict)
                self.assertEqual(classes["reviewers"], reviewers)

    def test_empty_or_blank_variables_leave_the_config_classes(self) -> None:
        for value in ("", " ", "\t\n "):
            with self.subTest(value=value):
                environ = dict.fromkeys((PLANNER, EXECUTORS, REVIEWERS), value)
                self.assertEqual(self.normalize(deepcopy(LIVE), environ), self.normalize(deepcopy(LIVE)))
                self.assertEqual(self.sources(environ), FROM_CONFIG)

    def test_invalid_variables_are_rejected_naming_the_variable_first(self) -> None:
        # A whole-value defect names the bare variable; a bad key names the variable or its item, then a colon.
        cases = ((PLANNER, "sol,opus5", f"{PLANNER} "), (PLANNER, "sol,", f"{PLANNER} "), (EXECUTORS, "sol,,opus5", f"{EXECUTORS} "),
                 (EXECUTORS, "sol,", f"{EXECUTORS} "), (REVIEWERS, ",sol", f"{REVIEWERS} "), (EXECUTORS, "sol, sol", f"{EXECUTORS} "),
                 (REVIEWERS, "opus5,opus5", f"{REVIEWERS} "), (PLANNER, SENSITIVE, f"{PLANNER}: "), (PLANNER, "all", f"{PLANNER}: "),
                 (EXECUTORS, f"sol,{SENSITIVE}", f"{EXECUTORS}[1]: "), (EXECUTORS, "all", f"{EXECUTORS}[0]: "),
                 (REVIEWERS, "all,sol", f"{REVIEWERS}[0]: "), (REVIEWERS, "sol, all", f"{REVIEWERS}[1]: "))
        for variable, value, prefix in cases:
            with self.subTest(variable=variable, value=value):
                detail = self.error_detail(lambda: self.normalize(deepcopy(LIVE), {variable: value}))
                self.assertTrue(detail.startswith(prefix), detail)

    def test_retired_keys_in_variables_name_their_replacement(self) -> None:
        for variable, value, prefix in ((PLANNER, "opus48", f"{PLANNER}: "), (EXECUTORS, "sol,opus48", f"{EXECUTORS}[1]: "),
                                        (REVIEWERS, " opus48 ", f"{REVIEWERS}[0]: ")):
            with self.subTest(variable=variable):
                detail = self.error_detail(lambda: self.normalize(deepcopy(LIVE), {variable: value}))
                self.assertTrue(detail.startswith(prefix), detail)
                self.assertIn("'opus5'", detail)

    def test_legacy_selection_is_converted_before_variables_replace_its_classes(self) -> None:
        legacy: JsonObject = {"models": {"plan": "opus5", "critical_path": "fable51", "review": "all"}}
        normalized, warnings = self.normalize(legacy, {EXECUTORS: "sol", REVIEWERS: "opus5"})
        self.assertEqual(normalized["classes"], {"planner": "opus5", "executors": ["sol"], "reviewers": ["opus5"]})
        self.assertEqual(warnings, self.normalize(legacy)[1])
        mixed: JsonObject = {**legacy, "classes": deepcopy(CHOSEN)}
        self.assertEqual(self.error_detail(lambda: self.normalize(mixed, EVERY_CLASS)),
                         self.error_detail(lambda: self.normalize(mixed)))
        invalid: JsonObject = {"models": {"plan": "missing", "critical_path": "fable51", "review": "all"}}
        self.assertIn("models.plan", self.error_detail(lambda: self.normalize(invalid, EVERY_CLASS)))

    def test_absent_project_file_when_variables_choose_every_class(self) -> None:
        normalized, warnings = self.normalize(None, EVERY_CLASS)
        self.assertEqual((normalized, warnings), ({**DEFAULTS, "classes": CHOSEN}, []))
        self.assertEqual(self.sources(EVERY_CLASS), dict.fromkeys(FROM_CONFIG, "environment"))
        selected = self.api.selected_models(normalized, self.catalog)
        self.assertEqual((selected["planner"], selected["executors"], selected["reviewers_mode"]),
                         ("sol", ["sol", "opus5"], "all"))

    def test_absent_project_file_when_variables_are_partial_names_each_missing_one(self) -> None:
        cases: tuple[tuple[dict[str, str], set[str]], ...] = (
            ({}, {PLANNER, EXECUTORS, REVIEWERS}), ({PLANNER: "sol"}, {EXECUTORS, REVIEWERS}),
            ({EXECUTORS: "sol", REVIEWERS: "all"}, {PLANNER}), ({**EVERY_CLASS, EXECUTORS: " "}, {EXECUTORS}))
        for environ, missing in cases:
            with self.subTest(environ=environ):
                detail = self.error_detail(lambda: self.normalize(None, environ))
                self.assertEqual({name for name in (PLANNER, EXECUTORS, REVIEWERS) if name in detail}, missing)
        self.assertEqual(self.error_detail(lambda: self.normalize(None)), self.error_detail(lambda: self.normalize(None, None)))

    def test_config_without_classes_when_variables_choose_every_class(self) -> None:
        options: JsonObject = {"schema_version": 2, "max_layers": 1, "delegation": "off", "frozen_paths": ["LICENSE"]}
        self.assertEqual(self.normalize(options, EVERY_CLASS), ({**DEFAULTS, **options, "classes": CHOSEN}, []))
        self.assertEqual(self.normalize({}, EVERY_CLASS)[1], self.normalize(deepcopy(LIVE))[1])
        detail = self.error_detail(lambda: self.normalize(options, {PLANNER: "sol"}))
        self.assertEqual({name for name in (PLANNER, EXECUTORS, REVIEWERS) if name in detail}, {EXECUTORS, REVIEWERS})

    def test_config_classes_replaced_by_variables_are_not_validated(self) -> None:
        broken: JsonObject = {**deepcopy(LIVE), "classes": {"planner": SENSITIVE, "executors": [], "reviewers": ["sol", "sol"]}}
        self.assertEqual(self.classes(broken, EVERY_CLASS), CHOSEN)
        partly: JsonObject = {"classes": {"planner": SENSITIVE, "executors": ["opus5"], "reviewers": "all"}}
        self.assertEqual(self.classes(partly, {PLANNER: "sol"}), {"planner": "sol", "executors": ["opus5"], "reviewers": "all"})
        self.assertIn("classes.planner", self.error_detail(lambda: self.normalize(partly, {EXECUTORS: "sol"})))
        self.assertIn("unknown", self.error_detail(lambda: self.normalize({"classes": {**deepcopy(CHOSEN), "extra": 1}},
                                                                          EVERY_CLASS)))
        self.assertIn("classes", self.error_detail(lambda: self.normalize({"classes": []}, EVERY_CLASS)))

    def test_inputs_stay_unchanged_when_variables_replace_classes(self) -> None:
        raw: JsonObject = {**deepcopy(LIVE), "classes": {"planner": "missing", "executors": ["opus5"], "reviewers": "all"}}
        before = deepcopy(raw)
        environ = MappingProxyType({PLANNER: " sol ", EXECUTORS: "fable51"})
        classes = self.classes(raw, environ)
        assert isinstance(classes, dict) and isinstance(classes["executors"], list)
        classes["executors"].append("sol")
        self.assertEqual((raw, dict(environ)), (before, {PLANNER: " sol ", EXECUTORS: "fable51"}))
        self.assertEqual(self.classes(raw, environ), {"planner": "sol", "executors": ["fable51"], "reviewers": "all"})


if __name__ == "__main__":
    unittest.main()
