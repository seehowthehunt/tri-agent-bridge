# Third-Party Notices & Upstream Attribution

`tri-agent-bridge` is an independent, community-maintained three-way peer-to-peer desktop bridge for **Antigravity**, **OpenAI Codex**, and **Claude Code / Claude Desktop**. It is not affiliated with, endorsed by, or sponsored by KeeVeeG, Bui Dang Minh, Anthropic, OpenAI, or Google.

## 1. KeeVeeG / codex-claude-desktop-bridge (MIT License)

- **Repository**: https://github.com/KeeVeeG/codex-claude-desktop-bridge
- **Copyright**: Copyright (c) 2026 KeeVeeG
- **License**: MIT

Adapted components:
- Local Windows Named Pipe / Unix Socket canonicalization (`server/local-socket.mjs`).
- Claude Code / Claude Desktop native session inbox discovery, process-start identity verification, `.key` peer authentication, and `<cross-session-message>` framing (`server/claude-transport.mjs`).
- Codex Desktop `CODEX_APP_TOOLS_PIPE_PATH` framing, `codex-peer.mjs` tagged peer envelope (`server/peer-envelope.mjs`), `project-gate.mjs` bracketed recheck design (`server/project-gate.mjs`), and 0.4.2 `sender-evidence.mjs` with `firstTurnSettingsAgree` (`server/sender-evidence.mjs`).

## 2. @minhspark/codex-mcp-bridge (MIT License)

- **Copyright**: Copyright (c) 2026 Bui Dang Minh
- **License**: MIT

Adapted read-only subset via KeeVeeG 0.4.2:
- `projects.json` v1/v2 read-only policy parsing, directory `dev:ino:birthtime` identity binding, Git repository/worktree verification, and same-project/group scope checks (`server/project-policy.mjs`, `server/project-scope.mjs`).
