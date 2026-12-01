/**
 * Dashboard 配對頁：只用 /api/pair，token 由伺服器寫入 HttpOnly cookie。
 */

import {
  applyI18n,
  loadI18n,
  setupLocaleSelector,
  t,
} from "./i18n.js";

const form = document.querySelector("#pair-form");
const codeInput = document.querySelector("#pair-code");
const labelInput = document.querySelector("#pair-label");
const submit = document.querySelector("#pair-submit");
const message = document.querySelector("#pair-message");

function setMessage(text, kind = "error") {
  message.textContent = text;
  message.hidden = false;
  message.dataset.kind = kind;
}

function clearMessage() {
  message.hidden = true;
  message.textContent = "";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearMessage();
  submit.disabled = true;
  submit.textContent = t("dashboard.pair.submitting");
  try {
    const response = await fetch("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: codeInput.value.trim(),
        label: labelInput.value.trim() || null,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const key =
        response.status === 409
          ? "dashboard.pair.locked"
          : "dashboard.pair.invalid";
      throw new Error(body.error || t(key));
    }
    setMessage(t("dashboard.pair.success"), "ok");
    window.location.assign("/");
  } catch (error) {
    setMessage(`${t("dashboard.pair.error")}: ${error.message}`);
    codeInput.select();
  } finally {
    submit.disabled = false;
    submit.textContent = t("dashboard.pair.submit");
  }
});

await loadI18n();
applyI18n();
setupLocaleSelector(document.querySelector("#locale-select"));
