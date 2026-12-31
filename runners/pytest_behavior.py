# SPDX-License-Identifier: MIT
"""Opt-in pytest evidence for one parameterized family or an exact set of sibling checks."""

import ast
import hashlib
import inspect
import json
import math
import os
import re
import sys
import textwrap

import pytest

# Unsupported pytest items, unavailable source and non-literal values disable
# collection for this run. They must leave pytest's verdict untouched.
UNSUPPORTED = (
    AttributeError,
    LookupError,
    OSError,
    RuntimeError,
    SyntaxError,
    TypeError,
    ValueError,
    OverflowError,
)


def wire(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(text):
    return hashlib.sha256(text.encode("utf8")).hexdigest()


def typed(value, *, controls=False):
    """Refuse unknown objects, including objects with arbitrary repr implementations."""
    kind = type(value)
    if kind in (list, tuple):
        data = [typed(x, controls=controls) for x in value]
    elif kind is dict:
        data = [[typed(k, controls=controls), typed(v, controls=controls)] for k, v in value.items()]
    elif controls and kind is type and value in (bool, int, float, str, list, tuple, dict):
        data = value.__name__
    elif kind in (type(None), bool, int, str) or (kind is float and math.isfinite(value)):
        data = value
    else:
        raise ValueError("nonliteral parameter")
    return [kind.__name__, data]


def literal(value):
    typed(value)
    return repr(value)


def names(expr):
    return {n.id for n in ast.walk(expr) if isinstance(n, ast.Name)}


def check_predicate(expr, params):
    if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.And):
        # All terms must use the same operand convention. The failure must
        # later have exactly one observed pair, never picked by position.
        [op] = {check_predicate(x, params) for x in expr.values}
        return op
    if not isinstance(expr, ast.Compare) or len(expr.ops) != 1:
        raise ValueError("ambiguous assertion")
    op = {ast.Eq: "==", ast.In: "in", ast.NotIn: "not in"}[type(expr.ops[0])]
    if any(
        n is not expr and isinstance(n, ast.Compare) and any(type(a) == type(expr.ops[0]) for a in n.ops)
        for n in ast.walk(expr)
    ):
        raise ValueError("ambiguous nested comparison")
    expected, actual = expr.comparators[0], expr.left
    if op != "==":
        expected, actual = actual, expected
    if not expected_side(expected, params) or expected_side(actual, params):
        raise ValueError("unverified operand roles")
    return op


def infer(items, axis, oracle):
    """Infer one parameter from input structure alone, independent of failures."""
    cases = [item.callspec.params for item in items]
    keys = set(cases[0])
    if any(set(case) != keys for case in cases):
        raise ValueError("mixed parameter sets")
    labeled = {k for k in keys if re.search(r"(^|_)(?:expect(?:ed)?|want(?:ed)?|oracle)(_|$)", k)}
    if oracle is None and labeled:
        [oracle] = labeled
    if (oracle and oracle not in keys) or labeled - {oracle}:
        raise ValueError("unbound oracle")
    choices = []
    for name in keys - {oracle}:
        if axis and axis != name:
            continue
        pairs = {
            (wire(typed(p[name])), wire([[k, typed(p[k])] for k in sorted(keys - {name, oracle})]))
            for p in cases
        }
        if len(pairs) == len(items) and len({c for a, c in pairs}) < len(pairs):
            choices.append(name)
    [chosen] = choices
    return chosen, oracle


def checked_source(item, params, *, controls=False):
    source = ast.parse(textwrap.dedent(inspect.getsource(item.obj))).body[0]
    if not isinstance(source, ast.FunctionDef):
        raise TypeError("unsupported test")
    source.decorator_list = [
        d
        for d in source.decorator_list
        if not (
            isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr == "parametrize"
        )
    ]
    checks = [stmt.test for stmt in source.body if isinstance(stmt, ast.Assert)]
    if controls:
        # An unconditional state guard may precede a comparison. A failure in
        # the guard itself cannot produce a value pair in diagnostic().
        checks = [
            expr
            for expr in checks
            if not (
                isinstance(expr, ast.UnaryOp)
                and isinstance(expr.op, ast.Not)
                and isinstance(expr.operand, ast.Attribute)
                and isinstance(expr.operand.value, ast.Name)
            )
        ]
    if not checks or any(
        isinstance(x, (ast.If, ast.Return, ast.Try, ast.Match, ast.For, ast.While)) for x in source.body
    ):
        raise ValueError("no unconditional test")
    for expr in checks:
        check_predicate(expr, params)
    return source


def identity(item, axis, oracle):
    params = item.callspec.params
    source = checked_source(item, params)
    calls = [n for n in ast.walk(source) if isinstance(n, ast.Call)]
    if not any(axis in names(n) for n in calls) or (oracle and any(oracle in names(n) for n in calls)):
        raise ValueError("axis must be an exercised input")
    contract = [
        item.path.relative_to(item.config.rootpath).as_posix(),
        item.obj.__qualname__,
        ast.dump(source),
        axis,
        oracle,
        sorted(params),
    ]
    input_key = digest(wire([axis, typed(params[axis])]))
    ctx = digest(wire([[k, typed(v)] for k, v in sorted(params.items()) if k not in (axis, oracle)]))
    truth = digest(wire(typed(params[oracle]))) if oracle else None
    words = " ".join([item.originalname.removeprefix("test_"), *sorted(params)]).replace("_", " ")
    if len(set(words.split())) < 4:
        labels = set()
        for call in calls:
            if axis not in names(call):
                continue
            if isinstance(call.func, ast.Attribute):
                labels.add(call.func.attr)
            if isinstance(call.func, ast.Name):
                labels.add(call.func.id)
            labels.update(k.arg for k in call.keywords if k.arg and axis in names(k.value))
        words += " " + " ".join(sorted(labels)).replace("_", " ")
    return digest(wire(contract)), input_key, ctx, truth, words


def parameters(item):
    return item.callspec.params if hasattr(item, "callspec") else {}


def control_keys(item):
    if (
        type(item) is not pytest.Function
        or item.obj.__code__.co_filename != str(item.path)
        or item.originalname != item.obj.__name__
        or item.get_closest_marker("xfail") is not None
    ):
        raise ValueError("unsupported test collector")
    params = parameters(item)
    checked_source(item, params, controls=True)
    return digest(wire([item.nodeid, [[k, typed(v, controls=True)] for k, v in sorted(params.items())]]))


def control_inputs(items):
    [path] = {item.path for item in items}
    keys = {item.nodeid: control_keys(item) for item in items}
    if len(keys) != len(items):
        raise ValueError("duplicate control")
    # A changed expectation, shared helper, input or selector invalidates the entire comparison.
    family = digest(
        wire(["pytest-controls-v1", hashlib.sha256(path.read_bytes()).hexdigest(), list(keys.values())])
    )
    return {
        item.nodeid: (
            family,
            keys[item.nodeid],
            family,
            None,
            item.originalname.removeprefix("test_").replace("_", " "),
        )
        for item in items
    }


def expected_side(node, params):
    # Only names supplied by pytest or literal expressions can be the oracle.
    if not names(node) <= set(params):
        return False
    return all(
        isinstance(c.func, ast.Attribute) and names(c.func.value)
        for c in ast.walk(node)
        if isinstance(c, ast.Call)
    )


def operation_words(tree, expr):
    """Trace only plain calls feeding the failing operand, never sibling assertions or literals."""
    [body] = [
        node.body
        for node in ast.walk(tree)
        if isinstance(node, ast.FunctionDef)
        and any(isinstance(stmt, ast.Assert) and stmt.test is expr for stmt in node.body)
    ]
    [at] = [i for i, stmt in enumerate(body) if isinstance(stmt, ast.Assert) and stmt.test is expr]
    if not isinstance(expr, ast.Compare):
        return []
    actual = expr.left if isinstance(expr.ops[0], ast.Eq) else expr.comparators[0]
    words, wanted = set(), set()

    def inspect_value(node):
        if isinstance(node, ast.Name):
            wanted.add(node.id)
        if isinstance(node, ast.Call):
            if isinstance(node.func, ast.Attribute):
                words.add(node.func.attr)
            elif isinstance(node.func, ast.Name):
                words.add(node.func.id)
            words.update(kw.arg for kw in node.keywords if kw.arg)
        if isinstance(node, (ast.Attribute, ast.Call, ast.List, ast.Tuple, ast.keyword, ast.Starred)):
            for child in ast.iter_child_nodes(node):
                inspect_value(child)

    inspect_value(actual)
    for stmt in reversed(body[:at]):
        if any(isinstance(n, ast.NamedExpr) for n in ast.walk(stmt)):
            break
        if isinstance(stmt, ast.Assert):
            continue
        if not (
            isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)
        ):
            break
        key = stmt.targets[0].id
        if key in wanted:
            wanted.remove(key)
            inspect_value(stmt.value)
    return sorted(words)


def diagnostic(item, error, comparisons, subject, *, controls=False):
    frame = error.traceback[-1].frame.raw
    line = error.traceback[-1].lineno + 1
    if error.type is not AssertionError or frame.f_code is not item.obj.__code__:
        raise ValueError("not a direct failed assertion")
    tree = ast.parse(item.path.read_text(encoding="utf8"))
    [expr] = [
        n.test for n in ast.walk(tree) if isinstance(n, ast.Assert) and n.lineno <= line <= n.end_lineno
    ]
    intended = check_predicate(expr, parameters(item))
    if controls:
        subject = " ".join([subject, *operation_words(tree, expr)]).replace("_", " ")
    pairs = [
        row for current, at, row in comparisons if current is frame and at == line and row[0] == intended
    ]
    # Pytest can also request display for preceding successful terms in an
    # AND chain. Check equality only on bounded built-in literal types.
    if isinstance(expr, ast.BoolOp) and intended == "==":
        for _, left, right in pairs:
            typed(left)
            typed(right)
        pairs = [p for p in pairs if p[1] != p[2]]
    if len(pairs) != 1:
        raise ValueError("ambiguous comparison")
    [pair] = pairs
    op, left, right = pair
    if op in ("in", "not in"):
        want, got = ("contains " if op == "in" else "excludes ") + literal(left), literal(right)
    elif op == "==":
        want, got = literal(right), literal(left)
    else:
        raise ValueError("unsupported comparator")
    raw = "AssertionError: EV1 " + wire(["pytest", subject, want, got])

    def fingerprint(value):
        # The same mismatch at a later assertion may be a regression from the first edit.
        return digest(wire(["pytest-control-v1", item.nodeid, line, value]) if controls else value)

    compact = "AssertionError: EV1# " + wire(["pytest", subject, fingerprint(want), fingerprint(got)])
    if (
        want == got
        or len(compact.encode("utf-16-le")) > 800
        or len(raw.encode()) > 2048
        or re.search(
            r"(?i)redacted|\*{3}|0x[0-9a-f]{6,}|[a-z]:[\\/]|/(?:users|home|tmp)/|"
            r"password|bearer |api[_-]?key|token|secret|[\x00-\x1f\u2028\u2029]",
            raw,
        )
    ):
        raise ValueError("unsafe or oversized observation")
    return digest(compact), compact


class Collector:
    def __init__(self, axis, oracle):
        self.axis, self.oracle = axis, oracle
        self.data = {}
        self.phases = {}
        self.active = None
        self.failed = False
        self.count = 0
        self.comparisons = []
        self.inputs = {}
        self.controls = os.environ.get("EVOLVER_PYTEST_CONTROLS") == "1"

    def pytest_collection_finish(self, session):
        self.count = len(session.items)
        self.failed |= not 2 <= self.count <= 12
        if self.failed:
            return
        try:
            if self.controls:
                if self.axis or self.oracle or session.config.getoption("assertmode") != "rewrite":
                    raise ValueError("conflicting collection settings")
                self.inputs = control_inputs(session.items)
            else:
                self.axis, self.oracle = infer(session.items, self.axis, self.oracle)
                self.inputs = {item.nodeid: identity(item, self.axis, self.oracle) for item in session.items}
        except UNSUPPORTED:
            self.failed = True

    def pytest_runtest_logreport(self, report):
        if self.failed:
            return
        self.phases.setdefault(report.nodeid, []).append(report.when)
        if report.skipped or hasattr(report, "wasxfail") or (report.when != "call" and not report.passed):
            self.failed = True
        # Hooks can change the reported outcome after the assertion was captured.
        if (
            self.controls
            and report.when == "call"
            and report.nodeid in self.data
            and report.failed != bool(self.data[report.nodeid][-2])
        ):
            self.failed = True

    def pytest_runtest_call(self, item):
        if not self.failed:
            try:
                if any(
                    typed(item.funcargs[k], controls=self.controls) != typed(v, controls=self.controls)
                    for k, v in parameters(item).items()
                ):
                    raise ValueError("transformed input")
                self.active = item
            except UNSUPPORTED:
                self.failed = True

    def pytest_assertrepr_compare(self, op, left, right):
        if self.active is None:
            return
        frame = sys._getframe(1)
        while frame and frame.f_code is not self.active.obj.__code__:
            frame = frame.f_back
        if frame:
            self.comparisons.append((frame, frame.f_lineno, (op, left, right)))

    def pytest_runtest_makereport(self, item, call):
        if self.failed or call.when != "call":
            return
        try:
            saved = self.inputs[item.nodeid]
            if self.controls and saved[1] != control_keys(item):
                raise ValueError("control changed during execution")
            if not self.controls and saved != identity(item, self.axis, self.oracle):
                raise ValueError("inputs changed during execution")
            *key, subject = saved
            fault, compact = (
                diagnostic(item, call.excinfo, self.comparisons, subject, controls=self.controls)
                if call.excinfo
                else (None, None)
            )
            self.data[item.nodeid] = (*key, fault, compact)
        except UNSUPPORTED:
            self.failed = True
        finally:
            self.active = None
            self.comparisons.clear()

    def render(self, exit_code):
        if (
            self.failed
            or exit_code not in (0, 1)
            or len(self.data) != self.count
            or set(self.phases) != set(self.data)
            or any(p != ["setup", "call", "teardown"] for p in self.phases.values())
        ):
            return None
        families, seen, verdicts, truths, rows = set(), set(), set(), set(), []
        focus, header = None, ""
        for family, axis, ctx, truth, fault, compact in self.data.values():
            if (axis, ctx) in seen:
                return None
            families.add(family)
            seen.add((axis, ctx))
            if truth is not None:
                truths.add((axis, ctx, truth))
            verdicts.add(fault is None)
            rows.append((axis, ctx, fault))
            if fault and not focus:
                focus, header = fault, compact + "\n"
        if len(families) != 1 or len({a for a, c in seen}) < 2 or bool(exit_code) != bool(focus):
            return None
        if self.controls and sum(f is not None for _, _, f in rows) > 1:
            return None
        if True not in verdicts or (
            focus and not any(c == cc and f and not ff for _, c, f in rows for _, cc, ff in rows)
        ):
            return None
        family = families.pop()
        if truths:
            # Bind the whole expected curve for this context only. A new
            # context cannot invalidate old points, but a changed control does.
            contexts = {
                ctx: digest(wire([ctx, sorted((a, t) for a, c, t in truths if c == ctx)])) for _, ctx in seen
            }
            rows = [(a, contexts[c], f) for a, c, f in rows]
        marker = "EVC1 " + wire([family, focus, sorted(rows)])
        if len(marker.encode("utf8")) > 4096:
            return None
        return header + marker

    @pytest.hookimpl(hookwrapper=True, tryfirst=True)
    def pytest_sessionfinish(self, session, exitstatus):
        yield
        if self.controls and not self.failed:
            try:
                if list(self.inputs) != list(self.data) or self.inputs != control_inputs(session.items):
                    return
            except UNSUPPORTED:
                return
        reporter = session.config.pluginmanager.get_plugin("terminalreporter")
        report = self.render(session.exitstatus)
        if reporter is not None and report:
            for line in report.splitlines():
                reporter.write_line(line)


def pytest_configure(config):
    if not config.pluginmanager.hasplugin("evolver-behavior"):
        collector = Collector(
            os.environ.get("EVOLVER_PYTEST_AXIS") or None, os.environ.get("EVOLVER_PYTEST_ORACLE") or None
        )
        config.pluginmanager.register(collector, "evolver-behavior")
