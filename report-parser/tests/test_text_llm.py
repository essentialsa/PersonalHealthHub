"""text_llm 单测：TEXT_LLM_* 配置隔离、请求构造、错误与空响应处理（不访问真实模型）。"""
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
    "OCR_LLM_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "LLM_API_KEY",
)


def make_client(monkeypatch, **env):
    for key in TEXT_KEYS + VISION_KEYS:
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    import importlib
    from parser import text_llm
    importlib.reload(text_llm)
    return text_llm


def ok_response(content, *, finish_reason="stop", usage=None, reasoning=None):
    message = {"content": content}
    if reasoning is not None:
        message["reasoning_content"] = reasoning

    class R:
        status_code = 200
        text = ""

        def json(self):
            return {
                "choices": [{"message": message, "finish_reason": finish_reason}],
                "usage": usage,
            }
    return R()


BASE_ENV = {
    "TEXT_LLM_BASE_URL": "https://text.example.com/v1",
    "TEXT_LLM_API_KEY": "text-key",
    "TEXT_LLM_MODEL": "qwen-test",
}
MESSAGES = [{"role": "user", "content": "return {}"}]


def test_missing_text_config_raises_and_never_falls_back_to_vision(monkeypatch):
    tl = make_client(monkeypatch, VISION_LLM_API_KEY="vision-key", VISION_LLM_BASE_URL="https://vision.example.com/v1")
    with pytest.raises(tl.TextLLMError) as exc:
        tl.complete_json(MESSAGES)
    assert "TEXT_LLM" in str(exc.value)


def test_uses_text_config_not_vision(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"url": url, "headers": headers, "body": json, "timeout": timeout})
        return ok_response('{"ok": true}')

    tl = make_client(
        monkeypatch,
        VISION_LLM_API_KEY="vision-key",
        VISION_LLM_BASE_URL="https://vision.example.com/v1",
        VISION_LLM_MODEL="glm-4v-flash",
        **BASE_ENV,
    )
    monkeypatch.setattr(tl.httpx, "post", fake_post)
    result = tl.complete_json(MESSAGES)

    assert captured["url"] == "https://text.example.com/v1/chat/completions"
    assert captured["headers"]["Authorization"] == "Bearer text-key"
    assert captured["body"]["model"] == "qwen-test"
    assert captured["body"]["temperature"] == 0
    assert "vision" not in captured["url"]
    assert result.content == '{"ok": true}'


def test_base_url_trailing_slash_joins_once(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured["url"] = url
        return ok_response("{}")

    tl = make_client(monkeypatch, **{**BASE_ENV, "TEXT_LLM_BASE_URL": "https://text.example.com/v1/"})
    monkeypatch.setattr(tl.httpx, "post", fake_post)
    tl.complete_json(MESSAGES)
    assert captured["url"] == "https://text.example.com/v1/chat/completions"


def test_response_format_json_object_always_sent(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured["body"] = json
        return ok_response("{}")

    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", fake_post)
    tl.complete_json(MESSAGES)
    assert captured["body"]["response_format"] == {"type": "json_object"}
    # 不得照搬 DeepSeek 的 thinking 字段
    assert "thinking" not in captured["body"]
    assert "chat_template_kwargs" not in captured["body"]


def test_disable_thinking_sends_chat_template_kwargs(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured["body"] = json
        return ok_response("{}")

    tl = make_client(monkeypatch, **BASE_ENV, TEXT_LLM_DISABLE_THINKING="true")
    monkeypatch.setattr(tl.httpx, "post", fake_post)
    tl.complete_json(MESSAGES)
    assert captured["body"]["chat_template_kwargs"] == {"enable_thinking": False}
    assert "thinking" not in captured["body"]


def test_usage_and_finish_reason_returned(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV)
    usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: ok_response("{}", usage=usage))
    result = tl.complete_json(MESSAGES)
    assert result.usage == usage
    assert result.finish_reason == "stop"


def test_missing_usage_is_unknown_not_zero(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: ok_response("{}", usage=None))
    result = tl.complete_json(MESSAGES)
    assert result.usage is None


def test_empty_content_raises(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: ok_response("   "))
    with pytest.raises(tl.TextLLMEmptyContent):
        tl.complete_json(MESSAGES)


def test_reasoning_only_without_content_raises_empty(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: ok_response("", reasoning="思考中..."))
    with pytest.raises(tl.TextLLMEmptyContent):
        tl.complete_json(MESSAGES)


def test_length_truncation_raises_truncated(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: ok_response('{"matches": [{"label"', finish_reason="length"))
    with pytest.raises(tl.TextLLMTruncated):
        tl.complete_json(MESSAGES)


def test_empty_choices_raises(monkeypatch):
    class R:
        status_code = 200
        text = ""

        def json(self):
            return {"choices": []}

    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: R())
    with pytest.raises(tl.TextLLMError):
        tl.complete_json(MESSAGES)


def test_auth_failure_maps_to_user_message(monkeypatch):
    class R:
        status_code = 401
        text = "Invalid API Key"

    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: R())
    with pytest.raises(tl.TextLLMError) as exc:
        tl.complete_json(MESSAGES)
    assert "鉴权" in str(exc.value)


def test_retryable_statuses_flagged(monkeypatch):
    for status in (429, 500, 503):
        class R:
            status_code = status
            text = "err"

        tl = make_client(monkeypatch, **BASE_ENV)
        monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: R())
        with pytest.raises(tl.TextLLMRetryable):
            tl.complete_json(MESSAGES)


def test_client_error_not_retryable(monkeypatch):
    class R:
        status_code = 400
        text = "bad request"

    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: R())
    with pytest.raises(tl.TextLLMError) as exc:
        tl.complete_json(MESSAGES)
    assert not isinstance(exc.value, tl.TextLLMRetryable)


def test_network_error_is_retryable(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV)

    def boom(*a, **k):
        raise tl.httpx.ConnectError("down")

    monkeypatch.setattr(tl.httpx, "post", boom)
    with pytest.raises(tl.TextLLMRetryable):
        tl.complete_json(MESSAGES)


def test_timeout_is_retryable(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV)

    def boom(*a, **k):
        raise tl.httpx.TimeoutException("slow")

    monkeypatch.setattr(tl.httpx, "post", boom)
    with pytest.raises(tl.TextLLMRetryable):
        tl.complete_json(MESSAGES)


def test_timeout_argument_overrides_config(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured["timeout"] = timeout
        return ok_response("{}")

    tl = make_client(monkeypatch, **BASE_ENV, TEXT_LLM_TIMEOUT_SECONDS="30")
    monkeypatch.setattr(tl.httpx, "post", fake_post)
    tl.complete_json(MESSAGES, timeout_seconds=7.5)
    assert captured["timeout"] == 7.5


def test_max_tokens_argument_overrides_config(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured["body"] = json
        return ok_response("{}")

    tl = make_client(monkeypatch, **BASE_ENV, TEXT_LLM_MAX_TOKENS="1024")
    monkeypatch.setattr(tl.httpx, "post", fake_post)
    tl.complete_json(MESSAGES, max_tokens=1536)
    assert captured["body"]["max_tokens"] == 1536


def test_error_body_not_logged(monkeypatch, caplog):
    class R:
        status_code = 400
        text = "SECRET-PATIENT-LABEL-UREA"

    tl = make_client(monkeypatch, **BASE_ENV)
    monkeypatch.setattr(tl.httpx, "post", lambda *a, **k: R())
    with caplog.at_level("DEBUG"):
        with pytest.raises(tl.TextLLMError):
            tl.complete_json(MESSAGES)
    assert "SECRET-PATIENT-LABEL-UREA" not in caplog.text


def test_status_reports_text_config(monkeypatch):
    tl = make_client(monkeypatch, **BASE_ENV, VISION_LLM_API_KEY="vision-key")
    status = tl.get_text_llm_status()
    assert status["api_key_configured"] is True
    assert status["base_url"] == "https://text.example.com/v1"
    assert status["model"] == "qwen-test"