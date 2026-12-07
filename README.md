# GitHub Connect for Obsidian

## For the team: ready vault (no setup)

Download **[Isometria-Vault.zip](https://github.com/metricInch/obsidian-github-connect/releases/latest/download/Isometria-Vault.zip)**. It has everything already: this plugin, BRAT (keeps it up to date), Homepage and the Minimal theme.

**Computer:** unzip it anywhere outside iCloud/Dropbox → Obsidian → **Open folder as vault** → choose *Isometria Vault* → **Trust author and enable plugins**. The welcome note and the GitHub vaults panel open by themselves: Sign in, then Pull.

**iPhone / iPad:** in the Files app, unzip it and move the *Isometria Vault* folder into **On My iPhone → Obsidian** (not iCloud) → open Obsidian and pick it → **Trust author and enable plugins** → same as above.


Sign in to GitHub without a password or personal token (OAuth device flow via a GitHub App), then push and pull notes to a repository.

## Setup
Built for the **IsometriaInternal** organization. The GitHub App `Obsidian-GitHub-Connect` (client ID `Iv23liN72h2n3K7zuhDS`, public by design) is owned by the org and can only be installed there.

1. An org owner installs the app on the vault repos: Org → Settings → GitHub Apps → Obsidian-GitHub-Connect → Configure → **Only select repositories**.
2. In Obsidian: Settings → GitHub Connect → **Sign in** (enter the code on github.com and approve), then open **GitHub vaults** (ribbon icon or command). It opens in the right sidebar: every IsometriaInternal repo you can access, each with its own **Pull** / **Link** / **Sync** button. Jobs run in the background: close the panel or keep writing; a notice says when each finishes, and the status bar shows progress on desktop.

**Shareable links:** Obsidian's own right-click **Copy Obsidian URL** includes your local vault name, so the link fails for anyone who named theirs differently. The plugin removes the vault name from it (right-click → **Copy path → as Obsidian URL**, the *Copy Obsidian URL for current file* command, tab menus), so the link works for everyone. Turn it off with the *Shareable links* toggle at the bottom of the GitHub vaults panel.

Access is the intersection of repos the app is installed on and repos the user can reach. Remove a user from the repo, team or org to cut them off.

## How sync works
Real git in the plugin ([isomorphic-git](https://isomorphic-git.org)), no git install needed, same code on desktop and mobile.

- **Pull** (first time): shallow clone, only the latest commit, into a vault folder named after the repo. Each folder is its own git repo and syncs on its own.
- **Sync**: commit everything changed in that folder (edits, new and deleted notes) as one commit, fetch only the new commits, merge, push.
- **Conflicts**: if a note was edited here and on GitHub, Sync stops and opens the conflict view: the whole note, each conflict inline with *Yours* (green) and *GitHub* (blue), and **Accept yours / Accept GitHub's / Accept both** above it. **Save and sync** finishes the merge. Closed it? The vault's **Resolve** button or the *Resolve sync conflicts* command opens it again. The note itself carries `<<<<<<< Yours` / `>>>>>>> GitHub (last sync by …)` markers, so **Edit by hand** works too; Sync refuses while markers remain.
- A folder that already exists without git (pulled by 0.4.0, or made by hand) shows **Link**: it becomes a git repo in place. Notes edited since the 0.4.0 pull and new notes are kept and sent on the next Sync; untouched notes get GitHub's latest version.
- Empty repos work: Pull, add notes, Sync makes the first commit on `main`.

## Vaults that need approval
When a vault's `main` requires approval (a GitHub ruleset with a pull-request rule), the plugin sees it and Sync never sends anything to `main`:

- **It syncs by itself**: when Obsidian starts, every 5 minutes, and 30 seconds after you stop typing in one of its notes. It stays quiet unless there is news (a change merged, closed or sent back) or a conflict to fix; errors show on the vault's row. Its button reads **AutoSync** (green); clicking it syncs now. A vault without the rule syncs only when you press Sync, because there Sync writes to `main`.
- **Your edits** (new, edited and deleted notes) go to your draft change: a branch `change/<you>/…` with a draft pull request. It is listed under the vault in the panel, and your other devices pick it up. Your folder keeps showing your version of those notes; every other note still updates from `main` on each Sync.
- **Publish** (on the change's row) asks for approval, with a title and an optional "why". The approvers come from the repo's `.github/CODEOWNERS`. The change merges by itself once approved (auto-merge). Edits made afterwards start a new draft, except edits to notes the change already holds: those go into it, and GitHub asks for approval again.
- **Approvers**: *Waiting for your approval* at the top of the panel (checked every 10 minutes, with a notice) → **Review** shows what is added, edited and deleted → **Approve** or **Ask for changes**.
- While a change is a draft, `main`'s newer edits to its notes are merged in, with the same conflict view as above. A published change is left as it is. If it conflicts with `main`, **Fix on GitHub** opens GitHub's conflict page.
- Right-click a note in a change: **Discard my edits to this note** (back to `main`'s version; an empty change closes), **Open change on GitHub**.
- **Several notes, one publish**: everything you edit collects in your draft. **Move to a new change** (one note or several selected) splits notes into a draft of their own. **Publish** has a checkbox per note; unticked ones move to a new draft.
- **Collaborate on this note** (right-click) gives the note a change of its own and copies its link (`obsidian://github-connect?repo=…&change=…&file=…`). Whoever opens it, with write access to the vault, joins: they become an assignee of the pull request, get the note, and their edits to it go to that change. **Leave this change** undoes that.
- **Near-live**: while a shared note is open, its change syncs every 3–10 seconds, merging word by word. The status bar shows `Live: <note> · synced <n> s ago`. Conflict markers only when two people change the same word.

It needs the app's **Pull requests: read & write** permission. Design and setup: [docs/changes-and-approval.md](docs/changes-and-approval.md).

## Install for testing
With [BRAT](https://github.com/TfTHacker/obsidian42-brat): Add beta plugin → `metricInch/obsidian-github-connect`.

## Build
`npm run starter` builds `dist/Isometria-Vault.zip` (pinned upstream plugin versions).

**Release:** bump `version` in `manifest.json` and `package.json` and merge to `main`. The `release` workflow builds, tests and publishes that version with `main.js`, `manifest.json` and `Isometria-Vault.zip`; a version that already has a release is skipped.

`npm i && npm run build`, then copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/github-connect/`.

## Security
- Requires Obsidian 1.11.4+. The GitHub token is kept in Obsidian's secret storage (`app.secretStorage`), not in the vault's `data.json`, so it does not travel with a synced or committed vault.
- The token can only reach repositories where the GitHub App is installed **and** the signed-in user has access, with only the app's permissions (Contents). Revoke it under GitHub → Settings → Applications.
