# Host 接入

## Codex

Codex 以 stdio 啟動 MCP server：

```powershell
codex mcp add memorykit `
  --env MEMORYKIT_DB=H:\MemoryKit\data\memory.db `
  -- "C:\Program Files\nodejs\node.exe" "H:\MemoryKit\packages\mcp\src\index.mjs"
```

- 入口檔案是 `packages/mcp/src/index.mjs`，不是 `index.js`。
- `MEMORYKIT_DB` 必須是所有 host 共用的同一個 SQLite 檔案；若已設定 `~/.memorykit/config.json` 的 `db`，host env 可省略，但所有 host 仍必須解析到同一個檔案。
- `MEMORYKIT_DAEMON=auto` 已是目前 Codex／OpenCode 的設定：write 走 daemon，並在 daemon 不在時自動啟動。
- Codex hook wrapper 也預設 `MEMORYKIT_DAEMON=auto`，避免 hooks 變成第二個 writer。
- `MEMORYKIT_DAEMON_AUTOSTART=0` 可關閉自動啟動。
- MCP 的 16 個工具都宣告 `readOnlyHint`／`destructiveHint`／`idempotentHint`／`openWorldHint`；唯讀工具不應被 host 當成破壞性操作，OpenAI 目錄也要求這四個都是明確布林值。
- 總開關：`memorykit service start|stop|status|restart`；`stop` 會讓 MCP write 回 `SERVICE_PAUSED`
  並跳過 hook／plugin 注入，但不會殺掉 host 啟動的 MCP 子程序。
- scope 由 MCP server 的 cwd（session 的 repo root）自動推導並正規化為小寫；`MEMORYKIT_PROJECT` 只在需要固定共用 scope 時才設定。
- 其他 repo 不需個別設定，會自動使用各自的 `project:<repo name>`（canonical 小寫）。
- 用 `codex mcp get memorykit` 檢查設定；用 `codex mcp remove memorykit` 移除。

### 已驗證

Codex CLI `0.172.0`＋`gpt-6-astra` 已實測：

- Session A 寫入 fact 與 episode。
- 關閉 Codex 後，Session B 用 `memory_recall`／`memory_journal` 找回同一筆資料。
- 非互動測試需要 `codex exec --approve-for-me`，否則 MCP 工具會因 approval policy 被阻擋。

### SessionStart hook

`~/.codex/hooks.json` 新增一個 `SessionStart` handler：

```json
{
  "matcher": "startup|resume|compact|fork",
  "hooks": [
    {
      "type": "command",
      "command": "cmd /d /s /c \"H:\\MemoryKit\\scripts\\codex-session-start.cmd\"",
      "commandWindows": "cmd /d /s /c \"H:\\MemoryKit\\scripts\\codex-session-start.cmd\"",
      "timeout": 10,
      "statusMessage": "MemoryKit: 載入 resume context"
    }
  ]
}
```

- wrapper 執行 `memorykit codex-session-start --omit-if-empty --best-effort`，同時寫入 `session.start` event 並把 stdout 當 developer context。
- 空 scope 不輸出，避免每個新專案都收到診斷訊息。
- 新 hook 必須在 Codex 用 `/hooks` 審查並信任；未信任前會被跳過。
- 非互動驗證可用 `codex exec --dangerously-bypass-hook-trust`（僅限已人工檢查的 hook）。
- 已驗證：`codex exec` 在沒有 tool call 的情況下，正確回答 DB 裡的 `opencode/bridge=connected`。

### Stop／SessionEnd 事件擷取

`~/.codex/hooks.json` 另外註冊：

- `Stop`：把 `last_assistant_message` 寫成 `turn.summary` event（2000 字上限，常見憑證樣式會替換成 `[REDACTED]`）。
- `SessionEnd`：寫 `session.end` event（session id、reason、transcript path）。
- `SessionStart` 的 wrapper 同時寫 `session.start` event。

這些都是 append-only events。`Stop`／`SessionEnd` 之後 hook 會再呼叫
`session.auto_consolidate`：從 `turn.summary` 建立或追加 episode，不解析 transcript；
已存在的 episode 只追加尚未出現的 turn。模型仍可用 `memory_session_end` 補上更精緻的
摘要，不會建立第二個 episode。設定 `MEMORYKIT_CAPTURE_TURNS=0` 可只保留長度與 turn
metadata，不存訊息內容；此時不會自動建立有內容的 episode。

已驗證同一個 `codex exec` session 產生 `session.start`／`turn.summary`／`session.end`
三個 events，且 session id 一致。

### Session 約定

Session 開始會由 hook 自動注入 resume；以下流程仍適用於追問細節與寫入：

1. 開始：若自動注入沒有出現，呼叫 `memory_recall` 或執行 `memorykit resume`。
2. 工作期間：用 `memory_observe`／`memory_fact_write` 記錄重要事件與決策。
3. 結束：先呼叫 `memory_consolidate`（可省略 `sessionId`，取最近未整併的 session）。
   有回傳 `sessionId` 就用它呼叫 `memory_session_end`；回傳 `null` 表示該 session
   通常已有 episode，本次若有實質工作仍要呼叫 `memory_session_end`（不帶
   `sessionId`）把新摘要 append 到最近 session 的既有 episode。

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
    "MEMORYKIT_DB": "H:\\MemoryKit\\data\\memory.db"
  },
  "enabled": true
}
```

已實測：

- 目前 OpenCode session 可直接呼叫 `memorykit` 工具。
- Session A 寫入 fact `opencode/bridge=connected` 與 episode `OpenCode session A`。
- 另一個 `opencode run` session 用 `memory_recall`／`memory_journal` 找回兩者。

### Plugin（自動注入）

`~/.config/opencode/opencode.jsonc` 的 `plugins` 加入：

```jsonc
{
  "package": "H:/MemoryKit/packages/opencode-plugin",
  "options": { "dbPath": "H:\\MemoryKit\\data\\memory.db" }
}
```

- 第一個 prompt 會把 `memorykit resume` 寫入 session instructions（key: `memorykit-context`）。
- `experimental.idle` 時把最後一則 assistant 文字交給 `memorykit opencode-hook`，經 daemon 寫入
  `turn.summary` 並自動建立／追加 episode；同一 message 不重複，純 JSON 機器訊息跳過。
- 同一 session 的 resume 內容變更時會刷新（`plugin.refreshed`）；相同內容不重複注入。
- 空 scope 不注入，也不會被標記成已注入；之後有資料的同一個 session 仍會補上。
- scope 由 `ctx.location` 的 repo root 解析。
- plugin 失敗只寫 log，不阻斷 prompt；`experimental.idle` 不會在 interruption／failure／manual compaction 後執行。
- 已驗證：在獨立 repo 以只存在 DB 的標記提問，模型正確回答且未使用工具。
- plugin 以 `dist/index.js` 載入，core 已 bundle；`npm run build:plugin` 後重啟 OpenCode service。
- 不要讓 plugin runtime import `@memorykit/core` 的 workspace source：OpenCode 熱重載會保留舊 module cache，可能出現 `Export named ... not found`。
- `memorykit doctor` 會檢查 plugin entry、bundle 自包含與 dist 鮮度。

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

## 跨專案

同一個 DB，各專案以 repo root 自動分 scope。MCP server 由 host 以 session cwd 啟動，
`resolveScope()` 會往上找 `.git`；不需要為每個專案改 MCP 設定。

- **不要**在 MCP env 固定 `MEMORYKIT_PROJECT`，否則所有專案會共用同一個 scope。
- 只有需要讓多個 repo 共用同一段記憶時，才在單一 host 明確覆寫。
- 已驗證 OpenCode 在獨立 repo 回報 `project:<repo>`；DB 中已出現 `project:openbuildnet`，顯示 Codex
hook 也在其他專案運作。

## 診斷

```powershell
node packages\cli\src\index.mjs doctor
node packages\cli\src\index.mjs doctor --json
```

`doctor` 只讀，不修改設定。它會檢查：

- DB 是否存在、schema 版本、scope 的 facts／episodes／events 筆數
- DB 大小與 event 數（>500 MB 警告）
- 最近一次 archive 的時間（超過 30 天警告）
- `MEMORYKIT_PROJECT` 是否被固定，且和 cwd 推導出的 scope 不一致
- resume 輸出大小（避免注入過長）
- Codex 的 MCP 條目、DB 路徑是否一致、SessionStart／Stop／SessionEnd wrapper 是否存在
- OpenCode 的 MCP 條目、plugin 路徑、是否有固定 scope

有 `fail` 時 exit code 為 1；`warn` 不影響 exit code。hook 信任是 hash 機制，doctor
只能提示，實際仍要在 Codex 執行 `/hooks` 確認。

## 全域 instruction

各專案的 journal 要靠模型呼叫 `memory_session_end`，但 MemoryKit 自己的 `AGENTS.md`
只在這個 repo 生效。全域檔案要另外放：

| Host | 位置 |
| --- | --- |
| Codex | `~/.codex/AGENTS.md`（或 `AGENTS.override.md`） |
| OpenCode | `~/.config/opencode/AGENTS.md` |

內容只需不變量：session 結束呼叫 `memory_session_end`、不要寫入秘密與 operational
state、scope 由 repo root 推導且不要硬編碼。`memorykit doctor` 會檢查這兩個檔案是否
含 `MemoryKit` 與 `memory_session_end`。
