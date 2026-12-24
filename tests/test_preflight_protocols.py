from __future__ import annotations

import json
from typing import Final
import unittest

from preflight_fixtures import MESSAGE_ID, OPEN_ID, JsonObject, PreflightFixture, export, jsonl, mapping, opencode

PROVIDER: Final = "amazon-bedrock"
MODEL: Final = "us.anthropic.claude-fable-5-1"


class ProtocolTests(PreflightFixture):
    def setUp(self) -> None:
        super().setUp()
        self.assertTrue((self.skill / "scripts/preflight_protocols.py").is_file(), "protocol adapter must exist")
        self.api = self.load_script("preflight_protocols.py")
        self.wire = self.api.Wire(self.api.Harness("opencode"), PROVIDER, MODEL)

    def test_real_format_when_complete_is_unverified_until_the_export_is_read(self) -> None:
        # Given the run's complete events, which name no model.
        # When parsing the completion.
        result = self.api.decode(self.wire, jsonl(opencode()))
        # Then the reply is unverified, keeping its session and message for the export.
        self.assertEqual((result.status, result.session_id, result.message_id, result.observed_models),
                         ("unverified", OPEN_ID, MESSAGE_ID, ()))

    def test_exact_response_when_trimmed_and_casefolded_is_required(self) -> None:
        for answer in (" \tPoNG\n", "not pong", '"pong"', "`pong`", "pong.", "pong!", "pong pong", "Reply: pong"):
            with self.subTest(answer=answer):
                # Given exact or misleading final text.
                # When normalizing the final response.
                result = self.api.decode(self.wire, jsonl(opencode(answer)))
                # Then only whitespace and case are ignored.
                self.assertEqual(result.status, "unverified" if answer == " \tPoNG\n" else "unreachable")

    def test_export_when_the_reply_records_the_requested_model_verifies_it(self) -> None:
        reply = self.api.decode(self.wire, jsonl(opencode()))
        # Given the export of the reply's own session.
        # When reading the model recorded for the replying message.
        result = self.api.identify(reply, json.dumps(export(PROVIDER, MODEL)))
        # Then the requested pair is observed.
        self.assertEqual((result.status, result.reason_code, result.observed_models, result.session_id),
                         ("reachable", "verified", (MODEL,), OPEN_ID))

    def test_export_when_it_records_another_model_or_provider_is_substitution(self) -> None:
        reply = self.api.decode(self.wire, jsonl(opencode()))
        for provider, model in ((PROVIDER, "us.anthropic.claude-opus-5"), ("anthropic", MODEL)):
            with self.subTest(provider=provider, model=model):
                # Given a reply OpenCode routed to another provider or model.
                result = self.api.identify(reply, json.dumps(export(provider, model)))
                # Then it cannot count for the requested model.
                self.assertEqual((result.status, result.reason_code, result.observed_models),
                                 ("substituted", "model_mismatch", (model,)))

    def test_export_when_it_cannot_tie_a_model_to_the_reply_stays_unverified(self) -> None:
        reply = self.api.decode(self.wire, jsonl(opencode()))
        good = export(PROVIDER, MODEL)
        messages = good["messages"]
        assert isinstance(messages, list)
        assistant = mapping(messages[1])
        variants: list[JsonObject] = [
            dict(good, info=dict(mapping(good["info"]), id="ses_other")),
            dict(good, messages=[messages[0], messages[2]]),
            dict(good, messages=[*messages, assistant]),
            dict(good, messages=[messages[0], dict(assistant, type="user"), messages[2]]),
            dict(good, messages=[messages[0], dict(assistant, model={"id": MODEL}), messages[2]]),
            dict(good, messages=[messages[0], dict(assistant, model={"id": 5, "providerID": PROVIDER}), messages[2]]),
            dict(good, messages="none"), {}]
        for document in (*map(json.dumps, variants), "", "{", "[]", '{"info": {"id": "a", "id": "b"}}'):
            with self.subTest(document=document):
                # Given an export that is malformed, foreign or ambiguous about the reply.
                result = self.api.identify(reply, document)
                # Then the completed reply stays unverified rather than failing or passing.
                self.assertEqual((result.status, result.reason_code), ("unverified", "identity_unavailable"))

    def test_terminal_failure_when_pong_follows_never_recovers(self) -> None:
        # Given a genuine terminal failure, regardless of process status.
        output = jsonl([{"type": "error", "sessionID": OPEN_ID, "error": {"name": "APIError"}}, *opencode()])
        # When a completion also contains pong.
        result = self.api.decode(self.wire, output)
        # Then text cannot rescue that terminal failure.
        self.assertEqual((result.status, result.reason_code), ("unreachable", "terminal_error"))

    def test_incomplete_or_stale_when_present_cannot_supply_final_text(self) -> None:
        for output in (jsonl(opencode()[:-1]), jsonl([opencode()[0], opencode()[-1]])):
            with self.subTest(output=output):
                # Given no current completed answer.
                # When prior, partial or absent text is available.
                result = self.api.decode(self.wire, output)
                # Then no successful model evidence is returned.
                self.assertNotIn(result.status, ("reachable", "unverified"))

    def test_tool_output_when_pong_is_not_an_answer(self) -> None:
        # Given tool activity, even with later pong text.
        output = jsonl([opencode()[0], {"type": "tool_use", "sessionID": OPEN_ID}, *opencode()[1:]])
        # When evaluating this no-tool probe.
        result = self.api.decode(self.wire, output)
        # Then tool output does not establish readiness.
        self.assertEqual((result.status, result.reason_code), ("unreachable", "tool_activity"))

    def test_framing_when_malformed_is_rejected(self) -> None:
        for output in ("", "[]", "null", "{}", '{"type":"result","type":"result"}',
                       '{"type":NaN}', '{"type":1e999}', '"pong"', "not json\n", "{\"type\": []}"):
            with self.subTest(output=output):
                # Given invalid framing or typed envelopes.
                # When parsing stdout.
                result = self.api.decode(self.wire, output)
                # Then the invalid record cannot pass.
                self.assertEqual(result.status, "malformed")

    def test_bound_fields_when_wrongly_typed_or_mismatched_are_rejected(self) -> None:
        records = opencode()
        mapping(records[1]["part"])["messageID"] = "msg_stale"
        for output in (jsonl(records), jsonl([opencode()[0], dict(opencode()[1], sessionID="ses_other"), opencode()[2]])):
            with self.subTest(output=output):
                # Given invalid proof-bearing fields or a foreign turn.
                # When decoding that response.
                result = self.api.decode(self.wire, output)
                # Then typed/binding errors fail closed.
                self.assertEqual(result.status, "malformed")

    def test_session_when_unsafe_is_not_resumable(self) -> None:
        for value in ("", "$(touch stolen)", "--resume=other", "id\ncommand", "https://secret.invalid/token", "ses_"):
            with self.subTest(session=value):
                # Given a successful result with no safe persisted identifier.
                output = jsonl(opencode(session=value))
                # When extracting resumability.
                result = self.api.decode(self.wire, output)
                # Then no unvalidated argument is offered, and no export can be requested for it.
                self.assertIsNone(result.session_id)

    def test_command_when_built_uses_safe_documented_selectors(self) -> None:
        # Given one catalog wire identity, with no effort override.
        # When constructing the run and the export invocations.
        argv = self.api.command(self.wire)
        exported = self.api.export_command(OPEN_ID)
        # Then permission bypasses, configuration changes and invented selectors are absent.
        forbidden = {"--auto", "--variant", "-c", "--continue", "--fork", "--agent", "--file", "--thinking"}
        self.assertFalse(forbidden.intersection(argv + exported))
        self.assertEqual(argv[:2], ["opencode", "run"])
        self.assertIn(f"{PROVIDER}/{MODEL}", argv)
        self.assertEqual(argv[argv.index("--format") + 1], "json")
        self.assertIn("--standalone", argv)
        self.assertEqual(exported, ["opencode", "session", "export", "--sanitize", "--standalone", OPEN_ID])


if __name__ == "__main__":
    unittest.main()
