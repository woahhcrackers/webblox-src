local LocalizationService = game:GetService("LocalizationService")
local CoreGui = game:GetService("CoreGui")
local CorePackages = game:GetService("CorePackages")
local HttpService = game:GetService("HttpService")
local HttpRbxApiService = game:GetService("HttpRbxApiService")
local RobloxGui = CoreGui:WaitForChild("RobloxGui")
local Utility = require(RobloxGui.Modules.Settings.Utility)
local Localization = require(CorePackages.Workspace.Packages.InExperienceLocales).Localization
local UserGameSettings = UserSettings():GetService("UserGameSettings")

local ENDPOINT = "https://apis.roblox.com/webblox/settings"

local PRESETS = {
	{ name = "Performance", fps = 60, resolution = 75, mesh = 0, msaa = "1", grass = false, ui = "standard", quality = 1 },
	{ name = "Balanced", fps = 60, resolution = 100, mesh = -1, msaa = "1", grass = true, ui = "sharp", quality = 0 },
	{ name = "Quality", fps = 60, resolution = 100, mesh = 3, msaa = "4", grass = true, ui = "sharp", quality = 10 },
}

local ROWS = {
	{
		key = "resolution",
		label = "3D Resolution",
		values = { 50, 60, 75, 85, 100 },
		names = { "50%", "60%", "75%", "85%", "100%" },
		description = "Scales the 3D scene. Menus and text stay sharp. Takes effect the next time you join an experience.",
		rejoin = true,
	},
	{
		key = "fps",
		label = "Frame Rate Cap",
		values = { 30, 60, 120, 144, 240, 0 },
		names = { "30 FPS", "60 FPS", "120 FPS", "144 FPS", "240 FPS", "Unlimited" },
	},
	{
		key = "mesh",
		label = "Mesh Detail",
		values = { -1, 0, 1, 2, 3 },
		names = { "Default", "Lowest", "Low", "Medium", "High" },
		rejoin = true,
	},
	{
		key = "msaa",
		label = "Anti-Aliasing",
		values = { "", "1", "2", "4" },
		names = { "Default", "Off", "2x", "4x" },
		rejoin = true,
	},
	{
		key = "grass",
		label = "Grass",
		values = { true, false },
		names = { "On", "Off" },
		rejoin = true,
	},
	{
		key = "ui",
		label = "Interface Resolution",
		values = { "sharp", "standard" },
		names = { "Sharp", "Standard" },
		description = "Standard draws menus and text at 1x on high-DPI screens, which is faster. Takes effect the next time you join an experience.",
		rejoin = true,
	},
}

local function request(update)
	local url = ENDPOINT
	if update then
		url = url .. "?set=" .. HttpService:UrlEncode(HttpService:JSONEncode(update))
	end
	local ok, body = pcall(function()
		return HttpRbxApiService:GetAsyncFullUrl(url)
	end)
	if not ok then
		warn("[WebBlox] graphics settings request failed: " .. tostring(body))
		return nil
	end
	local decoded, data = pcall(function()
		return HttpService:JSONDecode(body)
	end)
	return decoded and type(data) == "table" and data or nil
end

local function qualityLevel()
	return UserGameSettings.SavedQualityLevel.Value
end

local function indexOf(list, value)
	for i, v in ipairs(list) do
		if v == value then
			return i
		end
	end
	return nil
end

local function placeRows(anchor, frames, before)
	local container = anchor.Parent
	local base = anchor.LayoutOrder
	local shift = #frames
	for _, child in ipairs(container:GetChildren()) do
		if child:IsA("GuiObject") and not table.find(frames, child) then
			if child.LayoutOrder > base or (before and child.LayoutOrder == base) then
				child.LayoutOrder += shift
			end
		end
	end
	for i, frame in ipairs(frames) do
		frame.Parent = container
		frame.LayoutOrder = before and (base + i - 1) or (base + i)
	end
end

local function addGraphicsRows(page)
	local settings = request(nil)
	if not settings then
		return
	end

	local syncing = false
	local selectors = {}
	local presetMode

	local function matchingPreset()
		for i, preset in ipairs(PRESETS) do
			local same = preset.quality == qualityLevel()
			for _, row in ipairs(ROWS) do
				same = same and preset[row.key] == settings[row.key]
			end
			if same then
				return i
			end
		end
		return #PRESETS + 1
	end

	local function refreshPreset()
		if presetMode then
			syncing = true
			presetMode:SetSelectionIndex(matchingPreset())
			syncing = false
		end
	end

	local function setQuality(level)
		pcall(function()
			if level == 0 then
				UserGameSettings.SavedQualityLevel = Enum.SavedQualitySetting.Automatic
			else
				UserGameSettings.SavedQualityLevel = Enum.SavedQualitySetting["QualityLevel" .. level]
			end
		end)
		pcall(function()
			if page.GraphicsQualitySlider and level > 0 then
				page.GraphicsQualitySlider:SetValue(level)
			end
			if page.GraphicsQualityEnabler then
				page.GraphicsQualityEnabler:SetSelectionIndex(level == 0 and 1 or 2)
			end
		end)
	end

	local presetNames = {}
	for _, preset in ipairs(PRESETS) do
		table.insert(presetNames, preset.name)
	end
	table.insert(presetNames, "Custom")

	local presetFrame, _, mode = Utility:AddNewRow(page, "Graphics Preset", "Selector", presetNames, matchingPreset())
	presetMode = mode
	presetMode.IndexChanged:connect(function(index)
		if syncing then
			return
		end
		local preset = PRESETS[index]
		if not preset then
			return
		end
		syncing = true
		local update = {}
		for _, row in ipairs(ROWS) do
			update[row.key] = preset[row.key]
			settings[row.key] = preset[row.key]
			local selector = selectors[row.key]
			if selector then
				selector:SetSelectionIndex(indexOf(row.values, preset[row.key]) or 1)
			end
		end
		setQuality(preset.quality)
		syncing = false
		task.spawn(request, update)
	end)

	local frames = {}
	for _, row in ipairs(ROWS) do
		local description = row.description or (row.rejoin and "Takes effect the next time you join an experience." or nil)
		local frame, _, selector = Utility:AddNewRow(
			page,
			row.label,
			"Selector",
			row.names,
			indexOf(row.values, settings[row.key]) or 1,
			nil,
			description
		)
		selectors[row.key] = selector
		table.insert(frames, frame)
		selector.IndexChanged:connect(function(index)
			if syncing then
				return
			end
			local value = row.values[index]
			if value == nil or value == settings[row.key] then
				return
			end
			settings[row.key] = value
			refreshPreset()
			task.spawn(request, { [row.key] = value })
		end)
	end

	UserGameSettings:GetPropertyChangedSignal("SavedQualityLevel"):Connect(refreshPreset)

	if page.FramerateCapFrame then
		page.FramerateCapFrame.Visible = false
	end
	pcall(function()
		UserGameSettings.FramerateCap = 240
	end)

	local presetAnchor = page.GraphicsEnablerFrame or page.GraphicsQualityFrame
	if presetAnchor then
		placeRows(presetAnchor, { presetFrame }, true)
	end
	local rowsAnchor = page.GraphicsQualityFrame or page.GraphicsEnablerFrame or presetFrame
	placeRows(rowsAnchor, frames, false)
	refreshPreset()
end

local watched = setmetatable({}, { __mode = "k" })

local function watchPage(page)
	if type(page) ~= "table" or watched[page] then
		return
	end
	watched[page] = true
	task.spawn(function()
		for _ = 1, 150 do
			if page.GraphicsQualityFrame or page.GraphicsEnablerFrame then
				local ok, err = pcall(addGraphicsRows, page)
				if not ok then
					warn("[WebBlox] graphics settings failed: " .. tostring(err))
				end
				return
			end
			task.wait(0.2)
		end
	end)
end

local addNewRow = Utility.AddNewRow
Utility.AddNewRow = function(self, page, ...)
	watchPage(page)
	return addNewRow(self, page, ...)
end

local OPTIONS = { "On", "Off" }

return function(page, layout, reportSettingChange)
	local localization = Localization.new(LocalizationService.RobloxLocaleId)
	local label = localization:Format("Translation.PlayerChoiceSettings.GameSettings.PlayerChoiceSettingLabel")
	local description = localization:Format("Translation.PlayerChoiceSettings.GameSettings.PlayerChoiceSettingDescription")
	local current = LocalizationService:GetIsLoadingInternalTranslations() and 1 or 2
	page.PlayerChoiceTranslationFrame, page.PlayerChoiceSettingLabel, page.PlayerChoiceSettingMode =
		Utility:AddNewRow(page, label, "Selector", OPTIONS, current, nil, description)
	page.PlayerChoiceTranslationFrame.LayoutOrder = layout.PlayerChoiceTranslationFrame
	page.PlayerChoiceSettingMode.IndexChanged:connect(function(index)
		local enabled = index == 1
		LocalizationService:IsLoadingInternalTranslationsSettingChanged(enabled)
		reportSettingChange("player_choice_translation", current == 1, enabled)
	end)
	return page.PlayerChoiceTranslationFrame, page.PlayerChoiceSettingLabel, page.PlayerChoiceSettingMode
end
