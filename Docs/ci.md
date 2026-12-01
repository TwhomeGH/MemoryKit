# CI

`.github/workflows/ci.yml`

## Jobs

| Job | 平台 | 內容 |
| --- | --- | --- |
| `test` | Ubuntu、Windows | Node 24、`npm ci`、`npm test` |
| `docs` | Ubuntu | `docs:api:check`、changelogkit export 驗證、上傳 `build/api` |

`npm test` 內含：

- `check:i18n`
- `check:actions`
- 各 workspace 測試

## Actions runtime

GitHub Actions 的 action 本身也要跑在 Node 24。目前使用：

| Action | Major | `action.yml` runtime |
| --- | --- | --- |
| `actions/checkout` | v7 | `node24` |
| `actions/setup-node` | v7 | `node24` |
| `actions/setup-python` | v7 | `node24` |
| `actions/upload-artifact` | v7 | `node24` |

這些版本在 2026-12 以各 repo 的 `v7` tag 與 `action.yml` 的 `using: node24` 確認，不只看 release note。

## 防止退回舊 runtime

`npm run check:actions` 會掃 `.github/workflows/*.yml`：

- 已知 action 若 major 低於 `MINIMUM_MAJOR` 就失敗
- 新增 action 時，必須同步更新 `scripts/check-actions.mjs` 的 `MINIMUM_MAJOR`

`check:actions` 已納入 `npm test`，因此本機與 CI 都會檢查。

## 尚未做

- GitHub Pages deploy workflow
- Actions 版本自動升級（Dependabot 或類似機制）
