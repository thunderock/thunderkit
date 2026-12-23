"""Static guards for workflows that must never publish, tag or push."""

from pathlib import Path
import re
from typing import Final
import unittest

ROOT: Final = Path(__file__).resolve().parents[1]
WORKFLOWS: Final = ROOT / ".github" / "workflows"


class WorkflowTests(unittest.TestCase):
    def test_only_the_release_workflow_requests_oidc(self) -> None:
        holders = sorted(path.name for path in WORKFLOWS.glob("*.yml")
                         if re.search(r"id-token: *write|write-all", path.read_text(encoding="utf-8")))
        self.assertEqual(holders, ["pages.yml", "release-please.yml"])

    def test_peers_watch_resolves_the_opencode_host_only(self) -> None:
        text = (WORKFLOWS / "peers-watch.yml").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"bin/thunderkit\.js (\w+)", text), ["peers"])
        self.assertEqual(re.findall(r"--host[ =](\S+)", text), ["opencode"])

    def test_omo_follow_writes_only_from_its_finish_job_and_never_publishes(self) -> None:
        text = (WORKFLOWS / "omo-follow.yml").read_text(encoding="utf-8")
        self.assertIn("schedule:", text)
        self.assertIn("workflow_dispatch:", text)
        self.assertEqual(re.findall(r"^  push:\n    branches: (.+)$", text, re.MULTILINE), ['["*/omo-follow-dry-run-*"]'])
        self.assertIn("DRY_RUN: ${{ github.event_name == 'push' && '--dry-run' || '' }}", text)
        self.assertIn("\npermissions: {}\n", text)
        for forbidden in ("id-token", "write-all", "npm publish", "gh release", "gh pr", "git tag", "--force", "secrets."):
            self.assertNotIn(forbidden, text)
        jobs = re.split(r"^  ([a-z][a-z0-9_-]*):\n", text.split("\njobs:\n", 1)[1], flags=re.MULTILINE)[1:]
        scopes = {name: sorted(re.findall(r"^      ([a-z-]+): (read|write)$", body, re.MULTILINE))
                  for name, body in zip(jobs[::2], jobs[1::2])}
        self.assertEqual(scopes, {"prepare": [("contents", "read")], "offline": [("contents", "read")], "e2e": [("contents", "read")],
                                  "finish": [("actions", "write"), ("contents", "write"), ("issues", "write")]})
        credentials = {name: re.findall(r"persist-credentials: (\w+)", body) for name, body in zip(jobs[::2], jobs[1::2])}
        self.assertEqual(credentials, {"prepare": ["false"], "offline": ["false"], "e2e": ["false"], "finish": ["true"]})
        self.assertEqual(re.findall(r"node tools/omo_follow\.mjs (\w+)", text), ["prepare", "apply", "gate", "apply", "gate", "finish"])
        self.assertEqual(re.findall(r" -- (make \w+)$", text, re.MULTILINE), ["make run_tests", "make e2e"])
        self.assertIn("opencode: ${{ fromJSON(needs.prepare.outputs.e2e) }}", text)
        bridge = (WORKFLOWS / "bridge-e2e.yml").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'^  OPENCODE_PINNED: "([\d.]+)"$', text, re.MULTILINE),
                         re.findall(r"@opencode/cli-linux-x64@([\d.]+)$", bridge, re.MULTILINE))
        self.assertTrue(all(re.search(r"uses: [\w./-]+@[0-9a-f]{40}$", line) for line in text.splitlines() if "uses:" in line))
        tool = (ROOT / "tools" / "omo_follow.mjs").read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"""["']publish["']""", tool))

    def test_peers_watch_is_read_only_and_scheduled(self) -> None:
        text = (WORKFLOWS / "peers-watch.yml").read_text(encoding="utf-8")
        self.assertIn("schedule:", text)
        self.assertNotIn("push:", text)
        self.assertEqual(re.findall(r"^\s*(contents|id-token|pull-requests|packages): *(\w+)", text, re.MULTILINE),
                         [("contents", "read")])
        for forbidden in ("npm publish", "git push", "git tag", "gh release", "gh pr", "secrets."):
            self.assertNotIn(forbidden, text)
        self.assertTrue(all(re.search(r"@[0-9a-f]{40}$", line.strip()) for line in text.splitlines()
                            if line.strip().startswith("- uses:")))

    def test_bridge_e2e_is_read_only_and_runs_the_e2e_target_on_push(self) -> None:
        text = (WORKFLOWS / "bridge-e2e.yml").read_text(encoding="utf-8")
        self.assertIn("push:", text)
        self.assertEqual(re.findall(r"^\s*run: (make \w+)$", text, re.MULTILINE), ["make e2e"])
        self.assertIn("@opencode/cli-linux-x64@2.6.6", text)
        self.assertEqual(re.findall(r"^\s*(contents|id-token|pull-requests|packages): *(\w+)", text, re.MULTILINE),
                         [("contents", "read")])
        for forbidden in ("npm publish", "git push", "git tag", "gh release", "gh pr", "secrets."):
            self.assertNotIn(forbidden, text)
        self.assertTrue(all(re.search(r"@[0-9a-f]{40}$", line.strip()) for line in text.splitlines()
                            if line.strip().startswith("- uses:")))


if __name__ == "__main__":
    unittest.main()
