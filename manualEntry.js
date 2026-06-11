/**
 * manualEntry.js — Manual logging UI logic.
 *
 * Lets the user log LLM usage that the content script can't see:
 *   • API usage (OpenAI API, Anthropic API, etc.)
 *   • Local models (Ollama, LM Studio)
 *   • Offline / batch processing
 *
 * IMPORTANT: this module performs ZERO estimation math and ZERO storage
 * writes of its own. It only collects form values and hands them to the
 * shared `LLMTrackerStorage.addLogEntry()` — the exact same function the
 * auto-detection content script uses. One pipeline, one schema.
 *
 * Exposes `window.LLMTrackerManual.init(onSaved)` which popup.js calls.
 */

(function (global) {
  "use strict";

  function $(id) {
    return document.getElementById(id);
  }

  function init(onSaved) {
    const Store = global.LLMTrackerStorage;
    if (!Store) {
      console.warn("[LLM Tracker] storage module missing; manual entry disabled.");
      return;
    }

    const modelSelect = $("mModel");
    const customField = $("customFactorField");
    const msg = $("formMsg");

    // Show the custom Wh/1K-token factor input only when "custom" is picked.
    modelSelect.addEventListener("change", () => {
      customField.classList.toggle("hidden", modelSelect.value !== "custom");
    });

    $("addEntryBtn").addEventListener("click", async () => {
      try {
        msg.classList.remove("err");
        msg.textContent = "";

        const prompt = $("mPrompt").value.trim();
        const response = $("mResponse").value.trim();
        const tokensRaw = $("mTokens").value.trim();
        const model = modelSelect.value;
        const factorRaw = $("mFactor").value.trim();
        const site = $("mSite").value.trim() || "manual";
        const tag = $("mTag").value.trim();

        const tokens = tokensRaw === "" ? null : Number(tokensRaw);

        // ── Validation ────────────────────────────────────────────
        // Need SOMETHING to estimate from: text (prompt and/or response)
        // OR a direct numeric token estimate.
        const hasText = prompt.length > 0 || response.length > 0;
        const hasTokens = Number.isFinite(tokens) && tokens > 0;
        if (!hasText && !hasTokens) {
          return fail("Enter prompt/response text, or a token estimate.");
        }
        if (tokensRaw !== "" && !hasTokens) {
          return fail("Token estimate must be a positive number.");
        }
        if (model === "custom") {
          const f = Number(factorRaw);
          if (!Number.isFinite(f) || f <= 0) {
            return fail("Custom model needs a positive Wh/1K-token factor.");
          }
        }

        // ── Hand off to the unified pipeline ──────────────────────
        const record = await Store.addLogEntry({
          site: site,
          source_type: "manual",
          model: model,
          model_factor: model === "custom" ? Number(factorRaw) : undefined,
          prompt: prompt,
          response: response,
          tokens: hasTokens ? tokens : undefined, // direct override if given
          tag: tag
        });

        if (!record) return fail("Could not save entry — see console.");

        // Reset the text-heavy fields; keep model/site/tag for fast
        // repeated logging of the same source.
        $("mPrompt").value = "";
        $("mResponse").value = "";
        $("mTokens").value = "";

        msg.textContent =
          `Logged ~${record.tokens} tokens · ${record.energy_wh} Wh · ${record.water_ml} mL`;
        setTimeout(() => { msg.textContent = ""; }, 4000);

        if (typeof onSaved === "function") onSaved();
      } catch (err) {
        console.warn("[LLM Tracker] manual entry failed:", err);
        fail("Unexpected error — see console.");
      }

      function fail(text) {
        msg.classList.add("err");
        msg.textContent = text;
      }
    });
  }

  global.LLMTrackerManual = { init };
})(window);
