# 🏥 PersonalHealthHub

> 个人健康管理平台 — 体检报告识别导入（多模态大模型直读）、健康数据可视化、云端同步

[![React](https://img.shields.io/badge/React-18-blue.svg)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-6.3-646CFF.svg)](https://vitejs.dev/)
[![Supabase](https://img.shields.io/badge/Auth-Supabase-3ECF8E.svg)](https://supabase.com/)
[![TailwindCSS](https://img.shields.io/badge/Tailwind-4.1-06B6D4.svg)](https://tailwindcss.com/)

---

## ✨ 功能特性

### 📊 数据管理
- **手动录入** — 按分类手动添加健康指标数据
- **批量导入** — 支持 Excel/CSV 格式的批量数据导入
- **数据导出** — 导出为 Excel 格式，支持按分类筛选

### 📄 体检报告导入
- **大模型直读** — 报告图片直接提交多模态大模型输出结构化指标 JSON，不做本地 OCR；PDF 先由 PyMuPDF 渲染成页面图片
- **多格式支持** — 支持 PDF、JPG、PNG 格式
- **指标匹配** — 先匹配用户自己维护的指标库，未命中再用内置标准指标词典给出候选建议
- **置信度评分** — 高/中/低三级置信度，确保数据准确性
- **未匹配处理** — 未识别指标归入"未命名"区域，用户可自行命名
- **医生复核** — 对数值量级、单位、串行错位等疑点做二次审查，高置信疑点重读原页确认
- **参考范围补全** — 报告未携带参考范围的指标补全成人标准范围，常见指标另有静态兜底表
- **确认导入** — 匹配结果与新建分类均需用户确认后才写入数据

### 📈 数据可视化
- **趋势图表** — 多指标趋势对比，支持时间范围筛选
- **分类管理** — 可自定义指标分类和项目
- **变更历史** — 完整的指标修改变更记录

### ☁️ 云同步
- **Supabase 认证** — 安全的用户登录和权限管理
- **本地 + 云端双向同步** — 用户数据仅保存在浏览器本地和 Google Drive 备份中
- **自动同步** — 可配置导入后自动上传

### 🎨 UI/UX
- **现代设计** — 简洁优雅的渐变色界面
- **响应式布局** — 适配桌面和移动端
- **流畅动画** — 精心设计的交互动画

---

## 🛠️ 技术栈

| 类别 | 技术 |
|------|------|
| **前端框架** | React 18 + TypeScript |
| **构建工具** | Vite 6 |
| **UI 组件** | Radix UI (shadcn/ui) + TailwindCSS |
| **图表** | Recharts |
| **认证** | Supabase Auth |
| **后端解析** | FastAPI 薄代理 + PyMuPDF 渲染 + 多模态大模型直读（主模型 `deepseek-flash`，备用 `glm-4.6v-flash`） |
| **云存储** | Google Drive API |
| **部署** | Vercel（前端 + 报告解析 Serverless 函数同域） |
| **测试** | Vitest + Playwright |

---

## 📦 快速开始

### 前置要求

- Node.js ≥ 18
- pnpm ≥ 8
- Python 3.11+（可选，用于后端报告解析服务）

### 安装

```bash
# 克隆项目
git clone https://github.com/essentialsa/PersonalHealthHub.git
cd PersonalHealthHub

# 安装依赖
pnpm install

# 配置环境变量
cp .env.example .env
# 编辑 .env 文件，填入你的 Supabase 和 Google Drive 配置

# 启动开发服务器
pnpm dev
```

### 环境变量

创建 `.env` 文件并填入以下配置：

```env
# Supabase 配置
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-key

# Google Drive OAuth
VITE_GOOGLE_DRIVE_CLIENT_ID=your-client-id
VITE_GOOGLE_DRIVE_CLIENT_SECRET=your-client-secret
VITE_GOOGLE_DRIVE_REDIRECT_URI=http://localhost:5173/

# 报告解析服务（按顺序重试，建议：云端优先 + 本地兜底）
VITE_REPORT_PARSER_URLS=https://health-data-mgmt.vercel.app,http://127.0.0.1:8000
```

#### 🔑 如何获取密钥

**Supabase 密钥获取：**
1. 访问 [supabase.com](https://supabase.com/) 注册账号
2. 创建新项目，进入 **Settings → API**
3. 复制 `Project URL` → `VITE_SUPABASE_URL`
4. 复制 `anon public` key → `VITE_SUPABASE_ANON_KEY`

**Google Drive OAuth 密钥获取：**
1. 访问 [Google Cloud Console](https://console.cloud.google.com/)
2. 创建或选择项目 → 启用 **Google Drive API**
3. 进入 **APIs & Services → OAuth consent screen**，配置应用信息
4. 进入 **Credentials → Create Credentials → OAuth client ID**
5. 选择 **Web application**，添加授权回调地址
6. 复制 `Client ID` → `VITE_GOOGLE_DRIVE_CLIENT_ID`
7. 复制 `Client Secret` → `VITE_GOOGLE_DRIVE_CLIENT_SECRET`

**报告解析服务配置：**
1. 生产环境：解析薄代理已随 Vercel 同域部署（`/api/parse`），在 Vercel 环境变量设置
   `VITE_REPORT_PARSER_URLS=https://你的域名` 与 `VISION_LLM_API_KEY`（主模型 `deepseek-flash` 的 key）即可
2. 仅本机使用：`./start_local.sh` 启动本地后端，配置 `VITE_REPORT_PARSER_URLS=http://127.0.0.1:8000`；未配置 `VISION_LLM_API_KEY` 时后端以 `USE_MOCK` 模式返回固定样例
3. 推荐配置：`公网地址,本地地址`，云端不可用时自动兜底本地
4. 备用模型（可选）：`VISION_LLM_FALLBACK_MODEL=glm-4.6v-flash` 与 `VISION_LLM_FALLBACK_API_KEY`（智谱开放平台免费申请）；
   不单独设置 `VISION_LLM_FALLBACK_API_KEY` 时回落到主模型的 key

服务端模型变量（`VISION_LLM_BASE_URL` / `VISION_LLM_MODEL` / `VISION_LLM_FALLBACK_*`）的完整清单见 `.env.example`。

### 构建生产版本

```bash
pnpm build
pnpm preview
```

---

## 🏗️ 项目结构

```
PersonalHealthHub/
├── src/
│   ├── app/
│   │   ├── components/          # React 组件
│   │   │   ├── MedicalReportImportDialog.tsx  # 体检报告导入
│   │   │   ├── ImportRecordsDialog.tsx        # Excel/CSV 导入
│   │   │   ├── AddRecordDialog.tsx            # 手动录入
│   │   │   ├── RecordTable.tsx                # 数据表格
│   │   │   ├── RecordChart.tsx                # 趋势图表
│   │   │   └── ui/                            # shadcn/ui 组件
│   │   ├── services/
│   │   │   └── medicalReport.ts               # 调用解析 API + 指标匹配/归一化
│   │   └── App.tsx                            # 主应用
│   └── styles/                                # 全局样式
├── api/
│   └── report-parser.py                       # Vercel Serverless 入口（复用 FastAPI app）
├── report-parser/                             # 后端报告解析服务（薄代理）
│   ├── main.py                                # FastAPI 入口：/api/parse、/api/match-labels、健康检查
│   ├── parser/
│   │   ├── vision_engine.py                   # 多模态大模型直读 + PyMuPDF 渲染 + 复核/范围补全
│   │   └── label_matcher.py                   # 未匹配指标的语义匹配建议
│   └── tests/
├── .env.example                               # 环境变量样例
├── vercel.json                                # 同域路由与函数配置
├── vite.config.ts
├── package.json
└── README.md
```

---

## 🧪 测试

前端用 Vitest（jsdom + Testing Library，配置在 `vite.config.ts` 的 `test` 段）；
后端用 pytest。`package.json` 未定义 `test` 脚本，直接用下面的命令运行。

```bash
# 前端单元/组件测试（src/**/*.test.ts(x)）
npx vitest run

# 后端测试（需先装好后端依赖）
cd report-parser
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python -m pytest
```

Playwright 仅用于演示录制与截图脚本（`take_screenshots.cjs`、`record_demo.cjs` 等），
仓库没有 Playwright 测试用例或 E2E 测试配置。

---

## 📸 截图

截图不随仓库分发：`screenshots/` 已在 `.gitignore` 中忽略，需要本地生成。

```bash
npm run build && npx vite preview   # 脚本访问 http://localhost:4173
node take_screenshots.cjs           # 另开一个终端运行
```

`take_screenshots.cjs` 用 Playwright 注入演示数据，把截图输出到 `screenshots/demo/`
（`01-homepage.png`、`02-chart.png`、`08-report-import.png` 等）。

> 该脚本目前在第 10 步「添加检验记录」处失败：`getByText('添加检验记录')` 同时匹配到
> 侧边栏与列表区两个按钮，触发 Playwright strict mode 报错。前 9 张图可正常生成，
> 后 3 张（`10-add-record.png`、`11-export.png`、`12-full-page.png`）需要修脚本后才能产出。

---

## 🔐 测试账号

项目使用 Supabase 认证，你可以通过以下方式创建测试账号：

1. 访问 http://localhost:5173
2. 点击"注册"标签
3. 输入邮箱和密码完成注册

或者使用 API 直接创建：

```bash
curl -X POST "https://your-project.supabase.co/auth/v1/signup" \
  -H "apikey: your-anon-key" \
  -H "Content-Type: application/json" \
  -d '{"email":"test@example.com","password":"Test123456!"}'
```

---

## 📝 开发计划

- [ ] 支持更多体检报告格式（PDF 结构化解析）
- [ ] 增加更多指标分类（50+ → 100+）
- [ ] 移动端适配优化
- [ ] 多语言支持（中/英/日）
- [ ] 数据分享功能
- [ ] AI 健康建议

---

## 🤝 贡献

欢迎提交 Issue 和 Pull Request！

---

## 📄 许可证

MIT License

---

**Made with ❤️ by LeoClaw**
