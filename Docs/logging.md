# MemoryKit 日誌與錯誤回報

這份文件定義 MemoryKit 的**操作日誌**：用來回答「最近為什麼失敗」，而不是長期記憶。

## 與記憶事件的差別

| 類別 | 位置 | 用途 |
| --- | --- | --- |
| 記憶事件 | SQLite `events` | 語意內容、決策、turn 摘要；可 consolidate |
| 操作日誌（daemon） | `data/logs/daemon.jsonl` | daemon 啟動、queue 滿、spool 滿、replay、寫入失敗 |
| 操作日誌（host） | `data/logs/host.jsonl` | Codex hook、OpenCode plugin 的注入／暫停／失敗 |
| 認證稽核 | SQLite `dashboard_auth_audit` | 配對碼建立／失敗／成功、device 撤銷；可查詢且不受日誌輪替影響 |
| Spool | `data/spool/` | 尚未 commit 的 durable 寫入 |
| Dead letter | `data/spool/dead-letter.jsonl` | replay 失敗的操作與原因 |

操作日誌**不會**自動變成記憶事件；避免把暫時性錯誤寫進 journal。

認證稽核是安全紀錄，不進 `events`，也不寫入配對碼或 token 明文；查詢用
`memorykit dashboard audit`。

## 檔案與輪替

```text
<db 同層>/logs/daemon.jsonl
<db 同層>/logs/daemon.jsonl.1 … .5
<db 同層>/logs/host.jsonl
<db 同層>/logs/host.jsonl.1 … .5
```

- 單檔上限 10 MB
- 最多保留 5 個舊檔
- 檔案權限 `0600`，目錄 `0700`
- daemon 只寫 `daemon.jsonl`
- host 只寫 `host.jsonl`

Host 日誌的 `component`：

- `memorykit-codex-hook`
- `memorykit-codex-session-start`
- `memorykit-opencode-plugin`

## 格式

一行一個 JSON object：

```json
{
  "ts": "2026-11-30T02:33:00.000Z",
  "level": "warn",
  "code": "queue.full",
  "component": "memorykit-daemon",
  "pid": 48576,
  "instanceId": "daemon_...",
  "message": "write queue is full",
  "op": "fact.write",
  "scope": "project:memorykit"
}
```

### Level

| Level | 意義 |
| --- | --- |
| `debug` | 開發診斷，預設不寫 |
| `info` | 啟動、停止、spool replay |
| `warn` | queue 滿、spool 滿、可恢復的異常 |
| `error` | 寫入失敗、spool 損壞 |
| `fatal` | daemon 無法繼續 |

### 主要 code

- `daemon.start`／`daemon.stop`
- `queue.full`
- `spool.write`／`spool.replay`／`spool.full`
- `write.failed`
- `dead_letter`（由 spool 檔案記錄）

## 不記錄的內容

- 完整 event payload／fact value
- transcript 全文
- token、API key、密碼
- 使用者輸入的原始內容

訊息與欄位會套用基本 secret redaction，但日誌不是完整安全邊界；不要在 fact 或 event 寫入秘密。

## 讀取

```powershell
node packages\cli\src\index.mjs logs
node packages\cli\src\index.mjs logs --errors
node packages\cli\src\index.mjs logs --source host
node packages\cli\src\index.mjs logs --source daemon
node packages\cli\src\index.mjs logs --limit 100
node packages\cli\src\index.mjs logs --json
```

- 預設合併 daemon 與 host，依時間排序
- `--source host` 只看 host；`--source daemon` 只看 daemon
- 預設顯示最近 50 筆
- `--errors` 只顯示 `error`／`fatal`
- `--json` 給腳本或回報使用

## 告警

目前沒有主動推送（email／webhook）。告警入口是：

1. `memorykit logs --errors`
2. `memorykit doctor` 的 `logs.errors`（最近 24 小時）
3. `status --watch` 的 `warnings`

若未來要主動告警，應以 log level 與 code 為觸發條件，而不是掃描 DB 內容。

## 錯誤回報包

```powershell
node packages\cli\src\index.mjs report --db H:\MemoryKit\data\memory.db --output reports\case-1
node packages\cli\src\index.mjs report --json
node packages\cli\src\index.mjs report --log-limit 2000
```

輸出：

```text
memorykit-report-<UTC>/
  manifest.json      # 版本、時間、DB path、scope、build 資訊、每個檔案的 SHA-256
  info.json          # memorykit info：version／revision／channel／protocol
  status.json        # StatusSnapshot（不含 payload）
  doctor.json        # memorykit doctor --json
  logs.jsonl         # 最近 1000 筆（全層級，含常規 info）
  logs.summary.json  # level／component／code／source 統計與截斷資訊
  spool.json         # spool 統計與不含 payload 的 entry 摘要；dead-letter 計數
  config.redacted.json
```

- 預設不含 payload、event／fact 內容、transcript、token
- logs 保留正常運行基線（info／debug），不只錯誤；預設上限 1000 筆、2 MB，可用 `--log-limit` 調整
- 由 CLI 在本機產生，不經網路
- 目標目錄已存在時需 `--force`
- `config.redacted.json` 只包含白名單的 `MEMORYKIT_*` 變數

## 診斷檢視器

report 目錄與 JSONL 可用本機唯讀頁面查看：

```powershell
node packages\cli\src\index.mjs inspect reports\case-1
node packages\cli\src\index.mjs inspect data\logs\daemon.jsonl data\logs\host.jsonl
```

- 預設 `127.0.0.1:19324`；`--port 0` 隨機、`--no-browser` 不開瀏覽器
- report 模式讀 manifest／info／status／doctor／spool／config，並驗證 SHA-256
- 日誌可用 level／source／code／component／scope、時間、全文搜尋與 context
- 不需要 daemon 或 DB，唯讀、不上傳

## 管線

```text
Codex hook / OpenCode plugin
  → host.jsonl（失敗、暫停、注入）
  → daemon queue → SQLite commit
  → daemon.jsonl（queue 滿、spool、寫入失敗）

queue 滿 + acceptSpooled
  → spool/*.jsonl
  → replay
  → 成功移除 / 失敗 dead-letter
```

日誌與 spool 都是本機檔案，不進 git，也不進長期記憶。
