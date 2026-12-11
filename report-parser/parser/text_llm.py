"""独立文本模型客户端：只读 TEXT_LLM_*，与视觉链路完全隔离。

绝不回退到 VISION_LLM_*：那会把文本请求发到视觉服务、或把 Qwen 凭证发给视觉模型地址。
模型只做建议，调用方负责人工确认与白名单校验。
"""
import logging
import os
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

import httpx

logger = logging.getLogger("medical-report-text-llm")

DEFAULT_TIMEOUT_SECONDS = 30.0
DEFAULT_MAX_TOKENS = 1024


class TextLLMError(RuntimeError):
    """文本模型调用失败，message 面向用户（中文），不含 provider 响应体。"""


class TextLLMRetryable(TextLLMError):
    """瞬时错误（网络、超时、429、5xx）：调用方可在剩余预算内重试一次。"""


class TextLLMEmptyContent(TextLLMError):
    """content 为空（含只有 reasoning_content 的情况）。"""


class TextLLMTruncated(TextLLMError):
    """finish_reason=length：输出被截断，不得解析半截 JSON。"""


class TextLLMContextOverflow(TextLLMError):
    """prompt 超出模型上下文：调用方应拆小批次，不重试同样大小的请求。"""


@dataclass
class TextCompletion:
    content: str
    finish_reason: Optional[str]
    usage: Optional[Dict[str, Any]]
    elapsed_sec: float


def _env(name: str) -> Optional[str]:
    value = os.getenv(name, "").strip()
    return value or None


def _env_float(name: str, default: float) -> float:
    raw = _env(name)
    if raw is None:
        return default
    try:
        parsed = float(raw)
    except ValueError:
        return default
    return parsed if parsed > 0 else default


def _env_int(name: str, default: int) -> int:
    raw = _env(name)
    if raw is None:
        return default
    try:
        parsed = int(raw)
    except ValueError:
        return default
    return parsed if parsed > 0 else default


def get_text_llm_status() -> Dict[str, Any]:
    return {
        "api_key_configured": bool(_env("TEXT_LLM_API_KEY")),
        "base_url": (_env("TEXT_LLM_BASE_URL") or "").rstrip("/"),
        "model": _env("TEXT_LLM_MODEL") or "",
        "timeout_sec": _env_float("TEXT_LLM_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS),
        "max_tokens": _env_int("TEXT_LLM_MAX_TOKENS", DEFAULT_MAX_TOKENS),
        "disable_thinking": (_env("TEXT_LLM_DISABLE_THINKING") or "").lower() == "true",
    }


_CONTEXT_OVERFLOW_MARKERS = ("exceeds the available context", "context size", "n_ctx", "too many tokens", "context length")


def _looks_like_context_overflow(response: "httpx.Response") -> bool:
    """只匹配固定的容量错误措辞，不把 body 写进日志或错误消息。"""
    try:
        text = response.text[:2000].lower()
    except Exception:
        return False
    return any(marker in text for marker in _CONTEXT_OVERFLOW_MARKERS)


def complete_json(
    messages: List[Dict[str, str]],
    *,
    max_tokens: Optional[int] = None,
    timeout_seconds: Optional[float] = None,
) -> TextCompletion:
    """调用 /chat/completions 要求 JSON object 输出，返回 content/finish_reason/usage。

    usage 缺失记为 None（unknown），不记为 0。日志只含 model、状态码、耗时与 usage。
    """
    base_url = (_env("TEXT_LLM_BASE_URL") or "").rstrip("/")
    api_key = _env("TEXT_LLM_API_KEY")
    model = _env("TEXT_LLM_MODEL")
    if not base_url or not api_key or not model:
        raise TextLLMError("文本模型服务未配置：请设置 TEXT_LLM_BASE_URL / TEXT_LLM_API_KEY / TEXT_LLM_MODEL")

    body: Dict[str, Any] = {
        "model": model,
        "temperature": 0,
        "max_tokens": max_tokens if max_tokens is not None else _env_int("TEXT_LLM_MAX_TOKENS", DEFAULT_MAX_TOKENS),
        "messages": messages,
        "response_format": {"type": "json_object"},
    }
    if (_env("TEXT_LLM_DISABLE_THINKING") or "").lower() == "true":
        body["chat_template_kwargs"] = {"enable_thinking": False}

    timeout = timeout_seconds if timeout_seconds is not None else _env_float("TEXT_LLM_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS)
    started_at = time.monotonic()
    try:
        response = httpx.post(
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json=body,
            timeout=timeout,
        )
    except httpx.TimeoutException as exc:
        logger.warning("text_llm_timeout model=%s elapsed_sec=%.2f", model, time.monotonic() - started_at)
        raise TextLLMRetryable("文本模型响应超时，请稍后重试") from exc
    except httpx.HTTPError as exc:
        logger.warning("text_llm_network_error model=%s elapsed_sec=%.2f", model, time.monotonic() - started_at)
        raise TextLLMRetryable("无法连接文本模型服务，请检查网络后重试") from exc

    elapsed = time.monotonic() - started_at
    status_code = response.status_code
    if status_code in (401, 403):
        logger.warning("text_llm_auth_error model=%s status=%s", model, status_code)
        raise TextLLMError("文本模型鉴权失败：请检查 TEXT_LLM_API_KEY 是否正确")
    if status_code == 429:
        logger.warning("text_llm_rate_limited model=%s status=429", model)
        raise TextLLMRetryable("文本模型限流或额度不足，请稍后重试")
    if status_code >= 500:
        logger.warning("text_llm_server_error model=%s status=%s", model, status_code)
        raise TextLLMRetryable(f"文本模型服务异常（HTTP {status_code}），请稍后重试")
    if status_code >= 400:
        # 不回显 provider body：其中可能含指标名等健康相关信息。
        # 上下文溢出只用于决定拆批，用固定的错误类型而非解析 body 文本。
        if status_code == 400 and _looks_like_context_overflow(response):
            logger.warning("text_llm_context_overflow model=%s status=400", model)
            raise TextLLMContextOverflow("请求超出模型上下文长度")
        logger.warning("text_llm_client_error model=%s status=%s", model, status_code)
        raise TextLLMError(f"文本模型返回错误（HTTP {status_code}），请稍后重试")

    try:
        payload = response.json()
    except ValueError as exc:
        raise TextLLMError("文本模型返回数据格式错误") from exc

    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise TextLLMError("文本模型返回数据格式错误")
    choice = choices[0]
    message = choice.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, list):
        content = "\n".join(
            item.get("text", "") if isinstance(item, dict) else str(item)
            for item in content
        )
    finish_reason = choice.get("finish_reason")
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        usage = None

    logger.info(
        "text_llm_done model=%s status=%s finish=%s elapsed_sec=%.2f prompt_tokens=%s completion_tokens=%s",
        model, status_code, finish_reason, elapsed,
        (usage or {}).get("prompt_tokens", "unknown"),
        (usage or {}).get("completion_tokens", "unknown"),
    )

    if not isinstance(content, str) or not content.strip():
        raise TextLLMEmptyContent("文本模型未返回可解析内容")
    if finish_reason == "length":
        raise TextLLMTruncated("文本模型输出被截断")

    return TextCompletion(content=content, finish_reason=finish_reason, usage=usage, elapsed_sec=elapsed)