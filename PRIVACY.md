# Privacy Policy: easyBIM for Revit (Claude plugin)

Last updated: December 15, 2026. To be published at https://easybim.app/privacidade/claude.

This policy covers the easyBIM for Revit plugin for Claude ("the Claude plugin"). The easyBIM plugin for Revit and easyBIM accounts are covered by the easyBIM terms and privacy policy.

## What data the Claude plugin handles

- Data from the Revit models you have open, such as element IDs, categories, parameters, geometry summaries, views, sheets, warnings and file names, when Claude calls a tool you allow.
- Session details of the Revit processes on your computer: Revit version, process ID, active document title and a local session token.
- The content of the requests Claude sends to the tools, such as parameters, code you approve with execute_csharp, and the results.

## How the data is used

The Claude plugin uses this data only to run the tool Claude called and to return the result to Claude in your conversation. It does not use the data for advertising, profiling or training.

## Where the data goes and how it is stored

- The Claude plugin talks only to Revit on the same computer, over Windows named pipes restricted to your Windows account. It opens no network port.
- The Claude plugin sends no data to easyBIM servers or to any other third party.
- Tool results become part of your conversation with Claude and are handled by Anthropic under its own terms and privacy policy.
- The easyBIM plugin keeps local diagnostic logs and traffic estimates in `%APPDATA%\easyBIM\MCP` and session records in `%LOCALAPPDATA%\easyBIM\Revit\MCP\sessions` on your computer. The log is capped in size and rotated. You can delete these files at any time.

## Sharing with third parties

easyBIM does not sell, rent or share data handled by the Claude plugin.

## Retention

The Claude plugin keeps nothing after the tool call ends. Local logs stay on your computer until they are rotated or you delete them. Session records are removed when the Revit process ends.

## Your choices

- Turn the Claude plugin off in Claude, or close Revit, at any time.
- Keep "Allow C# execution" off to prevent code from running inside Revit.
- Claude asks for your approval before tools that change the model.

## Contact

Privacy questions: https://easybim.app/contato
