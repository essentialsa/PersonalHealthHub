import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MedicalReportImportDialog } from "@/app/components/MedicalReportImportDialog";
import * as medicalReport from "@/app/services/medicalReport";

vi.mock("@/app/services/medicalReport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/services/medicalReport")>();
  return {
    // 暴露真实实现供个别测试委托（避免 vi.importActual 与 mock 的兼容问题）
    __actualModule: actual,
    ...actual,
    parseMedicalReport: vi.fn(),
    checkParserService: vi.fn(),
    extractIndicatorsFromTables: vi.fn(),
    resolveIndicators: vi.fn(),
    groupByAction: vi.fn(),
    getCategoriesToCreate: vi.fn(),
    clusterUnnamedIndicators: vi.fn(() => []),
    matchUnnamedLabels: vi.fn().mockResolvedValue(null),
  };
});

const getActualModule = () =>
  (medicalReport as unknown as { __actualModule: typeof medicalReport }).__actualModule;

const mockParseResult = {
  success: true,
  pageCount: 1,
  reportDate: "2024-01-15",
  tables: [{ pageIndex: 0, cells: [] }],
  indicators: [
    { rawLabel: "收缩压", value: 120, unit: "mmHg", referenceRange: "90-140", pageIndex: 0 },
    { rawLabel: "血糖", value: 5.2, unit: "mmol/L", referenceRange: "3.9-6.1", pageIndex: 0 },
  ],
  markdown: "",
};

const mockMatched = [
  { rawLabel: "收缩压", value: 120, unit: "mmHg", referenceRange: "90-140", pageIndex: 0, systemId: "blood_pressure_systolic", userItemId: "blood_pressure_systolic", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "import" as const, userItemFound: true },
  { rawLabel: "血糖", value: 5.2, unit: "mmol/L", referenceRange: "3.9-6.1", pageIndex: 0, systemId: "blood_glucose", userItemId: "blood_glucose", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "import" as const, userItemFound: true },
];

const mockGrouped = {
  import: mockMatched,
  createCategory: [],
  createItem: [],
  unnamed: [],
};

const mockImportRecords = vi.fn();

/** 打开对话框并完成一次文件解析，进入预览 tab */
const openAndParseReport = async () => {
  fireEvent.click(screen.getByText("报告导入"));
  const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [file], writable: false });
  fireEvent.change(input);
  await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
  fireEvent.click(screen.getByText("开始解析"));
};

describe("MedicalReportImportDialog E2E", () => {
  beforeEach(() => {
    vi.mocked(medicalReport.checkParserService).mockResolvedValue({
      online: true,
      endpoint: "http://127.0.0.1:8000",
      tried: ["http://127.0.0.1:8000"],
    });
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue(mockParseResult);
    vi.mocked(medicalReport.extractIndicatorsFromTables).mockReturnValue(mockParseResult.indicators);
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
    vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
    vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
    mockImportRecords.mockClear();
  });

  afterEach(() => { vi.clearAllMocks(); });

  it("渲染导入按钮", () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    expect(screen.getByText("报告导入")).toBeInTheDocument();
  });

  it("点击按钮打开对话框", () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));
    expect(screen.getByText("上传文件")).toBeInTheDocument();
    expect(screen.getByText("预览确认")).toBeInTheDocument();
  });

  it("选择有效文件后不显示错误", async () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));
    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);
    await waitFor(() => expect(screen.getByText("report.pdf")).toBeInTheDocument());
    expect(screen.queryByText("仅支持")).not.toBeInTheDocument();
  });

  it("拒绝不支持的文件类型", () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));
    const file = new File(["dummy"], "report.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);
    expect(screen.getByText("仅支持 PDF、JPG、PNG 格式")).toBeInTheDocument();
  });

  it("拒绝超大文件", () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));
    const file = new File(["x".repeat(51 * 1024 * 1024)], "large.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);
    expect(screen.getByText("文件不能超过 50MB")).toBeInTheDocument();
  });

  it("解析完成后显示指标数据", async () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    // 等待解析按钮出现并点击
    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));

    // 等待解析完成显示数据
    await waitFor(() => expect(screen.getByText("收缩压")).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText("血糖")).toBeInTheDocument();
  });

  it("确认导入后调用 onImportRecords", async () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));

    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));

    expect(mockImportRecords).toHaveBeenCalledTimes(1);
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(2);
    expect(records[0].indicatorType).toBe("blood_pressure_systolic");
    expect(records[0].value).toBe(120);
  });

  it("解析失败时显示错误", async () => {
    vi.mocked(medicalReport.parseMedicalReport).mockRejectedValue(new Error("网络错误"));
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));

    await waitFor(() => expect(screen.getByText("网络错误")).toBeInTheDocument(), { timeout: 5000 });
  });

  it("关闭对话框后重新打开回到初始状态", async () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    fireEvent.click(screen.getByText("取消"));
    fireEvent.click(screen.getByText("报告导入"));
    expect(screen.getByText("上传文件")).toBeInTheDocument();
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
  });

  it("附件保存失败时提示未保存且记录不带 attachmentId", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    const onAddAttachment = vi.fn(() => false);
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} onAddAttachment={onAddAttachment} />);
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));

    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));

    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(2);
    records.forEach((r: { attachmentId?: string }) => {
      expect(r.attachmentId).toBeUndefined();
    });
    expect(onAddAttachment).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining("附件未保存"));
    alertSpy.mockRestore();
  });

  it("附件保存成功时记录带 attachmentId", async () => {
    const onAddAttachment = vi.fn(() => true);
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} onAddAttachment={onAddAttachment} />);
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));

    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));

    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(2);
    records.forEach((r: { attachmentId?: string }) => {
      expect(r.attachmentId).toBeDefined();
    });
    expect(onAddAttachment).toHaveBeenCalledTimes(1);
  });

  it("11MB 报告文件在附件上限提升后可正常保留为附件", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const onAddAttachment = vi.fn(() => true);
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} onAddAttachment={onAddAttachment} />);
    fireEvent.click(screen.getByText("报告导入"));

    // 11MB 文件：解析上限（50MB）与附件上限（50MB）内，旧版 10MB 附件上限外
    const file = new File(["x".repeat(11 * 1024 * 1024)], "big.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));

    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));

    // 不再出现附件上限警告；附件保存成功且记录关联 attachmentId
    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(onAddAttachment).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1), { timeout: 10000 });
    const records = mockImportRecords.mock.calls[0][0];
    records.forEach((r: { attachmentId?: string }) => {
      expect(r.attachmentId).toBeDefined();
    });
    confirmSpy.mockRestore();
  });

  it("命中已有记录的行标记疑似重复且默认不导入", async () => {
    const existingRecords = [
      { id: "r1", date: "2024-01-15", indicatorType: "blood_pressure_systolic", value: 120, unit: "mmHg" },
    ];
    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        existingRecords={existingRecords}
      />,
    );
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));

    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    // 收缩压与已有记录重复 → 标记"疑似重复"徽标与"仍导入"勾选；血糖不重复
    expect(screen.getAllByText("疑似重复").length).toBeGreaterThan(0);
    expect(screen.getByText("仍导入")).toBeInTheDocument();

    fireEvent.click(screen.getByText(/确认导入/));

    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(1);
    expect(records[0].indicatorType).toBe("blood_glucose");
  });

  it("关闭对话框时取消在途解析请求", async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(medicalReport.parseMedicalReport).mockImplementation(((_file: File, options?: { signal?: AbortSignal }) => {
      capturedSignal = options?.signal;
      return new Promise(() => {}); // 模拟在途请求
    }) as unknown as typeof medicalReport.parseMedicalReport);

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));

    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));
    await waitFor(() => expect(capturedSignal).toBeDefined(), { timeout: 3000 });

    // preview tab 下通过右上角 X 关闭对话框 → abort 在途请求
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("关闭对话框时取消在途二次匹配请求", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "未知指标Q", value: 1.2, unit: "", referenceRange: "", pageIndex: 0 },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    let matchSignal: AbortSignal | undefined;
    vi.mocked(medicalReport.matchUnnamedLabels).mockImplementation(((
      _labels: string[],
      _catalog: { id: string; label: string }[],
      options?: { signal?: AbortSignal },
    ) => {
      matchSignal = options?.signal;
      return new Promise(() => {}); // 模拟在途匹配
    }) as unknown as typeof medicalReport.matchUnnamedLabels);

    try {
      render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
      fireEvent.click(screen.getByText("报告导入"));

      const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      Object.defineProperty(input, "files", { value: [file], writable: false });
      fireEvent.change(input);

      await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
      fireEvent.click(screen.getByText("开始解析"));
      await waitFor(() => expect(matchSignal).toBeDefined(), { timeout: 5000 });

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(matchSignal?.aborted).toBe(true);
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    }
  });

  it("未命名指标改名为用户库已有指标后转为可导入", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "血清半胱氨酸蛋白酶抑制剂X", value: 0.9, unit: "mg/L", referenceRange: "0.51-1.09", pageIndex: 0 },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);

    const userCategories = [
      {
        id: "cat_kidney",
        name: "肾功能",
        code: "",
        items: [
          { id: "kidney_item_1", label: "胱抑素C", unit: "mg/L", code: "", referenceRange: "0.51-1.09", aliases: [] },
        ],
      },
    ];

    try {
      render(
        <MedicalReportImportDialog
          onImportRecords={mockImportRecords}
          existingCategories={userCategories as unknown as Parameters<typeof MedicalReportImportDialog>[0]["existingCategories"]}
        />,
      );
      fireEvent.click(screen.getByText("报告导入"));

      const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      Object.defineProperty(input, "files", { value: [file], writable: false });
      fireEvent.change(input);

      await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
      fireEvent.click(screen.getByText("开始解析"));

      // 未命名区域出现重命名输入框（此时不可导入）
      const renameInput = await waitFor(() => {
        const el = screen.getByRole("textbox");
        expect(el).toBeInTheDocument();
        return el;
      }, { timeout: 5000 });
      expect((screen.getByText(/确认导入/) as HTMLButtonElement).disabled).toBe(true);

      // 改名为用户库已有指标并提交（blur）
      fireEvent.change(renameInput, { target: { value: "胱抑素C" } });
      fireEvent.blur(renameInput);

      // 整表重跑匹配后，该条目命中用户指标库 → 可导入
      await waitFor(() =>
        expect((screen.getByText(/确认导入 \(1 条\)/) as HTMLButtonElement).disabled).toBe(false),
        { timeout: 5000 },
      );
      fireEvent.click(screen.getByText(/确认导入/));

      await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
      const records = mockImportRecords.mock.calls[0][0];
      expect(records).toHaveLength(1);
      expect(records[0].indicatorType).toBe("kidney_item_1");
      expect(records[0].value).toBe(0.9);
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
    }
  });

  it("未命名指标按报告分组、AI 建议、未分组三档展示", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "鸟嘌呤脱氨酶", value: 3, unit: "U/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
        { rawLabel: "甘胆酸", value: 2.1, unit: "mg/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
        { rawLabel: "未知糖链抗原Z", value: 15, unit: "U/mL", referenceRange: "", pageIndex: 0 },
        { rawLabel: "神秘因子Q", value: 0.5, unit: "g/L", referenceRange: "", pageIndex: 0 },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue([
      { label: "鸟嘌呤脱氨酶", catalogId: null, catalogLabel: null, suggestedCategory: "肝功能" },
      { label: "甘胆酸", catalogId: null, catalogLabel: null, suggestedCategory: "肝功能" },
      { label: "未知糖链抗原Z", catalogId: null, catalogLabel: null, suggestedCategory: "肿瘤标志物" },
      { label: "神秘因子Q", catalogId: null, catalogLabel: null, suggestedCategory: null },
    ]);

    try {
      render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
      await openAndParseReport();

      // 报告分组「肝功能」与「报告分组」徽标
      await waitFor(() => expect(screen.getByText("肝功能")).toBeInTheDocument(), { timeout: 5000 });
      expect(screen.getByText("报告分组")).toBeInTheDocument();
      expect(screen.getByDisplayValue("鸟嘌呤脱氨酶")).toBeInTheDocument();
      expect(screen.getByDisplayValue("甘胆酸")).toBeInTheDocument();

      // AI 建议分组（二次匹配异步返回后出现）
      await waitFor(() => expect(screen.getByText("肿瘤标志物")).toBeInTheDocument(), { timeout: 5000 });
      expect(screen.getByText("AI 建议")).toBeInTheDocument();

      // 未分组：组名 + 徽标各出现一次
      expect(screen.getAllByText("未分组").length).toBeGreaterThanOrEqual(2);
      expect(screen.getByDisplayValue("神秘因子Q")).toBeInTheDocument();
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
      vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    }
  });

  it("整组新增为分类：确认后建库并导入整组记录，组内条目从未命名区消失", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "鸟嘌呤脱氨酶", value: 3, unit: "U/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
        { rawLabel: "甘胆酸", value: 2.1, unit: "mg/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
        { rawLabel: "神秘因子Q", value: 0.5, unit: "g/L", referenceRange: "", pageIndex: 0 },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);

    const onEnsureCategoryItems = vi.fn().mockReturnValue({
      "鸟嘌呤脱氨酶": "new_item_1",
      "甘胆酸": "new_item_2",
    });

    try {
      render(
        <MedicalReportImportDialog
          onImportRecords={mockImportRecords}
          onEnsureCategoryItems={onEnsureCategoryItems}
        />,
      );
      await openAndParseReport();

      await waitFor(() => expect(screen.getByText("肝功能")).toBeInTheDocument(), { timeout: 5000 });
      // 具名组与未分组均提供整组导入入口；具名组排在前，取第一个即「肝功能」组
      expect(screen.getAllByRole("button", { name: "整组新增为分类" })).toHaveLength(2);
      fireEvent.click(screen.getAllByRole("button", { name: "整组新增为分类" })[0]);

      // 组头出现可编辑组名输入框（默认组名）
      expect(screen.getByDisplayValue("肝功能")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

      // 建库回调：组名 + 每簇一项（canonicalLabel + 首条 unit）
      await waitFor(() => expect(onEnsureCategoryItems).toHaveBeenCalledTimes(1));
      expect(onEnsureCategoryItems).toHaveBeenCalledWith("肝功能", [
        { label: "鸟嘌呤脱氨酶", unit: "U/L" },
        { label: "甘胆酸", unit: "mg/L" },
      ]);

      // 每条指标记录各自导入，indicatorType 为映射后的 id
      await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
      const records = mockImportRecords.mock.calls[0][0];
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ indicatorType: "new_item_1", value: 3, unit: "U/L", date: "2024-01-15" });
      expect(records[1]).toMatchObject({ indicatorType: "new_item_2", value: 2.1, unit: "mg/L", date: "2024-01-15" });

      // 组内条目从未命名区消失，其余未分组指标保留
      await waitFor(() => expect(screen.queryByText("肝功能")).not.toBeInTheDocument());
      expect(screen.queryByDisplayValue("鸟嘌呤脱氨酶")).not.toBeInTheDocument();
      expect(screen.getByDisplayValue("神秘因子Q")).toBeInTheDocument();
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
      vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    }
  });

  it("整组导入前可编辑组名，确认后使用编辑后的组名建库", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "鸟嘌呤脱氨酶", value: 3, unit: "U/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
        { rawLabel: "甘胆酸", value: 2.1, unit: "mg/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);

    const onEnsureCategoryItems = vi.fn().mockReturnValue({
      "鸟嘌呤脱氨酶": "new_item_1",
      "甘胆酸": "new_item_2",
    });

    try {
      render(
        <MedicalReportImportDialog
          onImportRecords={mockImportRecords}
          onEnsureCategoryItems={onEnsureCategoryItems}
        />,
      );
      await openAndParseReport();

      await waitFor(() => expect(screen.getByText("肝功能")).toBeInTheDocument(), { timeout: 5000 });
      fireEvent.click(screen.getByRole("button", { name: "整组新增为分类" }));

      // 组名输入框可编辑，改名后确认
      const nameInput = screen.getByDisplayValue("肝功能");
      fireEvent.change(nameInput, { target: { value: "肝功能全套" } });
      fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

      await waitFor(() => expect(onEnsureCategoryItems).toHaveBeenCalledTimes(1));
      expect(onEnsureCategoryItems).toHaveBeenCalledWith("肝功能全套", [
        { label: "鸟嘌呤脱氨酶", unit: "U/L" },
        { label: "甘胆酸", unit: "mg/L" },
      ]);
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
      vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    }
  });

  it("AI 分类建议全 null 时，未分组区域显示降级提示", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "神秘因子Q", value: 0.5, unit: "g/L", referenceRange: "", pageIndex: 0 },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue([
      { label: "神秘因子Q", catalogId: null, catalogLabel: null, suggestedCategory: null },
    ]);

    try {
      render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
      await openAndParseReport();

      await waitFor(
        () =>
          expect(
            screen.getByText("AI 分类建议未返回（解析服务可能未更新或模型无法判断），可逐簇命名，或整组新增为分类。"),
          ).toBeInTheDocument(),
        { timeout: 5000 },
      );
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
      vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    }
  });

  it("未分组整组导入：默认组名为空且确认禁用，填入名称后建库并导入", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "神秘因子Q", value: 0.5, unit: "g/L", referenceRange: "", pageIndex: 0 },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);

    const onEnsureCategoryItems = vi.fn().mockReturnValue({
      "神秘因子Q": "new_item_ungrouped",
    });

    try {
      render(
        <MedicalReportImportDialog
          onImportRecords={mockImportRecords}
          onEnsureCategoryItems={onEnsureCategoryItems}
        />,
      );
      await openAndParseReport();

      // 未分组组头出现「整组新增为分类」按钮（仅此一组）
      const importGroupButton = await waitFor(() => {
        const btn = screen.getByRole("button", { name: "整组新增为分类" });
        expect(btn).toBeInTheDocument();
        return btn;
      }, { timeout: 5000 });
      fireEvent.click(importGroupButton);

      // 组名输入默认为空，确认按钮禁用（组名输入位于簇重命名输入之前）
      const nameInput = screen.getAllByRole("textbox")[0] as HTMLInputElement;
      expect(nameInput.value).toBe("");
      expect((screen.getByRole("button", { name: "确认导入" }) as HTMLButtonElement).disabled).toBe(true);

      // 填入名称后确认 → 以新组名建库
      fireEvent.change(nameInput, { target: { value: "自定义分类" } });
      fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

      await waitFor(() => expect(onEnsureCategoryItems).toHaveBeenCalledTimes(1));
      expect(onEnsureCategoryItems).toHaveBeenCalledWith("自定义分类", [
        { label: "神秘因子Q", unit: "g/L" },
      ]);

      // 组内记录导入，indicatorType 为映射后的 id
      await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
      const records = mockImportRecords.mock.calls[0][0];
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ indicatorType: "new_item_ungrouped", value: 0.5, unit: "g/L", date: "2024-01-15" });
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
      vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    }
  });

  it("导入记录携带异常标记且预览表格显示 ↑ 徽标", async () => {
    const matchedWithAbnormal = [
      { ...mockMatched[0], abnormalFlag: "H" },
      mockMatched[1],
    ];
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue(matchedWithAbnormal);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ ...mockGrouped, import: matchedWithAbnormal });

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    // 预览表格中偏高指标出现 ↑ 徽标
    await waitFor(() => expect(screen.getAllByText("↑").length).toBeGreaterThan(0), { timeout: 5000 });

    fireEvent.click(screen.getByText(/确认导入/));

    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ indicatorType: "blood_pressure_systolic", value: 120, abnormalFlag: "H" });
    expect(records[1].abnormalFlag).toBeUndefined();
  });

  it("统计栏显示异常指标数量", async () => {
    const matchedWithAbnormal = [
      { ...mockMatched[0], abnormalFlag: "H" },
      mockMatched[1],
    ];
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue(matchedWithAbnormal);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ ...mockGrouped, import: matchedWithAbnormal });

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    await waitFor(() => expect(screen.getByText("异常: 1")).toBeInTheDocument(), { timeout: 5000 });
  });

  it("「仅看异常」开关只过滤预览展示，不影响确认导入计数", async () => {
    const matchedWithAbnormal = [
      { ...mockMatched[0], abnormalFlag: "H" },
      mockMatched[1],
    ];
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue(matchedWithAbnormal);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ ...mockGrouped, import: matchedWithAbnormal });

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    await waitFor(() => expect(screen.getByText("收缩压")).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText("血糖")).toBeInTheDocument();

    // 开启「仅看异常」：表格只保留异常行（收缩压），正常行（血糖）隐藏
    fireEvent.click(screen.getByText(/仅看异常/));
    expect(screen.getByText("收缩压")).toBeInTheDocument();
    expect(screen.queryByText("血糖")).not.toBeInTheDocument();

    // 确认导入计数不受开关影响
    expect(screen.getByText(/确认导入 \(2 条\)/)).toBeInTheDocument();

    // 再次点击恢复全量展示
    fireEvent.click(screen.getByText(/仅看异常/));
    expect(screen.getByText("血糖")).toBeInTheDocument();
    expect(screen.getByText(/确认导入 \(2 条\)/)).toBeInTheDocument();
  });

  it("解析中显示进度百分比", async () => {
    let resolveParse: ((value: typeof mockParseResult) => void) | undefined;
    vi.mocked(medicalReport.parseMedicalReport).mockImplementation(
      (() => new Promise(resolve => { resolveParse = resolve; })) as unknown as typeof medicalReport.parseMedicalReport,
    );

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    // 解析中：进度条旁显示百分比文本
    await waitFor(() => expect(screen.getByText(/^\d+%$/)).toBeInTheDocument(), { timeout: 5000 });

    resolveParse!(mockParseResult);
    await waitFor(() => expect(screen.getByText("收缩压")).toBeInTheDocument(), { timeout: 5000 });
  });

  it("进度由 SSE 真实进度事件驱动：百分比与页数文案随 onProgress 推进", async () => {
    // mock 实现里延迟调用 onProgress（12/23 → 23/23）后 resolve，模拟 SSE chunk_done
    let fireProgress: ((parsed: number, total: number | null) => void) | undefined;
    let resolveParse: ((value: typeof mockParseResult) => void) | undefined;
    vi.mocked(medicalReport.parseMedicalReport).mockImplementation(((_file: File, options?: { onProgress?: (parsed: number, total: number | null) => void }) => {
      fireProgress = options?.onProgress;
      return new Promise(resolve => { resolveParse = resolve; });
    }) as unknown as typeof medicalReport.parseMedicalReport);

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));
    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);
    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText("开始解析"));
    await waitFor(() => expect(screen.getByText("0%")).toBeInTheDocument(), { timeout: 5000 });

    // 首个进度事件：12/23 页 ≈ 52%
    act(() => { fireProgress?.(12, 23); });
    await waitFor(() => expect(screen.getByText("52%")).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText("（12/23 页）")).toBeInTheDocument();

    // 第二个进度事件：23/23 页 → 100%
    act(() => { fireProgress?.(23, 23); });
    await waitFor(() => expect(screen.getByText("100%")).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText("（23/23 页）")).toBeInTheDocument();

    // 解析完成进入预览
    resolveParse!(mockParseResult);
    await waitFor(() => expect(screen.getByText("收缩压")).toBeInTheDocument(), { timeout: 5000 });
  });

  it("无真实进度事件时进度保持 0%（已移除 setInterval 假增长动画）", async () => {
    // 解析永不返回且不上报进度：时间流逝不应产生任何假增长
    vi.mocked(medicalReport.parseMedicalReport).mockImplementation(
      (() => new Promise(() => {})) as unknown as typeof medicalReport.parseMedicalReport,
    );

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    fireEvent.click(screen.getByText("报告导入"));
    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);
    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText("开始解析"));
    await waitFor(() => expect(screen.getByText("0%")).toBeInTheDocument(), { timeout: 5000 });

    // 对话框打开后再启用假定时器，避免影响 Radix 挂载动画
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(60000);
      expect(screen.getByText("0%")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("导入命中指标库的记录按维护单位换算数值", async () => {
    const matchedGlucose = [
      { rawLabel: "空腹血糖", value: 90, unit: "mg/dL", referenceRange: "70-100", pageIndex: 0, systemId: "glucose_item", userItemId: "glucose_item", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "import" as const, userItemFound: true },
    ];
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue(matchedGlucose);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ import: matchedGlucose, createCategory: [], createItem: [], unnamed: [] });

    const existingCategories = [
      { id: "cat_glucose", name: "血糖", code: "", items: [{ id: "glucose_item", label: "血糖", unit: "mmol/L", code: "", referenceRange: "3.9-6.1", aliases: [] }] },
    ];

    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        existingCategories={existingCategories as unknown as Parameters<typeof MedicalReportImportDialog>[0]["existingCategories"]}
      />,
    );
    await openAndParseReport();

    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));

    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(1);
    expect(records[0].indicatorType).toBe("glucose_item");
    // 90 mg/dL ÷ 18.02 ≈ 4.99 mmol/L（保留两位）
    expect(records[0].value).toBe(Math.round((90 / 18.02) * 100) / 100);
    expect(records[0].unit).toBe("mmol/L");
  });

  it("建议项默认随确认导入，勾选排除后不导入", async () => {
    const importItem = { rawLabel: "收缩压", value: 120, unit: "mmHg", referenceRange: "90-140", pageIndex: 0, systemId: "bp_item", userItemId: "bp_item", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "import" as const, userItemFound: true };
    const suggestedItem = { rawLabel: "血尿酸", value: 420, unit: "μmol/L", referenceRange: "150-420", pageIndex: 0, systemId: "uric_acid", systemLabel: "尿酸", categoryId: "cat_kidney", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "create_item" as const, userItemFound: false };
    const matchedWithSuggestion = [importItem, suggestedItem];
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue(matchedWithSuggestion);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ import: [importItem], createCategory: [], createItem: [suggestedItem], unnamed: [] });

    const existingCategories = [
      { id: "cat_kidney", name: "肾功能", code: "", items: [{ id: "kidney_item_1", label: "肌酐", unit: "μmol/L", code: "", referenceRange: "44-133", aliases: [] }] },
    ];
    const onEnsureCategoryItems = vi.fn().mockReturnValue({ "尿酸": "new_item_ua" });

    // 默认不勾选排除：建议项随确认导入（先建库再生成记录）
    const { unmount } = render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        onEnsureCategoryItems={onEnsureCategoryItems}
        existingCategories={existingCategories as unknown as Parameters<typeof MedicalReportImportDialog>[0]["existingCategories"]}
      />,
    );
    await openAndParseReport();

    await waitFor(() => expect(screen.getByText(/将随确认导入（1 项，勾选排除的不导入）/)).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText(/以下项目默认随「确认导入」一并创建分类\/指标并导入/)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/确认导入 \(2 条\)/));

    await waitFor(() => expect(onEnsureCategoryItems).toHaveBeenCalledTimes(1));
    expect(onEnsureCategoryItems).toHaveBeenCalledWith("肾功能", [{ label: "尿酸", unit: "μmol/L", referenceRange: "150-420" }]);
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(2);
    expect(records.some((r: { indicatorType: string; value: number; unit: string }) =>
      r.indicatorType === "new_item_ua" && r.value === 420 && r.unit === "μmol/L",
    )).toBe(true);
    unmount();
    mockImportRecords.mockClear();
    onEnsureCategoryItems.mockClear();

    // 勾选排除后确认：建议项不导入、不建库
    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        onEnsureCategoryItems={onEnsureCategoryItems}
        existingCategories={existingCategories as unknown as Parameters<typeof MedicalReportImportDialog>[0]["existingCategories"]}
      />,
    );
    await openAndParseReport();
    await waitFor(() => expect(screen.getByText(/将随确认导入（1 项，勾选排除的不导入）/)).toBeInTheDocument(), { timeout: 5000 });

    // 建议区块的「排除」勾选框：表格中 action='import' 行各自有「排除」勾选框，
    // 建议项勾选框位于其后、保留附件勾选框之前
    const suggestionCheckboxes = screen.getAllByRole("checkbox").filter(
      cb => cb.closest("label")?.textContent?.includes("排除"),
    );
    // 两个勾选框：行级排除（收缩压）与建议项排除（血尿酸），取后者
    expect(suggestionCheckboxes).toHaveLength(2);
    fireEvent.click(suggestionCheckboxes[1]);
    await waitFor(() => expect(screen.getByText(/将随确认导入（0 项，勾选排除的不导入）/)).toBeInTheDocument());

    fireEvent.click(screen.getByText(/确认导入 \(1 条\)/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const recordsAfterExclude = mockImportRecords.mock.calls[0][0];
    expect(recordsAfterExclude).toHaveLength(1);
    expect(recordsAfterExclude[0].indicatorType).toBe("bp_item");
    expect(onEnsureCategoryItems).not.toHaveBeenCalled();
  });

  it("已匹配指标默认随确认导入，勾选「排除」后不导入", async () => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    // 默认计数为两条已匹配指标
    await waitFor(() => expect(screen.getByText(/确认导入 \(2 条\)/)).toBeInTheDocument(), { timeout: 5000 });

    // 勾选收缩压行的「排除」（首个行级排除勾选框，「仍导入」仅疑似重复行出现）
    const rowExcludeCheckboxes = screen.getAllByRole("checkbox").filter(
      cb => cb.closest("label")?.textContent === "排除",
    );
    expect(rowExcludeCheckboxes).toHaveLength(2);
    fireEvent.click(rowExcludeCheckboxes[0]);

    // 确认按钮计数随之减少；确认后 → 被排除的收缩压不导入
    fireEvent.click(screen.getByText(/确认导入 \(1 条\)/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records).toHaveLength(1);
    expect(records[0].indicatorType).toBe("blood_glucose");
  });

  it("未命名具名组默认随确认导入，取消勾选后不导入", async () => {
    const actual = getActualModule();
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      indicators: [
        { rawLabel: "鸟嘌呤脱氨酶", value: 3, unit: "U/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
        { rawLabel: "甘胆酸", value: 2.1, unit: "mg/L", referenceRange: "", pageIndex: 0, reportCategory: "肝功能" },
      ],
    });
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);

    const onEnsureCategoryItems = vi.fn().mockReturnValue({
      "鸟嘌呤脱氨酶": "new_item_1",
      "甘胆酸": "new_item_2",
    });

    try {
      render(
        <MedicalReportImportDialog
          onImportRecords={mockImportRecords}
          onEnsureCategoryItems={onEnsureCategoryItems}
        />,
      );
      await openAndParseReport();

      // 组头出现默认勾选的「随确认导入」，确认按钮计入组内记录数
      await waitFor(() => expect(screen.getByText("肝功能")).toBeInTheDocument(), { timeout: 5000 });
      const groupCheckbox = screen.getAllByRole("checkbox").find(
        cb => cb.closest("label")?.textContent === "随确认导入",
      ) as HTMLButtonElement;
      expect(groupCheckbox).toBeDefined();
      expect(groupCheckbox.getAttribute("data-state")).toBe("checked");
      expect(screen.getByText(/确认导入 \(2 条\)/)).toBeInTheDocument();

      // 不点「整组新增为分类」，直接确认 → 建库并导入组内记录
      fireEvent.click(screen.getByText(/确认导入 \(2 条\)/));

      await waitFor(() => expect(onEnsureCategoryItems).toHaveBeenCalledTimes(1));
      expect(onEnsureCategoryItems).toHaveBeenCalledWith("肝功能", [
        { label: "鸟嘌呤脱氨酶", unit: "U/L" },
        { label: "甘胆酸", unit: "mg/L" },
      ]);
      await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
      const records = mockImportRecords.mock.calls[0][0];
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ indicatorType: "new_item_1", value: 3, unit: "U/L", date: "2024-01-15" });
      expect(records[1]).toMatchObject({ indicatorType: "new_item_2", value: 2.1, unit: "mg/L", date: "2024-01-15" });
      mockImportRecords.mockClear();
      onEnsureCategoryItems.mockClear();

      // 重新打开并解析（导入成功后对话框已关闭且状态重置）
      await openAndParseReport();
      await waitFor(() => expect(screen.getByText("肝功能")).toBeInTheDocument(), { timeout: 5000 });

      // 取消该组「随确认导入」勾选 → 计数归零且确认禁用
      const groupCheckboxAgain = screen.getAllByRole("checkbox").find(
        cb => cb.closest("label")?.textContent === "随确认导入",
      ) as HTMLButtonElement;
      fireEvent.click(groupCheckboxAgain);
      const confirmButton = screen.getByText(/确认导入 \(0 条\)/).closest("button") as HTMLButtonElement;
      expect(confirmButton.disabled).toBe(true);

      // 强制点击也不会触发导入与建库
      fireEvent.click(confirmButton);
      expect(mockImportRecords).not.toHaveBeenCalled();
      expect(onEnsureCategoryItems).not.toHaveBeenCalled();
    } finally {
      vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
      vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
      vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
      vi.mocked(medicalReport.getCategoriesToCreate).mockReturnValue([]);
      vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    }
  });

  it("后端复核问题渲染复核警示与建议值，采纳后确认导入以建议值入库", async () => {
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      review: {
        issues: [
          { label: "血糖", issue: "数值与参考范围矛盾，疑似 OCR 误读", suggestedValue: 6.1, suggestedUnit: "mmol/L", confidence: "high" },
        ],
      },
    });

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    // 复核警示、问题说明与建议值渲染
    await waitFor(() => expect(screen.getByText("复核警示")).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText("数值与参考范围矛盾，疑似 OCR 误读")).toBeInTheDocument();
    expect(screen.getByText("建议 6.1 mmol/L")).toBeInTheDocument();

    // 采纳后警示徽标变为「已采纳」
    fireEvent.click(screen.getByRole("button", { name: "采纳" }));
    expect(screen.getByText("已采纳")).toBeInTheDocument();

    fireEvent.click(screen.getByText(/确认导入/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    const glucose = records.find((r: { indicatorType: string }) => r.indicatorType === "blood_glucose");
    expect(glucose).toBeDefined();
    expect(glucose.value).toBe(6.1);
    expect(glucose.unit).toBe("mmol/L");
  });

  it("忽略复核警示后确认导入以原值入库且警示不再渲染", async () => {
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      review: {
        issues: [
          { label: "血糖", issue: "数值与参考范围矛盾，疑似 OCR 误读", suggestedValue: 6.1, suggestedUnit: "mmol/L", confidence: "high" },
        ],
      },
    });

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    await waitFor(() => expect(screen.getByText("复核警示")).toBeInTheDocument(), { timeout: 5000 });

    // 忽略后警示隐藏
    fireEvent.click(screen.getByRole("button", { name: "忽略" }));
    expect(screen.queryByText("复核警示")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/确认导入/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    const glucose = records.find((r: { indicatorType: string }) => r.indicatorType === "blood_glucose");
    expect(glucose).toBeDefined();
    expect(glucose.value).toBe(5.2);
    expect(glucose.unit).toBe("mmol/L");
    expect(screen.queryByText("复核警示")).not.toBeInTheDocument();
  });

  it("报告日期缺失时日期输入默认今天，修改后导入记录使用修改后的日期", async () => {
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      reportDate: "",
    });

    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} />);
    await openAndParseReport();

    // 解析完成后日期输入默认为今天
    const today = new Date().toISOString().split("T")[0];
    const dateInput = await waitFor(() => {
      const el = document.querySelector('input[type="date"]') as HTMLInputElement;
      expect(el).not.toBeNull();
      return el;
    }, { timeout: 5000 });
    expect(dateInput.value).toBe(today);

    // 修改日期后确认导入 → 所有记录使用修改后的日期
    fireEvent.change(dateInput, { target: { value: "2025-01-01" } });
    fireEvent.click(screen.getByText(/确认导入/));

    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    const records = mockImportRecords.mock.calls[0][0];
    expect(records.length).toBeGreaterThan(0);
    records.forEach((r: { date: string }) => {
      expect(r.date).toBe("2025-01-01");
    });
  });

  it("确认导入时回填库中范围为空的指标参考范围（不覆盖已维护值）", async () => {
    const onBackfill = vi.fn();
    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        onBackfillReferenceRanges={onBackfill}
        existingCategories={[
          {
            id: "cat_bs",
            name: "血常规",
            code: "",
            items: [
              { id: "blood_glucose", label: "血糖", unit: "mmol/L", code: "", referenceRange: "", aliases: [] },
              { id: "blood_pressure_systolic", label: "收缩压", unit: "mmHg", code: "", referenceRange: "90-140", aliases: [] },
            ],
          },
        ]}
      />,
    );
    await openAndParseReport();
    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    expect(onBackfill).toHaveBeenCalledTimes(1);
    const entries = onBackfill.mock.calls[0][0];
    // 血糖库中范围为空 → 用报告范围回填；收缩压已维护 90-140 → 不上报
    expect(entries).toEqual([{ itemId: "blood_glucose", referenceRange: "3.9-6.1" }]);
  });

  it("库中指标均已维护参考范围时不上报回填", async () => {
    const onBackfill = vi.fn();
    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        onBackfillReferenceRanges={onBackfill}
        existingCategories={[
          {
            id: "cat_bs",
            name: "血常规",
            code: "",
            items: [
              { id: "blood_glucose", label: "血糖", unit: "mmol/L", code: "", referenceRange: "3.9-6.1", aliases: [] },
              { id: "blood_pressure_systolic", label: "收缩压", unit: "mmHg", code: "", referenceRange: "90-140", aliases: [] },
            ],
          },
        ]}
      />,
    );
    await openAndParseReport();
    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    expect(onBackfill).not.toHaveBeenCalled();
  });

  it("建议新增指标建库时携带报告参考范围", async () => {
    const onEnsure = vi.fn(() => ({ 尿酸: "ua_item" }));
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue([
      ...mockMatched,
      { rawLabel: "血尿酸", value: 420, unit: "μmol/L", referenceRange: "150-420", pageIndex: 0, systemId: "uric_acid", systemLabel: "尿酸", categoryId: "cat_bs", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "create_item" as const, userItemFound: false },
    ]);
    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        onEnsureCategoryItems={onEnsure}
        existingCategories={[{ id: "cat_bs", name: "代谢", code: "", items: [] }]}
      />,
    );
    await openAndParseReport();
    await waitFor(() => expect(screen.getByText(/确认导入/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    expect(onEnsure).toHaveBeenCalled();
    const [categoryName, itemDefs] = onEnsure.mock.calls[0] as unknown as [string, { label: string; unit: string; referenceRange?: string }[]];
    expect(categoryName).toBe("代谢");
    expect(itemDefs).toEqual([{ label: "尿酸", unit: "μmol/L", referenceRange: "150-420" }]);
  });

  // ── standardRanges 合并：只填空范围、不覆盖报告自带范围 ──

  it("standardRanges 只回填报告范围为空的项，不覆盖报告自带范围", async () => {
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      standardRanges: [
        { label: "收缩压", referenceRange: "90-139" },
        { label: "血 尿酸", referenceRange: "150-420" },
      ],
    });
    const importItem = { rawLabel: "收缩压", value: 120, unit: "mmHg", referenceRange: "90-140", pageIndex: 0, systemId: "bp_item", userItemId: "bp_item", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "import" as const, userItemFound: true };
    const suggestedItem = { rawLabel: "血尿酸", value: 420, unit: "μmol/L", referenceRange: "", pageIndex: 0, systemId: "uric_acid", systemLabel: "尿酸", categoryId: "cat_bs", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "create_item" as const, userItemFound: false };
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue([importItem, suggestedItem]);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ import: [importItem], createCategory: [], createItem: [suggestedItem], unnamed: [] });

    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        existingCategories={[{ id: "cat_bs", name: "代谢", code: "", items: [] }]}
      />,
    );
    await openAndParseReport();

    await waitFor(() => expect(screen.getByText("收缩压")).toBeInTheDocument(), { timeout: 5000 });
    // 收缩压：报告自带 90-140 → rangeSource="report"，不被标准范围 90-139 覆盖，且无「标准」徽标
    const reportRow = screen.getByText("收缩压").closest("tr") as HTMLTableRowElement;
    expect(reportRow.textContent).toContain("90-140");
    expect(reportRow.textContent).not.toContain("90-139");
    expect(reportRow.textContent).not.toContain("标准");
    // 血尿酸：报告范围为空 → 回填标准范围（归一化匹配「血 尿酸」）且 rangeSource="standard"
    const standardRow = screen.getByText("血尿酸").closest("tr") as HTMLTableRowElement;
    expect(standardRow.textContent).toContain("150-420");
    expect(standardRow.textContent).toContain("标准");
  });

  it("预览参考范围列对 standard 来源的范围渲染「标准」徽标", async () => {
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      standardRanges: [{ label: "血尿酸", referenceRange: "150-420" }],
    });
    const suggestedItem = { rawLabel: "血尿酸", value: 420, unit: "μmol/L", referenceRange: "", pageIndex: 0, systemId: "uric_acid", systemLabel: "尿酸", categoryId: "cat_bs", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "create_item" as const, userItemFound: false };
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue([...mockMatched, suggestedItem]);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ import: mockMatched, createCategory: [], createItem: [suggestedItem], unnamed: [] });

    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        existingCategories={[{ id: "cat_bs", name: "代谢", code: "", items: [] }]}
      />,
    );
    await openAndParseReport();

    await waitFor(() => expect(screen.getByText("血尿酸")).toBeInTheDocument(), { timeout: 5000 });
    // 仅标准回填项带徽标，且徽标与回填范围同处参考范围单元格
    const badges = screen.getAllByText("标准");
    expect(badges).toHaveLength(1);
    expect(badges[0].closest("td")?.textContent).toContain("150-420");
    // 报告自带范围的已匹配项不渲染徽标
    expect(screen.getByText("90-140").closest("td")?.textContent).not.toContain("标准");
  });

  it("确认导入时建议项建库 itemDefs 携带合并后的标准参考范围", async () => {
    const onEnsure = vi.fn(() => ({ 尿酸: "ua_item" }));
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult,
      standardRanges: [{ label: "血尿酸", referenceRange: "150-420" }],
    });
    const suggestedItem = { rawLabel: "血尿酸", value: 420, unit: "μmol/L", referenceRange: "", pageIndex: 0, systemId: "uric_acid", systemLabel: "尿酸", categoryId: "cat_bs", matchType: "exact" as const, confidence: { level: "high" as const, score: 1.0, reasons: [] }, action: "create_item" as const, userItemFound: false };
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue([...mockMatched, suggestedItem]);
    vi.mocked(medicalReport.groupByAction).mockReturnValue({ import: mockMatched, createCategory: [], createItem: [suggestedItem], unnamed: [] });

    render(
      <MedicalReportImportDialog
        onImportRecords={mockImportRecords}
        onEnsureCategoryItems={onEnsure}
        existingCategories={[{ id: "cat_bs", name: "代谢", code: "", items: [] }]}
      />,
    );
    await openAndParseReport();
    await waitFor(() => expect(screen.getByText(/确认导入 \(3 条\)/)).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByText(/确认导入 \(3 条\)/));
    await waitFor(() => expect(mockImportRecords).toHaveBeenCalledTimes(1));
    expect(onEnsure).toHaveBeenCalledTimes(1);
    const [categoryName, itemDefs] = onEnsure.mock.calls[0] as unknown as [string, { label: string; unit: string; referenceRange?: string }[]];
    expect(categoryName).toBe("代谢");
    expect(itemDefs).toEqual([{ label: "尿酸", unit: "μmol/L", referenceRange: "150-420" }]);
  });
});

describe("AM-12 cluster 上下文与人工确认回归", () => {
  const actualModule = () =>
    (medicalReport as unknown as { __actualModule: typeof medicalReport }).__actualModule;

  const setupUnnamed = (indicators: unknown[]) => {
    const actual = actualModule();
    vi.mocked(medicalReport.checkParserService).mockResolvedValue({
      online: true, endpoint: "http://127.0.0.1:8000", tried: ["http://127.0.0.1:8000"],
    });
    vi.mocked(medicalReport.parseMedicalReport).mockResolvedValue({
      ...mockParseResult, indicators,
    } as unknown as typeof mockParseResult);
    vi.mocked(medicalReport.extractIndicatorsFromTables).mockReturnValue(indicators as never);
    vi.mocked(medicalReport.resolveIndicators).mockImplementation(actual.resolveIndicators);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockImplementation(actual.clusterUnnamedIndicators);
    vi.mocked(medicalReport.groupByAction).mockImplementation(actual.groupByAction);
    vi.mocked(medicalReport.getCategoriesToCreate).mockImplementation(actual.getCategoriesToCreate);
  };

  const renderAndParse = async (props: Record<string, unknown> = {}) => {
    render(<MedicalReportImportDialog onImportRecords={mockImportRecords} {...props} />);
    fireEvent.click(screen.getByText("报告导入"));
    const file = new File(["dummy"], "report.pdf", { type: "application/pdf" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], writable: false });
    fireEvent.change(input);
    await waitFor(() => expect(screen.getByText("开始解析")).toBeInTheDocument());
    fireEvent.click(screen.getByText("开始解析"));
  };

  afterEach(() => {
    vi.mocked(medicalReport.resolveIndicators).mockReturnValue(mockMatched);
    vi.mocked(medicalReport.clusterUnnamedIndicators).mockReturnValue([]);
    vi.mocked(medicalReport.groupByAction).mockReturnValue(mockGrouped);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);
    vi.clearAllMocks();
  });

  it("cluster 内 unit/reportCategory 一致时随请求发送", async () => {
    setupUnnamed([
      { rawLabel: "未知指标Q", value: 1.2, unit: "mmol/L", reportCategory: "血液生化", pageIndex: 0 },
      { rawLabel: "未知指标Q", value: 1.5, unit: "mmol/L", reportCategory: "血液生化", pageIndex: 0 },
    ]);
    let options: any;
    vi.mocked(medicalReport.matchUnnamedLabels).mockImplementation(((_l: unknown, _c: unknown, o: unknown) => {
      options = o;
      return Promise.resolve(null);
    }) as unknown as typeof medicalReport.matchUnnamedLabels);

    await renderAndParse();
    await waitFor(() => expect(options).toBeDefined(), { timeout: 5000 });
    expect(options.labelContexts).toEqual([
      { label: "未知指标Q", unit: "mmol/L", reportCategory: "血液生化" },
    ]);
  });

  it("cluster 内 unit 冲突时省略 unit", async () => {
    setupUnnamed([
      { rawLabel: "未知指标Q", value: 1.2, unit: "mmol/L", reportCategory: "血液生化", pageIndex: 0 },
      { rawLabel: "未知指标Q", value: 1.5, unit: "mg/dL", reportCategory: "血液生化", pageIndex: 0 },
    ]);
    let options: any;
    vi.mocked(medicalReport.matchUnnamedLabels).mockImplementation(((_l: unknown, _c: unknown, o: unknown) => {
      options = o;
      return Promise.resolve(null);
    }) as unknown as typeof medicalReport.matchUnnamedLabels);

    await renderAndParse();
    await waitFor(() => expect(options).toBeDefined(), { timeout: 5000 });
    expect(options.labelContexts).toEqual([{ label: "未知指标Q", reportCategory: "血液生化" }]);
  });

  it("收到 AI 建议本身不调用 onEnsureCategoryItems / onImportRecords", async () => {
    const onEnsure = vi.fn(() => ({}));
    setupUnnamed([
      { rawLabel: "未知指标Q", value: 1.2, unit: "mmol/L", reportCategory: "血液生化", pageIndex: 0 },
    ]);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue([
      { label: "未知指标Q", catalogId: "cat::item", catalogLabel: "尿素", suggestedCategory: "肾功能" },
    ]);

    await renderAndParse({ onEnsureCategoryItems: onEnsure });
    await waitFor(() => expect(screen.getByText(/AI 建议命名为/)).toBeInTheDocument(), { timeout: 5000 });

    expect(onEnsure).not.toHaveBeenCalled();
    expect(mockImportRecords).not.toHaveBeenCalled();
  });

  it("只有点击「采用」才把建议写入命名", async () => {
    setupUnnamed([
      { rawLabel: "未知指标Q", value: 1.2, unit: "mmol/L", reportCategory: "血液生化", pageIndex: 0 },
    ]);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue([
      { label: "未知指标Q", catalogId: "cat::item", catalogLabel: "尿素", suggestedCategory: "肾功能" },
    ]);

    await renderAndParse();
    await waitFor(() => expect(screen.getByText(/AI 建议命名为/)).toBeInTheDocument(), { timeout: 5000 });

    const input = screen.getByRole("textbox") as HTMLInputElement;
    expect(input.value).not.toBe("尿素");
    fireEvent.click(screen.getByText("采用"));
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("尿素"));
    expect(mockImportRecords).not.toHaveBeenCalled();
  });

  it("AI 总体失败仍可手动命名", async () => {
    setupUnnamed([
      { rawLabel: "未知指标Q", value: 1.2, unit: "mmol/L", pageIndex: 0 },
    ]);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue(null);

    await renderAndParse();
    const input = await waitFor(() => screen.getByRole("textbox") as HTMLInputElement, { timeout: 5000 });
    fireEvent.change(input, { target: { value: "我自己命名的指标" } });
    fireEvent.blur(input);
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("我自己命名的指标"));
  });

  it("部分 null 建议不阻塞其余项的手动命名", async () => {
    setupUnnamed([
      { rawLabel: "未知指标Q", value: 1.2, unit: "mmol/L", pageIndex: 0 },
      { rawLabel: "另一个未知Z", value: 2.2, unit: "U/L", pageIndex: 0 },
    ]);
    vi.mocked(medicalReport.matchUnnamedLabels).mockResolvedValue([
      { label: "未知指标Q", catalogId: null, catalogLabel: null, suggestedCategory: null },
      { label: "另一个未知Z", catalogId: "c::i", catalogLabel: "谷丙转氨酶", suggestedCategory: "肝功能" },
    ]);

    await renderAndParse();
    await waitFor(() => expect(screen.getByText(/AI 建议命名为/)).toBeInTheDocument(), { timeout: 5000 });
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[];
    expect(inputs.length).toBeGreaterThanOrEqual(1);
    fireEvent.change(inputs[0], { target: { value: "手动命名A" } });
    fireEvent.blur(inputs[0]);
    expect(mockImportRecords).not.toHaveBeenCalled();
  });
});
