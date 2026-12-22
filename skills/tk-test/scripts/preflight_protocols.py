"""Decode completion evidence without treating configuration as serving identity."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
import json
from math import isfinite
import re
from typing import Final, Literal, TypeAlias, assert_never

from model_config import JsonObject, JsonValue

Status: TypeAlias = Literal["reachable", "unverified", "unreachable", "substituted", "malformed", "not-installed", "timeout"]
PING: Final = "Reply with exactly one word: pong"


class Harness(StrEnum):
    OPENCODE = "opencode"


@dataclass(frozen=True, slots=True)
class Wire:
    harness: Harness
    provider: str
    model_id: str


@dataclass(frozen=True, slots=True)
class Outcome:
    wire: Wire
    status: Status
    reason_code: str
    observed_models: tuple[str, ...] = ()
    session_id: str | None = None
    message_id: str | None = None


@dataclass(frozen=True, slots=True)
class Reply:
    text: str
    session: JsonValue
    message: str


@dataclass(frozen=True, slots=True)
class ProtocolError(ValueError):
    reason_code: str = "malformed"

    def __str__(self) -> str:
        return self.reason_code


def mapping(value: JsonValue) -> JsonObject:
    if not isinstance(value, dict):
        raise ProtocolError()
    return value


def text(value: JsonValue) -> str:
    if not isinstance(value, str):
        raise ProtocolError()
    return value


def integer(value: JsonValue) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise ProtocolError()
    return value


def _pairs(pairs: list[tuple[str, JsonValue]]) -> JsonObject:
    result: JsonObject = {}
    for key, value in pairs:
        if key in result:
            raise ProtocolError()
        result[key] = value
    return result


def _finite(number: str) -> float:
    value = float(number)
    if not isfinite(value):
        raise ProtocolError()
    return value


def _json(chunk: str) -> JsonObject:
    return mapping(json.loads(chunk, object_pairs_hook=_pairs, parse_constant=_finite, parse_float=_finite))


def command(wire: Wire) -> list[str]:
    """A private server (--standalone) keeps the probe and its model call inside the probe's process group."""
    match wire.harness:
        case Harness.OPENCODE:
            return ["opencode", "run", "--standalone", "--format", "json", "-m", f"{wire.provider}/{wire.model_id}", PING]
        case unreachable:
            assert_never(unreachable)


def export_command(session_id: str) -> list[str]:
    """Read the session's own record of the model behind each message; --sanitize redacts the transcript."""
    return ["opencode", "session", "export", "--sanitize", "--standalone", session_id]


def _session(value: JsonValue) -> str | None:
    return value if isinstance(value, str) and re.fullmatch(r"ses_[A-Za-z0-9]{1,128}", value) else None


def _opencode(events: list[JsonObject]) -> Reply:
    if any(event["type"] == "error" for event in events):
        raise ProtocolError("terminal_error")
    if any(event["type"] == "tool_use" for event in events):
        raise ProtocolError("tool_activity")
    session = text(events[0].get("sessionID"))
    message, answer, completed = "", "", False
    for event in events:
        part = mapping(event.get("part"))
        if event.get("sessionID") != session or part.get("sessionID") != session:
            raise ProtocolError()
        if event["type"] == "step_start":
            message = text(part.get("messageID"))
            answer, completed = "", False
        if not message or part.get("messageID") != message:
            raise ProtocolError()
        match event["type"]:
            case "step_start":
                if part.get("type") != "step-start":
                    raise ProtocolError()
            case "text":
                if completed or part.get("type") != "text":
                    raise ProtocolError()
                integer(mapping(part.get("time")).get("end"))
                answer = text(part.get("text"))
            case "step_finish":
                if completed or part.get("type") != "step-finish":
                    raise ProtocolError()
                completed = text(part.get("reason")) == "stop"
            case "reasoning":
                text(part.get("text"))
            case _:
                raise ProtocolError()
    if not completed or not answer:
        raise ProtocolError("missing_completion")
    return Reply(answer, session, message)


def decode(wire: Wire, output: str) -> Outcome:
    """Judge the run's JSON events; a completed pong stays unverified until identify() reads the export."""
    try:
        events = [_json(chunk) for chunk in output.splitlines()]
        if not events or any(not text(event.get("type")) for event in events):
            raise ProtocolError()
        match wire.harness:
            case Harness.OPENCODE:
                reply = _opencode(events)
            case unreachable:
                assert_never(unreachable)
        session = _session(reply.session)
        if reply.text.strip().casefold() != "pong":
            return Outcome(wire, "unreachable", "unexpected_response", session_id=session)
        return Outcome(wire, "unverified", "identity_unavailable", session_id=session, message_id=reply.message)
    except ProtocolError as exc:
        return Outcome(wire, "malformed" if exc.reason_code == "malformed" else "unreachable", exc.reason_code)
    except (ValueError, RecursionError):
        return Outcome(wire, "malformed", "malformed")


def identify(outcome: Outcome, export: str) -> Outcome:
    """Compare the model OpenCode recorded for the replying message with the requested provider/model.

    The record is OpenCode's own: a provider that serves another model under the requested id is not visible.
    Anything short of one matching assistant message in the same session leaves the reply unverified.
    """
    wire, session, message = outcome.wire, outcome.session_id, outcome.message_id
    try:
        document = _json(export)
        if session is None or message is None or text(mapping(document.get("info")).get("id")) != session:
            return outcome
        messages = document.get("messages")
        if not isinstance(messages, list):
            return outcome
        matches = [mapping(item) for item in messages if isinstance(item, dict) and item.get("id") == message]
        if len(matches) != 1 or matches[0].get("type") != "assistant":
            return outcome
        model = mapping(matches[0].get("model"))
        provider, model_id = text(model.get("providerID")), text(model.get("id"))
    except (ValueError, RecursionError):
        return outcome
    if (provider, model_id) != (wire.provider, wire.model_id):
        return Outcome(wire, "substituted", "model_mismatch", (model_id,), session, message)
    return Outcome(wire, "reachable", "verified", (model_id,), session, message)
