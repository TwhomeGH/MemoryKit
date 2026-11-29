/**
 * scope 的身分解析。
 *
 * scope 是隔離邊界，因此這裡只做精確、可重現的推導：從專案根目錄名稱產生
 * `project:<name>`，不猜測、不模糊匹配。相近名稱的提示由 `findSimilarScopes()`
 * 負責，僅供診斷使用。
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * 取得真實路徑；Windows 上可統一磁碟機與目錄的大小寫。
 *
 * @param {string} directory
 * @returns {string}
 */
export function canonicalDirectory(directory) {
  const absolute = resolve(directory);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/**
 * 從 worktree 的 `.git` 檔案回推主 checkout。
 *
 * Git worktree 的 `.git` 內容是 `gitdir: <main>/.git/worktrees/<name>`；
 * 只有符合這個形狀才視為 worktree，submodule 的 `.git/modules/<name>` 不在此列。
 *
 * @param {string} gitFile `.git` 檔案路徑
 * @param {string} directory 檔案所在目錄
 * @returns {string | null}
 */
function mainCheckoutFromWorktree(gitFile, directory) {
  try {
    const content = readFileSync(gitFile, "utf8");
    const line = content
      .split(/\r?\n/)
      .find((entry) => entry.startsWith("gitdir:"));
    if (!line) {
      return null;
    }
    const value = line.slice("gitdir:".length).trim();
    const gitDir = canonicalDirectory(
      isAbsolute(value) ? value : resolve(directory, value),
    );
    const match = /[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gitDir);
    return match ? canonicalDirectory(gitDir.slice(0, match.index)) : null;
  } catch {
    return null;
  }
}

/**
 * 往上找專案根目錄；沒有 `.git` 時退回起始目錄。
 *
 * @param {string} [directory]
 * @returns {string}
 */
export function findProjectRoot(directory = process.cwd()) {
  const start = canonicalDirectory(directory);
  let current = start;

  while (true) {
    const marker = join(current, ".git");
    if (existsSync(marker)) {
      const stat = statSync(marker);
      if (stat.isDirectory()) {
        return current;
      }
      if (stat.isFile()) {
        return mainCheckoutFromWorktree(marker, current) ?? current;
      }
    }

    const parent = dirname(current);
    if (parent === current) {
      return start;
    }
    current = parent;
  }
}

/**
 * 把 scope ID 正規化為 canonical storage 形式。
 *
 * scope 是身分，不是顯示名稱；大小寫與 Unicode 組合不同都視為同一個 scope。
 *
 * @param {string} value
 * @returns {string}
 */
export function normalizeScopeId(value) {
  return value.trim().normalize("NFC").toLowerCase();
}

/**
 * 由目錄推導專案 scope；同一個 repo 的 worktree 會得到相同結果。
 *
 * @param {string} [directory]
 * @returns {string}
 */
export function deriveProjectScope(directory = process.cwd()) {
  return normalizeScopeId(`project:${basename(findProjectRoot(directory))}`);
}

/**
 * 決定本次 session 使用的 scope。
 *
 * 優先序：明確指定 → `MEMORYKIT_PROJECT` → 由目錄推導。所有來源都會正規化
 * 成小寫 canonical ID；alias 的解析由 store 依 DB 內容處理。
 *
 * @param {{
 *   scope?: string | null,
 *   env?: Record<string, string | undefined>,
 *   directory?: string,
 * }} [input]
 * @returns {string}
 */
export function resolveScope({
  scope = null,
  env = process.env,
  directory = process.cwd(),
} = {}) {
  if (typeof scope === "string" && scope.trim() !== "") {
    return normalizeScopeId(scope);
  }
  const configured = env?.MEMORYKIT_PROJECT;
  if (typeof configured === "string" && configured.trim() !== "") {
    return normalizeScopeId(configured);
  }
  return deriveProjectScope(directory);
}

/** @param {string} a @param {string} b */
function editDistance(a, b) {
  const rows = a.length + 1;
  const columns = b.length + 1;
  const matrix = Array.from({ length: rows }, () => new Array(columns).fill(0));
  for (let row = 0; row < rows; row += 1) {
    matrix[row][0] = row;
  }
  for (let column = 0; column < columns; column += 1) {
    matrix[0][column] = column;
  }
  for (let row = 1; row < rows; row += 1) {
    for (let column = 1; column < columns; column += 1) {
      const cost = a[row - 1] === b[column - 1] ? 0 : 1;
      matrix[row][column] = Math.min(
        matrix[row - 1][column] + 1,
        matrix[row][column - 1] + 1,
        matrix[row - 1][column - 1] + cost,
      );
    }
  }
  return matrix[rows - 1][columns - 1];
}

/**
 * 找出可能打錯的 scope，僅供訊息提示。
 *
 * 大小寫不同或編輯距離 ≤ 2 才算相近；呼叫端不得自動採用這些值。
 *
 * @param {string} scope
 * @param {string[]} candidates
 * @returns {string[]}
 */
export function findSimilarScopes(scope, candidates) {
  const target = scope.toLowerCase();
  return candidates
    .filter((candidate) => candidate !== scope)
    .filter((candidate) => {
      const lower = candidate.toLowerCase();
      return lower === target || editDistance(lower, target) <= 2;
    })
    .slice(0, 3);
}
