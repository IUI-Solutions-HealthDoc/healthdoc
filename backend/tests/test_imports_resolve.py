"""Every `from app.x import y` must name something that exists.

An import inside a function runs only when that function does, so a wrong one
passes start-up, lint and every test that does not take that path. The printable
lab report imported a module that never existed and answered 500 to everyone from
18 to 23 Dec 2026.
"""
import ast
import importlib
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "app"


def _app_imports():
    for path in sorted(APP.rglob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and not node.level and (node.module or "").startswith("app"):
                for alias in node.names:
                    yield f"{path.relative_to(APP.parent)}:{node.lineno}", node.module, alias.name


def _resolves(module: str, name: str) -> bool:
    try:
        if name == "*" or hasattr(importlib.import_module(module), name):
            return True
        importlib.import_module(f"{module}.{name}")
    except ModuleNotFoundError as exc:
        if (exc.name or "").startswith("app"):
            return False
        raise
    return True


def test_every_app_import_resolves():
    imports = list(_app_imports())
    assert len(imports) > 1000, "the scan found too few imports to mean anything"
    broken = [f"{where}: from {module} import {name}" for where, module, name in imports if not _resolves(module, name)]
    assert broken == []
