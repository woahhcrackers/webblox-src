const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const TOOLS_DIR = path.join(__dirname, '..', 'tools');
const EXEC_FILE = path.join(TOOLS_DIR, 'lua', 'WebBloxInit.luau');
const PATCH_SCRIPT = path.join(TOOLS_DIR, 'patch-engine.js');
const LUAU_BIN = path.join(TOOLS_DIR, 'luau-bin');

let outputs = [];
let nextId = 1;
let tsCounter = 0;
let currentId = null;

function stripLauncher(code) {
  // Detect loadstring launcher wrappers like:
  //   local source = [====[ <inner source> ]====]
  //   ... loadstring(source) ...
  // loadstring is compiled out of production Luau, so we extract the
  // inner source and run it directly as a CoreScript.
  if (!/loadstring\s*\(/.test(code)) return code;

  const m = code.match(/=\s*(\[=+\[)/);
  if (!m) return code;

  const opener = m[1];
  const eqCount = opener.length - 2;
  const closer = ']' + '='.repeat(eqCount) + ']';

  const openIdx = code.indexOf(opener);
  const innerStart = openIdx + opener.length;
  const closeIdx = code.indexOf(closer, innerStart);
  if (closeIdx === -1) return code;

  const inner = code.slice(innerStart, closeIdx).trim();
  return inner.length >= 50 ? inner : code;
}

async function submit(code) {
  outputs = [];
  tsCounter = 0;

  code = stripLauncher(code);

  const id = String(nextId++);
  currentId = id;
  const wrapped = `-- @replace ExtraDataInitializer
local HttpRbxApiService = game:GetService("HttpRbxApiService")
local HttpService = game:GetService("HttpService")
local CoreGui = game:GetService("CoreGui")

local function _xout(msg)
\tpcall(function()
\t\tlocal j = HttpService:JSONEncode({id="${id}",ok=true,msg=tostring(msg):sub(1,4000)})
\t\tHttpRbxApiService:GetAsyncFullUrl(
\t\t\t"https://apis.roblox.com/webblox/executor/output?d=" .. HttpService:UrlEncode(j))
\tend)
end

-- Executor globals
output = _xout
local _env = {}
getgenv = function() return _env end
gethui = function() return CoreGui end
getexecutorname = function() return "WebBlox" end
identifyexecutor = function() return "WebBlox", "2.0" end
isexecutorclosure = function() return false end
checkcaller = function() return false end
getnamecallmethod = function() return "" end

-- print/warn → executor output panel
local _print, _warn = print, warn
print = function(...)
\tlocal p = {}
\tfor i = 1, select('#', ...) do p[i] = tostring(select(i, ...)) end
\t_xout(table.concat(p, '\\t'))
\t_print(...)
end
warn = function(...)
\tlocal p = {}
\tfor i = 1, select('#', ...) do p[i] = tostring(select(i, ...)) end
\t_xout('[warn] ' .. table.concat(p, '\\t'))
\t_warn(...)
end

task.spawn(function()
\tlocal _ok, _result = pcall(function()
${code}
\tend)
\tlocal _msg = _ok and (_result ~= nil and tostring(_result) or "done") or ("error: " .. tostring(_result))
\tpcall(function()
\t\tlocal j = HttpService:JSONEncode({id="${id}",ok=_ok,msg=_msg})
\t\tHttpRbxApiService:GetAsyncFullUrl(
\t\t\t"https://apis.roblox.com/webblox/executor/output?d=" .. HttpService:UrlEncode(j))
\tend)
end)

return function() end
`;
  try {
    fs.writeFileSync(EXEC_FILE, wrapped);
    await new Promise((resolve, reject) => {
      execFile(process.execPath, [PATCH_SCRIPT, '--lua-only'], {
        cwd: path.join(__dirname, '..'),
        timeout: 120000,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, PATH: LUAU_BIN + path.delimiter + process.env.PATH },
      }, (err, stdout, stderr) => {
        if (err) {
          err._stderr = stderr;
          err._stdout = stdout;
          reject(err);
        } else {
          resolve();
        }
      });
    });
    return { id, deployed: true };
  } catch (err) {
    const timedOut = err.killed || err.signal === 'SIGTERM';
    const detail = String(err._stderr || err._stdout || err.message || '').trim();
    const msg = timedOut
      ? 'Compilation timed out — the script may be too large'
      : (detail.slice(0, 500) || 'Compilation failed — the script may have syntax errors');
    addOutput(id, false, msg);
    return { id, error: msg };
  }
}

function addOutput(id, ok, msg) {
  // Ignore empty messages and outputs from old executions
  const text = String(msg ?? '').trim();
  if (!text) return;
  if (currentId && id !== currentId) return;

  const ts = Math.max(Date.now(), ++tsCounter);
  tsCounter = ts;
  outputs.push({ id, ok, msg: text, ts });
  if (outputs.length > 200) outputs = outputs.slice(-100);
}

function getOutputsSince(since) {
  return outputs.filter(o => o.ts > since);
}

module.exports = { submit, addOutput, getOutputsSince };
