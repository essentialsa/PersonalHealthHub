"""离线评测：候选 Recall@8 与（可选）真实模型映射指标。

默认只算候选召回，不调用模型、不消耗算力点，CI 可跑。
加 --live 才会用 TEXT_LLM_* 调真实服务，需 Leo 单独授权（AM-12 Task 5）。

用法：
  .venv/bin/python scripts/evaluate_label_matcher.py
  .venv/bin/python scripts/evaluate_label_matcher.py --live      # 需授权
"""
import argparse
import json
import os
import statistics
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from parser.label_matcher import TOP_K, match_labels, rank_candidates  # noqa: E402

FIXTURE = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "label_match_eval.json"


def load_fixture():
    data = json.loads(FIXTURE.read_text(encoding="utf-8"))
    return data["catalog"], data["cases"]


def recall_at_k(catalog, cases, k=TOP_K):
    """gold 非空的用例：正确候选是否进入 top-k。gold 为 null 的应拒配用例不计入召回。"""
    hits = 0
    total = 0
    misses = []
    for case in cases:
        gold = case["goldCatalogId"]
        if gold is None:
            continue
        total += 1
        context = {"unit": case.get("unit"), "reportCategory": case.get("reportCategory")}
        ids = [entry["id"] for entry in rank_candidates(case["label"], context, catalog, k=k)]
        if gold in ids:
            hits += 1
        else:
            misses.append({"label": case["label"], "gold": gold, "got": ids[:3], "note": case.get("note")})
    return {"recall_at_%d" % k: hits / total if total else 0.0, "hits": hits, "total": total, "misses": misses}


def percentile(values, pct):
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round(pct / 100 * (len(ordered) - 1)))))
    return ordered[idx]


def live_eval(catalog, cases, batch_size):
    """真实模型评测：整体准确率/匹配率/误配率/空响应率/时延/大报告覆盖率。"""
    gold_by_label = {}
    for case in cases:
        gold_by_label[(case["label"], case.get("unit"), case.get("reportCategory"))] = case["goldCatalogId"]

    groups = defaultdict(list)
    for case in cases:
        groups[(case.get("unit"), case.get("reportCategory"))].append(case)

    correct = wrong = rejected_correct = rejected_wrong = 0
    non_null = 0
    latencies = []
    batches = 0
    empty = 0
    processed_total = 0
    degraded_total = 0
    usage_prompt = usage_completion = usage_unknown = 0

    ordered = list(cases)
    for start in range(0, len(ordered), batch_size):
        chunk = ordered[start:start + batch_size]
        labels = [c["label"] for c in chunk]
        contexts = {
            c["label"]: {"unit": c.get("unit"), "reportCategory": c.get("reportCategory")}
            for c in chunk
        }
        try:
            result = match_labels(labels, catalog, contexts=contexts)
        except Exception as exc:
            print(f"batch failed: {type(exc).__name__}", file=sys.stderr)
            empty += 1
            batches += 1
            degraded_total += len(labels)
            continue
        batches += result.batch_count
        empty += result.empty_response_count
        processed_total += result.processed_count
        degraded_total += result.degraded_count
        latencies.append(result.elapsed_sec)
        usage_prompt += result.usage_totals.get("prompt_tokens", 0)
        usage_completion += result.usage_totals.get("completion_tokens", 0)
        usage_unknown += result.usage_totals.get("unknown_batches", 0)

        for case, suggestion in zip(chunk, result.matches):
            gold = case["goldCatalogId"]
            got = suggestion["catalogId"]
            if got:
                non_null += 1
            if gold is None:
                if got is None:
                    rejected_correct += 1
                else:
                    rejected_wrong += 1
            elif got == gold:
                correct += 1
            elif got is None:
                rejected_wrong += 1
            else:
                wrong += 1

    total = len(ordered)
    return {
        "total_labels": total,
        "accuracy": (correct + rejected_correct) / total if total else 0,
        "match_rate": non_null / total if total else 0,
        "mismatch_rate": (wrong + rejected_wrong) / total if total else 0,
        "empty_response_rate": empty / batches if batches else 0,
        "ai_coverage": processed_total / total if total else 0,
        "processed": processed_total,
        "degraded": degraded_total,
        "latency_p50_sec": percentile(latencies, 50),
        "latency_p95_sec": percentile(latencies, 95),
        "prompt_tokens": usage_prompt or "unknown",
        "completion_tokens": usage_completion or "unknown",
        "usage_unknown_batches": usage_unknown,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--live", action="store_true", help="调用真实模型（需单独授权）")
    parser.add_argument("--batch-size", type=int, default=10, help="每次请求的 label 数")
    parser.add_argument("--large-report", type=int, default=100, help="大报告用例的 label 数")
    args = parser.parse_args()

    catalog, cases = load_fixture()
    report = {"fixture_cases": len(catalog), "catalog_entries": len(catalog), "cases": len(cases)}
    report["candidate_recall"] = recall_at_k(catalog, cases)

    if args.live:
        if not os.getenv("TEXT_LLM_API_KEY"):
            print("TEXT_LLM_* 未配置，无法做真实评测", file=sys.stderr)
            return 2
        report["live"] = live_eval(catalog, cases, args.batch_size)
        # 大报告覆盖率单列，不用平均数掩盖 deadline 降级
        big = (cases * ((args.large_report // len(cases)) + 1))[:args.large_report]
        report["large_report"] = live_eval(catalog, big, args.batch_size)
        report["large_report"]["label_count"] = args.large_report

    misses = report["candidate_recall"].pop("misses")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if misses:
        print(f"\n召回遗漏 {len(misses)} 条（先修 ranker，不靠提高模型匹配率掩盖）：", file=sys.stderr)
        for miss in misses[:20]:
            print("  " + json.dumps(miss, ensure_ascii=False), file=sys.stderr)

    threshold = 0.98
    if report["candidate_recall"][f"recall_at_{TOP_K}"] < threshold:
        print(f"\nRecall@{TOP_K} 低于 {threshold:.0%} 验收线", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())