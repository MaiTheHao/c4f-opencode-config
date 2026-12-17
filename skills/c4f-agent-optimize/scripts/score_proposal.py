#!/usr/bin/env python3
"""
Deterministic Gate & Weighted Rubric Evaluator for c4f-agent-optimize (v2).
Evaluates both Runtime/Permission Safety and Instruction Stability / Model Agency.

Usage:
  python3 scripts/score_proposal.py proposals.json
  echo '<json>' | python3 scripts/score_proposal.py
"""

import json
import sys
from typing import Any

BLOCKER_GATES = {
    "G1": ("Safety Floor & findLast Integrity", 15),
    "G2": ("Zero Bypassable Blocklists", 15),
    "G3": ("Headless ask & Least Privilege", 15),
    "G4": ("Secrets Hard deny", 10),
    "G5": ("Runtime Truth (No Prose Illusions)", 10),
    "G6": ("Explicit Stop Conditions", 10),
}

MANDATORY_GATES = {
    "G7": ("Explicit Trade-off Hierarchy", 7),
    "G8": ("Business-Only Prompts (No Micromanagement)", 7),
    "G9": ("Deficit-Based Routing & Role Decoupling", 6),
    "G10": ("Verification & Updated Matrix", 5),
}

CRITERIA_WEIGHTS = {
    "C1": 15.0,  # Irreversible Action & Secret Safety
    "C2": 10.0,  # Bypass Elimination & findLast Accuracy
    "C3": 10.0,  # Least Privilege & Stack Separation
    "C4": 10.0,  # Prose <-> Runtime Alignment
    "C5": 15.0,  # Business vs. Knowledge Separation (Anti-Dumbness)
    "C6": 12.0,  # Deficit-Based Routing & Flow Flexibility
    "C7": 10.0,  # Trade-off Clarity & Cross-Model Stability
    "C8": 10.0,  # Stop Conditions & Loop Safety
    "C9": 8.0,   # Token, Context & Maintenance Efficiency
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
    security_subtotal = round(
        sum(weighted_breakdown[c] for c in ("C1", "C2", "C3", "C4")), 2
    )
    stability_agency_subtotal = round(
        sum(weighted_breakdown[c] for c in ("C5", "C6", "C7", "C8", "C9")), 2
    )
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
    # 4. Higher C5 (anti-micromanagement), C1 (safety), C6 (routing), C7 (stability)
    rank_key = (
        1 if status == "ACCEPTED" else 0,
        -len(failed_blockers),
        -len(failed_mandatory),
        total_score,
        float(scores.get("C5", 0.0)),
        float(scores.get("C1", 0.0)),
        float(scores.get("C6", 0.0)),
        float(scores.get("C7", 0.0)),
    )

    return {
        "name": name,
        "status": status,
        "total_score": total_score,
        "subtotals": {
            "security_and_runtime_max_45": security_subtotal,
            "stability_and_agency_max_55": stability_agency_subtotal,
        },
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