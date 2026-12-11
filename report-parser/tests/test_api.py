"""API 测试"""
import os
import pytest
from fastapi.testclient import TestClient

os.environ["USE_MOCK"] = "true"

from main import app

client = TestClient(app)


def test_health_check():
    response = client.get("/api/health")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"
    assert data["engine_initialized"] is False


def test_healthz_is_lightweight():
    response = client.get("/api/healthz")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"
    assert data["ocr_ready"] is True
    assert data["engine_initialized"] is False


def test_parse_report_mock():
    # 使用 mock 文件测试
    import io
    response = client.post(
        "/api/parse",
        files={"file": ("test.pdf", io.BytesIO(b"fake pdf content" + b"\x00" * 2000), "application/pdf")}
    )
    assert response.status_code == 200
    data = response.json()
    assert data["success"] is True
    assert len(data["indicators"]) > 0
    labels = {item["rawLabel"] for item in data["indicators"]}
    assert "收缩压" in labels


def test_parse_report_stream_sse():
    """stream=1：返回 text/event-stream，SSE 事件序列以 done 结束。"""
    import io
    import json
    response = client.post(
        "/api/parse?stream=1",
        files={"file": ("test.pdf", io.BytesIO(b"fake pdf content" + b"\x00" * 2000), "application/pdf")},
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    frames = [f for f in response.text.split("\n\n") if f.startswith("data: ")]
    events = [json.loads(frame[len("data: "):]) for frame in frames]
    assert len(events) >= 1
    assert events[-1]["event"] == "done"
    assert all(e["event"] in ("chunk_done", "done", "error") for e in events)
    assert events[-1]["result"]["success"] is True
    assert len(events[-1]["result"]["indicators"]) > 0


def test_parse_report_default_is_json():
    """不带 stream 参数：仍返回 JSON（行为不变）。"""
    import io
    response = client.post(
        "/api/parse",
        files={"file": ("test.pdf", io.BytesIO(b"fake pdf content" + b"\x00" * 2000), "application/pdf")},
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/json")
    assert response.json()["success"] is True


def test_parse_report_file_too_large():
    import io
    large_content = b"x" * (51 * 1024 * 1024)  # 51MB
    response = client.post(
        "/api/parse",
        files={"file": ("large.pdf", io.BytesIO(large_content), "application/pdf")}
    )
    assert response.status_code == 400


# ── /api/match-labels 契约 ──

CATALOG = [{"id": "renal::urea", "label": "尿素"}]


def test_match_labels_legacy_request_without_contexts_still_works():
    response = client.post("/api/match-labels", json={"labels": ["UREA"], "catalog": CATALOG})
    assert response.status_code == 200
    assert response.json() == {
        "matches": [{"label": "UREA", "catalogId": None, "catalogLabel": None, "suggestedCategory": None}]
    }


def test_match_labels_accepts_contexts_and_catalog_metadata():
    response = client.post("/api/match-labels", json={
        "labels": ["UREA"],
        "labelContexts": [{"label": "UREA", "unit": "mmol/L", "reportCategory": "血液生化"}],
        "catalog": [{"id": "renal::urea", "label": "尿素", "unit": "mmol/L",
                     "category": "肾功能", "aliases": ["UREA", "尿素氮"]}],
    })
    assert response.status_code == 200
    assert response.json()["matches"][0]["label"] == "UREA"


def test_match_labels_one_output_per_input_in_order():
    response = client.post("/api/match-labels", json={"labels": ["B", "A", "C"], "catalog": CATALOG})
    assert [m["label"] for m in response.json()["matches"]] == ["B", "A", "C"]


def test_match_labels_rejects_empty_labels():
    assert client.post("/api/match-labels", json={"labels": [], "catalog": CATALOG}).status_code == 400


def test_match_labels_rejects_empty_catalog():
    assert client.post("/api/match-labels", json={"labels": ["UREA"], "catalog": []}).status_code == 400


def test_match_labels_drops_catalog_entries_missing_id_or_label():
    response = client.post("/api/match-labels", json={
        "labels": ["UREA"],
        "catalog": [{"id": "", "label": "无id"}, {"id": "x", "label": ""}, *CATALOG],
    })
    assert response.status_code == 200


def test_match_labels_all_invalid_catalog_entries_is_400():
    response = client.post("/api/match-labels", json={
        "labels": ["UREA"], "catalog": [{"id": "", "label": ""}],
    })
    assert response.status_code == 400


def test_match_labels_rejects_over_100_labels():
    response = client.post("/api/match-labels", json={
        "labels": [f"L{i}" for i in range(101)], "catalog": CATALOG,
    })
    assert response.status_code == 400


def test_match_labels_rejects_over_2000_catalog_entries():
    response = client.post("/api/match-labels", json={
        "labels": ["UREA"],
        "catalog": [{"id": f"c{i}", "label": f"指标{i}"} for i in range(2001)],
    })
    assert response.status_code == 400


def test_match_labels_rejects_overlong_label():
    response = client.post("/api/match-labels", json={"labels": ["x" * 201], "catalog": CATALOG})
    assert response.status_code == 400


def test_match_labels_rejects_wrong_types():
    assert client.post("/api/match-labels", json={"labels": "UREA", "catalog": CATALOG}).status_code == 422
    assert client.post("/api/match-labels", json={"labels": ["UREA"], "catalog": ["not-an-object"]}).status_code == 400


def test_match_labels_response_fields_are_typed_nulls():
    body = client.post("/api/match-labels", json={"labels": ["UREA"], "catalog": CATALOG}).json()
    suggestion = body["matches"][0]
    assert set(suggestion) == {"label", "catalogId", "catalogLabel", "suggestedCategory"}
    assert suggestion["catalogId"] is None
    assert suggestion["catalogLabel"] is None


def test_match_labels_text_config_not_disabled_by_vision_mock(monkeypatch):
    """USE_MOCK 由视觉配置驱动，不得连带停用独立配置的文本模型。"""
    import main as main_module
    from parser import label_matcher

    monkeypatch.setattr(main_module, "USE_MOCK", True)
    monkeypatch.setenv("TEXT_LLM_BASE_URL", "https://text.example.com/v1")
    monkeypatch.setenv("TEXT_LLM_API_KEY", "text-key")
    monkeypatch.setenv("TEXT_LLM_MODEL", "qwen-test")
    seen = {}

    def fake_match(labels, catalog, *, contexts=None, use_mock=False):
        seen["use_mock"] = use_mock
        return label_matcher.LabelMatchResult(
            matches=[{"label": l, "catalogId": None, "catalogLabel": None, "suggestedCategory": None} for l in labels]
        )

    monkeypatch.setattr(main_module, "match_labels", fake_match)
    response = client.post("/api/match-labels", json={"labels": ["UREA"], "catalog": CATALOG})
    assert response.status_code == 200
    assert seen["use_mock"] is False


def test_match_labels_uses_mock_when_text_config_missing(monkeypatch):
    import main as main_module

    monkeypatch.setattr(main_module, "USE_MOCK", True)
    for key in ("TEXT_LLM_BASE_URL", "TEXT_LLM_API_KEY", "TEXT_LLM_MODEL"):
        monkeypatch.delenv(key, raising=False)
    response = client.post("/api/match-labels", json={"labels": ["UREA"], "catalog": CATALOG})
    assert response.status_code == 200
    assert response.json()["matches"][0]["catalogId"] is None
