from __future__ import annotations

from collections.abc import Callable, Mapping
from copy import deepcopy
import importlib
import os
from pathlib import Path
import sys
import tempfile
from typing import Final, TypeAlias, TypeVar
import unittest
from unittest.mock import patch

JsonValue: TypeAlias = str | int | float | bool | None | list["JsonValue"] | dict[str, "JsonValue"]
JsonObject: TypeAlias = dict[str, JsonValue]
Result = TypeVar("Result")
ROOT: Final = Path(__file__).resolve().parents[1]
REFERENCES: Final = ROOT / "skills" / "references"
SENSITIVE: Final = "sensitive-input-sentinel"
sys.path.insert(0, str(REFERENCES))

CATALOG: Final[JsonObject] = {
    "schema_version": 1, "models": {
        key: {"label": label, "provider": provider, "model_id": model_id,
              "family": family, "harnesses": [
                  {"harness": harness, "provider": provider, "model_id": model_id}]}
        for key, label, provider, model_id, family, harness in (
            ("opus5", "Opus 5", "amazon-bedrock", "us.anthropic.claude-opus-5", "anthropic", "opencode"),
            ("fable51", "Fable 5.1", "amazon-bedrock", "us.anthropic.claude-fable-5-1", "anthropic", "opencode"),
            ("sol", "Sol", "openai", "gpt-5.6-sol", "openai", "opencode"),
        )
    },
    "retired": {"opus48": "opus5"},
    "classes": {"planner": "opus5", "executors": ["opus5"], "reviewers": "all"},
    "families_min_default": 2,
}
LIVE: Final[JsonObject] = {
    "classes": {"planner": "opus5", "executors": ["opus5", "fable51"],
                "reviewers": ["opus5", "fable51", "sol"]},
    "review_families_min": 2, "max_layers": 3, "frozen_paths": ["LICENSE"],
    "decided_at": "2026-09-04",
}


class ModelConfigCase(unittest.TestCase):
    def setUp(self) -> None:
        self.api = importlib.import_module("model_config")
        self.catalog = deepcopy(CATALOG)
        scratch = ROOT / ".omo-tmp"
        scratch.mkdir(exist_ok=True)
        temporary = tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR", str(scratch)))
        self.addCleanup(temporary.cleanup)
        self.sandbox = Path(temporary.name)

    def normalize(self, raw: JsonObject | None, *environ: Mapping[str, str] | None) -> tuple[JsonObject, list[str]]:
        before, catalog_before = deepcopy(raw), deepcopy(self.catalog)
        environ_before = [None if item is None else dict(item) for item in environ]
        files, environment = set(self.sandbox.rglob("*")), dict(os.environ)
        try:
            with patch("builtins.open", side_effect=AssertionError("unexpected file access")), \
                    patch("io.open", side_effect=AssertionError("unexpected file access")), \
                    patch("subprocess.Popen", side_effect=AssertionError("unexpected process")), \
                    patch("os.system", side_effect=AssertionError("unexpected process")), \
                    patch("socket.socket", side_effect=AssertionError("unexpected network")):
                result: tuple[JsonObject, list[str]] = self.api.normalize_config(raw, self.catalog, *environ)
                return result
        finally:
            self.assertEqual(raw, before)
            self.assertEqual(self.catalog, catalog_before)
            self.assertEqual([None if item is None else dict(item) for item in environ], environ_before)
            self.assertEqual(set(self.sandbox.rglob("*")), files)
            self.assertEqual(dict(os.environ), environment)

    def error_detail(self, operation: Callable[[], Result]) -> str:
        with self.assertRaises(self.api.ConfigError) as caught:
            operation()
        self.assertIsInstance(caught.exception, ValueError)
        self.assertEqual(caught.exception.code, "invalid_config")
        detail: str = caught.exception.detail
        self.assertNotIn(SENSITIVE, detail)
        return detail
