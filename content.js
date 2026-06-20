/**
 * content.js — Auto-detection content script.
 *
 * Runs on chat.openai.com / chatgpt.com, claude.ai, gemini.google.com
 * (see manifest.json). storage.js is injected first, so the global
 * `LLMTrackerStorage` is available here.
 *
 * FLOW
 *  1. Capture the prompt text the moment the user submits (send-button
 *     click or Enter-without-Shift in the composer).
 *  2. Start a MutationObserver on the chat container. While the model is
 *     streaming, mutations fire continuously; we treat "no mutations for
 *     RESPONSE_QUIET_MS" as response completion (debounced detection).
 *  3. Read the last assistant message from the DOM, log one entry via the
 *     shared LLMTrackerStorage.addLogEntry(), then disconnect.
 *
 * ─────────────────────────────────────────────────────────────────────
 * DOM DETECTION RISKS — READ BEFORE MAINTAINING:
 *
 * All three sites are React/Angular SPAs whose class names and data
 * attributes change without notice. Every selector below is therefore:
 *   • an ORDERED FALLBACK LIST (first match wins), and
 *   • wrapped in try/catch — a broken selector must never break the page.
 *
 * Known brittleness:
 *   • ChatGPT periodically renames data-testid attributes and moved from
 *     chat.openai.com to chatgpt.com.
 *   • Claude's composer is a ProseMirror contenteditable, not a textarea;
 *     class names are Tailwind-generated and unstable. data-testid /
 *     aria-label hooks are the most durable.
 *   • Gemini uses Angular custom elements (<message-content>, <rich-
 *     textarea>) — relatively stable, but aria-labels are localized, so
 *     aria-based selectors fail on non-English UIs.
 *
 * HOW TO UPDATE SELECTORS WHEN A SITE CHANGES:
 *   1. Open DevTools on the chat page, inspect the composer / send button
 *      / an assistant message bubble.
 *   2. Prefer, in order: data-testid → aria-* → custom element tag →
 *      semantic role → class names (last resort, most fragile).
 *   3. Append the new selector to the FRONT of the relevant array in
 *      SITE_CONFIGS below. Keep old ones as fallbacks.
 *
 * If detection silently stops working, nothing breaks — the extension
 * just stops logging on that site until selectors are refreshed. Manual
 * entry always remains available.
 * ─────────────────────────────────────────────────────────────────────
 *
 * NON-INTRUSIVENESS GUARANTEES:
 *   • Passive event listeners only; we never preventDefault/stopPropagation.
 *   • No DOM writes — read-only scraping.
 *   • MutationObserver only attached AFTER a submission, disconnected
 *     after completion or timeout, so idle pages carry zero observer cost.
 *   • All text extraction happens inside debounced callbacks, never in
 *     keystroke handlers, so typing latency is unaffected.
 */

(function () {
  "use strict";

  if (!self.LLMTrackerStorage) {
    // storage.js failed to load — fail silently, never disturb the page.
    return;
  }
  const Store = self.LLMTrackerStorage;

  // ── Tunables ───────────────────────────────────────────────────────

  const RESPONSE_QUIET_MS = 2500;   // ms of mutation silence ⇒ "stream done"
  const RESPONSE_TIMEOUT_MS = 180000; // give up waiting after 3 minutes
  const DUPLICATE_WINDOW_MS = 4000; // ignore identical prompt submits within 4s
  const SUBMIT_SETTLE_MS = 150;     // tiny delay so frameworks finish their tick

  // ── Per-site selector configuration (ordered fallbacks) ────────────

  const SITE_CONFIGS = {
    "chat.openai.com": chatGPTConfig(),
    "chatgpt.com": chatGPTConfig(),
    "claude.ai": {
      siteLabel: "claude.ai",
      model: "large",
      inputSelectors: [
        'div[contenteditable="true"].ProseMirror',
        'div[contenteditable="true"][translate="no"]',
        'div[contenteditable="true"]'
      ],
      sendButtonSelectors: [
        'button[aria-label="Send message"]',
        'button[aria-label*="Send"]',
        'button[data-testid="send-button"]'
      ],
      assistantMessageSelectors: [
        '[data-testid="assistant-message"]',
        'div[data-is-streaming]',
        '.font-claude-message',          // legacy class, kept as fallback
        '.font-claude-response'
      ],
      // Claude's model picker button shows the active model name.
      modelNameSelectors: [
        '[data-testid="model-selector-dropdown"]',
        'button[aria-haspopup="menu"] .whitespace-nowrap'
      ],
      chatContainerSelectors: ['main', 'body']
    },
    "gemini.google.com": {
      siteLabel: "gemini.google.com",
      model: "large",
      inputSelectors: [
        'rich-textarea .ql-editor',
        '.ql-editor[contenteditable="true"]',
        'div[contenteditable="true"]'
      ],
      sendButtonSelectors: [
        'button[aria-label="Send message"]', // NOTE: localized; fails on non-EN UI
        'button[aria-label*="Send"]',
        '.send-button',
        'button.send-button-container'
      ],
      assistantMessageSelectors: [
        'message-content',
        '.model-response-text',
        'model-response'
      ],
      // Gemini's mode switcher shows e.g. "2.5 Flash" / "2.5 Pro".
      modelNameSelectors: [
        'bard-mode-switcher button',
        '[data-test-id="bard-mode-menu-button"]',
        '.current-mode-title'
      ],
      chatContainerSelectors: ['main', 'body']
    }
  };

  function chatGPTConfig() {
    return {
      siteLabel: "chat.openai.com",
      model: "large",
      inputSelectors: [
        '#prompt-textarea',                       // contenteditable div (current)
        'textarea[data-testid="prompt-textarea"]',// older textarea variant
        'form textarea'
      ],
      sendButtonSelectors: [
        'button[data-testid="send-button"]',
        'button[data-testid="composer-send-button"]',
        'button[aria-label="Send prompt"]',
        'button[aria-label*="Send"]'
      ],
      assistantMessageSelectors: [
        '[data-message-author-role="assistant"]',
        '.markdown.prose'
      ],
      // ChatGPT's model switcher button text, e.g. "ChatGPT 4o".
      modelNameSelectors: [
        'button[data-testid="model-switcher-dropdown-button"]',
        '[data-testid="model-switcher-dropdown-button"] span'
      ],
      chatContainerSelectors: ['main', 'body']
    };
  }

  const config = SITE_CONFIGS[location.hostname];
  if (!config) return; // not a supported site (shouldn't happen given manifest)

  // ── State ──────────────────────────────────────────────────────────

  let pendingPrompt = null;        // prompt text awaiting a response
  let pendingSince = 0;
  let observer = null;
  let quietTimer = null;
  let timeoutTimer = null;
  let lastLoggedKey = "";          // dedup: prompt+minute bucket
  let lastSubmitText = "";
  let lastSubmitAt = 0;

  // ── Safe DOM helpers (every DOM touch goes through these) ──────────

  function safeQuery(selectors, root = document) {
    for (const sel of selectors) {
      try {
        const el = root.querySelector(sel);
        if (el) return el;
      } catch (_) { /* invalid selector or detached root — try next */ }
    }
    return null;
  }

  function safeQueryAll(selectors, root = document) {
    for (const sel of selectors) {
      try {
        const els = root.querySelectorAll(sel);
        if (els && els.length) return Array.from(els);
      } catch (_) { /* try next fallback */ }
    }
    return [];
  }

  function extractText(el) {
    try {
      if (!el) return "";
      // contenteditable divs and rendered messages: innerText preserves
      // line breaks better than textContent; fall back if it throws.
      return (el.value !== undefined ? el.value : el.innerText || el.textContent || "").trim();
    } catch (_) {
      return "";
    }
  }

  // ── Submission detection ───────────────────────────────────────────

  /**
   * Reads the composer text right now. Called synchronously at submit
   * time, because the site clears the composer immediately afterwards.
   */
  function readComposerText() {
    const input = safeQuery(config.inputSelectors);
    return extractText(input);
  }

  function handlePotentialSubmit(promptText) {
    try {
      if (!promptText) return;

      // Debounce duplicate triggers: Enter keydown AND a click handler can
      // both fire for one submission, or users double-click send.
      const now = Date.now();
      if (promptText === lastSubmitText && now - lastSubmitAt < DUPLICATE_WINDOW_MS) {
        return;
      }
      lastSubmitText = promptText;
      lastSubmitAt = now;

      Store.isTrackingEnabled().then((enabled) => {
        if (!enabled) return;
        pendingPrompt = promptText;
        pendingSince = Date.now();
        startResponseObserver();
      });
    } catch (err) {
      console.warn("[LLM Tracker] submit handling failed:", err);
    }
  }

  // Click path: send button (capture phase, passive — we never block the click).
  document.addEventListener(
    "click",
    (ev) => {
      try {
        const target = ev.target;
        if (!(target instanceof Element)) return;
        for (const sel of config.sendButtonSelectors) {
          try {
            if (target.closest(sel)) {
              // Read composer BEFORE the site clears it. A micro-delay is
              // unnecessary here since click handlers run before React's
              // state flush in practice — but we read synchronously to be safe.
              const text = readComposerText();
              handlePotentialSubmit(text);
              return;
            }
          } catch (_) { /* bad selector — try next */ }
        }
      } catch (_) { /* never let our handler throw into the page */ }
    },
    { capture: true, passive: true }
  );

  // Keyboard path: Enter without Shift inside the composer.
  document.addEventListener(
    "keydown",
    (ev) => {
      try {
        if (ev.key !== "Enter" || ev.shiftKey || ev.isComposing) return;
        const target = ev.target;
        if (!(target instanceof Element)) return;
        const inComposer = config.inputSelectors.some((sel) => {
          try { return target.closest(sel); } catch (_) { return false; }
        });
        if (!inComposer) return;
        // Read the text synchronously — after this tick the composer clears.
        const text = readComposerText() || extractText(target);
        // Small settle delay before arming the observer (lets the SPA
        // append the user message node first), but the prompt text itself
        // was already captured above.
        setTimeout(() => handlePotentialSubmit(text), SUBMIT_SETTLE_MS);
      } catch (_) { /* swallow — non-intrusive guarantee */ }
    },
    { capture: true, passive: true }
  );

  // ── Response detection (debounced MutationObserver) ────────────────

  function startResponseObserver() {
    stopResponseObserver(); // reset any previous wait

    const container = safeQuery(config.chatContainerSelectors) || document.body;

    try {
      observer = new MutationObserver(() => {
        // Streaming responses mutate the DOM many times per second.
        // Each burst resets the quiet timer; when the timer finally
        // fires, the stream has been silent for RESPONSE_QUIET_MS and we
        // consider the response complete. This debouncing is what
        // prevents duplicate / partial logs.
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(finalizeResponse, RESPONSE_QUIET_MS);
      });
      observer.observe(container, {
        childList: true,
        subtree: true,
        characterData: true
      });
    } catch (err) {
      console.warn("[LLM Tracker] observer failed to start:", err);
      observer = null;
      return;
    }

    // Arm an initial quiet timer too, in case the response is so fast
    // (or fails so fast) that few mutations occur after we attach.
    quietTimer = setTimeout(finalizeResponse, RESPONSE_QUIET_MS * 2);

    // Hard timeout: never observe forever (battery / perf hygiene).
    timeoutTimer = setTimeout(() => {
      console.warn("[LLM Tracker] response wait timed out; logging prompt-only entry.");
      finalizeResponse();
    }, RESPONSE_TIMEOUT_MS);
  }

  function stopResponseObserver() {
    try { if (observer) observer.disconnect(); } catch (_) {}
    observer = null;
    if (quietTimer) clearTimeout(quietTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    quietTimer = null;
    timeoutTimer = null;
  }

  function getLastAssistantNode() {
    const nodes = safeQueryAll(config.assistantMessageSelectors);
    return nodes.length ? nodes[nodes.length - 1] : null;
  }

  /**
   * Best-effort model name from the page's model picker button
   * (e.g. "GPT-4o", "Claude Sonnet", "2.5 Flash"). Returns "" if the
   * picker can't be found — never blocks logging.
   */
  function detectModelName() {
    const el = safeQuery(config.modelNameSelectors || []);
    const raw = extractText(el);
    // Picker buttons sometimes include extra text; keep it short.
    return raw ? raw.split("\n")[0].slice(0, 60) : "";
  }

  /**
   * Maps a detected model NAME to our energy tier (Jegham et al.
   * benchmark classes — see storage.js ENERGY MODEL block):
   *
   *   reasoning — o1/o3, DeepSeek-R1, "thinking/extended" modes.
   *               Flat 33 Wh/query: these burn thousands of hidden
   *               thinking tokens, so visible-token math undercounts.
   *   small     — efficient tier (0.42 Wh/1K): 4o, Flash, Haiku, minis.
   *   large     — heavy tier (0.80 Wh/1K): Sonnet, Opus, Pro/Ultra, 70B+.
   *   medium    — benchmark default average (0.50 Wh/1K) when the name
   *               is unknown or undetectable.
   */
  function classifyModelName(name) {
    const n = (name || "").toLowerCase();
    if (!n) return "medium";
    // Reasoning first — "o1-mini" must classify as reasoning, not mini.
    if (/\bo[134]\b|o[134]-|deepseek-?r1|\br1\b|reason|think|extended/.test(n)) return "reasoning";
    if (/mini|flash|haiku|nano|lite|tiny|instant|4o/.test(n)) return "small";
    if (/sonnet|opus|ultra|\bpro\b|70b|405b|gpt-4(?!o)|gpt-5/.test(n)) return "large";
    return "medium";
  }

  /**
   * Counts GENERATED images inside an assistant message.
   *
   * WHY DOM COUNTING (not network interception): in Manifest V3,
   * chrome.webRequest / declarativeNetRequest can see request METADATA
   * only — response bodies are not readable, so the backend JSON (model
   * name, server token counts, image flags) is inaccessible from those
   * APIs. Reading bodies would require injecting a MAIN-world script
   * that monkey-patches window.fetch, which is far more brittle and
   * widens the extension's privacy surface. DOM counting keeps the
   * existing read-only architecture.
   *
   * FILTERING: chat UIs are full of <img> elements that are NOT
   * generated content (avatars, icons, uploaded-file thumbnails). We
   * filter by rendered size (generated images are large) and skip
   * obvious icon sources. Imperfect — counts may occasionally miss or
   * over-count; per-image cost is a heuristic anyway.
   */
  function countGeneratedImages(node) {
    try {
      if (!node) return 0;
      const imgs = node.querySelectorAll("img");
      let count = 0;
      for (const img of imgs) {
        try {
          // naturalWidth is 0 while an image is still downloading (the
          // stream-quiet window can fire before pixels arrive), so fall
          // back to the layout box the UI reserved for it.
          const rect = img.getBoundingClientRect();
          const w = img.naturalWidth || rect.width || img.width || 0;
          const h = img.naturalHeight || rect.height || img.height || 0;
          const src = img.currentSrc || img.src || "";
          if (w < 200 || h < 200) continue;            // avatars / icons / emoji
          if (src.startsWith("data:image/svg")) continue; // inline UI art
          count++;
        } catch (_) { /* detached img — skip */ }
      }
      return count;
    } catch (_) {
      return 0;
    }
  }

  function finalizeResponse() {
    try {
      stopResponseObserver();
      if (!pendingPrompt) return;

      const prompt = pendingPrompt;
      pendingPrompt = null;

      const node = getLastAssistantNode();
      const response = extractText(node);
      const images = countGeneratedImages(node);
      const modelName = detectModelName();

      // Dedup safety net: same prompt finalized twice within a minute
      // (e.g. observer restarted by a stray click) is dropped.
      const key = prompt.slice(0, 200) + "|" + Math.floor(Date.now() / 60000);
      if (key === lastLoggedKey) return;
      lastLoggedKey = key;

      Store.addLogEntry({
        site: config.siteLabel,
        source_type: "auto",
        // Size class refined by the detected model name when available
        // (e.g. "4o mini" → medium factor instead of large).
        model: classifyModelName(modelName),
        model_name: modelName,
        prompt: prompt,
        response: response,
        images: images
        // tokens / energy / water are derived inside addLogEntry —
        // single source of truth for all estimation math. Image energy
        // is a flat per-image cost added there (diffusion cost doesn't
        // scale with text length).
      }).then((rec) => {
        if (rec) {
          console.debug(
            `[LLM Tracker] logged ~${rec.tokens} tokens` +
            (rec.images ? ` + ${rec.images} image(s)` : "") +
            `, ~${rec.energy_wh} Wh, ~${rec.water_ml} mL (heuristic estimates)`
          );
        }
      });
    } catch (err) {
      console.warn("[LLM Tracker] finalize failed:", err);
    }
  }

  // SPA navigations (pushState) can replace the chat container; our
  // observer is per-submission so no special handling is needed, but we
  // clean up on page hide to be a good citizen.
  window.addEventListener("pagehide", stopResponseObserver, { passive: true });
})();
