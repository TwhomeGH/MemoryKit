# MemoryKit 變更歷史

## 2026.11.28 12:32 加入最小 MCP adapter

**類型**: 功能 · **檔案**: `packages/mcp/`、`package.json`

### 問題 - core 與 journal 只能在程式內使用，還沒有 MCP host 可以呼叫的介面

### 修改 - 建立 memorykit-mcp

- 新增 `@memorykit/mcp`，使用 MCP SDK 的 stdio transport。
- 暴露 `memory_recall`／`memory_observe`／`memory_fact_write`／`memory_fact_supersede`／`memory_journal`／`memory_session_end`／`memory_link`／`memory_status`。
- DB 路徑由 `MEMORYKIT_DB` 覆寫，專案 scope 由 `MEMORYKIT_PROJECT` 覆寫。
- 新增 process restart 後的 recall 測試；core 與 MCP 共 5 個測試通過。

---

## 2026.11.28 12:26 加入 episode 與工作日誌視圖

**類型**: 功能 · **檔案**: `packages/core/src/schema.mjs`、`packages/core/src/core.mjs`

### 問題 - core 只有事件與事實，還沒有一個可回查來源的工作日誌視圖

### 修改 - 新增 episodes 與 derived journal

- 新增 `episodes`、`episode_events` table；episode 可以連結同 scope 的來源事件。
- `createEpisode()`／`getEpisode()`／`listEpisodes()` 提供建立與查詢。
- `renderJournal()` 直接從 episodes 產生 Markdown，不另外儲存一份日誌。
- 新增跨 scope 拒絕與來源事件回查測試。

---

## 2026.11.28 12:20 建立 MemoryKit core 基座

**類型**: 新增 · **檔案**: `packages/core/`

### 問題 - 需要一個不依賴 agent 或平台的長期記憶基座

### 修改 - 建立事件、事實與關聯

- 使用 Node 24 `node:sqlite`，不需要 native module 或 build step。
- append-only `events`、版本化 `facts`（`supersedes`、`asOf`）、`links`。
- 支援 scope 隔離、事件／事實匯出與檔案持久化。
- 補上中文 README、architecture 與 TODO。

---
