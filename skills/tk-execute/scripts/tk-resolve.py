"""Compute a route without dispatch, network access or configuration writes.

resolve(argv) returns one record; main(argv) emits it, with detail on stderr.
JSON mode exits 0 for computed routes, 1 for blocked, 2 for malformed input.
Native evidence uses the snapshot schema documented in capability_gates.py.
"""

from __future__ import annotations

import argparse
from collections.abc import Sequence
import json
import os
from pathlib import Path
import sys
from typing import Final, NoReturn, TypeAlias

_BYTECODE_POLICY: Final = sys.dont_write_bytecode
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import model_config
import capability_gates
import peer_lock
sys.dont_write_bytecode = _BYTECODE_POLICY

from capability_gates import (Decision, Reason, Request, digest, expect_list, expect_object,
                              expect_strings, expect_text, path_text)

JsonObject: TypeAlias = model_config.JsonObject
JsonValue: TypeAlias = model_config.JsonValue
CLASSES: Final = ("planner", "executors", "reviewers")
TARGET_FIELDS: Final = ("ecosystem", "package", "version", "skill_name", "selector", "mode")
MODEL_FREE: Final = frozenset({("tk-ask", "validate"), ("tk-memory", "view"),
                              ("tk-router", "bootstrap"), ("tk-handoff", "save"),
                              ("tk-restore", "load"), ("tk-restore", "preview"), ("tk-restore", "export")})


class _Arguments(argparse.Namespace):
    skill: str = ""
    operation: str | None = None
    config: str | None = None
    capabilities: str | None = None
    catalog: str | None = None
    manifest: str | None = None
    lock: str | None = None
    project_root: str | None = None
    json: bool = False


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise model_config.ConfigError(message)


def _relative(value: JsonValue, field: str) -> str:
    result = path_text(value, field)
    if ":" in result or "\\" in result or any(part in ("", ".", "..") for part in result.split("/")):
        raise model_config.ConfigError(f"{field} must be a portable root-relative path")
    return result


def validate_candidate(candidate: JsonObject, pin: JsonObject) -> None:
    for field in TARGET_FIELDS:
        if not expect_text(candidate.get(field), f"target.{field}"):
            raise model_config.ConfigError(f"target.{field} must not be empty")
    for field in ("package", "channel", "source"):
        if not expect_text(pin.get(field), f"pin.{field}"):
            raise model_config.ConfigError(f"pin.{field} must not be empty")
    expect_strings(pin.get("hosts"), "pin.hosts")
    if candidate.get("mode") not in ("handoff", "component"):
        raise model_config.ConfigError("target.mode must be handoff or component")
    identity = expect_object(pin.get("provenance_root"), "provenance_root")
    _relative(identity.get("identity_file"), "identity_file")
    identity_root = _relative(identity.get("identity_root"), "identity_root")
    identity_fields = expect_object(identity.get("identity_fields"), "identity_fields")
    if not identity_fields or any(type(value) not in (str, int) for value in identity_fields.values()):
        raise model_config.ConfigError("identity_fields must contain string or integer values, not booleans")
    provenance = expect_object(candidate.get("provenance"), "provenance")
    if set(provenance) != {"root_kind", "entrypoint", "files"} or provenance.get("root_kind") != identity.get("root_kind"):
        raise model_config.ConfigError("provenance must have exactly root_kind, entrypoint and files matching the pin")
    entrypoint = _relative(provenance.get("entrypoint"), "entrypoint")
    files = expect_strings(provenance.get("files"), "provenance.files")
    if entrypoint not in files or len(set(files)) != len(files):
        raise model_config.ConfigError("provenance.files must list the entrypoint and no duplicate paths")
    for relative in files:
        _relative(relative, "provenance.files entry")
    selector = _relative(candidate.get("selector"), "selector")
    name = _relative(candidate.get("skill_name"), "skill_name")
    if "/" in name:
        raise model_config.ConfigError("skill_name must be a single path segment")
    if provenance.get("root_kind") != "package":
        raise model_config.ConfigError("root_kind must be package")
    # The identity package sits at node_modules/<name> under the peer root, so its package.json names <name>.
    directory, _, package = identity_root.partition("/")
    if directory != "node_modules" or "/" in package or identity_fields != {"name": package}:
        raise model_config.ConfigError("Root identity fields must match exact package metadata")
    pattern = expect_text(identity.get("entrypoint_pattern"), "entrypoint_pattern")
    if (selector != name or pattern.count("<skill_name>") != 1 or entrypoint != pattern.replace("<skill_name>", name)
            or "canonical_name" in candidate):
        raise model_config.ConfigError("Package selector must identify its exact skill entrypoint")
    required: set[str] = set()
    for requirement in expect_strings(candidate.get("requires"), "target.requires"):
        match requirement.partition(":"):
            case ("model-binding", ":", cls) if cls in CLASSES:
                required.add(cls)
            case ("tool", ":", tool) if tool:
                pass
            case ("runtime_home", ":", "isolated") | ("delivery", ":", "disabled") | ("user-request", ":", "explicit"):
                pass
            case _:
                raise model_config.ConfigError("Unknown target requirement")
    if "native_roles" in candidate:
        roles = expect_object(candidate["native_roles"], "native_roles")
        values = [expect_text(value, "role class") for value in roles.values()]
        if not roles or any(not key for key in roles) or set(values) != required or not required:
            raise model_config.ConfigError("native_roles must cover exactly the required model classes")


def _resource(name: str, override: str | None) -> str:
    if override is not None:
        return override
    directory = Path(os.path.abspath(__file__)).parent
    for path in (directory / name, directory.parent / "references" / name):
        if path.is_file():
            return str(path)
    raise model_config.ConfigError(f"{name} missing beside the script and in ../references/")


def resolve(argv: Sequence[str]) -> JsonObject:
    """Compute one decision from CLI-style arguments; print nothing and write nothing."""
    args = _Arguments()
    parser = _Parser(add_help=False, allow_abbrev=False)
    for name in ("skill", "config", "capabilities", "operation", "catalog", "manifest", "lock", "project-root"):
        parser.add_argument(f"--{name}", required=name == "skill")
    parser.add_argument("--json", action="store_true")
    argument_error: model_config.ConfigError | None = None
    try:
        parser.parse_args(argv, namespace=args)
    except model_config.ConfigError as exc:
        argument_error = exc
    bindings: JsonObject = {"requested": {}, "effective": {}, "observed": None, "sources": {}}
    evidence_paths: list[JsonValue] = []
    record: JsonObject = {"schema_version": 1, "skill": args.skill, "operation": args.operation,
                          "decision": "blocked", "reason_code": "invalid_config", "detail": "",
                          "target": None, "bindings": bindings, "runtime_home": None, "evidence_paths": evidence_paths}

    def finish(decision: Decision, reason: Reason, detail: str) -> JsonObject:
        return {**record, "decision": decision, "reason_code": reason, "detail": detail}

    try:
        if argument_error is not None:
            raise argument_error
        try:
            project = Path(path_text(args.project_root or os.getcwd(), "project-root")).resolve(strict=True)
        except RuntimeError:
            raise model_config.ConfigError("--project-root cannot be resolved") from None
        if not project.is_dir():
            raise model_config.ConfigError("--project-root must be an existing directory")
        own_config = project / ".thunderkit" / "config.json"

        def consume(value: str | None, field: str) -> JsonObject:
            if value is None:
                raise model_config.ConfigError(f"--{field} is required for this operation")
            try:
                path = Path(path_text(value, field)).resolve(strict=True)
                relative = path.relative_to(project).as_posix()
            except (OSError, RuntimeError, ValueError):
                raise model_config.ConfigError(f"--{field} must be inside --project-root; evidence paths are repository-relative") from None
            if not path.is_file():
                raise model_config.ConfigError(f"--{field} must be a regular file")
            with path.open("rb") as stream:
                stream.read(1)
                evidence_paths.append(relative)
            return model_config.load_json(str(path))

        def absent(path: Path) -> bool:
            """Whether nothing at all is at the path; an unreadable entry is not absent."""
            try:
                os.lstat(path)
            except FileNotFoundError:
                return True
            except OSError:
                return False
            return False

        def config_absent(value: str) -> bool:
            """Whether --config names the project's own .thunderkit/config.json while nothing is there."""
            try:
                path = Path(path_text(value, "config"))
                return absent(own_config) and absent(path) and path.resolve() == own_config.resolve()
            except (OSError, RuntimeError, ValueError):
                return False

        manifest = model_config.load_json(_resource("dependencies.json", args.manifest))
        if type(manifest.get("schema_version")) is not int or manifest.get("schema_version") != 2:
            raise model_config.ConfigError("manifest.schema_version must be 2")
        skills = expect_object(manifest.get("skills"), "manifest.skills")
        if args.skill not in skills:
            raise model_config.ConfigError(f"Unknown skill {args.skill!r}")
        skill = expect_object(skills[args.skill], "skill")
        operation = args.operation if args.operation is not None else expect_text(skill.get("default_operation"), "default_operation")
        record["operation"] = operation
        if operation not in expect_strings(skill.get("operations"), "skill.operations"):
            raise model_config.ConfigError(f"Unknown operation {operation!r} for {args.skill}")
        if (args.skill, operation) in MODEL_FREE:
            return finish("owned", "owned_policy", "Model-free Thunderkit-owned operation; no model configuration read")
        # tk-memory save validates the candidate file it is about to write, so only that file may choose classes.
        environ = None if (args.skill, operation) == ("tk-memory", "save") else os.environ
        required = f"--config is required for model-bearing operation {args.skill} {operation}"
        absence: str | None = None
        if args.config is None:
            # Without --config the variables may choose every class only while the project has no config of its own.
            if environ is None or not absent(own_config):
                raise model_config.ConfigError(required)
            absence = f"{required} unless {', '.join(model_config.CLASS_VARIABLES.values())} are all set"
        elif environ is not None and config_absent(args.config):
            absence = f"{args.config} does not exist"
        raw_config = consume(args.config, "config") if absence is None else None
        catalog = model_config.load_json(_resource("models.json", args.catalog))
        sources = model_config.class_sources(environ)
        try:
            cfg, _warnings = model_config.normalize_config(raw_config, catalog, environ)
        except model_config.ConfigError as exc:
            if absence is None or "config" not in sources.values():
                raise
            raise model_config.ConfigError(f"{absence}; {exc.detail}") from None
        selected: JsonObject = {key: [item for item in value] if isinstance(value, list) else value
                                for key, value in model_config.selected_models(cfg, catalog).items()}
        bindings["requested"] = expect_object(cfg.get("classes"), "classes")
        bindings["sources"] = dict(sources)
        if cfg.get("delegation") == "off":
            return finish("owned", "disabled", "Native delegation is disabled")
        ecosystems = expect_object(manifest.get("ecosystems"), "manifest.ecosystems")
        allowed = expect_strings(cfg.get("ecosystems"), "ecosystems")
        candidates: list[JsonObject] = []
        for raw_target in expect_list(skill.get("targets"), "skill.targets"):
            target = expect_object(raw_target, "target")
            ecosystem = expect_text(target.get("ecosystem"), "target.ecosystem")
            if operation not in expect_strings(target.get("operations"), "target.operations") or ecosystem not in allowed:
                continue
            pin = expect_object(ecosystems.get(ecosystem), f"ecosystems.{ecosystem}")
            candidate: JsonObject = {**target, "package": pin.get("package"), "version": "unlocked",
                                     "hosts": pin.get("hosts"), "pin": pin, "lock": None}
            validate_candidate(candidate, pin)
            candidates.append(candidate)
        if not candidates:
            return finish("owned", "owned_policy", "No native target is enabled for this operation")
        snapshot = consume(args.capabilities, "capabilities")
        if type(snapshot.get("schema_version")) is not int or snapshot.get("schema_version") != 1:
            raise model_config.ConfigError("capabilities.schema_version must be 1")
        host = expect_text(snapshot.get("host"), "host")
        compatible = [target for target in candidates if host in expect_strings(target.get("hosts"), "hosts")]
        if not compatible:
            return finish("fallback", "unsupported_host", f"No enabled target supports host {host!r}")
        if args.lock is not None and not Path(path_text(args.lock, "lock")).exists():
            raise model_config.ConfigError(f"No project lock at {args.lock}: with the user's consent, record it with the "
                                           "thunderkit_lock tool ({\"consent\": true}), or resolve without --lock")
        raw_lock = consume(args.lock, "lock") if args.lock is not None else None
        removed = peer_lock.removed_peer(raw_lock, expect_object(manifest.get("hosts"), "manifest.hosts"))
        lock = peer_lock.validate_lock(raw_lock) if raw_lock is not None and removed is None else None
        for candidate in compatible:
            if lock is not None and lock.get("peer") == candidate.get("ecosystem") and lock.get("host") == host:
                candidate["lock"] = lock
                candidate["version"] = expect_text(lock.get("version"), "lock.version")
        request = Request(host, project, selected, catalog)
        note = f"; {removed}" if removed is not None else ""
        failures: list[JsonObject] = []
        for candidate in compatible:
            record["target"] = {field: candidate[field] for field in TARGET_FIELDS}
            verdict = capability_gates.qualify(candidate, snapshot, request)
            if verdict.decision == "delegate":
                bindings["effective"] = verdict.effective
                record["runtime_home"] = verdict.runtime_home
                return finish(verdict.decision, verdict.reason, verdict.detail + note)
            failures.append(finish(verdict.decision, verdict.reason, verdict.detail + note))
        return failures[0]
    except (model_config.ConfigError, ValueError, OSError) as exc:
        return finish("blocked", "invalid_config", str(exc))


def main(argv: Sequence[str] | None = None) -> int:
    """Emit one routing result, keeping JSON stdout separate from diagnostics."""
    arguments = list(sys.argv[1:] if argv is None else argv)
    result = resolve(arguments)
    if "--json" in arguments:
        print(json.dumps(result))
    else:
        print(f"{result['skill']} {result['operation']}: {result['decision']} ({result['reason_code']})")
    print(result["detail"], file=sys.stderr)
    if result["reason_code"] == "invalid_config":
        return 2
    return 1 if result["decision"] == "blocked" else 0


if __name__ == "__main__":
    raise SystemExit(main())
