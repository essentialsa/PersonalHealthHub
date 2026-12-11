/**
 * 体检报告解析服务 — 调用 OCR 解析 API
 */

// OCR 薄代理已随前端同域部署（Vercel Serverless），默认指向生产域名；
// Render 独立后端已下线。
const REMOTE_PARSER_ENDPOINTS = ["https://health-data-mgmt.vercel.app"];
const LOCAL_PARSER_ENDPOINTS = ["http://127.0.0.1:8000", "http://localhost:8000"];
// 与 Vercel Serverless maxDuration=60s 对齐（60s 平台硬限 + 5s 余量）
const PARSE_TIMEOUT_MS = 65000;
const HEALTH_CHECK_TIMEOUT_MS = 45000;

const isLocalBrowserPage = (): boolean => {
  if (typeof window === "undefined") {
    return false;
  }
  return ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);
};

const isLocalParserEndpoint = (value: string): boolean => {
  try {
    const url = new URL(value);
    return ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
};

const normalizeParserEndpoint = (value: string): string | null => {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
};

const collectParserEndpoints = (): string[] => {
  const allowLocalParser = isLocalBrowserPage();
  const defaultParserEndpoints = allowLocalParser
    ? [...REMOTE_PARSER_ENDPOINTS, ...LOCAL_PARSER_ENDPOINTS]
    : REMOTE_PARSER_ENDPOINTS;
  const envList = (import.meta.env.VITE_REPORT_PARSER_URLS || "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  const single = (import.meta.env.VITE_REPORT_PARSER_URL || "").trim();
  const configured = [...envList, ...(single ? [single] : [])];
  const merged = configured.length > 0 ? [...configured, ...defaultParserEndpoints] : defaultParserEndpoints;
  const deduped: string[] = [];
  for (const endpoint of merged) {
    const normalized = normalizeParserEndpoint(endpoint);
    if (!normalized || deduped.includes(normalized)) {
      continue;
    }
    if (!allowLocalParser && isLocalParserEndpoint(normalized)) {
      continue;
    }
    deduped.push(normalized);
  }
  return deduped;
};

const PARSER_ENDPOINTS = collectParserEndpoints();

type EndpointAttemptError = {
  endpoint: string;
  status?: number;
  message: string;
};

const createTimeoutError = () => new DOMException("请求超时", "AbortError");

const fetchWithTimeout = async (url: string, init: RequestInit, timeoutMs: number, externalSignal?: AbortSignal): Promise<Response> => {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort);
    }
  }
  const timer = setTimeout(() => {
    controller.abort(createTimeoutError());
  }, timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
};

const readErrorMessage = async (resp: Response): Promise<string> => {
  const text = await resp.text();
  if (!text) {
    return `HTTP ${resp.status}`;
  }
  try {
    const payload = JSON.parse(text) as { detail?: string; message?: string };
    return payload.detail || payload.message || text;
  } catch {
    return text;
  }
};

// 仅参数校验错误（422 类）重试无意义，短路降级链；其余状态码（含 400/401/403/429/5xx）继续下一端点
const isParameterValidationError = (status: number): boolean => status === 422;

const summarizeAttemptErrors = (errors: EndpointAttemptError[]): string => {
  if (errors.length === 0) {
    return "OCR 服务不可用，请检查服务状态。";
  }
  const details = errors.map(err => {
    const statusPart = typeof err.status === "number" ? ` (${err.status})` : "";
    return `${err.endpoint}${statusPart}：${err.message}`;
  });
  return `OCR 服务连接失败，已尝试：${details.join("；")}`;
};

const describeFetchError = (error: unknown, timeoutMs: number): string => {
  if (error instanceof DOMException && error.name === "AbortError") {
    return `请求超时（已等待 ${Math.round(timeoutMs / 1000)} 秒，多页或高清报告解析较慢，请稍后重试）`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "网络请求失败";
};

const createUploadFormData = (file: File): FormData => {
  const formData = new FormData();
  formData.append("file", file);
  return formData;
};

/* ── 类型定义 ── */

export interface TableCell {
  row: number;
  col: number;
  text: string;
  bbox: [number, number, number, number];
}

export interface ParsedTable {
  pageIndex: number;
  cells: TableCell[];
}

export interface ExtractedIndicator {
  rawLabel: string;
  value: number;
  unit: string;
  referenceRange?: string;
  /** 报告原生分类（如「肝功能」），未命中指标库时用于分组 */
  reportCategory?: string;
  /** 报告原始异常标记：H=偏高/↑，L=偏低/↓，正常为空 */
  abnormalFlag?: string;
  pageIndex: number;
}

export interface ParseResult {
  success: boolean;
  pageCount: number;
  reportDate?: string;
  tables: ParsedTable[];
  indicators: ExtractedIndicator[];
  markdown: string;
  /** 本次实际解析的绝对页区间（0-based 两端含）；老后端可能不返回 */
  parsedRange?: [number, number];
  /** 全文档总页数（图片为 1）；老后端可能不返回 */
  totalPages?: number;
  /** 后端复核产生的质量审查问题；后端携带时透传 */
  review?: {
    issues: {
      label: string;
      issue: string;
      suggestedValue: number | null;
      suggestedUnit: string | null;
      confidence: "high" | "medium";
    }[];
  } | null;
  /** 后端附带的标准参考范围（按指标名）；报告未携带范围时用于回填 */
  standardRanges?: { label: string; referenceRange: string }[] | null;
}

export interface ParserServiceStatus {
  online: boolean;
  endpoint?: string;
  message?: string;
  tried: string[];
  capabilities?: string[];
}

export interface MatchedIndicator extends ExtractedIndicator {
  systemId?: string;
  systemLabel?: string;
  categoryId?: string;
  matchType: 'exact' | 'fuzzy' | 'none';
  similarity?: number;
  confidence: { level: 'high' | 'medium' | 'low'; score: number; reasons: string[] };
}

/* ── API 调用 ── */

export interface ParseRequestOptions {
  /** 对话框等调用方的取消信号：abort 后在途请求立即取消 */
  signal?: AbortSignal;
  /** 分段解析进度回调：已解析页数（绝对页数，非 0 起算之外的计数）与全文档总页数（老后端为 null） */
  onProgress?: (parsedPages: number, totalPages: number | null) => void;
}

/* ── SSE 流式解析（/api/parse?stream=1） ── */

type ParseStreamEvent =
  | { event: "chunk_done"; parsed: number; total: number }
  | { event: "done"; result: ParseResult & { error?: string } }
  | { event: "error"; error: string };

/** HTTP 层失败（非 2xx）：携带 status 供调用方决定短路/降级/上抛 */
type SegmentHttpError = Error & { status: number };

const createSegmentHttpError = (status: number, message: string): SegmentHttpError => {
  const error = new Error(message) as SegmentHttpError;
  error.status = status;
  return error;
};

const isSegmentHttpError = (error: unknown): error is SegmentHttpError =>
  error instanceof Error && typeof (error as SegmentHttpError).status === "number";

/**
 * 发起一次解析请求并返回该段的 ParseResult：
 * - 响应为 text/event-stream 时逐块消费 SSE：chunk_done → onProgress（绝对页数），
 *   done → 返回 result，error → 抛出可读错误；
 * - 非 event-stream（旧后端）回退为整体 JSON 语义，进度至多按已解析区间上报一次。
 * HTTP 非 2xx 抛出携带 status 的 SegmentHttpError；网络/超时错误原样上抛。
 */
const fetchParseSegment = async (
  endpoint: string,
  form: FormData,
  signal: AbortSignal | undefined,
  onProgress?: (parsedPages: number, totalPages: number | null) => void,
): Promise<ParseResult & { error?: string }> => {
  const resp = await fetchWithTimeout(
    `${endpoint}/api/parse?stream=1`,
    { method: "POST", body: form },
    PARSE_TIMEOUT_MS,
    signal,
  );

  if (!resp.ok) {
    throw createSegmentHttpError(resp.status, await readErrorMessage(resp));
  }

  const contentType = resp.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    const payload = (await resp.json()) as ParseResult & { error?: string };
    if (payload.success && Array.isArray(payload.parsedRange) && typeof payload.totalPages === "number") {
      onProgress?.(payload.parsedRange[1] + 1, payload.totalPages);
    }
    return payload;
  }

  if (!resp.body) {
    throw new Error("流式响应不可读，请重试");
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: (ParseResult & { error?: string }) | null = null;

  const handleLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line.startsWith("data: ")) {
      return;
    }
    const event = JSON.parse(line.slice("data: ".length)) as ParseStreamEvent;
    if (event.event === "chunk_done") {
      onProgress?.(event.parsed, event.total);
    } else if (event.event === "done") {
      result = event.result;
    } else if (event.event === "error") {
      throw new Error(event.error || "OCR 解析失败");
    }
  };

  const drainLines = (flush: boolean): void => {
    const lines = buffer.split("\n");
    // 非流末尾：最后一个元素可能是被截断的半行，留在缓冲等下一块
    buffer = flush ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      handleLine(line);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) {
        buffer += decoder.decode();
        drainLines(true);
        break;
      }
      drainLines(false);
    }
  } finally {
    reader.releaseLock();
  }

  if (!result) {
    throw new Error("流式响应未返回解析结果，请重试");
  }
  return result;
};

export async function parseMedicalReport(file: File, options: ParseRequestOptions = {}): Promise<ParseResult> {
  const SEGMENT_PAGES = 12;
  const errors: EndpointAttemptError[] = [];
  let parameterError: Error | null = null;
  let firstPayload: (ParseResult & { error?: string }) | null = null;
  let activeEndpoint = "";

  for (const endpoint of PARSER_ENDPOINTS) {
    try {
      const payload = await fetchParseSegment(
        endpoint,
        createUploadFormData(file),
        options.signal,
        options.onProgress,
      );
      if (!payload.success) {
        errors.push({ endpoint, message: payload.error || "OCR 解析失败" });
        continue;
      }
      firstPayload = payload;
      activeEndpoint = endpoint;
      break;
    } catch (error) {
      if (options.signal?.aborted) {
        throw new DOMException("请求已取消", "AbortError");
      }
      if (isSegmentHttpError(error)) {
        errors.push({ endpoint, status: error.status, message: error.message });

        // 参数校验错误重试无意义：记录后立即短路整个降级链
        if (isParameterValidationError(error.status)) {
          parameterError = new Error(`解析失败 (${error.status})：${error.message}`);
          break;
        }
        continue;
      }
      const message = describeFetchError(error, PARSE_TIMEOUT_MS);
      errors.push({ endpoint, message });
    }
  }

  if (!firstPayload) {
    if (parameterError) {
      throw parameterError;
    }
    throw new Error(summarizeAttemptErrors(errors));
  }

  // 老后端不返回 totalPages/parsedRange → 不进分段循环，直接返回（单轮兼容）
  if (typeof firstPayload.totalPages !== "number" || !Array.isArray(firstPayload.parsedRange)) {
    return firstPayload;
  }

  // 分段循环：按 SEGMENT_PAGES 续传请求，直到覆盖全部页
  const dedupeKey = (i: ExtractedIndicator) =>
    `${i.pageIndex}|${i.rawLabel}|${i.value}|${i.unit}|${i.referenceRange ?? ""}`;
  const mergedIndicators = new Map<string, ExtractedIndicator>();
  for (const indicator of firstPayload.indicators) {
    const key = dedupeKey(indicator);
    if (!mergedIndicators.has(key)) {
      mergedIndicators.set(key, indicator);
    }
  }
  let reportDate = firstPayload.reportDate;
  let payload = firstPayload;

  while (
    typeof payload.totalPages === "number" &&
    Array.isArray(payload.parsedRange) &&
    payload.parsedRange[1] + 1 <= payload.totalPages - 1
  ) {
    const next = payload.parsedRange[1] + 1;
    const rangeEnd = Math.min(next + SEGMENT_PAGES - 1, payload.totalPages - 1);

    const form = createUploadFormData(file);
    form.append("page_range", `${next}-${rangeEnd}`);

    let segment: ParseResult & { error?: string };
    try {
      // 续传段以绝对页数累计上报进度（SSE chunk_done 即绝对页数；
      // 旧后端回退路径按已解析区间右端 +1 上报）
      segment = await fetchParseSegment(activeEndpoint, form, options.signal, options.onProgress);
    } catch (error) {
      if (options.signal?.aborted) {
        throw new DOMException("请求已取消", "AbortError");
      }
      if (isSegmentHttpError(error)) {
        throw new Error(error.message);
      }
      throw new Error(describeFetchError(error, PARSE_TIMEOUT_MS));
    }
    if (!segment.success) {
      throw new Error(segment.error || "OCR 解析失败");
    }

    // 本轮未前进（服务端未推进解析区间）→ 视为超时，避免无限循环
    if (Array.isArray(segment.parsedRange) && segment.parsedRange[1] < next) {
      throw new Error("解析超时：该段页未能完成，请稍后重试");
    }

    for (const indicator of segment.indicators) {
      const key = dedupeKey(indicator);
      if (!mergedIndicators.has(key)) {
        mergedIndicators.set(key, indicator);
      }
    }
    if (!reportDate && segment.reportDate) {
      reportDate = segment.reportDate;
    }

    payload = segment;
  }

  return {
    ...payload,
    indicators: Array.from(mergedIndicators.values()),
    pageCount: payload.totalPages ?? payload.pageCount,
    reportDate,
  };
}

export async function checkParserService(): Promise<ParserServiceStatus> {
  const errors: EndpointAttemptError[] = [];
  for (const endpoint of PARSER_ENDPOINTS) {
    try {
      const resp = await fetchWithTimeout(`${endpoint}/api/healthz`, { method: "GET" }, HEALTH_CHECK_TIMEOUT_MS);
      if (resp.ok) {
        const payload = (await resp.json().catch(() => null)) as { ocr_ready?: boolean; model?: string } | null;
        if (payload?.ocr_ready === false) {
          errors.push({
            endpoint,
            status: 503,
            message: `OCR 引擎未就绪${payload.model ? `（${payload.model}）` : ""}`,
          });
          continue;
        }
        return {
          online: true,
          endpoint,
          tried: PARSER_ENDPOINTS,
        };
      }
      const message = await readErrorMessage(resp);
      errors.push({ endpoint, status: resp.status, message });
    } catch (error) {
      errors.push({
        endpoint,
        message: describeFetchError(error, HEALTH_CHECK_TIMEOUT_MS),
      });
    }
  }
  return {
    online: false,
    message: summarizeAttemptErrors(errors),
    tried: PARSER_ENDPOINTS,
  }
}

/* ── 指标匹配 ── */

export interface IndicatorMapping {
  systemId: string;
  systemLabel: string;
  categoryId: string;
  aliases: { alias: string; priority: number }[];
  units: string[];
  normalRange?: string;
}

export const DEFAULT_MAPPINGS: IndicatorMapping[] = [
  // 1. 血压
  { systemId: "blood_pressure_systolic", systemLabel: "收缩压", categoryId: "blood_pressure", aliases: [{ alias: "收缩压", priority: 10 }, { alias: "高压", priority: 8 }, { alias: "SBP", priority: 8 }], units: ["mmHg", "kPa"], normalRange: "90-140" },
  { systemId: "blood_pressure_diastolic", systemLabel: "舒张压", categoryId: "blood_pressure", aliases: [{ alias: "舒张压", priority: 10 }, { alias: "低压", priority: 8 }, { alias: "DBP", priority: 8 }], units: ["mmHg", "kPa"], normalRange: "60-90" },
  // 2. 血常规
  { systemId: "wbc", systemLabel: "白细胞", categoryId: "blood_routine", aliases: [{ alias: "白细胞", priority: 10 }, { alias: "白细胞计数", priority: 9 }, { alias: "WBC", priority: 9 }], units: ["×10^9/L"], normalRange: "3.5-9.5" },
  { systemId: "rbc", systemLabel: "红细胞", categoryId: "blood_routine", aliases: [{ alias: "红细胞", priority: 10 }, { alias: "红细胞计数", priority: 9 }, { alias: "RBC", priority: 9 }], units: ["×10^12/L"], normalRange: "4.3-5.8" },
  { systemId: "hemoglobin", systemLabel: "血红蛋白", categoryId: "blood_routine", aliases: [{ alias: "血红蛋白", priority: 10 }, { alias: "Hb", priority: 9 }, { alias: "HGB", priority: 9 }, { alias: "血色素", priority: 7 }], units: ["g/L", "g/dL"], normalRange: "130-175" },
  { systemId: "hematocrit", systemLabel: "红细胞压积", categoryId: "blood_routine", aliases: [{ alias: "红细胞压积", priority: 10 }, { alias: "HCT", priority: 9 }, { alias: "红细胞比容", priority: 8 }], units: ["%"], normalRange: "40-50" },
  { systemId: "platelet", systemLabel: "血小板", categoryId: "blood_routine", aliases: [{ alias: "血小板", priority: 10 }, { alias: "血小板计数", priority: 9 }, { alias: "PLT", priority: 9 }], units: ["×10^9/L"], normalRange: "125-350" },
  { systemId: "neutrophil_pct", systemLabel: "中性粒细胞百分比", categoryId: "blood_routine", aliases: [{ alias: "中性粒细胞百分比", priority: 10 }, { alias: "中性粒细胞%", priority: 9 }, { alias: "NEUT%", priority: 9 }], units: ["%"], normalRange: "40-75" },
  { systemId: "lymphocyte_pct", systemLabel: "淋巴细胞百分比", categoryId: "blood_routine", aliases: [{ alias: "淋巴细胞百分比", priority: 10 }, { alias: "淋巴细胞%", priority: 9 }, { alias: "LYM%", priority: 9 }], units: ["%"], normalRange: "20-50" },
  // 3. 血糖
  { systemId: "blood_glucose", systemLabel: "血糖", categoryId: "blood_glucose", aliases: [{ alias: "血糖", priority: 10 }, { alias: "GLU", priority: 8 }, { alias: "空腹血糖", priority: 9 }, { alias: "葡萄糖", priority: 7 }, { alias: "FBG", priority: 8 }], units: ["mmol/L", "mg/dL"], normalRange: "3.9-6.1" },
  { systemId: "hba1c", systemLabel: "糖化血红蛋白", categoryId: "blood_glucose", aliases: [{ alias: "糖化血红蛋白", priority: 10 }, { alias: "HbA1c", priority: 9 }], units: ["%"], normalRange: "4.0-6.0" },
  // 4. 血脂
  { systemId: "total_cholesterol", systemLabel: "总胆固醇", categoryId: "blood_lipids", aliases: [{ alias: "总胆固醇", priority: 10 }, { alias: "TC", priority: 9 }], units: ["mmol/L", "mg/dL"], normalRange: "2.8-5.2" },
  { systemId: "triglycerides", systemLabel: "甘油三酯", categoryId: "blood_lipids", aliases: [{ alias: "甘油三酯", priority: 10 }, { alias: "TG", priority: 9 }], units: ["mmol/L", "mg/dL"], normalRange: "0.56-1.7" },
  { systemId: "ldl_cholesterol", systemLabel: "LDL", categoryId: "blood_lipids", aliases: [{ alias: "LDL", priority: 10 }, { alias: "低密度脂蛋白", priority: 9 }, { alias: "低密度脂蛋白胆固醇", priority: 8 }], units: ["mmol/L", "mg/dL"], normalRange: "0-3.4" },
  { systemId: "hdl_cholesterol", systemLabel: "HDL", categoryId: "blood_lipids", aliases: [{ alias: "HDL", priority: 10 }, { alias: "高密度脂蛋白", priority: 9 }, { alias: "高密度脂蛋白胆固醇", priority: 8 }], units: ["mmol/L", "mg/dL"], normalRange: "1.0-1.6" },
  { systemId: "lipoprotein_a", systemLabel: "脂蛋白 a", categoryId: "blood_lipids", aliases: [{ alias: "脂蛋白 a", priority: 10 }, { alias: "脂蛋白 (a)", priority: 9 }, { alias: "Lp(a)", priority: 9 }], units: ["mg/L", "mg/dL"], normalRange: "0-300" },
  { systemId: "apolipoprotein_a1", systemLabel: "载脂蛋白 A1", categoryId: "blood_lipids", aliases: [{ alias: "载脂蛋白 A1", priority: 10 }, { alias: "ApoA1", priority: 9 }], units: ["g/L"], normalRange: "1.0-1.6" },
  { systemId: "apolipoprotein_b", systemLabel: "载脂蛋白 B", categoryId: "blood_lipids", aliases: [{ alias: "载脂蛋白 B", priority: 10 }, { alias: "ApoB", priority: 9 }], units: ["g/L"], normalRange: "0.6-1.1" },
  // 5. 肝功能
  { systemId: "alt", systemLabel: "谷丙转氨酶", categoryId: "liver_function", aliases: [{ alias: "谷丙转氨酶", priority: 10 }, { alias: "ALT", priority: 9 }], units: ["U/L"], normalRange: "0-40" },
  { systemId: "ast", systemLabel: "谷草转氨酶", categoryId: "liver_function", aliases: [{ alias: "谷草转氨酶", priority: 10 }, { alias: "AST", priority: 9 }], units: ["U/L"], normalRange: "0-40" },
  { systemId: "albumin", systemLabel: "白蛋白", categoryId: "liver_function", aliases: [{ alias: "白蛋白", priority: 10 }, { alias: "ALB", priority: 9 }], units: ["g/L"], normalRange: "40-55" },
  { systemId: "globulin", systemLabel: "球蛋白", categoryId: "liver_function", aliases: [{ alias: "球蛋白", priority: 10 }, { alias: "GLB", priority: 9 }], units: ["g/L"], normalRange: "20-40" },
  { systemId: "total_protein", systemLabel: "总蛋白", categoryId: "liver_function", aliases: [{ alias: "总蛋白", priority: 10 }, { alias: "TP", priority: 9 }], units: ["g/L"], normalRange: "65-85" },
  { systemId: "total_bilirubin", systemLabel: "总胆红素", categoryId: "liver_function", aliases: [{ alias: "总胆红素", priority: 10 }, { alias: "TBIL", priority: 9 }], units: ["μmol/L"], normalRange: "3.4-17.1" },
  { systemId: "direct_bilirubin", systemLabel: "直接胆红素", categoryId: "liver_function", aliases: [{ alias: "直接胆红素", priority: 10 }, { alias: "DBIL", priority: 9 }], units: ["μmol/L"], normalRange: "0-6.8" },
  { systemId: "ggt", systemLabel: "谷氨酰转肽酶", categoryId: "liver_function", aliases: [{ alias: "谷氨酰转肽酶", priority: 10 }, { alias: "GGT", priority: 9 }, { alias: "γ-GT", priority: 9 }], units: ["U/L"], normalRange: "0-50" },
  { systemId: "alp", systemLabel: "碱性磷酸酶", categoryId: "liver_function", aliases: [{ alias: "碱性磷酸酶", priority: 10 }, { alias: "ALP", priority: 9 }], units: ["U/L"], normalRange: "45-125" },
  // 6. 肾功能
  { systemId: "creatinine", systemLabel: "肌酐", categoryId: "kidney_function", aliases: [{ alias: "肌酐", priority: 10 }, { alias: "Cr", priority: 9 }, { alias: "CRE", priority: 8 }], units: ["μmol/L", "mg/dL"], normalRange: "44-133" },
  { systemId: "bun", systemLabel: "尿素氮", categoryId: "kidney_function", aliases: [{ alias: "尿素氮", priority: 10 }, { alias: "BUN", priority: 9 }], units: ["mmol/L", "mg/dL"], normalRange: "2.5-7.1" },
  { systemId: "uric_acid", systemLabel: "尿酸", categoryId: "kidney_function", aliases: [{ alias: "尿酸", priority: 10 }, { alias: "UA", priority: 9 }, { alias: "血尿酸", priority: 8 }], units: ["μmol/L", "mg/dL"], normalRange: "150-420" },
  { systemId: "cystatin_c", systemLabel: "胱抑素 C", categoryId: "kidney_function", aliases: [{ alias: "胱抑素 C", priority: 10 }, { alias: "CysC", priority: 9 }], units: ["mg/L"], normalRange: "0.51-1.09" },
  // 7. 甲状腺功能
  { systemId: "tsh", systemLabel: "促甲状腺激素", categoryId: "thyroid", aliases: [{ alias: "促甲状腺激素", priority: 10 }, { alias: "TSH", priority: 9 }], units: ["mIU/L"], normalRange: "0.27-4.2" },
  { systemId: "ft3", systemLabel: "游离 T3", categoryId: "thyroid", aliases: [{ alias: "游离 T3", priority: 10 }, { alias: "FT3", priority: 9 }], units: ["pmol/L"], normalRange: "3.1-6.8" },
  { systemId: "ft4", systemLabel: "游离 T4", categoryId: "thyroid", aliases: [{ alias: "游离 T4", priority: 10 }, { alias: "FT4", priority: 9 }], units: ["pmol/L"], normalRange: "12-22" },
  { systemId: "tt3", systemLabel: "总 T3", categoryId: "thyroid", aliases: [{ alias: "总 T3", priority: 10 }, { alias: "TT3", priority: 9 }], units: ["nmol/L"], normalRange: "1.3-3.1" },
  { systemId: "tt4", systemLabel: "总 T4", categoryId: "thyroid", aliases: [{ alias: "总 T4", priority: 10 }, { alias: "TT4", priority: 9 }], units: ["nmol/L"], normalRange: "66-181" },
  // 8. 心肌标志物
  { systemId: "ck", systemLabel: "肌酸激酶", categoryId: "cardiac", aliases: [{ alias: "肌酸激酶", priority: 10 }, { alias: "CK", priority: 9 }], units: ["U/L"], normalRange: "40-200" },
  { systemId: "ck_mb", systemLabel: "肌酸激酶同工酶", categoryId: "cardiac", aliases: [{ alias: "肌酸激酶同工酶", priority: 10 }, { alias: "CK-MB", priority: 9 }], units: ["U/L"], normalRange: "0-24" },
  // 9. 肿瘤标志物
  { systemId: "afp", systemLabel: "甲胎蛋白", categoryId: "tumor_markers", aliases: [{ alias: "甲胎蛋白", priority: 10 }, { alias: "AFP", priority: 9 }], units: ["ng/mL"], normalRange: "0-7" },
  { systemId: "cea", systemLabel: "癌胚抗原", categoryId: "tumor_markers", aliases: [{ alias: "癌胚抗原", priority: 10 }, { alias: "CEA", priority: 9 }], units: ["ng/mL"], normalRange: "0-5" },
  // 10. 电解质
  { systemId: "potassium", systemLabel: "钾", categoryId: "electrolytes", aliases: [{ alias: "钾", priority: 10 }, { alias: "K", priority: 9 }, { alias: "血钾", priority: 8 }], units: ["mmol/L"], normalRange: "3.5-5.3" },
  { systemId: "sodium", systemLabel: "钠", categoryId: "electrolytes", aliases: [{ alias: "钠", priority: 10 }, { alias: "Na", priority: 9 }, { alias: "血钠", priority: 8 }], units: ["mmol/L"], normalRange: "137-147" },
  { systemId: "chloride", systemLabel: "氯", categoryId: "electrolytes", aliases: [{ alias: "氯", priority: 10 }, { alias: "Cl", priority: 9 }], units: ["mmol/L"], normalRange: "99-110" },
  { systemId: "calcium", systemLabel: "钙", categoryId: "electrolytes", aliases: [{ alias: "钙", priority: 10 }, { alias: "Ca", priority: 9 }], units: ["mmol/L"], normalRange: "2.11-2.52" },
  // 11. 炎症指标
  { systemId: "hscrp", systemLabel: "超敏 C 反应蛋白", categoryId: "inflammation", aliases: [{ alias: "超敏 C 反应蛋白", priority: 10 }, { alias: "hs-CRP", priority: 9 }], units: ["mg/L"], normalRange: "0-3" },
  { systemId: "crp", systemLabel: "C 反应蛋白", categoryId: "inflammation", aliases: [{ alias: "C 反应蛋白", priority: 10 }, { alias: "CRP", priority: 9 }], units: ["mg/L"], normalRange: "0-8" },
  { systemId: "homocysteine", systemLabel: "同型半胱氨酸", categoryId: "inflammation", aliases: [{ alias: "同型半胱氨酸", priority: 10 }, { alias: "HCY", priority: 9 }], units: ["μmol/L"], normalRange: "5-15" },
  // 12. 身体指标
  { systemId: "weight", systemLabel: "体重", categoryId: "body_metrics", aliases: [{ alias: "体重", priority: 10 }, { alias: "WT", priority: 8 }], units: ["kg", "斤"], normalRange: "" },
  { systemId: "bmi", systemLabel: "BMI", categoryId: "body_metrics", aliases: [{ alias: "BMI", priority: 10 }, { alias: "体质指数", priority: 9 }], units: ["kg/m²"], normalRange: "18.5-24.9" },
  { systemId: "heart_rate", systemLabel: "心率", categoryId: "body_metrics", aliases: [{ alias: "心率", priority: 10 }, { alias: "HR", priority: 9 }, { alias: "脉搏", priority: 7 }], units: ["bpm", "次/分"], normalRange: "60-100" },
  // 13. 凝血功能
  { systemId: "pt", systemLabel: "凝血酶原时间", categoryId: "coagulation", aliases: [{ alias: "凝血酶原时间", priority: 10 }, { alias: "PT", priority: 9 }], units: ["秒"], normalRange: "11-14" },
  { systemId: "aptt", systemLabel: "活化部分凝血活酶时间", categoryId: "coagulation", aliases: [{ alias: "活化部分凝血活酶时间", priority: 10 }, { alias: "APTT", priority: 9 }], units: ["秒"], normalRange: "25-37" },
];

export interface UserIndicatorItem {
  id: string;
  label: string;
  unit?: string;
  code?: string;
  referenceRange?: string;
  aliases?: string[];
}

export interface UserIndicatorCategory {
  id: string;
  name: string;
  code?: string;
  items: UserIndicatorItem[];
}

const DEFAULT_CATEGORY_LABELS: Record<string, string> = {
  blood_pressure: "血压",
  blood_routine: "血常规",
  blood_glucose: "血糖",
  blood_lipids: "血脂",
  liver_function: "肝功能",
  kidney_function: "肾功能",
  thyroid: "甲状腺功能",
  cardiac: "心肌标志物",
  tumor_markers: "肿瘤标志物",
  electrolytes: "电解质",
  inflammation: "炎症指标",
  body_metrics: "身体指标",
  coagulation: "凝血功能",
};

export const normalizeIndicatorText = (value: string): string =>
  value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[%％]/g, "%")
    .replace(/[·•]/g, "")
    .replace(/[\s_：:()（）[\]【】{}<>《》,，、;；/\\|+\-.]/g, "");

export const normalizeUnit = (value: string): string =>
  value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[µμ]/g, "u")
    .replace(/[×*]/g, "x")
    .replace(/／/g, "/")
    .replace(/\s+/g, "");

/** 去除报告标签常见的样本/方法前缀，保留核心指标名（如「血清总胆固醇」→「总胆固醇」） */
const stripLabelSpecifiers = (label: string): string =>
  label.replace(/^(血清|血浆|全血|空腹|餐后|随机)+/, "");

/**
 * 毫秒类时间单位：心电图间期（QT/QTc 362ms、P-R 156ms）不应误配到生化指标。
 * 注意不含「秒」——凝血功能 PT/APTT 合法使用「秒」，不可误伤。
 */
const TIME_LIKE_UNITS = ["ms", "msec", "毫秒"];
export const isTimeLikeUnit = (unit: string): boolean =>
  TIME_LIKE_UNITS.includes(normalizeUnit(unit));

/* ── 单位换算 ── */

/**
 * 常见临床单位换算规则（指标名关键词 + 单位对）。
 * from/to 为 normalizeUnit 归一化后的单位；factor 为源单位 → 目标单位的乘数，
 * 反向换算取其倒数。
 */
const UNIT_CONVERSION_RULES: { keywords: string[]; from: string; to: string; factor: number }[] = [
  // 血糖/葡萄糖：mg/dL → mmol/L ÷18.02
  { keywords: ["血糖", "葡萄糖", "glucose"], from: "mg/dl", to: "mmol/l", factor: 1 / 18.02 },
  // 尿酸：mg/dL → µmol/L ×59.48
  { keywords: ["尿酸"], from: "mg/dl", to: "umol/l", factor: 59.48 },
  // 肌酐：mg/dL → µmol/L ×88.4
  { keywords: ["肌酐"], from: "mg/dl", to: "umol/l", factor: 88.4 },
  // 尿素氮/尿素：mg/dL → mmol/L ÷2.8
  { keywords: ["尿素氮", "尿素"], from: "mg/dl", to: "mmol/l", factor: 1 / 2.8 },
  // 胆固醇/低密度/高密度：mg/dL → mmol/L ÷38.67
  { keywords: ["胆固醇", "低密度", "高密度", "ldl", "hdl"], from: "mg/dl", to: "mmol/l", factor: 1 / 38.67 },
  // 甘油三酯：mg/dL → mmol/L ÷88.57
  { keywords: ["甘油三酯"], from: "mg/dl", to: "mmol/l", factor: 1 / 88.57 },
  // 胆红素：mg/dL → µmol/L ×17.1
  { keywords: ["胆红素"], from: "mg/dl", to: "umol/l", factor: 17.1 },
];

/** 常见临床单位换算系数（目标单位 ← 源单位）；无已知系数返回 null（不换算，避免错换） */
export function convertUnitValue(value: number, fromUnit: string, toUnit: string, label: string): number | null {
  const from = normalizeUnit(fromUnit);
  const to = normalizeUnit(toUnit);
  if (!from || !to || from === to) {
    return null;
  }
  const normalizedLabel = normalizeIndicatorText(label);
  for (const rule of UNIT_CONVERSION_RULES) {
    if (!rule.keywords.some(keyword => normalizedLabel.includes(keyword))) {
      continue;
    }
    if (from === rule.from && to === rule.to) {
      return value * rule.factor;
    }
    if (from === rule.to && to === rule.from) {
      return value / rule.factor;
    }
  }
  return null;
}

const collectIndicatorTokens = (...values: Array<string | undefined>): string[] => {
  const tokens = new Set<string>();
  const add = (text?: string) => {
    if (!text) {
      return;
    }
    const normalized = normalizeIndicatorText(text);
    if (normalized) {
      tokens.add(normalized);
    }
  };

  for (const value of values) {
    if (!value) {
      continue;
    }
    add(value);

    const bracketMatches = value.matchAll(/[（(]([^（）()]+)[）)]/g);
    for (const match of bracketMatches) {
      add(match[1]);
    }

    add(value.replace(/[（(][^（）()]+[）)]/g, " "));
    value.split(/[,\s，、;；/\\|]+/).forEach(add);
  }
  return Array.from(tokens);
};

const mappingAliasValues = (mapping: IndicatorMapping): string[] => [
  mapping.systemId,
  mapping.systemLabel,
  ...mapping.aliases.map(item => item.alias),
];

/** 「非X」与「X」是不同指标（非高密度脂蛋白胆固醇 ≠ 高密度脂蛋白胆固醇），禁止互配 */
const isNegatedVariant = (a: string, b: string): boolean =>
  (a.startsWith("非") && a.slice(1) === b) || (b.startsWith("非") && b.slice(1) === a);

/** 短 token 在长 token 中的出现位置前若带「非」字，视为不同指标（如 非[高密度脂蛋白]胆固醇） */
const isNegatedContainment = (longer: string, shorter: string): boolean => {
  const idx = longer.indexOf(shorter);
  return idx >= 1 && longer[idx - 1] === "非";
};

const bestTokenScore = (rawTokens: string[], candidateTokens: string[]) => {
  let best = { score: 0, matchType: "none" as "exact" | "fuzzy" | "none", similarity: undefined as number | undefined };

  for (const raw of rawTokens) {
    for (const candidate of candidateTokens) {
      if (!raw || !candidate) {
        continue;
      }
      if (raw === candidate) {
        return { score: 1, matchType: "exact" as const, similarity: 1 };
      }
      if (isNegatedVariant(raw, candidate)) {
        continue;
      }

      const minLength = Math.min(raw.length, candidate.length);
      const maxLength = Math.max(raw.length, candidate.length);
      // 仅允许「前缀包含」：短词出现在长词的开头（如 血红蛋白浓度 → 血红蛋白）。
      // 中文医学术语限定词在前、中心词在后，后缀/中间包含（低密度脂蛋白[胆固醇]、
      // 糖化[血红蛋白]）几乎都是不同指标，一律拒绝。
      if (minLength >= 3 && (raw.startsWith(candidate) || candidate.startsWith(raw))) {
        // 「非X」包含「X」但语义相反：拒绝（非高密度脂蛋白胆固醇 ⊃ 高密度脂蛋白）
        const negated = raw.length >= candidate.length
          ? isNegatedContainment(raw, candidate)
          : isNegatedContainment(candidate, raw);
        const containment = minLength / maxLength;
        if (!negated && containment >= 0.6) {
          const score = Math.max(0.87, containment);
          if (score > best.score) {
            best = { score, matchType: "fuzzy", similarity: score };
          }
        }
        continue;
      }

      if (minLength <= 2) {
        continue;
      }
      // 编辑距离分支同样拒绝「非X」与「X」：二者仅差一个「非」字，
      // 相似度极高（如 0.94）但语义相反，必须排除。
      if (isNegatedVariant(raw, candidate)) {
        continue;
      }

      const score = similarity(raw, candidate);
      if (score > best.score && score > 0.82) {
        best = { score, matchType: "fuzzy", similarity: score };
      }
    }
  }

  return best;
};

const unitCompatibilityScore = (observedUnit: string, candidateUnits: string[]) => {
  const observed = normalizeUnit(observedUnit);
  const normalizedCandidates = candidateUnits.map(normalizeUnit).filter(Boolean);
  if (!observed || normalizedCandidates.length === 0) {
    return 0;
  }
  if (normalizedCandidates.some(unit => unit === observed)) {
    return 0.04;
  }
  return -0.02;
};

const mappingsRelatedToUserItem = (item: UserIndicatorItem, mappings: IndicatorMapping[]): IndicatorMapping[] => {
  const itemTokens = collectIndicatorTokens(item.id, item.label, item.code, ...(item.aliases || []));
  return mappings.filter(mapping => {
    const mappingTokens = collectIndicatorTokens(...mappingAliasValues(mapping));
    return bestTokenScore(itemTokens, mappingTokens).score >= 0.88;
  });
};

const categoryMatchesMapping = (category: UserIndicatorCategory, categoryId: string): boolean => {
  const defaultName = DEFAULT_CATEGORY_LABELS[categoryId];
  const categoryTokens = collectIndicatorTokens(category.id, category.name, category.code);
  const targetTokens = collectIndicatorTokens(categoryId, defaultName);
  return bestTokenScore(categoryTokens, targetTokens).score >= 0.88;
};

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0));
  return dp[m][n];
}

function similarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max;
}

export function matchIndicator(rawLabel: string, mappings: IndicatorMapping[] = DEFAULT_MAPPINGS, observedUnit?: string): Omit<MatchedIndicator, 'value' | 'unit' | 'referenceRange' | 'pageIndex' | 'rawLabel' | 'confidence'> {
  const none: ReturnType<typeof matchIndicator> = { matchType: 'none' };
  // 时间类单位（ms/秒 等）不可能是生化指标值：心电图 QT/QTc、P-R 间期等直接拒绝，杜绝误配
  if (observedUnit && isTimeLikeUnit(observedUnit)) {
    return none;
  }
  const rawTokens = [
    ...new Set([
      ...collectIndicatorTokens(rawLabel),
      ...collectIndicatorTokens(stripLabelSpecifiers(rawLabel)),
    ]),
  ];
  let best = 0;
  let bestExact = false;
  let result: ReturnType<typeof matchIndicator> = { matchType: 'none' };

  for (const m of mappings) {
    const score = bestTokenScore(rawTokens, collectIndicatorTokens(...mappingAliasValues(m)));
    if (score.score > best) {
      best = score.score;
      bestExact = score.matchType === 'exact';
      result = {
        systemId: m.systemId,
        systemLabel: m.systemLabel,
        categoryId: m.categoryId,
        matchType: score.matchType,
        similarity: score.similarity,
      };
    }
  }

  if (bestExact) {
    return { systemId: result.systemId!, systemLabel: result.systemLabel!, categoryId: result.categoryId!, matchType: 'exact' };
  }
  return best >= 0.85 ? result : none;
}

export function calcConfidence(match: { matchType: string; similarity?: number }, value: number): { level: 'high' | 'medium' | 'low'; score: number; reasons: string[] } {
  const w: Record<string, number> = { exact: 1.0, fuzzy: 0.85, none: 0 };
  let score = match.matchType === 'fuzzy' ? (match.similarity ?? 0.85) : (w[match.matchType] ?? 0);
  const reasons = [`匹配: ${match.matchType}`];
  if (value <= 0) { score *= 0.5; reasons.push('数值异常'); }
  return { level: score >= 0.85 ? 'high' : score >= 0.6 ? 'medium' : 'low', score, reasons };
}

export function matchAllIndicators(indicators: ExtractedIndicator[]): MatchedIndicator[] {
  return indicators.map(ind => {
    const m = matchIndicator(ind.rawLabel, DEFAULT_MAPPINGS, ind.unit);
    return { ...ind, ...m, confidence: calcConfidence(m, ind.value) };
  });
}

/* ── 从 PaddleOCR 表格数据提取指标 ── */

export function extractIndicatorsFromTables(tables: ParsedTable[]): ExtractedIndicator[] {
  const results: ExtractedIndicator[] = [];
  for (const table of tables) {
    const cells = table.cells;
    if (cells.length < 4) continue;
    const headers = cells.filter(c => c.row === 0).map(c => c.text.toLowerCase());
    const nameIdx = headers.findIndex(h => h.includes('项目') || h.includes('指标') || h.includes('名称'));
    const valueIdx = headers.findIndex(h => h.includes('结果') || h.includes('值'));
    const unitIdx = headers.findIndex(h => h.includes('单位'));
    const refIdx = headers.findIndex(h => h.includes('参考'));
    const maxRow = Math.max(...cells.map(c => c.row));
    for (let row = 1; row <= maxRow; row++) {
      const rc = cells.filter(c => c.row === row);
      const get = (idx: number) => rc.find(c => c.col === idx)?.text;
      const label = get(nameIdx ?? 0)?.trim();
      const valStr = get(valueIdx ?? 1)?.trim();
      if (!label || !valStr) continue;
      const val = parseFloat(valStr);
      if (isNaN(val)) continue;
      results.push({ rawLabel: label, value: val, unit: get(unitIdx ?? 2)?.trim() || '', referenceRange: get(refIdx ?? 3), pageIndex: table.pageIndex });
    }
  }
  return results;
}

/* ── 日期提取 ── */

export function extractDate(text: string): string | null {
  for (const p of [/(\d{4})-(\d{1,2})-(\d{1,2})/, /(\d{4})\/(\d{1,2})\/(\d{1,2})/, /(\d{4})年(\d{1,2})月(\d{1,2})日/]) {
    const m = text.match(p);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  return null;
}

/* ── 用户分类映射 ── */

export interface ResolvedIndicator {
  rawLabel: string;
  value: number;
  unit: string;
  referenceRange?: string;
  /** 参考范围来源：报告自带（report）或标准范围回填（standard） */
  rangeSource?: "report" | "standard";
  pageIndex: number;
  /** 报告原生分类（如「肝功能」），未命中指标库时用于分组 */
  reportCategory?: string;
  /** 报告原始异常标记：H=偏高/↑，L=偏低/↓，正常为空 */
  abnormalFlag?: string;
  // 匹配结果
  systemId?: string;
  systemLabel?: string;
  categoryId?: string;
  matchType: 'exact' | 'fuzzy' | 'none';
  similarity?: number;
  confidence: { level: 'high' | 'medium' | 'low'; score: number; reasons: string[] };
  // 用户分类映射
  userItemFound: boolean;      // 用户是否已有该指标项
  userItemId?: string;          // 用户已有指标项的 ID
  userCategoryId?: string;      // 用户已有分类的 ID
  action: 'import' | 'create_category' | 'create_item' | 'unnamed';
}

const matchUserIndicator = (
  indicator: ExtractedIndicator,
  userCategories: UserIndicatorCategory[],
  mappings: IndicatorMapping[],
) => {
  // 时间类单位（ms/秒 等）不可能是生化指标值：直接拒绝用户库匹配，避免误入库
  if (isTimeLikeUnit(indicator.unit)) {
    return null;
  }
  const rawTokens = [
    ...new Set([
      ...collectIndicatorTokens(indicator.rawLabel),
      ...collectIndicatorTokens(stripLabelSpecifiers(indicator.rawLabel)),
    ]),
  ];
  let best:
    | {
        category: UserIndicatorCategory;
        item: UserIndicatorItem;
        score: number;
        matchType: 'exact' | 'fuzzy';
        similarity?: number;
      }
    | null = null;

  for (const category of userCategories) {
    for (const item of category.items) {
      const relatedMappings = mappingsRelatedToUserItem(item, mappings);
      const candidateTokens = collectIndicatorTokens(
        item.id,
        item.label,
        item.code,
        ...(item.aliases || []),
        ...relatedMappings.flatMap(mappingAliasValues),
      );
      const labelScore = bestTokenScore(rawTokens, candidateTokens);
      if (labelScore.score === 0) {
        continue;
      }

      const unitScore = unitCompatibilityScore(
        indicator.unit,
        [item.unit, ...relatedMappings.flatMap(mapping => mapping.units)].filter(Boolean) as string[],
      );
      const score = Math.min(1, labelScore.score + unitScore);
      if (!best || score > best.score) {
        best = {
          category,
          item,
          score,
          matchType: labelScore.matchType === 'exact' ? 'exact' : 'fuzzy',
          similarity: labelScore.similarity,
        };
      }
    }
  }

  // 与 bestTokenScore 的包含占比阈值（0.85）对齐：短 token 子串不再低分命中
  return best && best.score >= 0.85 ? best : null;
};

/**
 * 核心函数：将提取的指标与用户现有分类体系进行映射
 */
export function resolveIndicators(
  extracted: ExtractedIndicator[],
  userCategories: UserIndicatorCategory[],
  mappings: IndicatorMapping[] = DEFAULT_MAPPINGS
): ResolvedIndicator[] {
  return extracted.map(ind => {
    // 第一步：先匹配用户维护的指标库，用户库命中才允许直接导入。
    const userMatch = matchUserIndicator(ind, userCategories, mappings);
    if (userMatch) {
      const confidence = calcConfidence(
        { matchType: userMatch.matchType, similarity: userMatch.similarity },
        ind.value,
      );
      return {
        ...ind,
        systemId: userMatch.item.id,
        systemLabel: userMatch.item.label,
        categoryId: userMatch.category.id,
        matchType: userMatch.matchType,
        similarity: userMatch.similarity,
        confidence: {
          ...confidence,
          score: userMatch.score,
          level: userMatch.score >= 0.85 ? 'high' : userMatch.score >= 0.6 ? 'medium' : 'low',
          reasons: ['用户指标库命中', ...confidence.reasons],
        },
        userItemFound: true,
        userItemId: userMatch.item.id,
        userCategoryId: userMatch.category.id,
        action: 'import' as const,
      };
    }

    // 第二步：用户库没有该指标，用标准词典做候选建议，但不直接导入。
    const match = matchIndicator(ind.rawLabel, mappings, ind.unit);
    const baseConfidence = calcConfidence(match, ind.value);
    const confidence = {
      ...baseConfidence,
      reasons: ['未命中用户指标库，以下仅为标准词典建议', ...baseConfidence.reasons],
    };

    if (match.systemId) {
      const existingCat = userCategories.find(c => categoryMatchesMapping(c, match.categoryId || ""));
      if (existingCat) {
        return {
          ...ind,
          systemId: match.systemId,
          systemLabel: match.systemLabel,
          categoryId: existingCat.id,
          matchType: match.matchType,
          similarity: match.similarity,
          confidence,
          userItemFound: false,
          action: 'create_item' as const,
        };
      } else {
        // 用户没有该分类 → 建议创建新分类
        return {
          ...ind,
          systemId: match.systemId,
          systemLabel: match.systemLabel,
          categoryId: match.categoryId,
          matchType: match.matchType,
          similarity: match.similarity,
          confidence,
          userItemFound: false,
          action: 'create_category' as const,
        };
      }
    }

    // 第三步：词典也没匹配 → 归入"未命名"，让用户选择
    return {
      ...ind,
      matchType: 'none' as const,
      confidence: { level: 'low' as const, score: 0, reasons: ['未命中用户指标库，也未命中标准词典'] },
      userItemFound: false,
      action: 'unnamed' as const,
    };
  });
}

/**
 * 把后端标准参考范围合并进解析结果：
 * - 报告自带范围（trim 非空）的项保持不变并标记 rangeSource="report"；
 * - 范围为空的项按归一化指标名（rawLabel）查标准范围映射回填，标记 rangeSource="standard"；
 * - 未命中标准范围的项不设置 rangeSource，原样返回。
 */
export function mergeStandardRanges(
  resolved: ResolvedIndicator[],
  standardRanges?: { label: string; referenceRange: string }[] | null,
): ResolvedIndicator[] {
  if (!Array.isArray(standardRanges) || standardRanges.length === 0) {
    return resolved;
  }
  const rangeByLabel = new Map<string, string>();
  for (const range of standardRanges) {
    const key = normalizeIndicatorText(range.label);
    if (key && !rangeByLabel.has(key)) {
      rangeByLabel.set(key, range.referenceRange);
    }
  }
  return resolved.map(item => {
    if ((item.referenceRange ?? "").trim()) {
      return { ...item, rangeSource: "report" as const };
    }
    const standard = rangeByLabel.get(normalizeIndicatorText(item.rawLabel));
    if (!standard) {
      return item;
    }
    return { ...item, referenceRange: standard, rangeSource: "standard" as const };
  });
}

/** 按 action 分组统计 */
export function groupByAction(resolved: ResolvedIndicator[]) {
  return {
    import: resolved.filter(r => r.action === 'import'),
    createCategory: resolved.filter(r => r.action === 'create_category'),
    createItem: resolved.filter(r => r.action === 'create_item'),
    unnamed: resolved.filter(r => r.action === 'unnamed'),
  };
}

/** 获取需要创建新分类的指标分组 */
export function getCategoriesToCreate(resolved: ResolvedIndicator[]): { categoryId: string; categoryName: string; indicators: ResolvedIndicator[] }[] {
  const map = new Map<string, ResolvedIndicator[]>();
  for (const r of resolved) {
    if (r.action === 'create_category' && r.categoryId && r.systemLabel) {
      if (!map.has(r.categoryId)) map.set(r.categoryId, []);
      map.get(r.categoryId)!.push(r);
    }
  }
  return Array.from(map.entries()).map(([catId, indicators]) => ({
    categoryId: catId,
    categoryName: DEFAULT_CATEGORY_LABELS[catId] || catId,
    indicators,
  }));
}

/* ── 未命名指标聚类 + 免费模型二次匹配 ── */

export interface UnnamedCluster {
  /** 簇内首条 rawLabel 的归一化形式 */
  key: string;
  /** 展示用原始写法（首条） */
  canonicalLabel: string;
  /** 簇内全部归一化变体（含首条） */
  keys: string[];
  items: ResolvedIndicator[];
}

const UNNAMED_CLUSTER_SIMILARITY = 0.85;

/**
 * 把 action=unnamed 的指标聚成簇：归一化名称精确相等的直接同簇；
 * 不同名但编辑距离相似度 ≥ 0.85 的并入同簇（保守阈值，避免把"白细胞"和
 * "白细胞酯酶"这类真不同指标并掉）。每条记录保留各自的数值/日期。
 */
export function clusterUnnamedIndicators(unnamed: ResolvedIndicator[]): UnnamedCluster[] {
  const clusters: UnnamedCluster[] = [];
  for (const item of unnamed) {
    const normalized = normalizeIndicatorText(item.rawLabel);
    const hit = clusters.find(cluster =>
      cluster.keys.some(key => key === normalized || similarity(key, normalized) >= UNNAMED_CLUSTER_SIMILARITY),
    );
    if (hit) {
      hit.items.push(item);
      if (!hit.keys.includes(normalized)) {
        hit.keys.push(normalized);
      }
    } else {
      clusters.push({ key: normalized, canonicalLabel: item.rawLabel, keys: [normalized], items: [item] });
    }
  }
  return clusters;
}

/** 未命名指标簇的分组：按报告分组 → AI 建议分类 → 未分组 三级来源 */
export interface UnnamedGroup {
  /** 组名（报告分组名或 AI 建议分类名）；未分组固定为「未分组」 */
  name: string;
  /** 分组依据来源 */
  source: 'report' | 'ai' | 'none';
  clusters: UnnamedCluster[];
}

/**
 * 把未命名簇按类别分组：
 * 1. 簇内第一条非空 reportCategory 的指标决定该簇的报告分组（组 source='report'）；
 * 2. 无报告分组的簇查 aiCategoryMap（cluster.key → AI 建议分类名，source='ai'）；
 * 3. 都没有的归入「未分组」（source='none'），排列在所有具名组之后；
 * 4. AI 建议分类名与已有报告分组名归一化相同（normalizeIndicatorText 相等）时并入该报告组；
 * 5. 具名组按组内首簇在输入中的出现顺序排列。
 */
export function groupUnnamedClusters(
  clusters: UnnamedCluster[],
  aiCategoryMap: Record<string, string>,
): UnnamedGroup[] {
  const groups: UnnamedGroup[] = [];
  const groupIndexByNormalizedKey = new Map<string, number>();
  const ungrouped: UnnamedCluster[] = [];

  const firstNonEmptyReportCategory = (cluster: UnnamedCluster): string | null => {
    for (const item of cluster.items) {
      const category = item.reportCategory;
      if (category && category.trim()) {
        return category;
      }
    }
    return null;
  };

  const appendToNamedGroup = (name: string, source: 'report' | 'ai', cluster: UnnamedCluster): void => {
    const normalizedKey = normalizeIndicatorText(name);
    const existingIndex = groupIndexByNormalizedKey.get(normalizedKey);
    if (existingIndex !== undefined) {
      groups[existingIndex].clusters.push(cluster);
      return;
    }
    groups.push({ name, source, clusters: [cluster] });
    groupIndexByNormalizedKey.set(normalizedKey, groups.length - 1);
  };

  for (const cluster of clusters) {
    const reportCategory = firstNonEmptyReportCategory(cluster);
    if (reportCategory) {
      appendToNamedGroup(reportCategory, 'report', cluster);
      continue;
    }
    const aiCategory = aiCategoryMap[cluster.key];
    if (aiCategory && aiCategory.trim()) {
      appendToNamedGroup(aiCategory, 'ai', cluster);
      continue;
    }
    ungrouped.push(cluster);
  }

  if (ungrouped.length > 0) {
    groups.push({ name: '未分组', source: 'none', clusters: ungrouped });
  }
  return groups;
}

export interface LabelMatchCatalogEntry {
  id: string;
  label: string;
  /** 用户指标项单位：仅用于提高「同缩写不同指标」的判别力 */
  unit?: string;
  /** 用户分类名 */
  category?: string;
  aliases?: string[];
}

/** 未匹配 label 的判别上下文；unit/reportCategory 仅在 cluster 内一致时发送 */
export interface LabelMatchContext {
  label: string;
  unit?: string;
  reportCategory?: string;
}

export interface LabelMatchSuggestion {
  label: string;
  catalogId: string | null;
  catalogLabel: string | null;
  /** AI 建议的指标分类名；未给出时为 null */
  suggestedCategory?: string | null;
}

export interface LabelMatchOptions extends ParseRequestOptions {
  /** 可选上下文；不传时后端按旧契约工作 */
  labelContexts?: LabelMatchContext[];
}

/**
 * 从 cluster 构造判别上下文：unit/reportCategory 只在簇内归一化后完全一致时发送，
 * 存在冲突就省略该字段，不用首条值掩盖歧义。两者都缺失时返回 null。
 */
export function buildClusterContext(cluster: UnnamedCluster): LabelMatchContext | null {
  const consistent = (values: (string | undefined)[], normalize: (value: string) => string): string | undefined => {
    const present = values.filter((value): value is string => Boolean(value && value.trim()));
    if (present.length === 0 || present.length !== values.length) {
      return undefined;
    }
    const normalized = new Set(present.map(value => normalize(value)));
    return normalized.size === 1 ? present[0].trim() : undefined;
  };

  const unit = consistent(cluster.items.map(item => item.unit), normalizeUnit);
  const reportCategory = consistent(
    cluster.items.map(item => item.reportCategory),
    normalizeIndicatorText,
  );
  if (!unit && !reportCategory) {
    return null;
  }
  return {
    label: cluster.canonicalLabel,
    ...(unit ? { unit } : {}),
    ...(reportCategory ? { reportCategory } : {}),
  };
}

/**
 * 把未命中的指标名列表发给后端薄接口，由独立配置的文本模型做语义匹配。
 * 走与 /api/parse 相同的多端点兜底；全部失败时返回 null，
 * 调用方应静默降级为纯手动命名。
 */
export async function matchUnnamedLabels(
  labels: string[],
  catalog: LabelMatchCatalogEntry[],
  options: LabelMatchOptions = {},
): Promise<LabelMatchSuggestion[] | null> {
  if (labels.length === 0 || catalog.length === 0 || PARSER_ENDPOINTS.length === 0) {
    return null;
  }
  const requested = new Set(labels);
  const labelContexts = (options.labelContexts || []).filter(context => requested.has(context.label));
  const errors: EndpointAttemptError[] = [];
  for (const endpoint of PARSER_ENDPOINTS) {
    try {
      const resp = await fetchWithTimeout(
        `${endpoint}/api/match-labels`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            labels,
            catalog: catalog.map(item => ({
              id: item.id,
              label: item.label,
              ...(item.unit ? { unit: item.unit } : {}),
              ...(item.category ? { category: item.category } : {}),
              ...(item.aliases?.length ? { aliases: item.aliases } : {}),
            })),
            ...(labelContexts.length > 0 ? { labelContexts } : {}),
          }),
        },
        45000,
        options.signal,
      );
      if (!resp.ok) {
        errors.push({ endpoint, status: resp.status, message: await readErrorMessage(resp) });
        continue;
      }
      const payload = (await resp.json()) as { matches?: { label?: string; catalogId?: string | null; catalogLabel?: string | null; suggestedCategory?: string | null }[] };
      if (!Array.isArray(payload.matches)) {
        errors.push({ endpoint, message: "响应缺少 matches 字段" });
        continue;
      }
      const catalogById = new Map(catalog.map(item => [item.id, item]));
      const seen = new Set<string>();
      const suggestions: LabelMatchSuggestion[] = [];
      for (const m of payload.matches) {
        if (!m || typeof m.label !== "string" || !requested.has(m.label) || seen.has(m.label)) {
          continue;
        }
        seen.add(m.label);
        // 只接受本次 catalog 里真实存在的 id；名称一律用本地 catalog 回填
        const hit = typeof m.catalogId === "string" ? catalogById.get(m.catalogId) : undefined;
        suggestions.push({
          label: m.label,
          catalogId: hit ? hit.id : null,
          catalogLabel: hit ? hit.label : null,
          suggestedCategory: typeof m.suggestedCategory === "string" && m.suggestedCategory.trim()
            ? m.suggestedCategory
            : null,
        });
      }
      return suggestions;
    } catch (error) {
      errors.push({
        endpoint,
        message: describeFetchError(error, 45000),
      });
    }
  }
  console.warn("[OCR] AI 指标匹配不可用，已降级为手动命名", summarizeAttemptErrors(errors));
  return null;
}
