--!strict

local ui = tern.ui

local POLL_MS = 15 * 1000
local RECENT_IDLE_S = 2 * 60 * 60
local STALE_S = 24 * 60 * 60
local ADDR = tern.getenv("SNXW_ADDR") or "127.0.0.1:7766"
local HOME = tern.getenv("HOME") or ""
local INSTALL_URL = "https://github.com/SnxwFairies-Innovations-Private-Limited/snxwboard#install"

local SNXW = {
	"snxw",
	HOME .. "/.local/bin/snxw",
	HOME .. "/go/bin/snxw",
	"/opt/homebrew/bin/snxw",
	"/usr/local/bin/snxw",
	"/usr/bin/snxw",
}

local RANK = { waiting_for_you = 1, failed = 2, running = 3, idle = 4 }
local LABEL = { waiting_for_you = "needs you", failed = "failed", running = "running", idle = "idle" }
local TONE = { waiting_for_you = "warning", failed = "error", running = "accent", idle = "muted" }
local ICON = { waiting_for_you = "bell", failed = "x", running = "play", idle = "pause" }

type Session = {
	id: string,
	source: string,
	place: string,
	branch: string?,
	title: string?,
	status: string,
	tool: string?,
	errors: number,
	updated: number,
}

type Problem = { kind: string, text: string, detail: string? }

type Block = { cx: BlockCx, cursor: string? }

local sessions: { Session }? = nil
local problem: Problem? = nil
local fetched: number? = nil
local loading = false
local token: string? = nil
local blocks: { [number]: Block } = {}

local function first_lines(text: string, n: number): string
	local out = {}
	for line in string.gmatch(text, "[^\n]+") do
		table.insert(out, line)
		if #out == n then
			break
		end
	end
	return table.concat(out, "\n")
end

local function age(t: number): string
	local s = math.max(0, os.time() - t)
	if s < 60 then
		return s .. "s"
	elseif s < 3600 then
		return s // 60 .. "m"
	elseif s < 86400 then
		return s // 3600 .. "h"
	end
	return s // 86400 .. "d"
end

local function basename(path: string): string
	return string.match(path, "([^/]+)/*$") or path
end

local function counts(): (number, number, number)
	local need, failed, running = 0, 0, 0
	for _, s in sessions or {} do
		if s.status == "waiting_for_you" then
			need += 1
		elseif s.status == "failed" then
			failed += 1
		elseif s.status == "running" then
			running += 1
		end
	end
	return need, failed, running
end

local function alive(block: Block): boolean
	if blocks[block.cx.pane] ~= block then
		return false
	end
	for _, p in tern.pane.list() do
		if p.pane == block.cx.pane then
			return true
		end
	end
	blocks[block.cx.pane] = nil
	return false
end

local function redraw()
	for _, block in blocks do
		if alive(block) then
			local found = false
			for _, s in sessions or {} do
				found = found or s.id == block.cursor
			end
			if not found then
				block.cursor = if sessions and sessions[1] then sessions[1].id else nil
			end
			block.cx:render()
		end
	end
	tern.chrome.refresh()
end

local function run_snxw(args: { string }, done: (ProcessResult) -> ()): string?
	local last: string? = nil
	for _, bin in SNXW do
		local argv = { bin }
		for _, a in args do
			table.insert(argv, a)
		end
		local ok, err = pcall(function()
			tern.process.run(argv, { timeout_ms = 10000 }, function(result: ProcessResult)
				done(result)
			end)
		end)
		if ok then
			return nil
		end
		last = tostring(err)
	end
	return last
end

local function parse(body: string): { Session }?
	local ok, data = pcall(tern.json.decode, body)
	if not ok or type(data) ~= "table" or type(data.sessions) ~= "table" then
		return nil
	end
	local now = os.time()
	local out: { Session } = {}
	for _, item in data.sessions do
		local status = tostring(item.status or "")
		local updated = (tonumber(item.updatedAt) or 0) // 1000
		local limit = if status == "idle" then RECENT_IDLE_S else STALE_S
		local keep = RANK[status] ~= nil and now - updated <= limit
		if keep and type(item.id) == "string" then
			local cwd = tostring(item.cwd or "")
			local repo = if type(item.repo) == "string" and item.repo ~= "" then item.repo else nil
			table.insert(out, {
				id = item.id,
				source = tostring(item.source or "agent"),
				place = repo or (if cwd ~= "" then basename(cwd) else "?"),
				branch = if type(item.branch) == "string" and item.branch ~= "" then item.branch else nil,
				title = if type(item.title) == "string" and item.title ~= "" then item.title else nil,
				status = status,
				tool = if type(item.tool) == "string" and item.tool ~= "" then item.tool else nil,
				errors = tonumber(item.errors) or 0,
				updated = updated,
			})
		end
	end
	table.sort(out, function(a, b)
		if RANK[a.status] ~= RANK[b.status] then
			return RANK[a.status] < RANK[b.status]
		end
		return a.updated > b.updated
	end)
	return out
end

local refresh: () -> ()

local function fetch_sessions()
	tern.fetch("http://" .. ADDR .. "/v1/sessions", {
		headers = { Authorization = "Bearer " .. (token or "") },
		timeout_ms = 10000,
	}, function(result: FetchResult)
		loading = false
		if result.error then
			problem = {
				kind = "down",
				text = "The snxw daemon is not answering on " .. ADDR .. ".",
				detail = result.error,
			}
		elseif result.status == 401 then
			token = nil
			problem = { kind = "auth", text = "The snxw daemon refused the token." }
		elseif result.status ~= 200 then
			problem = { kind = "failed", text = "The snxw daemon answered " .. result.status .. "." }
		else
			local list = parse(result.body)
			if list then
				sessions = list
				problem = nil
				fetched = os.time()
			else
				problem = { kind = "failed", text = "The snxw daemon sent something other than sessions." }
			end
		end
		redraw()
	end)
end

refresh = function()
	if loading then
		return
	end
	loading = true
	if token then
		fetch_sessions()
		return
	end
	local spawn_error = run_snxw({ "token" }, function(result: ProcessResult)
		local t = string.match(result.stdout, "^%s*(%S+)%s*$")
		if result.status == 0 and t then
			token = t
			fetch_sessions()
		else
			loading = false
			problem = {
				kind = "auth",
				text = "`snxw token` did not print a token.",
				detail = first_lines(result.stderr, 4),
			}
			redraw()
		end
	end)
	if spawn_error then
		loading = false
		problem = { kind = "missing", text = "Tern could not start `snxw`.", detail = spawn_error }
		redraw()
	end
end

local function poll()
	tern.timer(POLL_MS, function()
		refresh()
		poll()
	end)
end

tern.chrome.widget("agents", {
	name = "Agents",
	description = "Coding agents that need you or failed, from snxwboard",
	icon = "brain",
	render = function()
		if not sessions then
			return nil
		end
		local need, failed, running = counts()
		if need + failed == 0 then
			if running == 0 then
				return nil
			end
			return { text = running .. " running", tone = "muted", command = "plugin.snxwboard.open" }
		end
		local parts: { string } = {}
		if need > 0 then
			table.insert(parts, need .. " need you")
		end
		if failed > 0 then
			table.insert(parts, failed .. " failed")
		end
		return {
			text = table.concat(parts, " · "),
			tone = if failed > 0 then "error" else "warning",
			title = running .. " running",
			command = "plugin.snxwboard.open",
		}
	end,
})

local function button(label: string, act: string, tone: string): Node
	local node = ui.badge(label, tone)
	local p: { [string]: any } = node.p or {}
	p.actions = { click = act }
	node.p = p
	return node
end

local function problem_view(pr: Problem): Node
	local heads = {
		missing = "snxw not found",
		auth = "snxw token unavailable",
		down = "snxw daemon not running",
		failed = "Could not load agents",
	}
	local help = {
		missing = "Install snxwboard's `snxw` on the machine that runs your panes, then press **r**.",
		auth = "Run `snxw status` in a shell to check the daemon, then press **r**.",
		down = "Start it with `snxw up` (or its systemd/launchd service), then press **r**.",
		failed = "Press **r** to try again.",
	}
	local children: { Node } = { ui.md(pr.text .. " " .. (help[pr.kind] or "")) }
	if pr.detail and pr.detail ~= "" then
		table.insert(children, ui.code(pr.detail))
	end
	local buttons: { Node } = { button("Retry", "retry", "accent") }
	if pr.kind == "missing" then
		table.insert(buttons, button("Install guide", "install", "neutral"))
	end
	table.insert(children, ui.row(buttons))
	local card = ui.card({ ui.span(heads[pr.kind] or "snxwboard", "strong") }, children)
	local p: { [string]: any } = card.p or {}
	p.tone = "error"
	card.p = p
	return card
end

local LIST_ID = "main.agents."

local function list_view(block: Block): Node
	local items: { Item } = {}
	for _, s in sessions or {} do
		local label: { Span | string } = {
			ui.span(LABEL[s.status] .. "  ", TONE[s.status]),
			ui.span(s.place, "strong"),
		}
		if s.branch then
			table.insert(label, ui.span("  " .. s.branch, "muted"))
		end
		if s.title then
			table.insert(label, ui.span("  " .. s.title))
		elseif s.tool then
			table.insert(label, ui.span("  " .. s.tool, "muted"))
		end
		local value: { Span | string } = {}
		if s.errors > 0 then
			table.insert(value, ui.span(s.errors .. " err  ", "error"))
		end
		table.insert(value, ui.span(s.source .. "  ", "muted"))
		table.insert(value, ui.span(age(s.updated), "muted num"))
		table.insert(items, { label = label, value = value, icon = ICON[s.status] })
	end
	local list = ui.list(items)
	local kids = list.c or {}
	for i, s in sessions or {} do
		local p: { [string]: any } = kids[i].p or {}
		p.key = s.id
		kids[i].p = p
	end
	local p: { [string]: any } = list.p or {}
	p.key = "agents"
	p.selected = if block.cursor then LIST_ID .. block.cursor else nil
	p.empty = { ui.span("No agent needs you and none is running.", "muted") }
	p.max = { lines = math.max(4, math.floor((block.cx.rows - 4) * 0.72)) }
	list.p = p
	return list
end

local function dock_view(): Node
	local need, failed, running = counts()
	local status: { Span | string } = {
		ui.span(need .. " need you", if need > 0 then "strong warning" else "muted"),
		ui.span("  " .. failed .. " failed", if failed > 0 then "error" else "muted"),
		ui.span("  " .. running .. " running", "muted"),
	}
	if loading then
		table.insert(status, ui.span("  refreshing…", "muted"))
	elseif fetched then
		table.insert(status, ui.span("  updated " .. os.date("%H:%M:%S", fetched), "muted"))
	end
	local lines: { Node } = { ui.text(status) }
	if problem then
		table.insert(lines, ui.text({ ui.span(problem.text, "warning"), ui.span("  showing the last list", "muted") }))
	end
	table.insert(lines, ui.text({ ui.span("↑↓ move  ⏎ open board  r refresh", "dim") }))
	return ui.col({ ui.lines(lines) })
end

local function index_of(block: Block): number
	for i, s in sessions or {} do
		if s.id == block.cursor then
			return i
		end
	end
	return 0
end

local function move(block: Block, to: number)
	local list = sessions or {}
	local s = list[math.clamp(to, 1, math.max(1, #list))]
	if s then
		block.cursor = s.id
	end
end

local function open_board()
	run_snxw({ "open" }, function(_result: ProcessResult) end)
end

tern.block.define("agents", {
	init = function(cx: BlockCx, _args: { string }, _saved: any): Block
		local block: Block = { cx = cx, cursor = nil }
		blocks[cx.pane] = block
		refresh()
		return block
	end,

	title = function(_block: Block): string?
		if not sessions then
			return "Agents"
		end
		local need, failed = counts()
		if need + failed > 0 then
			return "Agents (" .. (need + failed) .. ")"
		end
		return "Agents"
	end,

	view = function(block: Block, _cx: BlockCx): BlockView
		local main: Node
		if sessions then
			main = list_view(block)
		elseif problem then
			main = problem_view(problem)
		else
			main = ui.progress(nil, "Loading agents…")
		end
		return { main = ui.col({ main }), dock = if sessions then dock_view() else nil }
	end,

	key = function(block: Block, key: Key, _cx: BlockCx): boolean?
		if key.ctrl or key.alt or key.meta then
			return false
		end
		local i = index_of(block)
		local k = key.text or key.name
		if key.name == "up" or k == "k" then
			move(block, i - 1)
		elseif key.name == "down" or k == "j" then
			move(block, i + 1)
		elseif key.name == "home" or k == "g" then
			move(block, 1)
		elseif key.name == "end" or k == "G" then
			move(block, #(sessions or {}))
		elseif key.name == "enter" or k == "o" then
			open_board()
		elseif k == "r" then
			refresh()
		else
			return false
		end
		return true
	end,

	event = function(block: Block, ev: UiEvent, cx: BlockCx)
		if ev.ev == "action" and ev.act == "retry" then
			token = nil
			refresh()
		elseif ev.ev == "action" and ev.act == "install" then
			cx:open(INSTALL_URL)
		elseif (ev.ev == "select" or ev.ev == "activate") and type(ev.item) == "string" then
			block.cursor = string.sub(ev.item, #LIST_ID + 1)
			if ev.ev == "activate" then
				open_board()
			end
		end
	end,
})

refresh()
poll()
