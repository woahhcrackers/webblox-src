// Client-side performance layer. Loaded before the engine, because the WebGL context is
// created by WasmPlayer.js and its attributes cannot be changed afterwards.
//
// Three things happen here:
//   1. the context is created with attributes that match a full-screen game rather than a
//      default web page (no MSAA, no alpha compositing, discrete GPU);
//   2. frame times are sampled and exposed, so any change can be argued with a number;
//   3. render resolution adapts to the measured frame time, live, via the engine's own
//      getEffectiveDevicePixelRatio hook.
//
// URL switches: ?msaa=1 ?alpha=1 ?desync=1 ?adaptive=0 ?scale=0.75 ?hud=1
(() => {
  'use strict';

  const params = new URLSearchParams(location.search);
  const flag = (name, fallback) => {
    const v = params.get(name);
    if (v === null) return fallback;
    return !/^(0|false|no|off)$/i.test(v);
  };
  const num = (name, fallback) => {
    const v = parseFloat(params.get(name));
    return Number.isFinite(v) ? v : fallback;
  };

  // --- 1. context attributes -------------------------------------------------
  // WasmPlayer creates the context itself with `{powerPreference:'high-performance'}` and
  // every other attribute at its default. The engine's own requested attributes are then
  // discarded, because a canvas keeps the context it was first given. Defaults cost real
  // fill rate here: antialias:true allocates a multisampled backbuffer that is resolved
  // every frame, and alpha:true makes the compositor blend the full-screen canvas with the
  // page underneath it. Both are pure overhead for a game that covers the whole viewport.
  const FORCED = {
    powerPreference: 'high-performance',
    antialias: flag('msaa', false),
    alpha: flag('alpha', false),
    premultipliedAlpha: false,
    depth: true,
    stencil: false,
    preserveDrawingBuffer: false,
    desynchronized: flag('desync', false),
    failIfMajorPerformanceCaveat: false,
  };

  const nativeGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function getContext(type, attrs) {
    if (type !== 'webgl2' || this.id !== 'canvas') {
      return nativeGetContext.call(this, type, attrs);
    }
    return nativeGetContext.call(this, type, { ...(attrs || {}), ...FORCED });
  };

  // --- 2. frame sampling -----------------------------------------------------
  const SAMPLE_LIMIT = 360;          // ~6 s at 60 fps
  const samples = new Float32Array(SAMPLE_LIMIT);
  let sampleCount = 0;
  let sampleHead = 0;
  let lastFrameAt = 0;
  let firstFrameAt = 0;

  function pushSample(ms) {
    samples[sampleHead] = ms;
    sampleHead = (sampleHead + 1) % SAMPLE_LIMIT;
    if (sampleCount < SAMPLE_LIMIT) sampleCount++;
  }

  function percentile(p) {
    if (!sampleCount) return 0;
    const copy = Array.prototype.slice.call(samples, 0, sampleCount).sort((a, b) => a - b);
    return copy[Math.min(copy.length - 1, Math.floor(copy.length * p))];
  }

  function frameLoop(ts) {
    if (lastFrameAt) {
      const dt = ts - lastFrameAt;
      // A gap over a second is a tab switch or a debugger pause, not a frame.
      if (dt > 0 && dt < 1000) pushSample(dt);
    } else {
      firstFrameAt = ts;
    }
    lastFrameAt = ts;
    requestAnimationFrame(frameLoop);
  }
  requestAnimationFrame(frameLoop);

  // --- 3. adaptive resolution ------------------------------------------------
  // WasmPlayer exposes the ratio as a plain property on the engine's Module object:
  //   m.getEffectiveDevicePixelRatio = () => Math.min(devicePixelRatio, cap) * renderScale
  // and applyPendingResize() re-reads it whenever the canvas' ResizeObserver fires. Replacing
  // that property therefore changes render resolution without touching the engine.
  const canvas = document.getElementById('canvas');
  const pinned = num('scale', null);
  const adaptive = flag('adaptive', true) && pinned === null;
  const MIN_RATIO = 0.5;
  const MAX_RATIO = 1.31;      // the engine's own cap for non-mobile clients
  const TARGET_MS = 16.7;      // 60 fps
  const STORE_KEY = 'local.renderRatio';

  let ratio = pinned !== null ? clamp(pinned, MIN_RATIO, 2) : clamp(Number(localStorage.getItem(STORE_KEY)) || 0, 0, 2);
  let capRatio = Math.min(window.devicePixelRatio || 1, MAX_RATIO);
  let installed = false;
  let lastChangeAt = 0;
  let stableWindows = 0;
  let resizeNudgePending = false;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  // The ResizeObserver the engine watches fires on content-box changes. One pixel of padding
  // is invisible but is enough to make it re-evaluate the ratio and resize the backbuffer.
  function nudgeResize() {
    if (!canvas || resizeNudgePending) return;
    resizeNudgePending = true;
    const had = canvas.style.paddingRight;
    canvas.style.paddingRight = '1px';
    requestAnimationFrame(() => requestAnimationFrame(() => {
      canvas.style.paddingRight = had;
      resizeNudgePending = false;
    }));
  }

  function installRatioHook() {
    const M = window.Module;
    if (!M || typeof M.getEffectiveDevicePixelRatio !== 'function') return false;
    const base = M.getEffectiveDevicePixelRatio();
    if (!(base > 0)) return false;
    capRatio = Math.min(base, window.devicePixelRatio || 1, MAX_RATIO);
    if (!ratio) ratio = capRatio;
    ratio = clamp(ratio, MIN_RATIO, capRatio);
    M.getEffectiveDevicePixelRatio = () => ratio;
    installed = true;
    if (Math.abs(ratio - base) > 0.01) nudgeResize();
    return true;
  }

  const hookPoll = setInterval(() => {
    if (installRatioHook()) clearInterval(hookPoll);
  }, 200);
  setTimeout(() => clearInterval(hookPoll), 60000);

  // One decision per second, with hysteresis so it does not oscillate around the target.
  const governor = setInterval(() => {
    if (!adaptive || !installed || sampleCount < 60) return;
    if (performance.now() - firstFrameAt < 4000) return;   // asset streaming + shader compile
    if (performance.now() - lastChangeAt < 1200) return;

    const p95 = percentile(0.95);
    if (p95 > TARGET_MS * 1.12 && ratio > MIN_RATIO) {
      ratio = clamp(ratio * 0.85, MIN_RATIO, capRatio);
      stableWindows = 0;
      apply('down', p95);
    } else if (p95 < TARGET_MS * 0.7) {
      // Only climb back after several comfortable windows in a row.
      if (++stableWindows >= 3 && ratio < capRatio) {
        ratio = clamp(ratio * 1.06, MIN_RATIO, capRatio);
        stableWindows = 0;
        apply('up', p95);
      }
    } else {
      stableWindows = 0;
    }
  }, 1000);

  function apply(direction, p95) {
    lastChangeAt = performance.now();
    try {
      nudgeResize();
      localStorage.setItem(STORE_KEY, ratio.toFixed(3));
      console.log(`[perf] renderScale ${direction} -> ${ratio.toFixed(3)} (p95 ${p95.toFixed(1)}ms)`);
    } catch {}
  }

  // --- 4. reporting ----------------------------------------------------------
  function gpuInfo() {
    try {
      const gl = canvas && (canvas.getContext('webgl2') || null);
      if (!gl) return null;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        attributes: gl.getContextAttributes(),
      };
    } catch { return null; }
  }

  function report() {
    const frame = {
      fps: lastFrameAt ? +(1000 / Math.max(0.001, percentile(0.5))).toFixed(1) : 0,
      p50: +percentile(0.5).toFixed(2),
      p95: +percentile(0.95).toFixed(2),
      p99: +percentile(0.99).toFixed(2),
      // "1% low" as an FPS number: the slowest frames that still happen regularly.
      onePercentLowFps: percentile(0.99) ? +(1000 / percentile(0.99)).toFixed(1) : 0,
      samples: sampleCount,
    };
    const M = window.Module;
    let engineMs = null;
    try { engineMs = M && typeof M.get_render_time_ms === 'function' ? +M.get_render_time_ms().toFixed(2) : null; } catch {}
    return {
      frame,
      engineRenderMs: engineMs,
      renderRatio: +ratio.toFixed(3),
      capRatio: +capRatio.toFixed(3),
      devicePixelRatio: window.devicePixelRatio || 1,
      adaptive,
      installed,
      canvas: canvas ? { width: canvas.width, height: canvas.height, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight } : null,
      gpu: gpuInfo(),
      hardwareConcurrency: navigator.hardwareConcurrency,
      crossOriginIsolated: typeof self !== 'undefined' && self.crossOriginIsolated === true,
      sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    };
  }
  window.perfReport = report;
  window.perfReset = () => { sampleCount = 0; sampleHead = 0; };

  // --- 5. HUD ----------------------------------------------------------------
  if (flag('hud', false)) {
    const hud = document.createElement('div');
    hud.id = 'local-perf-hud';
    hud.style.cssText = [
      'position:fixed', 'left:8px', 'bottom:8px', 'z-index:200', 'pointer-events:none',
      'font:12px/1.4 ui-monospace,Consolas,monospace', 'color:#e9eef5',
      'background:rgba(10,16,24,.72)', 'padding:6px 9px', 'border-radius:6px',
      'white-space:pre', 'text-shadow:0 1px 2px rgba(0,0,0,.8)',
    ].join(';');
    const attach = () => {
      if (document.body) document.body.appendChild(hud);
      else requestAnimationFrame(attach);
    };
    attach();
    setInterval(() => {
      const r = report();
      hud.textContent =
        `${r.frame.fps.toFixed(0)} fps  p95 ${r.frame.p95.toFixed(1)}ms\n` +
        `engine ${r.engineRenderMs === null ? '—' : r.engineRenderMs.toFixed(2) + 'ms'}\n` +
        `ratio ${r.renderRatio}  ${r.canvas ? r.canvas.width + 'x' + r.canvas.height : ''}`;
    }, 250);
  }

  console.log('[perf] context forced:', JSON.stringify(FORCED));
  console.log('[perf] adaptive resolution:', adaptive ? 'on' : 'off', '| perfReport() for numbers');
})();
