# Orca Session Outline

See the main goal, side discussions and outputs of a local Codex or Claude Code session in Orca’s sidebar. Track the session once and keep chatting. One background worker follows the transcript, even when the sidebar is closed.

![A sample session branches into a shell alias and tab completion. The alias rejoins the guide before a pull request is opened.](docs/session-outline.png)

[Five-second walkthrough of the mainline filter and nested branches](docs/walkthrough.mp4)

## Install

Run this command with Orca desktop 1.4.283 or newer.

```sh
orca plugin install NoSugarCoffee/orca-session-outline
```

Orca displays the plugin’s requested access and an approval command bound to this version. After installation, open **Session Outline** in the sidebar.

## Track a session

1. Open **Session Outline** in an Orca workspace where you use Codex or Claude Code.
2. Choose a session and select **Track session**. The provider and short session ID distinguish chats with similar titles.
3. Select a document or pull request to open it. Expand its turn to read the request that produced it.

Tracking continues with the sidebar closed. When Orca restarts, the worker catches up with saved sessions. **Stop tracking** ends updates for the selected session.

## Follow the current tab

Select **Follow current tab** beside the session picker. As you switch between local Codex and Claude Code tabs or terminal panes, the panel shows the matching conversation. Viewing a session this way previews its transcript while the panel is open. Select **Track session** to keep that session updated in the background.

Follow mode reads the local desktop’s saved tab layout and session identities. It has been tested with Orca 1.4.283 on macOS. On Windows, remote workspaces, or desktop versions with an unrecognized layout, the panel shows the picker. Choosing a session pins it and turns following off. Turning following off yourself restores your last manual selection.

## Read the graph

The first prompt sets the main goal. A side discussion gets its own lane. A parked lane ends with a filled dot. Returning to the main task changes the focus. A joining line means the conversation explicitly brought a result back. Select **Mainline only** to hide detours, or expand a turn to see the source prompt.

By default the worker uses wording such as “by the way,” “park that,” or “fold this into the main guide.” An abrupt change of subject can go undetected. To analyze implicit shifts, set **Local model endpoint** and **Local model name** in Orca’s settings for Session Outline. Use the full chat completions URL of a model you already serve on loopback, for example `http://127.0.0.1:11434/v1/chat/completions`. The worker sends short excerpts of completed turns to that endpoint. Artifact links always come from transcript evidence.

## Run the development plugin

Use Orca desktop 1.4.283 or newer. From a checkout of this branch, run:

```sh
orca plugin validate .
orca plugin dev load .
```

Review the access Orca displays. If you choose to approve the plugin, use the command and fingerprint printed by Orca. Open **Session Outline** from the plugin panels.

The trusted worker reads local provider files and stores tracking state locally. Session availability depends on a matching workspace and a readable primary transcript. Artifact attribution uses tool results. A URL in conversation text alone does not qualify as a created artifact.

## Test

Use Node.js 22.13 or newer and run `npm test`. Run `node scripts/evaluate.mjs` to score branch starts against the synthetic Codex and Claude Code examples. To score a local model, set `OUTLINE_MODEL_ENDPOINT` and `OUTLINE_MODEL` for that command.
