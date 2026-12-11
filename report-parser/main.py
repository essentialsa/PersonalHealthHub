"""体检报告解析服务 - FastAPI 薄代理（多模态大模型直读）。"""
from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, field_validator
from typing import List, Optional
import json
import logging
import os
import time
from threading import Lock

from parser.vision_engine import VisionEngine, VisionEngineError, get_vision_status
from parser.label_matcher import LabelMatcherError, get_label_matcher_status, match_labels

app = FastAPI(title="Medical Report Parser", version="2.0.0")

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO").upper())
logger = logging.getLogger("medical-report-parser")

# CORS - 默认允许本地开发 + 已部署前端域名。
ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv(
        "ALLOWED_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173,https://health-data-mgmt.vercel.app",
    ).split(",")
    if origin.strip()
]
ALLOW_ALL_ORIGINS = "*" in ALLOWED_ORIGINS
ALLOW_CREDENTIALS = os.getenv(
    "CORS_ALLOW_CREDENTIALS",
    "false" if ALLOW_ALL_ORIGINS else "true",
).lower() == "true"

if ALLOW_ALL_ORIGINS and ALLOW_CREDENTIALS:
    ALLOW_CREDENTIALS = False

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if ALLOW_ALL_ORIGINS else ALLOWED_ORIGINS,
    allow_credentials=ALLOW_CREDENTIALS,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

USE_MOCK = os.getenv("USE_MOCK", "false").lower() == "true"
engine: Optional[VisionEngine] = None
engine_lock = Lock()


def get_engine() -> VisionEngine:
    global engine
    if engine is None:
        with engine_lock:
            if engine is None:
                engine = VisionEngine(use_mock=USE_MOCK)
    return engine


class ExtractedIndicator(BaseModel):
    rawLabel: str
    value: float
    unit: str
    referenceRange: Optional[str] = None
    reportCategory: Optional[str] = None
    abnormalFlag: Optional[str] = None
    pageIndex: int


MAX_MATCH_LABELS = 100
MAX_MATCH_CATALOG = 2000
MAX_MATCH_ALIASES = 20
MAX_LABEL_CHARS = 200
MAX_UNIT_CHARS = 32
MAX_CATEGORY_CHARS = 64


class LabelMatchContext(BaseModel):
    """未匹配 label 的判别上下文；仅在 cluster 内一致时由前端发送。"""
    label: str
    unit: Optional[str] = None
    reportCategory: Optional[str] = None


class LabelMatchCatalogEntry(BaseModel):
    id: str
    label: str
    unit: Optional[str] = None
    category: Optional[str] = None
    aliases: Optional[List[str]] = None


class LabelMatchSuggestion(BaseModel):
    label: str
    catalogId: Optional[str] = None
    catalogLabel: Optional[str] = None
    suggestedCategory: Optional[str] = None


class LabelMatchRequest(BaseModel):
    labels: List[str]
    catalog: List[LabelMatchCatalogEntry]
    labelContexts: Optional[List[LabelMatchContext]] = None

    @field_validator("catalog", mode="before")
    @classmethod
    def _drop_incomplete_entries(cls, value):
        # 旧调用方可能混入缺 id/label 的条目：沿用既有过滤语义而非整单报错
        if not isinstance(value, list):
            return value
        return [
            entry for entry in value
            if isinstance(entry, dict)
            and str(entry.get("id") or "").strip()
            and str(entry.get("label") or "").strip()
        ]


class LabelMatchResponse(BaseModel):
    matches: List[LabelMatchSuggestion]


class ParseResponse(BaseModel):
    success: bool
    pageCount: int
    parsedRange: Optional[List[int]] = None
    totalPages: Optional[int] = None
    reportDate: Optional[str] = None
    tables: List[dict]
    indicators: List[ExtractedIndicator]
    markdown: str
    error: Optional[str] = None


@app.get("/api/health")
async def health_check():
    """深度检查：确认渲染依赖（PyMuPDF）可导入与模型配置状态。"""
    status = get_vision_status()
    pymupdf_ready = True
    import_error: Optional[str] = None
    try:
        import pymupdf  # noqa: F401
    except ImportError:
        try:
            import fitz  # noqa: F401
        except Exception as exc:  # pragma: no cover
            pymupdf_ready = False
            import_error = str(exc)
    if not pymupdf_ready:
        raise HTTPException(
            status_code=503,
            detail={
                "message": "PDF 渲染依赖不可用：缺少 PyMuPDF",
                "engine": status["engine"],
                "import_error": import_error,
            },
        )
    return {
        "status": "ok",
        "model": status["engine"],
        "mock_mode": USE_MOCK,
        "ocr_ready": True,
        "engine_initialized": engine is not None,
        "capabilities": ["reportCategory", "suggestedCategory", "parallel-pages"],
        "vision_llm": {
            "api_key_configured": status["api_key_configured"],
            "base_url": status["base_url"],
            "model": status["model"],
            "fallback_model": status.get("fallback_model"),
            "fallback_base_url": status.get("fallback_base_url"),
            "fallback_api_key_configured": status.get("fallback_api_key_configured"),
            "timeout_sec": status["timeout_sec"],
        },
    }


@app.get("/api/healthz")
async def service_health_check():
    """Render 健康检查：只验证进程存活与依赖可导入，不访问模型服务。"""
    status = get_vision_status()
    try:
        import pymupdf  # noqa: F401
    except ImportError:
        try:
            import fitz  # noqa: F401
        except Exception as exc:  # pragma: no cover
            raise HTTPException(
            status_code=503,
            detail={
                "message": "PDF 渲染依赖不可用",
                "engine": status["engine"],
                "import_error": str(exc),
            },
        )
    return {
        "status": "ok",
        "ocr_ready": True,
        "model": status["engine"],
        "engine_initialized": engine is not None,
        "mock_mode": USE_MOCK,
        "vision_llm_api_key_configured": status["api_key_configured"],
    }


@app.get("/api/ocr-readyz")
async def ocr_ready_check():
    """手动深度检查：显式初始化引擎并校验模型配置，仅用于排障。"""
    status = get_vision_status()
    try:
        loaded_engine = get_engine()
        loaded_engine.refresh_config()
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "message": "解析引擎初始化失败",
                "engine": status["engine"],
                "error": str(exc),
            },
        ) from exc
    return {
        "status": "ok",
        "ocr_ready": True,
        "model": status["engine"],
        "engine_initialized": True,
        "vision_llm": {
            "api_key_configured": status["api_key_configured"],
            "base_url": status["base_url"],
            "model": status["model"],
            "fallback_model": status.get("fallback_model"),
            "fallback_base_url": status.get("fallback_base_url"),
            "fallback_api_key_configured": status.get("fallback_api_key_configured"),
        },
    }


@app.post("/api/parse")
async def parse_report(file: UploadFile = File(...), page_range: Optional[str] = Form(None), stream: int = Query(0)):
    """解析体检报告 PDF/图片：图片直发多模态大模型。

    stream=1 时以 SSE（text/event-stream）流式返回进度：
    每个事件序列化为 `data: {json}\n\n`（chunk_done / done / error）。
    stream=0（默认）行为与原来完全一致（JSON）。
    """
    started_at = time.perf_counter()
    allowed_types = ["application/pdf", "image/jpeg", "image/png", "image/jpg"]
    filename = (file.filename or "").lower()
    content_type = (file.content_type or "").lower()
    allowed_ext = (".pdf", ".jpg", ".jpeg", ".png")
    if content_type not in allowed_types and not filename.endswith(allowed_ext):
        raise HTTPException(status_code=400, detail="不支持的文件类型")

    content = await file.read()
    if len(content) > 50 * 1024 * 1024:  # 50MB
        raise HTTPException(status_code=400, detail="文件大小超过 50MB 限制")
    if len(content) < 100:
        raise HTTPException(status_code=400, detail="文件内容为空或已损坏，请重新上传")

    if stream == 1:
        name = file.filename or "unknown"

        def event_stream():
            # parse_pdf_stream 是同步生成器，在 threadpool 中按 chunk 迭代；
            # error 事件已包含失败信息，这里不再抛 HTTP 异常
            for event in get_engine().parse_pdf_stream(content, name, page_range):
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

        return StreamingResponse(event_stream(), media_type="text/event-stream")

    try:
        logger.info(
            "parse_start filename=%s content_type=%s size_bytes=%d engine=multimodal-vision",
            file.filename or "unknown",
            content_type or "unknown",
            len(content),
        )
        result = get_engine().parse_pdf(content, file.filename or "unknown", page_range)
        logger.info(
            "parse_done filename=%s success=%s elapsed_sec=%.2f page_count=%s indicator_count=%s",
            file.filename or "unknown",
            result.get("success"),
            time.perf_counter() - started_at,
            result.get("pageCount"),
            len(result.get("indicators", [])),
        )
        return result
    except VisionEngineError as e:
        logger.error(
            "parse_vision_error filename=%s elapsed_sec=%.2f error=%s",
            file.filename or "unknown",
            time.perf_counter() - started_at,
            e,
        )
        raise HTTPException(status_code=502, detail=str(e))
    except Exception as e:
        logger.exception(
            "parse_exception filename=%s elapsed_sec=%.2f",
            file.filename or "unknown",
            time.perf_counter() - started_at,
        )
        raise HTTPException(status_code=500, detail=f"解析失败: {str(e)}")


def _clip(value: Optional[str], limit: int) -> Optional[str]:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed[:limit] or None


@app.post("/api/match-labels", response_model=LabelMatchResponse)
async def match_indicator_labels(request: LabelMatchRequest):
    """未匹配指标的文本模型语义匹配：返回建议映射，前端仍需人工确认。"""
    labels = [label.strip() for label in request.labels if isinstance(label, str) and label.strip()]
    if not labels:
        raise HTTPException(status_code=400, detail="labels 不能为空")
    if len(labels) > MAX_MATCH_LABELS:
        raise HTTPException(status_code=400, detail=f"labels 数量超过上限（{MAX_MATCH_LABELS}）")
    if any(len(label) > MAX_LABEL_CHARS for label in labels):
        raise HTTPException(status_code=400, detail=f"单个 label 长度超过上限（{MAX_LABEL_CHARS}）")
    if len(request.catalog) > MAX_MATCH_CATALOG:
        raise HTTPException(status_code=400, detail=f"catalog 数量超过上限（{MAX_MATCH_CATALOG}）")

    catalog = [
        {
            "id": entry.id.strip(),
            "label": entry.label.strip(),
            "unit": _clip(entry.unit, MAX_UNIT_CHARS),
            "category": _clip(entry.category, MAX_CATEGORY_CHARS),
            "aliases": [
                alias.strip()[:MAX_LABEL_CHARS]
                for alias in (entry.aliases or [])[:MAX_MATCH_ALIASES]
                if isinstance(alias, str) and alias.strip()
            ],
        }
        for entry in request.catalog
    ]
    if not catalog:
        raise HTTPException(status_code=400, detail="catalog 不能为空")
    if any(len(entry["label"]) > MAX_LABEL_CHARS for entry in catalog):
        raise HTTPException(status_code=400, detail=f"catalog label 长度超过上限（{MAX_LABEL_CHARS}）")

    requested = set(labels)
    contexts = {}
    for context in request.labelContexts or []:
        label = context.label.strip()
        if label in requested and label not in contexts:
            contexts[label] = {
                "unit": _clip(context.unit, MAX_UNIT_CHARS),
                "reportCategory": _clip(context.reportCategory, MAX_CATEGORY_CHARS),
            }

    started_at = time.perf_counter()
    try:
        # USE_MOCK 由视觉配置驱动（start_local.sh 无视觉 Key 时置 true），
        # 不能连带停用独立配置的文本模型：只在 TEXT_LLM_* 缺失时才走 mock。
        text_status = get_label_matcher_status()
        text_configured = bool(
            text_status["api_key_configured"] and text_status["base_url"] and text_status["model"]
        )
        result = match_labels(labels, catalog, contexts=contexts, use_mock=USE_MOCK and not text_configured)
        logger.info(
            "match_labels_done labels=%d catalog=%d matches=%d processed=%d degraded=%d elapsed_sec=%.2f",
            len(labels), len(catalog), len(result.matches),
            result.processed_count, result.degraded_count, time.perf_counter() - started_at,
        )
        return {"matches": result.matches}
    except LabelMatcherError as e:
        logger.error("match_labels_error elapsed_sec=%.2f error=%s", time.perf_counter() - started_at, e)
        raise HTTPException(status_code=502, detail=str(e))
    except Exception as e:
        logger.exception("match_labels_exception elapsed_sec=%.2f", time.perf_counter() - started_at)
        raise HTTPException(status_code=500, detail=f"匹配失败: {str(e)}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
