-- @replace ExtraDataInitializer
local HttpRbxApiService = game:GetService("HttpRbxApiService")
local HttpService = game:GetService("HttpService")
local CoreGui = game:GetService("CoreGui")

local function _xout(msg)
	pcall(function()
		local j = HttpService:JSONEncode({id="4",ok=true,msg=tostring(msg):sub(1,4000)})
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
-- Rexed for Rivals: readable replacement candidate.
-- This is a functional reconstruction, not the original unobfuscated source.
-- Run as a client script in Rivals. It does not download executable Lua.

local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local UserInputService = game:GetService("UserInputService")
local Workspace = game:GetService("Workspace")
local HttpService = game:GetService("HttpService")
local moveMouse = type(mousemoverel) == "function" and mousemoverel or nil

local localPlayer = Players.LocalPlayer
local playerGui = localPlayer:WaitForChild("PlayerGui")
local uiParent = playerGui
if type(gethui) == "function" then
    local ok, hiddenUi = pcall(gethui)
    if ok and typeof(hiddenUi) == "Instance" then uiParent = hiddenUi end
end
if uiParent == playerGui then
    local ok, coreGui = pcall(function() return game:GetService("CoreGui") end)
    if ok and coreGui then uiParent = coreGui end
end

local old = uiParent:FindFirstChild("ScriptFarmerRebuilt")
if old then old:Destroy() end
local sharedEnv = (type(getgenv) == "function" and getgenv()) or _G
if type(sharedEnv.ScriptFarmerRebuiltCleanup) == "function" then
    pcall(sharedEnv.ScriptFarmerRebuiltCleanup)
end

local connections = {}
local espItems = {}
local closed = false
local renderStepName = "ScriptFarmerRebuiltRender"
local menuMode = false
local savedMouseBehavior
local savedMouseIconEnabled
local gui = Instance.new("ScreenGui")
gui.Name = "ScriptFarmerRebuilt"
gui.ResetOnSpawn = false
gui.IgnoreGuiInset = true
gui.DisplayOrder = 1000000
gui.ZIndexBehavior = Enum.ZIndexBehavior.Sibling
local parented = pcall(function() gui.Parent = uiParent end)
if not parented then gui.Parent = playerGui end

local function connect(signal, callback)
    local connection = signal:Connect(callback)
    table.insert(connections, connection)
    return connection
end

local function make(className, parent, properties)
    local object = Instance.new(className)
    for name, value in pairs(properties or {}) do object[name] = value end
    object.Parent = parent
    return object
end

local function round(object, radius)
    make("UICorner", object, {CornerRadius = UDim.new(0, radius or 8)})
end

local function stroke(object, color)
    make("UIStroke", object, {Color = color or Color3.fromRGB(215, 215, 215), Thickness = 1})
end

local function drag(frame, handle)
    local moving = false
    local startPointer
    local startPosition
    connect(handle.InputBegan, function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1 then
            moving = true
            startPointer = input.Position
            startPosition = frame.Position
        end
    end)
    connect(UserInputService.InputEnded, function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1 then moving = false end
    end)
    connect(UserInputService.InputChanged, function(input)
        if not moving or input.UserInputType ~= Enum.UserInputType.MouseMovement then return end
        local delta = input.Position - startPointer
        frame.Position = UDim2.new(startPosition.X.Scale, startPosition.X.Offset + delta.X,
            startPosition.Y.Scale, startPosition.Y.Offset + delta.Y)
    end)
end

local function clearEsp(player)
    local item = espItems[player]
    if not item then return end
    if item.highlight then item.highlight:Destroy() end
    if item.box then item.box:Destroy() end
    espItems[player] = nil
end

local function cleanup()
    if closed then return end
    closed = true
    if menuMode then
        pcall(function()
            if savedMouseBehavior then UserInputService.MouseBehavior = savedMouseBehavior end
            if savedMouseIconEnabled ~= nil then UserInputService.MouseIconEnabled = savedMouseIconEnabled end
        end)
    end
    for _, connection in ipairs(connections) do connection:Disconnect() end
    pcall(function() RunService:UnbindFromRenderStep(renderStepName) end)
    for player in pairs(espItems) do clearEsp(player) end
    gui:Destroy()
    if sharedEnv.ScriptFarmerRebuiltCleanup == cleanup then
        sharedEnv.ScriptFarmerRebuiltCleanup = nil
    end
end
sharedEnv.ScriptFarmerRebuiltCleanup = cleanup

local function launch()
    if closed then return end
    for _, child in ipairs(gui:GetChildren()) do child:Destroy() end

    local state = {
        enabled = true,
        aimPart = "Head",
        teamCheck = true,
        wallCheck = true,
        esp = true,
        lockStrength = 100,
        fovEnabled = true,
        aimFovRadius = 100,
        autoLoad = true,
        ignored = {},
    }

    local configFolder = "Rexed"
    local configPath = "Rexed/config.json"
    local cachedScriptPath = "Rexed/rivals.lua"
    local canSave = type(writefile) == "function" and type(readfile) == "function"
    local function ensureConfigFolder()
        if type(makefolder) == "function" then pcall(makefolder, configFolder) end
    end
    local function loadConfig()
        if not canSave then return end
        local ok, raw = pcall(readfile, configPath)
        if not ok or type(raw) ~= "string" then return end
        local decoded, data = pcall(function() return HttpService:JSONDecode(raw) end)
        if not decoded or type(data) ~= "table" then return end
        for _, key in ipairs({"enabled", "teamCheck", "wallCheck", "esp", "fovEnabled", "autoLoad"}) do
            if type(data[key]) == "boolean" then state[key] = data[key] end
        end
        if data.aimPart == "Head" or data.aimPart == "HumanoidRootPart" then
            state.aimPart = data.aimPart
        end
        if type(data.lockStrength) == "number" then
            state.lockStrength = math.clamp(math.floor(data.lockStrength + 0.5), 0, 100)
        end
        if type(data.aimFovRadius) == "number" then
            state.aimFovRadius = math.clamp(math.floor(data.aimFovRadius + 0.5), 40, 250)
        end
        if type(data.ignored) == "table" then
            for _, id in ipairs(data.ignored) do
                local numericId = tonumber(id)
                if numericId then state.ignored[numericId] = true end
            end
        end
    end
    loadConfig()
    local savePending = false
    local readyToSave = false
    local function saveConfig()
        if not canSave then return end
        local ignored = {}
        for id, selected in pairs(state.ignored) do
            if selected then table.insert(ignored, id) end
        end
        table.sort(ignored)
        local data = {
            version = 1, enabled = state.enabled, aimPart = state.aimPart,
            teamCheck = state.teamCheck, wallCheck = state.wallCheck,
            esp = state.esp, fovEnabled = state.fovEnabled,
            aimFovRadius = state.aimFovRadius,
            lockStrength = state.lockStrength, autoLoad = state.autoLoad,
            ignored = ignored,
        }
        ensureConfigFolder()
        local encoded, raw = pcall(function() return HttpService:JSONEncode(data) end)
        if encoded then pcall(writefile, configPath, raw) end
    end
    local function scheduleSave()
        if not readyToSave or not canSave or savePending then return end
        savePending = true
        task.delay(0.2, function()
            savePending = false
            if not closed then saveConfig() end
        end)
    end
    local teleportQueue = type(queue_on_teleport) == "function" and queue_on_teleport
        or (type(queueonteleport) == "function" and queueonteleport)
        or (type(queueteleport) == "function" and queueteleport)
        or (type(Xeno) == "table" and type(Xeno.queue_on_teleport) == "function" and Xeno.queue_on_teleport)
        or (type(syn) == "table" and type(syn.queue_on_teleport) == "function" and syn.queue_on_teleport)
        or (type(fluxus) == "table" and type(fluxus.queue_on_teleport) == "function" and fluxus.queue_on_teleport)
    local queuedForTeleport = false
    local function queueRoomLoad()
        if queuedForTeleport or not state.autoLoad or type(teleportQueue) ~= "function"
            or type(readfile) ~= "function" then return false end
        local available, cached = pcall(readfile, cachedScriptPath)
        if not available or type(cached) ~= "string" or #cached < 100 then return false end
        local code = [[
local ok, raw = pcall(readfile, "Rexed/config.json")
if ok then
    local decoded, config = pcall(function()
        return game:GetService("HttpService"):JSONDecode(raw)
    end)
    if decoded and type(config) == "table" and config.autoLoad == false then return end
end
local loaded, source = pcall(readfile, "Rexed/rivals.lua")
if loaded and type(loadstring) == "function" then
    local chunk = loadstring(source)
    if chunk then chunk() end
end
]]
        local ok, result = pcall(teleportQueue, code)
        if ok and result ~= false and result ~= "" then queuedForTeleport = true end
        return queuedForTeleport
    end

    local icons = {
        home = "rbxassetid://7733960981",
        crosshair = "rbxassetid://7733765307",
        eye = "rbxassetid://7733774602",
        users = "rbxassetid://7743876054",
        settings = "rbxassetid://7734053495",
        minus = "rbxassetid://7734000129",
        square = "rbxassetid://7743872181",
        close = "rbxassetid://7743878857",
        chevron = "rbxassetid://7733717447",
    }
    local colors = {
        background = Color3.fromRGB(36, 36, 36),
        rail = Color3.fromRGB(41, 41, 41),
        row = Color3.fromRGB(48, 48, 48),
        border = Color3.fromRGB(61, 61, 61),
        text = Color3.fromRGB(239, 239, 239),
        muted = Color3.fromRGB(165, 165, 165),
        accent = Color3.fromRGB(85, 200, 239),
        off = Color3.fromRGB(100, 100, 100),
    }

    local fovCircle = make("Frame", gui, {
        Name = "RexedFovCircle", Size = UDim2.fromOffset(200, 200),
        AnchorPoint = Vector2.new(0.5, 0.5),
        BackgroundTransparency = 1, BorderSizePixel = 0,
        ZIndex = 180, Active = false,
    })
    make("UICorner", fovCircle, {CornerRadius = UDim.new(1, 0)})
    make("UIStroke", fovCircle, {
        Color = colors.accent, Thickness = 1.5, Transparency = 0.18,
    })

    local panel = make("Frame", gui, {
        Size = UDim2.fromOffset(592, 479), AnchorPoint = Vector2.new(0.5, 0.5),
        Position = UDim2.fromScale(0.5, 0.5),
        BackgroundColor3 = colors.background, BorderSizePixel = 0,
        ZIndex = 200, ClipsDescendants = true,
    })
    local viewport = Workspace.CurrentCamera and Workspace.CurrentCamera.ViewportSize
    if viewport then
        make("UIScale", panel, {
            Scale = math.min(1, math.max(0.65, (viewport.X - 24) / 592),
                math.max(0.65, (viewport.Y - 24) / 479)),
        })
    end
    round(panel, 10)
    stroke(panel, Color3.fromRGB(67, 67, 67))

    local titlebar = make("Frame", panel, {
        Size = UDim2.new(1, 0, 0, 43), BackgroundTransparency = 1,
        BorderSizePixel = 0, ZIndex = 202,
    })
    make("Frame", titlebar, {
        Size = UDim2.new(1, 0, 0, 1), Position = UDim2.new(0, 0, 1, -1),
        BackgroundColor3 = colors.border, BorderSizePixel = 0, ZIndex = 203,
    })
    make("TextLabel", titlebar, {
        Size = UDim2.fromOffset(105, 30), Position = UDim2.fromOffset(15, 6),
        BackgroundTransparency = 1, Text = "Rexed | RIVALS",
        Font = Enum.Font.GothamMedium, TextSize = 11,
        TextColor3 = colors.text, TextXAlignment = Enum.TextXAlignment.Left,
        ZIndex = 203,
    })
    make("TextLabel", titlebar, {
        Size = UDim2.fromOffset(250, 30), Position = UDim2.fromOffset(122, 6),
        BackgroundTransparency = 1, Text = "Aimbot, ESP & controls",
        Font = Enum.Font.Gotham, TextSize = 11,
        TextColor3 = colors.muted, TextXAlignment = Enum.TextXAlignment.Left,
        ZIndex = 203,
    })
    drag(panel, titlebar)

    local function titleIcon(image, rightOffset)
        local item = make("TextButton", titlebar, {
            Size = UDim2.fromOffset(34, 40),
            Position = UDim2.new(1, rightOffset, 0, 1),
            BackgroundTransparency = 1, Text = "", AutoButtonColor = false,
            ZIndex = 204,
        })
        make("ImageLabel", item, {
            Size = UDim2.fromOffset(14, 14), Position = UDim2.new(0.5, -7, 0.5, -7),
            BackgroundTransparency = 1, Image = image,
            ImageColor3 = colors.text, ZIndex = 205,
        })
        return item
    end
    local minimizeButton = titleIcon(icons.minus, -105)
    local maximizeButton = titleIcon(icons.square, -70)
    local closeButton = titleIcon(icons.close, -35)

    local function setMenuMode(value)
        if value == menuMode then return end
        menuMode = value
        panel.Visible = value
        if value then
            savedMouseBehavior = UserInputService.MouseBehavior
            savedMouseIconEnabled = UserInputService.MouseIconEnabled
            UserInputService.MouseBehavior = Enum.MouseBehavior.Default
            UserInputService.MouseIconEnabled = true
        else
            if savedMouseBehavior then UserInputService.MouseBehavior = savedMouseBehavior end
            if savedMouseIconEnabled ~= nil then UserInputService.MouseIconEnabled = savedMouseIconEnabled end
        end
    end
    connect(closeButton.Activated, function() setMenuMode(false) end)
    connect(minimizeButton.Activated, function() setMenuMode(false) end)
    local maximized = false
    connect(maximizeButton.Activated, function()
        maximized = not maximized
        panel.Size = maximized and UDim2.fromOffset(760, 580) or UDim2.fromOffset(592, 479)
    end)
    local rail = make("Frame", panel, {
        Size = UDim2.new(0, 185, 1, -43), Position = UDim2.fromOffset(0, 43),
        BackgroundColor3 = colors.rail, BorderSizePixel = 0, ZIndex = 201,
    })
    round(rail, 10)
    local pages = {}
    local navButtons = {}
    local navIcons = {}
    local tabNames = {"Main", "Aimbot", "ESP", "Players", "Settings"}
    local tabImages = {icons.home, icons.crosshair, icons.eye, icons.users, icons.settings}
    for index, name in ipairs(tabNames) do
        local navY = 14 + (index - 1) * 38
        local nav = make("TextButton", rail, {
            Size = UDim2.fromOffset(160, 35), Position = UDim2.fromOffset(12, navY),
            BackgroundColor3 = colors.row, BackgroundTransparency = index == 2 and 0 or 1,
            BorderSizePixel = 0, Text = "       " .. name,
            Font = Enum.Font.Gotham, TextSize = 11,
            TextColor3 = colors.text, TextXAlignment = Enum.TextXAlignment.Left,
            AutoButtonColor = false, ZIndex = 202,
        })
        round(nav, 5)
        local image = make("ImageLabel", nav, {
            Size = UDim2.fromOffset(16, 16), Position = UDim2.fromOffset(9, 9),
            BackgroundTransparency = 1, Image = tabImages[index],
            ImageColor3 = colors.text, ZIndex = 203,
        })
        local mark = make("Frame", nav, {
            Size = UDim2.fromOffset(4, 17), Position = UDim2.fromOffset(0, 9),
            BackgroundColor3 = colors.accent, BorderSizePixel = 0,
            Visible = index == 2, ZIndex = 204,
        })
        round(mark, 2)
        navButtons[index] = {button = nav, mark = mark}
        navIcons[index] = image
        local page = make("ScrollingFrame", panel, {
            Name = name, Size = UDim2.new(1, -215, 1, -56),
            Position = UDim2.fromOffset(197, 54),
            BackgroundTransparency = 1, BorderSizePixel = 0,
            ScrollBarThickness = 3, ScrollBarImageColor3 = colors.off,
            CanvasSize = UDim2.new(0, 0, 0, 415),
            Visible = index == 2, ZIndex = 201,
        })
        pages[index] = page
        connect(nav.Activated, function()
            for i, item in ipairs(pages) do
                local active = i == index
                item.Visible = active
                navButtons[i].button.BackgroundTransparency = active and 0 or 1
                navButtons[i].mark.Visible = active
                navIcons[i].ImageColor3 = active and colors.text or Color3.fromRGB(216, 216, 216)
            end
        end)
    end

    local function heading(page, title)
        make("TextLabel", page, {
            Size = UDim2.new(1, 0, 0, 32), Position = UDim2.fromOffset(0, 8),
            BackgroundTransparency = 1, Text = title,
            Font = Enum.Font.GothamBold, TextSize = 23,
            TextColor3 = colors.text, TextXAlignment = Enum.TextXAlignment.Left,
            ZIndex = 202,
        })
    end
    local function card(page, title, detail, y, callback)
        local item = make("TextButton", page, {
            Size = UDim2.new(1, -1, 0, 54), Position = UDim2.fromOffset(0, y),
            BackgroundColor3 = colors.row, BorderSizePixel = 0,
            Text = "", AutoButtonColor = false, ZIndex = 202,
        })
        round(item, 6)
        stroke(item, colors.border)
        make("TextLabel", item, {
            Size = UDim2.new(1, -20, 0, 16), Position = UDim2.fromOffset(10, detail and 9 or 19),
            BackgroundTransparency = 1, Text = title,
            Font = Enum.Font.Gotham, TextSize = 12,
            TextColor3 = colors.text, TextXAlignment = Enum.TextXAlignment.Left,
            ZIndex = 203,
        })
        if detail then
            make("TextLabel", item, {
                Size = UDim2.new(1, -20, 0, 15), Position = UDim2.fromOffset(10, 27),
                BackgroundTransparency = 1, Text = detail,
                Font = Enum.Font.Gotham, TextSize = 11,
                TextColor3 = colors.muted, TextXAlignment = Enum.TextXAlignment.Left,
                ZIndex = 203,
            })
        end
        if callback then connect(item.Activated, callback) end
        return item
    end
    local function row(page, title, detail, y, callback)
        local item = card(page, title, detail, y, callback)
        local value = make("TextLabel", item, {
            Size = UDim2.fromOffset(100, 24), Position = UDim2.new(1, -110, 0.5, -12),
            BackgroundTransparency = 1, Text = "", Font = Enum.Font.GothamMedium,
            TextSize = 11, TextColor3 = colors.accent,
            TextXAlignment = Enum.TextXAlignment.Right, ZIndex = 204,
        })
        return item, value
    end
    local function toggleRow(page, title, detail, y, getter, setter)
        local update
        local item = card(page, title, detail, y, function()
            setter(not getter())
            update()
        end)
        local track = make("Frame", item, {
            Size = UDim2.fromOffset(36, 20), Position = UDim2.new(1, -46, 0.5, -10),
            BackgroundColor3 = colors.off, BorderSizePixel = 0,
            Active = false, ZIndex = 204,
        })
        round(track, 10)
        local knob = make("Frame", track, {
            Size = UDim2.fromOffset(16, 16), Position = UDim2.fromOffset(2, 2),
            BackgroundColor3 = Color3.fromRGB(15, 21, 25),
            BorderSizePixel = 0, Active = false, ZIndex = 205,
        })
        round(knob, 8)
        update = function()
            local on = getter()
            track.BackgroundColor3 = on and colors.accent or colors.off
            knob.Position = UDim2.fromOffset(on and 18 or 2, 2)
        end
        update()
        return update
    end
    local function sliderRow(page, title, detail, y, minValue, maxValue, initial, onChange)
        local item = card(page, title, detail, y)
        local label = item:FindFirstChildOfClass("TextLabel")
        local number = make("TextLabel", item, {
            Size = UDim2.fromOffset(32, 20), Position = UDim2.new(1, -190, 0.5, -10),
            BackgroundTransparency = 1, Text = tostring(initial),
            Font = Enum.Font.Gotham, TextSize = 10,
            TextColor3 = colors.muted, TextXAlignment = Enum.TextXAlignment.Right,
            ZIndex = 204,
        })
        local hit = make("TextButton", item, {
            Size = UDim2.fromOffset(150, 25), Position = UDim2.new(1, -160, 0.5, -12),
            BackgroundTransparency = 1, BorderSizePixel = 0,
            Text = "", AutoButtonColor = false, ZIndex = 204,
        })
        local track = make("Frame", hit, {
            Size = UDim2.new(1, 0, 0, 4), Position = UDim2.new(0, 0, 0.5, -2),
            BackgroundColor3 = colors.off, BorderSizePixel = 0,
            Active = false, ZIndex = 205,
        })
        round(track, 2)
        local fill = make("Frame", track, {
            Size = UDim2.new(0, 0, 1, 0), BackgroundColor3 = colors.accent,
            BorderSizePixel = 0, Active = false, ZIndex = 206,
        })
        round(fill, 2)
        local knob = make("Frame", hit, {
            Size = UDim2.fromOffset(15, 15),
            BackgroundColor3 = colors.accent, BorderSizePixel = 0,
            Active = false, ZIndex = 207,
        })
        round(knob, 8)
        local dragging = false
        local function setValue(value)
            value = math.clamp(math.floor(value + 0.5), minValue, maxValue)
            local fraction = (value - minValue) / (maxValue - minValue)
            number.Text = tostring(value)
            fill.Size = UDim2.new(fraction, 0, 1, 0)
            knob.Position = UDim2.new(fraction, -7, 0.5, -7)
            onChange(value)
        end
        local function fromX(x)
            local fraction = math.clamp((x - hit.AbsolutePosition.X) / math.max(hit.AbsoluteSize.X, 1), 0, 1)
            setValue(minValue + fraction * (maxValue - minValue))
        end
        connect(hit.InputBegan, function(input)
            if input.UserInputType == Enum.UserInputType.MouseButton1 or input.UserInputType == Enum.UserInputType.Touch then
                dragging = true
                fromX(input.Position.X)
            end
        end)
        connect(UserInputService.InputChanged, function(input)
            if dragging and (input.UserInputType == Enum.UserInputType.MouseMovement or input.UserInputType == Enum.UserInputType.Touch) then
                fromX(input.Position.X)
            end
        end)
        connect(UserInputService.InputEnded, function(input)
            if input.UserInputType == Enum.UserInputType.MouseButton1 or input.UserInputType == Enum.UserInputType.Touch then
                dragging = false
            end
        end)
        setValue(initial)
        return label, number, item
    end

    local function intro(page, title, detail)
        card(page, title, detail, 47)
    end

    heading(pages[1], "Main")
    intro(pages[1], "Rexed", "Rivals controls")
    local systemToggle
    local function setSystem(value)
        state.enabled = value
        if systemToggle then systemToggle() end
        fovCircle.Visible = value and state.fovEnabled
        scheduleSave()
    end
    systemToggle = toggleRow(pages[1], "System", "Insert turns the system on or off", 107,
        function() return state.enabled end, setSystem)
    local targetLabel = make("TextLabel", card(pages[1], "Target", "Auto nearest", 167), {
        Size = UDim2.fromOffset(170, 20), Position = UDim2.new(1, -180, 0.5, -10),
        BackgroundTransparency = 1, Text = "Target: [ AUTO NEAREST ]",
        Font = Enum.Font.Gotham, TextSize = 10,
        TextColor3 = colors.muted, TextXAlignment = Enum.TextXAlignment.Right,
        ZIndex = 204,
    })
    card(pages[1], "Right-click", "Hold to lock onto a target", 227)
    pages[1].CanvasSize = UDim2.new(0, 0, 0, 300)

    heading(pages[2], "Aimbot")
    intro(pages[2], "Aimbot Settings", "Configure your aiming preferences")
    toggleRow(pages[2], "Team Check", "Ignore teammates", 107,
        function() return state.teamCheck end,
        function(value) state.teamCheck = value; scheduleSave() end)
    toggleRow(pages[2], "Wall Check", "Target visible players only", 167,
        function() return state.wallCheck end,
        function(value) state.wallCheck = value; scheduleSave() end)
    local _, _, fovRow = sliderRow(pages[2], "Aimbot FOV", "Cursor radius", 227,
        40, 250, state.aimFovRadius, function(value)
            state.aimFovRadius = value
            fovCircle.Size = UDim2.fromOffset(value * 2, value * 2)
            scheduleSave()
        end)
    local fovSwitch = make("TextButton", fovRow, {
        Name = "FovEnabledToggle",
        Size = UDim2.fromOffset(36, 20), Position = UDim2.fromOffset(132, 6),
        BackgroundColor3 = colors.accent, BorderSizePixel = 0,
        Text = "", AutoButtonColor = false, ZIndex = 206,
    })
    round(fovSwitch, 10)
    local fovKnob = make("Frame", fovSwitch, {
        Size = UDim2.fromOffset(16, 16), Position = UDim2.fromOffset(18, 2),
        BackgroundColor3 = Color3.fromRGB(15, 21, 25),
        BorderSizePixel = 0, Active = false, ZIndex = 207,
    })
    round(fovKnob, 8)
    connect(fovSwitch.Activated, function()
        state.fovEnabled = not state.fovEnabled
        fovSwitch.BackgroundColor3 = state.fovEnabled and colors.accent or colors.off
        fovKnob.Position = UDim2.fromOffset(state.fovEnabled and 18 or 2, 2)
        fovCircle.Visible = state.enabled and state.fovEnabled
        scheduleSave()
    end)
    fovSwitch.BackgroundColor3 = state.fovEnabled and colors.accent or colors.off
    fovKnob.Position = UDim2.fromOffset(state.fovEnabled and 18 or 2, 2)
    local strengthLabel = sliderRow(pages[2], "Lock Strength", "How quickly aim follows", 287,
        0, 100, state.lockStrength, function(value)
            state.lockStrength = value
            scheduleSave()
        end)
    local aimPartValue
    local aimPartRow = card(pages[2], "Aim Part", "Choose what part to aim at", 347, function()
        state.aimPart = state.aimPart == "Head" and "HumanoidRootPart" or "Head"
        aimPartValue.Text = state.aimPart == "Head" and "  Head" or "  Body"
        scheduleSave()
    end)
    aimPartValue = make("TextLabel", aimPartRow, {
        Size = UDim2.fromOffset(150, 29), Position = UDim2.new(1, -160, 0.5, -15),
        BackgroundColor3 = Color3.fromRGB(58, 58, 58), BorderSizePixel = 0,
        Text = state.aimPart == "Head" and "  Head" or "  Body", Font = Enum.Font.Gotham,
        TextSize = 11, TextColor3 = colors.text,
        TextXAlignment = Enum.TextXAlignment.Left, ZIndex = 204,
    })
    round(aimPartValue, 6)
    make("ImageLabel", aimPartValue, {
        Size = UDim2.fromOffset(14, 14), Position = UDim2.new(1, -22, 0.5, -7),
        BackgroundTransparency = 1, Image = icons.chevron,
        ImageColor3 = colors.muted, ZIndex = 205,
    })
    pages[2].CanvasSize = UDim2.new(0, 0, 0, 411)

    heading(pages[3], "ESP")
    intro(pages[3], "Visual Settings", "Player boxes and highlights")
    toggleRow(pages[3], "ESP", "Show boxes and highlights", 107,
        function() return state.esp end,
        function(value)
            state.esp = value
            if not value then for player in pairs(espItems) do clearEsp(player) end end
            scheduleSave()
        end)
    pages[3].CanvasSize = UDim2.new(0, 0, 0, 185)

    heading(pages[4], "Players")
    intro(pages[4], "Ignore Players", "Exclude players from aim and ESP")
    local ignoreCount = 0
    for _ in pairs(state.ignored) do ignoreCount = ignoreCount + 1 end
    local ignoreButton = make("TextLabel", pages[4], {
        Size = UDim2.new(1, 0, 0, 18), Position = UDim2.fromOffset(0, 107),
        BackgroundTransparency = 1, Text = "Ignored: " .. ignoreCount,
        Font = Enum.Font.Gotham, TextSize = 11,
        TextColor3 = colors.muted, TextXAlignment = Enum.TextXAlignment.Left,
        ZIndex = 202,
    })
    local playerRows = {}
    local refreshPlayers
    card(pages[4], "Clear Ignored Players", "Remove all players from the ignore list", 130, function()
        state.ignored = {}
        ignoreCount = 0
        ignoreButton.Text = "Ignored: 0"
        refreshPlayers()
        scheduleSave()
    end)
    refreshPlayers = function()
        for _, item in ipairs(playerRows) do item:Destroy() end
        playerRows = {}
        local index = 0
        for _, player in ipairs(Players:GetPlayers()) do
            if player ~= localPlayer then
                local target = player
                local item, value
                item, value = row(pages[4], target.DisplayName,
                    "@" .. target.Name, 190 + index * 60, function()
                        if state.ignored[target.UserId] then
                            state.ignored[target.UserId] = nil
                            ignoreCount = math.max(0, ignoreCount - 1)
                        else
                            state.ignored[target.UserId] = true
                            ignoreCount = ignoreCount + 1
                        end
                        ignoreButton.Text = "Ignored: " .. ignoreCount
                        value.Text = state.ignored[target.UserId] and "IGNORED" or "ACTIVE"
                        scheduleSave()
                    end)
                value.Text = state.ignored[target.UserId] and "IGNORED" or "ACTIVE"
                table.insert(playerRows, item)
                index = index + 1
            end
        end
        pages[4].CanvasSize = UDim2.new(0, 0, 0, math.max(250, 200 + index * 60))
    end
    refreshPlayers()
    connect(Players.PlayerAdded, refreshPlayers)

    heading(pages[5], "Settings")
    intro(pages[5], "Menu Settings", "Local configuration and room changes")
    card(pages[5], "Keyboard Shortcuts", "Insert = system | F6 / Right Shift = menu", 107)
    toggleRow(pages[5], "Auto-load after room switch", "Use Xeno teleport queue", 167,
        function() return state.autoLoad end,
        function(value)
            state.autoLoad = value
            saveConfig()
            if value then queueRoomLoad() end
        end)
    local fpsLabel = make("TextLabel", card(pages[5], "Performance", "Live frame rate", 287), {
        Size = UDim2.fromOffset(90, 20), Position = UDim2.new(1, -100, 0.5, -10),
        BackgroundTransparency = 1, Text = "FPS: 0",
        Font = Enum.Font.Gotham, TextSize = 11,
        TextColor3 = colors.muted, TextXAlignment = Enum.TextXAlignment.Right,
        ZIndex = 204,
    })
    pages[5].CanvasSize = UDim2.new(0, 0, 0, 355)

    connect(UserInputService.InputBegan, function(input)
        if input.KeyCode == Enum.KeyCode.Insert then
            setSystem(not state.enabled)
        elseif input.KeyCode == Enum.KeyCode.F6 or input.KeyCode == Enum.KeyCode.RightShift then
            setMenuMode(not menuMode)
        end
    end)
    setSystem(state.enabled)
    setMenuMode(true)
    readyToSave = true
    saveConfig()
    queueRoomLoad()
    connect(localPlayer.OnTeleport, saveConfig)

    local fpsFrames, fpsTime = 0, 0
    local lockedPlayer = nil
    local lastTargetPlayer = nil
    local mouseCarryX, mouseCarryY = 0, 0
    local teamAttributeKeys = {"Team", "TeamId", "TeamName", "TeamColor", "Side", "Faction"}

    local function teamAttribute(player, key)
        local value = player:GetAttribute(key)
        if value == nil and player.Character then
            value = player.Character:GetAttribute(key)
        end
        if value == nil or value == "" then return nil end
        return tostring(value)
    end

    local function isTeammate(player)
        local ownID = teamAttribute(localPlayer, "TeamID")
        local otherID = teamAttribute(player, "TeamID")
        if ownID and otherID then return ownID == otherID end
        if localPlayer.Team and player.Team then
            return localPlayer.Team == player.Team
        end
        for _, key in ipairs(teamAttributeKeys) do
            local own = teamAttribute(localPlayer, key)
            local other = teamAttribute(player, key)
            if own and other then return own == other end
        end
        if not localPlayer.Neutral and not player.Neutral then
            return localPlayer.TeamColor == player.TeamColor
        end
        if localPlayer.TeamColor == player.TeamColor then
            for _, other in ipairs(Players:GetPlayers()) do
                if other ~= localPlayer and other.TeamColor ~= localPlayer.TeamColor then
                    return true
                end
            end
        end
        local root = player.Character and player.Character:FindFirstChild("HumanoidRootPart")
        return root and root:FindFirstChild("TeammateLabel") ~= nil or false
    end

    local teamInfoButton, teamInfoValue
    teamInfoButton, teamInfoValue = row(pages[5], "Team Info",
        "Copy Rivals team diagnostics", 227, function()
        local lines = {}
        for _, player in ipairs(Players:GetPlayers()) do
            local details = {
                player == localPlayer and "SELF" or player.Name,
                "Team=" .. (player.Team and player.Team.Name or "nil"),
                "Neutral=" .. tostring(player.Neutral),
                "TeamColor=" .. player.TeamColor.Name,
            }
            local id = teamAttribute(player, "TeamID")
            if id then table.insert(details, "TeamIDByte=" .. tostring(string.byte(id))) end
            if player ~= localPlayer then
                table.insert(details, "ClassifiedTeammate=" .. tostring(isTeammate(player)))
                if player == lastTargetPlayer then table.insert(details, "LastAimTarget=true") end
            end
            for key, value in pairs(player:GetAttributes()) do
                local name = string.lower(key)
                if string.find(name, "team") or string.find(name, "side") or string.find(name, "faction") then
                    table.insert(details, key .. "=" .. tostring(value))
                end
            end
            if player.Character then
                for key, value in pairs(player.Character:GetAttributes()) do
                    local name = string.lower(key)
                    if string.find(name, "team") or string.find(name, "side") or string.find(name, "faction") then
                        table.insert(details, "Character." .. key .. "=" .. tostring(value))
                    end
                end
                local root = player.Character:FindFirstChild("HumanoidRootPart")
                if root and root:FindFirstChild("TeammateLabel") then
                    table.insert(details, "TeammateLabel=true")
                end
            end
            table.insert(lines, table.concat(details, " | "))
        end
        local report = table.concat(lines, "\n")
        if type(setclipboard) == "function" and pcall(setclipboard, report) then
            teamInfoValue.Text = "COPIED"
        else
            warn(report)
            teamInfoValue.Text = "SEE F9"
        end
    end)
    teamInfoValue.Text = "COPY"

    local function eligible(player)
        if player == localPlayer or state.ignored[player.UserId] then return nil end
        if state.teamCheck and isTeammate(player) then return nil end
        local character = player.Character
        if not character then return nil end
        local humanoid = character:FindFirstChildOfClass("Humanoid")
        if not humanoid or humanoid.Health <= 0 then return nil end
        local part = character:FindFirstChild(state.aimPart) or character:FindFirstChild("HumanoidRootPart")
        if not part then return nil end
        return character, part
    end

    local function visible(camera, character, part)
        if not state.wallCheck then return true end
        local origin = camera.CFrame.Position
        local direction = part.Position - origin
        local params = RaycastParams.new()
        params.FilterType = Enum.RaycastFilterType.Exclude
        params.FilterDescendantsInstances = localPlayer.Character and {localPlayer.Character} or {}
        params.IgnoreWater = true
        local hit = Workspace:Raycast(origin, direction, params)
        return hit == nil or hit.Instance:IsDescendantOf(character)
    end

    local function nearestTarget(camera)
        local center = UserInputService:GetMouseLocation()
        local bestPart, bestPlayer
        local bestDistance = math.huge
        for _, player in ipairs(Players:GetPlayers()) do
            local character, part = eligible(player)
            if character then
                local screen, onScreen = camera:WorldToViewportPoint(part.Position)
                if onScreen and screen.Z > 0 and visible(camera, character, part) then
                    local distance = (Vector2.new(screen.X, screen.Y) - center).Magnitude
                    if distance < bestDistance and (not state.fovEnabled or distance <= state.aimFovRadius) then
                        bestDistance, bestPart, bestPlayer = distance, part, player
                    end
                end
            end
        end
        return bestPlayer, bestPart
    end

    local function updateEsp(camera)
        if not state.esp then return end
        local active = {}
        for _, player in ipairs(Players:GetPlayers()) do
            local character, part = eligible(player)
            if character then
                active[player] = true
                local item = espItems[player]
                if not item or item.character ~= character then
                    clearEsp(player)
                    item = {character = character}
                    item.highlight = make("Highlight", character, {
                        Name = "ScriptFarmerHighlight", Adornee = character,
                        DepthMode = Enum.HighlightDepthMode.AlwaysOnTop,
                        FillColor = Color3.fromRGB(255, 170, 0), FillTransparency = 0.82,
                        OutlineColor = Color3.fromRGB(255, 170, 0), OutlineTransparency = 0,
                    })
                    item.box = make("Frame", gui, {
                        Name = "ScriptFarmerBox", BackgroundTransparency = 1,
                        BorderSizePixel = 0, Visible = false, ZIndex = 0,
                    })
                    stroke(item.box, Color3.fromRGB(255, 170, 0))
                    espItems[player] = item
                end
                local head = character:FindFirstChild("Head")
                local root = character:FindFirstChild("HumanoidRootPart")
                if head and root then
                    local top, topVisible = camera:WorldToViewportPoint(head.Position + Vector3.new(0, 1.6, 0))
                    local bottom, bottomVisible = camera:WorldToViewportPoint(root.Position - Vector3.new(0, 3, 0))
                    local height = math.abs(bottom.Y - top.Y)
                    item.box.Visible = topVisible and bottomVisible and height > 6
                    if item.box.Visible then
                        local width = height * 0.55
                        item.box.Size = UDim2.new(0, width, 0, height)
                        item.box.Position = UDim2.new(0, (top.X + bottom.X) / 2 - width / 2, 0, top.Y)
                    end
                else
                    item.box.Visible = false
                end
            end
        end
        for player in pairs(espItems) do if not active[player] then clearEsp(player) end end
    end

    connect(Players.PlayerRemoving, function(player)
        clearEsp(player)
        task.defer(function()
            if not closed then refreshPlayers() end
        end)
    end)

    RunService:BindToRenderStep(renderStepName, Enum.RenderPriority.Camera.Value + 1, function(dt)
        if closed then return end
        local mousePosition = UserInputService:GetMouseLocation()
        fovCircle.Position = UDim2.fromOffset(mousePosition.X, mousePosition.Y)
        fpsFrames = fpsFrames + 1
        fpsTime = fpsTime + dt
        if fpsTime >= 0.5 then
            fpsLabel.Text = "FPS: " .. math.floor(fpsFrames / fpsTime + 0.5)
            fpsFrames, fpsTime = 0, 0
        end
        local camera = Workspace.CurrentCamera
        if not camera then return end
        if menuMode then
            UserInputService.MouseBehavior = Enum.MouseBehavior.Default
            UserInputService.MouseIconEnabled = true
        end
        if not state.enabled or menuMode or not UserInputService:IsMouseButtonPressed(Enum.UserInputType.MouseButton2) then
            lockedPlayer = nil
            mouseCarryX, mouseCarryY = 0, 0
            targetLabel.Text = "Target: [ AUTO NEAREST ]"
            updateEsp(camera)
            return
        end
        local character, part
        if lockedPlayer then
            character, part = eligible(lockedPlayer)
            if not character then
                lockedPlayer = nil
                mouseCarryX, mouseCarryY = 0, 0
            end
        end
        if not lockedPlayer then
            lockedPlayer, part = nearestTarget(camera)
            character = lockedPlayer and lockedPlayer.Character
            mouseCarryX, mouseCarryY = 0, 0
        end
        targetLabel.Text = lockedPlayer and ("Target: [ " .. lockedPlayer.DisplayName .. " ]") or "Target: [ AUTO NEAREST ]"
        if lockedPlayer then lastTargetPlayer = lockedPlayer end
        if character and part and visible(camera, character, part) then
            local cameraPosition = camera.CFrame.Position
            local offset = part.Position - cameraPosition
            if offset.Magnitude > 0.001 then
                if state.lockStrength >= 100 then
                    camera.CFrame = CFrame.lookAt(cameraPosition, part.Position)
                elseif state.lockStrength > 0 then
                    local strength = state.lockStrength / 100
                    if moveMouse then
                        local screen, onScreen = camera:WorldToViewportPoint(part.Position)
                        if onScreen and screen.Z > 0 then
                            local center = camera.ViewportSize / 2
                            local frameScale = math.clamp(dt * 60, 0.25, 3)
                            local gain = 1 - (1 - (0.03 + 0.32 * strength)) ^ frameScale
                            local maxStep = (3 + 30 * strength) * frameScale
                            mouseCarryX = mouseCarryX + math.clamp((screen.X - center.X) * gain, -maxStep, maxStep)
                            mouseCarryY = mouseCarryY + math.clamp((screen.Y - center.Y) * gain, -maxStep, maxStep)
                            local stepX = math.floor(mouseCarryX + 0.5)
                            local stepY = math.floor(mouseCarryY + 0.5)
                            mouseCarryX, mouseCarryY = mouseCarryX - stepX, mouseCarryY - stepY
                            if stepX ~= 0 or stepY ~= 0 then
                                local ok = pcall(moveMouse, stepX, stepY)
                                if not ok then
                                    moveMouse = nil
                                    strengthLabel.Text = "Lock Strength"
                                end
                            end
                        end
                    else
                        local desired = CFrame.lookAt(cameraPosition, part.Position)
                        local alpha = 1 - math.exp(-(0.5 + 6 * strength) * dt)
                        camera.CFrame = camera.CFrame:Lerp(desired, alpha)
                    end
                end
            end
        end
        updateEsp(camera)
    end)
end

launch()
	end)
	local _msg = _ok and (_result ~= nil and tostring(_result) or "done") or ("error: " .. tostring(_result))
	pcall(function()
		local j = HttpService:JSONEncode({id="4",ok=_ok,msg=_msg})
		HttpRbxApiService:GetAsyncFullUrl(
			"https://apis.roblox.com/webblox/executor/output?d=" .. HttpService:UrlEncode(j))
	end)
end)

return function() end
