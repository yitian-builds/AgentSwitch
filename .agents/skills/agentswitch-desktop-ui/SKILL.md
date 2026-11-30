---
name: agentswitch-desktop-ui
description: AgentSwitch desktop UI design system and engineering rules covering macOS window chrome, semantic engine & capability color tokens, unified iconography, adaptive overlays, and light/dark parity.
---

# AgentSwitch Desktop UI Specification

Use this specification for every renderer UI, CSS token, icon, and Electron window chrome change in AgentSwitch.

---

## 1. Core Desktop Principles

- **Light & Dark Parity**: Every surface, border, icon tint, and semantic badge must define tuned values for both `:root` (light) and `.dark` (dark), maintaining readable WCAG AA contrast.
- **No CSS Backdrop Blur**: Never use `backdrop-blur` or `backdrop-filter` anywhere in the app.
- **No Card-in-Card (严禁「框套框」)**: Prefer flat structural hairlines (`--hairline` / `--editor-hairline`), subtle fills (`--fill`), and clean spacing over nested bordered boxes.
- **Restrained Desktop Density**: Use native macOS proportions, tabular numerals (`tabular-nums`), hairline dividers, and calm hover states. Keep traffic-light safe areas (`TRAFFIC_LIGHT_SAFE_LEFT_PX`), full-screen sync, and window drag regions (`.drag` / `.no-drag`) intact.
- **Adaptive Overlays & Wrapping**: Popovers, context menus, and confirmation/form modals scale with content within viewport-clamped bounds and apply `min-w-0 break-words [overflow-wrap:anywhere]` to dynamic titles/paths. Large workspace sheets (`WorkspaceSheetModal`) keep their fixed unified frame.

---

## 2. macOS Window Chrome & Surface Separation

- **Main Window (`src/main/index.ts`)** uses standard Electron macOS chrome with `titleBarStyle: 'hiddenInset'` and `trafficLightPosition: { x: 20, y: 19 }`. Initialize the theme before creating the window. Set its solid `backgroundColor` to `#f7f7f8` in light mode and `#18181b` in dark mode, and update it whenever the effective theme changes.
- **Three opaque surface tiers** apply in both themes. Keep the window and all three tiers 100% opaque. Native glass effects, transparent window backgrounds, and CSS backdrop blur are prohibited.
  - **Tier 0 · Window chrome** uses `--sidebar` and `--editor-chrome` for the sidebar and top bars, with `--editor-hairline` dividers.
  - **Tier 1 · Main content** uses `--canvas` for the renderer root and `--chat-canvas` and `--editor-canvas` for the chat, editor, and Git workbench.
  - **Tier 2 · Overlays** uses `--surface`, `--elevated`, and `--surface-2` for dialogs, Settings, popovers, and menus.

---

## 3. Semantic Color System

### AI Engine Brand Tokens
Each engine has a foreground accent (`--engine-<kind>`) and soft tinted surface (`--engine-<kind>-soft`, ~10–14% alpha) for icon badges, active engine chips, and usage accents:

| Engine | Palette | Light FG | Dark FG | Soft Tint |
| :--- | :--- | :--- | :--- | :--- |
| **Claude** | Terracotta / Coral | `#a7472c` | `#e58a6c` | `rgba(217, 119, 87, 0.12 / 0.16)` |
| **Codex** | Emerald | `#087258` | `#34d399` | `rgba(16, 163, 127, 0.12 / 0.16)` |
| **Gemini / agy** | Sapphire Blue | `#2358ce` | `#60a5fa` | `rgba(49, 134, 255, 0.12 / 0.16)` |
| **DeepSeek / Reasonix** | Cobalt / Indigo | `#4338ca` | `#959eff` | `rgba(79, 70, 229, 0.12 / 0.16)` |

### 5 Extension Capability Tokens
Used consistently across `/` Quick Capability popover, Settings → Extensions, and composer chips:

| Capability | Palette | Light FG | Dark FG | Soft Tint |
| :--- | :--- | :--- | :--- | :--- |
| **Skills** | Violet | `#6d28d9` | `#b49afa` | `rgba(124, 58, 237, 0.11 / 0.16)` |
| **Agents** | Indigo | `#4338ca` | `#959eff` | `rgba(67, 56, 202, 0.11 / 0.16)` |
| **Plugins** | Amber | `#9a4607` | `#fbbf24` | `rgba(217, 119, 6, 0.12 / 0.16)` |
| **MCP** | Teal / Cyan | `#0f6b64` | `#2dd4bf` | `rgba(13, 148, 136, 0.12 / 0.16)` |
| **Rules & Hooks (`context`)** | Rose | `#be123c` | `#fb8498` | `rgba(225, 29, 72, 0.11 / 0.16)` |

---

## 4. Unified Iconography

- **Stroke & Sizing**: Standard UI icons use `strokeWidth={1.75}`, rounded caps/joins, and the `14px / 16px / 18px` size ladder (`12–13px` allowed only for compact inline badges/chevrons).
- **Colored File-Type Icons (`fileTypeMeta.ts` + `FileTypeIcon`)**:
  - Consistent semantic color + glyph mapping across **EditorFileTree**, **CodeEditorPanel tabs**, **ChangesPanel / GitWorkingCopyView**, and **AttachmentBar**:
    - TypeScript/TSX (Blue), JavaScript/JSX (Amber), JSON/YAML/TOML (Warm Amber/Purple), Markdown/Docs (Sky Blue), CSS/SCSS/Tailwind (Pink/Purple), HTML (Orange), Python (Teal/Sky), Rust (Rust Orange), Go (Cyan), Shell/Scripts (Emerald), Images/Media (Rose), Config/Lockfiles (Slate), Folders (open & closed dual-state, warm sky/amber-slate tint).
- **Settings Navigation Squircle Badges**:
  - Each Settings sidebar item renders inside an `18–20px` rounded squircle (`rounded-[6px]`) with soft tinted background + crisp semantic icon color (macOS System Settings style), cleanly inverted/highlighted when active.
- **Sidebar, Toolbar & Empty States**:
  - Core entries (project folders, new chat, usage gauge, terminal, Git branch/commit/pull/push/stash) use semantically accurate icons with subtle color accents.
  - Empty states (chat empty state, no open file) combine crisp brand/feature iconography with restrained depth instead of bare monochrome text.
