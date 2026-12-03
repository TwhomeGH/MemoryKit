# MemoryKit Status API

這份文件定義 daemon 的唯讀狀態 API，以及 CLI 與 Web 共用的 `StatusSnapshot` 契約。

目標：

- CLI 與 Web 不各自實作狀態邏輯
- 預設不暴露 payload／secret
- 預設只綁 localhost；LAN 必須明確開啟並帶 token
- memory data plane 唯讀，不提供 prune／scope move／刪除；認證與 device 管理是獨立端點

## 基本原則

- API 只由 daemon 提供；CLI 在 daemon 不可用時可降級直接讀 SQLite
- 所有回應都是 JSON；串流使用 SSE
- `apiVersion` 是整數；破壞性變更才升版
- data plane 不提供任何寫入端點；`POST /api/pair` 只處理認證
- 預設不顯示 facts／episodes 的完整內容，只顯示 counts、title、summary

## 端點

| Method | Path | 用途 |
| --- | --- | --- |
| GET | `/healthz` | liveness；只回 `{ ok, uptimeMs }` |
| GET | `/api/version` | `apiVersion`、daemon 版本、schema 版本、build（revision／channel／builtAt／MCP protocol） |
| GET | `/api/status` | 完整 `StatusSnapshot` |
| GET | `/api/tasks` | queue／spool 任務列表，支援篩選 |
| GET | `/api/scopes` | scope 清單與 counts |
| GET | `/api/memory` | 唯讀內容瀏覽：`scope`＋`type=facts\|episodes\|events` |
| GET | `/api/memory/item` | 單筆 fact／episode／event 詳情（含來源與關聯） |
| GET | `/api/events` | SSE：snapshot／task／event（commit）／heartbeat；支援 `sinceSeq` |
| GET | `/api/stream` | v1：`/api/events` 的 alias |
| POST | `/api/pair` | 以配對碼換取 device cookie；不需要既有 token |
| GET | `/pair` | 配對頁；LAN 未配對時導向此頁 |
| GET | `/api/devices` | 列出已配對裝置；只允許 localhost admin |
| GET | `/api/devices/audit` | 最近認證／device 稽核；只允許 localhost admin |
| GET | `/api/settings` | 目前 dashboard 設定；只允許 localhost admin |
| POST | `/api/settings` | 修改 host／port／localTrust／trustProxy；只允許 localhost admin |
| POST | `/api/pairing-code` | 產生短效配對碼；可帶 `replacesDeviceId`，配對成功後撤銷舊裝置；只允許 localhost admin |
| POST | `/api/devices/:id/revoke` | 撤銷單一裝置；只允許 localhost admin |
| POST | `/api/devices/revoke-all` | 撤銷全部裝置；只允許 localhost admin |

### `/api/version`

`GET /api/version` 回傳 API 契約、daemon 版本、DB schema 與 build metadata。build 可能為 null（來源沒有 build-info.json 時），不要用猜測值補上。

```json
{
  "apiVersion": 1,
  "daemonVersion": "0.1.0",
  "schemaVersion": 9,
  "buildSource": "bundle",
  "build": {
    "version": "0.1.0",
    "channel": "local",
    "revision": "015970d...",
    "dirty": false,
    "builtAt": "2026-12-01T15:42:43.072Z",
    "mcpProtocolVersion": "2025-11-25",
    "mcpSdkVersion": "1.32.2"
  }
}
```

### `/api/status`

回傳一份 `StatusSnapshot`。這是 CLI `status` 與 Web 首頁的主要資料。

### 效能指標

`StatusSnapshot.metrics` 是 daemon 重啟後累積的 in-memory 窗口，預設保留最近 1000 筆樣本；重啟後歸零，不是歷史報表。

```json
{
  "window": { "limit": 1000, "writeSamples": 12, "readSamples": 40 },
  "writes": {
    "completed": 10,
    "failed": 0,
    "rejected": 2,
    "queueWait": { "count": 12, "p50Ms": 0.2, "p95Ms": 1.1, "avgMs": 0.4, "maxMs": 1.5 },
    "execution": { "count": 12, "p50Ms": 3.2, "p95Ms": 8.4, "avgMs": 4.0, "maxMs": 9.1 },
    "byOperation": { "fact.write": 10 },
    "errors": { "QUEUE_FULL": 2 }
  },
  "reads": {
    "completed": 40,
    "failed": 0,
    "latency": { "count": 40, "p50Ms": 0.4, "p95Ms": 2.0, "avgMs": 0.7, "maxMs": 2.5 },
    "byOperation": { "search": 30, "status": 10 },
    "errors": {}
  },
  "spool": {
    "spilled": 2,
    "rejected": 0,
    "deadLetters": 1,
    "deadLetterCodes": { "INVALID_SPOOL": 1 }
  }
}
```

只記錄 operation、時間與錯誤碼，不記錄 payload、fact value 或使用者內容。

### `/api/memory`

Query：

| 參數 | 說明 |
| --- | --- |
| `scope` | 必填；精確 scope 或 alias |
| `type` | `facts`（預設）／`episodes`／`events` |
| `limit` | 1–100；預設 20 |
| `cursor` | 上一頁回傳的 `nextCursor`；first page 省略 |

回應形狀：

```json
{
  "scope": "project:openbuildnet",
  "type": "episodes",
  "items": [],
  "nextCursor": null
}
```

`events` 不回傳完整 payload，只回 `payloadPreview`（最多約 600 字元）；`facts` 預設包含 superseded 版本；`episodes` 含時間範圍與來源 event ids。全部唯讀。

分頁是 cursor-based：把 `nextCursor` 原樣帶回 `cursor` 取得下一頁；排序鍵為時間加 id，避免新寫入造成 offset 位移。

### `/api/memory/item`

Query：

| 參數 | 說明 |
| --- | --- |
| `type` | 必填：`fact`／`episode`／`event` |
| `id` | 必填 |
| `scope` | 選填；有值時檢查 item 屬於該 scope |

回應包含 `item`、`related`；fact 另有 `sourceEvent`、`supersededChain`，episode 另有來源 `events`（最多 100 筆）。找不到回 404。

### `/api/tasks`

Query：

| 參數 | 說明 |
| --- | --- |
| `state` | `queued`／`writing`／`spooled`／`failed`；可省略 |
| `scope` | 精確 scope；可省略 |
| `limit` | 預設 50，最大 200 |

回傳：

```jsonc
{
  "apiVersion": 1,
  "tasks": [
    {
      "opId": "op_01J...",
      "submitSeq": 1201,
      "state": "spooled",
      "scope": "project:oryx",
      "operation": "fact_write",
      "submittedAt": "2026-11-30T01:20:00.000Z",
      "startedAt": null,
      "finishedAt": null,
      "queueWaitMs": null,
      "executionMs": null,
      "durationMs": null,
      "errorCode": null,
      "attempts": 1,
      "preview": "rtmp.gop/idr_per_boundary = 2",
      "lastError": null
    }
  ],
  "recent": [
    {
      "opId": "op_01K...",
      "state": "committed",
      "scope": "project:oryx",
      "operation": "fact.write",
      "submittedAt": "2026-11-30T01:20:00.000Z",
      "startedAt": "2026-11-30T01:20:00.001Z",
      "finishedAt": "2026-11-30T01:20:00.003Z",
      "queueWaitMs": 0,
      "executionMs": 2,
      "durationMs": 2,
      "errorCode": null
    }
  ]
}
```

- `preview` 最多 120 字元，套用 secret redaction
- 不提供完整 payload
- `tasks` 只含目前 queued／writing／spooled；`recent` 是最近完成（committed／failed）的 bounded ring（最多 100 筆），正常快速寫入不會消失在 UI 裡
- `state=committed|failed` 只回傳對應的 recent；其他 `state` 不混入 recent

### `/api/events`

Query：

| 參數 | 說明 |
| --- | --- |
| `sinceSeq` | 只回 seq 之後的變更 |
| `scope` | 精確 scope |
| `kind` | `event`／`fact`／`episode`／`link` |
| `limit` | 預設 50，最大 200 |

回傳：

```jsonc
{
  "apiVersion": 1,
  "fromSeq": 1200,
  "toSeq": 1205,
  "resyncRequired": false,
  "events": [
    {
      "seq": 1201,
      "type": "fact",
      "scope": "project:oryx",
      "id": "...",
      "summary": "rtmp.gop/idr_per_boundary",
      "recordedAt": "2026-11-30T01:20:01.000Z"
    }
  ]
}
```

若 `sinceSeq` 已超出 daemon 保留範圍，回 `resyncRequired: true`，呼叫者應重新抓 `/api/status`。

## StatusSnapshot

```jsonc
{
  "apiVersion": 1,
  "generatedAt": "2026-11-30T01:20:00.000Z",
  "degraded": false,
  "daemon": {
    "version": "0.1.0",
    "startedAt": "2026-11-30T00:00:00.000Z",
    "uptimeMs": 4800000,
    "pid": 12345,
    "healthy": true
  },
  "db": {
    "path": "H:\\MemoryKit\\data\\memory.db",
    "bytes": 122880,
    "schemaVersion": 5,
    "wal": true,
    "archive": {
      "at": "2026-11-29T08:13:55.242Z",
      "path": "H:\\MemoryKit\\data\\archives\\..."
    }
  },
  "queue": {
    "depth": 3,
    "limit": 1000,
    "submitted": 1205,
    "committed": 1202,
    "rejected": 0,
    "oldestMs": 120
  },
  "spool": {
    "bytes": 0,
    "limit": 268435456,
    "files": 0,
    "deadLetters": 0,
    "oldestMs": null
  },
  "commit": {
    "seq": 1202,
    "lastCommitAt": "2026-11-30T01:19:59.000Z",
    "instanceId": "daemon_...",
    "retained": 1000
  },
  "writes": {
    "total": 1205,
    "committed": 1202,
    "failed": 1,
    "busy": 2,
    "p50Ms": 2.1,
    "p95Ms": 18.4,
    "perMinute": 42
  },
  "scopes": [
    {
      "id": "project:oryx",
      "facts": 1,
      "episodes": 0,
      "events": 2,
      "lastActivityAt": "2026-11-30T01:20:00.000Z"
    }
  ],
  "intents": [
    {
      "scope": "project:oryx",
      "sessionId": "ses_b",
      "task": "分析 double IDR",
      "startedAt": "2026-11-30T01:15:00.000Z",
      "leaseUntil": "2026-11-30T01:30:00.000Z",
      "stale": false
    }
  ],
  "warnings": [
    {
      "code": "SPOOL_HIGH",
      "severity": "warning",
      "message": "spool usage above 80%"
    }
  ]
}
```

### 欄位規則

- `degraded: true` 表示資料不完整，例如 daemon 剛啟動、DB 暫時不可讀
- `healthy` 由 daemon 判斷：DB 可讀、queue／spool 未過高、dead-letter 未快速增加
- `scopes` 最多回 200 筆；超過以 `scopesTruncated: true` 標記
- `intents` 只回未過期或最近 24 小時的項目
- `warnings` 是給人或 agent 的可行動訊息，不是 log
- 所有時間是 ISO 8601 UTC

## SSE `/api/events`

事件型別：

| event | data | 時機 |
| --- | --- | --- |
| `snapshot` | `StatusSnapshot` | 連線建立、狀態大幅變化 |
| `task` | `Task` | 任務狀態改變 |
| `event` | `ChangeEvent` | 新 commit |
| `warning` | `Warning` | 新警告 |
| `heartbeat` | `{ at }` | 每 15 秒 |

規則：

- snapshot 最多每秒一次；相同內容不重送
- task／event 可合併，避免高頻風暴
- 連線建立時先送一次 `snapshot`
- 斷線後 client 用 `sinceSeq` 補齊；超出保留範圍就要求 resync

## CLI 對應

| CLI | 資料來源 | 降級 |
| --- | --- | --- |
| `memorykit status` | daemon `status`／DB | 直接讀 SQLite，標 `degraded: true` |
| `memorykit status --watch` | daemon `status`／DB | 輪詢同一 snapshot；無 queue／pending |
| `memorykit status --json` | 同上 | 每次一行 JSON |
| `memorykit tail` | 讀取 SQLite events | 只顯示已 commit 資料 |
| `memorykit tail --tasks` | 再加 daemon pending | daemon 不在時顯示 unavailable |

`tail` 是 polling，不是 SSE。預設只印事件 header 與 payload 的 160 字元 preview：

```
2026-11-30T02:09:55.380Z session.end source=codex-hook {"sessionId":"...","reason":"other"}
```

`--json` 會輸出完整 event 物件，供腳本使用；不應把含敏感內容的輸出寫進日誌。

## Web 對應

- 首頁：`/api/status` 顯示狀態卡與 warnings
- 任務頁：`/api/tasks`＋SSE `task`
- 事件頁：`/api/events`＋SSE `event`
- 記憶內容唯讀；本機 admin 的「裝置」頁可產生配對碼與撤銷 device
- 沒有 fact／episode／event 編輯按鈕

## 認證與綁定

### 模式

| 模式 | 行為 |
| --- | --- |
| localhost trust（預設） | `127.0.0.1`／`::1`／`::ffff:127.0.0.1` 免 token；適合本機瀏覽器 |
| LAN | `--lan` 或 `MEMORYKIT_DASHBOARD_HOST=0.0.0.0` 綁 `0.0.0.0`；遠端必須配對並帶 device cookie |
| `--no-local-trust` 或 `MEMORYKIT_DASHBOARD_LOCAL_TRUST=0` | 連 localhost 也要求 token；同一台電腦有多使用者時使用 |

### 配對流程

```text
產生配對碼（CLI：`dashboard pair`）
  ↓
手機／平板打開 http://<host>:19322/pair
  ↓
輸入配對碼
  ↓
daemon 建立 device + 簽發該裝置專屬 token
  ↓
裝置以 HttpOnly cookie 保存 token
```

規則：

- 配對碼固定 6 位數字；預設 TTL 10 分鐘，可用 `--ttl-minutes` 設 1–60 分鐘
- 同一時間只有一個有效配對碼；產生新碼會讓舊碼失效
- 一次性；配對成功才建立 device
- 連續失敗 5 次鎖住該配對碼，不靠重啟解鎖
- 配對碼只存 salt＋hash，顯示一次
- `replacesDeviceId` 只用於替換既有裝置：配對成功後才撤銷舊裝置；配對失敗不影響舊 token
- 替換不靠 label 猜測，必須指定 device id；同名裝置不會被誤撤銷

### Device token

- 每台裝置一組獨立 token，格式 `<deviceId>.<secret>`
- 只存 `token_hash`；明文只回給裝置一次
- 比對使用 constant-time
- 不接受 query string token
- 目前沒有自動 idle 到期；只用 `last_seen_at` 記錄活動，撤銷是明確動作
- 撤銷後下一個 request 立即失效；既有 SSE 連線也會被關閉

### 權限

| 權限 | 能做什麼 |
| --- | --- |
| `dashboard:read` | 讀 status／tasks／scopes／events |
| `dashboard:admin` | 管理 device、產生配對碼、撤銷 token |

- 平板／手機預設只拿 `dashboard:read`
- `dashboard:admin` 只給 localhost 或 CLI
- v1 data plane 唯讀；pairing／device 管理不屬於 data plane

### 替換與撤銷

- 重新配對既有裝置：`memorykit dashboard pair --label "iPad" --replace <device-id>`，或在 dashboard 裝置列按「替換」。
- 替換在配對成功的同一個 transaction 內撤銷舊 device，並寫入 `device.revoked` audit（`detail.reason = "replaced"`）。
- 舊裝置若在配對前已被撤銷或不存在，仍可完成新配對；audit 會記錄 no-op。
- CLI：`memorykit dashboard devices`／`revoke <id>`／`revoke-all`
- 本機 dashboard「裝置」頁使用 `/api/devices`、`/api/pairing-code` 與撤銷端點；遠端 device 一律 403
- HTTP 管理動作仍由 daemon process 執行，不形成第二個 writer
- 撤銷時關閉該裝置的 SSE 連線
- 撤銷是 soft revoke：保留 `revoked_at` 與稽核紀錄

### 稽核

- schema v8：`dashboard_auth_audit`；schema v9：`dashboard_pairing_codes.replaces_device_id`
- 記錄 `pairing.created`、`pairing.failed`、`pairing.succeeded`、`device.revoked`、`devices.revoked_all`
- 欄位：time、action、outcome、device id、code id、IP、User-Agent、detail JSON
- 不記錄配對碼明文、token 或使用者輸入
- 設定變更：host／port 會 live rebind；失敗回滾舊 listener，`getSettings().error` 回報原因。
- 關閉 localTrust 前必須至少有一台未撤銷 device；否則拒絕並保留 localhost 存取，避免鎖死。
- CLI：`memorykit dashboard audit --limit 50`
- 本機 dashboard「裝置」頁也顯示最近 20 筆；`GET /api/devices/audit?limit=20`
- 遠端 device 呼叫 audit endpoint 一律 403

### 資料模型

```sql
CREATE TABLE dashboard_devices (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  permissions TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_ip TEXT,
  user_agent TEXT,
  revoked_at TEXT
);

CREATE TABLE dashboard_pairing_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  replaces_device_id TEXT
);
```

### Port

- 預設 `127.0.0.1:19322`
- 可用 `MEMORYKIT_DASHBOARD_PORT` 或 daemon `--http-port` 覆寫；`--lan` 綁 `0.0.0.0`
- 19322 大於 1024，且不在常見 dev port（3000／5000／8000／8080／8787）
- Port 不是安全邊界；LAN 仍然需要 token
- 預設不自動跳 port；`EADDRINUSE` 時需明確改用 `MEMORYKIT_DASHBOARD_PORT` 或 `--http-port`
- 目前沒有 `--port-range` 自動選 port；固定 port 讓防火牆與反向代理設定可預測
- daemon 啟動輸出與 `status.http` 會顯示實際 host／port；沒有另外的 `data/dashboard.json`

### 綁定與安全

- 預設 `127.0.0.1:19322`
- `--lan` 才綁 `0.0.0.0`；遠端請求必須有 device cookie
- Cookie：`HttpOnly; SameSite=Strict`；HTTPS 時加 `Secure`
- 反向代理模式：設 `MEMORYKIT_DASHBOARD_LOCAL_TRUST=0`，並用 `MEMORYKIT_DASHBOARD_TRUST_PROXY=1` 讓 `X-Forwarded-Proto: https` 加上 Secure；見 `Docs/dashboard-lan.md`
- POST `/api/pair` 會檢查 `Origin` 是否符合 `Host`；其他 API 只接受 cookie
- 不接受 query string token；token 不進 log
- LAN 走 HTTP 時 token 可能被同網段竊聽；建議反向代理 TLS、Tailscale／WireGuard，或只開在信任網段
- 不提供 TLS；LAN 建議放在反向代理後
- v1 沒有 `--show-content`；內容 API 仍依 scope/type 白名單回傳

### 錯誤

| code | 意義 |
| --- | --- |
| `PAIRING_EXPIRED` | 配對碼過期 |
| `PAIRING_LOCKED` | 嘗試次數過多 |
| `DEVICE_REVOKED` | token 已撤銷 |
| `FORBIDDEN` | 權限不足 |
| `UNAUTHORIZED` | 缺少或錯誤 token |

## 錯誤格式

```jsonc
{
  "error": {
    "code": "SPOOL_FULL",
    "message": "spool is full",
    "retryAfterMs": 5000
  }
}
```

| code | 意義 |
| --- | --- |
| `UNAUTHORIZED` | 缺少或錯誤 token |
| `NOT_READY` | daemon 尚未完成啟動 |
| `DB_UNAVAILABLE` | DB 無法讀取 |
| `SPOOL_FULL` | spool 已滿 |
| `RATE_LIMITED` | 查詢過於頻繁 |

## 目前實作（v1）

- daemon 預設在 `127.0.0.1:19322` 啟動 HTTP server
- `MEMORYKIT_HTTP=0` 可關閉；`MEMORYKIT_DASHBOARD_PORT` 可改 port
- 已實作：`/` dashboard、`/api/status`、`/api/tasks`、`/api/scopes`、`/api/events`（SSE；`/api/stream` 為 alias）
- Dashboard 是靜態 HTML／CSS／JS，直接由 daemon serve；沒有 build step；memory data plane 沒有寫入端點，另有本機 admin 的裝置管理 API
- Dashboard 預設只顯示 DB basename；完整 path 需點「顯示路徑」。這只影響截圖，`/api/status` 仍回傳完整 path
- SSE 事件：`snapshot`、`task`、`event`（commit）、`heartbeat`；`sinceSeq` 可補送最近 1000 筆 commit
- 若 `sinceSeq` 超出保留範圍，送 `resync` 事件
- `tasks` 包含 daemon queue 的 queued／writing 與 spool 的 spooled；dead-letter 尚未列入
- `tasks` 支援 `state`、`scope`、`limit`，回應含 `total`
- `recent` 保留最近完成任務的耗時與 queue wait；任務 tab 同時顯示進行中與最近完成
- 已實作配對碼／device cookie：`/api/pair`、`/pair`、CLI `dashboard pair|devices|revoke|revoke-all`
- 已實作本機 admin：`/api/devices`、`/api/pairing-code`、替換／撤銷端點與 dashboard「裝置」頁
- localhost 預設免 token；LAN 遠端必須配對
- 認證錯誤目前回 `{ "error": "unauthorized" }`（401）或配對錯誤的 400／409；上表的結構化 `code` 是後續統一格式
- port 被佔用時 daemon 仍會啟動，HTTP 關閉並寫 `http.failed` log；`status.http.enabled` 為 `false`

## 限制

- v1 沒有歷史查詢；只看目前狀態與最近事件
- v1 沒有跨機器同步
- v1 memory data plane 沒有寫入端點；`/api/pair` 與本機 admin device 端點是認證／管理例外
- SQLite 仍是唯一真相；API 只是視圖
- 不保證 snapshot 與所有 counters 同一瞬間；`generatedAt` 是最後取樣時間

## 實作順序

1. [x] daemon 內部先產生 `StatusSnapshot`
2. [x] CLI `status` 直接呼叫同一函式（daemon 未上線時可降級）
3. [x] 加 `/api/status`、`/api/tasks`、`/api/events`
4. [x] 加 SSE（snapshot／task／event／heartbeat、sinceSeq）
5. [x] Web 靜態頁（記憶內容唯讀；本機 admin 可管理裝置）
6. [x] LAN token（配對碼＋per-device cookie）
7. [ ] 反向代理 TLS 部署說明
