# Configuring `projects.json`

`tri-agent-bridge` enforces strict project isolation using a **read-only** JSON policy file (`projects.json`, compatible with KeeVeeG 0.4.2 v2 schema). The bridge never writes or edits this file — you manage it yourself outside MCP.

> **Tip — Visual Manager Available**: Instead of editing `projects.json` by hand, you can use the standalone **Tri-Bridge Policy Manager** in [`tools/policy-ui/`](../tools/policy-ui/README.md) (or download `tri-bridge-policy-ui-win64.zip` from GitHub Releases and double-click `TriBridgePolicyManager.exe`). It replaces the `projects.json` policy management role of Local Card Bridge across Antigravity, Codex, and Claude. *(Note: if you also use Codex → Claude `request_card` native session-launch cards, the separate `auto_start_cards` switch in Claude's Local Card Bridge Desktop extension remains independent of `projects.json`.)*

## File Location (Precedence Order)

1. `TRI_BRIDGE_PROJECT_POLICY` environment variable
2. `CODEX_CLAUDE_BRIDGE_PROJECT_POLICY` environment variable
3. Default path: `%USERPROFILE%\.config\GptClaudeBridge\projects.json`

If no policy file exists (or if it is symlinked, unreadable, or invalid JSON), all cross-session sends fail closed.

## Minimal Example (v2 Schema)

```json
{
  "version": 2,
  "grants": [
    {
      "kind": "project",
      "path": "C:\\Projects\\frontend",
      "identity": "123456789:112233445566:1700000000000000000"
    },
    {
      "kind": "project",
      "path": "C:\\Projects\\backend",
      "identity": "123456789:665544332211:1700000000000000000"
    }
  ],
  "denies": [],
  "communicationGroups": [
    [
      "C:\\Projects\\frontend",
      "C:\\Projects\\backend"
    ]
  ]
}
```

### Fields

- **`version`**: Use `2` (group-based communication model).
- **`grants`**: List of authorized directories. Each entry needs:
  - `kind`: `"project"` (single project) or `"parent"` (authorizes subdirectories under a parent folder).
  - `path`: Canonical absolute directory path.
  - `identity`: Filesystem identity fingerprint (`dev:ino:birthtimeNs`) to prevent path-swap tricks.
  - `repository` *(optional)*: For Git repositories, binds the `.git` common directory identity as well.
- **`denies`**: Directories that are always blocked (same binding format as `grants`; takes precedence over `grants`).
- **`communicationGroups`**: Array of groups, where each group is an array of absolute directory paths.
  - Sessions inside the **same authorized project** can always talk to each other.
  - Sessions in **different projects** can talk **only** if both projects appear in the same group.
  - Leave `communicationGroups: []` to allow **same-project messaging only**.

## Generating Accurate `path` and `identity` Values

You can compute exact bindings for any local folder using the bridge's built-in helper from the repository root:

```powershell
node --input-type=module -e "import { directoryBinding } from './server/project-policy.mjs'; console.log(JSON.stringify({ kind: 'project', ...directoryBinding('C:\\Projects\\frontend') }, null, 2));"
```

Replace `C:\\Projects\\frontend` with your own project path, paste the output object into `grants`, and list any cross-project paths that should talk to each other inside a group under `communicationGroups`.

## Verifying Your Policy

After saving `projects.json`, run `bridge_doctor` (or `bridge_policy`) in any connected AI session. You should see:
- `policy.enabled: true`
- `policy.version: 2`
- `policy.grants` and `policy.groups` matching your file.
