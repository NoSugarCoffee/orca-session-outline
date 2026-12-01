# Orca Session Outline

Follow a local Codex or Claude Code session from Orca's sidebar. Track a session once and keep chatting. The plugin reads the session's existing transcript as it grows. It does not send messages or commands to the agent.

![Session Outline showing the goal, a document, and a pull request in a sample session](docs/session-outline.png)

## Track a session

1. Open **Session Outline** in an Orca workspace where you use Codex or Claude Code.
2. Choose a session and select **Track session**. The provider and short session ID distinguish chats with similar titles.
3. Select a document or pull request to open it. Expand its turn to read the request that produced it.

Tracking continues with the sidebar closed. When Orca restarts, the worker catches up with saved sessions. **Stop tracking** ends updates for the selected session.

## Run the development plugin

Use Orca desktop 1.4.283 or newer. From a checkout of this branch, run:

```sh
orca plugin validate .
orca plugin dev load .
```

Review the access Orca displays. If you choose to approve the plugin, use the command and fingerprint printed by Orca. Open **Session Outline** from the plugin panels.

The trusted worker reads local provider files and stores tracking state locally. Session availability depends on a matching workspace and a readable primary transcript. Artifact attribution uses tool results. A URL in conversation text alone does not qualify as a created artifact.

## Test

Use Node.js 22 or newer and run `npm test`. The test fixtures contain synthetic conversations.
