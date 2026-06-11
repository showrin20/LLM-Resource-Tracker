/**
 * storage.js — Shared storage & estimation module.
 *
 * Loaded BOTH as a content script (before content.js, see manifest.json)
 * and in the popup (script tag in popup.html). It exposes a single global,
 * `LLMTrackerStorage`, so auto-detection and manual entry use exactly the
 * same logging pipeline (`addLogEntry`) with zero duplicated logic.
 *
 * PRIVACY: this module only ever touches `chrome.storage.local`.
 * There are no fetch/XHR calls anywhere in this extension.
 *
 * ─────────────────────────────────────────────────────────────────────
 * ESTIMATION DISCLAIMERS (read before trusting any number shown):
 *
 * 1. TOKEN HEURISTIC — `tokens ≈ (promptChars + responseChars) / 4`.
 *    Real tokenizers (BPE, SentencePiece) vary by model and language.
 *    English prose averages ~4 chars/token, but code, CJK text, Bangla,
 *    and emoji can deviate by 2–3x. Treat token counts as order-of-
 *    magnitude estimates, not billing-grade numbers.
 *
 * 2. ENERGY MODEL — `energy_wh = (tokens / 1000) * model_factor`.
 *    The per-model factors (0.2 / 1 / 3 Wh per 1K tokens) are rough
 *    literature-inspired heuristics. Actual energy per token depends on
 *    GPU generation, batching, data-center PUE, prompt vs. completion
 *    split, and caching — real values vary by an order of magnitude
 *    between providers and even between requests.
 *
 * 3. WATER MODEL — `water_ml = energy_wh * 1.8`.
 *    1.8 mL/Wh is a coarse average for evaporative-cooled data centers.
 *    Facilities using air cooling or located in cool climates use far
 *    less water; some use far more. This is illustrative, not measured.
 * ─────────────────────────────────────────────────────────────────────
 */

(function (global) {
  "use strict";

  // ── Constants ──────────────────────────────────────────────────────

  const STORAGE_KEYS = {
    ENTRIES: "llmrt_entries",        // Array<Entry>, FIFO-capped
    TOTALS: "llmrt_totals",          // { energy_wh, water_ml, interactions }
    TRACKING: "llmrt_tracking_on"    // boolean, default true
  };

  const MAX_ENTRIES = 200;           // Hard cap; oldest entries dropped (FIFO).
  const CHARS_PER_TOKEN = 4;         // Heuristic: 1 token ≈ 4 characters.
  const WATER_ML_PER_WH = 1.8;       // Heuristic: evaporative cooling average.

  // Wh consumed per 1,000 tokens, by model size class.
  const MODEL_FACTORS = {
    small: 0.2,
    medium: 1,
    large: 3
    // "custom" uses a user-supplied factor; see resolveModelFactor().
  };

  // ── Small promise helpers around chrome.storage.local ──────────────

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (result) => resolve(result || {}));
      } catch (err) {
        // Extension context can be invalidated mid-call (e.g. on reload).
        console.warn("[LLM Tracker] storage.get failed:", err);
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(obj, () => resolve());
      } catch (err) {
        console.warn("[LLM Tracker] storage.set failed:", err);
        resolve();
      }
    });
  }

  /**
   * Serializes read-modify-write cycles within THIS JS context so two
   * rapid addLogEntry() calls can't clobber each other. Note: writes from
   * different tabs are not transactional (chrome.storage has no locks);
   * for a personal usage tracker an occasional lost entry under heavy
   * concurrent use is an acceptable trade-off vs. adding a service worker
   * message broker.
   */
  let writeChain = Promise.resolve();
  function serialized(fn) {
    writeChain = writeChain.then(fn, fn);
    return writeChain;
  }

  // ── Estimation primitives ──────────────────────────────────────────

  /** Token heuristic — see disclaimer #1 at top of file. */
  function estimateTokens(promptText, responseText) {
    const p = typeof promptText === "string" ? promptText.length : 0;
    const r = typeof responseText === "string" ? responseText.length : 0;
    return Math.max(0, Math.round((p + r) / CHARS_PER_TOKEN));
  }

  /** Returns Wh/1K-tokens for a model class; customFactor for "custom". */
  function resolveModelFactor(model, customFactor) {
    if (model === "custom") {
      const f = Number(customFactor);
      return Number.isFinite(f) && f > 0 ? f : MODEL_FACTORS.medium; // safe fallback
    }
    return MODEL_FACTORS[model] !== undefined ? MODEL_FACTORS[model] : MODEL_FACTORS.large;
  }

  /** Energy heuristic — see disclaimer #2. */
  function estimateEnergyWh(tokens, modelFactor) {
    return (tokens / 1000) * modelFactor;
  }

  /** Water heuristic — see disclaimer #3. */
  function estimateWaterMl(energyWh) {
    return energyWh * WATER_ML_PER_WH;
  }

  // ── Unified logging pipeline ───────────────────────────────────────

  /**
   * addLogEntry(entry) — THE single entry point for BOTH auto and manual
   * logs. Auto-detection (content.js) and the manual form (manualEntry.js)
   * both call this; there is intentionally no other write path.
   *
   * Accepts a partial entry and fills in everything derivable:
   *   required-ish: site, source_type ("auto"|"manual"), model
   *   optional:     prompt, response, tokens (overrides heuristic),
   *                 model_factor / custom factor, tag, timestamp
   *
   * Returns the normalized stored entry, or null on failure.
   */
  async function addLogEntry(entry) {
    try {
      const e = entry || {};

      const model = ["small", "medium", "large", "custom"].includes(e.model)
        ? e.model
        : "large";

      const modelFactor = resolveModelFactor(model, e.model_factor);

      // Manual entries may supply a direct numeric token estimate
      // (e.g. user only knows "about 5,000 tokens" from an API dashboard).
      const tokens = Number.isFinite(Number(e.tokens)) && Number(e.tokens) > 0
        ? Math.round(Number(e.tokens))
        : estimateTokens(e.prompt, e.response);

      const energyWh = estimateEnergyWh(tokens, modelFactor);
      const waterMl = estimateWaterMl(energyWh);

      // Normalized record matching the documented event schema.
      const record = {
        timestamp: e.timestamp || new Date().toISOString(),
        site: typeof e.site === "string" && e.site.trim() ? e.site.trim() : "manual",
        source_type: e.source_type === "auto" ? "auto" : "manual",
        model: model,
        model_factor: modelFactor,
        // Truncate stored text so 200 entries can't blow past storage
        // quota (chrome.storage.local default ~10 MB). Estimation already
        // happened on full lengths above, so accuracy is unaffected.
        prompt: truncate(e.prompt, 2000),
        response: truncate(e.response, 2000),
        tokens: tokens,
        energy_wh: round4(energyWh),
        water_ml: round4(waterMl),
        tag: typeof e.tag === "string" ? e.tag.trim() : ""
      };

      await serialized(async () => {
        const data = await storageGet([STORAGE_KEYS.ENTRIES, STORAGE_KEYS.TOTALS]);
        const entries = Array.isArray(data[STORAGE_KEYS.ENTRIES])
          ? data[STORAGE_KEYS.ENTRIES]
          : [];
        const totals = normalizeTotals(data[STORAGE_KEYS.TOTALS]);

        entries.push(record);

        // FIFO cleanup: drop oldest entries beyond the hard cap. Totals
        // are intentionally NOT decremented here — they are lifetime
        // running totals, while the entry list is a bounded history.
        while (entries.length > MAX_ENTRIES) entries.shift();

        totals.energy_wh = round4(totals.energy_wh + record.energy_wh);
        totals.water_ml = round4(totals.water_ml + record.water_ml);
        totals.interactions += 1;

        await storageSet({
          [STORAGE_KEYS.ENTRIES]: entries,
          [STORAGE_KEYS.TOTALS]: totals
        });
      });

      return record;
    } catch (err) {
      console.warn("[LLM Tracker] addLogEntry failed:", err);
      return null;
    }
  }

  // ── Read / maintenance APIs (used by the popup) ────────────────────

  async function getState() {
    const data = await storageGet([
      STORAGE_KEYS.ENTRIES,
      STORAGE_KEYS.TOTALS,
      STORAGE_KEYS.TRACKING
    ]);
    return {
      entries: Array.isArray(data[STORAGE_KEYS.ENTRIES]) ? data[STORAGE_KEYS.ENTRIES] : [],
      totals: normalizeTotals(data[STORAGE_KEYS.TOTALS]),
      trackingEnabled: data[STORAGE_KEYS.TRACKING] !== false // default ON
    };
  }

  async function clearHistory() {
    await serialized(() =>
      storageSet({
        [STORAGE_KEYS.ENTRIES]: [],
        [STORAGE_KEYS.TOTALS]: { energy_wh: 0, water_ml: 0, interactions: 0 }
      })
    );
  }

  /** Delete one entry by its index in the stored array; recomputes nothing
   *  in totals by default (totals are lifetime), but subtracts when
   *  `adjustTotals` is true so "correction" feels intuitive in the UI. */
  async function deleteEntry(index, adjustTotals = true) {
    await serialized(async () => {
      const data = await storageGet([STORAGE_KEYS.ENTRIES, STORAGE_KEYS.TOTALS]);
      const entries = Array.isArray(data[STORAGE_KEYS.ENTRIES]) ? data[STORAGE_KEYS.ENTRIES] : [];
      if (index < 0 || index >= entries.length) return;
      const [removed] = entries.splice(index, 1);
      const totals = normalizeTotals(data[STORAGE_KEYS.TOTALS]);
      if (adjustTotals && removed) {
        totals.energy_wh = round4(Math.max(0, totals.energy_wh - (removed.energy_wh || 0)));
        totals.water_ml = round4(Math.max(0, totals.water_ml - (removed.water_ml || 0)));
        totals.interactions = Math.max(0, totals.interactions - 1);
      }
      await storageSet({ [STORAGE_KEYS.ENTRIES]: entries, [STORAGE_KEYS.TOTALS]: totals });
    });
  }

  async function setTrackingEnabled(enabled) {
    await storageSet({ [STORAGE_KEYS.TRACKING]: !!enabled });
  }

  async function isTrackingEnabled() {
    const data = await storageGet([STORAGE_KEYS.TRACKING]);
    return data[STORAGE_KEYS.TRACKING] !== false; // default ON
  }

  // ── Internal helpers ───────────────────────────────────────────────

  function normalizeTotals(t) {
    const safe = t && typeof t === "object" ? t : {};
    return {
      energy_wh: Number.isFinite(safe.energy_wh) ? safe.energy_wh : 0,
      water_ml: Number.isFinite(safe.water_ml) ? safe.water_ml : 0,
      interactions: Number.isFinite(safe.interactions) ? safe.interactions : 0
    };
  }

  function truncate(text, max) {
    if (typeof text !== "string") return "";
    return text.length > max ? text.slice(0, max) + "…[truncated]" : text;
  }

  function round4(n) {
    return Math.round(n * 10000) / 10000;
  }

  // ── Public API ─────────────────────────────────────────────────────

  global.LLMTrackerStorage = {
    MODEL_FACTORS,
    MAX_ENTRIES,
    estimateTokens,
    resolveModelFactor,
    estimateEnergyWh,
    estimateWaterMl,
    addLogEntry,
    getState,
    clearHistory,
    deleteEntry,
    setTrackingEnabled,
    isTrackingEnabled,
    STORAGE_KEYS
  };
})(typeof self !== "undefined" ? self : this);
