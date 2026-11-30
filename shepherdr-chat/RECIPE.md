# shepherdr-chat

A fork of [herdr-chat](https://github.com/ChmaraX/herdr-chat) 0.6.0 (MIT, see `LICENSE`): a native GUI
chat for Claude Code, Codex and Pi in a Herdr tab. Only the mods are forked; the host (the Node program
each chat talks to) is still herdr-chat's install, with `host.patch` applied.

## Mods

| Mod | Upstream | What it is |
|---|---|---|
| `shepherdr-chat` | `chat` | The chat itself. |
| `shepherdr-chat-agents` | `chat-agents` | The agents list; sub-agents open as chats. |
| `shepherdr-chat-menu` | `chat-menu` | The right-click menu, with Open/Continue as chat. |
| `shepherdr-new-chat` | `new-chat` | The New chat launcher and its commands (`shepherdr-new-chat.claude`, …). |
| `shepherdr-chat-tabs` | (Herdr's `tabs`) | The tab bar; showing a chat tab puts the keyboard in its prompt. |
| `shepherdr-chat-new-menu` | (Herdr's `new-menu`) | The + menu; agents start as chats. |

Commands follow the mod names (`shepherdr-chat.focus`, `shepherdr-chat.type:<text>`). Kept from
upstream so existing chats and other mods still line up: the host's terminal labels (`herdr-chat.*`),
its state in `data/herdr-chat/`, and shared keys (`chat.dirs`, `herdr-chat.update.*`).

## Changes from upstream

Marked `Local edit:` in the code.

- **Chat:** a Worktree box (start the chat in a new git worktree); no host until the first message;
  the last model and thinking level carried into new chats; plan usage limits in the footer; the
  chat's folder in shared `chat.dirs`.
- **Agents list:** the sidebar drawer (hover the rail), a 44px rail lined up with the full list,
  shared folds, pane names first, no per-row kind icons.
- **Menu:** a space's Folder….
- **New chat:** agents start in the space's folder; no upstream release check (its installer would
  undo `host.patch`).
- **Host (`host.patch`):** reads `mods/shepherdr-chat/config.json`, longer startup timeouts, plan
  limits passed to the footer, no cost estimate.

## Installing

1. Install herdr-chat 0.6.0 once, for its host:
   `curl -fsSL https://raw.githubusercontent.com/ChmaraX/herdr-chat/main/install.sh | sh -s -- --version 0.6.0`.
2. Patch the host: `patch -p1 -d ~/.local/share/herdr-chat/current < host.patch`.
3. Copy (or symlink) each folder under `mods/` into `~/.config/herdr-app/mods/`, and move the installer's
   `mods/chat/config.json` into `mods/shepherdr-chat/`.
4. `herdr-app check ~/.config/herdr-app/mods/<mod>` for each.

Don't run herdr-chat's update command afterwards: it replaces the host and reinstalls upstream's mods.
To take an upstream change, diff its release against `herdr-app/mods/` in the install and port it by hand.
