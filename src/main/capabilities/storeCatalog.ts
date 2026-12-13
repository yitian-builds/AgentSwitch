import { normalizeCapabilityName, type RemoteStoreProvider, type StoreEntry } from '@shared/capabilities'

/**
 * Curated starter catalog for the Discover view. It ships with the app (no network) and uses the
 * same `StoreEntry` shape a remote registry returns, so a cloud store only has to add another
 * `RemoteStoreProvider`.
 */

const skill = (name: string, description: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body.trim()}\n`

export const CURATED_ENTRIES: StoreEntry[] = [
  {
    id: 'curated:mcp:context7', kind: 'mcp', name: 'context7', displayName: 'Context7',
    description: 'Up-to-date library and framework documentation pulled into the prompt on demand.',
    descriptions: { 'zh-CN': '按需拉取最新的库与框架文档，避免模型引用过时 API。', 'zh-TW': '按需拉取最新的函式庫與框架文件，避免模型引用過時 API。', ja: '最新のライブラリ／フレームワーク文書を必要に応じて取り込みます。' },
    pack: 'docs', tags: ['docs', 'search'], homepage: 'https://github.com/upstash/context7',
    mcpConfig: { transport: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'] }
  },
  {
    id: 'curated:mcp:playwright', kind: 'mcp', name: 'playwright', displayName: 'Playwright',
    description: 'Drive a real browser: navigate, click, fill forms and take snapshots.',
    descriptions: { 'zh-CN': '驱动真实浏览器：打开页面、点击、填写表单并获取页面快照。', 'zh-TW': '驅動真實瀏覽器：開啟頁面、點擊、填寫表單並取得頁面快照。', ja: '実ブラウザを操作：ページ遷移、クリック、フォーム入力、スナップショット。' },
    pack: 'browser', tags: ['browser', 'testing'], homepage: 'https://github.com/microsoft/playwright-mcp',
    mcpConfig: { transport: 'stdio', command: 'npx', args: ['@playwright/mcp@latest'] }
  },
  {
    id: 'curated:mcp:chrome-devtools', kind: 'mcp', name: 'chrome-devtools', displayName: 'Chrome DevTools',
    description: 'Inspect and debug pages through Chrome DevTools: console, network, performance traces.',
    descriptions: { 'zh-CN': '通过 Chrome DevTools 调试网页：控制台、网络请求与性能追踪。', 'zh-TW': '透過 Chrome DevTools 除錯網頁：主控台、網路請求與效能追蹤。', ja: 'Chrome DevTools でページを調査：コンソール、ネットワーク、パフォーマンス。' },
    pack: 'browser', tags: ['browser', 'debug'], homepage: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
    mcpConfig: { transport: 'stdio', command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] }
  },
  {
    id: 'curated:mcp:github', kind: 'mcp', name: 'github', displayName: 'GitHub',
    description: 'Issues, pull requests, code search and repository actions through the GitHub MCP server.',
    descriptions: { 'zh-CN': '通过 GitHub 官方 MCP 处理 Issue、PR、代码搜索与仓库操作。', 'zh-TW': '透過 GitHub 官方 MCP 處理 Issue、PR、程式碼搜尋與儲存庫操作。', ja: 'GitHub 公式 MCP で Issue、PR、コード検索、リポジトリ操作。' },
    pack: 'dev', tags: ['git', 'github'], homepage: 'https://github.com/github/github-mcp-server',
    mcpConfig: { transport: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } },
    requires: ['GITHUB_TOKEN']
  },
  {
    id: 'curated:mcp:figma', kind: 'mcp', name: 'figma', displayName: 'Figma (Dev Mode)',
    description: 'Read frames, variables and components from the Figma desktop app (Dev Mode MCP server).',
    descriptions: { 'zh-CN': '从 Figma 桌面端（Dev Mode MCP）读取画框、变量与组件。', 'zh-TW': '從 Figma 桌面版（Dev Mode MCP）讀取畫框、變數與元件。', ja: 'Figma デスクトップ（Dev Mode MCP）からフレームや変数を読み取ります。' },
    pack: 'design', tags: ['design'], homepage: 'https://help.figma.com/hc/en-us/articles/32132100833559',
    mcpConfig: { transport: 'http', url: 'http://127.0.0.1:3845/mcp' }
  },
  {
    id: 'curated:mcp:sequential-thinking', kind: 'mcp', name: 'sequential-thinking', displayName: 'Sequential Thinking',
    description: 'A scratchpad tool for step-by-step reasoning on complex problems.',
    descriptions: { 'zh-CN': '为复杂问题提供逐步推理的思考草稿工具。', 'zh-TW': '為複雜問題提供逐步推理的思考草稿工具。', ja: '複雑な問題を段階的に考えるための思考メモツール。' },
    pack: 'reasoning', tags: ['reasoning'], homepage: 'https://github.com/modelcontextprotocol/servers',
    mcpConfig: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'] }
  },
  {
    id: 'curated:mcp:memory', kind: 'mcp', name: 'memory', displayName: 'Memory',
    description: 'A local knowledge graph the model can read from and write to across sessions.',
    descriptions: { 'zh-CN': '本地知识图谱，让模型跨会话读写长期记忆。', 'zh-TW': '本機知識圖譜，讓模型跨工作階段讀寫長期記憶。', ja: 'セッションをまたいで読み書きできるローカル知識グラフ。' },
    pack: 'reasoning', tags: ['memory'], homepage: 'https://github.com/modelcontextprotocol/servers',
    mcpConfig: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] }
  },
  {
    id: 'curated:mcp:fetch', kind: 'mcp', name: 'fetch', displayName: 'Fetch',
    description: 'Fetch a web page and convert it to Markdown for the model.',
    descriptions: { 'zh-CN': '抓取网页并转为 Markdown 交给模型阅读。', 'zh-TW': '抓取網頁並轉為 Markdown 交給模型閱讀。', ja: 'Web ページを取得し Markdown に変換します。' },
    pack: 'docs', tags: ['web'], homepage: 'https://github.com/modelcontextprotocol/servers',
    mcpConfig: { transport: 'stdio', command: 'uvx', args: ['mcp-server-fetch'] }
  },
  {
    id: 'curated:skill:code-review', kind: 'skill', name: 'code-review', displayName: 'Code Review',
    description: 'Review the current changes for bugs, risky edge cases and missing tests before committing.',
    descriptions: { 'zh-CN': '提交前审查当前改动：找出 Bug、高风险边界情况与缺失的测试。', 'zh-TW': '提交前審查目前變更：找出 Bug、高風險邊界情況與缺少的測試。', ja: 'コミット前に変更をレビューし、バグや境界ケース、テスト不足を指摘します。' },
    pack: 'agentswitch-starter', tags: ['review'],
    content: skill('code-review', 'Review the current changes for bugs, risky edge cases and missing tests before committing.', `
# Code review

1. Read the diff of the working tree (or the files the user names).
2. For each change, look for: logic errors, unhandled errors, edge cases (empty, null, very large, concurrent), security issues and behaviour changes callers may not expect.
3. Check whether tests cover the change; name the missing cases.
4. Report findings ranked by severity with \`file:line\`, the failure scenario and a concrete fix. Skip style nits unless they change meaning.`)
  },
  {
    id: 'curated:skill:commit-message', kind: 'skill', name: 'commit-message', displayName: 'Commit Message',
    description: 'Write a conventional commit message from the staged changes.',
    descriptions: { 'zh-CN': '根据已暂存的改动生成规范的 Conventional Commit 提交说明。', 'zh-TW': '依據已暫存的變更產生規範的 Conventional Commit 提交說明。', ja: 'ステージ済みの変更から Conventional Commit 形式のメッセージを作成します。' },
    pack: 'agentswitch-starter', tags: ['git'],
    content: skill('commit-message', 'Write a conventional commit message from the staged changes.', `
# Commit message

Read \`git diff --staged\`. Write one commit message:
- Subject: \`type(scope): summary\` in the imperative, at most 72 characters (types: feat, fix, refactor, perf, docs, test, chore).
- Body: what changed and why, wrapped at 72 columns; mention breaking changes explicitly.
Print the message only; do not commit unless asked.`)
  },
  {
    id: 'curated:skill:explain-code', kind: 'skill', name: 'explain-code', displayName: 'Explain Code',
    description: 'Explain how a file, function or feature works, with a short call-flow walkthrough.',
    descriptions: { 'zh-CN': '讲清一个文件、函数或功能如何工作，并附简短的调用链说明。', 'zh-TW': '講清一個檔案、函式或功能如何運作，並附簡短的呼叫鏈說明。', ja: 'ファイルや関数、機能の仕組みを呼び出しの流れとともに説明します。' },
    pack: 'agentswitch-starter', tags: ['learning'],
    content: skill('explain-code', 'Explain how a file, function or feature works, with a short call-flow walkthrough.', `
# Explain code

1. Locate the entry point the user asked about.
2. Trace the main call path (at most ~8 hops) and the data it carries.
3. Explain in plain language: purpose, inputs/outputs, key decisions, gotchas.
4. Reference code as \`path:line\`. Keep it short; offer to go deeper on a specific part.`)
  },
  {
    id: 'curated:skill:write-tests', kind: 'skill', name: 'write-tests', displayName: 'Write Tests',
    description: 'Add focused unit tests for a change using the project’s existing test framework.',
    descriptions: { 'zh-CN': '使用项目现有测试框架，为改动补充聚焦的单元测试。', 'zh-TW': '使用專案現有測試框架，為變更補充聚焦的單元測試。', ja: '既存のテストフレームワークで変更に焦点を当てた単体テストを追加します。' },
    pack: 'agentswitch-starter', tags: ['testing'],
    content: skill('write-tests', 'Add focused unit tests for a change using the project’s existing test framework.', `
# Write tests

1. Find the project's test framework and an existing test next to the code.
2. Cover: the happy path, each branch, boundary values and one failure mode.
3. Follow the local conventions (naming, fixtures, mocks). No snapshot tests unless the project uses them.
4. Run only the affected tests and report the result.`)
  }
]

export const curatedProvider: RemoteStoreProvider = {
  id: 'curated',
  label: 'AgentSwitch',
  fetchCatalog: async () => CURATED_ENTRIES
}

/** Registry JSON served by a remote store: `{ entries: StoreEntry[] }` or a bare array. */
export function parseStoreManifest(raw: unknown, sourceId: string): StoreEntry[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)
    ? (raw as { entries: unknown[] }).entries : []
  const entries: StoreEntry[] = []
  for (const value of list.slice(0, 500)) {
    if (!value || typeof value !== 'object') continue
    const e = value as Record<string, unknown>
    const kind = e.kind === 'skill' || e.kind === 'mcp' || e.kind === 'agent' ? e.kind : null
    if (!kind || typeof e.name !== 'string' || !e.name.trim()) continue
    entries.push({
      id: `${sourceId}:${kind}:${e.name}`,
      kind,
      name: e.name.trim(),
      displayName: typeof e.displayName === 'string' ? e.displayName : e.name.trim(),
      description: typeof e.description === 'string' ? e.description : '',
      ...(e.descriptions && typeof e.descriptions === 'object' ? { descriptions: e.descriptions as Record<string, string> } : {}),
      ...(typeof e.pack === 'string' ? { pack: e.pack } : {}),
      ...(Array.isArray(e.tags) ? { tags: e.tags.filter((t): t is string => typeof t === 'string').slice(0, 8) } : {}),
      ...(typeof e.homepage === 'string' && /^https:\/\//u.test(e.homepage) ? { homepage: e.homepage } : {}),
      ...(e.mcpConfig && typeof e.mcpConfig === 'object' ? { mcpConfig: e.mcpConfig as StoreEntry['mcpConfig'] } : {}),
      ...(Array.isArray(e.requires) ? { requires: e.requires.filter((t): t is string => typeof t === 'string') } : {}),
      ...(typeof e.content === 'string' ? { content: e.content } : {}),
      ...(typeof e.contentUrl === 'string' && /^https:\/\//u.test(e.contentUrl) ? { contentUrl: e.contentUrl } : {})
    })
  }
  return entries
}

/** Remote registry adapter: the slot a cloud store plugs into (`AGENTSWITCH_CAPABILITY_REGISTRY`). */
export function remoteRegistryProvider(url: string, fetcher: typeof fetch = fetch): RemoteStoreProvider {
  return {
    id: 'remote',
    label: new URL(url).host,
    async fetchCatalog(signal) {
      const response = await fetcher(url, { signal, headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return parseStoreManifest(await response.json(), 'remote')
    }
  }
}

// ---- built-in MCP briefs --------------------------------------------------------------------------

type Brief = { en: string; 'zh-CN': string; 'zh-TW': string; ja: string }

/**
 * One-line summaries for well-known MCP servers that are not in the curated catalog, so compact
 * lists show what a connector does instead of its launch command. Keyed by normalized name.
 */
const KNOWN_MCP_BRIEFS: Record<string, Brief> = {
  xcodebuildmcp: { en: 'Build, run and test Xcode projects and simulators.', 'zh-CN': '构建、运行与测试 Xcode 项目和模拟器', 'zh-TW': '建置、執行與測試 Xcode 專案和模擬器', ja: 'Xcode プロジェクトとシミュレータのビルド・実行・テスト' },
  xcode: { en: 'Drive the running Xcode app: build, previews, tests and docs.', 'zh-CN': '操作正在运行的 Xcode：构建、预览、测试与文档检索', 'zh-TW': '操作執行中的 Xcode：建置、預覽、測試與文件檢索', ja: '起動中の Xcode を操作：ビルド、プレビュー、テスト、ドキュメント' },
  drawio: { en: 'Create and edit draw.io diagrams.', 'zh-CN': '创建与编辑 draw.io 流程图和架构图', 'zh-TW': '建立與編輯 draw.io 流程圖和架構圖', ja: 'draw.io の図を作成・編集' },
  blender: { en: 'Inspect and script the running Blender scene.', 'zh-CN': '读取并脚本化操作正在运行的 Blender 场景', 'zh-TW': '讀取並以腳本操作執行中的 Blender 場景', ja: '起動中の Blender シーンを調査・スクリプト操作' },
  'cloudflare-api': { en: 'Manage Cloudflare accounts, Workers, DNS and more through the API.', 'zh-CN': '通过 API 管理 Cloudflare 账户、Workers 与 DNS', 'zh-TW': '透過 API 管理 Cloudflare 帳戶、Workers 與 DNS', ja: 'API 経由で Cloudflare のアカウント・Workers・DNS を管理' },
  stripe: { en: 'Manage Stripe payments, customers, subscriptions and invoices via MCP.', 'zh-CN': '通过 Stripe 官方 MCP 管理支付、客户、订阅与账单', 'zh-TW': '透過 Stripe 官方 MCP 管理支付、客戶、訂閱與帳單', ja: 'Stripe 公式 MCP で決済・顧客・サブスクリプション・請求を管理' },
  figma: { en: 'Read design frames, variables, tokens and components from Figma.', 'zh-CN': '读取 Figma 设计画框、变量、样式 Token 与组件结构', 'zh-TW': '讀取 Figma 設計畫框、變數、樣式 Token 與元件結構', ja: 'Figma からフレーム・変数・トークン・コンポーネントを取得' },
  vercel: { en: 'Inspect Vercel deployments, projects, domains and build logs.', 'zh-CN': '查看与管理 Vercel 部署、项目、域名与构建日志', 'zh-TW': '檢視與管理 Vercel 部署、專案、網域與建置日誌', ja: 'Vercel のデプロイ・プロジェクト・ドメイン・ビルドログを管理' },
  atlassian: { en: 'Search and update Jira issues and Confluence pages.', 'zh-CN': '检索与更新 Jira 任务和 Confluence 文档', 'zh-TW': '檢索與更新 Jira 任務和 Confluence 文件', ja: 'Jira の課題と Confluence ページを検索・更新' },
  filesystem: { en: 'Read and write files in allowed local folders.', 'zh-CN': '在允许的本地目录中读写文件', 'zh-TW': '在允許的本機目錄中讀寫檔案', ja: '許可されたローカルフォルダのファイルを読み書き' },
  puppeteer: { en: 'Automate a headless Chrome browser.', 'zh-CN': '自动化操作无头 Chrome 浏览器', 'zh-TW': '自動化操作無頭 Chrome 瀏覽器', ja: 'ヘッドレス Chrome を自動操作' },
  notion: { en: 'Search and edit Notion pages and databases.', 'zh-CN': '搜索与编辑 Notion 页面和数据库', 'zh-TW': '搜尋與編輯 Notion 頁面和資料庫', ja: 'Notion のページとデータベースを検索・編集' },
  linear: { en: 'Read and update Linear issues and projects.', 'zh-CN': '读取与更新 Linear 任务和项目', 'zh-TW': '讀取與更新 Linear 任務和專案', ja: 'Linear の Issue とプロジェクトを参照・更新' },
  sentry: { en: 'Look up Sentry issues, events and releases.', 'zh-CN': '查询 Sentry 错误、事件与发布记录', 'zh-TW': '查詢 Sentry 錯誤、事件與發佈記錄', ja: 'Sentry のエラー・イベント・リリースを参照' },
  supabase: { en: 'Query and manage Supabase projects and databases.', 'zh-CN': '查询与管理 Supabase 项目和数据库', 'zh-TW': '查詢與管理 Supabase 專案和資料庫', ja: 'Supabase のプロジェクトとデータベースを管理' },
  slack: { en: 'Read and post messages in Slack workspaces.', 'zh-CN': '读取与发送 Slack 工作区消息', 'zh-TW': '讀取與傳送 Slack 工作區訊息', ja: 'Slack ワークスペースのメッセージを読み書き' },
  'ziva-godot': { en: 'Inspect and edit the open Godot project.', 'zh-CN': '读取与编辑当前打开的 Godot 项目', 'zh-TW': '讀取與編輯目前開啟的 Godot 專案', ja: '開いている Godot プロジェクトを参照・編集' }
}

const localeKey = (locale: string): keyof Brief => (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja' ? locale : 'en')

/**
 * Built-in summary for an MCP server without its own description: curated store entries first,
 * then the well-known list. `translated` is set for non-English locales.
 */
export function knownMcpBrief(name: string, locale: string): { description: string; translated?: string } | null {
  const key = normalizeCapabilityName(name)
  const curated = CURATED_ENTRIES.find((entry) => entry.kind === 'mcp' && normalizeCapabilityName(entry.name) === key)
  const lang = localeKey(locale)
  if (curated) {
    const translated = lang === 'en' ? undefined : curated.descriptions?.[lang]
    return { description: curated.description, ...(translated ? { translated } : {}) }
  }
  const brief = KNOWN_MCP_BRIEFS[key]
  if (!brief) return null
  return { description: brief.en, ...(lang === 'en' ? {} : { translated: brief[lang] }) }
}
