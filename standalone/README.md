# Pixel Agents Standalone

Run the pixel office in any browser without VS Code.

## Requirements

- [Bun](https://bun.sh) runtime
- Claude Code sessions writing to `~/.claude/projects/`

## Run

```sh
# From repo root — build the webview first
npm run build

# Start the server
cd standalone
bun run server.ts
```

Open http://localhost:3247

Active Claude Code sessions (any project) appear automatically within 5 seconds.
The office layout is shared with the VS Code extension via `~/.pixel-agents/layout.json`.
