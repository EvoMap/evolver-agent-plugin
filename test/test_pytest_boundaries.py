# SPDX-License-Identifier: MIT
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest


def run(root, mode):
    env = dict(os.environ)
    env.update(
        PYTEST_DISABLE_PLUGIN_AUTOLOAD="1",
        PYTEST_PLUGINS="pytest_boundaries",
        EVOLVER_PROBE_DIR=str(root / "evidence"),
        PYTHONPATH=os.pathsep.join((str(root), str(Path(__file__).resolve().parents[1] / "runners"))),
    )
    return subprocess.run(
        [
            sys.executable,
            "-B",
            "-m",
            "pytest",
            "-q",
            "--tb=no",
            "--no-summary",
            "--evolver-probes",
            mode,
            "test_example.py",
        ],
        check=False,
        cwd=root,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
    )


@pytest.fixture
def project(tmp_path):
    evidence = tmp_path / "evidence"
    evidence.mkdir()
    (evidence / "request.txt").write_text("Format labels. Preserve the separator when joining names.")
    (evidence / "change.diff").write_text("-    return separator\n+    return separator or 'x'\n")
    (tmp_path / "target.py").write_text("def join(separator): return separator\n")
    (tmp_path / "test_example.py").write_text(
        "from target import join\n"
        "def test_join_separator():\n"
        "    label = join(separator='old')\n"
        "    assert isinstance(label, str)\n"
        "    assert label != 'x'\n"
    )
    return tmp_path


def test_new_boundary_catches_a_change_invisible_to_the_original(project):
    baseline = run(project, "record")
    assert baseline.returncode == 0, baseline.stderr
    receipt = (project / "evidence/baseline.json").read_text()
    assert "old" not in receipt and "separator" not in receipt
    assert 1 <= len(json.loads(receipt)["passed"]) <= 12
    (project / "target.py").write_text("def join(separator): return separator or 'x'\n")
    result = run(project, "check")
    assert result.returncode == 1 and "1 failed" in result.stdout
    assert "Evolver probes passed" not in result.stdout
    (project / "target.py").write_text("def join(separator): return str(separator)\n")
    result = run(project, "check")
    assert result.returncode == 0 and "Evolver probes passed" in result.stdout


def test_rejects_missing_or_changed_plan(project):
    assert run(project, "check").returncode != 0
    assert run(project, "record").returncode == 0
    assert run(project, "record").returncode != 0
    for path in ["request.txt", "change.diff", "../test_example.py"]:
        source = project / "evidence" / path
        old = source.read_text()
        source.write_text(old + "\n")
        assert run(project, "check").returncode != 0
        source.write_text(old)


def test_ignored_or_unsupported_changes_cannot_pass(project):
    (project / "evidence/change.diff").write_text("+    obj.unrelated = True\n")
    assert run(project, "record").returncode != 0
    assert not (project / "evidence/baseline.json").exists()


def test_a_skip_or_broken_original_never_counts_as_a_pass(project):
    assert run(project, "record").returncode == 0
    for outcome in ["pytest.skip()", "return 'x'"]:
        (project / "target.py").write_text(
            "import pytest\ndef join(separator):\n    if separator == 'old': "
            + outcome
            + "\n    return separator\n"
        )
        result = run(project, "check")
        assert result.returncode == 1 and "Evolver probes passed" not in result.stdout


def test_record_keeps_only_pairs_that_pass_together(project):
    (project / "target.py").write_text("def join(separator): return separator or 'x'\n")
    assert run(project, "record").returncode == 1
    receipt = json.loads((project / "evidence/baseline.json").read_text())
    assert len(receipt["passed"]) == 1
    result = run(project, "check")
    assert result.returncode == 0 and "Evolver probes passed 1" in result.stdout
    receipt["passed"].append(receipt["passed"][0])
    (project / "evidence/baseline.json").write_text(json.dumps(receipt))
    assert run(project, "check").returncode != 0
