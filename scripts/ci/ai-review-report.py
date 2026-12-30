#!/usr/bin/env python3
"""Transport the upstream CE report to a SHA-bound GitHub COMMENT review."""

import json
import re
import stat
import subprocess
import sys
from pathlib import Path

MAX_REPORT = 2 * 1024 * 1024
MAX_BODY = 60000


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def read_json(path, limit=MAX_REPORT):
    path = Path(path)
    require(path.resolve(strict=True) == path.absolute(), "unexpected report path")
    info = path.stat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit, "invalid report file")
    return json.loads(path.read_text(encoding="utf-8"))


def git(repo, *args):
    return subprocess.check_output(
        ["git", "-C", str(repo), *args], stderr=subprocess.DEVNULL
    )


def ref(repo, value):
    require(isinstance(value, str) and
            re.fullmatch(r"(?:[0-9a-f]{40}|(?:refs/remotes/)?origin/review-head|review-head|refs/heads/review-head)", value),
            "unexpected review ref")
    return git(repo, "rev-parse", "--verify", value + "^{commit}").decode().strip()


def validate(run, stdout, repo, base, head, merge_base):
    report = read_json(run / "review.json")
    metadata = read_json(run / "metadata.json")
    finish = read_json(run / "finish-input.json")
    validator = read_json(run / "validator-outcome.json")
    require(report == read_json(stdout), "CLI and CE reports differ")
    require(report["status"] == "complete" and report["coverage"]["depth"] == "full",
            "incomplete CE review")
    require(metadata["cost"]["status"] == "complete", "incomplete CE stage log")
    stages = {s["stage"] for s in metadata["cost"]["stages"] if s.get("ended_at")}
    require({"scope", "select", "dispatch", "merge", "report"} <= stages,
            "required CE stage missing")
    require(validator["outcome"] in ("verdicts", "empty-batch"),
            "validator did not complete")
    if validator["outcome"] == "verdicts":
        require("validate" in stages, "validator stage missing")
        read_json(run / "validator-verdicts.json")
    require(report["run_id"] == metadata["run_id"] == finish["run_id"] == run.name,
            "CE run identity mismatch")
    scope = finish["scope"]
    require(scope["mode"] == "branch-remote" and scope["tree_is_reviewed_head"] is False,
            "unexpected CE scope")
    require(scope["diff_a"] == merge_base and ref(repo, scope["diff_b"]) == head,
            "wrong CE diff endpoints")
    require(scope["head_sha"] == metadata["head_sha"] == report["scope"]["head_sha"] == base,
            "trusted checkout changed")
    require(finish["mode"]["agent"] is True and finish["mode"]["apply_local"] is False
            and finish["mode"]["depth"] == "full",
            "review-only mode required")
    require(finish["collection"]["failed_reviewers"] == [] and
            finish["collection"]["bound_exceeded"] == [], "reviewer did not complete")
    require(finish["peer"]["target"] is None and
            finish["peer"]["outcome"] != "folded", "external model selected")
    require(isinstance(report["findings"], list), "invalid CE findings")
    require(isinstance(report["reviewers"], list) and "correctness" in report["reviewers"],
            "correctness review missing")
    return report


def quote(value):
    require(isinstance(value, str), "invalid report text")
    # Render as literal text, not GitHub commands, mentions, links or HTML.
    text = "".join(c if c in "\n\t" or c.isprintable() else " " for c in value)
    return "\n".join("    " + line.replace("@", "＠") for line in text.splitlines() or [""])


def right_lines(patch):
    """GitHub's own diff is the authority for valid RIGHT-side inline locations."""
    lines = set()
    current = None
    for line in patch.split("\n"):
        if line.startswith("@@"):
            match = re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
            current = int(match[1]) if match else None
        elif current is not None and line.startswith((" ", "+")):
            lines.add(current)
            current += 1
    return lines


def source_line(repo, sha, name, line):
    if (not isinstance(name, str) or not name or name.startswith("/") or
            any(part in ("", ".", "..") for part in name.split("/")) or
            any(not c.isprintable() for c in name) or type(line) is not int or line < 1):
        return False
    try:
        oid = sha + ":" + name
        if git(repo, "cat-file", "-t", oid).strip() != b"blob":
            return False
        if int(git(repo, "cat-file", "-s", oid)) > 2 * 1024 * 1024:
            return False
        content = git(repo, "cat-file", "blob", oid)
        return b"\0" not in content and line <= content.count(b"\n") + bool(content and not content.endswith(b"\n"))
    except (subprocess.CalledProcessError, ValueError):
        return False


def payload(report, repo, base, head, files):
    require(report["status"] == "complete" and report["coverage"]["depth"] == "full",
            "incomplete report")
    require(report["verdict"] in ("Ready to merge", "Ready with fixes", "Not ready"), "invalid verdict")
    require(isinstance(report["findings"], list) and len(report["findings"]) <= 100, "invalid findings")
    marker = f"<!-- codexia-ai-review:v1:{base}:{head} -->"
    body = [marker, "## 独立AIレビュー（助言のみ）", f"対象: `{head}`",
            "方式: Compound Engineering / SWE-2.1 Max",
            "これはApprove・Verify・マージ判定ではありません。",
            "CE判定: " + report["verdict"],
            "### レビュー範囲", quote(", ".join(report["reviewers"]))]
    diff_lines = {f["filename"]: right_lines(f.get("patch") or "")
                  for f in files if f.get("status") != "removed"}
    comments = []
    for item in report["findings"]:
        severity = item["severity"]
        require(severity in ("P0", "P1", "P2", "P3"), "invalid CE severity")
        title = item["title"]
        detail = item["why_it_matters"]
        evidence = item.get("first_evidence", "")
        fix = item.get("suggested_fix") or ""
        require(all(isinstance(v, str) for v in (title, detail, evidence, fix)), "invalid finding text")
        name, line = item["file"], item["line"]
        text = f"{severity} {title}\n{detail}\n根拠: {evidence}\n修正: {fix}"
        if item.get("validation_status") == "unresolved":
            text += "\n未解決: " + item.get("validation_reason", "")
        in_head = source_line(repo, head, name, line)
        in_base = source_line(repo, base, name, line)
        if in_head and line in diff_lines.get(name, set()):
            comments.append({"path": name, "line": line, "side": "RIGHT", "body": quote(text)})
        else:
            where = f"{name}:{line}" if in_head or in_base else "位置未確認"
            body.extend(["", quote(where + "\n" + text)])
    if not report["findings"]:
        body.append("指摘なし（レビュー範囲・残存リスクに依存）。")
    for key, label in (("coverage", "カバレッジ"),
                       ("testing_gaps", "テスト未確認範囲"),
                       ("residual_risks", "残存リスク"),
                       ("requirements_completeness", "要求の確認結果")):
        body.extend(["### " + label, quote(json.dumps(report.get(key), ensure_ascii=False))])
    result = {"commit_id": head, "event": "COMMENT", "body": "\n\n".join(body),
              "comments": comments}
    require(len(result["body"].encode("utf-8")) <= MAX_BODY and
            len(comments) <= 100 and all(len(c["body"].encode("utf-8")) <= MAX_BODY for c in comments)
            and len(json.dumps(result, ensure_ascii=False).encode("utf-8")) <= MAX_REPORT,
            "report exceeds GitHub review limits")
    return result


def main():
    command, *args = sys.argv[1:]
    if command == "validate":
        run, stdout, repo, base, head, merge_base, output = args
        report = validate(Path(run), Path(stdout), Path(repo), base, head, merge_base)
        Path(output).write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
    elif command == "payload":
        report, repo, base, head, files, output = args
        rows = read_json(files, 32 * 1024 * 1024)
        result = payload(read_json(report), Path(repo), base, head, rows)
        Path(output).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    else:
        raise ValueError("unknown command")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, AttributeError, IndexError, OSError, subprocess.CalledProcessError):
        # Untrusted report contents and credentials must never enter public logs.
        sys.exit("AI review report rejected; no publication")
