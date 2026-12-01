# API 參考產生方式

## 目前決策

先以 **TypeDoc** 作為 API HTML 產生器，不以 JSDoc CLI 為第一選擇。

原因：

- repo 是 ESM workspace，原始碼是 `.mjs`
- TypeDoc 透過 TypeScript compiler 解析 JSDoc，跨模組與型別連結較完整
- TypeDoc 內建搜尋、導覽與型別頁
- JSDoc CLI 仍可用，但處理 ESM／跨 package 的 import 與型別較弱

實際嘗試 JSDoc CLI：

```powershell
npx --yes jsdoc packages/core/src/index.mjs -d Docs/jsdoc-spike
npx --yes jsdoc --recurse packages/core/src -d Docs/jsdoc-spike
```

兩次都回：

```text
There are no input files to process.
```

JSDoc CLI 對目前 `.mjs` 原始碼沒有直接納入輸入；若要使用必須改副檔名或另外產生 `.js` wrapper，會增加維護成本。

## Spike 結果

```powershell
npm run docs:api:spike
```

設定：

```text
typedoc.json
typedoc.tsconfig.json
```

Spike 只包 `@memorykit/core`：

```text
Docs/api-spike/index.html
Docs/api-spike/classes/MemoryStore.html
Docs/api-spike/functions/...
```

量測：

```text
48 files
約 767 KB
0 errors
1 warning：Migration 被 MIGRATIONS 引用但不在 entry point
```

已確認：

- `.mjs` entry point 可被解析
- JSDoc 的 `MemoryStore`、`recall`、`renderResume`、`mergeEpisodes` 有出現在 HTML
- 產生的是可直接開啟的靜態站，不需要 server

`Docs/api-spike/` 是暫存產物，不進 git。

## 正式 API 參考的下一步

1. 擴充 entry points：
   - `@memorykit/core`
   - `@memorykit/cli`
   - `@memorykit/daemon`
   - `@memorykit/mcp`
2. 將輸出改為正式目錄（例如 `Docs/api/`）
3. 加 `docs:api` script 與產物存在測試
4. 接到 changelogkit 的 `[[tool.changelog.api]]` 子站
5. 在產生前先確認沒有把 `@internal` 或測試檔帶進文件

## 與 fact／episode 詳情的順序

詳情頁可能會補 API 欄位，因此建議：

1. TypeDoc spike（已完成）
2. fact／episode 完整詳情
3. 正式 API 參考與 changelogkit 連結
4. 文件產生測試

這樣文件只會在 API 表面穩定後正式生成一次。
