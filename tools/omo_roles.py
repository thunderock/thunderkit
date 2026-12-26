#!/usr/bin/env python3
"""Check that each oh-my-openagent skill Thunderkit wraps still names the roles the registry gives it.

Offline and read-only. PACKAGE is the extracted identity package of the OMO pin (the `package/` directory of
`npm pack oh-my-opencode@<version>`, or the installed `node_modules/oh-my-opencode`). Each OMO target in the registry
maps the skill's roles to model binding classes (`native_roles`): `root` is the session the skill runs in, and every
other role is an agent or a worker the skill hands work to, which a release can drop. A role counts as named when a
file below the skill's directory writes it as an identifier: inside backticks or quotes, in any case, possibly after
a hyphenated prefix (`acme-gate-reviewer`) or with more letters or hyphenated parts after it (`explorer`,
`worker-high`). Prose does not count, so a role that is also an ordinary word (explore, worker) stops being named
once the skill no longer names it as an agent. Prints {"package", "version", "skills"}, where "skills" maps each
target, as "<skill> omo:<selector>", to its non-root roles and whether each is named. --check prints the roles no file
of their skill names, per target: exit 1 when any role is unnamed, 2 on invalid input.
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
SESSION_ROLE: Final = "root"


def targets(manifest: dict[str, object]) -> dict[str, tuple[str, list[str]]]:
    """Return each OMO target as "<skill> omo:<selector>" with its selector and its roles other than root."""
    skills = manifest.get("skills")
    if not isinstance(skills, dict):
        raise ValueError("manifest.skills must be an object")
    result: dict[str, tuple[str, list[str]]] = {}
    for skill, definition in skills.items():
        for target in definition.get("targets", []) if isinstance(definition, dict) else []:
            if target.get("ecosystem") != PEER:
                continue
            roles = target.get("native_roles", {})
            if not isinstance(roles, dict) or not all(isinstance(role, str) and role for role in roles):
                raise ValueError(f"{skill} {PEER}:{target.get('selector')}: native_roles must be an object of role names")
            selector = str(target["selector"])
            result[f"{skill} {PEER}:{selector}"] = (selector, sorted(role for role in roles if role != SESSION_ROLE))
    return result


def skill_directory(manifest: dict[str, object]) -> tuple[str, str]:
    """Return the identity package name and the skill directory prefix from the pin's provenance root."""
    peers = manifest.get("ecosystems")
    root = peers.get(PEER, {}).get("provenance_root", {}) if isinstance(peers, dict) else {}
    pattern, name = str(root.get("entrypoint_pattern", "")), root.get("identity_fields", {}).get("name")
    if not pattern.endswith(ENTRYPOINT) or not isinstance(name, str):
        raise ValueError(f"{PEER} provenance root must name its identity package and end in {ENTRYPOINT}")
    return name, pattern.removesuffix(ENTRYPOINT)


def role_pattern(role: str) -> re.Pattern[str]:
    """Match a role written as an identifier: inside backticks or quotes, in any case, after a prefix that ends in a
    hyphen or a slash, and with more letters or hyphenated parts after it."""
    words = "-".join(re.escape(word) for word in role.split("-"))
    return re.compile(rf"[`\"'](?:[\w.]+[-/])*{words}[A-Za-z]*(?:-[\w<>|]+)*[`\"']", re.IGNORECASE)


def skill_texts(directory: Path) -> list[str]:
    """Return the text of every regular file below a skill's directory."""
    if directory.is_symlink() or not (directory / "SKILL.md").is_file():
        raise ValueError(f"no SKILL.md at {directory / 'SKILL.md'}")
    texts: list[str] = []
    for path in sorted(directory.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"symlink inside a skill directory: {path}")
        if path.is_file():
            try:
                texts.append(path.read_text(encoding="utf-8"))
            except UnicodeDecodeError:
                continue
    return texts


def named(package: Path, prefix: str, declared: dict[str, tuple[str, list[str]]]) -> dict[str, dict[str, bool]]:
    """Return, per target, whether a file of its skill names each of its roles other than root."""
    texts = {selector: skill_texts(package / prefix / selector) for selector in sorted({selector for selector, _ in declared.values()})}
    return {key: {role: any(role_pattern(role).search(text) for text in texts[selector]) for role in roles}
            for key, (selector, roles) in sorted(declared.items())}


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
        roles = named(args.package, prefix, targets(manifest))
    except (OSError, UnicodeError, ValueError, KeyError, TypeError, AttributeError) as error:
        print(f"omo_roles: {error}", file=sys.stderr)
        return 2
    if args.check:
        unnamed = {key: [role for role, found in found_roles.items() if not found] for key, found_roles in roles.items()}
        unnamed = {key: missing for key, missing in unnamed.items() if missing}
        print(json.dumps(unnamed, indent=2))
        return int(bool(unnamed))
    print(json.dumps({"package": name, "version": identity["version"], "skills": roles}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
