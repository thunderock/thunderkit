#!/usr/bin/env python3
"""List the tool requirements of each oh-my-openagent skill Thunderkit wraps, from an extracted package.

Offline and read-only. PACKAGE is the extracted identity package of the OMO pin (the `package/`
directory of `npm pack oh-my-opencode@<version>`). A skill needs `tool:skill`, which loads it, and one
`tool:<name>` for each OMO tool named in its SKILL.md or in any file under its `references/` directory,
which the skill loads: written as a call (`task(...)`) or as a code span holding only the name
(`look_at`). OMO tools are the tools OMO's runtime returns plus the todo tools the bridge registers for
OMO, since OpenCode 2 has none; other harnesses' tools and prose words do not count. Prints
{"package", "version", "skills"}, where "skills" maps each wrapped selector to its sorted requirements.
--check compares them with the `tool:` requirements of every OMO target in the registry and prints the
missing and extra ones per target: exit 1 when any differ, 2 on invalid input.
"""
from __future__ import annotations

import argparse
from collections.abc import Sequence
import json
from pathlib import Path
import re
import sys
from typing import Final

ROOT: Final = Path(__file__).resolve().parents[1]
MANIFEST: Final = ROOT / "skills/references/dependencies.json"
PEER: Final = "omo"
ENTRYPOINT: Final = "/<skill_name>/SKILL.md"
REFERENCES: Final = "references"
LOADER: Final = "skill"
# The tools the pinned oh-my-openagent release returns at runtime (tests/bridge/fixtures/omo-latest.surfaces.json),
# plus todoread and todowrite.
OMO_TOOLS: Final = frozenset({
    "background_cancel", "background_output", "call_omo_agent", "glob", "grep", "look_at", "session_info",
    "session_list", "session_read", "session_search", "skill", "skill_mcp", "task", "todoread", "todowrite"})
CALL: Final = re.compile(r"(?<![\w.$-])([a-z][a-z0-9_]*)\(")
SPAN: Final = re.compile(r"`([a-z][a-z0-9_]*)`")


def named_tools(text: str) -> set[str]:
    """Return the OMO tools a text names as a call or as a code span of the bare name."""
    return {name for pattern in (CALL, SPAN) for name in pattern.findall(text)} & OMO_TOOLS


def loaded_files(directory: Path) -> list[Path]:
    """Return a skill's SKILL.md and every regular file below its references/ directory."""
    entrypoint, references = directory / "SKILL.md", directory / REFERENCES
    if entrypoint.is_symlink() or not entrypoint.is_file():
        raise ValueError(f"no SKILL.md at {entrypoint}")
    paths = sorted(references.rglob("*")) if references.is_dir() and not references.is_symlink() else []
    links = [path for path in (references, *paths) if path.is_symlink()]
    if links:
        raise ValueError(f"symlink in a skill's references: {links[0]}")
    return [entrypoint, *(path for path in paths if path.is_file())]


def targets(manifest: dict[str, object]) -> dict[str, tuple[str, list[str]]]:
    """Return each OMO target as "<skill> omo:<selector>" with its selector and registry tool requirements."""
    skills = manifest.get("skills")
    if not isinstance(skills, dict):
        raise ValueError("manifest.skills must be an object")
    result: dict[str, tuple[str, list[str]]] = {}
    for skill, definition in skills.items():
        for target in definition.get("targets", []) if isinstance(definition, dict) else []:
            if target.get("ecosystem") == PEER:
                selector = str(target["selector"])
                tools = sorted(str(item) for item in target["requires"] if str(item).startswith("tool:"))
                result[f"{skill} {PEER}:{selector}"] = (selector, tools)
    return result


def skill_directory(manifest: dict[str, object]) -> tuple[str, str]:
    """Return the identity package name and the skill directory prefix from the pin's provenance root."""
    peers = manifest.get("ecosystems")
    root = peers.get(PEER, {}).get("provenance_root", {}) if isinstance(peers, dict) else {}
    pattern, name = str(root.get("entrypoint_pattern", "")), root.get("identity_fields", {}).get("name")
    if not pattern.endswith(ENTRYPOINT) or not isinstance(name, str):
        raise ValueError(f"{PEER} provenance root must name its identity package and end in {ENTRYPOINT}")
    return name, pattern.removesuffix(ENTRYPOINT)


def derive(package: Path, prefix: str, selectors: Sequence[str]) -> dict[str, list[str]]:
    """Return each selector's tool requirements from the files its skill loads."""
    result: dict[str, list[str]] = {}
    for selector in selectors:
        named = {LOADER}
        for path in loaded_files(package / prefix / selector):
            try:
                named |= named_tools(path.read_text(encoding="utf-8"))
            except UnicodeDecodeError:
                raise ValueError(f"not UTF-8 text: {path}") from None
        result[selector] = sorted(f"tool:{name}" for name in named)
    return result


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("package", type=Path)
    parser.add_argument("--manifest", type=Path, default=MANIFEST)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args(argv)
    try:
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        name, prefix = skill_directory(manifest)
        identity = json.loads((args.package / "package.json").read_text(encoding="utf-8"))
        if identity.get("name") != name or not isinstance(identity.get("version"), str):
            raise ValueError(f"{args.package} is not an extracted {name} package")
        declared = targets(manifest)
        derived = derive(args.package, prefix, sorted({selector for selector, _ in declared.values()}))
    except (OSError, UnicodeError, ValueError, KeyError, TypeError, AttributeError) as error:
        print(f"omo_requires: {error}", file=sys.stderr)
        return 2
    if args.check:
        changes = {key: {"missing": sorted(set(derived[selector]) - set(tools)), "extra": sorted(set(tools) - set(derived[selector]))}
                   for key, (selector, tools) in sorted(declared.items()) if set(tools) != set(derived[selector])}
        print(json.dumps(changes, indent=2))
        return int(bool(changes))
    print(json.dumps({"package": name, "version": identity["version"], "skills": derived}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
