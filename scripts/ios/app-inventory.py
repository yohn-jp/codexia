"""Validate a selection before macOS allocation and compare XCTest results by name."""
import json
import re
import sys
from collections import Counter
from pathlib import Path

source = Path("ios/CodexiaApp/UITests/AuthoringFlowUITests.swift")
names = set(re.findall(r"^\s*func\s+(test\w+)\s*\(", source.read_text(), re.M))
mode, only = sys.argv[1:]
if mode != "screenshot":
    names.remove("testAppScreenshots")
if only and only not in names:
    raise SystemExit(f"Unknown UI test for {mode}: {only!r}")
if mode == "validate":
    sys.exit(0)


def cases(nodes):
    for node in nodes:
        if node["nodeType"] == "Test Case":
            name = node["name"].removesuffix("()")
            print(name, node.get("duration"), node["result"])
            if node["result"] != "Passed":
                raise SystemExit(f"{name} did not pass")
            yield name
        yield from cases(node.get("children", []))


expected = Counter([only] if only else names)
actual = Counter(cases(json.load(sys.stdin)["testNodes"]))
if expected != actual:
    raise SystemExit(f"missing={expected - actual}, unexpected={actual - expected}")
