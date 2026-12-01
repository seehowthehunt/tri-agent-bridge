# Tri-Bridge Policy Manager (`tools/policy-ui`)

**Zero-dependency local visual manager and native Windows confirmation-popup CLI for `tri-agent-bridge`'s `projects.json` policy file (100% KeeVeeG 0.4.2 v2 compatible).**

English | [简体中文](./README.zh-CN.md)

> **Security Boundary**: This tool is a **standalone human-operated utility**, completely decoupled from `tri-agent-bridge`'s read-only MCP bridge (`server/`). `scripts/install.mjs` never copies this tool into any AI client plugin directory, and MCP servers never gain write access to `projects.json`.

---

## Two Ways to Use It

### 1. Visual Cross-Project Group Manager (Double-Click, Zero Resident Tray)
Build or download `TriBridgePolicyManager.exe` (only **~11.5 KB**, bundled in GitHub Releases as `tri-bridge-policy-ui-win64.zip`) and double-click it, or run `node bin/start.mjs`:
- Opens directly to your **Cross-Project Communication Groups** (`Group #1`, `Group #2`, …).
- Click **"+ 选择文件夹加入"** to open the native Windows folder picker — automatically resolves canonical NTFS `dev:ino:birthtimeNs` identity, Git repository/worktrees, and companion project grants.
- Click **"设置与备份"** (top-right drawer) to authorize parent workspace folders (enabling automatic same-project messaging for all subprojects), manage denies, inspect the connectivity matrix, or roll back any automatic backup snapshot.
- Closing the window automatically stops the local Node.js server (no background tray process).

### 2. Native Confirmation-Popup CLI for Antigravity / Claude / Codex (No Extra MCP Needed)
Any AI agent can request a group change with a single command — **no `--yes` / `--force` flag exists**, and a TopMost native Windows confirmation dialog always appears in the center of the screen (default focus on **Reject**) requiring an explicit human click on **Allow**:

```powershell
# Create a new cross-project communication group
TriBridgePolicyManager.exe group-add "E:\Projects\frontend" "E:\Projects\backend" --from codex --reason "API integration"

# Add a project to existing Group #1
TriBridgePolicyManager.exe group-add "E:\Projects\shared" --group 1 --from claude

# Remove a project from Group #1 / Delete Group #1
TriBridgePolicyManager.exe group-remove "E:\Projects\backend" --group 1
TriBridgePolicyManager.exe group-delete --group 1

# Read-only status (no popup)
TriBridgePolicyManager.exe status
```

*(You can also invoke `node bin/cli.mjs ...` directly with identical behavior.)*

---

## Security Guarantees

- **Strict Human-in-the-Loop**: No `--yes`, `-y`, or `--force` bypasses exist; closing the dialog or pressing Enter/Esc rejects and leaves `projects.json` untouched.
- **Backup + Atomic Write**: Validates KeeVeeG v2 schema, 256 KiB cap, and SHA-256 optimistic revision lock; automatically saves a timestamped backup under `backups/` before same-directory `fsync` + atomic rename (`nlink === 1`, non-symlink).
- **Hardened Localhost UI**: Binds strictly to `127.0.0.1` on an ephemeral random port with a 256-bit launch token exchanged into an `HttpOnly; SameSite=Strict` cookie, plus strict `Host` (DNS rebinding), `Origin`, `Sec-Fetch-Site`, and `X-CSRF-Token` checks.

---

## Build `.exe` & Run Tests

```powershell
cd tools/policy-ui

# Compile TriBridgePolicyManager.exe (~11.5 KB) using Windows' built-in csc.exe
node scripts/build-exe.mjs

# Run unit, security, and cross-bridge parity tests
node --test "tests/*.test.mjs"
```
