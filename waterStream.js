/**
 * waterStream.js — Ambient water-depletion visualization (vanilla port).
 *
 * Canvas-rendered vertical water stream that depletes from full flow
 * (100%) to sparse droplets (0%). Loaded ONLY in the popup (script tag
 * in popup.html); it is pure rendering — no storage access, no network.
 *
 * USAGE
 *   const stream = LLMTrackerWaterStream.create(containerEl, {
 *     width: 76, height: 168, theme: "dark", showScale: true
 *   });
 *   stream.update({ level: 80, intensity: 1, usedMl: 52.4, coolingL: 0.094 });
 *   stream.destroy(); // on teardown
 *
 * DEPLETION STATES (blended continuously via smoothstep — no snapping):
 *   100–75  full, steady flow
 *    75–40  reduced thickness, softer flow
 *    40–15  thin stream with travelling breaks
 *    15–0   stream fades out; sparse droplets, near-still
 *
 * DESIGN / TONE CONSTRAINTS (intentional):
 *   • No red, no alerts — "empty" reads as stillness, not alarm.
 *   • Tooltip is purely informational measurements.
 *   • Glow uses layered translucent fills, NOT ctx.shadowBlur (which
 *     forces a gaussian filter pass every frame — too expensive for an
 *     always-on ambient element in a popup).
 *
 * The level/intensity values shown are driven by heuristic estimates
 * (see storage.js disclaimers) — this widget visualizes those estimates,
 * it does not measure anything.
 */

(function (global) {
  "use strict";

  // ── Math helpers ───────────────────────────────────────────────────

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  // Hermite smoothstep — eases boundaries between depletion states.
  const smooth = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };

  /** Continuous level (0–100) → visual parameters. */
  function depletionProfile(level) {
    const L = clamp(level, 0, 100);
    return {
      widthFactor:
        0.02 +
        0.05 * smooth(8, 15, L) +
        0.07 * smooth(15, 40, L) +
        0.08 * smooth(40, 75, L) +
        0.06 * smooth(75, 100, L),
      breakAmount: 1 - smooth(15, 40, L),
      streamAlpha: smooth(6, 16, L),
      dropletRate:
        L < 15 ? lerp(0.15, 2.2, L / 15) : 2.2 * (1 - smooth(15, 42, L)),
      speedFactor: 0.35 + 0.65 * smooth(0, 100, L)
    };
  }

  // ── Theme tokens (matched to the popup's slate palette) ────────────

  const THEMES = {
    dark: {
      waterCore: "hsla(197, 80%, 64%, 0.55)",
      waterEdge: "hsla(197, 80%, 64%, 0.16)",
      glow: "hsla(192, 88%, 68%, 0.12)",
      droplet: "hsla(197, 80%, 68%, 0.70)",
      pool: "hsla(192, 88%, 66%, 0.16)",
      tick: "rgba(231, 236, 241, 0.14)",
      tickMajor: "rgba(231, 236, 241, 0.28)"
    },
    light: {
      waterCore: "hsla(207, 72%, 50%, 0.55)",
      waterEdge: "hsla(207, 72%, 50%, 0.18)",
      glow: "hsla(199, 80%, 62%, 0.14)",
      droplet: "hsla(207, 72%, 48%, 0.65)",
      pool: "hsla(199, 80%, 60%, 0.20)",
      tick: "rgba(28, 39, 51, 0.18)",
      tickMajor: "rgba(28, 39, 51, 0.32)"
    }
  };

  // ── Factory ────────────────────────────────────────────────────────

  function create(container, opts = {}) {
    const width = opts.width || 76;
    const height = opts.height || 168;
    const showScale = opts.showScale !== false;
    let theme = opts.theme === "light" ? "light" : "dark";

    // Driven state — set via update(); the rAF loop only reads it.
    let level = clamp(opts.level ?? 100, 0, 100);
    let intensity = clamp(opts.intensity ?? 1, 0, 2);
    let usedMl = opts.usedMl ?? 0;
    let coolingL = opts.coolingL ?? 0;

    // ── DOM scaffolding ──────────────────────────────────────────────

    const root = document.createElement("div");
    root.className = "ws-root";
    root.setAttribute("role", "img");
    root.tabIndex = 0;

    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    canvas.style.display = "block";

    const tooltip = document.createElement("div");
    tooltip.className = "ws-tooltip hidden";
    tooltip.setAttribute("role", "tooltip");

    root.appendChild(canvas);
    root.appendChild(tooltip);
    container.appendChild(root);

    // Tooltip on hover / focus / tap — informational measurements only.
    const show = () => tooltip.classList.remove("hidden");
    const hide = () => tooltip.classList.add("hidden");
    root.addEventListener("mouseenter", show);
    root.addEventListener("mouseleave", hide);
    root.addEventListener("focus", show);
    root.addEventListener("blur", hide);
    root.addEventListener("touchstart", () => tooltip.classList.toggle("hidden"), { passive: true });

    function refreshText() {
      tooltip.innerHTML = ""; // rebuilt from numbers only — no user content
      const l1 = document.createElement("div");
      l1.textContent = `Estimated water use: ${usedMl.toFixed(1)} ml`;
      const l2 = document.createElement("div");
      l2.className = "ws-tooltip-sub";
      l2.textContent = `Cooling equivalent: ${coolingL.toFixed(3)} L (datacenter estimate)`;
      tooltip.appendChild(l1);
      tooltip.appendChild(l2);
      root.setAttribute(
        "aria-label",
        `Water visualization. Estimated water use ${usedMl.toFixed(0)} millilitres. Remaining ${level.toFixed(0)} percent of daily reference.`
      );
    }
    refreshText();

    // ── Canvas setup (DPR-aware, capped at 2× to limit fill cost) ────

    const ctx = canvas.getContext("2d");
    const dpr = Math.min(global.devicePixelRatio || 1, 2);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const reducedMotion =
      global.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    // ── Animation state ──────────────────────────────────────────────

    const droplets = []; // { x, y, vy, r, wobble }
    let time = 0;
    let lastTs = 0;
    let raf = 0;
    let running = false;
    let destroyed = false;

    // ── Frame renderer ───────────────────────────────────────────────

    function drawFrame(t) {
      const P = depletionProfile(level);
      const C = THEMES[theme];
      const W = width, H = height;
      const cx = W * 0.5;
      const topY = 4;
      const poolY = H - 12;

      ctx.clearRect(0, 0, W, H);

      // Burette-style tick scale: a fixed 0–100 reference the depleting
      // stream reads against — structure, not decoration.
      if (showScale) {
        ctx.lineWidth = 1;
        for (let i = 0; i <= 10; i++) {
          const y = lerp(topY + 3, poolY - 3, i / 10);
          const major = i % 5 === 0;
          ctx.strokeStyle = major ? C.tickMajor : C.tick;
          ctx.beginPath();
          ctx.moveTo(4, y);
          ctx.lineTo(major ? 13 : 9, y);
          ctx.stroke();
        }
      }

      const baseHalf = W * P.widthFactor;
      const speed = P.speedFactor * intensity;

      // Stream body: left/right edges sampled slice-by-slice; width
      // breathes with two slow sine fields travelling downward —
      // gravity-flavoured flow without particle noise.
      if (P.streamAlpha > 0.01 && baseHalf > 0.4) {
        const step = 4;
        const edgesL = [], edgesR = [];
        for (let y = topY; y <= poolY; y += step) {
          const u = (y - topY) / (poolY - topY);
          const ripple =
            0.18 * Math.sin(y * 0.045 - t * 2.4 * speed) +
            0.10 * Math.sin(y * 0.11 - t * 3.9 * speed + 1.7);
          const half = baseHalf * (1 + ripple) * lerp(1, 0.78, u); // taper: gravity stretch
          edgesL.push([cx - half, y]);
          edgesR.push([cx + half, y]);
        }

        const fillStream = (scale, color) => {
          ctx.beginPath();
          edgesL.forEach(([x, y], i) => {
            const sx = cx + (x - cx) * scale;
            i === 0 ? ctx.moveTo(sx, y) : ctx.lineTo(sx, y);
          });
          for (let i = edgesR.length - 1; i >= 0; i--) {
            const [x, y] = edgesR[i];
            ctx.lineTo(cx + (x - cx) * scale, y);
          }
          ctx.closePath();
          ctx.fillStyle = color;
          ctx.fill();
        };

        ctx.save();
        ctx.globalAlpha = P.streamAlpha;
        fillStream(2.6, C.glow);      // outer glow pass
        fillStream(1.7, C.waterEdge); // inner glow pass
        const grad = ctx.createLinearGradient(0, topY, 0, poolY);
        grad.addColorStop(0, C.waterEdge);
        grad.addColorStop(0.25, C.waterCore);
        grad.addColorStop(1, C.waterCore);
        fillStream(1, grad);          // translucent core
        ctx.restore();

        // Intermittent breaks (40→15%): soft horizontal bands erased
        // with destination-out travel downward, detaching the stream
        // into falling segments.
        if (P.breakAmount > 0.02) {
          ctx.save();
          ctx.globalCompositeOperation = "destination-out";
          for (let b = 0; b < 3; b++) {
            const phase =
              ((t * (28 + b * 9) * Math.max(speed, 0.15) + b * 137) %
                (poolY - topY + 60)) - 30;
            const y = topY + phase;
            const bandH = lerp(6, 24, P.breakAmount);
            const g = ctx.createLinearGradient(0, y - bandH, 0, y + bandH);
            g.addColorStop(0, "rgba(0,0,0,0)");
            g.addColorStop(0.5, `rgba(0,0,0,${0.95 * P.breakAmount})`);
            g.addColorStop(1, "rgba(0,0,0,0)");
            ctx.fillStyle = g;
            ctx.fillRect(0, y - bandH, W, bandH * 2);
          }
          ctx.restore();
        }
      }

      // Droplets — sparse, slightly elongated while falling fast
      // (reads as water, not confetti).
      ctx.fillStyle = C.droplet;
      for (const d of droplets) {
        const stretch = clamp(1 + d.vy * 0.004, 1, 1.8);
        ctx.beginPath();
        ctx.ellipse(d.x, d.y, d.r, d.r * stretch, 0, 0, Math.PI * 2);
        ctx.fill();
      }

      // Impact pool: faint ellipse where the flow lands; size tracks
      // current flow so the bottom stays visually grounded.
      const poolW = lerp(3, W * 0.34, P.widthFactor * 6 * P.streamAlpha + 0.05);
      ctx.save();
      ctx.globalAlpha = clamp(P.streamAlpha + P.dropletRate * 0.1, 0.08, 1);
      const pg = ctx.createRadialGradient(cx, poolY + 3, 1, cx, poolY + 3, poolW);
      pg.addColorStop(0, C.pool);
      pg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = pg;
      ctx.beginPath();
      ctx.ellipse(cx, poolY + 3, poolW, 4, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // ── rAF loop ─────────────────────────────────────────────────────

    function tick(ts) {
      if (!running || destroyed) return;
      const dt = clamp((ts - (lastTs || ts)) / 1000, 0, 0.05); // clamp: no fast-forward after a stall
      lastTs = ts;
      time += dt;

      // Droplet population: spawn / fall / cull.
      const P = depletionProfile(level);
      if (Math.random() < P.dropletRate * intensity * dt && droplets.length < 20) {
        droplets.push({
          x: width * 0.5 + (Math.random() - 0.5) * width * 0.12,
          y: 6,
          vy: 12 + Math.random() * 18,
          r: 1.1 + Math.random() * 1.5,
          wobble: Math.random() * Math.PI * 2
        });
      }
      const g = 420; // px/s² — scaled, eased gravity (not physically literal)
      for (let i = droplets.length - 1; i >= 0; i--) {
        const d = droplets[i];
        d.vy += g * dt;
        d.y += d.vy * dt * (0.5 + 0.5 * intensity);
        d.x += Math.sin(time * 3 + d.wobble) * 0.08;
        if (d.y > height - 10) droplets.splice(i, 1);
      }

      drawFrame(time);
      raf = requestAnimationFrame(tick);
    }

    function start() {
      if (destroyed) return;
      if (reducedMotion) {
        // Accessibility: one static frame. Depletion state stays legible
        // from thickness + breaks alone.
        drawFrame(0);
        return;
      }
      if (!running) {
        running = true;
        lastTs = 0;
        raf = requestAnimationFrame(tick);
      }
    }

    function stop() {
      running = false;
      cancelAnimationFrame(raf);
    }

    // Popups don't really background, but be a good citizen anyway.
    const onVis = () => (document.hidden ? stop() : start());
    document.addEventListener("visibilitychange", onVis);

    start();

    // ── Public handle ────────────────────────────────────────────────

    return {
      /** Update driven values; rendering picks them up next frame. */
      update({ level: l, intensity: i, usedMl: ml, coolingL: cl, theme: th } = {}) {
        if (typeof l === "number") level = clamp(l, 0, 100);
        if (typeof i === "number") intensity = clamp(i, 0, 2);
        if (typeof ml === "number") usedMl = ml;
        if (typeof cl === "number") coolingL = cl;
        if (th && THEMES[th]) theme = th;
        refreshText();
        if (reducedMotion) drawFrame(0); // static frame still reflects new state
      },
      destroy() {
        destroyed = true;
        stop();
        document.removeEventListener("visibilitychange", onVis);
        root.remove();
      }
    };
  }

  global.LLMTrackerWaterStream = { create };
})(window);
