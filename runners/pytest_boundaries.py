# SPDX-License-Identifier: MIT
"""Opt-in differential checks over existing trusted pytest tests."""

import ast
import copy
import hashlib
import inspect
import json
import os
import re
import types
from pathlib import Path

import pytest

LIMIT = 12


def pytest_addoption(parser):
    parser.addoption("--evolver-probes", choices=("record", "check"), help="Run supplemental boundaries only")


def pytest_configure(config):
    if mode := config.getoption("--evolver-probes"):
        if not os.environ.get("EVOLVER_PROBE_DIR") or config.getoption("numprocesses", 0):
            raise pytest.UsageError("Set EVOLVER_PROBE_DIR and run probes in one process")
        config.pluginmanager.register(Probes(Path(os.environ["EVOLVER_PROBE_DIR"]), mode))


def read(path, limit):
    try:
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
        if len(data) <= limit:
            return data.decode("utf-8-sig")
    except (OSError, UnicodeError):
        pass
    raise pytest.UsageError("Missing, oversized or unreadable probe input")


def digest(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def words(text):
    tokens = re.findall(r"[a-zA-Z]{3,}", re.sub(r"([a-z])([A-Z])", r"\1 \2", text).lower())
    return {t.removesuffix("s") if len(t) > 4 else t for t in tokens} - {
        "and",
        "the",
        "for",
        "from",
        "with",
        "test",
        "true",
        "false",
        "none",
        "not",
        "self",
        "return",
    }


def boundaries(value):
    if type(value) is bool:
        return [not value]
    if type(value) is int and abs(value) <= 256:
        return [0, 1] if value not in (0, 1) else [1 - value]
    if type(value) is str and len(value) <= 64 and not re.search(r"[/\\:@\x00]", value):
        return [s for s in ("", " ") if s != value]
    return []


def candidates(items, request, changes):
    sources = {}
    for item in items:
        if not isinstance(item, pytest.Function) or item.cls or hasattr(item, "callspec"):
            continue
        func = item.obj
        if not inspect.isfunction(func) or func.__closure__ or func.__qualname__ != item.name:
            continue
        if item.path not in sources:
            text = read(item.path, 2**21)
            sources[item.path] = (
                digest(text),
                {n.lineno: n for n in ast.parse(text).body if isinstance(n, ast.FunctionDef)},
            )
        file_id, functions = sources[item.path]
        node = functions.get(func.__code__.co_firstlineno)
        if (
            not node
            or node.decorator_list
            or node.args.defaults
            or node.args.kwonlyargs
            or node.args.vararg
            or node.args.kwarg
        ):
            continue
        if not any(isinstance(stmt, ast.Assert) for stmt in node.body):
            continue
        # Keep assertions intact and avoid touching error expectations or paths.
        excluded = {id(n) for a in ast.walk(node) if isinstance(a, ast.Assert) for n in ast.walk(a)}
        family = words(item.name)
        for kw in ast.walk(node):
            if (
                not isinstance(kw, ast.keyword)
                or not kw.arg
                or id(kw) in excluded
                or not isinstance(kw.value, ast.Constant)
            ):
                continue
            key = words(kw.arg)
            if not key or key & {
                "expected",
                "match",
                "exception",
                "path",
                "file",
                "url",
                "port",
                "host",
                "secret",
                "token",
                "password",
            }:
                continue
            context = family | key
            if not (key & changes and context & request):
                continue
            score = len(context & request) + len(context & changes) + len(key & request)
            for replacement in boundaries(kw.value.value):
                ref = digest(file_id, item.nodeid, kw.lineno, kw.col_offset, replacement)
                yield score, ref, item, node, kw, replacement


def variant(ref, item, node, kw, replacement):
    # Compile just the function body from the test. Never evaluate source from a prompt or diff.
    cloned = copy.deepcopy(node, {id(kw.value): ast.copy_location(ast.Constant(replacement), kw.value)})
    module = compile(
        ast.Module([cloned], type_ignores=[]), str(item.path), "exec", dont_inherit=True, optimize=0
    )
    code = next(c for c in module.co_consts if isinstance(c, types.CodeType) and c.co_name == node.name)
    func = types.FunctionType(code, item.obj.__globals__)
    return pytest.Function.from_parent(item.parent, name=item.name + "__probe_" + ref[:12], callobj=func)


class Probes:
    def __init__(self, directory, mode):
        self.path = directory / "baseline.json"
        self.record = mode == "record"
        self.request = read(directory / "request.txt", 64 * 1024)
        self.diff = read(directory / "change.diff", 512 * 1024)
        self.selected = {}
        self.phases = {}

    @pytest.hookimpl(trylast=True)
    def pytest_collection_modifyitems(self, items):
        changed = "\n".join(
            line[1:]
            for line in self.diff.splitlines()
            if line.startswith(("+", "-")) and not line.startswith(("+++", "---"))
        )
        ranked = sorted(candidates(items, words(self.request), words(changed)), key=lambda c: (-c[0], c[1]))
        # Cover different original tests before spending the remaining budget on more variants.
        first = {}
        for case in ranked:
            first.setdefault(case[2].nodeid, case[1])
        leading = set(first.values())
        cases = sorted(ranked, key=lambda c: c[1] not in leading)[:LIMIT]
        refs = [case[1] for case in cases]
        self.plan = digest("pytest-boundaries-1", self.request, self.diff, refs)
        if not refs or len(set(refs)) != len(refs):
            raise pytest.UsageError("No unique applicable probes")
        if self.record:
            if self.path.exists():
                raise pytest.UsageError("Use a fresh probe directory")
            passed = refs
        else:
            try:
                prior = json.loads(read(self.path, 4096))
                passed = prior["passed"]
                if (
                    prior["plan"] != self.plan
                    or not isinstance(passed, list)
                    or not passed
                    or passed != [ref for ref in refs if ref in passed]
                ):
                    raise ValueError
            except (KeyError, TypeError, ValueError):
                raise pytest.UsageError("Missing or inconsistent probe baseline") from None
        items.clear()
        for _, ref, item, node, kw, value in cases:
            if ref not in passed:
                continue
            probe = variant(ref, item, node, kw, value)
            if item not in items:
                items.append(item)
            items.append(probe)
            self.selected[ref] = (item.nodeid, probe.nodeid)

    def pytest_runtest_logreport(self, report):
        phases = self.phases.setdefault(report.nodeid, [])
        phases.append(report.when if report.passed and not hasattr(report, "wasxfail") else "failed")

    @pytest.hookimpl(hookwrapper=True, tryfirst=True)
    def pytest_sessionfinish(self, session, exitstatus):
        yield
        if not self.selected or session.exitstatus not in (0, 1):
            return
        passed = [
            ref
            for ref, pair in self.selected.items()
            if all(self.phases.get(name) == ["setup", "call", "teardown"] for name in pair)
        ]
        if self.record:
            with self.path.open("x", encoding="utf8") as out:
                json.dump({"plan": self.plan, "passed": passed}, out)
            print(f"\nEvolver probes recorded {len(passed)}")
        if len(passed) != len(self.selected):
            session.exitstatus = pytest.ExitCode.TESTS_FAILED
        elif not self.record and session.exitstatus == 0:
            print(f"\nEvolver probes passed {len(passed)}")
