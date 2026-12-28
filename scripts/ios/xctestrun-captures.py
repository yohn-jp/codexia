#!/usr/bin/env python3
"""Limits what Xcode captures in a built test run: xctestrun-captures.py <xctestrun> keep|discard-on-success.

No screen video is recorded in either case; its load stalls the hosted runner.
"""
import plistlib
import sys

path, attachments = sys.argv[1:]
if attachments not in ("keep", "discard-on-success"):
    raise SystemExit(f"unknown attachment policy: {attachments}")


def configure(node):
    if isinstance(node, dict):
        if "TestBundlePath" in node:
            node["PreferredScreenCaptureFormat"] = "screenshots"
            if attachments == "discard-on-success":
                node["SystemAttachmentLifetime"] = node["UserAttachmentLifetime"] = "deleteOnSuccess"
        node = list(node.values())
    if isinstance(node, list):
        for value in node:
            configure(value)


with open(path, "rb") as file:
    description = plistlib.load(file)
configure(description)
with open(path, "wb") as file:
    plistlib.dump(description, file)
