from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy
import json
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from typing import Final
import unittest

from resolution_fixtures import (BAD_PATHS, BINDING_KEYS, CLASS_VARIABLES, CONFIGLESS_ROWS, KEYS, REFERENCES, SCRATCH,
                                 SCRIPT, SHAPE_ROWS, Fixture, JsonObject, JsonValue,
                                 mapping, scrubbed_environment, sequence, text)
import scenario_fixtures

# The fixture's own classes, spelled with the whitespace the variables may carry.
EVERY_CLASS: Final = {"THUNDERKIT_PLANNER": " opus5 ", "THUNDERKIT_EXECUTORS": "fable51",
                      "THUNDERKIT_REVIEWERS": "fable51, opus5"}
FROM_ENVIRONMENT: Final = {"planner": "environment", "executors": "environment", "reviewers": "environment"}
FROM_CONFIG: Final = {"planner": "config", "executors": "config", "reviewers": "config"}


def named(detail: JsonValue) -> set[str]:
    return {variable for variable in CLASS_VARIABLES if variable in text(detail)}


def with_config(args: list[str], path: str | None) -> list[str]:
    """The arguments with --config naming another path, or without --config when path is None."""
    index = args.index("--config")
    return [*args[:index], *([] if path is None else ["--config", path]), *args[index + 2:]]


class ResolutionCliTests(unittest.TestCase):
    def setUp(self) -> None:
        SCRATCH.mkdir(parents=True, exist_ok=True)
        temporary = tempfile.TemporaryDirectory(dir=SCRATCH)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.fixture = Fixture(self.root)

    def cli(self, args: list[str], exit_code: int = 0, script: Path = SCRIPT,
            environment: Mapping[str, str] | None = None) -> JsonObject:
        process = subprocess.run([sys.executable, "-B", str(script), *args, "--json"], cwd=self.root,
                                 env=scrubbed_environment(environment), capture_output=True, text=True,
                                 check=False, timeout=15)
        self.assertEqual(process.returncode, exit_code, process.stderr)
        result: JsonValue = json.loads(process.stdout)
        record = mapping(result)
        self.assertEqual(set(record), KEYS)
        self.assertEqual(set(mapping(record["bindings"])), BINDING_KEYS)
        self.assertIsNone(mapping(record["bindings"])["observed"])
        if exit_code == 2:
            self.assertEqual(record["reason_code"], "invalid_config")
        if record["decision"] != "delegate":
            self.assertEqual(mapping(record["bindings"])["effective"], {})
        return record

    def test_cli_preserves_inputs_when_computing_one_decision(self) -> None:
        args = self.fixture.arguments()
        paths = [path for path in self.root.rglob("*") if path.is_file()]
        paths += [REFERENCES / "dependencies.json", REFERENCES / "models.json"]
        before = {path: path.read_bytes() for path in paths}
        entries = set(self.root.rglob("*"))
        result = self.cli(args)
        self.assertEqual(result["decision"], "delegate")
        self.assertEqual(before, {path: path.read_bytes() for path in paths})
        self.assertEqual(set(self.root.rglob("*")), entries)

    def test_missing_evidence_when_native_descriptor_is_blank(self) -> None:
        for host, skill, slot, decision, code in (("opencode", "tk-plan", "root", "blocked", 1),
                                                 ("opencode", "tk-map", "executors", "fallback", 0)):
            for descriptor in (" \t ", "", " ", "\t", "\r\n", "\u2003"):
                with self.subTest(host=host, skill=skill, descriptor=descriptor):
                    f = Fixture(self.root, host, skill)
                    mapping(mapping(f.snapshot["model_bindings"])[slot])["descriptor"] = descriptor
                    result = self.cli(f.arguments(), code)
                    self.assertEqual((result["decision"], result["reason_code"]), (decision, "missing_evidence"))

    def test_descriptor_preserved_when_nonblank_text_has_surrounding_whitespace(self) -> None:
        descriptor = " \tfixture:custom descriptor\t "
        for host, skill, slot in (("opencode", "tk-plan", "root"), ("opencode", "tk-map", "executors")):
            with self.subTest(host=host, skill=skill):
                f = Fixture(self.root, host, skill)
                mapping(mapping(f.snapshot["model_bindings"])[slot])["descriptor"] = descriptor
                result = self.cli(f.arguments())
                self.assertEqual((result["decision"], result["reason_code"]), ("delegate", "compatible"))
                binding = mapping(mapping(mapping(result["bindings"])["effective"])[slot])
                self.assertEqual(binding["descriptor"], descriptor)

    def test_exit_one_when_selected_model_is_not_effective(self) -> None:
        root = mapping(mapping(self.fixture.snapshot["model_bindings"])["root"])
        mapping(sequence(root["members"])[0])["model_id"] = "wrong"
        result = self.cli(self.fixture.arguments(), 1)
        self.assertEqual(result["reason_code"], "model_mismatch")

    def test_configless_utilities_when_optional_inputs_are_unreadable(self) -> None:
        for skill, operation in CONFIGLESS_ROWS:
            with self.subTest(skill=skill):
                result = self.cli(["--skill", skill, "--operation", operation,
                                   "--config", "unreadable", "--capabilities", "unreadable"])
                self.assertEqual((result["decision"], result["reason_code"]), ("owned", "owned_policy"))
                self.assertEqual(result["evidence_paths"], [])
                self.assertEqual(mapping(result["bindings"])["requested"], {})
        self.assertEqual(self.cli(["--skill", "tk-ask"])["evidence_paths"], [])

    def test_required_config_when_owned_operation_bears_models(self) -> None:
        for skill, operation in (("tk-plan", "plan"), ("tk-router", "route"), ("tk-memory", "save"),
                                  ("tk-handoff", "restore"), ("tk-test", "preflight"), ("tk-review", "plan")):
            with self.subTest(skill=skill):
                result = self.cli(["--skill", skill, "--operation", operation], 2)
                self.assertEqual(result["evidence_paths"], [])

    def test_owned_routes_when_snapshot_is_unread(self) -> None:
        cases: tuple[tuple[list[str], JsonObject, str], ...] = (
            ([], {"delegation": "off"}, "disabled"), ([], {"ecosystems": []}, "owned_policy"),
            (["--skill", "tk-review", "--operation", "plan"], {}, "owned_policy"),
            (["--skill", "tk-grill"], {"ecosystems": ["omo"]}, "owned_policy"))
        for extra, options, reason in cases:
            self.fixture.config = {"classes": deepcopy(mapping(self.fixture.config["classes"])), **options}
            args = self.fixture.arguments() + extra + ["--capabilities", str(self.root.parent / "unread")]
            result = self.cli(args)
            self.assertEqual(result["reason_code"], reason)
            self.assertEqual(result["evidence_paths"], ["config.json"])

    def test_invalid_config_when_delegation_is_off(self) -> None:
        self.fixture.config.update(delegation="off", ecosystems=["omo", "omo"])
        self.cli(self.fixture.arguments(), 2)

    def test_unknown_requests_and_missing_arguments_when_parsing_cli(self) -> None:
        for extra in (["--skill", "tk-ghost"], ["--operation", "ghost"], ["--unknown"],
                      ["--catalog", "missing.json"], ["--project-root", "missing"],
                      ["--capabilities", "missing.json"], ["--project-root", str(self.root / "config.json")]):
            with self.subTest(extra=extra):
                self.cli(self.fixture.arguments() + extra, 2)
        self.cli([], 2)

    def test_malformed_json_when_opened_evidence_is_recorded(self) -> None:
        for source in ("config", "capabilities"):
            for data in ("{", "[]", '{"x":1,"x":2}', '{"x":NaN}', '{"x":1e400}'):
                with self.subTest(source=source, data=data):
                    args = self.fixture.arguments()
                    (self.root / f"{source}.json").write_text(data, encoding="utf-8")
                    result = self.cli(args, 2)
                    self.assertEqual(result["evidence_paths"], ["config.json"] if source == "config" else ["config.json", "capabilities.json"])

    def test_outside_evidence_when_project_boundary_is_explicit(self) -> None:
        for source in ("config", "capabilities"):
            args = self.fixture.arguments() + [f"--{source}", str(REFERENCES / "models.json")]
            result = self.cli(args, 2)
            self.assertEqual(result["evidence_paths"], [] if source == "config" else ["config.json"])

    def test_malformed_snapshot_when_top_level_types_disagree(self) -> None:
        original = deepcopy(self.fixture.snapshot)
        for field, value in SHAPE_ROWS:
            self.fixture.snapshot = {**original, field: value}
            self.cli(self.fixture.arguments(), 2)

    def test_malformed_snapshot_when_nested_types_disagree(self) -> None:
        for field, value in (("root", 1), ("root", "bad\x00path"), ("source", None), ("version", False),
                             ("loaded_skills", []), ("package", {})):
            original = self.fixture.peer[field]
            self.fixture.peer[field] = value
            self.cli(self.fixture.arguments(), 2)
            self.fixture.peer[field] = original
        for field, value in (("path", []), ("path", "bad\x7fpath"), ("sha256", 1)):
            original_loaded = self.fixture.loaded[field]
            self.fixture.loaded[field] = value
            self.cli(self.fixture.arguments(), 2)
            self.fixture.loaded[field] = original_loaded

    def test_malformed_bindings_when_slot_or_member_shape_is_wrong(self) -> None:
        bindings = mapping(self.fixture.snapshot["model_bindings"])
        original = deepcopy(mapping(bindings["root"]))
        cases: tuple[tuple[str, JsonValue], ...] = (
            ("descriptor", []), ("method", "invented"), ("method", None), ("method", "delegate_route"),
            ("method", "explicit_dispatch"), ("members", {}), ("members", [None]),
            ("members", [{"catalog_key": [], "provider": "x", "model_id": "y"}]))
        for field, value in cases:
            bindings["root"] = {**original, field: value}
            self.cli(self.fixture.arguments(), 2)

    def test_manifest_paths_when_nonportable_before_any_peer_read(self) -> None:
        target = self.fixture.target
        provenance = mapping(target["provenance"])
        pin = mapping(mapping(self.fixture.manifest["ecosystems"])["omo"])
        identity = mapping(pin["provenance_root"])
        original = deepcopy(provenance)
        for path in BAD_PATHS:
            for location in ("entrypoint", "files", "identity_file", "identity_root"):
                with self.subTest(path=path, location=location):
                    provenance.clear()
                    provenance.update(deepcopy(original))
                    identity.update(identity_file="package.json", identity_root="node_modules/oh-my-opencode")
                    if location in ("identity_file", "identity_root"):
                        identity[location] = path
                    elif location == "files":
                        sequence(provenance["files"]).append(path)
                    else:
                        provenance[location] = path
                    self.cli(self.fixture.arguments(), 2)

    def test_manifest_shapes_when_contract_is_malformed(self) -> None:
        original = deepcopy(self.fixture.target)
        cases: tuple[tuple[str, JsonValue], ...] = (
            ("requires", None), ("requires", ["unknown:x"]), ("requires", ["model-binding:other"]),
            ("mode", "invented"), ("native_roles", {}), ("native_roles", {"root": "reviewers"}),
            ("provenance", {}), ("selector", "wrong"), ("canonical_name", "forbidden"))
        for field, value in cases:
            self.fixture.target.clear()
            self.fixture.target.update({**original, field: value})
            self.cli(self.fixture.arguments(), 2)

    def test_pin_identity_when_root_name_or_entrypoint_pattern_disagree(self) -> None:
        identity = mapping(mapping(mapping(self.fixture.manifest["ecosystems"])["omo"])["provenance_root"])
        original = deepcopy(identity)
        cases: tuple[tuple[str, JsonValue], ...] = (
            ("identity_root", "oh-my-opencode"), ("identity_root", "node_modules/oh-my-openagent"),
            ("identity_root", "node_modules/oh-my-opencode/dist"), ("identity_fields", {"name": "oh-my-openagent"}),
            ("identity_fields", {"name": "oh-my-opencode", "version": "1.0.0"}),
            ("entrypoint_pattern", "dist/skills/<skill_name>/SKILL.md"), ("entrypoint_pattern", "packages/shared-skills/skills/SKILL.md"))
        for field, value in cases:
            with self.subTest(field=field, value=value):
                identity.clear()
                identity.update({**deepcopy(original), field: value})
                self.cli(self.fixture.arguments(), 2)

    def test_unavailable_targets_when_flags_or_other_hosts_claim_readiness(self) -> None:
        for host, reason in (("other-host", "unsupported_host"), ("opencode", "peer_missing")):
            self.fixture.snapshot.update(host=host, peers={}, ready=True)
            result = self.cli(self.fixture.arguments())
            self.assertEqual((result["decision"], result["reason_code"]), ("fallback", reason))

    def test_denials_when_required_tools_delivery_or_lookup_consent_are_missing(self) -> None:
        for skill, operation, field, code, reason in (("tk-plan", "plan", "tools", 0, "capability_missing"),
                ("tk-execute", "execute", "consents", 1, "capability_missing"),
                ("tk-handoff", "lookup", "consents", 0, "missing_evidence")):
            f = Fixture(self.root, "opencode", skill)
            f.snapshot[field] = []
            self.assertEqual(self.cli(f.arguments(operation), code)["reason_code"], reason)

    def test_lock_when_git_head_or_schema_is_wrong(self) -> None:
        original = deepcopy(self.fixture.lock)
        cases: tuple[tuple[str, JsonValue], ...] = (
            ("git_head", None), ("git_head", "0123456789ABCDEF0123456789ABCDEF01234567"), ("git_head", "0" * 39),
            ("git_head", "main"), ("schema_version", 1), ("source_commit", "0" * 40))
        for field, value in cases:
            with self.subTest(field=field, value=value):
                self.fixture.lock = deepcopy(original)
                if value is None:
                    self.fixture.lock.pop(field)
                else:
                    self.fixture.lock[field] = value
                result = self.cli(self.fixture.arguments(), 2)
                self.assertEqual(result["evidence_paths"], ["config.json", "capabilities.json", "lock.json"])

    def test_missing_lock_when_named_points_at_the_lock_tool(self) -> None:
        args = self.fixture.arguments()
        (self.root / "lock.json").unlink()
        index = args.index("--lock")
        for value in (str(self.root / "lock.json"), "lock.json", str(self.root / ".thunderkit" / "peers.lock.json")):
            with self.subTest(lock=value):
                result = self.cli([*args[:index + 1], value, *args[index + 2:]], 2)
                detail = text(result["detail"])
                self.assertEqual(result["decision"], "blocked")
                self.assertTrue(detail.startswith(f"No project lock at {value}: "), detail)
                self.assertIn("thunderkit_lock", detail)
                self.assertEqual(result["evidence_paths"], ["config.json", "capabilities.json"])
        outside = self.cli([*args[:index + 1], str(REFERENCES / "dependencies.json"), *args[index + 2:]], 2)
        self.assertIn("must be inside --project-root", text(outside["detail"]))

    def test_lock_recipes_when_the_project_lock_is_missing_or_stale(self) -> None:
        library = scenario_fixtures.FixtureLibrary.load(Path(__file__).resolve().parent / "fixtures")
        for skill, definition in mapping(library.manifest["skills"]).items():
            targets = [mapping(target) for target in sequence(mapping(definition)["targets"]) if mapping(target)["ecosystem"] == "omo"]
            operation = text(sequence(targets[0]["operations"])[0]) if targets else None
            rows = (("opencode_omo_full", True, "delegate", "compatible"), ("opencode_omo_unlocked", False, "fallback", "peer_unlocked"),
                    ("opencode_omo_stale_lock", True, "fallback", "version_mismatch"))
            for recipe, locked, decision, reason in rows if operation is not None else ():
                with self.subTest(skill=skill, recipe=recipe):
                    root = self.root / f"{skill}-{recipe}"
                    root.mkdir()
                    prepared = library.prepare(root, scenario_fixtures.CaseInputs(skill, operation, "opencode", recipe))
                    self.assertEqual("--lock" in prepared.argv, locked)
                    result = self.cli(list(prepared.argv))
                    self.assertEqual((result["decision"], result["reason_code"]), (decision, reason))

    def test_denial_when_forged_loaded_digest_matches_tampered_bytes(self) -> None:
        f = self.fixture
        Path(text(f.loaded["path"])).write_bytes(b"tampered")
        f.loaded["sha256"] = hashlib.sha256(b"tampered").hexdigest()
        self.assertEqual(self.cli(f.arguments())["reason_code"], "source_mismatch")

    def test_model_denial_when_key_is_out_of_class_retired_or_not_the_host_identity(self) -> None:
        # fable51 is outside the planner class; Bedrock without OpenCode's provider id is not the host's identity;
        # opus48 left the catalog. Sol through its OpenCode mapping binds.
        rows: tuple[tuple[str, str, str, str, int], ...] = (
            ("fable51", "root", "amazon-bedrock", "us.anthropic.claude-fable-5-1", 1),
            ("opus5", "momus", "bedrock", "us.anthropic.claude-opus-5", 1),
            ("opus48", "oracle", "anthropic", "claude-opus-4-8", 1),
            ("sol", "momus", "openai", "gpt-5.6-sol", 0))
        for key, slot, provider, model_id, code in rows:
            with self.subTest(key=key, provider=provider):
                f = Fixture(self.root)
                mapping(f.config["classes"])["reviewers"] = "all"
                mapping(mapping(f.snapshot["model_bindings"])[slot])["members"] = [
                    {"catalog_key": key, "provider": provider, "model_id": model_id}]
                result = self.cli(f.arguments(), code)
                self.assertEqual((result["decision"], result["reason_code"]),
                                 ("delegate", "compatible") if code == 0 else ("blocked", "model_mismatch"))

    def test_retired_model_key_when_configured_names_its_replacement(self) -> None:
        # Given a project config that still selects a model the catalog retired.
        mapping(self.fixture.config["classes"])["planner"] = "opus48"
        # When resolving, then the config is invalid and the detail names the replacement key.
        result = self.cli(self.fixture.arguments(), 2)
        self.assertIn("'opus48' was removed from the catalog; choose 'opus5' instead", result["detail"])

    def test_home_shape_when_malformed_inputs_must_not_raise_tracebacks(self) -> None:
        f = Fixture(self.root, "opencode", "tk-execute")
        sequence(f.target["requires"]).append("runtime_home:isolated")
        cases: tuple[JsonValue, ...] = (True, [], {"path": 1, "parent_home": "a", "dispatcher_home": "a"},
                                        {"path": "a\x00b", "parent_home": "a", "dispatcher_home": "a"})
        for value in cases:
            f.snapshot["runtime_home"] = value
            self.cli(f.arguments(), 2)

    def test_relocated_payload_when_only_three_runtime_scripts_exist(self) -> None:
        scripts, references = self.root / "scripts", self.root / "references"
        scripts.mkdir()
        references.mkdir()
        for name in ("tk-resolve.py", "capability_gates.py", "model_config.py", "peer_lock.py"):
            self.assertTrue((REFERENCES / name).is_file(), name)
            shutil.copyfile(REFERENCES / name, scripts / name)
        shutil.copyfile(REFERENCES / "models.json", references / "models.json")
        args = self.fixture.arguments()
        shutil.copyfile(self.root / "dependencies.json", references / "dependencies.json")
        manifest = args.index("--manifest")
        args = args[:manifest] + args[manifest + 2:]
        result = self.cli(args, script=scripts / "tk-resolve.py")
        self.assertEqual(result["decision"], "delegate")
        self.assertFalse((scripts / "__pycache__").exists())

    def test_resource_lookup_when_assets_exist_only_above_the_skill(self) -> None:
        scripts = self.root / "nested/scripts"
        scripts.mkdir(parents=True)
        for name in ("tk-resolve.py", "capability_gates.py", "model_config.py", "peer_lock.py"):
            self.assertTrue((REFERENCES / name).is_file(), name)
            shutil.copyfile(REFERENCES / name, scripts / name)
        shutil.copyfile(REFERENCES / "models.json", self.root / "models.json")
        args = self.fixture.arguments()
        without_manifest = args[:args.index("--manifest")] + args[args.index("--project-root"):]
        self.cli(without_manifest, 2, scripts / "tk-resolve.py")
        result = self.cli(args + ["--catalog", str(self.root / "models.json")], script=scripts / "tk-resolve.py")
        self.assertEqual(result["decision"], "delegate")

    def test_import_when_bytecode_writing_was_enabled(self) -> None:
        scripts = self.root / "scripts"
        scripts.mkdir()
        for name in ("tk-resolve.py", "capability_gates.py", "model_config.py", "peer_lock.py"):
            self.assertTrue((REFERENCES / name).is_file(), name)
            shutil.copyfile(REFERENCES / name, scripts / name)
        code = "import runpy,sys\nsys.dont_write_bytecode=False\nrunpy.run_path(sys.argv[1])\nprint(sys.dont_write_bytecode)"
        process = subprocess.run([sys.executable, "-I", "-c", code, str(scripts / "tk-resolve.py")], cwd=self.root,
                                 env=scrubbed_environment(), capture_output=True, text=True, timeout=15, check=False)
        self.assertEqual((process.returncode, process.stdout, process.stderr), (0, "False\n", ""))
        self.assertFalse((scripts / "__pycache__").exists())

    def test_variables_choose_every_class_when_config_is_omitted_or_absent(self) -> None:
        args = self.fixture.arguments()
        for path in (None, str(self.root / ".thunderkit/config.json"), "missing/config.json"):
            with self.subTest(config=path):
                result = self.cli(with_config(args, path), environment=EVERY_CLASS)
                bindings = mapping(result["bindings"])
                self.assertEqual((result["decision"], result["reason_code"]), ("delegate", "compatible"))
                self.assertEqual((bindings["requested"], bindings["sources"]), (self.fixture.config["classes"], FROM_ENVIRONMENT))
                self.assertEqual(result["evidence_paths"], ["capabilities.json", "lock.json"])

    def test_variables_replace_the_classes_of_an_existing_config(self) -> None:
        chosen = deepcopy(self.fixture.config["classes"])
        self.fixture.config["classes"] = {"planner": "sol", "executors": ["sol"], "reviewers": ["sol"]}
        result = self.cli(self.fixture.arguments(), environment=EVERY_CLASS)
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], bindings["requested"], bindings["sources"]), ("delegate", chosen, FROM_ENVIRONMENT))
        self.assertEqual(result["evidence_paths"], ["config.json", "capabilities.json", "lock.json"])

    def test_sources_are_mixed_when_variables_choose_some_classes(self) -> None:
        self.fixture.arguments()
        route = ["--skill", "tk-router", "--operation", "route", "--config", "config.json", "--project-root", str(self.root)]
        result = self.cli(route, environment={"THUNDERKIT_REVIEWERS": " all "})
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], result["evidence_paths"]), ("owned", ["config.json"]))
        self.assertEqual(bindings["requested"], {"planner": "opus5", "executors": ["fable51"], "reviewers": "all"})
        self.assertEqual(bindings["sources"], {**FROM_CONFIG, "reviewers": "environment"})

    def test_partial_variables_without_a_config_file_name_each_missing_variable(self) -> None:
        args = self.fixture.arguments()
        absent = str(self.root / ".thunderkit/config.json")
        for path, context in ((None, "--config"), (absent, absent)):
            with self.subTest(config=path):
                result = self.cli(with_config(args, path), 2, environment={"THUNDERKIT_PLANNER": "opus5"})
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
                    result = self.cli(with_config(args, path), 2, environment={**EVERY_CLASS, variable: value})
                    self.assertTrue(text(result["detail"]).startswith(variable), result["detail"])
                    self.assertEqual((result["evidence_paths"], mapping(result["bindings"])["sources"]), (evidence, {}))

    def test_empty_variables_leave_the_config_classes(self) -> None:
        result = self.cli(self.fixture.arguments(), environment={**dict.fromkeys(CLASS_VARIABLES, " \t"), "THUNDERKIT_PLANNER": ""})
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], bindings["requested"], bindings["sources"]),
                         ("delegate", self.fixture.config["classes"], FROM_CONFIG))

    def test_absent_config_outside_the_root_or_behind_a_dangling_link_keeps_its_error(self) -> None:
        args = self.fixture.arguments()
        dangling = self.root / "dangling.json"
        dangling.symlink_to(self.root / "nowhere.json")
        outside = f"{self.root.name}-absent.json"
        for path in (str(self.root.parent / outside), f"../{outside}", str(dangling)):
            with self.subTest(config=path):
                result = self.cli(with_config(args, path), 2, environment=EVERY_CLASS)
                self.assertIn("must be inside --project-root", text(result["detail"]))
                self.assertEqual(result["evidence_paths"], [])

    def test_memory_save_validates_its_candidate_without_the_variables(self) -> None:
        save = ["--skill", "tk-memory", "--operation", "save", "--project-root", str(self.root)]
        environment = {**EVERY_CLASS, "THUNDERKIT_PLANNER": "sol"}
        self.fixture.arguments()
        result = self.cli([*save, "--config", "config.json"], environment=environment)
        bindings = mapping(result["bindings"])
        self.assertEqual((result["decision"], bindings["requested"], bindings["sources"]),
                         ("owned", self.fixture.config["classes"], FROM_CONFIG))
        mapping(self.fixture.config["classes"])["planner"] = "bogus"
        self.fixture.arguments()
        invalid = self.cli([*save, "--config", "config.json"], 2, environment=environment)
        self.assertTrue(text(invalid["detail"]).startswith("classes.planner"), invalid["detail"])
        for config in ([], ["--config", ".thunderkit/config.json"]):
            with self.subTest(config=config):
                missing = self.cli([*save, *config], 2, environment=EVERY_CLASS)
                self.assertEqual((named(missing["detail"]), missing["evidence_paths"]), (set(), []))

    def test_model_free_routes_read_no_classes_when_variables_are_set(self) -> None:
        for skill, operation in CONFIGLESS_ROWS:
            with self.subTest(skill=skill):
                result = self.cli(["--skill", skill, "--operation", operation], environment=EVERY_CLASS)
                self.assertEqual(result["bindings"], {"requested": {}, "effective": {}, "observed": None, "sources": {}})


if __name__ == "__main__":
    unittest.main()
