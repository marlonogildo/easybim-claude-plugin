# easyBIM for Revit (Claude plugin)

## Description

easyBIM for Revit connects Claude to the Autodesk Revit sessions open on your Windows computer through the easyBIM plugin. Claude can read model data, check the model and run easyBIM modeling and documentation tools. Write tools preview their changes (dry run) where they support it, and Claude asks for your approval before any tool that changes the model.

The plugin runs a thin local bridge (`server/mcp-bridge.js`, Node.js, no third-party packages). It talks only to Revit processes on the same computer, over Windows named pipes protected by a per-session token. It opens no network port and sends nothing to easyBIM servers.

## Features

- **Read the model**: active view, selected elements, elements in view, parameters, levels, rooms, links, warnings, material quantities and model statistics.
- **Check the model**: warnings, linked-model context, sheet layout validation and MEP connectivity.
- **Model and document**: walls, levels, grids, rooms, MEP routing, families, views, sheets, schedules, tags, dimensions and text notes, with dry-run previews where supported.
- **Several Revit sessions**: Revit 2022 to 2027 processes can be open at once. `list_sessions` shows them and `select_session` picks one.
- **Live catalog**: the tool list comes from the open Revit session, so it follows the easyBIM plugin version you installed.
- **Operational guides**: `get_guide` returns easyBIM guides for workflows such as families, documentation, links and coordinates, and MEP.
- **Optional C#**: `execute_csharp` runs C# inside Revit for tasks no tool covers. It is off by default.

## Installation

1. Install the easyBIM plugin for Revit from https://easybim.app/plugin and sign in with your easyBIM account.
2. Install this plugin in Claude from the Anthropic directory, or upload the `easybim-revit-<version>.plugin` file downloaded from easyBIM in Claude under **Plugins > Upload a plugin**.
3. Open Revit with the easyBIM plugin. The MCP connection starts automatically.

Requirements: Windows, Autodesk Revit 2022 to 2027, the easyBIM plugin with a valid license, and Node.js 22 or later on the PATH.

## Configuration

| Setting | Default | What it does |
| --- | --- | --- |
| Allow C# execution | Off | Shows `execute_csharp`, which compiles and runs C# inside Revit. With it on, Claude still asks for your approval on every call. Change it in the plugin settings in Claude. |

No API key or account is entered in Claude. The easyBIM plugin in Revit handles licensing.

## Usage examples

### 1. Read the active view

Prompt: "What view is open in Revit and how many walls are in it?"

- Claude calls `get_current_view_info`, then `get_current_view_elements` filtered by the Walls category.
- Result: the view name, type and level, and the wall count with their types.

### 2. Check the model before a coordination meeting

Prompt: "List the Revit warnings in this model, grouped by type, and show the five most frequent ones."

- Claude calls `get_warnings`, then `get_model_statistics` for context.
- Result: a summary grouped by warning type, with the affected element IDs. Nothing in the model changes.

### 3. Create levels with a preview first

Prompt: "Create levels every 3.0 m from Level 1 up to the 5th floor. Show me the preview first."

- Claude calls `get_guide` for the relevant topic, then `create_level` with `dry_run: true`, and shows the planned levels.
- After you confirm, Claude runs `create_level` again with `dry_run: false`. Claude asks for your approval because the tool changes the model.
- Result: the new levels with their elevations and element IDs.

### 4. Choose between two Revit sessions

Prompt: "I have Revit 2024 and Revit 2026 open. Read the rooms from the 2026 model."

- Claude calls `list_sessions`, then `select_session` with the Revit 2026 session, then `query_elements` for rooms.
- Result: the rooms of the chosen model. If the session closes, the tool returns an error instead of switching to another process.

### Errors

- "No registered Revit session is available": open Revit with the easyBIM plugin and wait for it to load.
- `ambiguous_session`: several Revit processes are open. Ask Claude to list the sessions and pick one.
- `csharp_disabled`: turn on **Allow C# execution** in the plugin settings if you want to use `execute_csharp`.

## Privacy Policy

The plugin processes Revit model data on your computer only to answer your requests in Claude. It sends no data to easyBIM. Data returned by tools goes to Claude as part of your conversation, under Anthropic's terms. Local diagnostic logs stay in `%APPDATA%\easyBIM\MCP`.

Full policy: https://easybim.app/privacidade/claude

## Support

- Contact: https://easybim.app/contato
- Product page: https://easybim.app/plugin

## Troubleshooting

- The tool list shows only session tools: Revit is closed or the MCP connection in Revit is off.
- Logs: `%APPDATA%\easyBIM\MCP\mcp.log`, also available from **easyBIM > Cora > Logs** in Revit.

## Version compatibility

| Claude plugin | easyBIM plugin for Revit | Revit |
| --- | --- | --- |
| 0.3.0 | 1.5.x or later | 2022 to 2027 |
