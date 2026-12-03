# MemoryKit 變更歷史

## 2026.12.04 05:50 Dashboard 重新配對可替換既有裝置

**類型**: Dashboard Auth · **檔案**: `packages/core/src/schema.mjs`、`core.mjs`、`packages/daemon/src/server.mjs`、`http-status.mjs`、`dashboard/app.js`、`packages/cli/src/dashboard.mjs`、`index.mjs`

### 問題

iPad 的 cookie 遺失後重新配對，會建立新的 device，但舊 device 仍保持 active。裝置頁因此出現多台同名的 iPad，也留下多組有效 token。舊流程只能先撤銷再重新配對，若配對失敗會兩邊都不能用。

### 修改

- schema v9：`dashboard_pairing_codes` 新增 `replaces_device_id`，舊資料庫自動補欄位。
- `createDashboardPairingCode({ replacesDeviceId })`：可綁定既有 device；建立時驗證 device 存在，label 未指定時沿用舊 device label。
- `pairDashboardDevice`：配對成功後在同一個 transaction 內建立新 device、撤銷舊 device、寫入 `pairing.succeeded` 與 `device.revoked`（`detail.reason = "replaced"`）。
- 配對失敗或舊裝置已撤銷時，不影響舊 token；舊裝置不存在則 audit 記錄 no-op。
- daemon 在替換成功後關閉舊 device 的 SSE；`/api/pair` 回應新增 `replacedDeviceId`。
- CLI：`memorykit dashboard pair --label "iPad" --replace <device-id>`。
- Dashboard 裝置列新增「替換」按鈕，產生配對碼時顯示「配對成功後撤銷舊裝置 <label>」。
- 修正裝置表「操作」欄誤用「撤銷」i18n key。

### 驗證

- core 45、CLI 39、daemon 20、MCP 11、plugin 6 全數通過；i18n 203 keys。
- 暫時 daemon + Playwright：建立 iPad → 按「替換」→ 新 device 配對 → 舊 device 顯示「已撤銷」、新 device「有效」；audit 同時出現 `pairing.succeeded` 與 `device.revoked`，console errors 0。
- core 測試驗證舊 token 立即失效、新 token 可用、替換 audit 的 `reason` 與 `replacementDeviceId`。
- daemon 測試驗證 `/api/pairing-code` 接受 `replacesDeviceId`，且 `/api/pair` 回傳 `replacedDeviceId`。
- 真實 DB 已升至 schema 9；重建並重啟 daemon 後，`http://127.0.0.1:19322` 的裝置頁顯示「替換」按鈕，console errors 0，既有 device 與稽核資料未變。

### 限制

- 替換不會自動依 label 尋找舊裝置；必須明確指定 device id，避免同名裝置被誤撤銷。
- 舊裝置必須由本機 admin 或 CLI 發起替換；遠端裝置仍只能配對，不能自行替換。

---

## 2026.12.03 11:22 唯讀記憶面量測工具

**類型**: 診斷工具 · **檔案**: `scripts/measure-memory-surfaces.mjs`、`package.json`

### 背景

MCP memory、Magic Context 與 MemoryKit 三套記憶面同時存在。單看 `memory.jsonl` 的 entity 數量，無法判斷 MCP memory 是否被讀取；也不能把 Magic Context 的 reduce／drop 活動誤認為 MCP memory 的活動。需要一個只讀、可重複的量測基線，先觀察各儲存面的實際資料量與成長，不急著停用或搬遷。

### 修改

- 新增 `scripts/measure-memory-surfaces.mjs`：以唯讀方式量測 MCP memory JSONL、Magic Context `context.db`、MemoryKit `memory.db`。
- MCP memory：entities、relations、observations、檔案大小與最後修改時間；另解析 Codex runlog 的 `mcp__memory__*` 呼叫次數。
- Magic Context：memories 總數、active／archived、embeddings、最近 1／7／30 天 created／updated／mutations、來源與分類分布、前幾個 project。
- MemoryKit：schema 版本、scopes／events／facts／episodes／links 數量與最新事件時間。
- 預設路徑使用家目錄、`MEMORYKIT_DB`、`~/.memorykit/config.json`，也可用參數覆寫；支援 `--json`。
- 新增 `npm run measure:surfaces`。腳本不寫入任何 DB、不啟動或停止服務。

### 驗證

- `node --check scripts/measure-memory-surfaces.mjs` 通過。
- `npm run measure:surfaces` 實際讀到三套資料：MCP memory 6 entities／3 relations、Magic Context 2,278 memories（1,842 active／436 archived）、MemoryKit 11 scopes／218 events／12 facts／79 episodes。
- 基線顯示 Magic Context 24 小時內 created 56、updated 257，確認其為活躍系統；MCP memory 的 JSONL 最後寫入為 2026-11-14，但 Codex runlog 仍有一筆 `search_nodes`，因此不能據此判定未使用。

### 限制

- MCP memory 的 entity 數量只反映寫入，讀取型工具不會增加資料。
- Codex runlog 只涵蓋 Codex；OpenCode 目前沒有等價的 MCP tool-call 紀錄。
- 本工具只建立量測基線，不判定重疊歸屬，也不執行停用、搬遷或匯入。

---

## 2026.12.02 13:18 設定頁遠端提示與間距

**類型**: Dashboard UI · **檔案**: `packages/daemon/src/dashboard/index.html`、`app.js`、`style.css`

### 問題

遠端（非 localhost）開啟「設定」時，同一句「只有本機 admin 可以修改設定」同時出現在右上 badge 與紅色錯誤框；表單隱藏後留下大片空白，紅色框也缺少與上方說明的間距。footer 另外固定顯示 `127.0.0.1`，與實際 LAN 位址不一致。

### 修改

- 遠端改為單一 `.settings-remote` 提示區塊（左側黃色 accent），不再使用紅色錯誤框；badge 顯示「唯讀」。
- 提示區塊與表單加上 `margin-top: 1rem`，修正卡片內距。
- footer 改由 `window.location.host` 顯示目前位址。
- 補上 `--bg-soft` CSS 變數；新增 `readonly` i18n key。

### 驗證

- Playwright LAN `192.168.0.102:19322`：badge「唯讀」、提示只出現一次、紅色框隱藏、表單隱藏、無水平溢出。
- localhost：表單正常顯示、remote 提示隱藏、footer `127.0.0.1:19322`。
- daemon 測試與 i18n 檢查通過。

---

## 2026.12.02 12:22 OpenCode idle 自動 journal

**類型**: Host 接入 · **檔案**: `packages/opencode-plugin/src/index.js`、`packages/cli/src/hooks.mjs`、`packages/cli/src/index.mjs`、`packages/core/src/core.mjs`、`packages/daemon/src/server.mjs`

### 探測結果

OpenCode 2.4.3 的 `session.idle` 事件不會 emit；實際可用的是插件的
`ctx.session.hook("experimental.idle")`。以 `opencode run --standalone` 實測，
idle hook 會帶 `sessionID`，`ctx.session.context()` 可取得最後一則 assistant 訊息。

### 修改

- plugin 註冊 `experimental.idle`：取最後一則 assistant text，跳過空白與純 JSON，
  同一 message 不重複，交給全域 `memorykit opencode-hook`。
- CLI 新增 `opencode-hook`：經 daemon 寫 `turn.summary`（source opencode）並呼叫
  `session.auto_consolidate`；不直接寫 SQLite。
- 跳過 compaction／Magic Context 的 `<output><compartments>` 內部摘要與 `summary: true`
  訊息，避免把壓縮內容寫入 journal。
- 捕捉前移除回覆開頭的 `§N§` context tag，避免內部標記進入 journal。
- `autoConsolidateSession` 可指定 `source`，OpenCode 建立的 episode 標為 `opencode`。
- 實驗性 hook 失敗只記 host log，不阻斷 session；service paused 時跳過。

### 驗證

- 真實 OpenCode probe：idle hook 觸發，context 回傳 assistant text。
- CLI test：opencode-hook 寫 event、建立 source=opencode episode。
- plugin test：idle capture、重複去重、純 JSON 跳過。
- 全 suite 通過。

---

## 2026.12.02 10:59 任務頁顯示最近完成與耗時

**類型**: Dashboard · **檔案**: `packages/daemon/src/queue.mjs`、`packages/daemon/src/server.mjs`、`packages/daemon/src/dashboard/app.js`、`packages/daemon/src/dashboard/index.html`

### 問題

任務頁只顯示目前 queue／spool；一般寫入 1–5ms 完成，前端 2 秒輪詢時任務已消失，正常情況看不到任何任務或進度。

### 修改

- WriteQueue 保留最近 100 筆完成任務（committed／failed），記錄 finishedAt、queueWaitMs、executionMs、durationMs、errorCode。
- `/api/tasks` 新增 `recent`；`state=committed|failed` 可只查最近完成。
- Dashboard 任務頁分成「佇列／暫存任務」與「最近完成」；進行中任務顯示目前耗時，最近完成顯示完成時間與耗時。
- 新增 i18n keys（finished、duration、recent、recent_count）。

### 驗證

- queue 測試：committed／failed 都保留，耗時欄位有限值，pending 清空。
- HTTP 測試：完成兩個寫入後 `/api/tasks?state=committed` 回 recent 與耗時。
- Playwright 桌面與 390px 手機：最近完成 3 筆、耗時 1ms／1ms／5ms，無水平溢出；手機版 OpId 可換行不截斷。

---

## 2026.12.02 09:47 Codex hook 自動建立與追加 episode

**類型**: Host 接入 · **檔案**: `packages/core/src/core.mjs`、`packages/daemon/src/server.mjs`、`packages/cli/src/index.mjs`、`packages/cli/src/hooks.mjs`

### 問題

Codex hooks 只寫 turn.summary events；episode 仍依賴模型呼叫 memory_session_end。長期 session 若模型沒呼叫，journal 永遠停在舊摘要，只能手動補或開新 session。

### 修改

- core 新增 `autoConsolidateSession`：從 session 的 turn.summary 建立 episode（source codex-hook），既有 episode 只追加尚未出現在 summary 的 turn；不解析 transcript、不建立 facts。
- 跳過純 JSON 的機器訊息（例如 Codex app suggestion payload），避免自動 journal 產生不可讀的 episode。
- daemon 新增 `session.auto_consolidate` write op。
- `codex-hook` 在 Stop／SessionEnd 寫完 event 後呼叫 auto consolidate；失敗只記 host log，不阻斷 hook。
- 模型仍可呼叫 `memory_session_end`  refinement，append 邏輯會去重。

### 驗證

- core test：自動建立、重複呼叫不重複、追加新 turn、時間窗擴張。
- CLI test：單一 Stop 建立 episode；同一 session 連續 Stop 只建立一個並 append 新摘要；daemon 模式也建立 episode。
- 既有 hook secret redaction 測試仍通過。

---

## 2026.12.02 04:00 OpenCode plugin 讓舊 session 補上／刷新 resume

**類型**: Host 接入 · **檔案**: `packages/opencode-plugin/src/index.js`、`packages/opencode-plugin/test/plugin.test.mjs`

### 問題

舊 OpenCode session 若第一個 prompt 時 scope 還是空的，plugin 會記成已處理；之後有資料也不會再注入。即使已注入舊 resume，後續新增 fact／episode 也不會刷新，長時間 session 只能依賴模型自己呼叫 `memory_recall`。

### 修改

- 以每 session 的 resume SHA-256 取代 boolean seeded：內容變更時更新同一 `memorykit-context` entry，並記 `plugin.refreshed`。
- 空 scope 不再標記為已注入；同一個 session 之後有資料仍會補上。
- 相同 resume 不重複 put；map 上限 200 個 session。
- 更新 README 與 `Docs/hosts.md` 的注入語義。

### 驗證

- plugin test：空 scope 後補資料會注入；同一 session resume 變更會刷新；相同內容不重複。
- plugin 5 tests 通過。

---

## 2026.12.02 02:43 既有 episode 支援 append

**類型**: 工作日誌 · **檔案**: `packages/core/src/core.mjs`、`packages/mcp/src/index.mjs`、`packages/cli/src/index.mjs`、`packages/daemon/src/server.mjs`

### 問題

長期 Codex session 反覆 resume 後，同一 session 已有 episode；`memory_consolidate` 回傳 `sessionId: null`，模型依 instruction 不呼叫 `memory_session_end`。新事件雖被連結、時間窗也擴張，但 episode summary 永遠停在第一次建立時，`resume`／`rollup`／`search` 只看到舊摘要。

### 修改

- core 新增 `appendEpisode`：合併摘要、擴張時間窗、補 event links；相同摘要不重複貼上；若呼叫端送完整摘要（包含舊摘要）則取代而非重複串接。
- daemon 新增 `episode.append` write op。
- `memory_session_end` 遇到既有 session episode 時改走 append，不再回 conflict；沒有 `sessionId` 時也允許綁到最近 session 後 append。
- `memory_consolidate` 的 null 訊息改為提示可用 `memory_session_end` append。
- CLI 新增 `episode append --id <id> --summary <text> [--event <ids>] [--apply]`，預設 dry-run。
- `renderResume` 對多段 episode summary 取最後一段，append 後的最新工作才不會被舊摘要前 160 字蓋住；完整摘要仍在 rollup／journal。
- 更新兩份全域 instruction 與 host 文件。

### 驗證

- core test：append 摘要、時間窗、provenance、重複摘要、完整摘要取代、dry-run 不寫入。
- MCP test：既有 episode 再呼叫 `memory_session_end` 會 append，不建立第二個 episode。
- CLI test：append 預設 dry-run，`--apply` 才寫入。
- 全 suite 通過；daemon 19／MCP 11／CLI 36／plugin 4。

---

## 2026.12.02 02:14 Daemon 效能指標 v1

**類型**: 可觀測性 · **檔案**: `packages/daemon/src/metrics.mjs`、`packages/daemon/src/queue.mjs`、`packages/daemon/src/server.mjs`、`packages/daemon/src/spool.mjs`、`packages/cli/src/observe.mjs`、`packages/daemon/src/dashboard/`

### 修改

- 新增 in-memory metrics：write queue wait／execution、read latency、spool 溢寫、dead-letter 錯誤碼；預設窗口 1000 筆。
- queue 記錄每次 write 的排隊與執行時間；read 在 daemon dispatch 層記錄。
- spool dead-letter 透過 callback 回報 metrics，不記錄 payload。
- `StatusSnapshot.metrics` 提供計數、p50／p95／avg／max 與 per-operation 次數。
- CLI `memorykit status` 新增 metrics 行；dashboard 新增「效能」卡片。

### 驗證

- daemon 測試：write／search 後 status 有 write execution、queue wait、read latency 與 search operation 計數。
- HTTP／dashboard 測試涵蓋 `metrics` 與新卡片 id。
- daemon 19 tests、CLI 36 tests 通過。

### 邊界

- 指標只存在記憶體，daemon 重啟後歸零；不是歷史報表。
- 不記錄 payload、fact value、token 或使用者內容。

---

## 2026.12.02 01:48 修正 bundle 版 dashboard 資產缺失

**類型**: 打包 · **檔案**: `scripts/copy-cli-assets.mjs`、`packages/cli/package.json`、`scripts/check-cli.mjs`、`packages/core/src/i18n/index.mjs`

### 問題

把 daemon 以自包含 bundle 安裝到全域後，`http://127.0.0.1:19322/` 回 404，`/assets/dashboard/app.js` 與 `/assets/i18n/*.json` 也都 404；API 仍正常。

### 根因

`http-status.mjs` 用 `import.meta.url` 推導 `dashboard/`，但 bundle 後位置變成 `packages/cli/dist`，該目錄沒有 dashboard 靜態檔；core 的 `i18nDirectory` 同樣指向不存在的 `dist/lang`。打包只輸出了 JS，沒有帶上執行時需要的資產。

### 修改

- 新增 `scripts/copy-cli-assets.mjs`，build 時把 `packages/daemon/src/dashboard` 與 `packages/core/src/i18n/lang` 複製到 `packages/cli/dist`。
- `@memorykit/core` 的 i18n 路徑增加 source／bundle 兩種候選，bundle 找不到 `dist/lang` 時才 fallback 回 workspace source。
- `check:cli` 驗證 `dist/dashboard/index.html`、`dist/lang/zh-TW.json`、`dist/lang/en.json` 都存在，避免再次產出缺資產的 tarball。

### 驗證

- 重建、重新打包並全域安裝後：`/` 200、`/assets/dashboard/app.js` 200、`/assets/i18n/zh-TW.json` 200。
- Playwright 開 dashboard：標題正確、9 個 scope、統計列正常、console errors 0。
- `check:cli` 通過。

---

## 2026.12.02 01:31 MCP 讀取全部走 daemon

**類型**: 一致性 · **檔案**: `packages/mcp/src/index.mjs`、`packages/daemon/src/server.mjs`、`packages/mcp/test/mcp.test.mjs`

### 修改

- daemon 新增 read ops：search、related、journal、journal.today、projects、rollup、digest、audit、session.draft、session.latest、session.episode、session.latest_unconsolidated。
- MCP 新增 `readThrough`：daemon 模式下所有 read tool 經 daemon；不再默默 fallback 到唯讀 SQLite。
- `memory_session_end` 的 latest／existing episode 查詢也改走 daemon。
- `memory_recall` 的預設讀取與 includePending／minCommitSeq 共用同一條 daemon read 路徑。
- `memory_status` 保留 daemon 不可用時的 degraded direct snapshot，供診斷。

### 驗證

- 新增 MCP test：daemon 模式下 observe → consolidate → session_end → search → digest → projects → status 全部成功。
- daemon 不在且 autostart 關閉時，read tool 回 `DAEMON_UNAVAILABLE`，不 direct。
- MCP 11 tests、daemon 18 tests 通過。

---

## 2026.12.02 01:14 Dashboard 顯示 build revision 與 protocol

**類型**: 可觀測性 · **檔案**: `packages/daemon/src/build-info.mjs`、`packages/daemon/src/http-status.mjs`、`packages/daemon/src/dashboard/`

### 修改

- daemon 讀取自身 bundle 旁的 `build-info.json`；workspace 模式 fallback 到 CLI `dist/build-info.json`。
- `/api/version` 新增 `buildSource` 與 `build`：version、channel、revision、dirty、builtAt、MCP protocol／SDK。
- Dashboard 總覽新增 Build 卡片，顯示版本、revision、建置時間、MCP protocol 與 channel badge。
- 新增 zh-TW／en i18n keys（188 keys）。

### 驗證

- 暫存 daemon 實測 `/api/version`：`buildSource: workspace`、revision `aeefebe`、MCP `2025-11-25`。
- daemon test 驗證 `/api/version` build 欄位與 dashboard HTML／app 的 Build 區塊。
- i18n 188 keys、daemon 18 tests 通過。

---

## 2026.12.01 23:56 新增 `memorykit inspect` 診斷檢視器

**類型**: 可觀測性 · **檔案**: `packages/cli/src/inspect.mjs`、`packages/cli/test/inspect.test.mjs`

### 功能

- 本機唯讀 HTTP viewer，開啟 report 目錄或原始 `daemon.jsonl`／`host.jsonl`。
- report 模式讀 manifest／info／status／doctor／spool／config，並驗證每個檔案的 SHA-256。
- 日誌可依 level／source／code／component／scope、時間、全文搜尋與 context 檢視。
- 預設 `127.0.0.1:19324`；`--port 0` 隨機、`--no-browser` 不開瀏覽器。
- 不需要 daemon 或 DB；不寫入、不上傳。
- report 頁可展開 info／status／doctor／spool／去識別化 config。

### 驗證

- viewer test 讀 report summary、hash 驗證、error log 篩選與 context。
- 可讀單一 JSONL；不存在的路徑會拒絕。
- CLI 測試總數 36。

---

## 2026.12.01 23:53 `report` 納入常規運行日誌與 logs 摘要

**類型**: 可觀測性 · **檔案**: `packages/cli/src/report.mjs`、`Docs/logging.md`

### 問題 - report 只有最近 warn／error／fatal

只收錯誤會失去「錯誤發生前正常運行長什麼樣」的基線；`daemon.start`、`plugin.injected`、正常的 queue／spool 變化都不會被帶走。

### 修改

- `logs.jsonl` 改為全層級（info／debug 也保留），daemon 與 host 都帶 `source`。
- 預設上限 1000 筆、2 MB；可用 `--log-limit` 覆寫。
- 新增 `logs.summary.json`：時間範圍、total／included／truncated、levels、components、codes、sources。
- manifest 加入 `files.logsSummary` 的 SHA-256。

### 驗證

- report test 先寫入一筆 host info log，確認 `logs.jsonl` 保留 info。
- 確認 `logs.summary.json` 的 total 與 levels 統計。
- CLI 測試 34 通過。

---

## 2026.12.01 23:45 `report` 診斷包納入 `info`

**類型**: 可觀測性 · **檔案**: `packages/cli/src/report.mjs`、`Docs/logging.md`

### 修改

- `memorykit report` 新增 `info.json`，內容為 `memorykit info`（version／channel／revision／dirty／builtAt／protocol／runtime）。
- `manifest.json` 加入 `build` 摘要，並對 `info.json` 計算 SHA-256。
- 診斷包現在能直接看出「這份 report 是哪個 commit、哪個 protocol 版本的程式產生」。

### 驗證

- CLI report test 驗證 `info.json` 存在、manifest 有 `files.info.sha256`、manifest 有 `build.revision`。
- CLI 測試 34 通過。

---

## 2026.12.01 23:40 新增 `memorykit info`：建置來源與協定版本

**類型**: 可觀測性 · **檔案**: `packages/cli/src/info.mjs`、`scripts/write-build-info.mjs`、`scripts/check-cli.mjs`

### 問題 - CLI 只說 0.1.0，無法分辨是哪個 commit 建出來的

global tarball 沒有 `.git`，單看版本號無法分辨 build 來源、是否 dirty，也看不到 status API／schema／MCP protocol 的版本。

### 修改

- `npm run build:cli` 額外產生 `dist/build-info.json`：version、channel、git revision、dirty、builtAt、MCP protocol／SDK version。
- 新增 `memorykit info` 與 `--json`：不建立 DB、不啟動 daemon。
- 顯示 source（source／bundle）、entry path、node／platform／arch、status API 1、schema 8、MCP protocol、DB schema 與 config path。
- `check:cli` 驗證 build-info 存在、version 與 package.json 一致、revision／builtAt／channel 不為空。

### 驗證

- `node packages/cli/dist/index.mjs info` 顯示 revision `5deed3f`、schema 8、MCP `2025-11-25`。
- `info --db <不存在的路徑>` 不會建立 DB。
- CLI 測試新增 info 的 JSON／文字輸出與「不建立 DB」斷言。

---

## 2026.12.01 20:51 主題式 digest v1（唯讀）

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/cli/src/index.mjs`、`packages/mcp/src/index.mjs`

### 修改

- 新增 `buildProjectDigest`：事實依 `subject` 前綴分組，episode 用標題／摘要關鍵字對應主題。
- 輸出 `themes`、`unthemedEpisodes`、每個主題的 facts／episodes／references／same-key 觀察。
- 主題加上 deterministic `summary` 與 `episodeGroups`：重複標題會收斂成 count／first／last，不生成未引用句子。
- `maxThemes` 超過時合併為 `other`。
- 新增 CLI `memorykit digest --days 90 --max-themes 10` 與 MCP `memory_digest`。
- 全程唯讀，不寫入 fact／episode，也不放進預設 resume。

### 驗證

- core：前綴分組、episode 對應、unthemed、maxThemes、same-key、deterministic 與不寫入。
- CLI：`digest --json` 與 `--max-themes` 文字輸出。
- MCP：`memory_digest` 回傳 themes／unthemedEpisodes。
- 完整套件：core 42 / cli 33 / daemon 18 / mcp 10 / plugin 4；i18n 183 keys。

---

## 2026.12.01 20:49 CLI 改為自包含 bundle 與全域 tarball 安裝

**類型**: 可靠性 · **檔案**: `packages/cli/package.json`、`scripts/check-cli.mjs`、`package.json`

### 問題 - 只 bundle 了 OpenCode plugin，global `memorykit` 仍是 npm link source

`npm link` 建立的 global shim 仍指向：

```text
C:\Users\agp05\AppData\Roaming\npm\node_modules\@memorykit\cli
→ H:\MemoryKit\packages\cli
```

因此 SSH 或不同 session 只要看不到 `H:` 或 workspace，`memorykit` 仍會 module not found。

### 修改

- CLI 用 esbuild 產出 `dist/index.mjs` 與 `dist/cli.mjs`，core／daemon 已 bundle。
- `bin.memorykit` 改指向 `dist/index.mjs`；`files` 只包含 `dist`。
- 新增 `npm run build:cli`、`npm run check:cli`；`npm test` 會先 build 再檢查。
- 用 `npm pack --workspace @memorykit/cli` + `npm install -g <tarball>` 取代 npm link，global 安裝只依賴 C: 與 Node。

### 驗證

- `node packages/cli/dist/index.mjs status` 可讀到 schema 8。
- bundle 內沒有 runtime `@memorykit/core`／`@memorykit/daemon` import。
- 全域 tarball 安裝後，從 `C:\Windows\System32` 執行 `memorykit status` 成功。
- bundled CLI 的 `service start` 能啟動 `dist/cli.mjs`，不依賴 H: source。

---

## 2026.12.01 20:26 OpenCode plugin 改為自包含 bundle

**類型**: 可靠性 · **檔案**: `packages/opencode-plugin/`、`packages/cli/src/doctor.mjs`、`scripts/check-plugin.mjs`

### 問題 - OpenCode 熱重載 plugin 時保留舊 core module cache

實際 log：

```text
ref=err_63fdabf0
failed to load plugin target=H:/MemoryKit/packages/opencode-plugin
SyntaxError: Export named 'resolveDbPath' not found in module
'H:\MemoryKit\packages\core\src\index.mjs'.
```

plugin 原始碼直接 import workspace `@memorykit/core`；core 新增 export 後，OpenCode 只重載
plugin，沒有清掉 core module cache，因此持續失敗，直到 server 重新啟動。

### 修改

- plugin 新增 esbuild build，產出 `dist/index.js`，將 core 一併 bundle。
- `package.json` 的 `exports` 改指向 `dist/index.js`；runtime 不再 import `@memorykit/core`。
- 新增 `npm run build:plugin`、`npm run check:plugin`。
- `npm test` 先 build plugin，再檢查 bundle 與 workspace 測試。
- `memorykit doctor` 新增 `opencode.plugin.entry`／`opencode.plugin.bundle`：entry 存在、
  自包含、dist 不舊於 source。

### 驗證

- `opencode run --standalone` log：
  `entrypoint=file:///H:/MemoryKit/packages/opencode-plugin/dist/index.js`
  且 `[memorykit] injected scope=project:memorykit`。
- `memorykit doctor`：plugin entry／bundle ok。
- 完整套件：core 40 / cli 32 / daemon 18 / mcp 10 / plugin 4；i18n 183 keys。

---

## 2026.12.01 20:12 MCP 讀取一致性：includePending 與 minCommitSeq

**類型**: 一致性 · **檔案**: `packages/daemon/src/queue.mjs`、`packages/daemon/src/server.mjs`、`packages/mcp/src/index.mjs`

### 問題 - daemon 有 commit seq，但讀取沒有 barrier；queued 寫入只能看 tasks

### 修改

- `WriteQueue.waitForCommitSeq(target, timeoutMs)`：等到指定 commit seq，逾時回 `stale: true`。
- `WriteQueue.pendingFactWrites(scope)`：投影 queued／writing 的 `fact.write`／`fact.supersede`。
- daemon read `recall` 支援 `includePending`、`minCommitSeq`；回傳 `{facts, pending, barrier, commit}`。
- pending fact 帶 `pending: true`、`state`、`opId`、`submitSeq`；不會寫入 DB。
- MCP `memory_recall` 新增兩個 optional 參數；未使用時仍直接讀 DB，不改變原本行為。
- 使用時必須走 daemon；daemon 關閉時回 `DAEMON_UNAVAILABLE`，不默默 direct。

### 驗證

- daemon：queue 暫停時 pending fact 可見；commit 後 `minCommitSeq` barrier 成功；timeout 回 stale。
- MCP：`includePending` 讀到 queued fact；`minCommitSeq` 等 commit 後取得 committed fact。
- 完整套件：core 40 / cli 32 / daemon 18 / mcp 10 / plugin 3；i18n 183 keys。

---

## 2026.12.01 20:04 Episode 生命週期與時間窗修正

**類型**: 正確性 · **檔案**: `packages/core/src/core.mjs`、`packages/mcp/src/index.mjs`、`packages/cli/src/index.mjs`

### 問題 - episode 的 provenance 正確，但時間窗可能不覆蓋來源 events

實際案例：

```text
d35 episode 時間窗：2026-12-01 02:43 → 02:55
連結 events：2026-11-28 07:50 → 2026-12-01 02:55
```

`memory_session_end` 在 session 中途呼叫時，原本用呼叫時間當 startedAt／endedAt；
後續 `turn.summary` 只補 `episode_events`，不會擴張 episode 窗口。結果 `asOf`、journal
排序與 rollup 都可能錯。

### 修改

- `createEpisode` 未提供時間時，由已連結 events 或 session events 推導最早／最晚時間。
- 即使有明確時間，也只會擴張到覆蓋所有來源 events，不會讓窗口小於事件範圍。
- `appendEvent` 遇到同 session 已有 episode 時，除補 provenance 外同步擴張窗口。
- `linkEpisodeEvents` 補連結時同步擴張窗口。
- `memory_session_end` 不再自行用呼叫時間填 startedAt／endedAt，改由 core 推導。
- `auditMemory` 新增 `episodeWindowMismatches`。
- 新增 `memorykit episode repair-windows`：預設 dry-run，`--apply` 才寫入；只擴張、不縮小。
- `repair-windows` 經 daemon op `episode.repair_windows` 寫入，保持單寫入者。

### 驗證

- core 40 / cli 32 / daemon 16 / mcp 9 / plugin 3；晚到事件、往前事件、時間窗推導與 audit 都有測試。
- 真實 DB dry-run 找到 2 筆：`d35` 與 `OpenCode session A` 的毫秒差。
- `--apply` 後 audit 的 `episodeWindowMismatches` 為空；`d35` 窗口修正為
  2026-11-28T07:50:11.996Z → 2026-12-01T02:55:48.461Z。

---

## 2026.12.01 19:18 MCP 工具補齊 annotations hints

**類型**: 相容性 · **檔案**: `packages/mcp/src/index.mjs`、`packages/mcp/test/mcp.test.mjs`

### 問題 - 16 個 MCP 工具在 `tools/list` 沒有任何 annotations，OpenAI 目錄會拒絕

### 修改

- 新增 `READ_ONLY_ANNOTATIONS`、`WRITE_ANNOTATIONS`、`IDEMPOTENT_WRITE_ANNOTATIONS`。
- 11 個唯讀工具標為 `readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`、`openWorldHint: false`。
- `memory_observe`／`memory_fact_write`／`memory_fact_supersede`／`memory_session_end` 標為寫入、非破壞、非冪等、封閉世界。
- `memory_link` 因 unique 約束與 `INSERT OR IGNORE` 標為冪等寫入。
- 新增 `tools/list` 測試：16 個工具、四個值都必須是 boolean，且唯讀集合固定。

### 驗證

- `npm --workspace @memorykit/mcp test`：9 passed。
- 完整套件：core 39 / cli 31 / daemon 16 / mcp 9 / plugin 3；i18n 183 keys。

---

## 2026.12.01 16:27 Dashboard 設定頁與 live rebind

**類型**: 功能 · **檔案**: `packages/daemon/src/http-status.mjs`、`packages/daemon/src/server.mjs`、`packages/daemon/src/dashboard/`

### 問題 - 開 LAN、改 port、localTrust 只能回 CLI，且修改要重啟

### 修改

- 新增 `GET /api/settings`、`POST /api/settings`；只允許 localhost admin。
- 本機 dashboard 新增「設定」頁：host、LAN、port、localTrust、trustProxy；DB 路徑唯讀。
- host／port 變更會先關閉舊 listener，再綁定新位址；綁定失敗自動回滾舊 listener，錯誤寫入 `getSettings().error`。
- 成功後才寫入 `~/.memorykit/config.json`；localTrust／trustProxy 只改記憶體與設定檔，不中斷連線。
- 關閉 localTrust 前必須至少有一台未撤銷 device；否則拒絕，避免把本機鎖在外面。
- UI 在 rebind 後導向新網址；若失敗，舊網址仍可用並顯示錯誤。

### 驗證

- daemon 測試：本機 admin 讀寫 settings、寫入 config；關閉 localTrust 無 device 時拒絕；port live rebind 並寫入新 port。
- 實機：19345 → 19346 rebind 成功，config 更新；佔用 19347 後 rebind 失敗，自動回滾 19346，config 保持舊值，`error` 顯示 `listen EACCES`。
- Playwright：設定頁顯示 DB 路徑、host、port、兩個 checkbox；勾選 trustProxy 後儲存，API 與 `config.json` 都更新，console errors 0。
- 完整套件：core 39 / cli 31 / daemon 16 / mcp 8 / plugin 3；i18n 183 keys。

---

## 2026.12.01 16:18 使用者設定檔：DB 與 dashboard 預設值

**類型**: 功能 · **檔案**: `packages/core/src/config.mjs`、`packages/cli/src/index.mjs`、`packages/daemon/src/cli.mjs`

### 問題 - 每次 CLI 都要重複 `--db`；db/dashboard 設定沒有共同來源

### 修改

- 新增 `~/.memorykit/config.json`（可用 `MEMORYKIT_CONFIG` 覆寫）。
- DB 解析：`--db` → `MEMORYKIT_DB` → `config.db` → `~/.memorykit/memory.db`。
- Dashboard 解析：CLI → 環境變數 → `config.dashboard` → 預設值。
- CLI：`config show`、`config set db`、`config set dashboard.host|port|localTrust|trustProxy`。
- MCP、OpenCode plugin、CLI、daemon 共用同一個 resolver。
- 設定檔只存本機環境資訊，不進 git。

### 驗證

- core config resolver：檔案不存在、db/dashboard 讀寫、CLI／env 覆寫。
- cli：`config set/show` 使用 `MEMORYKIT_CONFIG`，不必帶 `--db`。
- 完整套件：core 39 / cli 31 / daemon 14 / mcp 8 / plugin 3；i18n 168 keys。

---

## 2026.12.01 16:05 changelogkit 文件分組

**類型**: 文件 · **檔案**: `.changelog.toml`

### 問題 - Documents 頁 14 份文件全部落在 `[other] 其他`，沒有分類

### 修改

- 新增 `[tool.changelog.docs]` 與四組：
  - `guide` 使用與接入（README、hosts、dashboard-lan）
  - `design` 架構與設計（architecture、consistency、daemon、status-api）
  - `ops` 維運與診斷（ci、logging）
  - `dev` 開發與 API（AGENTS、TODO、ChangeHistory、api、i18n）
- 根目錄文件用 `[[tool.changelog.docs.entries]]` 指定 group，避免 glob 重疊。
- `unlisted = "other"`；未設定 `auto`，保留工具預設值。

### 驗證

- `changelogkit docs --check`：14 份文件、4 個群組、exit 0、無設定問題。
- `changelogkit export _site`：exit 0；`_site/development/index.html` 產生 `doc-group-guide`／`design`／`ops`／`dev` 四個區塊。

---

## 2026.12.01 14:13 Devices 頁顯示最近認證活動

**類型**: 功能 · **檔案**: `packages/daemon/src/dashboard/`、`packages/daemon/src/http-status.mjs`

### 問題 - 稽核已有 DB 與 CLI，但 dashboard 看不到最近發生什麼

### 修改

- 新增本機 admin 端點 `GET /api/devices/audit?limit=20`。
- Devices 頁新增「最近認證活動」表：時間、動作、結果、裝置、IP。
- `refreshDevices()` 同時載入 devices 與 audit；產生配對碼／撤銷後會重新整理。
- 遠端 device 仍一律 403；不提供 audit 寫入端點。

### 驗證

- daemon：本機 admin 讀 audit 200，含 `pairing.created`／`pairing.succeeded`／`device.revoked`，且不含明文配對碼。
- Playwright：devices 頁出現「最近認證活動」與空狀態，console errors 0。
- 完整套件：core 38 / cli 30 / daemon 14 / mcp 8 / plugin 3；i18n 168 keys。

---

## 2026.12.01 14:00 Dashboard 認證／device 稽核紀錄（schema v8）

**類型**: 功能 · **檔案**: `packages/core/src/schema.mjs`、`packages/core/src/core.mjs`、`packages/cli/src/dashboard.mjs`

### 問題 - 配對碼建立、配對失敗、裝置撤銷只存在操作日誌或完全沒記錄，事後無法從 DB 查

### 修改

- schema v8：`dashboard_auth_audit`，記錄 time、action、outcome、device_id、code_id、ip、user_agent、detail_json。
- 寫入時機：`pairing.created`、`pairing.failed`（no-active／invalid／locked）、`pairing.succeeded`、`device.revoked`、`devices.revoked_all`。
- 稽核寫入與對應的配對／撤銷在同一個 transaction；失敗也會留下紀錄。
- 不記錄配對碼明文、token、使用者輸入；User-Agent 截斷 200 字元。
- CLI：`memorykit dashboard audit --limit N`，經 daemon read op `dashboard.audit.list`。

### 驗證

- core：配對建立／失敗／成功／撤銷後 audit 有對應 action，且不含明文配對碼。
- cli：`dashboard audit --json` 可讀取。
- 完整套件：core 38 / cli 30 / daemon 14 / mcp 8 / plugin 3；i18n 161 keys。
- 真實 DB 已升到 schema 8；stats 新增 `dashboardAudit`，目前 0 筆。
- `memorykit dashboard audit --db ... --limit 5` 回空清單，路徑正常。

---

## 2026.12.01 13:49 Dashboard devices 管理頁與反向代理 TLS 說明

**類型**: 功能 · 文件 · **檔案**: `packages/daemon/src/dashboard/`、`Docs/dashboard-lan.md`

### 問題 - 配對與撤銷只能從 CLI；反向代理模式下 localhost 信任會讓代理請求免 token

### 修改

- 新增本機 admin HTTP endpoint：`GET /api/devices`、`POST /api/pairing-code`、`POST /api/devices/:id/revoke`、`POST /api/devices/revoke-all`；遠端 device 一律 403。
- Dashboard 新增「裝置」頁：列出 device、產生配對碼、單筆／全部撤銷；remote 顯示只允許本機管理。
- 新增 `Docs/dashboard-lan.md`：Caddy／Nginx 反向代理、SSE 設定、Tailscale，以及 `LOCAL_TRUST`／`TRUST_PROXY`。
- 新增 `MEMORYKIT_DASHBOARD_TRUST_PROXY=1`：信任 `X-Forwarded-Proto: https` 時加 `Secure` cookie。
- 反向代理模式必須設 `MEMORYKIT_DASHBOARD_LOCAL_TRUST=0`，否則代理請求會被當成本機 admin。

### 驗證

- daemon 測試：本機 admin 列 devices、產生配對碼、建立 device、撤銷；遠端 device 403；代理模式 Secure cookie。
- 完整套件：core 38 / cli 30 / daemon 14 / mcp 8 / plugin 3；i18n 161 keys。
- 實機：`/` 含 devices tab、`/api/devices` 回 200 空清單。

---

## 2026.12.01 13:38 LAN dashboard 與配對碼／per-device token

**類型**: 功能 · **檔案**: `packages/core/src/schema.mjs`、`packages/core/src/core.mjs`、`packages/daemon/src/http-status.mjs`、`packages/cli/src/dashboard.mjs`

### 問題 - dashboard 只能本機使用；要在手機／平板看必須開放 LAN，但沒有配對與可撤銷 token

### 修改

- schema v7：`dashboard_pairing_codes`、`dashboard_devices`。
- 配對碼固定 6 位、預設 TTL 10 分鐘、一次性；同一時間只有一個有效碼，失敗 5 次鎖住。
- Token 格式 `dev_<uuid>.<secret>`；DB 只存 SHA-256 hash，比對使用 constant time。
- `POST /api/pair` 驗證配對碼，設定 `HttpOnly; SameSite=Strict` cookie；遠端未配對時導向 `/pair`。
- localhost 預設免 token；`--no-local-trust`／`MEMORYKIT_DASHBOARD_LOCAL_TRUST=0` 可關閉。
- daemon `--lan`／`MEMORYKIT_DASHBOARD_HOST=0.0.0.0` 綁 LAN。
- CLI：`dashboard pair|devices|revoke|revoke-all`，全部經 daemon IPC。
- 撤銷時關閉該 device 的 SSE 連線；後續 request 立即 401。

### 驗證

- core：配對、token 驗證、重複使用、錯誤碼、撤銷後失效。
- daemon：遠端未配對 401、`/pair` 200、配對後 `/api/status` 200、撤銷後 401。
- 實機 LAN：`http://10.244.176.249:19341/pair` 200、`/api/status` 未配對 401、配對後 200、撤銷後 401；CLI devices 顯示 `lastIp`。
- 真實 DB 升至 schema 7：8 scopes / 33 events / 8 facts / 2 episodes。
- 測試：core 38、cli 30、daemon 13、mcp 8、plugin 3；i18n 138 keys。

### 邊界

- v1 沒有 HTTP admin endpoint；device 管理走 CLI／daemon IPC。
- 沒有自動 idle 到期；目前只有明確撤銷。
- 沒有內建 TLS；LAN 建議反向代理或 VPN。

---

## 2026.12.01 13:03 Pages build／deploy 分成兩個 job

**類型**: CI · **檔案**: `.github/workflows/pages.yml`

### 問題 - 即使 REST artifact 已可見，同一 job 內 `deploy-pages` 仍回 `Found 0 artifact(s)`

`deploy-pages@v5` 使用 Actions artifact 服務（Twirp）查詢，不是 `gh api` 的 REST endpoint；同一 job 內 upload 後立即查，REST 看到 artifact，Twirp 仍可能回 0。

### 修改

- 拆成 `build`（產生 `_site`＋upload artifact）與 `deploy`（只查 artifact＋deploy）兩個 job。
- `deploy` 以 `needs: build` 接續，job 邊界給 artifact 服務時間穩定。
- 保留 artifact 可見性等待步驟。

### 驗證

- YAML 解析成功；`check:actions` 2 workflow files OK。
- run 46580254821：build 17s、deploy 18s，全部成功。
- `https://twhomegh.github.io/MemoryKit/development/workflows.html` 顯示 12 actions · 0 EOL · 0 unknown，runtime 為 `node24`／`composite`。

---

## 2026.12.01 13:02 修正 Pages workflow health 全部 Unknown

**類型**: CI · **檔案**: `.github/workflows/pages.yml`

### 問題 - `development/workflows.html` 顯示 12 actions · 0 EOL · 12 unknown

原因：Pages workflow 的 `changelogkit export` 沒有帶 `GITHUB_TOKEN`，changelogkit 無法查詢各 action 的 `action.yml` runtime。

### 修改

- `Build static site` step 加 `GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}`。
- 本機以 `gh auth token` 重建驗證：12 actions、0 EOL、0 unknown，runtime 顯示 `node24`／`composite`。
- `Docs/ci.md` 記錄 export token 需求。

### 驗證

- 本機 `_site/development/workflows.html` 顯示正常。
- push 後 run 46580073468 仍因同一 job 的 artifact 服務延遲失敗；已由後續 build／deploy 分 job 修正。

---

## 2026.12.01 12:53 Pages deploy 等 artifact 可見後才部署

**類型**: CI · **檔案**: `.github/workflows/pages.yml`

### 問題 - 第一次 Pages workflow：artifact 上傳成功，`deploy-pages` 卻查到 0 筆

`upload-pages-artifact` 已回報 `Artifact github-pages successfully finalized`，但同一秒 `deploy-pages` 查 artifact metadata 回 `Found 0 artifact(s)`。重跑同一個 run 後成功，屬於 GitHub artifact API 的短暫延遲／一致性問題。

### 修改

- Pages job 增加 `actions: read` 權限。
- 上傳 artifact 後新增 `Wait for Pages artifact`：用 `gh api .../artifacts?name=github-pages` 最多等 60 秒。
- 等不到才 fail，不把 0 筆當成正常狀態。

### 驗證

- 第一次 run 失敗後 `gh run rerun --failed` 成功。
- `https://twhomegh.github.io/MemoryKit/` 已可開啟；API 子站路徑存在。
- 新的等待步驟已通過 YAML 解析。

---

## 2026.12.01 12:50 新增 GitHub Pages deploy workflow

**類型**: CI · **檔案**: `.github/workflows/pages.yml`

### 問題 - `https://twhomegh.github.io/MemoryKit/` 回 404；repo 只有 CI workflow，沒有 Pages deploy

`gh api repos/TwhomeGH/MemoryKit/pages` 顯示 Pages 已啟用（`build_type: workflow`），但沒有部署紀錄。

### 修改

- 新增 `pages.yml`：push master／手動觸發。
- 產生 TypeDoc API → `changelogkit export _site` → 上傳 Pages artifact → deploy。
- 部署前檢查 `_site/index.html` 與 `_site/api-docs/memorykit/index.html`。
- `check:actions` 加入 `configure-pages` v6、`upload-pages-artifact` v5、`deploy-pages` v5。
- `_site/` 加入 `.gitignore`；README 加 Pages badge。

### 驗證

- 本機 `changelogkit export _site` 產出 index 與 API mount。
- `npm run check:actions`：2 workflow files OK。
- `gh api .../pages`：Pages 已啟用，來源為 GitHub Actions。
- push 後第一次 run 的 artifact 查詢失敗，重跑成功；後續已加等待步驟。

---

## 2026.12.01 12:37 service stop 等待 daemon process 真正退出

**類型**: 修正 · **檔案**: `packages/cli/src/service.mjs`、`packages/cli/test/cli.test.mjs`

### 問題 - Windows CI 的 CLI daemon 測試仍在 service stop 後 rm temp 目錄得到 EPERM

根因與 MCP 測試相同：service stop 原本只等到 endpoint 不再回應，daemon process 可能還持有 DB／WAL handle。

### 修改

- `service stop` 在 shutdown 前記錄 daemon pid。
- endpoint 關閉後再等 process 真正退出（最多 10 秒）。
- CLI 測試的 temp 目錄清理加上 bounded retry。

### 驗證

- `npm --workspace @memorykit/cli test`：29 pass。
- `codex hook`、`spool`、`logs`、`applied-ops` 等 daemon 測試都能正常清理。

---

## 2026.12.01 12:32 修正 Windows CI 的 daemon 測試清理 EPERM

**類型**: 測試 · **檔案**: `packages/mcp/test/mcp.test.mjs`、`Docs/daemon.md`

### 問題 - Windows Actions 上 `MCP daemon mode 會自動啟動 daemon` 與重連測試在 `rmSync` 收到 `EPERM`

根因：`daemonClient.shutdown()` 的 response 在 daemon 停止接受 request 後就送出，不代表 process 已退出；測試立刻刪 temp 目錄，Windows 仍持有 DB／endpoint handle。

### 修改

- 測試記錄 daemon pid，shutdown 後用 `waitForPidExit()` 等 process 消失。
- 測試清理改用 `rmSync` 的 `maxRetries`／`retryDelay`，作為 Windows handle 關閉的 bounded 容錯。
- `Docs/daemon.md` 明確記錄 shutdown ack 不等於 process exit。

### 驗證

- `npm --workspace @memorykit/mcp test`：8 pass。
- 其他 workspace 測試不受影響。

---

## 2026.12.01 12:29 CI Actions 升級到 Node 24 runtime

**類型**: CI · **檔案**: `.github/workflows/ci.yml`、`scripts/check-actions.mjs`

### 問題 - GitHub Actions 警告 checkout／setup-node／setup-python／upload-artifact 仍以 Node 20 為 runtime

### 修改

- `actions/checkout`、`actions/setup-node`、`actions/setup-python`、`actions/upload-artifact` 全部改為 v7。
- 以各 repo `v7` tag 的 `action.yml` 確認 `using: node24`。
- 新增 `scripts/check-actions.mjs`，已知 action major 低於 v7 就失敗。
- `check:actions` 納入 `npm test`。
- 新增 `Docs/ci.md`，記錄 jobs、action runtime 與檢查方式。

### 驗證

- `npm run check:actions`：`actions: OK`。
- `npm test`：i18n、actions、core 37／cli 29／daemon 12／mcp 8／plugin 3 全綠。
- YAML 以 PyYAML 解析成功。

---

## 2026.12.01 12:25 GitHub Actions CI

**類型**: CI · **檔案**: `.github/workflows/ci.yml`

### 問題 - 沒有 CI，測試與 API 產物只能在本機跑

### 修改

- 新增 `test` matrix：Ubuntu + Windows、Node 24、`npm test`。
- 新增 `docs` job：`npm run docs:api:check`。
- docs job 以 Python 3.11 安裝 changelogkit 0.15.1，執行 `changelogkit export` 並檢查 `api-docs/memorykit/index.html`。
- 上傳 `build/api` 為 artifact。
- README 加 CI badge；`Docs/api.md` 記錄 CI 流程。

### 邊界

- 尚未設定 GitHub Pages deploy workflow；目前只測試與保存 artifact。
- Windows matrix 尚未在本機之外實際跑過，第一次 push 後需看 Actions 結果。

---

## 2026.12.01 12:18 正式 TypeDoc API 參考與 changelogkit 掛載

**類型**: 文件 · **檔案**: `typedoc.json`、`.changelog.toml`

### 問題 - Spike 只包 core，尚未涵蓋 cli／daemon／mcp，也未接 changelogkit

### 修改

- TypeDoc entry points 擴為 core／cli／daemon／mcp。
- 輸出改為 `build/api`，不進 git。
- 新增 `docs:api`、`check:api`、`docs:api:check`。
- `check:api` 檢查 index、四個 module 頁面、`.changelog.toml` 的 API mount。
- `.changelog.toml` 加入 `[[tool.changelog.api]]`：`html = "build/api"`、`mount = "memorykit"`、`embed = true`。

### 驗證

- `npm run docs:api:check`：HTML 產生成功，`API docs: OK`。
- 產物約 71 files／1.2 MB。
- `changelogkit export` 後確認 `api-docs/memorykit/index.html` 存在。
- `changelogkit info --json` 可解析 repo/config；capabilities 顯示 `api.docs`。

### 邊界

- 尚未加入 CI；目前是本機指令。
- TypeDoc dev dependency 的 `minimatch` 仍有 moderate audit 警告，不在 runtime path。
- 產物不 commit；changelogkit `embed = true` 在靜態 export 時複製。

---

## 2026.12.01 12:01 API 文件 spike：TypeDoc 通過

**類型**: 工具 · **檔案**: `typedoc.json`、`typedoc.tsconfig.json`

### 問題 - 沒有 API HTML；需先確認 `.mjs` + JSDoc 的產生器

### 修改

- 加入 TypeDoc dev dependency 與 `docs:api:spike`。
- `typedoc.tsconfig.json` 以 `allowJs` 納入 core `.mjs`。
- Spike 只包 `@memorykit/core`，輸出 `Docs/api-spike`（不進 git）。
- 實測 JSDoc CLI 對 `.mjs` 回 `There are no input files to process`；TypeDoc 可正確產生 `MemoryStore`／`recall`／`renderResume` 等頁面。
- 決策：正式 API 文件使用 TypeDoc；JSDoc CLI 不列為第一選擇。

### 邊界

- 這只是 spike，尚未涵蓋 cli／daemon／mcp entry points。
- 尚未接 changelogkit API 子站或加入正式產生測試。
- `Migration` 出現在 MIGRATIONS 但不在 entry point，TypeDoc 給出 1 個 warning；正式設定再處理。

---

## 2026.12.01 11:27 Dashboard 內容瀏覽

**類型**: 功能 · **檔案**: `packages/daemon/src/`

### 問題 - Dashboard 只看得到 counts，看不到 facts／episodes／event payload

### 修改

- 新增唯讀 `GET /api/memory?scope=...&type=facts|episodes|events&limit=...`。
- facts 包含 superseded 版本；episodes 包含時間範圍與來源 event ids；events 只回 `payloadPreview`（最多 600 字元）。
- Scopes 表的 scope 改為可點按鈕，開啟 detail panel；Facts／Episodes／Events 三個頁籤。
- 點擊 scope 會自動捲到 detail panel；兩個 scope 表同步標示目前選取。
- detail panel 支援目前列表搜尋、過濾後筆數、pretty JSON 與 superseded 標示。
- 內容列表改為 cursor pagination：`limit=50`＋`nextCursor`／「載入更多」；排序以時間加 id，避免新寫入造成 offset 位移。
- 新增 `GET /api/memory/item` 與詳情頁：fact 顯示完整值、來源事件、取代鏈；episode 顯示完整摘要與來源事件；event 顯示完整 payload。
- 只讀、分頁上限 100、不新增任何寫入路徑。
- scope 名稱保留 canonical 小寫，不受 panel heading 的 uppercase 影響。

### 驗證

- daemon HTTP 測試檢查 facts 內容與非法 type 的 400。
- 實機 headless Edge：點 `project:openbuildnet` 後顯示 1 筆 episode、摘要與 13 個來源事件。

---

## 2026.12.01 11:20 Episode merge 維護指令

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/cli/src/index.mjs`

### 問題 - 舊流程留下多筆同 session 的未綁定 episode，沒有安全合併方式

### 修改

- 新增 `store.mergeEpisodes()`：合併同 scope episodes，支援 dry-run 與 transaction apply。
- 合併時：摘要去重串接、時間範圍取 min/max、事件連結 union、explicit links 改指向 target、刪除來源 episode。
- 拒絕跨 scope、跨 session 或會撞 session unique index 的合併。
- CLI：`memorykit episode merge --into <id> --from <ids> [--dry-run|--apply]`。
- `--apply` 先建立並驗證 archive，再執行合併；有 daemon 時透過 `episode.merge` 佇列，不直接搶 SQLite 寫入。
- episode id 支援唯一前綴；`--from` 接受逗號或空白分隔。

### 驗證

- core：dry-run 不改資料；apply 後來源 episode 移除、來源 event 保留在 target。
- 實機：`memorykit episode merge --into d35 --from a292,c449 --dry-run` 成功列出合併摘要與時間範圍。

---

## 2026.12.01 11:00 Episode provenance 自動連結

**類型**: 修正 · **檔案**: `packages/core/src/core.mjs`

### 問題 - `memory_session_end` 有寫 episode，但沒有 `episode_events`

### 修改

- `createEpisode` 在 `sessionId` 有值且 `eventIds` 為空時，自動連結該 session 的所有 events。
- `appendEvent` 在 session 已有 episode 時，後續事件自動補上 `episode_events`（additive，不改 episode 內容）。
- 新增 `linkEpisodeEvents` 與 daemon op `episode.link_events`，可補舊 episode 的 provenance。
- `memory_session_end` 對既有 episode 會先補連結，而不是直接回傳。
- `memory_session_end` 沒有 `sessionId`／`eventIds` 時，會綁到目前 scope 最新的 session；若該 session 已有 episode，回 `ConflictError`。
- 只有明確 `manual: true` 才允許建立未綁定 session 的手動 episode。
- 兩個 host 的全域 instruction 改名：consolidate 回 `sessionId: null` 時不要直接寫 session_end。

### 邊界

- 只處理有 `session_id` 的 episode；`session_id = null` 的手動 episode 仍無 session 可回查。
- 不修改 episode 標題、摘要或時間；只新增關聯。
- 不解決「session 中途呼叫 session_end」造成的內容截斷，那是下一個語義問題。

### 驗證

- core：建立 session episode 時自動帶入 events；後續事件會補連結。
- MCP：`memory_session_end` 只傳 sessionId 時，回傳的 eventIds 與 consolidate draft 一致。
- MCP：重複呼叫不帶 sessionId 會回 conflict；新的 session 會自動綁定。

---

## 2026.11.30 10:15 Dashboard DB 路徑預設收起

**類型**: UX · **檔案**: `packages/daemon/src/dashboard/`

### 問題 - DB 完整路徑會出現在截圖與螢幕分享中

### 修改

- Database 卡預設只顯示 `memory.db` 與大小。
- 點「顯示路徑」才展開 `H:\MemoryKit\data\memory.db`；再點一次收起。
- 新增「複製」按鈕，複製完整路徑；失敗時顯示「複製失敗」。
- `aria-expanded`／`aria-controls` 同步展開狀態。
- 這是截圖層級的收斂，不是安全邊界；`/api/status` 仍回傳完整 path。

### 驗證

- 實機 headless Edge：預設 `hidden=true`、label `memory.db`；點擊後 `hidden=false`，路徑完整顯示且不溢出卡片。
- daemon 測試檢查 dashboard 含 `db-path-toggle`／`db-path-full`。

---

## 2026.11.30 10:06 i18n baseline 與翻譯檢查

**類型**: 功能 · **檔案**: `packages/core/src/i18n/`、`scripts/check-i18n.mjs`

### 問題 - 只有中文硬編碼，新增語言會變成兩份 catalog

### 修改

- 新增 core i18n catalog：`zh-TW`（canonical／fallback）與 `en`。
- 分成 `common.*`、`dashboard.*`、`cli.*`、`error.*` namespace；CLI 與 dashboard 共用一份 catalog。
- dashboard 新增語言切換（自動／zh-TW／en）、`data-i18n` 靜態文字與 `t()` 動態文字。
- 時間格式改用目前 locale 的 `Intl.DateTimeFormat`。
- daemon 新增 `/assets/i18n/*` 靜態路由。
- 新增 `npm run check:i18n`：檢查 key parity、空值、placeholder 與 dashboard 使用 key。
- `npm test` 會先跑 i18n 檢查。

### 不翻譯

- JSON、log、MCP description、resume 注入內容。
- scope ID、operation、狀態碼與錯誤碼。
- 使用者寫入的 fact／event。

### 驗證

- `npm run check:i18n`：2 locales、92 canonical keys、OK。
- dashboard `?lang=en` 實機截圖：英文標籤與時間格式正確。
- core 新增 i18n fallback／placeholder 測試。
- `npm test`：cli 29、core 35、daemon 12、mcp 8、plugin 3。

### 未完成

- CLI 人類輸出與 `--help` 尚未全面接入 `cli.*`。

---

## 2026.11.30 09:50 本機唯讀 Web console

**類型**: 功能 · **檔案**: `packages/daemon/src/dashboard/`

### 問題 - 只有 CLI／JSON API，沒有人類可掃視的狀態頁

### 修改

- daemon 在 `/` 提供靜態 dashboard；`/dashboard` 為同一頁。
- 資產由 `/assets/dashboard/*` 提供，無 build step。
- 四個頁籤：總覽、任務、事件、Scopes。
- 總覽顯示 daemon／DB／queue／commit／spool／logs／warnings。
- 任務頁消費 `/api/tasks`，包含 queue 與 spool。
- 事件頁消費 `/api/events` SSE，顯示 commit 並自動重連。
- DB path 佔整列並可換行；instance 縮短顯示，完整值在 tooltip。
- 手機版：卡片單列、tabs 可橫向滑動、表格轉為 label/value 卡片。
- 全部唯讀；只綁 loopback。

### 邊界

- 沒有 token／配對／LAN；LAN 仍列 TODO。
- 沒有前端框架與 build pipeline。
- 事件列表只保留最近 100 筆於瀏覽器記憶體。

### 驗證

- daemon 測試：`/`、`/assets/dashboard/app.js`、status／tasks／SSE。
- 實機：`http://127.0.0.1:19322/` 回 HTML，app.js 200。
- headless Edge：1440 與 390 寬度皆無水平溢出；手機表格為卡片式。
- `npm test`：core 33、cli 29、daemon 12、mcp 8、plugin 3。

---

## 2026.11.30 08:20 Daemon 唯讀 HTTP／SSE status API

**類型**: 功能 · **檔案**: `packages/daemon/src/http-status.mjs`

### 問題 - CLI 只能透過 daemon IPC 看狀態；Web 沒有共用的唯讀入口

### 修改

- daemon 預設在 `127.0.0.1:19322` 啟動 HTTP server。
- 實作 `GET /healthz`、`/api/version`、`/api/status`、`/api/tasks`、`/api/scopes`。
- `/api/events`（`/api/stream` alias）提供 SSE：`snapshot`、`event`（commit）、`task`、`heartbeat`。
- commit ring buffer 保留最近 1000 筆；`sinceSeq` 可補送，超出範圍送 `resync`。
- `status` snapshot 新增 `http` 欄位；`MEMORYKIT_HTTP=0` 可關閉，`MEMORYKIT_DASHBOARD_PORT` 可改 port。
- port 被佔用時 daemon 繼續運作，HTTP 關閉並記 `http.failed`。
- `service stop` 會等到 daemon 真正不再回應才回傳，避免測試與檔案清理競態。

### 邊界

- 只綁 loopback；沒有 token／配對／LAN。
- SSE 已送 commit `event` 與 `sinceSeq`；tasks 已併入 queue 與 spool（dead-letter 尚未）。
- HTTP 是唯讀視圖，不提供 mutation。

### 驗證

- daemon 測試：status／tasks／scopes／SSE snapshot／commit replay／spool task。
- 實機：`http://127.0.0.1:19322/api/status` 回 schema 6、daemon pid、`http.enabled: true`；`/api/tasks` 回 `{tasks: []}`。
- `npm test`：core 33、cli 29、daemon 12、mcp 8、plugin 3。

---

## 2026.11.30 04:38 Host 日誌集中

**類型**: 功能 · **檔案**: `packages/core/src/logging.mjs`、`packages/cli/src/logs.mjs`

### 問題 - Codex hook／OpenCode plugin 的錯誤只在 host stderr，daemon 之外沒有集中紀錄

### 修改

- 把 JSONL log writer 移到 core，daemon 與 host 共用同一套格式與輪替。
- 新增 `logs/host.jsonl`；component 為 `memorykit-codex-hook`、`memorykit-codex-session-start`、`memorykit-opencode-plugin`。
- Codex hook：`hook.paused`、`hook.ignored`、`hook.failed`。
- OpenCode plugin：`plugin.paused`、`plugin.empty`、`plugin.injected`、`plugin.failed`、`plugin.db_error`。
- `memorykit logs` 預設合併 daemon＋host；`--source daemon|host` 可切換。
- `doctor logs.errors` 與 `memorykit report` 都納入 host 日誌。

### 驗證

- CLI：paused hook 寫入 `hook.paused`；`logs --source host` 可讀。
- plugin：paused 寫入 `plugin.paused`。
- `npm test`：core 33、cli 29、daemon 11、mcp 8、plugin 3。

---

## 2026.11.30 04:28 applied_ops 保留策略

**類型**: 功能 · **檔案**: `packages/cli/src/applied-ops.mjs`

### 問題 - `applied_ops` 會隨每次寫入成長，沒有清理方式

### 修改

- core `pruneAppliedOps()`：預設 dry-run，回傳候選與 protected 數量。
- `memorykit applied-ops prune --before <iso>`，`--apply` 才刪除。
- spool 內尚未 replay 的 `opId` 一律保護，不會被刪。
- daemon 新增 `applied_ops.prune` write op，維持單一 writer。
- `stats()` 增加 `appliedOps`；`status` 人類輸出顯示。

### 邊界

- 清理不是自動排程；需手動執行。
- 沒有保護 daemon queue 內的 pending（cutoff 應遠大於 queue 壽命）。

### 驗證

- core：dry-run／protected／apply 後只剩一筆。
- cli：dry-run 不刪、`--apply` 刪除。
- `npm test`：core 33、cli 29、daemon 11、mcp 8、plugin 3。

---

## 2026.11.30 03:04 寫入冪等表（schema v6）

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/core/src/schema.mjs`

### 問題 - spool replay 若發生在 commit 成功但 spool 行尚未移除時，會重複寫入

### 修改

- schema v6 新增 `applied_ops`：`op_id` primary key、operation、scope、result_json。
- `appendEvent`／`writeFact`／`createEpisode`／`link` 可帶 `opId`，資料與冪等紀錄在同一個 transaction commit。
- daemon 接收 client 的 `opId`；spool entry 保留原 `opId`，replay 時沿用。
- MCP 每次邏輯寫入產生一個 `opId`，重試時沿用同一個。
- 重放同一個 `opId` 回傳原結果，不建立第二筆。

### 驗證

- core：同 opId 的 fact／event 重放只保留一筆。
- daemon：同 opId 重複送出只 commit 一次；spool replay 不重複。
- `npm test`：core 32、cli 28、daemon 11、mcp 8、plugin 3。

---

## 2026.11.30 02:52 `memorykit report` 診斷包

**類型**: 功能 · **檔案**: `packages/cli/src/report.mjs`

### 問題 - 發生異常時只能口頭描述，沒有可附上的本機診斷資料

### 修改

- `memorykit report --output <dir>` 產生：
  - `manifest.json`（含每個檔案 SHA-256）
  - `status.json`
  - `doctor.json`
  - `logs.jsonl`（最近 warn／error／fatal）
  - `spool.json`（不含 payload 的 entry 摘要）
  - `config.redacted.json`（白名單 `MEMORYKIT_*`）
- 不含 event／fact payload、transcript、token。
- 目標目錄已存在時需 `--force`。

### 驗證

- CLI 測試：檔案齊全、manifest hash、config 不含 secret pattern。
- 實機：真 DB 產生 6 個檔案，manifest 840 bytes、logs 空、spool 0。
- `npm test`：core 31、cli 28、daemon 9、mcp 8、plugin 3。

---

## 2026.11.30 02:47 Spool 上限與結構化操作日誌

**類型**: 功能 · **檔案**: `packages/daemon/src/log.mjs`、`packages/cli/src/logs.mjs`

### 問題 - spool 沒有上限；daemon 錯誤只存在記憶體或 stderr，脫離 host 後無法追

### 修改

- spool 全域上限 64 MB（`MEMORYKIT_SPOOL_LIMIT_MB`）；超過回 `SPOOL_FULL`，不寫入。
- `status.spool.limit` 顯示上限。
- daemon 寫入結構化 JSONL：`<db>/logs/daemon.jsonl`，10 MB × 5 檔輪替。
- 記錄 `daemon.start`／`daemon.stop`、`queue.full`、`spool.write`、`spool.replay`、`spool.full`、`write.failed`。
- CLI：`memorykit logs`、`--errors`、`--limit`、`--json`。
- `doctor` 新增 `logs.errors`（最近 24 小時）。
- 文件：`Docs/logging.md`，區分操作日誌、記憶 events、spool、dead-letter。

### 尚未

- `memorykit report` 錯誤回報包
- `opId` 冪等表

### 驗證

- daemon 測試：`SPOOL_FULL`、start／stop 日誌。
- CLI 測試：`memorykit logs --json`。
- `npm test`：core 31、cli 27、daemon 9、mcp 8、plugin 3。

---

## 2026.11.30 02:33 Daemon spool 與 CLI spool

**類型**: 功能 · **檔案**: `packages/daemon/src/spool.mjs`、`packages/cli/src/spool.mjs`

### 問題 - queue 滿時只能回 QUEUE_FULL，沒有 durable fallback

### 修改

- `acceptSpooled: true` 且 queue 滿時，寫入 `spool/<scope>/<session>.jsonl`，回應 `status: "spooled"`、`committed: false`。
- 預設仍 fail closed：沒有 `acceptSpooled` 就回 `QUEUE_FULL`。
- daemon 啟動與 queue 有空位時自動 replay；失敗進 `dead-letter.jsonl`。
- `status.spool` 顯示 bytes／files／deadLetters／oldestMs。
- CLI：`memorykit spool list`、`memorykit spool replay`。
- MCP：`MEMORYKIT_ACCEPT_SPOOLED=1` 才會接受 spooled 回應，預設關閉。

### 邊界

- 尚未有 spool 大小上限與 `SPOOL_FULL`。
- 尚未有 `opId` 冪等表：crash 在 commit 與移除 spool 行之間可能重複；要完全避免需後續 schema。

### 驗證

- daemon 測試：queue 滿 spool、自動 replay、啟動重放。
- `npm test`：core 31、cli 25、daemon 7、mcp 8、plugin 3。

---

## 2026.11.30 02:26 CLI status --watch 與 tail

**類型**: 功能 · **檔案**: `packages/cli/src/observe.mjs`、`packages/cli/src/tail.mjs`

### 問題 - 只能看單次 JSON status；沒有可持續觀察 queue／events 的 CLI 視圖

### 修改

- `memorykit status`：daemon 可用時直接用 live snapshot；不在時唯讀 SQLite 降級。
- `memorykit status --watch`：輪詢同一份 snapshot；`--interval`、`--count`、`--json`。
- 人類可讀格式：service／daemon／db／queue／writes／data／scope。
- `memorykit tail`：polling events，預設最近 10 筆；`--kind` 篩選。
- `memorykit tail --tasks`：同時顯示 daemon queued／writing。
- `tail` 初始只印 `--limit` 筆，較舊事件標記為已讀，不會在第二輪重印。

### 邊界

- `tail` 是 polling，不是 SSE；`--json` 輸出完整 event。
- daemon 不在時 `tail` 仍可讀已 commit events；`--tasks` 才需要 daemon。

### 驗證

- CLI 測試：status watch 單次 snapshot、tail JSON、初始 limit 不重印。
- 實機：`status --watch` 顯示 daemon pid 48576、queue 3/3；`tail --limit 2` 印出最近 events。
- `npm test`：core 31、cli 25、daemon 5、mcp 8、plugin 3。

---

## 2026.11.30 02:17 OpenCode 新 session 驗證與 provider 切換

**類型**: 驗證 · **檔案**: `C:\Users\agp05\.config\opencode\opencode.jsonc`（repo 外）

### 問題 - `opencode` provider 的 API key 回 `401 api_key_expired`

### 修改

- 未取得新 key；改用既有的 `deepseek` credential。
- OpenCode 全域 `model` 設為 `deepseek/deepseek-flash`。
- 這是 provider 切換，不是修復原 `opencode` key。

### 驗證

- `opencode run` 新 session 成功呼叫 `memory_status`：
  `degraded: false`、daemon pid 48576、queue committed 3、failed 0。
- 原 `opencode` provider 重新登入後，付費模型回 `402 insufficient balance`。
- `opencode-go` 是付費方案，不是 free；free model `opencode/big-pickle` 回 `429 free-limit`（約 5.36 小時後可重試）。
- 目前使用可用的 DeepSeek credential（`deepseek/deepseek-flash`）。

---

## 2026.11.30 02:15 Daemon client 自動重連

**類型**: 功能 · **檔案**: `packages/daemon/src/client.mjs`、`packages/mcp/src/index.mjs`

### 問題 - daemon 重啟後 MCP 持有已斷線 socket，必須重啟 host 才能恢復

### 修改

- `connectDaemon()` 新增 `isConnected()`，並在 request 記錄 `sent` 狀態。
- MCP 每次 request 前檢查 socket；斷線時丟棄舊 client 並重新 `ensureDaemon()`。
- `DAEMON_UNAVAILABLE` 且 `sent: false` 才自動重試一次；`sent: true` 不重試，避免重複寫入。
- `SERVICE_PAUSED` 仍 fail closed。

### 驗證

- 新測試：daemon shutdown 後，同一個 MCP client 重新寫入成功，daemon instanceId 改變。
- `npm test`：core 31、cli 23、daemon 5、mcp 8、plugin 3。

---

## 2026.11.30 02:10 Phase 1c 實機驗證（Codex／OpenCode）

**類型**: 驗證 · **檔案**: host 設定（repo 外）、`scripts/codex-*.cmd`

### 設定

- Codex `[mcp_servers.memorykit.env]` 加入 `MEMORYKIT_DAEMON=auto`。
- OpenCode memorykit MCP environment 加入 `MEMORYKIT_DAEMON=auto`。
- Codex hook wrapper 預設 `MEMORYKIT_DAEMON=auto`，hooks 也走同一個 daemon。

### 驗證

- OpenCode 現行 session：`memory_status` 回 `degraded: false`、daemon pid 48576、queue depth 0。
- `codex mcp get memorykit` 顯示 `MEMORYKIT_DAEMON` 已設定。
- `codex exec` 實際跑完一輪：SessionStart／Stop hooks 經 daemon 寫入；
  `queue.submitted: 3`、`committed: 3`、`failed: 0`，events 18 → 21。
- 兩個 MCP server 同時 auto-start 測試通過，共用同一個 daemon。
- `opencode run` 新 session 因 OpenCode API key 過期 (`401 api_key_expired`) 未完成；
  現行 session 與 MCP 已證實走 daemon。

### 尚未完成

- daemon client 自動重連
- OpenCode 新 session 實機驗證（待 API key）

---

## 2026.11.30 02:04 Auto-start 與 service 總開關

**類型**: 功能 · **檔案**: `packages/cli/src/service.mjs`、`packages/core/src/service.mjs`

### 問題 - daemon 需要手動啟動；需要一個入口能暫時停止整組寫入與注入

### 修改

- `ensureDaemon()`：連不上時啟動 detached daemon，逾時回 `DAEMON_UNAVAILABLE`。
- MCP `MEMORYKIT_DAEMON=auto` 預設自動啟動；`MEMORYKIT_DAEMON_AUTOSTART=0` 可關閉。
- `service.json` 暫停旗標；MCP write 回 `SERVICE_PAUSED`，hooks／plugin 跳過。
- `memorykit service start|stop|status|restart`：先暫停再排空 daemon；啟動成功後才清除暫停。
- `doctor` 新增 `service.state` 檢查。

### 邊界

- `service stop` 不是 process supervisor；host 啟動的 MCP 子程序不會被殺。

### 驗證

- CLI 測試：service start/stop/status、暫停時 hook 不寫 event。
- MCP 測試：自動啟動、暫停時 fail closed、daemon 不在時拒絕寫入。
- `npm test`：core 31、cli 22、daemon 5、mcp 6、plugin 3。

---

## 2026.11.30 01:57 MCP daemon proxy Phase 1b

**類型**: 功能 · **檔案**: `packages/mcp/src/index.mjs`、`packages/core/src/db.mjs`

### 問題 - daemon core 完成，但 Codex／OpenCode 仍直接寫 SQLite

### 修改

- 新增 `MemoryStore({ readOnly: true })` 與 `openDatabaseReadOnly()`；不跑 migration、不寫 WAL。
- MCP `MEMORYKIT_DAEMON=auto`：write 走 daemon；daemon 不在時 write 失敗，不默默 direct。
- MCP 讀取使用唯讀 SQLite；`memory_status`／`memory_pending` 走 daemon。
- 新增 `memory_pending` MCP tool。
- daemon `fact.supersede` 保留舊 fact 的 confidence／visibility。

### 驗證

- MCP 測試：daemon 模式寫入 commit、status 顯示 live queue、pending 空；daemon 不在時 write 回 `DAEMON_UNAVAILABLE`。
- `npm test`：core 31、cli 20、daemon 5、mcp 4、plugin 2。

### 尚未完成

- MCP 讀取尚未全部走 daemon；`includePending`／`minCommitSeq`。
- daemon auto-start／自動重連。

---

## 2026.11.30 01:50 Daemon core Phase 1a

**類型**: 功能 · **檔案**: `packages/daemon/`

### 問題 - 多個 host 直接寫 SQLite，沒有共享 queue 與 pending 可見性

### 修改

- 新增 `@memorykit/daemon`：Windows named pipe／Unix socket、JSON Lines。
- singleton：每個 DB 一個 daemon，第二個啟動回 `DAEMON_ALREADY_RUNNING`。
- 單一 writer queue：`submitSeq`／`commitSeq`、FIFO、`QUEUE_FULL`。
- pending overlay：`pending` 可看 queued／writing；預覽套用 secret redaction。
- 支援 `event.append`、`fact.write`、`fact.supersede`、`episode.create`、`link.create`。
- `status`、`pending`、`recall`、`fact.get` read ops。
- CLI：`memorykit-daemon start|stop|status|pending`。

### 驗證

- daemon 測試 5：queue 順序、pending、singleton、QUEUE_FULL、shutdown。
- 真實 CLI：兩個 process 共用同一個 daemon，`status` 回 `degraded: false` 與 queue／commit 欄位。
- `npm test`：core 30、cli 20、daemon 5、mcp 2、plugin 2。

---

## 2026.11.30 01:41 Daemon／IPC 契約

**類型**: 文件 · **檔案**: `Docs/daemon.md`

### 問題 - daemon 尚未定義 process model、IPC、queue、pending 與 MCP proxy，直接實作會出現第二套猜測

### 修改

- 定義每個 DB 一個 daemon、named pipe／Unix socket、JSON Lines 協定。
- 定義 request／response、`submitSeq`／`commitSeq`／`instanceId`、pending overlay。
- 明定 write ack 必須在 commit 後；queue 滿回 `QUEUE_FULL`，不丟棄。
- 定義 `MEMORYKIT_DAEMON=off|auto|endpoint`；Phase 1 預設 `off`，daemon 不可用時 write 不默默 direct。
- 定義 lifecycle、crash 行為、安全邊界與必要測試。
- 實作階段：daemon core → MCP proxy → 壓測 → spool → status API → CLI tail → Web。

---

## 2026.11.30 01:38 SQLite 寫入鎖策略

**類型**: 修正 · **檔案**: `packages/core/src/db.mjs`、`packages/core/src/core.mjs`、`packages/core/src/import.mjs`、`packages/core/src/migrate.mjs`

### 問題 - 多個 process 同時寫入時可能立刻拿到 `SQLITE_BUSY`；deferred transaction 還可能發生升級衝突

### 修改

- 所有寫入 transaction 改為 `BEGIN IMMEDIATE`：fact／episode／prune／import／migration。
- `openDatabase()` 設定 `PRAGMA busy_timeout = 5000`；可用 `busyTimeoutMs` 覆寫。
- 保留短 transaction；不在 write transaction 內做慢操作。
- `busy_timeout` 只提供有界等待，不假裝消除鎖。

### 驗證

- core 新增競爭測試：一個連線持有 `BEGIN IMMEDIATE`，另一個在 50ms timeout 後收到 locked，rollback 後重試成功。
- `npm test`：core 30、cli 20、mcp 2、plugin 2。

---

## 2026.11.30 01:36 Dashboard 預設 port 改為 19322

**類型**: 文件 · **檔案**: `Docs/status-api.md`

### 問題 - 8787 與常見工具（RStudio 等）衝突機率較高

### 修改

- 預設改為 `127.0.0.1:19322`。
- `MEMORYKIT_DASHBOARD_PORT`／`--port` 可覆寫。
- 預設不自動跳 port；`EADDRINUSE` 明確失敗並提示 `--port`。
- 可選 `--port-range`，但需同步防火牆；不建議當預設。
- Port 不視為安全邊界；LAN 仍需 token。

---

## 2026.11.30 01:33 Dashboard 配對碼與 per-device token 設計

**類型**: 文件 · **檔案**: `Docs/status-api.md`

### 問題 - 單一全域 token 無法單獨撤銷裝置，也不適合多台平板／手機

### 修改

- 定義配對流程：短效配對碼 → 建立 device → 簽發專屬 token。
- Token 只存 hash，格式 `<deviceId>.<secret>`；不接受 query token。
- 權限分 `dashboard:read`／`dashboard:admin`；平板只拿 read。
- 撤銷：單筆、revoke-all、關閉 SSE、soft revoke 保留稽核。
- 資料模型：`dashboard_devices`、`dashboard_pairing_codes`。
- 安全：localhost 預設信任、LAN 需 token、Host／Origin 檢查、HttpOnly cookie、LAN HTTP 風險說明。

### 下一步

- daemon 實作 pairing／device 表與 admin API
- CLI `memorykit dashboard devices`／`revoke`

---

## 2026.11.30 01:26 StatusSnapshot v1

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/cli/src/index.mjs`、`packages/mcp/src/index.mjs`

### 問題 - `status` 只有零散欄位，CLI／Web 沒有共用的 API 版本與 warnings

### 修改

- `statusSnapshot()`：`apiVersion: 1`、`generatedAt`、db（schema／archive）、stats、scopes、intents、warnings。
- `intents` 由 `work.started` 與 `work.finished` 推導；超過 24 小時或 lease 過期標 stale。
- CLI `status` 輸出完整 snapshot；daemon 未上線時 `degraded: true`，queue／spool／commit／writes 為 `null`。
- MCP `memory_status` 同樣回傳 snapshot 與 `projectScope`。

### 驗證

- 真實 DB：`apiVersion: 1`、schema 5、DB 126,976 bytes、warnings 只有 `DAEMON_UNAVAILABLE`。
- `npm test`：core 29、cli 20、mcp 2、plugin 2。

---

## 2026.11.30 01:23 Status API 契約

**類型**: 文件 · **檔案**: `Docs/status-api.md`

### 問題 - CLI 與 Web 若各自實作狀態查詢，會出現欄位與降級行為不一致

### 修改

- 定義 `StatusSnapshot`、`Task`、`ChangeEvent` 與 SSE event schema。
- 定義唯讀端點：`/api/status`、`/api/tasks`、`/api/scopes`、`/api/events`、`/api/stream`。
- CLI `status`／`status --watch`／`tail` 與 Web 共用同一份 snapshot 與 `apiVersion`。
- daemon 不可用時 CLI 可降級直接讀 SQLite，但標 `degraded: true`，queue／pending 顯示 unavailable。
- 安全預設：localhost、LAN 需 Bearer token、唯讀、預設不顯示 payload。

### 下一步

- 實作 daemon 內部 `StatusSnapshot` 產生器
- 再接 CLI 與 HTTP／SSE

---

## 2026.11.30 01:10 新增一致性契約

**類型**: 文件 · **檔案**: `Docs/consistency.md`

### 問題 - 多個 host／session 同時使用時，寫入 ack、讀取可見性與進行中工作沒有明確定義

### 修改

- 定義 C0–C6 保證層級：scope 隔離、durable ack、read-your-writes、monotonic reads、no dirty reads、freshness barrier、intent visibility。
- 明定 write ack 必須在 commit 之後；read 預設只保證最新 committed snapshot。
- 定義 `work.started`／`work.finished` intent 慣例；A 不能從「沒有資料」推論 B 沒在工作。
- 記錄目前限制：多查詢 derived view 不保證跨表 snapshot；尚無 seq／barrier。
- 未來 daemon 僅在量到持續競爭或需要 C5 時才做；cache 只能是最終 derived cache。

### 下一步

- `BEGIN IMMEDIATE`＋`busy_timeout`
- intent 慣例與 stale intent audit
- 需要 C5 時再引入 seq

---

## 2026.11.30 00:52 唯讀 audit

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/cli/src/index.mjs`、`packages/mcp/src/index.mjs`

### 問題 - 有跨 scope、domain/project 與 alias 後，需要一個不改資料的整體檢查入口

### 修改

- `auditMemory()`：回傳 scopes、aliases、跨 scope 同 key 事實、跨 scope links、沒有來源 events 的 episodes、尚未 consolidate 的 sessions、archived payload 數與 archive 狀態。
- CLI `memorykit audit`（`--json`）。
- MCP `memory_audit`。
- 只讀；不做 scope move、不改任何資料。

### 驗證

- 真實 DB：`rtmp.gop/idr_per_boundary` 在 `domain:rtmp` 與 `project:oryx` 各一筆；OpenBuildNet 6 turns、MemoryKit 1 turn 尚未 consolidate。
- `npm test`：core 28、cli 20、mcp 2、plugin 2。

---

## 2026.11.29 16:24 scope 小寫 canonical 與 alias

**類型**: 行為變更 · **檔案**: `packages/core/src/scope.mjs`、`packages/core/src/schema.mjs`、`packages/core/src/core.mjs`、`packages/cli/src/index.mjs`

### 問題 - 大小寫不同的 scope 會分裂成兩份記憶；舊名稱也沒有正式別名機制

### 修改

- `normalizeScopeId()`：trim + NFC + lowercase；`deriveProjectScope()`／`resolveScope()` 都回傳 canonical。
- schema v5：`scope_aliases(alias, scope_id, created_at)`。
- v5 migration 將既有 `scopes`、`events`、`facts`、`episodes` 的 scope ID 轉小寫；若正規化後碰撞則整批中止，不自動合併。
- 所有 core scope 入口（write／recall／journal／search／related 等）都先解析 alias。
- `scope-alias` CLI：新增／列出／移除；alias 與 target 都小寫，alias 不可與現有 scope 同名。
- 自動 link 的 `project:`／`domain:` 目標也 canonical 小寫。

### 驗證

- 真實 DB 升至 schema 5：5 scopes 全部小寫，facts 7／episodes 1／events 18 不變；`--scope project:MemoryKit` 可解析到 `project:memorykit`。
- 另寫入 `project:oryx` 的 double-IDR 觀測；`memory_related` 自動連到 `domain:rtmp` 的同 key 規範值，以及 `commit cb1280f7`、`docs/pushdiag.md`。
- 測試：core 27、cli 19、mcp 2、plugin 2。

---

## 2026.11.29 16:14 domain scope 支援與領域基礎事實

**類型**: 功能 · **資料** · **檔案**: `packages/core/src/core.mjs`

### 問題 - 跨專案共通知識（PTS/DTS、B-frame、GOP）沒有合適的歸屬；`domain:` 也無法自動關聯

### 修改

- `domain:` 納入精確引用與自動 link（scope 必須已存在）。
- `memory_related` 將 `domain` 視為 scope 類型。
- `listScopes()` 的 `lastActivityAt` 納入事實的 `recorded_at`；只有 facts 的 domain scope 不再顯示為無活動。
- 寫入 `domain:media`：PTS/DTS、B-frame、IDR、GOP 基礎事實。
- 寫入 `domain:rtmp`：keyframe 觸發來源、每個 GOP 邊界 1 顆 IDR。

### 驗證

- 真實 DB：5 scopes、7 facts；domain scopes 的 `lastActivityAt` 正確。
- `npm test`：core 24、cli 18、mcp 2、plugin 2。

---

## 2026.11.29 13:19 寫入時自動建立精確引用 link

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`

### 問題 - 關聯讀取有了，但新寫入的 fact／episode 仍要手動 link

### 修改

- `writeFact()` 與 `createEpisode()` 寫入時抽取精確引用並建立 `mentions` link：
  - commit hash
  - 檔案路徑（含副檔名）
  - 已存在的 `project:<scope>`
- URL 不自動寫入，避免把敏感查詢參數搬進 links。
- 未存在的 project scope 不自動連結，避免從文字猜出不存在的專案。
- 同一引用重複寫入時由 `INSERT OR IGNORE` 去重。
- 全域 instruction 補「有明確引用就直接寫進內容」。

### 驗證

- core 24：fact／episode 自動 link、URL 與未知 scope 不連結。
- cli 18、mcp 2、plugin 2。

---

## 2026.11.29 13:02 關聯讀取：memory_related 與 suggestedScopes

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/mcp/src/index.mjs`、`packages/cli/src/index.mjs`

### 問題 - `links` 只能寫不能讀；跨專案知識存在但沒有被感知，且不能依賴人工補 link

### 修改

- `getRelated()`：以 fact／episode／event 為起點，自動串起：
  - 明確 `links`
  - provenance（source event、`episode_events`、`facts.source_event_id`）
  - 相同 `subject`/`predicate`
  - 共用的精確引用（commit、檔案路徑、URL、`project:` scope）
- `memory_search` 在當前 scope 沒有結果時回 `suggestedScopes`（只列 scope 與筆數，不含內容）。
- MCP `memory_related`；CLI `related --type --id`。
- 全域 instruction 補「先看 suggestedScopes，再用 memory_related」。
- 全部精確比對，不做模糊比對。

### 驗證

- core 23：same-key、共用 commit/path、provenance、跨 scope suggestion。
- cli 18、mcp 2、plugin 2。

---

## 2026.11.29 12:47 schema v4：payload offload 與 prune

**類型**: 功能 · **檔案**: `packages/core/src/schema.mjs`、`packages/core/src/core.mjs`、`packages/core/src/import.mjs`、`packages/cli/src/prune.mjs`

### 問題 - events 會無限成長，但直接刪除會破壞 episode_events 與 facts 的 provenance

### 修改

- schema v4：`events.session_id`（從 payload 抽出）、`payload_archived_at`、`payload_archive_ref`、`payload_sha256`。
- `planPayloadPrune()`：預設只選已連結 episode 且 `recorded_at < before` 的 events；未 consolidate 的 payload 保留。
- CLI `prune`：預設 dry-run；`--apply` 先寫 `payloads.jsonl`＋manifest、驗證 hash 與筆數，再用 transaction 把 payload 換成 `{}`。
- `restore-payloads`：驗證 archive 後把 payload 寫回，清除 archive 欄位。
- `--before` 需至少 7 天前，`--force` 可覆寫；`--include-unconsolidated` 需明確指定。
- export/import 保留新欄位；舊版 export 會從 `payload_json` 補 `session_id`。

### 驗證

- 真實 DB 升至 schema 4；dry-run：15 candidates、1 eligible、14 protected（未 consolidate 保留）。
- `npm test`：core 22、cli 17、mcp 2、plugin 2。

---

## 2026.11.29 11:47 跨 session rollup

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/cli/src/index.mjs`、`packages/mcp/src/index.mjs`

### 問題 - resume 只帶 3 個近期 episode，沒有「這個專案最近在做什麼」的專案層級視圖

### 修改

- `buildProjectRollup()`：唯讀，回顧 N 天（預設 30），輸出目前事實＋期間內 episodes，有 `maxChars` 上限。
- CLI `rollup --days --limit --no-facts --json`。
- MCP `memory_rollup`。
- `resume --rollup-days <n>` 可選擇補上近期專案摘要；預設關閉，且不重複已顯示的 episodes。
- 全域 instruction 補「問專案近況用 memory_rollup」。

### 驗證

- 真實 DB 執行 `rollup --days 30 --time-zone Asia/Taipei`：1 個 episode、1 筆事實。
- `npm test`：core 21、cli 16、mcp 2、plugin 2。

---

## 2026.11.29 11:35 memorykit archive：可驗證快照與備份新鮮度

**類型**: 功能 · **檔案**: `packages/cli/src/archive.mjs`、`packages/core/src/core.mjs`、`packages/cli/src/doctor.mjs`

### 問題 - DB 是 append-only，events 無上限成長，但還沒有可驗證的冷儲存入口

### 修改

- CLI `archive --output <dir>`：建立 `memorykit-archive-<UTC>/`，含 `memory.json` 與 `manifest.json`（筆數、SHA-256、bytes、DB 路徑、schema）。
- 寫入後重讀驗證 hash 與每張表筆數；不刪任何資料。
- DB meta 記錄 `last_archive_at`／`last_archive_path`／`last_archive_sha256`。
- `doctor` 新增 `archive.age`：沒有備份或超過 30 天警告。
- 還原路徑沿用 `import <dir>/memory.json`（merge）。

### 驗證

- 真實 DB 首次備份：16,700 bytes，scopes 3／events 18／facts 1／episodes 1，hash `a160a804…`。
- `doctor`：`archive.age: 0.0 days ago`，17 ok、0 warn、0 fail。
- `npm test`：core 19、cli 15、mcp 2、plugin 2。

---

## 2026.11.29 11:27 memory_projects 與跨 scope search

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/mcp/src/index.mjs`、`packages/cli/src/doctor.mjs`

### 問題 - 跨專案時 agent 不知道有哪些 scope，也沒有有界的查詢入口

### 修改

- `listScopes()` 增加 `lastEventAt`、`lastEpisodeAt`、`lastEpisodeTitle`、`lastActivityAt`。
- MCP `memory_projects`：按最後活動排序，最多 20 筆。
- MCP `memory_search`：預設當前 scope；`allScopes` 或指定 `scopes` 才跨專案；結果標 scope，limit 最多 50。
- `doctor` 增加 DB 大小與 event 數（>500 MB 警告）。
- 全域 instruction 補「提到其他專案先用 memory_projects 再 search」。

### 驗證

- 真實 doctor：0.08 MB、18 events。
- `npm test`：core 18、cli 14、mcp 2、plugin 2。

---

## 2026.11.29 11:19 MCP memory_consolidate 與 sessionId 去重

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/mcp/src/index.mjs`

### 問題 - 模型不知道要整併哪個 session，也不知道 session_end 要用哪個 key 去重

### 修改

- 新增 `getLatestUnconsolidatedSession()`：最近有 `turn.summary` 但沒有 episode 的 session。
- MCP 新增 `memory_consolidate`：可省略 `sessionId`，回傳唯讀草稿。
- `memory_session_end` 接受 `sessionId`；已存在時回傳同一筆 episode（idempotent）。
- 全域 instruction 改為「先 consolidate，再用草稿的 `sessionId` 呼叫 session_end」。

### 驗證

- MCP 測試：`turn.summary` → consolidate → session_end（同 sessionId 重複呼叫回同一 id）。
- `npm test`：core 17、cli 14、mcp 2、plugin 2。

---

## 2026.11.29 11:04 Session consolidation：events → draft episode

**類型**: 功能 · **檔案**: `packages/core/src/schema.mjs`、`core.mjs`、`import.mjs`、`packages/cli`

### 問題 - Codex 的 events 是 write-only，journal 仍只能靠模型手寫

### 修改

- migration v3：`episodes.session_id`、`source`，同 scope／session 的 partial unique index。
- `buildSessionDraft()`：讀取單一 session 的 events、連續 turn 去重、截斷，回傳草稿；不寫 DB。
- `createEpisode()` 支援 `sessionId`／`source`；`getEpisodeBySession()` 供去重。
- CLI `consolidate --session <id>`：預設印草稿，`--write` 才建立 episode；重跑回 `alreadyConsolidated`。
- 同 scope 已有時間重疊的 episode 時，`--write` 拒絕，`--force` 才寫入，避免與模型手寫的 journal 重複。
- `renderJournal()` 對非 manual 的 episode 標示來源。
- export/import 保留新欄位。

### 驗證

- 真實 DB 升至 schema 3，資料筆數不變。
- 對既有 Codex session 產生草稿（3 events、1 turn）。
- `npm test`：core 17、cli 13、mcp 2、plugin 2。

---

## 2026.11.29 08:14 全域 instruction：跨專案的 session_end 約定

**類型**: 設定 · **檔案**: `~/.codex/AGENTS.md`、`~/.config/opencode/AGENTS.md`、`packages/cli/src/doctor.mjs`

### 問題 - 其他專案沒有 MemoryKit 的 AGENTS.md，模型不會主動寫 journal

### 修改

- Codex 與 OpenCode 的全域 AGENTS.md 加入 MemoryKit 不變量：
  - 有實質工作時呼叫 `memory_session_end`
  - 不寫秘密與 operational state
  - scope 由 repo root 推導，不硬編碼
- `doctor` 新增 `codex.instructions`／`opencode.instructions` 檢查。

### 驗證

- OpenCode 熱載入後，本 session 已收到全域 instruction。
- `doctor`：15 ok、0 warn、0 fail、2 info。
- `npm test`：core 16、cli 12、mcp 2、plugin 2。

---

## 2026.11.29 08:06 memorykit doctor（read-only）

**類型**: 功能 · **檔案**: `packages/cli/src/doctor.mjs`、`packages/cli/src/index.mjs`

### 問題 - 接線錯誤（固定 scope、DB 不一致、hook 缺失）只能靠人工翻設定

### 修改

- 新增 `memorykit doctor`：DB 存在／schema、scope 與筆數、resume 大小、Codex MCP／hooks／DB、OpenCode MCP／plugin／scope。
- `--json` 輸出；有 `fail` 時 exit code 1，`warn` 不影響。
- 唯讀：不建立 DB、不改 host 設定。
- 修正 hook 偵測：排除 runlog handler，只認 `codex-session-start`／`codex-hook`。

### 驗證

- 對真實環境執行：13 ok、0 warn、0 fail、2 info。
- 測試涵蓋健康設定、固定 scope、缺少 DB、runlog handler 共存。
- `npm test`：core 16、cli 12、mcp 2、plugin 2。

---

## 2026.11.29 07:55 跨專案 scope：移除硬編碼 MEMORYKIT_PROJECT

**類型**: 修正 · **檔案**: `~/.codex/config.toml`、`~/.config/opencode/opencode.jsonc`、`packages/mcp/test/mcp.test.mjs`

### 問題 - 全域 MCP env 固定 `project:MemoryKit`，其他 repo 的 MCP 讀寫會落到 MemoryKit scope

### 修改

- 兩個 host 的 memorykit MCP env 移除 `MEMORYKIT_PROJECT`，只留 `MEMORYKIT_DB`。
- scope 由 MCP server cwd 往上找 `.git` 推導；`MEMORYKIT_PROJECT` 只在需要固定共用 scope 時使用。
- 新增 MCP 測試：以臨時 repo 作為 server cwd，`memory_status` 必須回報 `project:<repo>`。
- 文件更新為「scope 自動推導」。

### 驗證

- OpenCode 在獨立 repo 啟動，`memory_status` 回報 `project:mk-scope-e2e`（修正前為 `project:MemoryKit`）。
- DB 已有 `project:OpenBuildNet` scope，顯示 Codex hook 已在其他專案運作。
- `npm test`：core 16、cli 10、mcp 2、plugin 2。
- Codex 端因額度上限尚未重跑；MCP server 以 cwd 推導已由測試覆蓋。

---

## 2026.11.28 13:40 匯出／匯入與備份還原

**類型**: 功能 · **檔案**: `packages/core/src/import.mjs`、`packages/cli`

### 問題 - 有 `exportJson()` 卻沒有匯入，做 migration 前沒有還原路徑

### 修改

- 新增 `MemoryStore.importJson()`：merge 語意、同 id 不覆寫、單一 transaction。
- 匯入順序處理 scopes parent 與 facts supersede 的第二階段更新；壞參照整批回滾。
- 拒絕 schema 版本比程式新的檔案。
- CLI 新增 `export --output`／`import <file>`。

### 驗證

- core round-trip：facts（含 supersede）、links、episodes、episodeEvents 完整保留。
- 重複匯入 `totalInserted = 0`。
- 對真實 DB 匯出再匯入，stats 一致（scopes 1／events 5／facts 1／episodes 1）。
- `npm test`：core 16、cli 10、mcp 1、plugin 2。

---

## 2026.11.28 13:35 Codex Stop／SessionEnd 事件擷取（方案 A）

**類型**: 功能 · **檔案**: `packages/cli/src/hooks.mjs`、`scripts/codex-hook.cmd`、`~/.codex/hooks.json`

### 問題 - SessionEnd 沒有摘要，直接寫 episode 會把不穩定的 transcript 解析結果存進日誌

### 修改

- `Stop` hook 擷取 `last_assistant_message`，寫成 `turn.summary` event（2000 字上限、常見憑證樣式遮蔽）。
- `SessionEnd` hook 寫 `session.end` event；`SessionStart` wrapper 同時寫 `session.start`。
- journal 仍由模型呼叫 `memory_session_end` 策展；events 供後續 consolidation。
- `MEMORYKIT_CAPTURE_TURNS=0` 可關閉訊息內容，只留長度與 turn metadata。
- CLI 新增內部命令 `codex-hook`／`codex-session-start`；hook 失敗一律 exit 0。

### 驗證

- 同一個 `codex exec` session 產生 `session.start`／`turn.summary`／`session.end` 三個 events，session id 一致。
- 單元測試涵蓋 secret 遮蔽、SessionEnd、SessionStart 同時輸出 resume。
- `npm test`：core 14、cli 9、mcp 1、plugin 2。

---

## 2026.11.28 13:28 Codex SessionStart hook 自動注入

**類型**: 功能 · **檔案**: `scripts/codex-session-start.cmd`、`~/.codex/hooks.json`、`packages/cli`

### 問題 - Codex 沒有自動接續，模型得先想起來呼叫 memory_recall

### 修改

- `SessionStart` hook 執行 CLI resume，stdout 作為 developer context（startup／resume／compact／fork）。
- 新增 `--best-effort`：DB 錯誤只寫 stderr、exit 0，不阻斷 session。
- 新增 `--omit-if-empty`：scope 沒資料時不注入，避免每個新專案都收到診斷噪音。
- 既有 runlog hook 保留；新 hook 需在 `/hooks` 信任。

### 驗證

- 手動以 stdin 執行 hook，輸出 resume。
- `codex exec --dangerously-bypass-hook-trust` 問 `opencode/bridge`，回答 `connected`，且無 tool call。
- `npm test`：core 14、cli 6、mcp 1、plugin 2。

---

## 2026.11.28 13:23 OpenCode plugin 自動注入 resume

**類型**: 功能 · **檔案**: `packages/opencode-plugin/`、`~/.config/opencode/opencode.jsonc`

### 問題 - MCP 工具可用，但 session 開始仍要靠模型主動呼叫

### 修改

- 新增 `@memorykit/opencode-plugin`：第一個 prompt 時把 `renderResume()` 寫入 `session.instructions.entry`。
- 同一 session 只注入一次；scope 由 `ctx.location` 的 repo root 解析。
- plugin 不依賴 `@opencode/plugin` SDK（2.4.2 的 `Plugin.define()` 是 identity helper），避免多裝 260 個套件。
- 全域 config 註冊 plugin，dbPath 指到 `H:\MemoryKit\data\memory.db`。

### 驗證

- plugin 單元測試：注入、同 session 去重、第二個 session 重建。
- 以 `opencode run` 在獨立 repo 測試，context 標記 `MK_PLUGIN_E2E_9F3A` 只存在 DB，模型正確回答。
- 以全域 config 在 MemoryKit 實測 `opencode/bridge`，模型回答 `connected` 且未使用工具。

---

## 2026.11.28 13:20 Scope 解析：repo root、worktree 與近似提示

**類型**: 功能 · **檔案**: `packages/core/src/scope.mjs`、`core.mjs`、`packages/cli`、`packages/mcp`

### 問題 - 各 host 各自用 cwd 名稱推導 scope，子目錄與 worktree 會長出不同記憶

### 修改

- 新增 `resolveScope()`：`--scope` → `MEMORYKIT_PROJECT` → repo root 名稱。
- 往上找 `.git`；worktree 由 `.git` 檔回推 main checkout，與主 repo 共用 scope。
- 不做模糊匹配；`renderResume()` 在空 scope 時列出 DB 內 scopes，並提示相近名稱（僅提示）。
- `status` 與 `memory_status` 增加 scopes 清單與實際解析的 scope。

### 驗證

- `npm test`：core 14、cli 4、mcp 1。
- 實跑 `status` 得到 `project:MemoryKit`；故意用 `project:memorykit` 執行 resume，輸出診斷與近似提示，未讀到任何事實。

---

## 2026.11.28 13:14 最小 CLI 與 resume context

**類型**: 功能 · **檔案**: `packages/core/src/core.mjs`、`packages/cli/`

### 問題 - host 要自動注入 context，卻只有 MCP 工具，沒有可直接執行的輸出

### 修改

- 新增 `MemoryStore.renderResume()`：目前事實 + 今天（或最近）工作，輸出長度受限。
- 新增 `@memorykit/cli`：`memorykit resume`／`memorykit status`，支援 scope、DB、時區與筆數。
- `resume` 可直接作為 Codex `SessionStart` 的 additionalContext 或 OpenCode plugin 的注入內容。

### 驗證

- `npm test`：core 12、cli 3、mcp 1，全數通過。
- 對 `H:\MemoryKit\data\memory.db` 實跑 `resume`，輸出目前 fact 與今天 episode。

---

## 2026.11.28 13:11 journal today/range 查詢與時區日界線

**類型**: 功能 · **檔案**: `packages/core/src/time.mjs`、`core.mjs`、`packages/mcp/src/index.mjs`

### 問題 - 日誌查詢只能傳 UTC 邊界，host 得自己算「今天」

### 修改

- 新增 `journalToday()`：以 host 時區或指定 IANA 時區切出當日 UTC 閉區間，支援 DST。
- 新增 `journalRange()`：明確的 from/to 查詢，回傳 episode 與視窗資訊。
- `renderJournal()` 支援 `timeZone`，日期標題不再固定用 UTC。
- MCP 新增 `memory_journal_today`，`memory_journal` 可指定 `timeZone`。

### 驗證

- `npm test`：core 12 passed、mcp 1 passed。
- 測試涵蓋 Asia/Taipei 跨日界與 America/New_York DST。

---

## 2026.11.28 13:07 Schema migration、錯誤分類與輸入驗證

**類型**: 功能 · **檔案**: `packages/core/src/`、`packages/mcp/src/index.mjs`

### 問題 - schema 版本只有標記、錯誤無法分類，supersede 也缺衝突檢查

### 修改 - Phase 1 收尾

- 新增 `schema_migrations` ledger 與 `migrate()`：全新 DB 依序套用、舊 DB 以 meta 版本為基線、版本比程式新時拒絕開啟。
- 新增 `MemoryKitError` 家族（`VALIDATION_ERROR`／`NOT_FOUND`／`CONFLICT`／`SCHEMA_VERSION`／`MIGRATION_FAILED`），MCP 錯誤訊息帶上 code。
- 寫入路徑統一驗證 scope、時間、confidence 與 JSON 值；supersede 只允許同 scope、同 subject/predicate，且不可重複。
- `recall({ includeSuperseded: true })` 仍排除尚未生效的未來事實。
- `exportJson()` 補上 episodes／episode_events，schemaVersion 改讀實際常數。
- 修正 migration 失敗時 DB handle 未關閉、Windows 上鎖住檔案的問題。

### 驗證

- `npm test`：core 10 passed、mcp 1 passed。
- 既有 `data/memory.db` 以版本 2 基線接續，fact／episode 數量不變。

---

## 2026.11.28 12:52 加入 session 工作約定

**類型**: 文件 · **檔案**: `AGENTS.md`

### 問題 - MCP 工具已接好，但 host 不會自動知道何時 recall 與 session_end

### 修改 - 定義開始／工作期間／結束的固定流程

- 新增 `AGENTS.md`，要求 session 開始先 `memory_status`／`memory_recall`／`memory_journal`。
- 工作期間使用 `memory_observe`／`memory_fact_write`／`memory_link`。
- 結束前使用 `memory_session_end` 寫入摘要與未完成事項。
- 明確禁止把 secrets 與 operational state 寫入長期記憶。

---

## 2026.11.28 12:47 OpenCode 跨 session 實測通過

**類型**: 驗證 · **檔案**: `README.md`、`Docs/hosts.md`

### 問題 - 只有 Codex 驗證過，還不確定 OpenCode 是否能共用同一個 MemoryKit

### 修改 - OpenCode MCP 接入與跨 session 驗收

- 在 `~/.config/opencode/opencode.jsonc` 註冊 `memorykit` stdio server，使用同一個 `MEMORYKIT_DB`。
- 目前 OpenCode session 可直接呼叫 `memorykit` 工具。
- Session A 寫入 fact 與 episode；另一個 `opencode run` session 用 `memory_recall`／`memory_journal` 找回。
- 記錄 OpenCode 預設模型 API key 過期時，改用可用的 `deepseek/deepseek-flash` 測試。

---

## 2026.11.28 12:43 Codex 跨 session 實測通過

**類型**: 驗證 · **檔案**: `Docs/hosts.md`、`TODO.md`

### 問題 - MCP 只在 process restart 測試過，還沒有真正的 host 跨 session 證據

### 修改 - Codex 0.172.0＋gpt-6-astra 實測

- Session A 寫入 fact `cross_session/owner=session-a` 與 episode `Cross-session A`。
- 關閉 Codex 後，Session B 用 `memory_recall`／`memory_journal` 找回兩者。
- 非互動測試需 `codex exec --approve-for-me`，否則 MCP 工具會被 approval policy 阻擋。
- Codex MCP 設定與 `index.mjs` 入口維持不變。

---

## 2026.11.28 12:37 接入 Codex MCP 設定

**類型**: 設定 · **檔案**: `README.md`、`Docs/hosts.md`

### 問題 - MCP server 可以啟動，但 Codex 還不知道要如何啟動它

### 修改 - 註冊 memorykit MCP server

- 使用 `codex mcp add memorykit` 註冊 stdio server，入口為 `packages/mcp/src/index.mjs`。
- 指定共用 DB `H:\MemoryKit\data\memory.db` 與專案 scope `project:MemoryKit`。
- 補上 Codex 查詢方式與 session 的 recall／session_end 約定。
- 尚未完成 Codex 實際跨 session 驗收；目前 Codex CLI 的模型版本限制仍待處理。

---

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
