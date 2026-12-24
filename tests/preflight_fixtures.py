"""Isolated CLI processes with documented, synthetic protocol records."""

from __future__ import annotations

from collections.abc import Sequence
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import dataclass
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import ModuleType
from typing import Final
import unittest
from unittest.mock import patch

from resolution_fixtures import JsonObject as JsonObject, JsonValue as JsonValue
from resolution_fixtures import mapping as mapping, read_json as read_json, sequence as sequence, text as text
from resolution_fixtures import write_json as write_json

ROOT: Final = Path(__file__).resolve().parents[1]
SKILL: Final = ROOT / "skills/tk-test"
SCRATCH: Final = Path(os.environ.get("THUNDERKIT_TEST_TMPDIR", str(
    ROOT.parents[1] / ".omo/evidence/thunderkit-skill-deps-review")))
OPEN_ID: Final = "ses_abc123"
MESSAGE_ID: Final = "msg_1"
SENSITIVE: Final = "PRIVATE_SENTINEL_token=https://secret.invalid/?key=credential"


def opencode(answer: str = "pong", session: str = OPEN_ID, message: str = MESSAGE_ID) -> list[JsonObject]:
    """`opencode run --format json` events as OpenCode 2.6.6 prints them for one completed reply."""
    parts: list[JsonObject] = [
        {"type": "step-start"},
        {"type": "text", "text": answer, "time": {"start": 0, "end": 1}},
        {"type": "step-finish", "reason": "stop", "tokens": {"input": 2, "output": 1}},
    ]
    return [{"type": kind, "timestamp": index, "sessionID": session,
             "part": dict(part, id=f"prt_{index}", sessionID=session, messageID=message)}
            for index, (kind, part) in enumerate(zip(("step_start", "text", "step_finish"), parts))]


def export(provider: str, model_id: str, session: str = OPEN_ID, message: str = MESSAGE_ID) -> JsonObject:
    """`opencode session export --sanitize` as OpenCode 2.6.6 prints it: the reply's message records its model."""
    model: JsonObject = {"id": model_id, "providerID": provider, "variant": "default"}
    return {"info": {"id": session, "model": model, "outcome": "succeeded", "title": f"[redacted:session-title:{session}]"},
            "messages": [
                {"id": "msg_0", "type": "user", "text": "[redacted:text:msg_0]", "files": []},
                {"id": message, "type": "assistant", "agent": "build", "model": model,
                 "content": [{"type": "text", "text": f"[redacted:text:{message}]"}], "finish": "stop",
                 "tokens": {"input": 2, "output": 1, "reasoning": 0, "cache": {"read": 0, "write": 0}}},
                {"id": "msg_2", "type": "idle", "outcome": "succeeded"}]}


def jsonl(events: Sequence[JsonObject]) -> str:
    return "".join(json.dumps(event) + "\n" for event in events)


def config(reviewers: JsonValue = "all") -> JsonObject:
    return {"schema_version": 2, "classes": {
        "planner": "opus5", "executors": ["opus5"], "reviewers": reviewers,
    }}


@dataclass(frozen=True, slots=True)
class Stub:
    stdout: str
    returncode: int = 0
    stderr: str = ""
    hang: bool = False
    encoding: str = "utf-8"
    # Replies chosen by the `-m` selector of a run, or by the session id an export names.
    routes: tuple[tuple[str, Stub], ...] = ()

    def document(self) -> JsonObject:
        return {"stdout": self.stdout, "returncode": self.returncode, "stderr": self.stderr, "hang": self.hang,
                "encoding": self.encoding, "routes": {key: route.document() for key, route in self.routes}}


STUB_PROGRAM: Final = """
import json
import os
from pathlib import Path
import signal
import sys
with open(os.environ["PREFLIGHT_LOG"], "a", encoding="utf-8") as stream:
    stream.write(json.dumps({"argv": sys.argv, "pid": os.getpid()}) + "\\n")
data = json.loads(Path(__file__).with_suffix(".json").read_text())
args = sys.argv[1:]
data = data["routes"].get(args[args.index("-m") + 1] if "-m" in args else args[-1] if args else "", data)
sys.stdout.buffer.write(data["stdout"].encode(data["encoding"]))
sys.stdout.flush()
sys.stderr.write(data["stderr"])
if data["hang"]:
    signal.pause()
sys.exit(data["returncode"])
"""


class PreflightFixture(unittest.TestCase):
    def setUp(self) -> None:
        SCRATCH.mkdir(parents=True, exist_ok=True)
        temporary = tempfile.TemporaryDirectory(prefix="preflight-", dir=SCRATCH)
        self.addCleanup(temporary.cleanup)
        self.sandbox = Path(temporary.name)
        self.skill = Path(shutil.copytree(SKILL, self.sandbox / "tk-test"))
        self.bin = self.sandbox / "bin"
        self.bin.mkdir()
        home = self.sandbox / "home"
        home.mkdir()
        self.log = self.sandbox / "launches.jsonl"
        self.config = self.sandbox / "config.json"
        write_json(self.config, config(["opus5"]))
        self.env = {"PATH": str(self.bin), "HOME": str(home), "PYTHONPATH": "",
                    "PYTHONDONTWRITEBYTECODE": "1", "TMPDIR": str(self.sandbox),
                    "PYTHONPYCACHEPREFIX": str(self.sandbox / "bytecode"),
                    "PREFLIGHT_LOG": str(self.log)}

    def stub(self, name: str, response: Stub) -> Path:
        executable = self.bin / name
        executable.write_text(f"#!{sys.executable}\n" + STUB_PROGRAM, encoding="utf-8")
        executable.chmod(0o700)
        write_json(executable.with_suffix(".json"), response.document())
        return executable

    def answers(self, overrides: dict[str, Stub] | None = None) -> Stub:
        """An OpenCode that answers pong for every catalog model and records that model for the reply."""
        routes: dict[str, Stub] = {}
        for key, raw in mapping(self.catalog()["models"]).items():
            for row in sequence(mapping(raw)["harnesses"]):
                provider, model_id = text(mapping(row)["provider"]), text(mapping(row)["model_id"])
                session, message = f"ses_{key}", f"msg_{key}"
                routes[f"{provider}/{model_id}"] = Stub(jsonl(opencode(session=session, message=message)))
                routes[session] = Stub(json.dumps(export(provider, model_id, session, message)))
        routes.update(overrides or {})
        return Stub(jsonl(opencode()), routes=tuple(routes.items()))

    def fleet(self, overrides: dict[str, Stub] | None = None) -> None:
        self.stub("opencode", self.answers(overrides))

    def cli(self, args: Sequence[str] = ()) -> subprocess.CompletedProcess[str]:
        return subprocess.run([sys.executable, "-S", str(self.skill / "scripts/tk-test.py"),
                               "--config", str(self.config), *args], cwd=self.sandbox,
                              env=self.env, capture_output=True, text=True, timeout=10, check=False)

    def launches(self) -> list[JsonObject]:
        return [mapping(json.loads(line)) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def load_script(self, name: str) -> ModuleType:
        script = self.skill / "scripts" / name
        spec = importlib.util.spec_from_file_location("preflight_under_test", script)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules), patch.object(sys, "path", [str(script.parent), *sys.path]):
            for key in ("model_config", "preflight_protocols"):
                sys.modules.pop(key, None)
            sys.modules[spec.name] = module
            spec.loader.exec_module(module)
        return module

    def catalog(self) -> JsonObject:
        return read_json(self.skill / "references/models.json")

    def invoke(self, api: ModuleType, arguments: Sequence[str]) -> tuple[int, str, str]:
        output, error = io.StringIO(), io.StringIO()
        with (patch.dict(os.environ, self.env, clear=True), patch.object(tempfile, "tempdir", str(self.sandbox)),
              redirect_stdout(output), redirect_stderr(error)):
            code: int = api.main(["--config", str(self.config), *arguments])
        return code, output.getvalue(), error.getvalue()


INVALID_CONFIGS: Final = (
    "", "[]", "null", "{}", '{"classes":{},"classes":{}}', '{"max_layers":NaN}',
    *(json.dumps(dict(config(), **{key: value})) for key, value in (
        ("extra", "unsupported"), ("review_families_min", 1), ("review_families_min", True),
        ("review_families_min", "2"), ("max_layers", 0), ("schema_version", 1),
        ("ecosystems", ["omo", "omo"]), ("frozen_paths", ["../escape"]), ("models", {}),
    )),
    *(json.dumps({"classes": dict(mapping(config()["classes"]), **{key: value})}) for key, value in (
        ("planner", "absent"), ("planner", []), ("planner", "opus48"), ("executors", []), ("executors", "opus5"),
        ("executors", ["opus5", "opus5"]), ("reviewers", []), ("reviewers", ["sol", "sol"]),
        ("reviewers", True), ("extra", "unsupported"),
    )),
)
