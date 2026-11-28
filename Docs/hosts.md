# Host 接入

## Codex

Codex 以 stdio 啟動 MCP server：

```powershell
codex mcp add memorykit `
  --env MEMORYKIT_DB=H:\MemoryKit\data\memory.db `
  --env MEMORYKIT_PROJECT=project:MemoryKit `
  -- "C:\Program Files\nodejs\node.exe" "H:\MemoryKit\packages\mcp\src\index.mjs"
```

- 入口檔案是 `packages/mcp/src/index.mjs`，不是 `index.js`。
- `MEMORYKIT_DB` 必須是所有 host 共用的同一個 SQLite 檔案。
- `MEMORYKIT_PROJECT` 決定預設 scope；目前 MemoryKit 測試使用 `project:MemoryKit`。
- 其他 repo 可在工具參數傳入 `scope`，或建立各自的 Codex profile／環境設定。
- 用 `codex mcp get memorykit` 檢查設定；用 `codex mcp remove memorykit` 移除。

### 已驗證

Codex CLI `0.172.0`＋`gpt-6-astra` 已實測：

- Session A 寫入 fact 與 episode。
- 關閉 Codex 後，Session B 用 `memory_recall`／`memory_journal` 找回同一筆資料。
- 非互動測試需要 `codex exec --approve-for-me`，否則 MCP 工具會因 approval policy 被阻擋。

### Session 約定

Host 不會自動讓下一個 session 接續。每個 session 應：

1. 開始：呼叫 `memory_recall`。
2. 工作期間：用 `memory_observe`／`memory_fact_write` 記錄重要事件與決策。
3. 結束：呼叫 `memory_session_end`，寫入標題、摘要、未完成事項與來源 event ID。

## OpenCode

OpenCode 已在 `~/.config/opencode/opencode.jsonc` 的 `mcp` 加入同一個 stdio server：

```jsonc
"memorykit": {
  "type": "local",
  "command": [
    "C:\\Program Files\\nodejs\\node.exe",
    "H:\\MemoryKit\\packages\\mcp\\src\\index.mjs"
  ],
  "environment": {
    "MEMORYKIT_DB": "H:\\MemoryKit\\data\\memory.db",
    "MEMORYKIT_PROJECT": "project:MemoryKit"
  },
  "enabled": true
}
```

已實測：

- 目前 OpenCode session 可直接呼叫 `memorykit` 工具。
- Session A 寫入 fact `opencode/bridge=connected` 與 episode `OpenCode session A`。
- 另一個 `opencode run` session 用 `memory_recall`／`memory_journal` 找回兩者。

`opencode run` 的預設模型 `seaglass-alpha-free` API key 過期時會直接失敗；測試需指定可用模型，例如：

```powershell
opencode run --auto -m deepseek/deepseek-flash `
  "請使用 memorykit 的 memory_recall 查詢 bridge，並用 memory_journal 確認 OpenCode session A。"
```

## 共用 DB

預設路徑：

```text
H:\MemoryKit\data\memory.db
```

`data/` 與 `*.db` 已在 `.gitignore`；不要提交資料庫。
