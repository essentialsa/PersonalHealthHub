"""未匹配指标的文本模型语义匹配：候选召回 → 小批量 Qwen → 白名单校验。

只读 TEXT_LLM_*（见 text_llm），与 vision_engine 的 VISION_LLM_* 完全隔离，
缺失或失败时不回退视觉配置。模型只做"建议"，前端仍要求人工确认后应用。
"""
import json
import logging
import re
import time
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from parser import text_llm
from parser.text_llm import (
    TextLLMContextOverflow,
    TextLLMEmptyContent,
    TextLLMError,
    TextLLMRetryable,
    TextLLMTruncated,
)

logger = logging.getLogger("medical-report-label-matcher")

TOP_K = 8
BATCH_SIZE = 5
TOTAL_BUDGET_SECONDS = 35.0
PROMPT_CHAR_BUDGET = 6000
BASE_MAX_TOKENS = 1024
THINKING_RETRY_MAX_TOKENS = 1536
RETRY_BACKOFF_SECONDS = 0.5

SYSTEM_PROMPT = """
你是中文体检指标命名匹配助手。每个待匹配名称都附带一组候选指标（来自用户指标库）。
请把名称对齐到语义相同（或同一指标的不同写法）的候选条目。

严格遵守以下规则：
1. 只做语义对齐：同名不同写法（全半角、括号、简称、前后缀差异，如"血清甘油三酯"对
   "甘油三酯"、"载脂蛋白A1"对"载脂蛋白A-I"）才算匹配。
2. 不确定就返回 null，绝不猜；语义不同的指标（如"白细胞"对"白细胞酯酶"）必须返回 null。
3. catalogId 只能取该项 candidates 里给出的 id，不得使用其他项的 id，不得编造。
4. label 原样返回输入的名称，不要改写；每个输入名称都要在 matches 里出现一次。
5. suggestedCategory 优先取所选候选的 category；无候选命中时依据医学常识给出常规体检
   分类名（如"肝功能"、"肾功能"、"血常规"、"血脂"、"电解质"、"甲状腺功能"）；无法辨认返回 null。
6. 单位或报告分类明显矛盾的候选不得选用。
7. 只返回一个 JSON 对象，格式：
   {"matches": [{"label": "输入名称", "catalogId": "候选id或null", "suggestedCategory": "分类名或null"}]}
""".strip()


class LabelMatcherError(RuntimeError):
    """匹配调用失败，message 面向用户（中文）。"""


@dataclass
class LabelMatchResult:
    matches: List[Dict[str, Any]]
    # 在预算内送入模型且返回可解析 schema 的 label 数（模型明确拒配也计入）
    processed_count: int = 0
    # 因预算耗尽或批次失败降级为 null 的 label 数
    degraded_count: int = 0
    batch_count: int = 0
    empty_response_count: int = 0
    elapsed_sec: float = 0.0
    usage_totals: Dict[str, Any] = field(default_factory=dict)


def get_label_matcher_status() -> Dict[str, Any]:
    return text_llm.get_text_llm_status()


def _normalize_label(value: str) -> str:
    text = unicodedata.normalize("NFKC", value).strip().lower()
    text = text.replace("·", "").replace("•", "")
    return re.sub(r"[\s_：:()（）[\]【】{}<>《》,，、;；/\\|+\-.]+", "", text)


def _normalize_unit(value: str) -> str:
    text = unicodedata.normalize("NFKC", value).strip().lower()
    text = text.replace("µ", "u").replace("μ", "u").replace("×", "x").replace("*", "x")
    return re.sub(r"\s+", "", text)


def _strip_specifiers(label: str) -> str:
    return re.sub(r"^(血清|血浆|全血|空腹|餐后|随机)+", "", label)


def _tokens(*values: Optional[str]) -> List[str]:
    tokens: List[str] = []
    seen = set()

    def add(text: Optional[str]) -> None:
        if not text:
            return
        normalized = _normalize_label(text)
        if normalized and normalized not in seen:
            seen.add(normalized)
            tokens.append(normalized)

    for value in values:
        if not value:
            continue
        add(value)
        for match in re.finditer(r"[（(]([^（）()]+)[）)]", value):
            add(match.group(1))
        add(re.sub(r"[（(][^（）()]+[）)]", " ", value))
        for part in re.split(r"[,\s，、;；/\\|]+", value):
            add(part)
    return tokens


def _similarity(a: str, b: str) -> float:
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, start=1):
        current = [i]
        for j, cb in enumerate(b, start=1):
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ca != cb)))
        previous = current
    return 1.0 - previous[-1] / max(len(a), len(b))


def _is_negated_variant(a: str, b: str) -> bool:
    return (a.startswith("非") and a[1:] == b) or (b.startswith("非") and b[1:] == a)


def _is_negated_containment(longer: str, shorter: str) -> bool:
    idx = longer.find(shorter)
    return idx >= 1 and longer[idx - 1] == "非"


def _token_score(raw_tokens: Sequence[str], candidate_tokens: Sequence[str]) -> float:
    """与前端首筛同源规则：精确、前缀包含、编辑距离；拒绝「非X」互配。"""
    best = 0.0
    for raw in raw_tokens:
        for candidate in candidate_tokens:
            if not raw or not candidate:
                continue
            if raw == candidate:
                return 1.0
            if _is_negated_variant(raw, candidate):
                continue
            min_len = min(len(raw), len(candidate))
            max_len = max(len(raw), len(candidate))
            if min_len >= 3 and (raw.startswith(candidate) or candidate.startswith(raw)):
                negated = (
                    _is_negated_containment(raw, candidate)
                    if len(raw) >= len(candidate)
                    else _is_negated_containment(candidate, raw)
                )
                containment = min_len / max_len
                if not negated and containment >= 0.6:
                    best = max(best, 0.87, containment)
                continue
            if min_len <= 2:
                continue
            score = _similarity(raw, candidate)
            if score > best and score > 0.82:
                best = score
    return best


def _recall_containment_score(raw_tokens: Sequence[str], candidate_tokens: Sequence[str]) -> float:
    """召回专用的弱包含信号：让「尿白蛋白」这类后缀包含仍进 top-8。

    首筛禁止后缀包含（糖化[血红蛋白] 是不同指标），但召回阶段漏掉正确候选
    会让模型无从选择。这里给远低于模糊阈值的分数，只保证入围，不决定匹配。
    """
    best = 0.0
    for raw in raw_tokens:
        for candidate in candidate_tokens:
            if len(raw) < 3 or len(candidate) < 3 or raw == candidate:
                continue
            if _is_negated_variant(raw, candidate):
                continue
            longer, shorter = (raw, candidate) if len(raw) >= len(candidate) else (candidate, raw)
            if shorter not in longer or _is_negated_containment(longer, shorter):
                continue
            best = max(best, 0.5 * len(shorter) / len(longer))
    return best


def rank_candidates(
    label: str,
    context: Optional[Dict[str, Any]],
    catalog: List[Dict[str, Any]],
    k: int = TOP_K,
) -> List[Dict[str, Any]]:
    """只做候选召回，不做最终判定；复用前端首筛的归一化/编辑距离/单位约束。"""
    context = context or {}
    raw_tokens = list(dict.fromkeys(_tokens(label) + _tokens(_strip_specifiers(label))))
    observed_unit = _normalize_unit(context.get("unit") or "")
    report_category = _normalize_label(context.get("reportCategory") or "")

    scored: List[Tuple[float, int, Dict[str, Any]]] = []
    for index, entry in enumerate(catalog):
        candidate_tokens = _tokens(entry.get("label"), entry.get("id"), *(entry.get("aliases") or []))
        score = _token_score(raw_tokens, candidate_tokens)
        if score <= 0:
            score = _recall_containment_score(raw_tokens, candidate_tokens)
        if score <= 0:
            continue
        candidate_unit = _normalize_unit(entry.get("unit") or "")
        if observed_unit and candidate_unit:
            score += 0.04 if candidate_unit == observed_unit else -0.02
        candidate_category = _normalize_label(entry.get("category") or "")
        if report_category and candidate_category and report_category == candidate_category:
            score += 0.02
        scored.append((score, index, entry))

    scored.sort(key=lambda item: (-item[0], item[1]))
    return [entry for _, _, entry in scored[:k]]


def _null_suggestion(label: str) -> Dict[str, Any]:
    return {"label": label, "catalogId": None, "catalogLabel": None, "suggestedCategory": None}


def _build_user_message(batch: List[str], candidates: Dict[str, List[Dict[str, Any]]], contexts: Dict[str, Any]) -> str:
    items = []
    for label in batch:
        context = contexts.get(label) or {}
        item: Dict[str, Any] = {"label": label}
        if context.get("unit"):
            item["unit"] = context["unit"]
        if context.get("reportCategory"):
            item["reportCategory"] = context["reportCategory"]
        item["candidates"] = [
            {
                key: value
                for key, value in (
                    ("id", entry["id"]),
                    ("label", entry["label"]),
                    ("unit", entry.get("unit")),
                    ("category", entry.get("category")),
                )
                if value
            }
            for entry in candidates.get(label, [])
        ]
        items.append(item)
    return (
        "待匹配指标（每项只能在自己的 candidates 里选 catalogId）：\n"
        + json.dumps(items, ensure_ascii=False)
        + '\n\n只输出一个 JSON object：{"matches":[{"label":..,"catalogId":..,"suggestedCategory":..}]}'
    )


def _shrink_batch(batch: List[str], candidates: Dict[str, List[Dict[str, Any]]], contexts: Dict[str, Any]) -> List[str]:
    """序列化超过字符预算时缩小批次；字符数不是 token 数，只作保守上限。"""
    current = list(batch)
    while len(current) > 1 and len(_build_user_message(current, candidates, contexts)) > PROMPT_CHAR_BUDGET:
        current = current[: max(1, len(current) // 2)]
    return current


def _reconcile(
    batch: List[str],
    raw_matches: Any,
    candidates: Dict[str, List[Dict[str, Any]]],
    allowed_categories: set,
) -> Tuple[Dict[str, Dict[str, Any]], int]:
    """按输入顺序回填；拒绝未知 label/越界 ID；返回 (结果, 已处理数)。"""
    by_label: Dict[str, Dict[str, Any]] = {}
    if isinstance(raw_matches, list):
        for item in raw_matches:
            if not isinstance(item, dict):
                continue
            label = item.get("label")
            if not isinstance(label, str):
                continue
            label = label.strip()
            if label not in batch or label in by_label:
                continue
            allowed_ids = {entry["id"]: entry for entry in candidates.get(label, [])}
            catalog_id = item.get("catalogId")
            category = item.get("suggestedCategory")
            if not isinstance(category, str) or not category.strip():
                category = None
            else:
                category = category.strip()
                if category not in allowed_categories:
                    category = None
            if isinstance(catalog_id, str) and catalog_id in allowed_ids:
                entry = allowed_ids[catalog_id]
                by_label[label] = {
                    "label": label,
                    "catalogId": catalog_id,
                    # canonical 名称由后端回填，绝不信任模型返回的名字
                    "catalogLabel": entry["label"],
                    "suggestedCategory": category or entry.get("category"),
                }
            else:
                by_label[label] = {
                    "label": label,
                    "catalogId": None,
                    "catalogLabel": None,
                    "suggestedCategory": category,
                }
    return by_label, len(by_label)


def match_labels(
    labels: List[str],
    catalog: List[Dict[str, Any]],
    *,
    contexts: Optional[Dict[str, Any]] = None,
    use_mock: bool = False,
) -> LabelMatchResult:
    if use_mock:
        return LabelMatchResult(matches=[_null_suggestion(label) for label in labels], degraded_count=len(labels))

    status = text_llm.get_text_llm_status()
    if not status["api_key_configured"] or not status["base_url"] or not status["model"]:
        raise LabelMatcherError("文本模型服务未配置：请设置 TEXT_LLM_BASE_URL / TEXT_LLM_API_KEY / TEXT_LLM_MODEL")

    contexts = contexts or {}
    started_at = time.monotonic()
    deadline = started_at + TOTAL_BUDGET_SECONDS
    candidates = {label: rank_candidates(label, contexts.get(label), catalog) for label in labels}
    allowed_categories = {entry["category"] for entry in catalog if entry.get("category")}
    allowed_categories.update(
        context["reportCategory"] for context in contexts.values() if context.get("reportCategory")
    )

    results: Dict[str, Dict[str, Any]] = {}
    processed = 0
    batches = 0
    empty_responses = 0
    usage_prompt = 0
    usage_completion = 0
    usage_unknown = 0
    errors: List[TextLLMError] = []

    pending = list(labels)
    while pending:
        if time.monotonic() >= deadline:
            break
        batch = _shrink_batch(pending[:BATCH_SIZE], candidates, contexts)
        pending = pending[len(batch):]
        batches += 1
        outcome = _call_batch(
            batch, candidates, contexts, allowed_categories,
            deadline=deadline, max_tokens=BASE_MAX_TOKENS, errors=errors,
        )
        if outcome is None:
            empty_responses += 1
            continue
        by_label, handled, usage = outcome
        results.update(by_label)
        processed += handled
        if usage is None:
            usage_unknown += 1
        else:
            usage_prompt += int(usage.get("prompt_tokens") or 0)
            usage_completion += int(usage.get("completion_tokens") or 0)

    matches = [results.get(label) or _null_suggestion(label) for label in labels]
    elapsed = time.monotonic() - started_at
    degraded = len(labels) - processed

    # 全军覆没才上抛（前端据此降级手动命名）；部分成功不阻塞已有建议
    if processed == 0 and errors:
        raise LabelMatcherError(str(errors[0]))
    if processed == 0 and empty_responses:
        raise LabelMatcherError("文本模型未返回可解析内容")

    logger.info(
        "label_match_done labels=%d processed=%d degraded=%d batches=%d empty=%d elapsed_sec=%.2f "
        "prompt_tokens=%s completion_tokens=%s usage_unknown_batches=%d",
        len(labels), processed, degraded, batches, empty_responses, elapsed,
        usage_prompt or "unknown", usage_completion or "unknown", usage_unknown,
    )
    return LabelMatchResult(
        matches=matches,
        processed_count=processed,
        degraded_count=degraded,
        batch_count=batches,
        empty_response_count=empty_responses,
        elapsed_sec=elapsed,
        usage_totals={
            "prompt_tokens": usage_prompt,
            "completion_tokens": usage_completion,
            "unknown_batches": usage_unknown,
        },
    )


def _call_batch(
    batch: List[str],
    candidates: Dict[str, List[Dict[str, Any]]],
    contexts: Dict[str, Any],
    allowed_categories: set,
    *,
    deadline: float,
    max_tokens: int,
    errors: List[TextLLMError],
    retried_transient: bool = False,
    retried_budget: bool = False,
):
    """单批调用；上下文溢出按 5→2→1 拆批，瞬时错误在剩余预算内退避重试一次。

    返回 None 表示该批降级；否则返回 (按 label 的结果, 已处理数, usage)。
    """
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None

    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": _build_user_message(batch, candidates, contexts)},
    ]
    timeout = min(text_llm.get_text_llm_status()["timeout_sec"], remaining)
    try:
        completion = text_llm.complete_json(messages, max_tokens=max_tokens, timeout_seconds=timeout)
    except TextLLMContextOverflow:
        if len(batch) == 1:
            return {}, 0, None
        mid = max(1, len(batch) // 2)
        merged: Dict[str, Dict[str, Any]] = {}
        handled = 0
        for part in (batch[:mid], batch[mid:]):
            sub = _call_batch(
                part, candidates, contexts, allowed_categories,
                deadline=deadline, max_tokens=max_tokens, errors=errors,
                retried_transient=retried_transient, retried_budget=retried_budget,
            )
            if sub:
                merged.update(sub[0])
                handled += sub[1]
        return merged, handled, None
    except (TextLLMEmptyContent, TextLLMTruncated):
        # 关思考失败/截断：在剩余预算内提高输出预算重试一次，绝不解析半截 JSON
        if not retried_budget and max_tokens < THINKING_RETRY_MAX_TOKENS and deadline - time.monotonic() > 1:
            return _call_batch(
                batch, candidates, contexts, allowed_categories,
                deadline=deadline, max_tokens=THINKING_RETRY_MAX_TOKENS, errors=errors,
                retried_transient=retried_transient, retried_budget=True,
            )
        return None
    except TextLLMRetryable as exc:
        if not retried_transient and deadline - time.monotonic() > RETRY_BACKOFF_SECONDS + 1:
            time.sleep(RETRY_BACKOFF_SECONDS)
            return _call_batch(
                batch, candidates, contexts, allowed_categories,
                deadline=deadline, max_tokens=max_tokens, errors=errors,
                retried_transient=True, retried_budget=retried_budget,
            )
        errors.append(exc)
        logger.warning("label_match_batch_failed labels=%d reason=%s", len(batch), type(exc).__name__)
        return None
    except TextLLMError as exc:
        errors.append(exc)
        logger.warning("label_match_batch_error labels=%d reason=%s", len(batch), type(exc).__name__)
        return None

    from parser.vision_engine import _extract_first_json_object

    json_text = _extract_first_json_object(completion.content)
    if json_text is None:
        return None
    try:
        parsed = json.loads(json_text)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    by_label, handled = _reconcile(batch, parsed.get("matches"), candidates, allowed_categories)
    return by_label, handled, completion.usage