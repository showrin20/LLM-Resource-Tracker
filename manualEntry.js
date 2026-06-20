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
        const imagesRaw = $("mImages").value.trim();
        const model = modelSelect.value;
        const factorRaw = $("mFactor").value.trim();
        const site = $("mSite").value.trim() || "manual";
        const tag = $("mTag").value.trim();

        const tokens = tokensRaw === "" ? null : Number(tokensRaw);
        const images = imagesRaw === "" ? 0 : Number(imagesRaw);

        // ── Validation ────────────────────────────────────────────
        // Need SOMETHING to estimate from: text (prompt and/or response),
        // a direct numeric token estimate, OR a generated-image count.
        // EXCEPTION: "reasoning" entries are valid with nothing at all —
        // their energy is a flat per-query rate (hidden thinking tokens),
        // so logging "1 reasoning query" needs no text.
        const hasText = prompt.length > 0 || response.length > 0;
        const hasTokens = Number.isFinite(tokens) && tokens > 0;
        const hasImages = Number.isFinite(images) && images > 0;
        if (!hasText && !hasTokens && !hasImages && model !== "reasoning") {
          return fail("Enter prompt/response text, a token estimate, or an image count.");
        }
        if (tokensRaw !== "" && !hasTokens) {
          return fail("Token estimate must be a positive number.");
        }
        if (imagesRaw !== "" && (!Number.isFinite(images) || images < 0)) {
          return fail("Image count must be a non-negative number.");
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
          images: hasImages ? images : 0,
          tag: tag
        });

        if (!record) return fail("Could not save entry — see console.");

        // Reset the text-heavy fields; keep model/site/tag for fast
        // repeated logging of the same source.
        $("mPrompt").value = "";
        $("mResponse").value = "";
        $("mTokens").value = "";
        $("mImages").value = "";

        msg.textContent =
          `Logged ~${record.tokens} tokens` +
          (record.images ? ` + ${record.images} img` : "") +
          ` · ${record.energy_wh} Wh · ${record.water_ml} mL`;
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
