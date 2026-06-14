/**
 * equivalents.js — Everyday-terms translation for water & energy.
 *
 * Raw mL / Wh numbers don't communicate scale to most people. This
 * module converts them into familiar physical references, picking the
 * unit whose magnitude best fits the value (so the user never sees
 * "0.0007 days of household water" or "41,000 teaspoons").
 *
 * TONE RULE (deliberate): comparisons are stated as neutral equivalences
 * ("equivalent to ~2 toilet flushes"), never as counterfactual regret
 * ("you could have flushed twice"). Measurement, not judgment — same
 * UX principle as the water stream.
 *
 * REFERENCE VALUES (rounded, with sources):
 *   Water
 *     teaspoon ............ 5 mL     (standard culinary measure)
 *     drinking glass ...... 250 mL
 *     water bottle ........ 500 mL   (standard single-serve bottle)
 *     resident-day ........ 100 L    (avg. daily household water use of
 *                                     one resident of Denmark, ~100–105
 *                                     L/person/day — EEA statistics)
 *   Energy
 *     LED bulb ............ 10 W     (so 1 Wh ≈ 6 bulb-minutes)
 *     smartphone charge ... 12 Wh    (≈0.012 kWh full charge — the
 *                                     Jegham et al. image comparison)
 *     laptop charge ....... 60 Wh    (typical ultrabook battery)
 *
 * All comparisons inherit the uncertainty of the upstream estimates —
 * they translate units, they don't add precision.
 */

(function (global) {
  "use strict";

  // ── Reference constants ────────────────────────────────────────────

  const WATER = {
    TEASPOON_ML: 5,
    GLASS_ML: 250,
    BOTTLE_ML: 500,
    RESIDENT_DAY_ML: 100000 // one Danish resident's daily household water (~100 L, EEA)
  };

  const ENERGY = {
    LED_BULB_W: 10,        // minutes of light per Wh = 60 / 10 = 6
    PHONE_CHARGE_WH: 12,   // one full 0→100% smartphone charge
    LAPTOP_CHARGE_WH: 60
  };

  // ── Formatting ─────────────────────────────────────────────────────

  /** "1.4", "12", "350" — one decimal under 10, whole numbers above. */
  function n(v) {
    if (!Number.isFinite(v)) return "0";
    return v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString();
  }

  // ── Pickers (magnitude-adaptive) ───────────────────────────────────

  /**
   * Water (mL) → one human-scale equivalence string.
   * Bands chosen so the leading number stays roughly in 0.1–999.
   */
  function describeWater(ml) {
    if (!Number.isFinite(ml) || ml <= 0) return "";
    if (ml < 25) {
      return `≈ ${n(ml / WATER.TEASPOON_ML)} teaspoons of water`;
    }
    if (ml < WATER.GLASS_ML) {
      return `≈ ${Math.round((ml / WATER.GLASS_ML) * 100)}% of a drinking glass (250 mL)`;
    }
    if (ml < 3000) {
      return `≈ ${n(ml / WATER.BOTTLE_ML)} × 500 mL water bottles`;
    }
    if (ml < WATER.RESIDENT_DAY_ML) {
      // Country-scale reference (per-capita): a resident of Denmark uses
      // ~100 L of household water per day (EEA).
      return `≈ ${Math.round((ml / WATER.RESIDENT_DAY_ML) * 100)}% of what a resident of Denmark uses in a day (~100 L)`;
    }
    return `≈ ${n(ml / WATER.RESIDENT_DAY_ML)} days of a Danish resident's household water (~100 L/day)`;
  }

  /** Energy (Wh) → one human-scale equivalence string. */
  function describeEnergy(wh) {
    if (!Number.isFinite(wh) || wh <= 0) return "";
    if (wh < 2) {
      return `≈ ${n(wh * (60 / ENERGY.LED_BULB_W))} min of a 10 W LED bulb`;
    }
    if (wh < ENERGY.PHONE_CHARGE_WH) {
      return `≈ ${Math.round((wh / ENERGY.PHONE_CHARGE_WH) * 100)}% of a smartphone charge`;
    }
    if (wh < 600) {
      return `≈ ${n(wh / ENERGY.PHONE_CHARGE_WH)} smartphone full charges`;
    }
    return `≈ ${n(wh / ENERGY.LAPTOP_CHARGE_WH)} laptop charges (60 Wh each)`;
  }

  global.LLMTrackerEquivalents = { describeWater, describeEnergy, WATER, ENERGY };
})(window);
