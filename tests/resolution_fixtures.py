"""Small owned peer installations with independently supplied trust manifests."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Final, TypeAlias
import unittest

JsonValue: TypeAlias = str | int | float | bool | None | list["JsonValue"] | dict[str, "JsonValue"]
JsonObject: TypeAlias = dict[str, JsonValue]
ROOT: Final = Path(__file__).resolve().parents[1]
REFERENCES: Final = ROOT / "skills" / "references"
SCRIPT: Final = REFERENCES / "tk-resolve.py"
SCRATCH: Final = Path(os.environ.get("THUNDERKIT_TEST_TMPDIR", str(
    ROOT.parent.parent / ".omo/evidence/thunderkit-skill-deps-review")))
KEYS: Final = {"schema_version", "skill", "operation", "decision", "reason_code", "detail",
               "target", "bindings", "runtime_home", "evidence_paths"}
BINDING_KEYS: Final = {"requested", "effective", "observed", "sources"}
CLASS_VARIABLES: Final = ("THUNDERKIT_PLANNER", "THUNDERKIT_EXECUTORS", "THUNDERKIT_REVIEWERS")
CONFIGLESS_ROWS: Final = (("tk-ask", "validate"), ("tk-memory", "view"),
                         ("tk-router", "bootstrap"), ("tk-handoff", "save"),
                         ("tk-restore", "load"), ("tk-restore", "preview"), ("tk-restore", "export"))
EXPECTED_HOST_IDENTITIES: Final = (
    ("opencode", "opus5", "amazon-bedrock", "us.anthropic.claude-opus-5"),
    ("opencode", "fable51", "amazon-bedrock", "us.anthropic.claude-fable-5-1"),
    ("opencode", "sol", "openai", "gpt-5.6-sol"),
)
PROVENANCE_ROWS: Final = (
    ("package", "foreign", "source_mismatch"), ("source", "foreign", "source_mismatch"),
    ("version", "0.0.0", "version_mismatch"), ("root", "relative", "source_mismatch"),
    ("source_commit", "f" * 40, "source_mismatch"),
)
ROLE_ROWS: Final[tuple[tuple[str, JsonValue, str], ...]] = (
    ("descriptor", "", "missing_evidence"), ("members", [], "missing_evidence"),
)
HOME_ROWS: Final = ("missing", "booleans", "mismatch", "relative", "outside", "substring",
                    "traversal", "double-slash", "contained-link", "escaping-link", "prefix-link", "file")
SHAPE_ROWS: Final[tuple[tuple[str, JsonValue], ...]] = (
    ("schema_version", True), ("host", []), ("peers", []), ("tools", "skill"),
    ("consents", True), ("model_bindings", []),
)
BAD_PATHS: Final = ("", "/absolute", "C:/drive", "a:b", "a/b:c", "a\\b", "../a",
                   "a/../b", "a//b", "./a", "a/", "a/./b", "a\x00b", "a\x1fb", "a\x7fb")
FIXTURE_VERSION: Final = "1.0.0-fixture"
FIXTURE_GIT_HEAD: Final = "0123456789abcdef0123456789abcdef01234567"
# The tools an OpenCode 2 host lists once the bridge has registered oh-my-openagent's tools and its todo tools.
BRIDGE_TOOLS: Final = ("background_cancel", "background_output", "call_omo_agent", "glob", "grep", "look_at",
                       "session_info", "session_list", "session_read", "session_search", "skill", "skill_mcp", "task",
                       "todoread", "todowrite")


def scrubbed_environment(chosen: Mapping[str, str] | None = None) -> dict[str, str]:
    """This process's environment without the class variables, plus the ones a test chooses explicitly."""
    inherited = {key: value for key, value in os.environ.items() if key not in CLASS_VARIABLES}
    return {**inherited, **(chosen or {})}


def make_unreadable(case: unittest.TestCase, directory: Path) -> None:
    """Deny all access to a scratch directory for one test, restoring it before the test's cleanup removes it."""
    if os.geteuid() == 0:
        case.skipTest("permission bits do not bind root")
    case.addCleanup(directory.chmod, 0o700)
    directory.chmod(0)


def mapping(value: JsonValue) -> JsonObject:
    assert isinstance(value, dict)
    return value


def sequence(value: JsonValue) -> list[JsonValue]:
    assert isinstance(value, list)
    return value


def text(value: JsonValue) -> str:
    assert isinstance(value, str)
    return value


def read_json(path: Path) -> JsonObject:
    value: JsonValue = json.loads(path.read_text(encoding="utf-8"))
    return mapping(value)


def write_json(path: Path, value: JsonObject) -> None:
    path.write_text(json.dumps(value), encoding="utf-8")


def package_root(root: Path, pin: JsonObject) -> Path:
    """Return the directory of the pin's identity package under a peer root."""
    return root / text(mapping(pin["provenance_root"])["identity_root"])


def materialize_peer(root: Path, pin: JsonObject, targets: Sequence[JsonObject]) -> dict[str, dict[str, str]]:
    hashes: dict[str, dict[str, str]] = {}
    package = package_root(root, pin)
    package.mkdir(parents=True, exist_ok=True)
    for target in targets:
        selector = text(target["selector"])
        provenance = mapping(target["provenance"])
        digests: dict[str, str] = {}
        for relative in sequence(provenance["files"]):
            path = package / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(f"thunderkit fixture {relative}\n".encode())
            digests[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
        hashes[selector] = digests
    identity = mapping(pin["provenance_root"])
    document = deepcopy(mapping(identity["identity_fields"]))
    document["version"] = FIXTURE_VERSION
    write_json(package / text(identity["identity_file"]), document)
    return hashes


def fixture_lock(host: str, ecosystem: str, pin: JsonObject, root: Path,
                 hashes: dict[str, dict[str, str]]) -> JsonObject:
    files: JsonObject = {}
    for digests in hashes.values():
        files.update(digests)
    return {"schema_version": 2, "host": host, "peer": ecosystem, "package": pin["package"],
            "channel": pin["channel"], "version": FIXTURE_VERSION, "git_head": FIXTURE_GIT_HEAD, "registry_integrity": "",
            "locked_at": "2026-09-27T00:00:00Z", "root": str(root), "files": files}


def slot_bindings(catalog: JsonObject, host: str, selection: JsonObject,
                  slots: JsonObject, method: str = "configured") -> JsonObject:
    """Keep independent host, selection and native-slot inputs for shared fixtures."""
    bindings: JsonObject = {}
    models = mapping(catalog["models"])
    for slot, raw_class in slots.items():
        cls = text(raw_class)
        chosen = selection[cls]
        keys = [chosen] if isinstance(chosen, str) else sequence(chosen)
        members: list[JsonValue] = []
        for raw_key in keys:
            key = text(raw_key)
            host_maps = [mapping(value) for value in sequence(mapping(models[key])["harnesses"])
                         if mapping(value)["harness"] == host]
            if cls == "reviewers" and selection.get("reviewers_mode") == "all" and not host_maps:
                continue
            assert len(host_maps) == 1, (host, key)
            members.append({"catalog_key": key, "provider": host_maps[0]["provider"],
                            "model_id": host_maps[0]["model_id"]})
        bindings[slot] = {"descriptor": f"fixture:{slot}", "method": method, "members": members}
    return bindings


def snapshot(host: str, peers: JsonObject, bindings: JsonObject, home: JsonObject | None = None) -> JsonObject:
    return {"schema_version": 1, "host": host, "peers": peers, "model_bindings": bindings,
            "tools": list(BRIDGE_TOOLS), "runtime_home": home, "consents": ["delivery:disabled", "lookup"]}


def make_home(project_root: Path, run_id: str) -> str:
    path = project_root / ".thunderkit" / "runs" / run_id / "home"
    path.mkdir(parents=True)
    return str(path)


def home_variant(root: Path, variant: str) -> JsonObject:
    path = make_home(root, "run")
    match variant:
        case "missing":
            Path(path).rmdir()
        case "booleans":
            return {"path": path, "task_owned": True, "active_process_home": True}
        case "mismatch":
            return {"path": path, "parent_home": path, "dispatcher_home": str(root)}
        case "relative":
            path = ".thunderkit/runs/run/hermes-home"
        case "outside":
            path = str(root.parent / ".thunderkit/runs/run/hermes-home")
        case "substring":
            path = str(root / "extra/.thunderkit/runs/run/hermes-home")
        case "traversal":
            path = path.replace("/runs/", "/runs/other/../")
        case "double-slash":
            path = path.replace("/runs/", "/runs//")
        case "contained-link" | "escaping-link":
            Path(path).rmdir()
            Path(path).symlink_to(root if variant == "contained-link" else root.parent, target_is_directory=True)
        case "prefix-link":
            (root / "alias").symlink_to(root, target_is_directory=True)
            path = str(root / "alias" / Path(path).relative_to(root))
        case "file":
            Path(path).rmdir()
            Path(path).write_bytes(b"not a directory")
        case _:
            raise AssertionError(variant)
    return {key: path for key in ("path", "parent_home", "dispatcher_home")}


class Fixture:
    """Mutable test scenario; only arguments() persists deliberate input mutations."""

    def __init__(self, root: Path, host: str = "opencode", skill: str = "tk-plan") -> None:
        self.root, self.skill = root, skill
        self.catalog = read_json(REFERENCES / "models.json")
        base = read_json(REFERENCES / "dependencies.json")
        self.ecosystem = "omo"
        pin = mapping(mapping(base["ecosystems"])[self.ecosystem])
        target = next(mapping(value) for value in sequence(mapping(mapping(base["skills"])[skill])["targets"])
                      if mapping(value)["ecosystem"] == self.ecosystem)
        self.peer_root = root / "install"
        self.package_root = package_root(self.peer_root, pin)
        hashes = materialize_peer(self.peer_root, pin, [target])
        self.manifest = base
        self.lock = fixture_lock(host, self.ecosystem, pin, self.peer_root, hashes)
        self.target = next(mapping(value) for value in sequence(mapping(mapping(self.manifest["skills"])[skill])["targets"])
                           if mapping(value)["ecosystem"] == self.ecosystem)
        classes: JsonObject = {"planner": "opus5", "executors": ["fable51"], "reviewers": ["fable51", "opus5"]}
        self.config: JsonObject = {"schema_version": 2, "classes": classes}
        self.slots = mapping(target.get("native_roles", {text(req).partition(":")[2]: text(req).partition(":")[2]
                             for req in sequence(target["requires"]) if text(req).startswith("model-binding:")}))
        entrypoint = text(mapping(target["provenance"])["entrypoint"])
        self.loaded: JsonObject = {"path": str(self.package_root / entrypoint),
                                   "sha256": hashes[text(target["selector"])][entrypoint]}
        self.peer: JsonObject = {"package": pin["package"], "version": FIXTURE_VERSION, "source": pin["source"]}
        self.peer.update(root=str(self.peer_root), loaded_skills={text(target["selector"]): self.loaded})
        self.snapshot = snapshot(host, {self.ecosystem: self.peer}, slot_bindings(self.catalog, host, classes, self.slots))

    def arguments(self, operation: str | None = None) -> list[str]:
        for name, document in (("config", self.config), ("capabilities", self.snapshot), ("dependencies", self.manifest),
                               ("lock", self.lock)):
            write_json(self.root / f"{name}.json", document)
        result = ["--skill", self.skill, "--config", str(self.root / "config.json"),
                  "--capabilities", str(self.root / "capabilities.json"),
                  "--manifest", str(self.root / "dependencies.json"), "--lock", str(self.root / "lock.json"),
                  "--project-root", str(self.root)]
        return result + (["--operation", operation] if operation is not None else [])


@dataclass(frozen=True, slots=True)
class Launch:
    """How a test starts the resolver: which copy, which class variables it sets, and from which directory."""

    script: Path = SCRIPT
    variables: Mapping[str, str] | None = None
    cwd: Path | None = None


class ResolverCliCase(unittest.TestCase):
    """A scratch project root holding a Fixture, with the resolver run against it as a fresh process."""

    def setUp(self) -> None:
        SCRATCH.mkdir(parents=True, exist_ok=True)
        temporary = tempfile.TemporaryDirectory(dir=SCRATCH)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.fixture = Fixture(self.root)

    def cli(self, args: list[str], exit_code: int = 0, launch: Launch = Launch()) -> JsonObject:
        process = subprocess.run([sys.executable, "-B", str(launch.script), *args, "--json"], cwd=launch.cwd or self.root,
                                 env=scrubbed_environment(launch.variables), capture_output=True, text=True,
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
