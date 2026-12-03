# MemoryKit

[![M8ven Score](https://m8ven.ai/badge/mcp/twhomegh/memorykit)](https://m8ven.ai/mcp/twhomegh/memorykit?s=readme)
[![CI](https://github.com/TwhomeGH/MemoryKit/actions/workflows/ci.yml/badge.svg)](https://github.com/TwhomeGH/MemoryKit/actions/workflows/ci.yml)
[![Pages](https://github.com/TwhomeGH/MemoryKit/actions/workflows/pages.yml/badge.svg)](https://twhomegh.github.io/MemoryKit/)

給 coding agent 使用的本機記憶基座：append-only 事件、版本化事實、關聯與工作日誌視圖，
全部存在 SQLite。

MemoryKit 是**基座層**，不是 agent 的人格、心情或平台插件。DSH、Codex、OpenCode
等 host 透過 adapter 共用同一個本機儲存。

## 專案結構

```text
packages/core   # SQLite schema、事件、事實、關聯、recall
packages/mcp    # MCP adapter
packages/cli    # 本機 CLI：resume 與狀態檢查
packages/opencode-plugin  # OpenCode V2 plugin：resume 注入 + idle 自動 journal
```

## 快速開始

```powershell
cd H:\MemoryKit
npm test
```

`packages/core` 使用 Node 24 內建的 `node:sqlite`，不需要 native module 或 build step。

## 目前範圍（Phase 1）

- `scopes`：`project`／`domain`（領域知識與專案記憶分層）
- `events`：append-only，唯一的事件來源
- `facts`：用 `supersedes` 版本化，支援 `asOf` 歷史查詢
- `links`：memory ↔ 檔案／commit／URL／task
- `exportJson()`：備份與檢查（含 episodes 與來源事件關聯）

工作日誌視圖與 MCP 工具已完成；schema 由 `schema_migrations` 版本化管理。

## Schema 與錯誤處理

- 開啟 DB 時自動套用 pending migration；資料庫版本比程式新時拒絕開啟，避免舊程式破壞新資料。
- 錯誤帶有穩定代碼：`VALIDATION_ERROR`、`NOT_FOUND`、`CONFLICT`、`SCHEMA_VERSION`、`MIGRATION_FAILED`。
- supersede 只允許同 scope、同 subject/predicate，且一個事實只能被取代一次。
- 尚未生效的未來事實不會出現在目前 recall；`asOf` 可查到指定時間點的版本。

## Scope 解析

- 優先序：`--scope` → `MEMORYKIT_PROJECT` → repo root 名稱（往上找 `.git`）。
- worktree 會回推 main checkout，與主 repo 共用同一個 scope。
- scope ID 一律 canonical 小寫（trim + NFC + lowercase）；大小寫不同會解析到同一個 scope。
- 舊 ID／別名可用 `scope-alias` 指到 canonical scope；alias 也是精確字串，不做模糊比對。
- 拼字不同仍是不同 scope；空結果時 `resume` 會列出既有 scopes 並提示相近名稱，但**不會自動採用**。

## 領域與專案記憶

- `project:<repo>`：專案自己的實作、設定與觀測。
- `domain:<name>`：拿掉任何單一專案仍成立的領域知識，例如 `domain:media`、`domain:rtmp`。
- 判斷方式：拿掉 Oryx／SRS／ReplyKit 後還成立嗎？成立就放 domain，否則放 project。
- 同一個概念在 domain 與 project 要用同一組 `subject/predicate`，`memory_related` 會用
  `same-key` 自動關聯；不要複製整段內容。
- domain scope 不會自動注入 resume；需要時用 `memory_search`／`memory_related` 取得。
- 不要為每個技術名詞開新 domain；先用 `media.*`、`rtmp.*` 這類 subject 前綴細分。

## 設計邊界

- 事件不原地修改。
- 事實不刪除，只 supersede。
- 不可以跨 scope supersede。
- MCP 不直接寫 SQL，只呼叫 core API。
- 目前 branch、CI 狀態、檔案內容等 operational state 不進長期記憶，應即時讀取。

## MCP adapter

`packages/mcp` 已提供 stdio MCP server：

```powershell
node packages\mcp\src\index.mjs
```

環境變數：

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `MEMORYKIT_CONFIG` | `~/.memorykit/config.json` | 使用者設定檔路徑 |
| `MEMORYKIT_DB` | config `db` 或 `~/.memorykit/memory.db` | 共用 SQLite 路徑 |
| `MEMORYKIT_PROJECT` | `project:<repo root>` | 選填；覆寫自動推導的 scope |
| `MEMORYKIT_DAEMON` | `off` | `off`／`auto`；`auto` 時寫入走 daemon |
| `MEMORYKIT_ACCEPT_SPOOLED` | `0` | `1` 時 queue 滿可寫入 daemon spool（回應標 `spooled`） |
| `MEMORYKIT_HTTP` | 開啟 | `0` 關閉 daemon 的 HTTP status API |
| `MEMORYKIT_DASHBOARD_PORT` | `19322` | HTTP status API port |
| `MEMORYKIT_DASHBOARD_HOST` | `127.0.0.1` | `0.0.0.0` 開放 LAN（需配對） |
| `MEMORYKIT_DASHBOARD_LOCAL_TRUST` | `1` | `0` 時 localhost 也需 device cookie；反向代理模式必設 |
| `MEMORYKIT_DASHBOARD_TRUST_PROXY` | `0` | `1` 時信任 `X-Forwarded-Proto: https` 並加 Secure cookie |

### 設定檔（建議）

DB 與 dashboard 預設值可存在使用者設定檔，不必每次帶 `--db`：

```powershell
memorykit config set db H:\MemoryKit\data\memory.db
memorykit config set dashboard.port 19322
memorykit config show
```

預設位置：

```text
~/.memorykit/config.json
```

解析順序：

```text
--db / CLI 旗標
→ MEMORYKIT_DB / 對應環境變數
→ config.json
→ 預設值
```

設定檔只存本機環境資訊，不進 git；MCP、plugin、CLI 與 daemon 共用同一份 DB 設定。

### CLI 全域安裝（不依賴 npm link）

若要讓 `memorykit` 不依賴 `H:\MemoryKit` 的 workspace source，先 build 成單一 bundle，再用本機 tarball 全域安裝：

```powershell
npm run build:cli
npm pack --workspace @memorykit/cli --pack-destination dist
npm install -g dist\memorykit-cli-0.1.0.tgz --force
```

產物包含：

```text
packages/cli/dist/index.mjs   memorykit 主程式
packages/cli/dist/cli.mjs     daemon 啟動入口
```

這樣 global `memorykit` 指向 tarball 解壓後的 `dist`，不需要 `H:\MemoryKit\node_modules`。
`npm test` 會 build 並用 `check:cli` 確認 bundle 沒有 runtime `@memorykit/*` import，且 dashboard 與 i18n 資產已一起複製到 `dist`。

### 建置與版本資訊

`memorykit info` 不建立 DB、不啟動 daemon，直接顯示這個 CLI 的來源與協定版本：

```powershell
memorykit info
memorykit info --json
```

輸出包含：

```text
version · channel · build time · git revision / dirty
source（source 或 bundle）· entry path
node / platform / arch
status API version · schema version · MCP protocol version
DB path 與目前 schema（若 DB 存在）
```

build metadata 由 `scripts/write-build-info.mjs` 在 `npm run build:cli` 時寫入
`packages/cli/dist/build-info.json`；全域 tarball 內含這個檔案，因此不需要 git checkout，
也能知道該 bundle 是哪一個 commit 建出來的。

### 診斷檢視器

report 目錄或原始 JSONL 可用本機唯讀頁面檢視：

```powershell
memorykit inspect reports\case-1
memorykit inspect data\logs\daemon.jsonl data\logs\host.jsonl
memorykit inspect reports\case-1 --port 0 --no-browser
```

- 只綁 `127.0.0.1`，預設 port `19324`
- 不需要 daemon／DB，不上傳、不寫入
- report 模式會驗證 manifest 內每個檔案的 SHA-256
- 可依 level／source／code／component／scope、時間、全文搜尋，並顯示前後 context
- 直接開原始 `daemon.jsonl`／`host.jsonl` 也可以

scope 由 MCP server 的 cwd 往上找 `.git` 推導；同一個 DB 會依 repo root 自動分
scope。除非要固定共用某個 scope，否則不要設定 `MEMORYKIT_PROJECT`。

daemon 模式（Phase 1b）：

```powershell
node packages\daemon\src\cli.mjs start
# MCP env: MEMORYKIT_DAEMON=auto
```

- `auto` 時 write 走 daemon；daemon 不在時 **write 失敗**，不默默 direct。
- 讀取工具（recall／search／related／journal／digest／audit／session 查詢）走 daemon；`memory_status` 在 daemon 不可用時才降級讀 SQLite。
- `auto` 會在 daemon 不在時自動啟動；`MEMORYKIT_DAEMON_AUTOSTART=0` 可關閉自動啟動。

總開關：

```powershell
memorykit service start
memorykit service stop --reason "維護"
memorykit service status
memorykit service restart
```

`service stop` 會先寫入暫停旗標，再排空並關閉 daemon。之後 MCP write 回
`SERVICE_PAUSED`，hooks／OpenCode plugin 不注入、不寫 event；讀取仍可進行。

daemon 同時提供唯讀 HTTP status API：

```text
http://127.0.0.1:19322/            # 唯讀 dashboard
http://127.0.0.1:19322/api/status
http://127.0.0.1:19322/api/tasks
http://127.0.0.1:19322/api/scopes
http://127.0.0.1:19322/api/memory?scope=project:memorykit&type=facts
http://127.0.0.1:19322/api/events   # SSE
```

預設只綁 loopback；`MEMORYKIT_HTTP=0` 可關閉，`MEMORYKIT_DASHBOARD_PORT` 可改 port。

LAN 模式：

```powershell
# 由 daemon CLI 直接啟動（或設定 MEMORYKIT_DASHBOARD_HOST=0.0.0.0 後用 service start）
node packages\daemon\src\cli.mjs start --lan

# 在主機產生一次性配對碼
node packages\cli\src\index.mjs dashboard pair --label "平板"
```

然後在手機／平板開 `http://<主機 IP>:19322/pair`，輸入配對碼。裝置會取得 HttpOnly
cookie；localhost 預設免 token，遠端必須配對。管理已配對裝置：

```powershell
memorykit dashboard devices
memorykit dashboard revoke <device-id>
memorykit dashboard revoke-all
memorykit dashboard audit --limit 20

# 平板 cookie 掉了：重新配對並替換舊 device
memorykit dashboard pair --label "平板" --replace <舊-device-id>
```

LAN 走 HTTP 時 cookie 可能被同網段竊聽；正式使用請放在反向代理 TLS、Tailscale／WireGuard
或只開在信任網段。反向代理設定與常見錯誤見 `Docs/dashboard-lan.md`；認證契約見 `Docs/status-api.md`。

本機 dashboard 的「設定」頁可直接修改 host／port／localTrust／trustProxy，不必再回 CLI。
host 或 port 變更會先關閉舊 listener、綁定新位址，失敗時自動回滾到舊位址；設定儲存成功後才寫入 `config.json`。DB 路徑在設定頁為唯讀。關閉 localhost 信任前至少要有一台已配對裝置，避免把自己鎖在外面。

SSE 送 `snapshot`、`task`、`event`、`heartbeat`；dashboard 支援 `zh-TW`／`en` 切換。

`service stop` **不會殺掉 host 啟動的 MCP server 子程序**：那些程序屬於 Codex／
OpenCode，不是 MemoryKit 的 service。要完全停止 MCP，需停掉 host session 或從 host
設定移除 MCP entry；MemoryKit 的總開關只保證「不再寫入、不再注入」。

目前工具：`memory_recall`、`memory_observe`、`memory_fact_write`、
`memory_fact_supersede`、`memory_journal`、`memory_journal_today`、
`memory_consolidate`、`memory_session_end`、`memory_search`、`memory_related`、
`memory_projects`、`memory_rollup`、`memory_audit`、`memory_pending`、`memory_link`、`memory_status`。

`memory_journal_today` 預設以 host 時區切日界線，可用 `timeZone` 指定 IANA 名稱。

`memory_recall` 預設只讀 committed facts；需要看 daemon queue 時加 `includePending: true`，需要等某個 commit seq 時加 `minCommitSeq`。pending facts 會標 `pending: true`，逾時回 `barrier.stale: true`，不會假裝成功。

`memory_projects` 只列 scope 與最後活動；`memory_search` 預設查當前 scope，跨專案需
`allScopes` 或指定 `scopes`，結果會標明來源 scope，最多 50 筆。當前 scope 沒有結果時，
回應會帶 `suggestedScopes`（只列 scope 與筆數，不含內容）。

`memory_related` 以 fact／episode／event 為起點，自動串起 links、provenance、相同
subject/predicate、以及共用的 commit／路徑／URL／scope 名稱；不需要手動建立 link。
全部是精確比對，不做模糊猜測。

寫入 fact／episode 時，內容中的 commit、檔案路徑與已存在的 `project:`／`domain:` scope 會
自動建立 `mentions` link；URL 不會自動寫入，未存在的 scope 也不會自動連結。

MCP 只負責介面；OpenCode 由 plugin 自動注入 resume context，其他 host 需在 session
開始呼叫 `memory_recall` 或執行 `memorykit resume`，結束時呼叫 `memory_session_end`。
同一 session 已有 episode 時，`memory_session_end` 會 append 新摘要、擴張時間窗並補事件
連結，不會建立第二個 episode；`memory_consolidate` 回傳 `sessionId: null` 時仍可這樣補寫。
各 host 的全域 instruction（Codex `~/.codex/AGENTS.md`、OpenCode
`~/.config/opencode/AGENTS.md`）負責提醒模型在結束時寫 journal；`doctor` 會檢查。

### OpenCode

OpenCode 的 `~/.config/opencode/opencode.jsonc` 已加入同一個 stdio server，使用相同的
`MEMORYKIT_DB` 與 `MEMORYKIT_PROJECT`。詳細設定見 `Docs/hosts.md`；寫入／讀取的可見性保證見 `Docs/consistency.md`；daemon 與 IPC 契約見 `Docs/daemon.md`；操作日誌與錯誤回報見 `Docs/logging.md`；CLI／Web 共用狀態契約見 `Docs/status-api.md`；LAN／反向代理見 `Docs/dashboard-lan.md`；UI 翻譯見 `Docs/i18n.md`；API HTML 產生見 `Docs/api.md`；CI 與 Actions runtime 見 `Docs/ci.md`。

已實測 OpenCode Session A 寫入、另一個 session 找回 `memory_recall` 與
`memory_journal` 結果。

`packages/opencode-plugin` 會在第一個 prompt 把 `memorykit resume` 的內容寫入
session instructions（key: `memorykit-context`），不需要模型主動呼叫；`experimental.idle`
時會把最後一則 assistant 文字交給全域 `memorykit opencode-hook`，經 daemon 寫入
turn.summary 並自動建立／追加 episode。全域設定：

```jsonc
{
  "plugins": [
    {
      "package": "H:/MemoryKit/packages/opencode-plugin",
      "options": { "dbPath": "H:\\MemoryKit\\data\\memory.db" }
    }
  ]
}
```

plugin 的 scope 由 `ctx.location` 的 repo root 推導；DB 路徑可用 `dbPath` 或
`MEMORYKIT_DB`。同一個 session 在 resume 內容變更時刷新；空 scope 不算已注入，之後有資料仍會補上。
`experimental.idle` 是實驗性 hook，不會在 interruption／failure／manual compaction 後執行；
純 JSON 機器訊息會跳過，同一 assistant message 不會重複捕捉。

plugin 實際載入的是 `dist/index.js`，`@memorykit/core` 已 bundle 進去；不要在 runtime
直接 import workspace source，否則 OpenCode 熱重載會保留舊 core module cache。
改動 plugin 或 core 後執行：

```powershell
npm run build:plugin
opencode service restart
```

`npm test` 會先 build；`memorykit doctor` 會檢查 plugin 是否指向 `dist`、bundle 是否自包含、
dist 是否比 source 舊。

### Codex

已用 `codex mcp add` 註冊為 `memorykit`（`index.mjs`，不是 `index.js`）：

```powershell
codex mcp add memorykit `
  --env MEMORYKIT_DB=H:\MemoryKit\data\memory.db `
  --env MEMORYKIT_PROJECT=project:memorykit `
  -- "C:\Program Files\nodejs\node.exe" "H:\MemoryKit\packages\mcp\src\index.mjs"
```

查詢設定：

```powershell
codex mcp get memorykit
```

Session 開始由 `~/.codex/hooks.json` 的 `SessionStart` hook 自動注入：

```text
scripts\codex-session-start.cmd → memorykit codex-session-start --omit-if-empty --best-effort
```

stdout 會成為 developer context。scope 沒有資料時不輸出；DB 錯誤只寫 stderr、不阻斷
session。新增或修改 hook 後需在 Codex 執行 `/hooks` 審查並信任；未信任前會被跳過。
非互動驗證可用 `codex exec --dangerously-bypass-hook-trust`。

`Stop`／`SessionEnd` 把 session 邊界與 turn 摘要寫成 events（`turn.summary`、
`session.end`），並自動呼叫 `session.auto_consolidate`：用 turn.summary 建立或追加
episode，不解析 transcript。模型仍可用 `memory_session_end` 補上更精緻的摘要；
自動 journal 不會產生 facts。

Codex session 開始時應呼叫 `memory_recall`；模型有時間時仍建議在結束補一筆
`memory_session_end`，但即使沒有，hook 也會留下可讀的 episode。

已在 Codex CLI 0.172.0＋`gpt-6-astra` 實測：

- Session A 寫入 `cross_session/owner=session-a` 與 episode `Cross-session A`
- 關閉後 Session B 用 `memory_recall`／`memory_journal` 找回兩者

工具呼叫需要核准；非互動測試可用 `codex exec --approve-for-me`。

## CLI

```powershell
node packages\cli\src\index.mjs resume --scope project:memorykit
node packages\cli\src\index.mjs status
node packages\cli\src\index.mjs status --watch --interval 2000
node packages\cli\src\index.mjs tail --scope project:memorykit --limit 10
node packages\cli\src\index.mjs tail --scope project:memorykit --tasks
node packages\cli\src\index.mjs audit
node packages\cli\src\index.mjs scope-alias --alias project:legacy --scope project:app
node packages\cli\src\index.mjs scope-alias --list
node packages\cli\src\index.mjs doctor
node packages\cli\src\index.mjs consolidate --session <id>
node packages\cli\src\index.mjs episode repair-windows --scope project:memorykit
node packages\cli\src\index.mjs digest --days 90
node packages\cli\src\index.mjs rollup --days 30
node packages\cli\src\index.mjs related --type fact --id <id>
node packages\cli\src\index.mjs archive --output data\archives
node packages\cli\src\index.mjs prune --before 2026-09-01
node packages\cli\src\index.mjs prune --before 2026-09-01 --output data\payloads --apply
node packages\cli\src\index.mjs restore-payloads --archive data\payloads\memorykit-payload-archive-...
node packages\cli\src\index.mjs export --output backup.json
node packages\cli\src\index.mjs import backup.json
node packages\cli\src\index.mjs spool list
node packages\cli\src\index.mjs spool replay
node packages\cli\src\index.mjs logs --errors
node packages\cli\src\index.mjs report --output reports\case-1
node packages\cli\src\index.mjs applied-ops prune --before 2026-10-01
node packages\cli\src\index.mjs applied-ops prune --before 2026-10-01 --apply
```

`resume` 輸出目前事實與今天的工作日誌，供 host 在 session 開始時注入；沒有今天的
episode 時改列最近工作。預設 scope 由 repo root 推導，DB 讀 `MEMORYKIT_DB`。

`archive` 在輸出目錄建立 `memorykit-archive-<UTC>/`，內含 `memory.json` 與
`manifest.json`（筆數、SHA-256、DB 路徑、schema）。寫入後會重讀並驗證 hash 與筆數；
通過後在 DB 記錄時間與路徑，供 `doctor` 判斷備份新鮮度。它不刪除任何資料；還原用
`import <dir>\memory.json`。

`prune` 預設 dry-run，只列出符合條件的 events；`--apply` 才 offload。預設只處理**已連結
episode** 且 `recorded_at < before` 的 events；未 consolidate 的 payload 是唯一內容，
需明確加 `--include-unconsolidated`。`--before` 需至少 7 天前，`--force` 可覆寫。

`--apply` 會先寫 `payloads.jsonl` 與 manifest、驗證 hash 與筆數，再把 payload 換成
`{}`，保留 event header、`session_id` 與 provenance；還原用 `restore-payloads`。
這是 schema v4 的 event archive 欄位。

`export` 輸出完整資料與 schema 版本；`import` 採 merge，相同 id 保留資料庫現值，
不覆寫。匯入在同一個 transaction 內完成，參照錯誤會整批回滾；schema 比程式新的
檔案會被拒絕。

`spool` 是 queue 滿時的 durable fallback：只有在請求帶 `acceptSpooled: true` 時才會寫入
spool；一般 write 仍回 `QUEUE_FULL`。`spool list` 列出待重放項目，`spool replay` 手動
重放；daemon 啟動與 queue 有空位時也會自動重放。spool 檔案在 DB 旁的 `spool/`，失敗
寫入 `dead-letter.jsonl`。

`logs` 合併讀取 daemon 與 host 的操作日誌（`data/logs/daemon.jsonl`、`data/logs/host.jsonl`）；
`--source daemon|host` 可只看一邊，`--errors` 只看 error／fatal，`--json` 供腳本使用。
操作日誌與記憶 events 分開，細節見 `Docs/logging.md`。

`report` 產生本機診斷包：manifest、info（build／revision／protocol）、status、doctor、全層級 logs 與 logs.summary、spool 摘要與
去識別化 config。logs 預設保留最近 1000 筆（含常規 info）與 2 MB 上限，避免只有錯誤而缺少正常基線。預設不含 payload／token，適合附在 bug report；目標已存在需 `--force`。

`applied-ops prune` 清理 `applied_ops` 冪等紀錄：預設 dry-run，`--apply` 才刪除。spool 內
尚未 replay 的 `opId` 一律保留；建議先跑 dry-run 確認候選清單。

`doctor` 是唯讀檢查：DB／schema、DB 大小、archive 新鮮度、解析後的 scope、resume 大小、
Codex 的 MCP／hooks／scope、OpenCode 的 MCP／plugin／scope。有 `fail` 時 exit code 為 1；
`--json` 可供腳本使用。

`status` 輸出 `apiVersion: 1` 的 `StatusSnapshot`：db、stats、scopes、intents、warnings。
daemon 可用時顯示 live `queue`／`commit`／`writes`／`metrics`；daemon 不在時降級讀 SQLite，標
`degraded: true`，這些欄位為 `null`。`metrics` 是最近 1000 筆的 write queue wait／execution、read latency、spool 與 dead-letter 錯誤碼統計，重啟後歸零。

`status --watch` 輪詢同一份 snapshot，預設每 2 秒；`--interval <ms>` 可調整，`--count <n>`
供腳本只取固定次數。`--json` 每次輸出一行 JSON。

`tail` 輪詢指定 scope 的 events，預設顯示最近 10 筆；`--kind` 可篩選，`--tasks` 會同時
顯示 daemon pending／writing 任務。它是 polling，不是 SSE。事件 payload 只印 160 字元
preview；`--json` 給腳本使用。

`audit` 是唯讀資料審核：跨 scope 的同 key 事實、可疑的跨 scope link、沒有來源 events 的
episode、尚未 consolidate 的 session、alias 與 archive 狀態。`--json` 可供腳本使用。

`scope-alias` 管理別名：`--alias <id> --scope <target>` 新增或改指向；`--list` 列出；
`--remove --alias <id>` 移除。alias 與 target 都會正規化為小寫；alias 不可與現有 scope 同名。

`consolidate --session <id>` 讀取單一 session 的 events，產生 episode 草稿（turn 去重、
截斷、列出來源 event 數）。預設只印草稿；加上 `--write` 才建立 episode，並以
`sessionId` 去重，重跑會回 `alreadyConsolidated`。若同 scope 已有時間重疊的 episode，
`--write` 會拒絕；`--force` 才寫入。

`episode repair-windows` 只擴張 episode 時間窗，不會縮小；預設 dry-run，`--apply` 才寫入。
它會讓 episode 窗口覆蓋所有已連結 events，適合修復舊資料；audit 的
`episodeWindowMismatches` 會列出不一致的 episode。

`digest` 是唯讀主題視圖：事實依 `subject` 前綴分組，episode 用標題／摘要關鍵字對應；
無法對應的 episode 放 `unthemedEpisodes`。同一主題內重複標題會收斂成 `episodeGroups`（count／first／last）。可加 `--max-themes` 限制主題數，超過時合併為 `other`。

`rollup` 產生專案層級的近期摘要（預設 30 天）：目前事實＋期間內 episodes，輸出長度
有上限。`--json` 給腳本用，`--no-facts` 只列工作。`resume --rollup-days <n>` 可選擇
把近期專案摘要補進 resume，預設關閉。

host hook 建議加上 `--omit-if-empty --best-effort`：前者避免空 scope 注入噪音，後者讓
DB 損壞時仍以 0 結束。

## 變更歷史

MemoryKit 使用 changelogkit 管理自身變更紀錄：

```text
.changelog.toml
Docs/ChangeHistory.md
```

## API 參考

目前 core API 以 **JSDoc** 標註在 `packages/core/src/*.mjs`，尚未產生 HTML。
若要產生可瀏覽的 API reference，建議使用 TypeDoc（或 JSDoc CLI）輸出到
`build/api`，再由 changelogkit 的 `[[tool.changelog.api]]` 掛成子站；不要把
JSDoc 內容另外手寫成一份會漂移的 Markdown。

## 測試

```text
npm test
```

目前涵蓋：

- 事件在關閉 DB 後重新開啟仍存在
- fact supersede 後目前 recall 不回舊值
- `asOf` 可查到歷史版本
- 未來才生效的事實不會出現在目前 recall
- supersede 的 scope／subject／predicate 衝突會被拒絕，且不留部分寫入
- 輸入驗證會拒絕空 scope、非法 confidence 與無效時間
- 全新 DB 會依序套用 migration，舊 DB 以基線接續，較新版本拒絕開啟
- journalToday 會依時區切出當日邊界，可跨 DST
- journalRange 只回傳與區間重疊的 episode
- episode 串成工作日誌並回指來源事件
- scope 隔離
- link 重複建立 idempotent
