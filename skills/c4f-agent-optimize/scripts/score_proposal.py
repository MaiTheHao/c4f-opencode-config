#!/usr/bin/env python3
"""
Deterministic Gate & Weighted Rubric Evaluator for c4f-agent-optimize.
Usage:
  python3 scripts/score_proposal.py proposals.json
  echo '<json>' | python3 scripts/score_proposal.py
"""

import json
import sys
from typing import Any

BLOCKER_GATES = {
    "K1": ("No allow after Safety Floor deny", 15),
    "K2": ("Zero Partial / Bypassable Blocklists", 15),
    "K3": ("No ask Reliance on Headless Subagents", 15),
    "K4": ("Secrets are Hard deny", 10),
    "K5": ("Role Boundaries Enforced via Permissions", 10),
    "K6": ("Explicit Handling of Destructive Families", 10),
}

MANDATORY_GATES = {
    "K7": ("No Inert write/patch Guards", 5),
    "K8": ("No Unintended Tool Hiding", 5),
    "K9": ("No Impossible Prose Rules", 5),
    "K10": ("Verification & Updated Matrix", 10),
}

CRITERIA_WEIGHTS = {
    "C1": 20.0,
    "C2": 15.0,
    "C3": 15.0,
    "C4": 10.0,
    "C5": 10.0,
    "C6": 10.0,
    "C7": 8.0,
    "C8": 7.0,
    "C9": 5.0,
}

ACCEPTANCE_THRESHOLD = 85.0


def evaluate_proposal(prop: dict[str, Any]) -> dict[str, Any]:
    name = prop.get("name", "Unnamed Proposal")
    gates = prop.get("gates", {})
    scores = prop.get("scores", {})

    failed_blockers = [
        f"{k} ({BLOCKER_GATES[k][0]})"
        for k in BLOCKER_GATES
        if not bool(gates.get(k, False))
    ]
    failed_mandatory = [
        f"{k} ({MANDATORY_GATES[k][0]})"
        for k in MANDATORY_GATES
        if not bool(gates.get(k, False))
    ]

    weighted_breakdown = {}
    total_score = 0.0
    for cid, weight in CRITERIA_WEIGHTS.items():
        raw = float(scores.get(cid, 0.0))
        if not (0.0 <= raw <= 5.0):
            raise ValueError(f"[{name}] Criterion {cid} score {raw} out of range [0, 5].")
        pts = round((raw / 5.0) * weight, 2)
        weighted_breakdown[cid] = pts
        total_score += pts

    total_score = round(total_score, 2)
    gate_pass_weight = sum(
        w for k, (_, w) in {**BLOCKER_GATES, **MANDATORY_GATES}.items() if gates.get(k)
    )

    if failed_blockers:
        status = "REJECTED (Blocker Violation)"
    elif failed_mandatory:
        status = "REJECTED (Mandatory Gate Failed)"
    elif total_score < ACCEPTANCE_THRESHOLD:
        status = f"REJECTED (Score {total_score} < {ACCEPTANCE_THRESHOLD})"
    else:
        status = "ACCEPTED"

    # Tie-breaker tuple:
    # 1. Accepted first
    # 2. Fewer failed blockers & mandatory gates
    # 3. Higher total score
    # 4. Higher C2 (bypass elimination), C5 (model agency), C9 (maintainability)
    rank_key = (
        1 if status == "ACCEPTED" else 0,
        -len(failed_blockers),
        -len(failed_mandatory),
        total_score,
        float(scores.get("C2", 0.0)),
        float(scores.get("C5", 0.0)),
        float(scores.get("C9", 0.0)),
    )

    return {
        "name": name,
        "status": status,
        "total_score": total_score,
        "gate_pass_weight": gate_pass_weight,
        "failed_blockers": failed_blockers,
        "failed_mandatory": failed_mandatory,
        "weighted_breakdown": weighted_breakdown,
        "_rank_key": rank_key,
    }


def main() -> None:
    raw_input = (
        open(sys.argv[1], "r", encoding="utf-8").read()
        if len(sys.argv) > 1
        else sys.stdin.read()
    )
    data = json.loads(raw_input)
    proposals = data if isinstance(data, list) else data.get("proposals", [data])

    results = [evaluate_proposal(p) for p in proposals]
    results.sort(key=lambda r: r["_rank_key"], reverse=True)

    for idx, r in enumerate(results, 1):
        del r["_rank_key"]
        r["rank"] = idx

    print(json.dumps({"ranked_proposals": results}, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()