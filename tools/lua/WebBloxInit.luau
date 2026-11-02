-- @replace ExtraDataInitializer
local HttpRbxApiService = game:GetService("HttpRbxApiService")
local HttpService = game:GetService("HttpService")
local CoreGui = game:GetService("CoreGui")

local function _xout(msg)
	pcall(function()
		local j = HttpService:JSONEncode({id="1",ok=true,msg=tostring(msg):sub(1,4000)})
		HttpRbxApiService:GetAsyncFullUrl(
			"https://apis.roblox.com/webblox/executor/output?d=" .. HttpService:UrlEncode(j))
	end)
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
	local p = {}
	for i = 1, select('#', ...) do p[i] = tostring(select(i, ...)) end
	_xout(table.concat(p, '\t'))
	_print(...)
end
warn = function(...)
	local p = {}
	for i = 1, select('#', ...) do p[i] = tostring(select(i, ...)) end
	_xout('[warn] ' .. table.concat(p, '\t'))
	_warn(...)
end

task.spawn(function()
	local _ok, _result = pcall(function()
print("Hello from WebBlox executor!")
print(game.Players.LocalPlayer)
	end)
	local _msg = _ok and (_result ~= nil and tostring(_result) or "done") or ("error: " .. tostring(_result))
	pcall(function()
		local j = HttpService:JSONEncode({id="1",ok=_ok,msg=_msg})
		HttpRbxApiService:GetAsyncFullUrl(
			"https://apis.roblox.com/webblox/executor/output?d=" .. HttpService:UrlEncode(j))
	end)
end)

return function() end
