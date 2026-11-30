import assert from "node:assert/strict";
import test from "node:test";

import {
  createTranslator,
  DEFAULT_LOCALE,
  loadCatalog,
  resolveLocale,
  SUPPORTED_LOCALES,
} from "../src/i18n/index.mjs";

test("i18n catalog 支援 zh-TW 與 en，缺鍵回退到 key", () => {
  assert.deepEqual(SUPPORTED_LOCALES, ["zh-TW", "en"]);
  assert.equal(DEFAULT_LOCALE, "zh-TW");
  assert.equal(resolveLocale("en-US"), "en");
  assert.equal(resolveLocale("zh-Hant-TW"), "zh-TW");

  const zh = createTranslator("zh-TW");
  const en = createTranslator("en");
  assert.equal(zh("dashboard.card.service"), "服務");
  assert.equal(en("dashboard.card.service"), "Service");
  assert.equal(zh("dashboard.card.data"), "資料量");
  assert.equal(en("dashboard.card.data"), "Data");
  assert.equal(zh("dashboard.nav.overview"), "總覽");
  assert.equal(en("dashboard.nav.overview"), "Overview");
  assert.equal(en("dashboard.missing.key"), "dashboard.missing.key");
});

test("i18n placeholder 會替換，缺 locale 時使用預設 catalog", () => {
  const translate = createTranslator("en");
  assert.equal(
    translate("dashboard.stats", {
      scopes: 6,
      events: 21,
      facts: 8,
      episodes: 1,
      appliedOps: 0,
    }),
    "6 scopes · 21 events · 8 facts · 1 episodes · 0 applied ops",
  );
  const catalog = loadCatalog("unknown");
  assert.equal(typeof catalog.dashboard, "object");
});
