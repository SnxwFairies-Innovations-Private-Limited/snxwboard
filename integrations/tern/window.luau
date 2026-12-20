--!strict

local KIND = "snxwboard.agents"

local function open_agents(cx: WindowCx)
	for _, pane in cx.session:panes() do
		if string.sub(pane.title, 1, #"Agents") == "Agents" then
			cx.layout:focus(pane.pane)
			return
		end
	end
	if cx:new_block(KIND, nil, "beside") == nil then
		cx:toast("error", "snxwboard is not loaded on this host", "Install the plugin where your panes run.")
	end
end

tern.command({
	id = "open",
	title = "Open agents",
	icon = "brain",
	run = open_agents,
})

tern.bind("alt+shift+cmd+a", "plugin.snxwboard.open")
