# MemoryKit Daemon 契約

這份文件定義 single-writer daemon 的 process model、IPC、queue、sequence、pending 可見性與 MCP proxy。

目標：

- 同一個 DB 只有一個 writer
- 多個 session 可以同時送出寫入，並依序 commit
- 其他 client 可以看到 queued／writing 的 pending 操作
- ack 仍然代表 commit 完成，不是「已排隊」
- 沒有 daemon 時仍可 explicit 使用 direct mode，但不默默雙寫

## 非目標

- 多機器同步
- 公開 HTTP 寫入 API
- write-behind：先回 ack 再非同步落盤
- 用 Valkey／Redis 當主要儲存
- 自動把 pending 當成已成立事實
- 以大量 session／高吞吐壓測為目標：queue 與 spool 是安全閥，不是容量 benchmark

## 容量假設

MemoryKit 的實際使用情境是「同一個使用者、少數 host session」：

- 平常 1–2 個 Codex／OpenCode session
- 加上 CLI 與 hooks 的短暫寫入
- 不是幾十個 agent 同時跑同一份記憶

因此 daemon 的目標是**正確排序、可見的 pending、不丟資料**；不是追求每秒數千次寫入。

## Process model

```text
MCP server (Codex / OpenCode) ─┐
CLI ──────────────────────────┼─ local IPC ─► MemoryKit daemon ─► SQLite
hooks ─────────────────────────┘                │
                                               ├─ write queue
                                               ├─ pending overlay
                                               └─ commit seq
```

- 每個 DB path 最多一個 daemon
- daemon 是唯一 writer
- client 可以是 MCP server、CLI、hook wrapper
- 讀取預設也走 daemon，才能看到 pending；direct read 是降級模式

### Singleton

Endpoint 由 canonical DB path 決定：

```text
Windows: \\.\pipe\memorykit-<sha256(dbPath)[0..16]>
Unix:    <dataDir>/run/memorykit-<sha256(dbPath)[0..16]>.sock
```

啟動順序：

1. 嘗試連線既有 endpoint
2. 連線成功 → client mode
3. 連線失敗 → 嘗試建立 endpoint
4. 建立成功 → daemon mode，寫入 `data/daemon.json`
5. 建立失敗且 endpoint 被佔用 → 回到 client mode

`data/daemon.json`：

```json
{
  "apiVersion": 1,
  "endpoint": "\\\\.\\pipe\\memorykit-...",
  "pid": 12345,
  "instanceId": "daemon_01J...",
  "startedAt": "2026-11-30T01:40:00.000Z",
  "db": "H:\\MemoryKit\\data\\memory.db"
}
```

- 不存 token、不存 payload
- daemon 結束時移除
- stale 檔案由 pid／endpoint 驗證後清理

## IPC

- 傳輸：named pipe／Unix socket
- framing：JSON Lines；一行一個 request／response
- 不開 TCP port
- 同一個 client 可以有多個 in-flight request，以 `id` 對應

### Request

```jsonc
{
  "apiVersion": 1,
  "id": "req_01J...",
  "type": "write",
  "op": "fact.write",
  "payload": { "...": "..." },
  "client": {
    "host": "codex",
    "sessionId": "ses_...",
    "pid": 1234
  }
}
```

`type`：

| type | 用途 |
| --- | --- |
| `write` | 經過 queue，commit 後回 ack |
| `read` | 讀 committed；可選 `includePending`／`minCommitSeq` |
| `pending` | 只看 queue／writing 的 pending |
| `status` | StatusSnapshot |
| `subscribe` | 訂閱 commit／task 事件 |
| `shutdown` | 只允許 local admin |

### Response

```jsonc
{
  "apiVersion": 1,
  "id": "req_01J...",
  "ok": true,
  "status": "committed",
  "commitSeq": 101,
  "result": { "...": "..." },
  "admission": {
    "level": "normal",
    "action": "continue",
    "queueDepth": 3,
    "retryAfterMs": 0
  }
}
```

錯誤：

```jsonc
{
  "apiVersion": 1,
  "id": "req_01J...",
  "ok": false,
  "error": {
    "code": "QUEUE_FULL",
    "message": "write queue is full",
    "retryAfterMs": 2000
  }
}
```

## Queue

狀態機：

```text
submitted → queued → writing → committed
                    ↘ failed
          ↘ spooled（acceptSpooled: true，queue 滿時）
```

- `submitSeq`：送進 queue 時遞增，in-memory
- `commitSeq`：SQLite commit 成功時遞增
- `instanceId`：daemon 啟動時產生；重啟後 seq 重新開始
- client 用 `(instanceId, seq)` 判斷新舊，不用單獨的 seq 跨重啟比較
- queue 有上限；滿了回 `QUEUE_FULL`，不默默丟棄
- 一次只處理一個 write；短 transaction；未來可做 group commit

### Ack 契約

- `write` 回應的 `ok: true` 代表 commit 完成
- 不接受「已排隊」就回成功
- commit 失敗 → `ok: false`，client 可重試
- daemon crash → 未 commit 的 request 沒有 ack；client 必須重試

## Pending overlay

Pending 只存在 daemon 記憶體：

```jsonc
{
  "opId": "op_01J...",
  "submitSeq": 1201,
  "state": "queued",
  "scope": "project:oryx",
  "operation": "fact.write",
  "submittedAt": "2026-11-30T01:40:00.000Z",
  "preview": "rtmp.gop/idr_per_boundary = 2",
  "attempts": 0
}
```

- `preview` 最多 120 字元，套用 secret redaction
- 不提供完整 payload
- `pending` 查詢只回 queued／writing
- 一般 `recall` 預設不混 pending
- 需要時 `includePending: true`，結果標 `pending: true`
- pending 失敗後從 overlay 移除；曾看過的 client 需要收到 `failed` 事件

## Read 契約

| 模式 | 行為 |
| --- | --- |
| 預設 | 最新 committed snapshot |
| `includePending: true` | committed + pending，pending 明確標記 |
| `minCommitSeq` | 等到 commitSeq >= 指定值；逾時回 stale |
| `pending` | 只回 queue／writing |

- 多查詢 derived view 應使用同一個 read snapshot；minimal daemon 先用單一 SQLite 連線順序讀取
- 讀取不進 write queue
- daemon 不在時，CLI 可 direct 讀 SQLite，但沒有 pending／queue

## MCP proxy

MCP server 目前直接使用 `MemoryStore`。daemon 模式：

```text
MCP tool call
  → 轉成 daemon request
  → 等 response
  → 回 MCP tool result
```

- write tool：一定走 daemon
- read tool：`memory_recall`、`memory_search`、`memory_related`、`memory_journal`、`memory_consolidate`、`memory_projects`、`memory_rollup`、`memory_digest`、`memory_audit` 都走 daemon；`memory_status` 在 daemon 不可用時才降級讀 SQLite
- daemon 不在時：
  - `MEMORYKIT_DAEMON=off` → direct mode（現狀）
  - `MEMORYKIT_DAEMON=auto` → **write 失敗**，不默默 direct 雙寫；auto-start 開啟時會先嘗試啟動 daemon
  - read tool 失敗（`DAEMON_UNAVAILABLE`），不默默 direct；`memory_status` 例外，回 `degraded: true` 供診斷

### 設定

| 變數 | 值 |
| --- | --- |
| `MEMORYKIT_DAEMON` | `off`（預設）／`auto` |
| `MEMORYKIT_DAEMON_AUTOSTART` | `0` 關閉自動啟動；預設開啟 |
| `MEMORYKIT_DAEMON_QUEUE_LIMIT` | 預設 1000 |
| `MEMORYKIT_SPOOL_LIMIT_MB` | 預設 64 MB |
| `MEMORYKIT_DB` | 同現狀 |

Phase 1 預設 `off`；驗證後 host 可改 `auto`。自動啟動只會在 `auto` 且 service 未暫停時發生。

## Lifecycle

### 啟動

1. 開啟 DB，套用 migration（`BEGIN IMMEDIATE`）
2. 建立 queue／pending overlay
3. 綁定 endpoint
4. 寫 `daemon.json`
5. 開始接受 request

### 關閉

1. 停止接受新 request
2. 排空 queue（有 timeout）
3. 關閉 endpoint
4. 移除 `daemon.json`
5. 關閉 DB

`shutdown` response 會在停止接受 request 後送出，**不代表 process 已完全退出**。
CLI `service stop` 會等到 endpoint 關閉且 process 真正退出；若是程式直接呼叫 daemon client `shutdown`，
要刪除 DB 目錄或測資前應先等 process／pid 消失，Windows 上尤其會遇到檔案 handle 的 `EPERM`。

### Crash

- 已 commit 的資料保留
- 未 commit 的 queue 消失；client 沒收到 ack，必須重試
- `daemon.json` 可能殘留；下一個 client 以 endpoint 連線失敗 + pid 檢查清理
- `instanceId` 改變；client 的 seq 必須重新取得

## Service 控制

`memorykit service start|stop|status|restart` 是使用者的總入口。

### 狀態檔

`service.json` 與 DB 同層：

```json
{
  "apiVersion": 1,
  "paused": true,
  "reason": "維護",
  "by": "cli",
  "updatedAt": "2026-11-30T02:04:00.000Z"
}
```

- `paused: true` 時 MCP write 回 `SERVICE_PAUSED`
- hooks／OpenCode plugin 跳過注入與 event 寫入
- 讀取仍允許；`resume` CLI 暫停時輸出空字串

### stop 順序

1. 寫入 `paused: true`
2. 連上 daemon，送出 `shutdown`
3. daemon 排空 queue、關閉 endpoint、移除 `daemon.json`

先寫暫停旗標是為了讓新寫入立刻 fail closed；已經被 daemon 接受的 queue 仍會完成。

### start 順序

1. `ensureDaemon()`：連上既有 daemon，沒有就啟動
2. daemon 可用後清除 `paused`

daemon 啟動失敗時不清除暫停，避免留下「看似啟動、實際不可寫」的狀態。

### 程序邊界

`service stop` **不是 process supervisor**：

- MCP server 是 Codex／OpenCode 啟動的 stdio 子程序，不屬於 MemoryKit service
- `service stop` 只讓它們 fail closed，不會殺掉它們
- 要完全停止 MCP，需停掉 host session，或從 host 設定移除 MCP entry
- 中央 supervisor 不可行，因為 host 必須自己 spawn stdio server

## 重連與重試

MCP client 在每次 request 前檢查 socket：

- 已斷線 → 丟棄舊 client，重新 `ensureDaemon()`（必要時 auto-start）
- `DAEMON_UNAVAILABLE` 且 `sent: false` → 安全重試一次
- `DAEMON_UNAVAILABLE` 且 `sent: true` → 不重試；該次結果未知，下一次 request 會重連
- `SERVICE_PAUSED` → 不重連、不重試，直接回錯

不重試已送出的寫入是刻意設計：daemon 可能已經 commit，只是 response 遺失。
客戶端可帶 `opId`；daemon 在同一個 SQLite transaction 內把結果寫入
`applied_ops`。同一個 `opId` 重放時直接回傳原結果，不建立第二筆資料。
若未帶 `opId`，queue 仍會產生一個。

`applied_ops` 會隨寫入成長；清理是維護命令，不是自動排程：

```powershell
memorykit applied-ops prune --before 2026-10-01
memorykit applied-ops prune --before 2026-10-01 --apply
```

- 預設 dry-run
- spool 內尚未 replay 的 `opId` 一律保留
- `--apply` 才刪除
- 不建議刪到比 spool 最舊項目還新的時間點

## Backpressure

Minimal：

- queue 上限（預設 1000）
- 滿了回 `QUEUE_FULL`＋`retryAfterMs`
- `acceptSpooled: true` 時改寫入 per-scope／per-session 的 `spool/*.jsonl`
- spool response 是 `status: "spooled"`、`committed: false`，**不是 commit**
- daemon 啟動與 queue 有空位時自動 replay；失敗進 `dead-letter.jsonl`
- 不丟棄、不假裝成功
- `admission` 附在每個 write response

尚未：

- spool 全域 64 MB；超過回 `SPOOL_FULL`，不寫入
- spool 路徑：`<db 同層>/spool/<scope>/<session>.jsonl`
- 失敗寫入 `spool/dead-letter.jsonl`
- 操作日誌：`<db 同層>/logs/daemon.jsonl`，見 `Docs/logging.md`
- `memory_wait_for_capacity`
- `opId` 冪等表（schema v6：`applied_ops`）
- spool replay 保留原 `opId`，已 commit 的項目不會重複

## 安全

- 只用 local IPC；不開 TCP
- Windows named pipe 使用目前使用者 ACL
- Unix socket 權限 `0600`，run 目錄 `0700`
- `daemon.json` 不含 secret
- client 身分只用 OS 使用者邊界；不做跨使用者共享
- `shutdown` 只允許 local admin／CLI

## 測試

必要案例：

- 兩個 client 同時 write，commit 順序一致
- write ack 一定在 commit 後
- pending 在 commit 前可見，commit 後消失
- pending 失敗後回 failed
- queue 滿回 `QUEUE_FULL`，不丟資料
- daemon crash 後 client 重連，instanceId 改變
- singleton：同時啟動兩個 daemon 只會有一個成功
- MCP proxy：兩個 host 都走同一個 daemon
- daemon 關閉時 write 失敗，不默默 direct
- read `minCommitSeq` 逾時回 stale

## 實作階段

1. daemon core：singleton、IPC、queue、commit seq、pending
2. MCP proxy：write／read／status／pending
3. 壓測與 `SQLITE_BUSY` 觀察
4. spool／backpressure／dead-letter
5. HTTP／SSE status API
6. CLI `status --watch`／`tail`
7. Web dashboard

## 目前實作（Phase 1a＋1b）

已完成：

- `packages/daemon`：`startDaemon()`／`connectDaemon()`
- Windows named pipe／Unix socket，JSON Lines
- singleton：第二個 daemon 會收到 `DAEMON_ALREADY_RUNNING`
- queue：`submitSeq`／`commitSeq`、FIFO、`QUEUE_FULL`
- pending overlay：`pending` 可見 queued／writing
- write ops：`event.append`、`fact.write`、`fact.supersede`、`episode.create`、`episode.link_events`、`episode.append`、`episode.merge`、`episode.repair_windows`、`session.auto_consolidate`、`link.create`、`dashboard.pairing.create`、`dashboard.device.revoke`、`dashboard.devices.revoke_all`
- read ops：`status`、`pending`、`recall`、`fact.get`、`search`、`related`、`journal`、`journal.today`、`projects`、`rollup`、`digest`、`audit`、`session.draft`、`session.latest`、`session.episode`、`session.latest_unconsolidated`、`dashboard.devices.list`、`dashboard.audit.list`
- `recall` 支援 `includePending` 與 `minCommitSeq`；後者最多等 5 秒，逾時回 `barrier.stale: true`
- `StatusSnapshot` 的 queue／commit／writes／metrics 欄位
- metrics：write queue wait／execution、read latency、spool 溢寫／dead-letter 錯誤碼（in-memory 最近 1000 筆，重啟歸零）
- CLI：`memorykit-daemon start|stop|status|pending`
- `ensureDaemon()`：daemon 不在時可自動啟動
- daemon client 斷線後自動重連（下一次 request）
- 只有 `sent: false` 的寫入會自動重試；已送出但斷線的寫入不重試，避免重複寫入
- `memorykit service start|stop|status|restart`
- `service.json` 暫停旗標；MCP write fail closed、hooks／plugin 跳過
- MCP `MEMORYKIT_DAEMON=auto`：write 走 daemon；daemon 不在時自動啟動或失敗
- MCP 讀取使用唯讀 SQLite；`memory_status`／`memory_pending` 走 daemon

尚未完成：

- MCP 讀取尚未全部走 daemon；`includePending`／`minCommitSeq` 未實作
- spool／dead-letter（已有上限、replay、SPOOL_FULL、opId 冪等）
- 操作日誌（結構化 JSONL、輪替、CLI `logs`）
- HTTP／SSE
