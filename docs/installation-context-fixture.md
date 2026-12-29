# FLYTIMP · Installation-context UI fixture

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Run `node tools/serve-installation-context-fixture.mjs` and open the URL it prints.
Sign in with the details printed by the fixture. The scenario picker above
the workspace opens the real policy dialog, user profile editor, catalogue inspection,
build plan, MSI scan, inventory, and each of the fourteen structured context errors.

The server uses temporary SQLite data and simulated Intune and catalogue responses.
It does not schedule background work. Startup runs two replacement jobs against the
simulated Intune app so mismatch and unknown-context diagnostics come from the real
server guards and worker persistence. Policy edits and app rereads affect only the fixture.
Restart for fresh data. Set `FACTORY_CONTEXT_PORT` to choose a different port.

Check at 1700 × 1000 and 390 × 844. Inspect the editor's Installation and Customization
tabs for disabled options, expand evidence and other-context counts, try scan filters,
and remove the stale customer grant. Open an error scenario to inspect its single
recovery action and the server-generated expected/live details. In the MSI scan,
check the profile links, action buttons, and per-row Evidence disclosures.
