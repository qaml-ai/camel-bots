#!/usr/bin/env python3
"""Classify the public deploy report. Only pending messages may be retried by the deploy script."""
import json
import sys


def classify(report):
    if not isinstance(report, dict) or report.get("state") not in ("ok", "none", "lost", "late"):
        return "failed"
    counters = [report.get(key) for key in ("dropped", "pending", "late")]
    if any(type(value) is not int or value < 0 for value in counters):
        return "failed"
    dropped, pending, late = counters
    if dropped or late:
        return "failed"
    if pending:
        return "pending"
    return "ok" if report["state"] in ("ok", "none") else "failed"


if __name__ == "__main__":
    try:
        print(classify(json.loads(sys.argv[1])))
    except (ValueError, IndexError):
        print("failed")
