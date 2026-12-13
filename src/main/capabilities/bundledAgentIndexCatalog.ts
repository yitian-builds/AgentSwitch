import type { AgentIndexBestList, AgentIndexCatalogItem } from '@shared/agentIndex'
import type { ProfileKind } from '@shared/types'

const ALL5: ProfileKind[] = ['claude', 'codex', 'gemini', 'reasonix', 'kiro']
const FOUR: ProfileKind[] = ['claude', 'codex', 'gemini', 'kiro']

export const BUNDLED_AGENTINDEX_ITEMS: AgentIndexCatalogItem[] = [
  {
    slug: 'context7-mcp',
    name: 'Context7 MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Up-to-date version-specific library docs and code examples straight into your prompt.',
    taglineI18n: {
      'zh-CN': '直接拉取主流框架最新版本文档与真实代码示例，告别过时 API 幻觉。',
      'zh-TW': '直接拉取主流框架最新版本文件與真實程式碼範例，告別過時 API 幻覺。',
      ja: '主要ライブラリの最新バージョン対応ドキュメントとコード例を直接供給します。'
    },
    category: 'MCP Servers',
    tags: ['docs', 'knowledge', 'nodejs', 'zero-auth'],
    repoUrl: 'https://github.com/upstash/context7',
    pageUrl: 'https://agentindex.app/en/tool/context7-mcp',
    license: 'MIT',
    stars: 29400,
    starsDelta7d: 1420,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    engineCompat: ALL5,
    editorsPick: {
      date: '2026-12-10',
      why: 'Zero-config stdio MCP that eliminates stale SDK hallucinations across all 5 engines.',
      whyI18n: {
        'zh-CN': '零配置即装即用，五家引擎通用，彻底消除框架版本过时导致的 API 幻觉。',
        'zh-TW': '零設定即裝即用，五家引擎通用，徹底消除框架版本過時導致的 API 幻覺。',
        ja: '設定不要で全5エンジンに対応し、古いSDK知識によるハルシネーションを大幅に減らします。'
      }
    }
  },
  {
    slug: 'playwright-mcp',
    name: 'Playwright MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Official Microsoft browser automation MCP powered by accessibility snapshots.',
    taglineI18n: {
      'zh-CN': '微软官方浏览器自动化 MCP，基于可访问性树精准驱动页面点击、填表与截图。',
      'zh-TW': '微軟官方瀏覽器自動化 MCP，基於無障礙樹精準驅動頁面點擊、填表與截圖。',
      ja: 'アクセシビリティツリーでブラウザ操作や検証を行うMicrosoft公式MCPサーバー。'
    },
    category: 'Browser & Web',
    tags: ['browser', 'e2e', 'testing', 'microsoft'],
    repoUrl: 'https://github.com/microsoft/playwright-mcp',
    pageUrl: 'https://agentindex.app/en/tool/playwright-mcp',
    license: 'Apache-2.0',
    stars: 21800,
    starsDelta7d: 980,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    engineCompat: ALL5,
    editorsPick: {
      date: '2026-12-10',
      why: 'Fast, deterministic DOM interactions without brittle vision-only coordinate clicking.',
      whyI18n: {
        'zh-CN': '比纯视觉点击更稳定高效，适合端到端验证与前端页面自测。',
        'zh-TW': '比純視覺點擊更穩定高效，適合端對端驗證與前端頁面自測。',
        ja: '視覚ベースより高速かつ決定論的にDOM操作でき、E2E検証に最適です。'
      }
    }
  },
  {
    slug: 'github-mcp-server',
    name: 'GitHub MCP Server',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Official GitHub MCP for repositories, pull requests, issues, code search, and Actions.',
    taglineI18n: {
      'zh-CN': 'GitHub 官方 MCP 服务，支持仓库检索、PR 审查、Issue 追踪与 Actions 查询。',
      'zh-TW': 'GitHub 官方 MCP 服務，支援儲存庫檢索、PR 審查、Issue 追蹤與 Actions 查詢。',
      ja: 'リポジトリ・PR・Issue・Actionsを横断操作できるGitHub公式MCPサーバー。'
    },
    category: 'MCP Servers',
    tags: ['github', 'git', 'code-review', 'api-key'],
    repoUrl: 'https://github.com/github/github-mcp-server',
    pageUrl: 'https://agentindex.app/en/tool/github-mcp-server',
    license: 'MIT',
    stars: 24600,
    starsDelta7d: 860,
    commitWeeks12: 12,
    updatedAt: '2026-12-08',
    engineCompat: ALL5
  },
  {
    slug: 'sequential-thinking-mcp',
    name: 'Sequential Thinking MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Structured reflective reasoning scratchpad for complex architecture and debugging.',
    taglineI18n: {
      'zh-CN': '结构化多步反思推理工具，帮助模型拆解复杂架构设计与疑难排查任务。',
      'zh-TW': '結構化多步反思推理工具，幫助模型拆解複雜架構設計與疑難排查任務。',
      ja: '複雑な設計やデバッグを段階的に分解・検証するための構造化思考MCP。'
    },
    category: 'MCP Servers',
    tags: ['reasoning', 'planning', 'zero-auth'],
    repoUrl: 'https://github.com/modelcontextprotocol/servers',
    pageUrl: 'https://agentindex.app/en/tool/sequential-thinking-mcp',
    license: 'MIT',
    stars: 52300,
    starsDelta7d: 1120,
    commitWeeks12: 11,
    updatedAt: '2026-12-07',
    engineCompat: ALL5
  },
  {
    slug: 'filesystem-mcp',
    name: 'Filesystem MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Reference MCP server providing controlled read, search, and edit access to allowed dirs.',
    taglineI18n: {
      'zh-CN': '官方参考文件系统 MCP，在授权目录边界内提供安全可控的读写与检索能力。',
      'zh-TW': '官方參考檔案系統 MCP，在授權目錄邊界內提供安全可控的讀寫與檢索能力。',
      ja: '許可ディレクトリ配下に限定して安全な読み書き・検索を提供する公式Filesystem MCP。'
    },
    category: 'MCP Servers',
    tags: ['files', 'local', 'official'],
    repoUrl: 'https://github.com/modelcontextprotocol/servers',
    pageUrl: 'https://agentindex.app/en/tool/filesystem-mcp',
    license: 'MIT',
    stars: 52300,
    starsDelta7d: 940,
    commitWeeks12: 11,
    updatedAt: '2026-12-07',
    engineCompat: ALL5
  },
  {
    slug: 'fetch-mcp',
    name: 'Fetch MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Lightweight web page fetching and HTML-to-Markdown conversion for clean reading.',
    taglineI18n: {
      'zh-CN': '轻量网页抓取与 Markdown 提纯 MCP，方便 AI 直接阅读技术文档与博客。',
      'zh-TW': '輕量網頁抓取與 Markdown 提純 MCP，方便 AI 直接閱讀技術文件與部落格。',
      ja: 'Webページを取得してMarkdownへ整形し読みやすくする軽量MCP。'
    },
    category: 'Browser & Web',
    tags: ['web', 'markdown', 'python', 'uv'],
    repoUrl: 'https://github.com/modelcontextprotocol/servers',
    pageUrl: 'https://agentindex.app/en/tool/fetch-mcp',
    license: 'MIT',
    stars: 52300,
    starsDelta7d: 710,
    commitWeeks12: 11,
    updatedAt: '2026-12-07',
    engineCompat: ALL5
  },
  {
    slug: 'linear-mcp',
    name: 'Linear MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Remote HTTP MCP server for creating, searching, and updating Linear issues.',
    taglineI18n: {
      'zh-CN': 'Linear 官方远程 HTTP MCP，一次 OAuth 授权后跨引擎管理 Issue 与项目进度。',
      'zh-TW': 'Linear 官方遠端 HTTP MCP，一次 OAuth 授權後跨引擎管理 Issue 與專案進度。',
      ja: 'LinearのIssueやプロジェクトをOAuth連携で操作できる公式リモートHTTP MCP。'
    },
    category: 'Productivity',
    tags: ['issues', 'oauth', 'http', 'remote'],
    repoUrl: 'https://github.com/linear/linear',
    pageUrl: 'https://agentindex.app/en/tool/linear-mcp',
    license: 'MIT',
    stars: 11200,
    starsDelta7d: 410,
    commitWeeks12: 10,
    updatedAt: '2026-12-06',
    engineCompat: FOUR
  },
  {
    slug: 'supabase-mcp',
    name: 'Supabase MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Inspect schemas, run read-only SQL, manage migrations, and inspect edge logs.',
    taglineI18n: {
      'zh-CN': 'Supabase 官方 MCP，支持表结构检查、SQL 查询、迁移管理与日志排查。',
      'zh-TW': 'Supabase 官方 MCP，支援資料表結構檢查、SQL 查詢、遷移管理與日誌排查。',
      ja: 'スキーマ確認・SQL実行・マイグレーション管理を行えるSupabase公式MCP。'
    },
    category: 'Data & Databases',
    tags: ['postgres', 'database', 'sql', 'api-key'],
    repoUrl: 'https://github.com/supabase-community/supabase-mcp',
    pageUrl: 'https://agentindex.app/en/tool/supabase-mcp',
    license: 'Apache-2.0',
    stars: 6400,
    starsDelta7d: 390,
    commitWeeks12: 11,
    updatedAt: '2026-12-08',
    engineCompat: ALL5
  },
  {
    slug: 'figma-mcp',
    name: 'Figma Dev Mode MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Extract design tokens, component hierarchy, and layout specs directly from Figma.',
    taglineI18n: {
      'zh-CN': '直接读取 Figma 设计稿变量、组件层级与布局标注，大幅提升前端还原精度。',
      'zh-TW': '直接讀取 Figma 設計稿變數、元件層級與版面標註，大幅提升前端還原精度。',
      ja: 'Figmaからデザイントークンやレイアウト仕様を直接取得しUI実装を高速化します。'
    },
    category: 'Design & UI',
    tags: ['design', 'ui', 'http', 'oauth'],
    repoUrl: 'https://github.com/figma/figma-context-mcp',
    pageUrl: 'https://agentindex.app/en/tool/figma-mcp',
    license: 'MIT',
    stars: 13800,
    starsDelta7d: 530,
    commitWeeks12: 10,
    updatedAt: '2026-12-05',
    engineCompat: FOUR
  },
  {
    slug: 'sentry-mcp',
    name: 'Sentry MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Pull live stack traces, breadcrumbs, and release regressions straight into debugging.',
    taglineI18n: {
      'zh-CN': '将 Sentry 线上报错堆栈与发布回归上下文直接带入本地调试会话。',
      'zh-TW': '將 Sentry 線上報錯堆疊與發布回歸上下文直接帶入本機除錯工作階段。',
      ja: 'Sentryのスタックトレースや回帰情報をデバッグセッションへ直接取り込みます。'
    },
    category: 'Dev Tooling',
    tags: ['observability', 'debugging', 'errors', 'oauth'],
    repoUrl: 'https://github.com/getsentry/sentry-mcp',
    pageUrl: 'https://agentindex.app/en/tool/sentry-mcp',
    license: 'FSL-1.1-MIT',
    stars: 4900,
    starsDelta7d: 280,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    engineCompat: ALL5
  },
  {
    slug: 'firecrawl-mcp',
    name: 'Firecrawl MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Crawl, scrape, and extract structured JSON from modern JS-rendered websites.',
    taglineI18n: {
      'zh-CN': '面向动态渲染站点的结构化抓取与全站爬取 MCP，支持直接输出 Markdown/JSON。',
      'zh-TW': '面向動態渲染站點的結構化抓取與全站爬取 MCP，支援直接輸出 Markdown/JSON。',
      ja: 'JS描画サイトからMarkdownや構造化JSONを抽出できるFirecrawl公式MCP。'
    },
    category: 'Browser & Web',
    tags: ['scraping', 'crawler', 'api-key'],
    repoUrl: 'https://github.com/mendableai/firecrawl-mcp-server',
    pageUrl: 'https://agentindex.app/en/tool/firecrawl-mcp',
    license: 'MIT',
    stars: 7200,
    starsDelta7d: 440,
    commitWeeks12: 11,
    updatedAt: '2026-12-08',
    engineCompat: ALL5
  },
  {
    slug: 'memory-mcp',
    name: 'Knowledge Graph Memory MCP',
    kind: 'mcp',
    actionTier: 'l1-install',
    tagline: 'Local persistent entity-relation graph so agents remember decisions across sessions.',
    taglineI18n: {
      'zh-CN': '本地持久化知识图谱记忆 MCP，让不同会话与引擎记住长期架构约定。',
      'zh-TW': '本機持久化知識圖譜記憶 MCP，讓不同工作階段與引擎記住長期架構約定。',
      ja: 'ローカル知識グラフでセッションを跨いでプロジェクト判断を記憶するMCP。'
    },
    category: 'MCP Servers',
    tags: ['memory', 'local', 'zero-auth'],
    repoUrl: 'https://github.com/modelcontextprotocol/servers',
    pageUrl: 'https://agentindex.app/en/tool/memory-mcp',
    license: 'MIT',
    stars: 52300,
    starsDelta7d: 620,
    commitWeeks12: 11,
    updatedAt: '2026-12-07',
    engineCompat: ALL5
  }
]

export const BUNDLED_AGENTINDEX_BEST_LISTS: AgentIndexBestList[] = [
  {
    id: 'essential-coding-mcp',
    title: 'Essential Coding MCP Pack',
    titleI18n: { 'zh-CN': '日常开发必备 MCP 榜单', 'zh-TW': '日常開發必備 MCP 榜單', ja: '開発必携 MCP サーバー選' },
    description: 'High-signal, sandbox-friendly MCP servers for docs, browser testing, GitHub, and reasoning.',
    descriptionI18n: {
      'zh-CN': '覆盖最新文档、浏览器自测、GitHub 协作与结构化思考的高频开箱 MCP。',
      'zh-TW': '涵蓋最新文件、瀏覽器自測、GitHub 協作與結構化思考的高頻開箱 MCP。',
      ja: '最新ドキュメント取得・ブラウザ検証・GitHub連携・思考補助の定番MCP集。'
    },
    itemSlugs: ['context7-mcp', 'playwright-mcp', 'github-mcp-server', 'sequential-thinking-mcp', 'sentry-mcp']
  },
  {
    id: 'frontend-design-workflow',
    title: 'Frontend & Design Precision',
    titleI18n: { 'zh-CN': '前端还原与设计工作流', 'zh-TW': '前端還原與設計工作流', ja: 'フロントエンド＆UI実装ワークフロー' },
    description: 'Pair Figma tokens, curated UI Skills, and Playwright verification for pixel-accurate builds.',
    descriptionI18n: {
      'zh-CN': '组合 Figma 设计变量、精选 UI Skill 与 Playwright 验收，端到端提升界面质感。',
      'zh-TW': '組合 Figma 設計變數、精選 UI Skill 與 Playwright 驗收，端對端提升介面質感。',
      ja: 'Figmaトークン、UI設計Skill、Playwright検証を組み合わせて実装精度を高めます。'
    },
    itemSlugs: ['figma-mcp', 'frontend-design-skill', 'playwright-mcp', 'context7-mcp']
  },
  {
    id: 'large-repo-refactoring',
    title: 'Large-Repo Refactoring & Debugging',
    titleI18n: { 'zh-CN': '大型仓库重构与深度排查', 'zh-TW': '大型儲存庫重構與深度排查', ja: '大規模リポジトリのリファクタ＆調査' },
    description: 'Combine LSP symbols, AST search, repo packing, and systematic debugging protocols.',
    descriptionI18n: {
      'zh-CN': '结合 LSP 符号索引、AST 结构替换、仓库上下文打包与系统化排错方法论。',
      'zh-TW': '結合 LSP 符號索引、AST 結構替換、儲存庫上下文打包與系統化排錯方法論。',
      ja: 'LSP・AST検索・リポジトリ梱包・体系的デバッグ手順で大規模改修を支えます。'
    },
    itemSlugs: ['serena-mcp', 'ast-grep', 'repomix', 'systematic-debugging-skill', 'code-review-rule']
  },
  {
    id: 'multi-agent-frameworks',
    title: 'Multi-Agent Orchestration & Evals',
    titleI18n: { 'zh-CN': '多智能体编排与评测选型', 'zh-TW': '多智能體編排與評測選型', ja: 'マルチエージェント基盤＆評価比較' },
    description: 'Compare leading open-source orchestration frameworks and local evaluation suites side-by-side.',
    descriptionI18n: {
      'zh-CN': '横向对比主流多智能体框架与本地评测体系，辅助技术选型。',
      'zh-TW': '橫向對比主流多智能體框架與本機評測體系，輔助技術選型。',
      ja: '主要なマルチエージェント基盤とローカル評価ツールを横並び比較できます。'
    },
    itemSlugs: ['langgraph', 'crewai', 'mastra', 'promptfoo']
  }
]
