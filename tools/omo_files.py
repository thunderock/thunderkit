#!/usr/bin/env python3
"""List the files of each oh-my-openagent skill Thunderkit wraps, from an extracted package.

Offline and read-only. PACKAGE is the extracted identity package of the OMO pin (the `package/`
directory of `npm pack oh-my-opencode@<version>`). Prints {"package", "version", "skills"}, where
"skills" maps each wrapped selector to its files relative to PACKAGE, the form the registry's
provenance lists use. --check compares those lists with the registry instead and prints the added
and removed paths per selector: exit 1 when any list differs, 2 on invalid input.
"""
from __future__ import annotations

import argparse
from collections.abc import Sequence
import json
from pathlib import Path
import sys
from typing import Final

ROOT: Final = Path(__file__).resolve().parents[1]
MANIFEST: Final = ROOT / "skills/references/dependencies.json"
PEER: Final = "omo"
ENTRYPOINT: Final = "/<skill_name>/SKILL.md"


def wrapped(manifest: dict[str, object]) -> dict[str, list[str]]:
    """Return each wrapped OMO selector with the provenance files the registry lists for it."""
    result: dict[str, list[str]] = {}
    skills = manifest.get("skills")
    if not isinstance(skills, dict):
        raise ValueError("manifest.skills must be an object")
    for skill in skills.values():
        for target in skill.get("targets", []) if isinstance(skill, dict) else []:
            if target.get("ecosystem") == PEER:
                result[str(target["selector"])] = sorted(str(path) for path in target["provenance"]["files"])
    return result


def skill_directory(manifest: dict[str, object]) -> tuple[str, str]:
    """Return the identity package name and the skill directory prefix from the pin's provenance root."""
    peers = manifest.get("ecosystems")
    root = peers.get(PEER, {}).get("provenance_root", {}) if isinstance(peers, dict) else {}
    pattern, name = str(root.get("entrypoint_pattern", "")), root.get("identity_fields", {}).get("name")
    if not pattern.endswith(ENTRYPOINT) or not isinstance(name, str):
        raise ValueError(f"{PEER} provenance root must name its identity package and end in {ENTRYPOINT}")
    return name, pattern.removesuffix(ENTRYPOINT)


def listing(package: Path, prefix: str, selectors: Sequence[str]) -> dict[str, list[str]]:
    """Return every regular file below each selector's skill directory, relative to the package."""
    result: dict[str, list[str]] = {}
    for selector in selectors:
        directory = package / prefix / selector
        paths = sorted(directory.rglob("*")) if directory.is_dir() else []
        links = [path for path in paths if path.is_symlink()]
        if links:
            raise ValueError(f"symlink inside a skill directory: {links[0]}")
        result[selector] = [path.relative_to(package).as_posix() for path in paths if path.is_file()]
    return result


def difference(expected: dict[str, list[str]], actual: dict[str, list[str]]) -> dict[str, dict[str, list[str]]]:
    return {selector: {"added": sorted(set(actual[selector]) - set(files)), "removed": sorted(set(files) - set(actual[selector]))}
            for selector, files in sorted(expected.items()) if set(files) != set(actual[selector])}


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
        expected = wrapped(manifest)
        actual = listing(args.package, prefix, sorted(expected))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, json.JSONDecodeError) as error:
        print(f"omo_files: {error}", file=sys.stderr)
        return 2
    if args.check:
        changes = difference(expected, actual)
        print(json.dumps(changes, indent=2))
        return int(bool(changes))
    print(json.dumps({"package": name, "version": identity["version"], "skills": actual}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
