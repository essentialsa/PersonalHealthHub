"""label_matcher 单测：候选召回、分批、预算、白名单校验与降级（不访问真实模型）。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest

TEXT_KEYS = (
    "TEXT_LLM_BASE_URL", "TEXT_LLM_API_KEY", "TEXT_LLM_MODEL",
    "TEXT_LLM_TIMEOUT_SECONDS", "TEXT_LLM_MAX_TOKENS", "TEXT_LLM_DISABLE_THINKING",
)
VISION_KEYS = (
    "VISION_LLM_API_KEY", "VISION_LLM_BASE_URL", "VISION_LLM_MODEL",
    "OCR_LLM_API_KEY", "OPENAI_API_KEY", "LLM_API_KEY",
)
BASE_ENV = {
    "TEXT_LLM_BASE_URL": "https://text.example.com/v1",
    "TEXT_LLM_API_KEY": "text-key",
    "TEXT_LLM_MODEL": "qwen-test",
}


def make_matcher(monkeypatch, **env):
    for key in TEXT_KEYS + VISION_KEYS:
        monkeypatch.delenv(key, raising=False)
    for key, value in {**BASE_ENV, **env}.items():
        monkeypatch.setenv(key, value)
    import importlib
    from parser import text_llm, label_matcher
    importlib.reload(text_llm)
    importlib.reload(label_matcher)
    return label_matcher, text_llm


def completion(content, *, finish_reason="stop", usage=None):
    from parser.text_llm import TextCompletion
    return TextCompletion(content=content, finish_reason=finish_reason, usage=usage, elapsed_sec=0.1)


def batch_payload(messages):
    """从 prompt 里取回本批 items（与 _build_user_message 的格式对应）。"""
    body = messages[1]["content"]
    return json.loads(body.split("：\n", 1)[1].split("\n\n")[0])


LABELS = ["血清甘油三酯", "白细胞"]
CATALOG = [
    {"id": "item_1", "label": "甘油三酯", "unit": "mmol/L", "category": "血脂"},
    {"id": "item_2", "label": "白细胞计数", "unit": "10^9/L", "category": "血常规"},
]


def matches_json(items):
    return json.dumps({"matches": items}, ensure_ascii=False)


# ── 候选召回 ──

def test_rank_candidates_normalizes_case_fullwidth_and_punctuation():
    from parser.label_matcher import rank_candidates
    catalog = [{"id": "a", "label": "载脂蛋白A-I"}]
    for label in ["载脂蛋白a1", "载脂蛋白Ａ－Ｉ", " 载脂蛋白 A-I ", "载脂蛋白(A-I)"]:
        assert [e["id"] for e in rank_candidates(label, None, catalog)] == ["a"], label


def test_rank_candidates_uses_aliases():
    from parser.label_matcher import rank_candidates
    catalog = [{"id": "urea", "label": "尿素", "aliases": ["UREA", "尿素氮"]}]
    assert [e["id"] for e in rank_candidates("UREA", None, catalog)] == ["urea"]


def test_rank_candidates_strips_sample_prefix():
    from parser.label_matcher import rank_candidates
    catalog = [{"id": "tg", "label": "甘油三酯"}]
    assert [e["id"] for e in rank_candidates("血清甘油三酯", None, catalog)] == ["tg"]


def test_rank_candidates_caps_at_top_k():
    from parser.label_matcher import rank_candidates
    catalog = [{"id": f"c{i}", "label": f"甘油三酯{i}"} for i in range(30)]
    assert len(rank_candidates("甘油三酯", None, catalog, k=8)) == 8


def test_rank_candidates_unit_breaks_same_abbreviation_tie():
    from parser.label_matcher import rank_candidates
    catalog = [
        {"id": "mass", "label": "白蛋白", "unit": "g/L"},
        {"id": "urine", "label": "白蛋白", "unit": "mg/L"},
    ]
    top = rank_candidates("白蛋白", {"unit": "mg/L"}, catalog)
    assert top[0]["id"] == "urine"
    assert len(top) == 2  # 单位矛盾只降权，仍留在 top-8 供模型判别


def test_rank_candidates_report_category_breaks_tie():
    from parser.label_matcher import rank_candidates
    catalog = [
        {"id": "blood", "label": "葡萄糖", "category": "血液生化"},
        {"id": "urine", "label": "葡萄糖", "category": "尿常规"},
    ]
    top = rank_candidates("葡萄糖", {"reportCategory": "尿常规"}, catalog)
    assert top[0]["id"] == "urine"


def test_rank_candidates_rejects_negated_variant():
    from parser.label_matcher import rank_candidates
    catalog = [{"id": "hdl", "label": "高密度脂蛋白胆固醇"}]
    assert rank_candidates("非高密度脂蛋白胆固醇", None, catalog) == []


def test_rank_candidates_excludes_unrelated():
    from parser.label_matcher import rank_candidates
    catalog = [{"id": "wbc", "label": "白细胞计数"}, {"id": "other", "label": "骨密度"}]
    ids = [e["id"] for e in rank_candidates("白细胞酯酶", None, catalog)]
    assert "other" not in ids


# ── 配置隔离 ──

def test_mock_mode_returns_all_null():
    from parser.label_matcher import match_labels
    result = match_labels(LABELS, CATALOG, use_mock=True)
    assert result.matches == [
        {"label": "血清甘油三酯", "catalogId": None, "catalogLabel": None, "suggestedCategory": None},
        {"label": "白细胞", "catalogId": None, "catalogLabel": None, "suggestedCategory": None},
    ]
    assert result.processed_count == 0
    assert result.degraded_count == 2


def test_missing_text_config_raises_and_does_not_use_vision(monkeypatch):
    for key in TEXT_KEYS + VISION_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("VISION_LLM_API_KEY", "vision-key")
    monkeypatch.setenv("VISION_LLM_BASE_URL", "https://vision.example.com/v1")
    import importlib
    from parser import text_llm, label_matcher
    importlib.reload(text_llm)
    importlib.reload(label_matcher)
    with pytest.raises(label_matcher.LabelMatcherError) as exc:
        label_matcher.match_labels(LABELS, CATALOG)
    assert "TEXT_LLM" in str(exc.value)


# ── 请求构造 ──

def test_prompt_contains_only_topk_candidates_not_whole_catalog(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    big_catalog = CATALOG + [{"id": f"x{i}", "label": f"无关指标{i}"} for i in range(50)]
    captured = []

    def fake(messages, **kwargs):
        captured.append(messages)
        return completion(matches_json([{"label": label, "catalogId": None} for label in LABELS]))

    monkeypatch.setattr(tl, "complete_json", fake)
    lm.match_labels(LABELS, big_catalog)
    prompt = captured[0][1]["content"]
    assert "无关指标" not in prompt
    assert "甘油三酯" in prompt


def test_prompt_carries_unit_and_report_category(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    captured = []

    def fake(messages, **kwargs):
        captured.append(messages)
        return completion(matches_json([{"label": "UREA", "catalogId": None}]))

    monkeypatch.setattr(tl, "complete_json", fake)
    lm.match_labels(["UREA"], [{"id": "u", "label": "尿素", "unit": "mmol/L", "category": "肾功能"}],
                    contexts={"UREA": {"unit": "mmol/L", "reportCategory": "血液生化"}})
    prompt = captured[0][1]["content"]
    assert "mmol/L" in prompt
    assert "血液生化" in prompt


def test_batches_of_five(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    labels = [f"甘油三酯{i}" for i in range(12)]
    catalog = [{"id": f"c{i}", "label": f"甘油三酯{i}"} for i in range(12)]
    sizes = []

    def fake(messages, **kwargs):
        payload = batch_payload(messages)
        sizes.append(len(payload))
        return completion(matches_json([{"label": item["label"], "catalogId": None} for item in payload]))

    monkeypatch.setattr(tl, "complete_json", fake)
    result = lm.match_labels(labels, catalog)
    assert sizes == [5, 5, 2]
    assert result.batch_count == 3
    assert len(result.matches) == 12


def test_no_privacy_fields_in_prompt(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    captured = []

    def fake(messages, **kwargs):
        captured.append(messages)
        return completion(matches_json([{"label": "UREA", "catalogId": None}]))

    monkeypatch.setattr(tl, "complete_json", fake)
    lm.match_labels(["UREA"], [{"id": "u", "label": "尿素"}],
                    contexts={"UREA": {"unit": "mmol/L", "reportCategory": "生化"}})
    prompt = json.dumps(captured[0], ensure_ascii=False)
    for forbidden in ("姓名", "患者", "userId", "检测值", "2026-", "supabase"):
        assert forbidden not in prompt


def test_thinking_param_not_deepseek_style(monkeypatch):
    lm, tl = make_matcher(monkeypatch, TEXT_LLM_DISABLE_THINKING="true")
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"url": url, "body": json})

        class R:
            status_code = 200
            text = ""

            def json(self):
                return {"choices": [{"message": {"content": matches_json([])}, "finish_reason": "stop"}]}
        return R()

    monkeypatch.setattr(tl.httpx, "post", fake_post)
    lm.match_labels(["尿素"], [{"id": "u", "label": "尿素"}])
    assert captured["body"]["chat_template_kwargs"] == {"enable_thinking": False}
    assert "thinking" not in captured["body"]
    assert captured["body"]["temperature"] == 0
    assert captured["url"].startswith("https://text.example.com")


# ── 白名单校验 ──

def test_unknown_label_dropped_and_missing_filled_null(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = matches_json([
        {"label": "血清甘油三酯", "catalogId": "item_1"},
        {"label": "请求外的名字", "catalogId": "item_1"},
    ])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert [m["label"] for m in result.matches] == LABELS
    assert result.matches[0]["catalogId"] == "item_1"
    assert result.matches[1] == {"label": "白细胞", "catalogId": None, "catalogLabel": None, "suggestedCategory": None}


def test_catalog_id_outside_own_candidates_rejected(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    # item_2 属于「白细胞」的候选，但不是「血清甘油三酯」的候选
    content = matches_json([{"label": "血清甘油三酯", "catalogId": "item_2"}])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert result.matches[0]["catalogId"] is None
    assert result.matches[0]["catalogLabel"] is None


def test_fabricated_catalog_id_rejected(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = matches_json([{"label": "血清甘油三酯", "catalogId": "invented::id"}])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert result.matches[0]["catalogId"] is None


def test_catalog_label_backfilled_from_catalog_not_model(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = matches_json([{"label": "血清甘油三酯", "catalogId": "item_1", "catalogLabel": "模型瞎编的名字"}])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert result.matches[0]["catalogLabel"] == "甘油三酯"


def test_duplicate_labels_not_double_adopted(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = matches_json([
        {"label": "血清甘油三酯", "catalogId": "item_1"},
        {"label": "血清甘油三酯", "catalogId": "item_2"},
    ])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert result.matches[0]["catalogId"] == "item_1"


def test_suggested_category_must_be_allowed(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = matches_json([
        {"label": "血清甘油三酯", "catalogId": None, "suggestedCategory": "模型创造的新分类"},
    ])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert result.matches[0]["suggestedCategory"] is None


def test_suggested_category_from_candidate_category_accepted(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = matches_json([{"label": "血清甘油三酯", "catalogId": "item_1", "suggestedCategory": "血脂"}])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert result.matches[0]["suggestedCategory"] == "血脂"


def test_invalid_category_types_become_none(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = matches_json([
        {"label": "血清甘油三酯", "catalogId": None, "suggestedCategory": 123},
        {"label": "白细胞", "catalogId": None, "suggestedCategory": "   "},
    ])
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert all(m["suggestedCategory"] is None for m in result.matches)


def test_code_fences_tolerated(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    content = "```json\n" + matches_json([{"label": "血清甘油三酯", "catalogId": "item_1"}]) + "\n```"
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion(content))
    result = lm.match_labels(LABELS, CATALOG)
    assert result.matches[0]["catalogId"] == "item_1"


def test_half_json_not_parsed(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    monkeypatch.setattr(tl, "complete_json", lambda *a, **k: completion('{"matches": [{"label": "血清'))
    with pytest.raises(lm.LabelMatcherError):
        lm.match_labels(LABELS, CATALOG)


# ── 降级与预算 ──

def test_partial_batch_failure_keeps_other_suggestions(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    labels = [f"甘油三酯{i}" for i in range(10)]
    catalog = [{"id": f"c{i}", "label": f"甘油三酯{i}"} for i in range(10)]
    calls = {"n": 0}

    def fake(messages, **kwargs):
        calls["n"] += 1
        payload = batch_payload(messages)
        if calls["n"] == 2:
            raise tl.TextLLMError("批次失败")
        return completion(matches_json([
            {"label": item["label"], "catalogId": item["candidates"][0]["id"]} for item in payload
        ]))

    monkeypatch.setattr(tl, "complete_json", fake)
    result = lm.match_labels(labels, catalog)
    assert result.processed_count == 5
    assert result.degraded_count == 5
    assert sum(1 for m in result.matches if m["catalogId"]) == 5


def test_deadline_exhaustion_degrades_rest_to_null(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    labels = [f"甘油三酯{i}" for i in range(20)]
    catalog = [{"id": f"c{i}", "label": f"甘油三酯{i}"} for i in range(20)]
    clock = {"t": 0.0}
    monkeypatch.setattr(lm.time, "monotonic", lambda: clock["t"])
    monkeypatch.setattr(lm.time, "sleep", lambda s: None)

    def fake(messages, **kwargs):
        payload = batch_payload(messages)
        clock["t"] += 20.0  # 每批 20 秒：第二批后预算耗尽
        return completion(matches_json([
            {"label": item["label"], "catalogId": item["candidates"][0]["id"]} for item in payload
        ]))

    monkeypatch.setattr(tl, "complete_json", fake)
    result = lm.match_labels(labels, catalog)
    assert result.processed_count == 10
    assert result.degraded_count == 10
    assert len(result.matches) == 20
    assert all(m["catalogId"] is None for m in result.matches[10:])


def test_http_timeout_capped_by_remaining_budget(monkeypatch):
    lm, tl = make_matcher(monkeypatch, TEXT_LLM_TIMEOUT_SECONDS="30")
    clock = {"t": 0.0}
    monkeypatch.setattr(lm.time, "monotonic", lambda: clock["t"])
    seen = []

    def fake(messages, **kwargs):
        seen.append(kwargs["timeout_seconds"])
        payload = batch_payload(messages)
        clock["t"] += 30.0
        return completion(matches_json([{"label": item["label"], "catalogId": None} for item in payload]))

    monkeypatch.setattr(tl, "complete_json", fake)
    lm.match_labels([f"甘油三酯{i}" for i in range(10)], [{"id": f"c{i}", "label": f"甘油三酯{i}"} for i in range(10)])
    assert seen[0] == 30.0
    assert seen[1] == pytest.approx(5.0)


def test_transient_error_retried_once(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    monkeypatch.setattr(lm.time, "sleep", lambda s: None)
    calls = {"n": 0}

    def fake(messages, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise tl.TextLLMRetryable("429")
        return completion(matches_json([{"label": "血清甘油三酯", "catalogId": "item_1"}]))

    monkeypatch.setattr(tl, "complete_json", fake)
    result = lm.match_labels(LABELS, CATALOG)
    assert calls["n"] == 2
    assert result.matches[0]["catalogId"] == "item_1"


def test_client_error_not_retried(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    calls = {"n": 0}

    def fake(messages, **kwargs):
        calls["n"] += 1
        raise tl.TextLLMError("400")

    monkeypatch.setattr(tl, "complete_json", fake)
    with pytest.raises(lm.LabelMatcherError):
        lm.match_labels(LABELS, CATALOG)
    assert calls["n"] == 1


def test_context_overflow_splits_batch(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    labels = [f"甘油三酯{i}" for i in range(5)]
    catalog = [{"id": f"c{i}", "label": f"甘油三酯{i}"} for i in range(5)]
    sizes = []

    def fake(messages, **kwargs):
        payload = batch_payload(messages)
        sizes.append(len(payload))
        if len(payload) > 2:
            raise tl.TextLLMContextOverflow("too big")
        return completion(matches_json([
            {"label": item["label"], "catalogId": item["candidates"][0]["id"]} for item in payload
        ]))

    monkeypatch.setattr(tl, "complete_json", fake)
    result = lm.match_labels(labels, catalog)
    assert sizes[0] == 5
    # 5 → 2+3，3 仍溢出再拆 1+2：每次重试都比上一次小
    assert sizes == [5, 2, 3, 1, 2]
    assert result.processed_count == 5


def test_single_item_overflow_returns_null(monkeypatch):
    lm, tl = make_matcher(monkeypatch)

    def fake(messages, **kwargs):
        raise tl.TextLLMContextOverflow("too big")

    monkeypatch.setattr(tl, "complete_json", fake)
    result = lm.match_labels(["甘油三酯"], [{"id": "c0", "label": "甘油三酯"}])
    assert result.matches[0]["catalogId"] is None
    assert result.processed_count == 0


def test_empty_content_retries_with_higher_budget_then_degrades(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    tokens = []

    def fake(messages, **kwargs):
        tokens.append(kwargs["max_tokens"])
        raise tl.TextLLMEmptyContent("empty")

    monkeypatch.setattr(tl, "complete_json", fake)
    with pytest.raises(lm.LabelMatcherError):
        lm.match_labels(LABELS, CATALOG)
    assert tokens == [1024, 1536]


def test_usage_aggregated_and_unknown_counted(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    labels = [f"甘油三酯{i}" for i in range(10)]
    catalog = [{"id": f"c{i}", "label": f"甘油三酯{i}"} for i in range(10)]
    calls = {"n": 0}

    def fake(messages, **kwargs):
        calls["n"] += 1
        payload = batch_payload(messages)
        usage = None if calls["n"] == 2 else {"prompt_tokens": 100, "completion_tokens": 20}
        return completion(matches_json([{"label": item["label"], "catalogId": None} for item in payload]), usage=usage)

    monkeypatch.setattr(tl, "complete_json", fake)
    result = lm.match_labels(labels, catalog)
    assert result.usage_totals["prompt_tokens"] == 100
    assert result.usage_totals["completion_tokens"] == 20
    assert result.usage_totals["unknown_batches"] == 1


def test_large_catalog_prompt_shrinks_batch(monkeypatch):
    lm, tl = make_matcher(monkeypatch)
    labels = [f"指标{i}" for i in range(5)]
    # 每个 label 召回 8 个候选，超长 id 让序列化必然超过字符预算
    catalog = [
        {"id": f"c{i}_{j}_" + "x" * 300, "label": f"指标{i}"}
        for i in range(5) for j in range(8)
    ]
    sizes = []

    def fake(messages, **kwargs):
        payload = batch_payload(messages)
        sizes.append(len(payload))
        assert len(messages[1]["content"]) <= lm.PROMPT_CHAR_BUDGET or len(payload) == 1
        return completion(matches_json([{"label": item["label"], "catalogId": None} for item in payload]))

    monkeypatch.setattr(tl, "complete_json", fake)
    lm.match_labels(labels, catalog)
    assert sizes[0] < 5


def test_provider_error_body_not_logged(monkeypatch, caplog):
    lm, tl = make_matcher(monkeypatch)

    class R:
        status_code = 400
        text = "SECRET-PATIENT-UREA-VALUE"

    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: R())
    with caplog.at_level("DEBUG"):
        with pytest.raises(lm.LabelMatcherError):
            lm.match_labels(LABELS, CATALOG)
    assert "SECRET-PATIENT-UREA-VALUE" not in caplog.text

# ── 冻结样例召回门槛（CI 可跑，不调用模型） ──

def test_frozen_fixture_recall_at_8_meets_threshold():
    import pathlib
    from parser.label_matcher import rank_candidates, TOP_K

    fixture = pathlib.Path(__file__).parent / "fixtures" / "label_match_eval.json"
    data = json.loads(fixture.read_text(encoding="utf-8"))
    catalog, cases = data["catalog"], data["cases"]
    hits = total = 0
    misses = []
    for case in cases:
        gold = case["goldCatalogId"]
        if gold is None:
            continue
        total += 1
        context = {"unit": case.get("unit"), "reportCategory": case.get("reportCategory")}
        ids = [e["id"] for e in rank_candidates(case["label"], context, catalog, k=TOP_K)]
        if gold in ids:
            hits += 1
        else:
            misses.append((case["label"], gold))
    assert total >= 100
    assert hits / total >= 0.98, f"Recall@8={hits}/{total} misses={misses[:10]}"


def test_same_abbreviation_different_unit_both_in_top8():
    from parser.label_matcher import rank_candidates
    catalog = [
        {"id": "liver::alb", "label": "白蛋白", "unit": "g/L", "category": "肝功能", "aliases": ["ALB"]},
        {"id": "urine::ualb", "label": "尿白蛋白", "unit": "mg/L", "category": "尿常规", "aliases": ["mALB"]},
    ]
    # 契约是「正确候选必须进 top-8」，最终判别交给模型（prompt 带 unit）
    ids = [e["id"] for e in rank_candidates("白蛋白", {"unit": "mg/L"}, catalog)]
    assert set(ids) == {"liver::alb", "urine::ualb"}


def test_negated_variant_still_excluded_after_recall_widening():
    from parser.label_matcher import rank_candidates
    catalog = [{"id": "hdl", "label": "高密度脂蛋白胆固醇"}]
    assert rank_candidates("非高密度脂蛋白胆固醇", None, catalog) == []
