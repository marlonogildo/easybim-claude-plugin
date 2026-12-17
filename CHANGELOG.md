# Changelog

## 0.3.0

- First Claude plugin package (.plugin) of the easyBIM Revit MCP bridge.
- Every tool carries MCP annotations (title, readOnlyHint or destructiveHint).
- Claude plugin profile: client-safe tool names, neutral descriptions and execute_csharp off unless enabled in the plugin settings.
- Claude plugin profile: generic job dispatchers (jobs.submit, submit_mcp_job) are hidden; every Revit capability is called by its own tool name. jobs.list, jobs.get_status, jobs.get_result and jobs.cancel stay available.
