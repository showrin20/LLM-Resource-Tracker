/**
 * popup.js — Dashboard logic.
 *
 * Renders summary totals, today's usage, the last-20 entries table, and
 * wires the controls (tracking toggle, clear history, per-row delete as
 * the "entry correction" affordance). Reads everything through the
 * shared LLMTrackerStorage API; never touches chrome.storage directly.
 */

(function () {
  "use strict";

  const Store = window.LLMTrackerStorage;
  if (!Store) {
    document.body.textContent = "Storage module failed to load.";
    return;
  }

  const $ = (id) => document.getElementById(id);

  // ── Water stream (ambient depletion visualization) ─────────────────
  //
  // The stream depletes against a user-set DAILY REFERENCE BUDGET (mL).
  // This is a visualization scale, NOT a limit or a judgment — it gives
  // the day's estimated water use a fixed frame to read against, the
  // same way the burette ticks frame the stream itself.

  const BUDGET_KEY = "llmrt_daily_budget_ml";
  const DEFAULT_BUDGET_ML = 250;
  let dailyBudgetMl = DEFAULT_BUDGET_ML;

  const stream = window.LLMTrackerWaterStream
    ? window.LLMTrackerWaterStream.create($("waterStreamMount"), {
        width: 76,
        height: 168,
        theme: "dark", // matches the popup's slate palette
        showScale: true
      })
    : null;

  async function loadBudget() {
    try {
      const data = await new Promise((res) =>
        chrome.storage.local.get([BUDGET_KEY], (r) => res(r || {}))
      );
      const v = Number(data[BUDGET_KEY]);
      dailyBudgetMl = Number.isFinite(v) && v >= 10 ? v : DEFAULT_BUDGET_ML;
      $("budgetInput").value = dailyBudgetMl;
    } catch (_) { /* keep default */ }
  }

  $("budgetInput").addEventListener("change", (ev) => {
    const v = Number(ev.target.value);
    dailyBudgetMl = Number.isFinite(v) && v >= 10 ? v : DEFAULT_BUDGET_ML;
    ev.target.value = dailyBudgetMl;
    try { chrome.storage.local.set({ [BUDGET_KEY]: dailyBudgetMl }); } catch (_) {}
    render();
  });

  function updateStream(todayMl, todayCount) {
    if (!stream) return;
    // Remaining % of the daily reference; floors at 0 (sparse droplets).
    const level = Math.max(0, 100 - (todayMl / dailyBudgetMl) * 100);
    // Intensity tracks today's activity: a quiet day flows gently, a
    // busy day flows faster. 10 interactions ≈ baseline 1×, capped at 2×.
    const intensity = Math.min(2, Math.max(0.35, 0.35 + todayCount * 0.065));
    // Secondary tooltip metric: the ON-SITE cooling share of the total
    // (Li et al.: WUE_onsite / (WUE_onsite + PUE × EWIF) of total water).
    const W = window.LLMTrackerStorage;
    const preset = W.WATER_REGION_PRESETS[W.WATER_REGION];
    const onsiteShare = preset.WUE_ONSITE / W.WATER_ML_PER_WH;
    stream.update({
      level,
      intensity,
      usedMl: todayMl,
      coolingL: (todayMl * onsiteShare) / 1000 // datacenter cooling portion, litres
    });
    $("budgetRemaining").textContent = level.toFixed(0) + "%";
  }

  // ── Formatting helpers ─────────────────────────────────────────────

  function fmt(n, decimals = 2) {
    if (!Number.isFinite(n)) return "0";
    // Keep tiny values visible (0.0004 Wh shouldn't render as "0.00").
    if (n !== 0 && Math.abs(n) < Math.pow(10, -decimals)) {
      return n.toPrecision(2);
    }
    return n.toLocaleString(undefined, {
      minimumFractionDigits: 0,
      maximumFractionDigits: decimals
    });
  }

  function fmtTime(iso) {
    try {
      const d = new Date(iso);
      if (isNaN(d)) return "—";
      const today = new Date();
      const sameDay = d.toDateString() === today.toDateString();
      const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      return sameDay ? time : d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + time;
    } catch (_) {
      return "—";
    }
  }

  function isToday(iso) {
    try {
      return new Date(iso).toDateString() === new Date().toDateString();
    } catch (_) {
      return false;
    }
  }

  // ── Rendering ──────────────────────────────────────────────────────

  async function render() {
    const state = await Store.getState();
    const { entries, totals, trackingEnabled } = state;

    // Summary — lifetime totals (persisted independently of the
    // 200-entry FIFO cap, so they survive history rotation).
    $("totalEnergy").textContent = fmt(totals.energy_wh);
    $("totalWater").textContent = fmt(totals.water_ml);
    $("totalCount").textContent = totals.interactions.toLocaleString();

    // Today's usage — computed from the (bounded) entry list. If today
    // somehow exceeds 200 interactions, this undercounts; acceptable.
    let tE = 0, tW = 0, tC = 0;
    for (const en of entries) {
      if (isToday(en.timestamp)) {
        tE += en.energy_wh || 0;
        tW += en.water_ml || 0;
        tC += 1;
      }
    }
    $("todayEnergy").textContent = fmt(tE);
    $("todayWater").textContent = fmt(tW);
    $("todayCount").textContent = String(tC);

    // Drive the ambient stream from today's estimated water use.
    updateStream(tW, tC);

    // Everyday-terms strip: translate today's usage into familiar
    // physical references. If today is empty, fall back to all-time
    // totals so the strip is never blank for returning users.
    const EQ = window.LLMTrackerEquivalents;
    if (EQ) {
      const useToday = tW > 0 || tE > 0;
      const w = useToday ? tW : totals.water_ml;
      const e = useToday ? tE : totals.energy_wh;
      $("equivWater").textContent = EQ.describeWater(w) || "no water use logged yet";
      $("equivEnergy").textContent = EQ.describeEnergy(e) || "no energy use logged yet";
      $("equivScope").textContent = useToday ? "today" : "all time";
    }

    // Toggle state
    const toggle = $("trackingToggle");
    toggle.checked = trackingEnabled;
    $("trackingLabel").textContent = trackingEnabled ? "Tracking on" : "Tracking off";

    // Table — last 20, newest first. Built with DOM APIs (no innerHTML
    // with user content) so prompts/responses can't inject markup.
    const tbody = $("entriesBody");
    tbody.textContent = "";

    const last20 = entries.slice(-20).reverse();
    $("emptyState").classList.toggle("hidden", last20.length > 0);

    last20.forEach((en) => {
      // Index in the FULL stored array, needed for deleteEntry().
      const realIndex = entries.lastIndexOf(en);
      const tr = document.createElement("tr");

      tr.appendChild(cell(en.site || "—"));

      const modelTd = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = "badge" + (en.source_type === "auto" ? " auto" : "");
      badge.textContent = en.model + (en.source_type === "auto" ? " · auto" : "");
      badge.title =
        (en.model_name ? en.model_name + " · " : "") +
        (en.model === "reasoning"
          ? `flat ${en.model_factor} Wh/query (hidden thinking tokens)`
          : `factor ${en.model_factor} Wh/1K tokens`) +
        ` · ${en.source_type}` +
        (en.images ? ` · ${en.images} generated image(s) @ ${Store.ENERGY_WH_PER_IMAGE} Wh each` : "");
      modelTd.appendChild(badge);
      tr.appendChild(modelTd);

      // Tokens cell also flags image generations — their flat cost
      // dominates the entry, so it shouldn't read as "token usage".
      tr.appendChild(cell(
        String(en.tokens ?? 0) + (en.images ? ` +${en.images}🖼` : ""),
        "num"
      ));
      tr.appendChild(cell(fmt(en.energy_wh), "num energy"));
      tr.appendChild(cell(fmt(en.water_ml), "num water"));
      tr.appendChild(cell(fmtTime(en.timestamp), "time"));

      const tagTd = cell(en.tag || "", "tag");
      tagTd.title = en.tag || "";
      tr.appendChild(tagTd);

      // Per-row delete = lightweight "entry correction": remove a bad
      // auto-capture (e.g. partial response) and re-add it manually.
      const delTd = document.createElement("td");
      const delBtn = document.createElement("button");
      delBtn.className = "row-del";
      delBtn.textContent = "✕";
      delBtn.title = "Delete this entry (totals are adjusted)";
      delBtn.addEventListener("click", async () => {
        await Store.deleteEntry(realIndex, true);
        render();
      });
      delTd.appendChild(delBtn);
      tr.appendChild(delTd);

      // Hover shows the captured prompt for quick sanity-checking.
      if (en.prompt) tr.title = "Prompt: " + en.prompt.slice(0, 300);

      tbody.appendChild(tr);
    });

    function cell(text, cls) {
      const td = document.createElement("td");
      if (cls) td.className = cls;
      td.textContent = text;
      return td;
    }
  }

  // ── Controls ───────────────────────────────────────────────────────

  $("trackingToggle").addEventListener("change", async (ev) => {
    await Store.setTrackingEnabled(ev.target.checked);
    $("trackingLabel").textContent = ev.target.checked ? "Tracking on" : "Tracking off";
  });

  $("clearBtn").addEventListener("click", async () => {
    // Native confirm keeps the popup dependency-free.
    if (confirm("Delete all entries and reset totals? This cannot be undone.")) {
      await Store.clearHistory();
      render();
    }
  });

  // Live refresh: if a content script logs an entry while the popup is
  // open, re-render automatically.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (changes[Store.STORAGE_KEYS.ENTRIES] || changes[Store.STORAGE_KEYS.TOTALS])) {
        render();
      }
    });
  } catch (_) { /* non-fatal */ }

  // ── Boot ───────────────────────────────────────────────────────────

  window.LLMTrackerManual?.init(render);
  loadBudget().then(render);
})();
