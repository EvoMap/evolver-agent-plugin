# SPDX-License-Identifier: MIT
"""Exercise the plugin on a real, independently launched pytest."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parents[1] / "runners"
TEST = """import pytest
from formatter import render

@pytest.mark.parametrize("text", {texts})
@pytest.mark.parametrize("compact", [True, False])
def test_compact_formatter_preserves_internal_spaces(text, compact):
    assert render(text, compact) == (text.strip() if compact else text)
"""


def capture(source, rule, axis=None, plugin=True, *, controls="", oracle="", selectors=()):
    with tempfile.TemporaryDirectory() as temp:
        w = Path(temp)
        (w / "formatter.py").write_text("def render(text, compact):\n    return " + rule + "\n")
        (w / "test_formatter.py").write_text(source)
        env = dict(
            os.environ,
            PYTEST_DISABLE_PLUGIN_AUTOLOAD="1",
            PYTEST_PLUGINS="pytest_behavior" if plugin else "",
            PYTHONPATH=os.pathsep.join([temp, str(HERE)]),
            PYTHONHASHSEED="1",
            EVOLVER_PYTEST_AXIS=axis or "",
            EVOLVER_PYTEST_ORACLE=oracle,
            EVOLVER_PYTEST_CONTROLS=controls,
            PYTEST_ADDOPTS="",
        )
        return subprocess.run(
            [
                sys.executable,
                "-B",
                "-X",
                "utf8",
                "-m",
                "pytest",
                "-qq",
                "--tb",
                "no",
                "--no-summary",
                *(selectors or ["test_formatter.py"]),
            ],
            cwd=w,
            check=False,  # Include the failed test run in the comparison.
            env=env,
            encoding="utf8",
            capture_output=True,
            timeout=30,
        )


def test_native():
    good = "text.strip() if compact else text"
    source = TEST.format(texts=[" a b ", " c d "])
    for rule, name, code in [("text", "red", 1), (good, "green", 0)]:
        r = capture(source, rule, "compact")
        assert r.returncode == code, r.stderr
        assert r.stdout.count("EVC1 ") == 1 and r.stdout.count("AssertionError: EV1# ") == code, r.stdout[
            :200
        ]
        baseline = capture(source, rule, plugin=False)
        assert baseline.returncode == r.returncode
        assert r.stdout.startswith(baseline.stdout.rstrip())
        assert "' a b '" not in r.stdout
    ambiguous = capture(source, "text")
    assert ambiguous.returncode == 1 and "EVC1 " not in ambiguous.stdout


def test_infer():
    source = """import pytest
from formatter import render
@pytest.mark.parametrize("compact,expected", [(True,"a b"), (False," a b ")])
def test_compact_formatter_preserves_internal_spaces(compact,expected):
    assert render(" a b ", compact) == expected
"""
    for rule, code in [("text", 1), ("text.strip() if compact else text", 0)]:
        r = capture(source, rule)
        assert r.returncode == code and r.stdout.count("EVC1 ") == 1, r.stdout[:280]
        marker = json.loads(r.stdout.split("EVC1 ")[1].splitlines()[0])
        assert len({row[1] for row in marker[2]}) == 1


def test_rejects_incomplete_or_ambiguous_observations():
    source = TEST.format(texts=[" a b "])
    for variant in (
        source.replace("    assert", "    if not compact: pytest.skip()\n    assert"),
        source.replace("    assert", "    if not compact: pytest.xfail()\n    assert"),
        source.replace("    assert", "    assert 1 == 1\n    assert"),
        source.replace("[True, False]", "[True, True, False]"),
        source.replace("[True, False]", "[True, object()]"),
        source.replace("    assert", "    if compact: raise ValueError()\n    assert"),
        TEST.format(texts=[f"  {i}  " for i in range(7)]),
    ):
        result = capture(variant, "text", "compact")
        assert result.returncode == 1
        assert "EVC1 " not in result.stdout


def test_oracle_bound_to_context():
    body = """import pytest
from formatter import render
@pytest.mark.parametrize("compact,text,expected", {rows})
def test_compact_formatter_preserves_internal_spaces(compact,text,expected):
    assert render(text, compact) == expected
"""
    old = [
        (True, " a b ", "a b"),
        (False, " a b ", " a b "),
        (True, " c d ", "c d"),
        (False, " c d ", " c d "),
    ]
    extended = [(True, " e f ", "e f"), (False, " e f ", " e f ")] + old
    altered = extended[:-1] + [(False, " c d ", "changed control")]

    def observe(rows):
        r = capture(body.format(rows=rows), "text", "compact")
        assert r.returncode == 1 and r.stdout.count("EVC1 ") == 1, r.stdout[:150]
        return json.loads(r.stdout.split("EVC1 ")[1].splitlines()[0])

    before, after, changed = map(observe, (old, extended, altered))
    assert before[0] == after[0] == changed[0]
    assert before[1] != after[1] and all(row in after[2] for row in before[2])
    assert sum(row not in changed[2] for row in after[2]) == 2
    stable = {(a, c) for a, c, f in after[2]}
    assert len(stable - {(a, c) for a, c, f in changed[2]}) == 2


SIBLINGS = """import pytest
from formatter import render

def test_compact_format_trims_padding():
    assert render(" a b ", True) == "a b"

@pytest.mark.parametrize("options,expected", [({"type": str}, " a b "), ({"type": bool}, "on")])
def test_plain_format_preserves_padding(options, expected):
    assert render(" a b ", False) == expected
"""


def test_sibling_controls_bind_the_selected_cases_across_bad_and_corrective_edits():
    first = "test_formatter.py::test_compact_format_trims_padding"
    second = "test_formatter.py::test_plain_format_preserves_padding[options0- a b ]"

    def run(rule, code):
        result = capture(SIBLINGS, rule, controls="1", selectors=(first, second))
        assert result.returncode == code, result.stdout + result.stderr
        assert result.stdout.count("EVC1 ") == 1 and result.stdout.count("EV1# ") == code, result.stdout
        assert " a b " not in result.stdout
        return json.loads(result.stdout.split("EVC1 ")[1].splitlines()[0])

    before = run("text", 1)
    wrong = run("text.strip()", 1)
    corrected = run("text.strip() if compact else text", 0)
    assert before[0] == wrong[0] == corrected[0]
    assert before[1] != wrong[1] and corrected[1] is None
    assert len({c for a, c, f in before[2]}) == 1
    assert len({a for a, c, f in before[2]}) == 2
    assert [[a, c, None] for a, c, f in before[2]] == [[a, c, None] for a, c, f in wrong[2]] == corrected[2]
    assert [a for a, c, f in before[2] if f] == [a for a, c, f in wrong[2] if not f]


PLAIN = """import pytest
from formatter import render

def test_short_preview():
    unrelated = dict(experimental_mode=False)
    item = dict(text="  private  ", compact=True)
    result = render(**item)
    assert result == "private"

def test_extended_preview():
    assert render(" a b ", False) == " a b "
"""


def test_sibling_diagnostic_names_only_the_observed_operation_and_inputs():
    r = capture(PLAIN, "text", controls="1")
    assert r.returncode == 1 and "EVC1 " in r.stdout
    subject = json.loads(r.stdout.split("EV1# ")[1].splitlines()[0])[1]
    assert {"short", "preview", "render", "text", "compact"} <= set(subject.split())
    assert "experimental" not in subject and "private" not in r.stdout


def test_duplicate_mismatches_at_different_assertions_are_distinct():
    source = """from formatter import render

def test_optional_tag_expected_text():
    assert render("one", True) == "ok"
    assert render("two", False) == "ok"

def test_default_label_is_visible():
    assert render("other", False) == "ok"
"""

    def observation(key):
        r = capture(source, f"'bad' if text=={key!r} else 'ok'", controls="1")
        assert r.returncode == 1 and "EVC1 " in r.stdout
        return json.loads(r.stdout.split("EVC1 ")[1].splitlines()[0])

    first, second = observation("one"), observation("two")
    assert first[0] == second[0] and first[1] != second[1]


def test_passing_truth_guard_can_never_supply_an_assertion_pair():
    passed = PLAIN.replace(
        "    result = render(**item)",
        """    from types import SimpleNamespace
    result = SimpleNamespace(failed=False, output=render(**item))
    assert not result.failed""",
    ).replace("assert result ==", "assert result.output ==")
    assert "EVC1 " in capture(passed, "text", controls="1").stdout
    failure = capture(passed.replace("failed=False", "failed=True"), "text", controls="1")
    assert failure.returncode == 1 and "EVC1 " not in failure.stdout


def test_sibling_family_binds_expectations_and_execution_order():
    first = "test_formatter.py::test_short_preview"
    second = "test_formatter.py::test_extended_preview"

    def family(source, selectors):
        r = capture(source, "text", controls="1", selectors=selectors)
        assert r.returncode == 1 and r.stdout.count("EVC1 ") == 1
        return json.loads(r.stdout.split("EVC1 ")[1].splitlines()[0])[0]

    original = family(PLAIN, (first, second))
    assert original != family(PLAIN.replace('== "private"', '== "changed"'), (first, second))
    assert original != family(PLAIN, (second, first))


def test_sibling_untrusted_controls_cannot_emit_evidence():
    for source, options in (
        (PLAIN, {"controls": ""}),
        (PLAIN, {"controls": "true"}),
        (PLAIN, {"axis": "compact"}),
        (PLAIN, {"oracle": "expected"}),
        (PLAIN, {"selectors": ("--assert=plain", "test_formatter.py")}),
        (PLAIN.replace("def test_extended", "@pytest.mark.skip\ndef test_extended"), {}),
        (PLAIN.replace("def test_extended", "@pytest.mark.xfail(strict=True)\ndef test_extended"), {}),
        (
            PLAIN.replace(
                "def test_extended", "@pytest.mark.parametrize('arg', [object()])\ndef test_extended"
            ).replace("extended_preview():", "extended_preview(arg):"),
            {},
        ),
        (PLAIN + "\n@pytest.fixture(autouse=True)\ndef broken(): raise RuntimeError()\n", {}),
        (
            PLAIN.replace(
                "    unrelated",
                '    from pathlib import Path\n    with Path(__file__).open("a") as f: f.write("# changed")\n    unrelated',
            ),
            {},
        ),
        (PLAIN.replace('"  private  "', '"password=hidden"'), {}),
        (PLAIN.replace('result == "private"', '"private" == result'), {}),
        (
            PLAIN.replace(
                'assert result == "private"',
                'raise ValueError("before assertion")\n    assert result == "private"',
            ),
            {},
        ),
        (PLAIN, {"selectors": ("test_formatter.py::test_short_preview",)}),
    ):
        result = capture(source, "text", **{"controls": "1", **options})
        assert result.returncode == 1
        assert "EVC1 " not in result.stdout and "EV1# " not in result.stdout, result.stdout
