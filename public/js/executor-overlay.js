// WebBlox Executor — in-game overlay
// Toggle: Insert key or floating button.  Execute: Ctrl+Enter.
(function () {
  'use strict';
  if (window.WEBLOX_MODE !== 'node') return;

  var STORE = 'webblox.exec';
  var visible = false;
  var lastTs = 0;

  function load() { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) { return {}; } }
  function save(p) { try { localStorage.setItem(STORE, JSON.stringify(Object.assign(load(), p))); } catch (e) {} }

  var state = load();
  if (state.lastTs) lastTs = state.lastTs;
  var wasExecuting = state.pendingReload;
  if (wasExecuting) save({ pendingReload: false });

  // ---- CSS ----
  var css = document.createElement('style');
  css.textContent = [
    '#exec-overlay{position:fixed;top:0;right:0;width:440px;height:100vh;',
    'background:rgba(14,14,16,0.96);border-left:1px solid #2a2a2a;',
    'display:none;flex-direction:column;z-index:10000;',
    'font-family:"Segoe UI",system-ui,sans-serif;color:#ccc;backdrop-filter:blur(10px)}',
    '#exec-overlay.open{display:flex}',
    '#exec-overlay *{box-sizing:border-box}',
    '.xh{padding:8px 12px;background:rgba(20,20,22,0.98);border-bottom:1px solid #2a2a2a;display:flex;align-items:center;gap:10px}',
    '.xh .xt{font-size:13px;font-weight:700;color:#ff4d6a;letter-spacing:.5px}',
    '.xh .xs{font-size:11px;padding:2px 8px;border-radius:8px;background:#2a2a0a;color:#eab308}',
    '.xh .xs.ok{background:#0a2a1a;color:#4ade80}',
    '.xh .xs.err{background:#2a0a0a;color:#f87171}',
    '.xh .xc{margin-left:auto;background:none;border:none;color:#666;font-size:20px;cursor:pointer;padding:0 4px;line-height:1}',
    '.xh .xc:hover{color:#fff}',
    '.xbody{flex:1;display:flex;flex-direction:column;min-height:0}',
    '#exec-ed{flex:1;width:100%;background:rgba(8,8,10,0.95);color:#d4d4d4;border:none;',
    'padding:10px 12px;font:13px/1.5 "Cascadia Code","Fira Code",Consolas,monospace;',
    'resize:none;outline:none;tab-size:2;-moz-tab-size:2}',
    '.xbar{padding:6px 10px;background:rgba(20,20,22,0.95);display:flex;gap:6px;align-items:center}',
    '.xbar button{padding:5px 16px;border:none;border-radius:4px;cursor:pointer;font-size:12px;font-weight:600}',
    '#exec-go{background:#ff4d6a;color:#fff}',
    '#exec-go:hover{background:#e0405a}',
    '#exec-go:disabled{opacity:.4;cursor:default}',
    '.xbar .xclr{background:#282828;color:#999}',
    '.xbar .xclr:hover{background:#333}',
    '.xbar .xhint{font-size:10px;color:#555;margin-left:auto}',
    '#exec-out{height:200px;overflow-y:auto;padding:6px 12px;',
    'font:12px/1.4 "Cascadia Code","Fira Code",Consolas,monospace;',
    'background:rgba(8,8,10,0.95);border-top:1px solid #222}',
    '#exec-out .l{padding:1px 0;white-space:pre-wrap;word-break:break-word}',
    '#exec-out .ok{color:#4ade80}',
    '#exec-out .err{color:#f87171}',
    '#exec-out .sys{color:#666;font-style:italic}',
    '#exec-out .ts{color:#444;margin-right:6px;font-size:11px}',
    '#exec-fab{position:fixed;bottom:14px;left:14px;width:38px;height:38px;border-radius:50%;',
    'background:rgba(255,77,106,0.85);color:#fff;border:2px solid rgba(255,77,106,0.3);',
    'cursor:pointer;z-index:9999;font-size:15px;display:grid;place-items:center;',
    'opacity:0.5;transition:opacity .2s,transform .15s}',
    '#exec-fab:hover{opacity:1;transform:scale(1.1)}',
    '#exec-fab.hide{display:none}',
  ].join('\n');
  document.head.appendChild(css);

  // ---- DOM ----
  var el = document.createElement('div');
  el.id = 'exec-overlay';
  el.innerHTML =
    '<div class="xh">' +
      '<span class="xt">WEBBLOX EXECUTOR</span>' +
      '<span class="xs" id="exec-st">idle</span>' +
      '<button class="xc" id="exec-x">&times;</button>' +
    '</div>' +
    '<div class="xbody">' +
      '<textarea id="exec-ed" spellcheck="false" placeholder="' +
        '-- Paste any script here, then Execute (Ctrl+Enter).\n' +
        '-- print() output appears below.\n\n' +
        'print(&quot;Hello from WebBlox!&quot;)\nprint(game.Players.LocalPlayer)"></textarea>' +
      '<div class="xbar">' +
        '<button id="exec-go">Execute</button>' +
        '<button class="xclr" id="exec-clr">Clear</button>' +
        '<span class="xhint">Ctrl+Enter | Insert to toggle</span>' +
      '</div>' +
      '<div id="exec-out"></div>' +
    '</div>';
  document.body.appendChild(el);

  var fab = document.createElement('button');
  fab.id = 'exec-fab';
  fab.title = 'Executor (Insert)';
  fab.textContent = '>​_';
  document.body.appendChild(fab);

  var ed  = document.getElementById('exec-ed');
  var out = document.getElementById('exec-out');
  var st  = document.getElementById('exec-st');
  var go  = document.getElementById('exec-go');

  if (state.code) ed.value = state.code;
  ed.addEventListener('input', function () { save({ code: ed.value }); });

  // ---- Show / Hide ----
  function show() {
    visible = true;
    el.classList.add('open');
    fab.classList.add('hide');
    try { document.exitPointerLock(); } catch (e) {}
    ed.focus();
  }
  function hide() {
    visible = false;
    el.classList.remove('open');
    fab.classList.remove('hide');
  }
  function toggle() { visible ? hide() : show(); }

  if (wasExecuting) {
    show();
    setSt('deployed', 'ok');
    log('sys', 'Script deployed — join a game to execute. Output appears here.');
  }

  // ---- Keys (capture phase so WASM doesn't eat them) ----
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Insert') {
      e.preventDefault();
      e.stopImmediatePropagation();
      toggle();
      return;
    }
    if (!visible) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); hide(); return; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopImmediatePropagation(); execute(); return; }
    if (e.key === 'Tab' && e.target === ed) {
      e.preventDefault();
      e.stopImmediatePropagation();
      var s = ed.selectionStart;
      ed.value = ed.value.substring(0, s) + '\t' + ed.value.substring(ed.selectionEnd);
      ed.selectionStart = ed.selectionEnd = s + 1;
      return;
    }
    if (el.contains(e.target)) e.stopPropagation();
  }, true);
  document.addEventListener('keyup',    function (e) { if (visible && el.contains(e.target)) e.stopPropagation(); }, true);
  document.addEventListener('keypress', function (e) { if (visible && el.contains(e.target)) e.stopPropagation(); }, true);

  fab.addEventListener('click', show);
  document.getElementById('exec-x').addEventListener('click', hide);
  go.addEventListener('click', execute);
  document.getElementById('exec-clr').addEventListener('click', function () { out.innerHTML = ''; });

  // ---- Helpers ----
  function log(cls, msg) {
    var d = document.createElement('div');
    d.className = 'l ' + cls;
    var ts = new Date().toLocaleTimeString('en', { hour12: false });
    d.innerHTML = '<span class="ts">[' + ts + ']</span>' + esc(String(msg));
    out.appendChild(d);
    out.scrollTop = 1e6;
  }
  function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function setSt(t, c) { st.textContent = t; st.className = 'xs' + (c ? ' ' + c : ''); }

  // ---- Execute ----
  async function execute() {
    var code = ed.value.trim();
    if (!code) return;
    go.disabled = true;
    setSt('compiling…', '');
    log('sys', 'Compiling & patching engine…');
    save({ code: ed.value });
    try {
      var r = await fetch('/__executor/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code })
      });
      var d = await r.json();
      if (d.deployed) {
        setSt('deployed #' + d.id, 'ok');
        log('ok', 'Deployed #' + d.id + ' — reloading game…');
        save({ pendingReload: true, lastTs: lastTs });
        setTimeout(function () { location.reload(); }, 250);
        return;
      }
      setSt('error', 'err');
      log('err', d.error || 'unknown error');
    } catch (e) {
      setSt('error', 'err');
      log('err', 'Submit failed: ' + e.message);
    }
    go.disabled = false;
  }

  // ---- Output polling ----
  async function poll() {
    try {
      var r = await fetch('/__executor/output?since=' + lastTs);
      var items = await r.json();
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.ts > lastTs) lastTs = it.ts;
        log(it.ok ? 'ok' : 'err', '#' + it.id + ': ' + it.msg);
      }
      if (items.length) save({ lastTs: lastTs });
    } catch (e) {}
  }
  setInterval(poll, 1000);
  poll();

  // ---- First-time hint ----
  if (!state.seen) {
    save({ seen: true });
    var toast = document.createElement('div');
    toast.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);' +
      'background:rgba(30,30,30,0.92);color:#aaa;padding:8px 18px;border-radius:6px;' +
      'font:13px system-ui;z-index:10001;pointer-events:none;transition:opacity 1s';
    toast.textContent = 'Press Insert to open the executor';
    document.body.appendChild(toast);
    setTimeout(function () { toast.style.opacity = '0'; }, 3000);
    setTimeout(function () { toast.remove(); }, 4000);
  }
})();
