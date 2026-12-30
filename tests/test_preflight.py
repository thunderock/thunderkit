from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
from typing import Final
import unittest
from unittest.mock import patch

from payload_fixtures import snapshot
from preflight_fixtures import (INVALID_CONFIGS, SENSITIVE, JsonObject, JsonValue, PreflightFixture, Stub,
                               config, export, jsonl, mapping, opencode, sequence, write_json)

OPUS5: Final = "amazon-bedrock/us.anthropic.claude-opus-5"
FROM_CONFIG: Final = {"planner": "config", "executors": "config", "reviewers": "config"}


class BaselineTests(PreflightFixture):
    def test_help_when_requested_starts_no_model(self) -> None:
        # Given no installed model executable.
        # When requesting usage.
        result = self.cli(["--help"])
        # Then help succeeds without launching a model.
        self.assertEqual((result.returncode, self.launches()), (0, []))

    def test_missing_executable_when_selected_fails(self) -> None:
        # Given an explicit model with no executable on PATH.
        # When probing it.
        result = self.cli()
        # Then absence is reported rather than success.
        self.assertEqual(result.returncode, 1)
        self.assertIn("not-installed", result.stdout)
        self.assertEqual(self.launches(), [])

    def test_opencode_when_answered_records_model_and_session(self) -> None:
        # Given an OpenCode that answers pong and records the requested model for the reply.
        self.fleet()
        # When the selected model answers.
        result = self.cli(["--json"])
        # Then the run and the export of its own session verify the model and keep the session.
        row = mapping(mapping(json.loads(result.stdout)["models"])["opus5"])
        self.assertEqual((row["status"], row["reason_code"], row["harness"]), ("reachable", "verified", "opencode"))
        self.assertEqual(row["observed"], [{"model_id": "us.anthropic.claude-opus-5", "provider": None}])
        self.assertEqual((row["session_id"], row["resume"]), ("ses_opus5", ["opencode", "run", "-s", "ses_opus5"]))
        self.assertEqual([sequence(launch["argv"])[1:] for launch in self.launches()], [
            ["run", "--standalone", "--format", "json", "-m", OPUS5, "Reply with exactly one word: pong"],
            ["session", "export", "--sanitize", "--standalone", "ses_opus5"]])

    def test_opencode_when_error_event_precedes_pong_cannot_succeed(self) -> None:
        # Given a pong after an explicit provider error.
        self.fleet({OPUS5: Stub(jsonl([{"type": "error", "sessionID": "ses_opus5", "error": {"name": "APIError"}},
                                        *opencode(session="ses_opus5", message="msg_opus5")]))})
        # When the process exits zero.
        result = self.cli(["--json"])
        # Then the error still defeats the text and no identity is read.
        row = mapping(mapping(json.loads(result.stdout)["models"])["opus5"])
        self.assertEqual((row["status"], row["reason_code"], result.returncode), ("unreachable", "terminal_error", 1))
        self.assertEqual(len(self.launches()), 1)

    def test_explicit_classes_when_overlapping_preserve_order_and_source(self) -> None:
        # Given ordered, overlapping selections.
        selected: JsonObject = {"planner": "sol", "executors": ["opus5", "fable51"], "reviewers": ["opus5", "sol"]}
        write_json(self.config, dict(config(), classes=selected))
        before = self.config.read_bytes()
        self.fleet()
        # When probing each distinct choice.
        result = self.cli(["--json"])
        # Then first-use order, class choices and the saved configuration survive.
        report = mapping(json.loads(result.stdout))
        self.assertEqual(list(mapping(report["models"])), ["sol", "opus5", "fable51"])
        self.assertEqual(report["classes"], selected)
        self.assertEqual(self.config.read_bytes(), before)

    def test_export_when_unavailable_leaves_the_reply_unverified(self) -> None:
        # Given a completed pong whose session cannot be exported.
        self.fleet({"ses_opus5": Stub("", 1)})
        # When probing the model.
        result = self.cli(["--json"])
        # Then the reply counts as unverified, with its session kept for resumption.
        row = mapping(mapping(json.loads(result.stdout)["models"])["opus5"])
        self.assertEqual((row["status"], row["reason_code"], row["session_id"]),
                         ("unverified", "identity_unavailable", "ses_opus5"))
        self.assertEqual((result.returncode, len(self.launches())), (1, 2))


class RegressionTests(PreflightFixture):
    def test_json_when_probed_is_one_complete_document(self) -> None:
        # Given a valid result.
        self.fleet()
        # When requesting JSON.
        result = self.cli(["--json"])
        # Then stdout contains one object, without a human trailer.
        self.assertIsInstance(json.loads(result.stdout), dict)

    def test_family_gate_when_only_one_family_answers_fails(self) -> None:
        # Given only an Anthropic reviewer.
        self.fleet()
        # When every selected model answers pong.
        result = self.cli()
        # Then cross-family readiness still fails.
        self.assertEqual(result.returncode, 1)
        self.assertIn("reviewer families verified: 1; required: 2", result.stdout)

    def test_all_when_selected_probes_the_whole_catalog(self) -> None:
        # Given all-reviewer mode with one explicit model.
        write_json(self.config, config())
        self.fleet()
        # When expanding reviewers.
        result = self.cli(["--json"])
        # Then every candidate is probed, in stable first-use order.
        report = mapping(json.loads(result.stdout))
        self.assertEqual(list(mapping(report["models"])), ["opus5", "fable51", "sol"])

    def test_exact_text_when_negated_is_rejected(self) -> None:
        # Given a completed response containing, but not equal to, pong.
        self.fleet({OPUS5: Stub(jsonl(opencode("not pong", "ses_opus5", "msg_opus5")))})
        # When checking the response.
        result = self.cli(["--json"])
        # Then substring matching cannot establish readiness.
        report = mapping(json.loads(result.stdout))
        self.assertEqual(mapping(mapping(report["models"])["opus5"])["status"], "unreachable")

    def test_blank_config_when_loaded_cannot_pass_without_probes(self) -> None:
        # Given an empty document.
        write_json(self.config, {})
        # When validating selections.
        result = self.cli()
        # Then it is an input failure, not a zero-model success.
        self.assertEqual((result.returncode, self.launches()), (2, []))


class PreflightTests(PreflightFixture):
    def test_invalid_inputs_when_json_requested_never_launch(self) -> None:
        self.fleet()
        for content in INVALID_CONFIGS:
            with self.subTest(config=content):
                # Given invalid JSON or invalid model classes.
                self.config.write_text(content)
                # When invoking the real CLI.
                result = self.cli(["--json"])
                # Then one safe failure is returned before any process starts.
                self.assertEqual((result.returncode, self.launches()), (2, []))
                self.assertEqual(mapping(json.loads(result.stdout))["status"], "invalid")
                self.assertTrue(result.stderr)

    def test_retired_key_when_configured_fails_naming_its_replacement(self) -> None:
        # Given a config that still selects the retired opus48.
        write_json(self.config, {"schema_version": 2, "classes": {
            "planner": "opus48", "executors": ["opus5"], "reviewers": ["opus5", "sol"]}})
        self.fleet()
        # When running preflight.
        result = self.cli(["--json"])
        # Then nothing launches and the diagnostic names the replacement.
        self.assertEqual((result.returncode, self.launches()), (2, []))
        self.assertEqual(mapping(json.loads(result.stdout))["reason_code"], "invalid_config")
        self.assertIn("choose 'opus5' instead", result.stderr)

    def test_invalid_arguments_and_paths_when_json_requested_are_machine_readable(self) -> None:
        for args in (["--unknown", SENSITIVE], ["--timeout", "0"], ["--timeout", "-1"], ["--timeout", "nan"],
                     ["--timeout", "inf"], ["--timeout", "wrong"], ["--config"], ["--config", str(self.sandbox)],
                     ["--config", str(self.sandbox / "missing")]):
            with self.subTest(arguments=args):
                # Given an invalid invocation or nonregular input.
                # When asking for JSON even on failure.
                result = self.cli(["--json", *args])
                # Then usage diagnostics cannot corrupt stdout or echo input.
                self.assertEqual((result.returncode, self.launches()), (2, []))
                self.assertEqual(mapping(json.loads(result.stdout))["status"], "invalid")
                self.assertNotIn(SENSITIVE, result.stdout + result.stderr)

    def test_all_when_optional_candidates_unavailable_reports_them_separately(self) -> None:
        # Given one verified model and two optional candidates whose runs fail.
        write_json(self.config, config())
        catalog = self.catalog()
        failing = {f"{mapping(row)['provider']}/{mapping(row)['model_id']}": Stub("", 1) for key in ("fable51", "sol")
                   for row in sequence(mapping(mapping(catalog["models"])[key])["harnesses"])}
        self.fleet(failing)
        # When the fleet is probed.
        result = self.cli(["--json", "--timeout", "2"])
        # Then optional failures are separate, but the family gate still fails.
        report = mapping(json.loads(result.stdout))
        self.assertEqual((result.returncode, report["required_failures"], report["reviewer_family_count"]), (1, [], 1))
        self.assertEqual(report["unavailable_candidates"], ["fable51", "sol"])
        self.assertEqual(mapping(report["resolved_classes"])["reviewers"], ["opus5"])

    def test_fleet_when_every_model_answers_verifies_two_families(self) -> None:
        choices: tuple[JsonValue, ...] = ("all", ["opus5", "sol"])
        for reviewers in choices:
            with self.subTest(reviewers=reviewers):
                # Given an OpenCode that records each requested model for its reply.
                write_json(self.config, config(reviewers))
                self.fleet()
                # When every model answers pong.
                result = self.cli(["--json"])
                # Then the Anthropic and OpenAI reviewers both verify and the family gate passes.
                report = mapping(json.loads(result.stdout))
                self.assertEqual((result.returncode, report["status"], report["family_gate"]), (0, "passed", True))
                self.assertEqual(report["reviewer_families"], ["anthropic", "openai"])

    def test_export_when_it_names_another_model_is_substitution(self) -> None:
        for provider, model_id in (("amazon-bedrock", "us.anthropic.claude-fable-5-1"),
                                   ("anthropic", "us.anthropic.claude-opus-5"), ("amazon-bedrock", SENSITIVE)):
            with self.subTest(provider=provider, model_id=model_id):
                # Given an export recording another model or provider for the reply.
                self.fleet({"ses_opus5": Stub(json.dumps(export(provider, model_id, "ses_opus5", "msg_opus5")))})
                # When probing the selected model.
                result = self.cli(["--json"])
                # Then the reply is a substitution; unknown model names are withheld.
                row = mapping(mapping(json.loads(result.stdout)["models"])["opus5"])
                self.assertEqual((row["status"], row["reason_code"], result.returncode), ("substituted", "model_mismatch", 1))
                self.assertNotIn(SENSITIVE, result.stdout + result.stderr)

    def test_pure_aggregation_when_outcomes_are_explicitly_synthetic(self) -> None:
        api = self.load_script("tk-test.py")
        catalog = self.catalog()
        cases = [(config(), {"opus5", "sol"}, "passed", 2),
                 (config(), {"opus5"}, "failed", 1), (config(), {"sol"}, "failed", 1),
                 (config(["sol"]), {"opus5", "sol"}, "failed", 1),
                 (dict(config(), review_families_min=3), {"opus5", "sol"}, "failed", 2),
                 (config(), set(), "failed", 0)]
        for raw, verified, status, count in cases:
            with self.subTest(verified=verified, config=raw):
                # Given synthetic internal outcomes, not claims about CLI telemetry.
                cfg, _ = api.normalize_config(raw, catalog)
                outcomes = {key: api.Outcome(wires[0], "reachable" if key in verified else "not-installed",
                            "verified" if key in verified else "executable_missing",
                            (wires[0].model_id,) if key in verified else ())
                            for key, wires in api.catalog_wires(catalog).items()}
                # When applying the independent role and reviewer-family gates.
                report = api.aggregate(cfg, catalog, outcomes if verified else {})
                # Then arithmetic respects reviewer roles and explicit failures.
                self.assertEqual((report["status"], report["reviewer_family_count"]), (status, count))

    def test_local_catalog_when_key_changes_drives_expansion_without_roster_code(self) -> None:
        # Given a renamed catalog key with unchanged wire identity.
        catalog = self.catalog()
        entries = mapping(catalog["models"])
        entries["wide"] = entries.pop("fable51")
        write_json(self.skill / "references/models.json", catalog)
        write_json(self.config, config())
        self.fleet()
        # When loading only the relocated skill's catalog.
        result = self.cli(["--json"])
        # Then no embedded short-name roster can override it.
        self.assertEqual(list(mapping(mapping(json.loads(result.stdout))["models"])), ["opus5", "sol", "wide"])

    def test_catalog_mapping_when_probed_is_the_requested_selector(self) -> None:
        # Given every catalog model selected.
        write_json(self.config, config())
        self.fleet()
        # When probing.
        result = self.cli(["--json"])
        # Then each run asks OpenCode for the catalog's exact provider/model pair, Sol included.
        report = mapping(json.loads(result.stdout))
        self.assertEqual(mapping(mapping(report["models"])["sol"])["requested"],
                         {"provider": "openai", "model_id": "gpt-5.6-sol"})
        runs = [sequence(launch["argv"]) for launch in self.launches() if sequence(launch["argv"])[1] == "run"]
        self.assertEqual([argv[argv.index("-m") + 1] for argv in runs],
                         [OPUS5, "amazon-bedrock/us.anthropic.claude-fable-5-1", "openai/gpt-5.6-sol"])

    def test_support_when_missing_or_corrupt_does_not_repair_from_decoys(self) -> None:
        self.fleet()
        for asset in ("scripts/model_config.py", "scripts/preflight_protocols.py", "references/models.json"):
            for content in (None, b"\xff", b"", b"{invalid"):
                with self.subTest(asset=asset, content=content):
                    # Given a broken local asset and valid parent/home decoys.
                    path = self.skill / asset
                    original = path.read_bytes()
                    decoy = Path(self.env["HOME"]) / ".agents/skills/tk-test" / asset
                    decoy.parent.mkdir(parents=True, exist_ok=True)
                    decoy.write_bytes(original)
                    shutil.copyfile(path, self.sandbox / path.name)
                    path.unlink() if content is None else path.write_bytes(content)
                    before = snapshot(self.sandbox)
                    # When running only the copied skill under an empty PYTHONPATH.
                    result = self.cli(["--json"])
                    # Then it fails without launch, global repair or filesystem mutation.
                    self.assertEqual((result.returncode, self.launches()), (2, []))
                    self.assertEqual(mapping(json.loads(result.stdout))["status"], "invalid")
                    self.assertEqual(snapshot(self.sandbox), before)
                    path.write_bytes(original)

    def test_failure_when_sensitive_output_is_present_never_echoes_it(self) -> None:
        error = {"type": "error", "sessionID": "ses_opus5", "error": {"name": "APIError", "message": SENSITIVE}}
        for response in (Stub(jsonl([error]), stderr=SENSITIVE), Stub("", 7, SENSITIVE),
                         Stub(SENSITIVE, stderr=SENSITIVE)):
            for args in ([], ["--json"]):
                with self.subTest(response=response, args=args):
                    # Given credential-bearing provider output or diagnostics.
                    self.fleet({OPUS5: response})
                    # When rendering either supported output mode.
                    result = self.cli(args)
                    # Then only safe categories escape the adapter.
                    self.assertEqual(result.returncode, 1)
                    self.assertNotIn(SENSITIVE, result.stdout + result.stderr)
                    if args:
                        self.assertIsInstance(json.loads(result.stdout), dict)

    def test_timeout_when_child_hangs_kills_and_reaps_it(self) -> None:
        # Given a real isolated executable that never completes.
        api = self.load_script("tk-test.py")
        self.stub("opencode", Stub(jsonl(opencode()), hang=True))
        # When the deadline expires.
        code, output, _ = self.invoke(api, ["--json", "--timeout", "0.5"])
        # Then the result is a timeout and the owned child is already reaped.
        report = mapping(json.loads(output))
        self.assertEqual((code, mapping(mapping(report["models"])["opus5"])["status"]), (1, "timeout"))
        pid = self.launches()[0]["pid"]
        assert isinstance(pid, int)
        with self.assertRaises(ChildProcessError):
            os.waitpid(pid, os.WNOHANG)

    def test_spawn_when_executable_disappears_reports_absence_without_retry(self) -> None:
        # Given an executable removed after availability was checked.
        api = self.load_script("tk-test.py")
        executable = self.stub("opencode", self.answers())

        def vanished(name: str) -> str:
            executable.unlink()
            return str(executable)

        # When the real process creation races with removal.
        with patch.object(api.shutil, "which", side_effect=vanished):
            code, output, _ = self.invoke(api, ["--json"])
        # Then no fallback model or second process is attempted.
        row = mapping(mapping(mapping(json.loads(output))["models"])["opus5"])
        self.assertEqual((code, row["status"], self.launches()), (1, "not-installed", []))

    def test_process_failures_when_relocated_have_bounded_machine_readable_outcomes(self) -> None:
        reply = jsonl(opencode(session="ses_opus5", message="msg_opus5"))
        cases = [(Stub(reply, 7), "unreachable"),
                 (Stub("ÿ", encoding="latin-1"), "malformed"),
                 (Stub(reply + "invalid\n"), "malformed"),
                 (Stub(reply + " " * 1_048_576), "malformed"),
                 (Stub(reply, hang=True), "timeout")]
        for response, expected in cases:
            with self.subTest(status=expected, code=response.returncode):
                # Given a failing, corrupt, oversized or unfinished real process.
                self.fleet({OPUS5: response})
                # When running the relocated CLI, not an imported wrapper.
                result = self.cli(["--json", "--timeout", "1"])
                # Then output and completion failures are not pong successes.
                row = mapping(mapping(mapping(json.loads(result.stdout))["models"])["opus5"])
                self.assertEqual((result.returncode, row["status"]), (1, expected))

    def test_unsupported_last_catalog_mapping_when_present_prevents_every_launch(self) -> None:
        # Given an invalid mapping after otherwise valid catalog candidates.
        self.fleet()
        catalog = self.catalog()
        mapping(mapping(catalog["models"])["sol"])["harnesses"] = [
            {"harness": "sh", "provider": "openai", "model_id": "gpt-5.6-sol"}]
        write_json(self.skill / "references/models.json", catalog)
        # When validating all local assets before dispatch.
        result = self.cli(["--json"])
        # Then not even the earlier valid explicit model is launched.
        self.assertEqual((result.returncode, self.launches()), (2, []))
        self.assertEqual(mapping(json.loads(result.stdout))["reason_code"], "invalid_assets")

    def test_legacy_config_when_complete_is_previewed_without_rewriting(self) -> None:
        # Given a supported legacy selection, not an empty default fleet.
        write_json(self.config, {"models": {"plan": "opus5", "critical_path": "opus5", "review": "all"}})
        before = self.config.read_bytes()
        self.fleet()
        # When normalizing through the real CLI.
        result = self.cli(["--json"])
        # Then choices survive and only the in-memory schema changes.
        report = mapping(json.loads(result.stdout))
        self.assertEqual(report["classes"], config()["classes"])
        warnings = report["warnings"]
        assert isinstance(warnings, list)
        self.assertEqual(len(warnings), 1)
        self.assertEqual(self.config.read_bytes(), before)


class ClassVariableTests(PreflightFixture):
    def test_absent_config_when_variables_choose_every_class_probes_their_models(self) -> None:
        # Given no project config, with every class chosen by the environment.
        self.config.unlink()
        self.env.update(THUNDERKIT_PLANNER="sol", THUNDERKIT_EXECUTORS=" opus5 ", THUNDERKIT_REVIEWERS="opus5,sol")
        self.fleet()
        # When probing the fleet.
        result = self.cli(["--json"])
        # Then the environment's classes are probed and reported as its own.
        report = mapping(json.loads(result.stdout))
        self.assertEqual((result.returncode, report["status"]), (0, "passed"))
        self.assertEqual(report["classes"], {"planner": "sol", "executors": ["opus5"], "reviewers": ["opus5", "sol"]})
        self.assertEqual(report["class_sources"], dict.fromkeys(FROM_CONFIG, "environment"))
        self.assertEqual(list(mapping(report["models"])), ["sol", "opus5"])

    def test_absent_config_when_variables_are_partial_launches_nothing(self) -> None:
        # Given no project config and only the planner chosen by the environment.
        self.config.unlink()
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


if __name__ == "__main__":
    unittest.main()
