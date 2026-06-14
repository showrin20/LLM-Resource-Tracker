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
 * 2. ENERGY MODEL — per-tier rates from Jegham et al., "How Hungry is
 *    AI?" (empirical inference benchmarks): 0.42–0.80 Wh per 1K tokens
 *    for chat models, flat ~33 Wh/query for reasoning models (hidden
 *    thinking tokens), ~30 Wh per generated image. These are benchmark
 *    AVERAGES — actual energy varies with GPU generation, batching,
 *    caching, and prompt/completion split. Estimates, not measurements.
 *
 * 3. WATER MODEL — Li et al., "Making AI Less Thirsty":
 *    water = energy × (WUE_onsite + PUE × EWIF), global-average
 *    coefficients → ~5.57 mL per Wh of server energy. This combines
 *    on-site cooling water AND off-site electricity-generation water.
 *    Facilities vary strongly by region, season, and cooling method —
 *    EU averages run 3–4× lower. Estimates, not measurements.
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

  /**
   * WATER MODEL — Li et al., "Making AI Less Thirsty: Uncovering and
   * Addressing the Secret Water Footprint of AI Models".
   *
   *   water = E_server × ( WUE_onsite + PUE × EWIF )
   *
   *   • WUE_onsite — water evaporated by the data center's own cooling,
   *     scales with SERVER energy (L/kWh).
   *   • EWIF — water consumed generating the electricity itself
   *     (power-plant cooling etc.), scales with TOTAL facility draw,
   *     hence the PUE multiplier (L/kWh).
   *   • PUE — facility overhead multiplier (total / IT energy).
   *
   * NOTE: PUE multiplies ONLY the electricity term in the paper's
   * formulation — on-site cooling water already corresponds to server
   * heat. (Some secondary sources multiply both terms; that overstates.)
   *
   * Values are GLOBAL AVERAGES; the paper shows strong regional and
   * seasonal variation (e.g. EU facilities ≈ 3–4× less water). Presets
   * below; switch by changing WATER_REGION.
   */
  const WATER_REGION_PRESETS = {
    global: { PUE: 1.20, WUE_ONSITE: 1.80, EWIF: 3.14 },
    us:     { PUE: 1.18, WUE_ONSITE: 1.92, EWIF: 3.50 },
    eu:     { PUE: 1.15, WUE_ONSITE: 0.55, EWIF: 1.20 }
  };
  const WATER_REGION = "global";
  const _w = WATER_REGION_PRESETS[WATER_REGION];
  // L/kWh ≡ mL/Wh, so this coefficient applies directly to energy_wh.
  // global: 1.80 + 1.20 × 3.14 = 5.568 mL per Wh of server energy.
  const WATER_ML_PER_WH = _w.WUE_ONSITE + _w.PUE * _w.EWIF;

  /**
   * IMAGE GENERATION — flat per-image energy cost.
   * Diffusion models have no "tokens"; cost scales with resolution,
   * sampling steps, and model size — none of which are visible from a
   * chat UI. Empirical benchmarks (Jegham et al., "How Hungry is AI?")
   * place a single high-quality image at ~12–50 Wh; we use a 30 Wh
   * midpoint. Heuristic, not measured.
   */
  const ENERGY_WH_PER_IMAGE = 30;

  /**
   * ENERGY MODEL — Jegham et al., "How Hungry is AI? Benchmarking Energy,
   * Water, and Carbon Footprint of LLM Inference" (empirical benchmarks
   * across ~30 state-of-the-art models).
   *
   * Per-1K-token rates by tier:
   *   small  → 0.42 Wh/1K — efficient tier (GPT-4o, Gemini Flash,
   *            Claude Haiku, "mini" variants)
   *   medium → 0.50 Wh/1K — default average for unknown models
   *   large  → 0.80 Wh/1K — heavy tier (Claude Sonnet/Opus, Llama-3-70B,
   *            Gemini Pro class)
   *   custom → user-defined Wh/1K
   *
   * REASONING MODELS (o1/o3, DeepSeek-R1, "extended thinking" modes) are
   * special-cased: they burn thousands of HIDDEN thinking tokens before
   * any text reaches the screen, so visible-token math badly undercounts.
   * Per Jegham et al. they average ~33 Wh PER QUERY regardless of visible
   * output length — modeled as a flat per-query rate, not per-token.
   */
  const MODEL_FACTORS = {
    small: 0.42,
    medium: 0.50,
    large: 0.80
    // "custom" uses a user-supplied factor; see resolveModelFactor().
    // "reasoning" bypasses per-token math entirely; see below.
  };
  const ENERGY_WH_PER_REASONING_QUERY = 33;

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
    return MODEL_FACTORS[model] !== undefined ? MODEL_FACTORS[model] : MODEL_FACTORS.medium;
  }

  /** Energy heuristic — see disclaimer #2. */
  function estimateEnergyWh(tokens, modelFactor) {
    return (tokens / 1000) * modelFactor;
  }

  /** Water — Li et al. framework; see WATER MODEL block above. */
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

      const model = ["small", "medium", "large", "custom", "reasoning"].includes(e.model)
        ? e.model
        : "medium"; // unknown → benchmark default average tier

      // For "reasoning", model_factor records the FLAT Wh/QUERY rate
      // (33), not Wh/1K-tokens — semantics differ by design since
      // hidden thinking tokens make visible-token math meaningless.
      const modelFactor =
        model === "reasoning"
          ? ENERGY_WH_PER_REASONING_QUERY
          : resolveModelFactor(model, e.model_factor);

      // Manual entries may supply a direct numeric token estimate
      // (e.g. user only knows "about 5,000 tokens" from an API dashboard).
      const tokens = Number.isFinite(Number(e.tokens)) && Number(e.tokens) > 0
        ? Math.round(Number(e.tokens))
        : estimateTokens(e.prompt, e.response);

      // Generated images detected in the response (or manually entered).
      // Each adds a FLAT energy cost on top of token-based energy,
      // because diffusion cost doesn't scale with text length.
      const images = Number.isFinite(Number(e.images)) && Number(e.images) > 0
        ? Math.round(Number(e.images))
        : 0;

      // Reasoning queries: flat per-query energy (visible tokens are
      // still RECORDED for reference, but don't drive the estimate).
      const textEnergyWh =
        model === "reasoning"
          ? ENERGY_WH_PER_REASONING_QUERY
          : estimateEnergyWh(tokens, modelFactor);
      const energyWh = textEnergyWh + images * ENERGY_WH_PER_IMAGE;
      const waterMl = estimateWaterMl(energyWh);

      // Normalized record matching the documented event schema.
      const record = {
        timestamp: e.timestamp || new Date().toISOString(),
        site: typeof e.site === "string" && e.site.trim() ? e.site.trim() : "manual",
        source_type: e.source_type === "auto" ? "auto" : "manual",
        model: model,
        model_factor: modelFactor,
        // Exact model name when detectable from the page's model picker
        // (e.g. "GPT-4o", "Claude Sonnet"). Best-effort; may be "".
        model_name: typeof e.model_name === "string" ? e.model_name.trim() : "",
        // "image" when the interaction produced generated images,
        // otherwise "text". Mixed responses count as "image" since the
        // image cost dominates the estimate.
        request_type: images > 0 ? "image" : "text",
        images: images,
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
    ENERGY_WH_PER_IMAGE,
    ENERGY_WH_PER_REASONING_QUERY,
    WATER_ML_PER_WH,
    WATER_REGION_PRESETS,
    WATER_REGION,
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
