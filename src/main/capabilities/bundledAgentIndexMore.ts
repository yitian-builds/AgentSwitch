import type { AgentIndexCatalogItem } from '@shared/agentIndex'
import type { ProfileKind } from '@shared/types'

const ALL5: ProfileKind[] = ['claude', 'codex', 'gemini', 'reasonix', 'kiro']
const FOUR: ProfileKind[] = ['claude', 'codex', 'gemini', 'kiro']

export const BUNDLED_AGENTINDEX_MORE_ITEMS: AgentIndexCatalogItem[] = [
  {
    slug: 'frontend-design-skill',
    name: 'Frontend Design Skill',
    kind: 'skill',
    actionTier: 'l1-install',
    tagline: 'Curated SKILL.md workflow enforcing intentional typography and solid surface hierarchy.',
    taglineI18n: {
      'zh-CN': '精选前端设计 Skill，约束排版层级、实色表面体系与微交互规范，减少泛滥模板感。',
      'zh-TW': '精選前端設計 Skill，約束排版層級、實色表面體系與微互動規範，減少泛濫模板感。',
      ja: '洗練されたタイポグラフィとUI階層を担保するフロントエンド設計用SKILL.md。'
    },
    category: 'Design & UI',
    tags: ['skill', 'frontend', 'design-system'],
    repoUrl: 'https://github.com/anthropics/skills',
    pageUrl: 'https://agentindex.app/en/tool/frontend-design-skill',
    license: 'Apache-2.0',
    stars: 18900,
    starsDelta7d: 790,
    commitWeeks12: 9,
    updatedAt: '2026-12-06',
    engineCompat: ALL5,
    editorsPick: {
      date: '2026-12-10',
      why: 'Pinned to an immutable commit SHA so you can audit the exact SKILL.md before installing.',
      whyI18n: {
        'zh-CN': '锁定 40 位 Commit SHA 防上游静默篡改，安装前可完整预览文件来源。',
        'zh-TW': '鎖定 40 位 Commit SHA 防上游靜默竄改，安裝前可完整預覽檔案來源。',
        ja: '40桁のCommit SHAで固定されており、安全にレビューしてから導入できます。'
      }
    }
  },
  {
    slug: 'systematic-debugging-skill',
    name: 'Systematic Debugging Skill',
    kind: 'skill',
    actionTier: 'l1-install',
    tagline: 'Four-phase root-cause investigation protocol: reproduce, isolate, hypothesize, verify.',
    taglineI18n: {
      'zh-CN': '四阶段根因排查 Skill（复现 → 隔离 → 假设 → 验证），避免盲目试错改坏代码。',
      'zh-TW': '四階段根因排查 Skill（重現 → 隔離 → 假設 → 驗證），避免盲目試錯改壞程式碼。',
      ja: '再現・切り分け・仮説・検証の4段階で根本原因を特定するデバッグ用Skill。'
    },
    category: 'Skills & Rules',
    tags: ['skill', 'debugging', 'engineering'],
    repoUrl: 'https://github.com/obra/superpowers',
    pageUrl: 'https://agentindex.app/en/tool/systematic-debugging-skill',
    license: 'MIT',
    stars: 16200,
    starsDelta7d: 910,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    engineCompat: ALL5
  },
  {
    slug: 'code-review-rule',
    name: 'Strict Code Review Rule',
    kind: 'rule',
    actionTier: 'l1-install',
    tagline: 'Portable rule pack checking security boundaries, edge cases, and test coverage.',
    taglineI18n: {
      'zh-CN': '跨引擎代码审查规则，自动聚焦安全边界、异常分支与测试覆盖率。',
      'zh-TW': '跨引擎程式碼審查規則，自動聚焦安全邊界、異常分支與測試覆蓋率。',
      ja: 'セキュリティ境界・エッジケース・テスト網羅率を点検するポータブルレビュー規則。'
    },
    category: 'Skills & Rules',
    tags: ['rule', 'review', 'security'],
    repoUrl: 'https://github.com/obra/superpowers',
    pageUrl: 'https://agentindex.app/en/tool/code-review-rule',
    license: 'MIT',
    stars: 16200,
    starsDelta7d: 640,
    commitWeeks12: 12,
    updatedAt: '2026-12-08',
    engineCompat: ALL5
  },
  {
    slug: 'mcp-builder-skill',
    name: 'MCP Server Builder Skill',
    kind: 'skill',
    actionTier: 'l1-install',
    tagline: 'Guide and evaluation harness for building high-quality TypeScript or Python MCP servers.',
    taglineI18n: {
      'zh-CN': '手把手构建高质量 TypeScript / Python MCP 服务的完整工程指南与验收清单。',
      'zh-TW': '手把手建構高品質 TypeScript / Python MCP 服務的完整工程指南與驗收清單。',
      ja: '高品質なTypeScript/Python製MCPサーバーを構築・評価するための設計Skill。'
    },
    category: 'Skills & Rules',
    tags: ['skill', 'mcp', 'typescript', 'python'],
    repoUrl: 'https://github.com/anthropics/skills',
    pageUrl: 'https://agentindex.app/en/tool/mcp-builder-skill',
    license: 'Apache-2.0',
    stars: 18900,
    starsDelta7d: 520,
    commitWeeks12: 9,
    updatedAt: '2026-12-06',
    engineCompat: ALL5
  },
  {
    slug: 'repomix',
    name: 'Repomix',
    kind: 'tool',
    actionTier: 'l2-ai-assist',
    tagline: 'Pack an entire codebase into a single token-counted, AI-friendly context bundle.',
    taglineI18n: {
      'zh-CN': '将整个代码仓库打包为带 Token 计数的 AI 友好上下文文件，适合跨文件全局审阅。',
      'zh-TW': '將整個程式碼儲存庫打包為帶 Token 計數的 AI 友好上下文檔案，適合跨檔案全域審閱。',
      ja: 'リポジトリ全体をトークン数付きでAI向け単一ファイルへ梱包するCLIツール。'
    },
    category: 'Dev Tooling',
    tags: ['cli', 'context', 'packing', 'nodejs'],
    repoUrl: 'https://github.com/yamadashy/repomix',
    pageUrl: 'https://agentindex.app/en/tool/repomix',
    license: 'MIT',
    stars: 19400,
    starsDelta7d: 610,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    installCommand: 'npx repomix@latest',
    engineCompat: ALL5
  },
  {
    slug: 'ast-grep',
    name: 'ast-grep (sg)',
    kind: 'tool',
    actionTier: 'l2-ai-assist',
    tagline: 'Structural AST code search, linting, and mass refactoring CLI written in Rust.',
    taglineI18n: {
      'zh-CN': 'Rust 编写的语法树级代码搜索与批量重构 CLI，比正则替换更精准安全。',
      'zh-TW': 'Rust 編寫的語法樹級程式碼搜尋與批次重構 CLI，比正規表示式替換更精準安全。',
      ja: 'ASTベースで高精度なコード検索・一括リファクタリングを行うRust製CLI。'
    },
    category: 'Dev Tooling',
    tags: ['ast', 'refactoring', 'rust', 'cli'],
    repoUrl: 'https://github.com/ast-grep/ast-grep',
    pageUrl: 'https://agentindex.app/en/tool/ast-grep',
    license: 'MIT',
    stars: 11300,
    starsDelta7d: 350,
    commitWeeks12: 12,
    updatedAt: '2026-12-08',
    installCommand: 'brew install ast-grep',
    engineCompat: ALL5
  },
  {
    slug: 'agent-browser',
    name: 'Browser Use',
    kind: 'tool',
    actionTier: 'l2-ai-assist',
    tagline: 'Python framework enabling AI agents to control real Chromium sessions for web tasks.',
    taglineI18n: {
      'zh-CN': '高人气 Python 浏览器代理框架，适合需要自定义脚本编排的复杂网页自动化任务。',
      'zh-TW': '高人氣 Python 瀏覽器代理框架，適合需要自訂腳本編排的複雜網頁自動化任務。',
      ja: 'AIエージェントに実ブラウザを自律操作させるPython向けブラウザ自動化基盤。'
    },
    category: 'Browser & Web',
    tags: ['browser', 'python', 'automation'],
    repoUrl: 'https://github.com/browser-use/browser-use',
    pageUrl: 'https://agentindex.app/en/tool/agent-browser',
    license: 'MIT',
    stars: 63500,
    starsDelta7d: 1850,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    installCommand: 'uv pip install browser-use && playwright install chromium',
    engineCompat: ALL5
  },
  {
    slug: 'serena-mcp',
    name: 'Serena Coding Agent Toolkit',
    kind: 'mcp',
    actionTier: 'l2-ai-assist',
    tagline: 'LSP-powered semantic symbol search, find-references, and surgical code editing via uvx.',
    taglineI18n: {
      'zh-CN': '基于 LSP 语言服务器的语义符号查找与精准编辑工具集，适合大型多语言仓库。',
      'zh-TW': '基於 LSP 語言伺服器的語意符號查找與精準編輯工具集，適合大型多語言儲存庫。',
      ja: 'LSP連携でシンボル検索や参照解決を行う大規模リポジトリ向けコーディング支援MCP。'
    },
    category: 'Dev Tooling',
    tags: ['lsp', 'symbols', 'uv', 'refactoring'],
    repoUrl: 'https://github.com/oraios/serena',
    pageUrl: 'https://agentindex.app/en/tool/serena-mcp',
    license: 'MIT',
    stars: 14100,
    starsDelta7d: 730,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    installCommand: 'uvx --from git+https://github.com/oraios/serena serena start-mcp-server',
    engineCompat: ALL5
  },
  {
    slug: 'langgraph',
    name: 'LangGraph',
    kind: 'tool',
    actionTier: 'l3-browse',
    tagline: 'Stateful, graph-based orchestration framework for durable multi-agent workflows.',
    taglineI18n: {
      'zh-CN': '基于有向状态图的多智能体编排框架，原生支持持久化检查点与人机协同审批。',
      'zh-TW': '基於有向狀態圖的多智能體編排框架，原生支援持久化檢查點與人機協同審批。',
      ja: '状態永続化とHuman-in-the-Loopを備えたグラフ型マルチエージェント基盤。'
    },
    category: 'Multi-Agent',
    tags: ['framework', 'workflow', 'python', 'typescript'],
    repoUrl: 'https://github.com/langchain-ai/langgraph',
    pageUrl: 'https://agentindex.app/en/tool/langgraph',
    license: 'MIT',
    stars: 18400,
    starsDelta7d: 520,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    engineCompat: ALL5
  },
  {
    slug: 'crewai',
    name: 'CrewAI',
    kind: 'tool',
    actionTier: 'l3-browse',
    tagline: 'Role-playing autonomous multi-agent framework built for collaborative agent teams.',
    taglineI18n: {
      'zh-CN': '面向角色分工协作的多智能体框架，适合快速搭建调研、写作与分析型 Agent 团队。',
      'zh-TW': '面向角色分工協作的多智能體框架，適合快速搭建調研、寫作與分析型 Agent 團隊。',
      ja: '役割分担型のエージェントチームを素早く構築できる自律マルチエージェント基盤。'
    },
    category: 'Multi-Agent',
    tags: ['framework', 'roles', 'python'],
    repoUrl: 'https://github.com/crewAIInc/crewAI',
    pageUrl: 'https://agentindex.app/en/tool/crewai',
    license: 'MIT',
    stars: 34200,
    starsDelta7d: 690,
    commitWeeks12: 12,
    updatedAt: '2026-12-08',
    engineCompat: ['claude', 'codex', 'gemini', 'reasonix']
  },
  {
    slug: 'mastra',
    name: 'Mastra',
    kind: 'tool',
    actionTier: 'l3-browse',
    tagline: 'TypeScript-first AI agent framework with built-in workflows, RAG, evals, and MCP.',
    taglineI18n: {
      'zh-CN': 'TypeScript 优先的全栈 AI Agent 框架，内置工作流编排、RAG、评测与 MCP 支持。',
      'zh-TW': 'TypeScript 優先的全端 AI Agent 框架，內建工作流編排、RAG、評測與 MCP 支援。',
      ja: 'ワークフロー・RAG・評価・MCP対応を備えたTypeScriptファーストのAgent基盤。'
    },
    category: 'Multi-Agent',
    tags: ['typescript', 'framework', 'rag', 'evals'],
    repoUrl: 'https://github.com/mastra-ai/mastra',
    pageUrl: 'https://agentindex.app/en/tool/mastra',
    license: 'Apache-2.0',
    stars: 16900,
    starsDelta7d: 880,
    commitWeeks12: 12,
    updatedAt: '2026-12-09',
    engineCompat: FOUR
  },
  {
    slug: 'promptfoo',
    name: 'Promptfoo',
    kind: 'tool',
    actionTier: 'l3-browse',
    tagline: 'Local-first LLM evaluation, regression testing, and red-teaming suite for agents.',
    taglineI18n: {
      'zh-CN': '本地优先的提示词与 Agent 回归评测、红队安全测试套件，方便对比多模型效果。',
      'zh-TW': '本機優先的提示詞與 Agent 回歸評測、紅隊安全測試套件，方便對比多模型效果。',
      ja: 'プロンプトやエージェントの回帰評価・レッドチーミングを行うローカル完結型テスト基盤。'
    },
    category: 'Eval & Security',
    tags: ['evals', 'red-team', 'testing', 'cli'],
    repoUrl: 'https://github.com/promptfoo/promptfoo',
    pageUrl: 'https://agentindex.app/en/tool/promptfoo',
    license: 'MIT',
    stars: 9600,
    starsDelta7d: 410,
    commitWeeks12: 12,
    updatedAt: '2026-12-08',
    installCommand: 'npx promptfoo@latest init',
    engineCompat: ALL5
  }
]
