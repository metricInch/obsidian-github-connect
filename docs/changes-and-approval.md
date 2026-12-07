# Changes, collaboration and approval

Status, 2026-12-07: steps 1 (ground truth) and 2 (collaboration) are built in plugin 0.7.0 on branch
`changes-approval`, not released and not tried against the real GitHub yet. The GitHub setup below is not done yet.

## Goal

A vault repo's `main` is the company's ground truth. Every addition, edit and deletion reaches `main`
only after an approver for that repo says yes. Until then, people can work on a note alone or together,
from Obsidian (desktop or phone) or from GitHub's web editor.

**GitHub enforces the rule, not the plugin.** A ruleset on `main` refuses any change that skips approval,
whether it comes from Obsidian, the git command line, a script or the GitHub website. The plugin only makes
the approved path easy. If the plugin has a bug, `main` stays safe.

Why now: twice (2026-11-25 `ae35956`, 2026-11-30 `dfa38f0`) a Sync from an out-of-date folder pushed an
old copy of Vault onto `main` (313 files rolled back; 20 deleted files brought back). Each was undone by
hand. Under this design, each would have shown up as a 313-file change waiting for approval.
(Why that Sync sent an old copy is a separate plugin bug, not looked into yet.)

## Words

| Word | Meaning | On GitHub |
|---|---|---|
| **Governed vault** | a repo whose `main` requires approval | branch ruleset with a pull-request rule |
| **Change** | a set of note edits, additions and deletions that land together | branch `change/<login>/<slug>` + pull request |
| **Approver** | a person who can say yes for a repo (or for one folder of it) | code owner in `.github/CODEOWNERS` |
| **Collaborator** | anyone else working on the same change | anyone with write access who joins the branch |
| **Change link** | the link that opens a change in someone else's Obsidian | `obsidian://github-connect?repo=…&change=…&file=…` |

A change moves through these states:

```
Draft ──Publish──▶ In review ──approved──▶ Merged (in main)
  ▲                   │
  └─changes requested─┘            any state ──Discard──▶ Closed
```

| State | Who sees it | GitHub |
|---|---|---|
| Draft | author and collaborators; no approver is asked yet | draft PR |
| In review | approvers get a request, in Obsidian and from GitHub | ready for review, auto-merge on |
| Merged | everyone: it is now `main` | merged by squash: one commit on `main` per approved change |
| Closed | nobody gets it | PR closed, branch kept, so reopening restores it |

## What each person does

### Author: edit and publish
1. Edit, add, delete or rename notes as usual. No button: a few seconds after you stop, the plugin commits them to
   your draft, a branch `change/<you>/…` on this device (offline too). Nothing goes to GitHub yet.
2. The panel shows the draft under the vault: `Draft · 3 notes · on this device only · Publish`. Your other devices
   don't see it: a draft stays on the device that made it until you publish it.
3. **Publish** opens a short form: title (filled in from the note names), an optional "why", and the file list
   marked Added / Edited / Deleted. Confirm: the branch is pushed, its pull request opens ready for review with
   auto-merge on, and the change goes to In review. Edits to its notes after that are tracked in it and go out
   with **Publish update**; other edits start a new draft.
4. When it is approved, it merges by itself, and the next Sync says `"<title>" is in main, approved by <name>`.
   If changes are requested instead, Sync shows the comment, the change goes back to Draft, and you fix it and Publish again.

Deleting a note in a governed vault only *proposes* deleting it. Everyone else still has the note until the change merges.

### Several notes, one publish
- Every edit you make goes to your first draft, so one draft can collect many notes. One change is one approval.
- **Move to a new change** (right-click a note, or several selected notes): those notes leave their change and start a
  new draft. The old change gets them back at its base version, so it no longer touches them. Use it to split
  unrelated work so each part is approved on its own. It happens on the next Sync, which starts right away.
- **Publish** shows a checkbox per note, all ticked. Unticked notes move to a new draft before the rest is published.
  The window shows `Added · Edited · Deleted` counts and the approval rule read from GitHub ("Needs 1 approval from
  code owners"). It warns when the change deletes notes, and when it holds more than 20 notes.
- Nothing is stashed: unsent work is always on disk, and every Sync pushes it to its branch.

### Collaborate on a note
1. Right-click a note → **Collaborate on this note**. The note gets a change of its own (moved out of your draft if
   it was there; an unchanged note is held in it anyway). That change is pushed at once with a draft pull request, so
   everyone with access to the vault can see it, and the change link is copied:
   `obsidian://github-connect?repo=<repo>&change=<branch>&file=<path>`. **Copy change link** copies it again later.
2. Send the link anywhere (Slack, email, a comment). The link **only points to the change. It does not give access.**
   The plugin refuses links whose branch is not a `change/` branch, whose path has `..`, or whose repo is not in
   your vault list ("You don't have access to <repo>. Ask an owner.").
3. A colleague clicks the link. Obsidian opens, the plugin pulls the vault if it isn't on that device, adds them as an
   **assignee** of the change's pull request (that is the record of who joined, so the change follows them to their
   other devices), Syncs and opens the note. Without write access the join stops with a message.
4. Everyone edits. Edits to the shared note are committed on top of the shared branch, never to the joiner's own draft,
   and go out by themselves: near-live while the note is open, otherwise with the next Sync (every 5 minutes). Their
   other edits go to their own draft, which stays on their device until they publish it.
5. Any collaborator can **Publish**. **Leave this change** (people who joined, not the owner, who has Discard) sends your
   last edits, removes you as assignee, and puts the note back to `main`'s version on your device.

### Writing together, near-live
While a note of a change with assignees is open in the editor, that one change syncs on its own, without the whole vault:
3 s after typing stops, at least every 10 s while typing goes on, every 10 s when idle, and not while Obsidian is
hidden or a full Sync of that vault runs. The status bar shows `Live: <note> · synced <n> s ago`.

Each round downloads the change's branch, merges it with the text here, commits and pushes. If someone pushed first,
it downloads and merges again, up to 3 times. Merges are line by line, then word by word inside lines both sides
changed, so conflict markers appear only when two people changed the same word. Incoming text goes into the editor as
the smallest replacement, so the cursor stays where it is. If you typed during the round, your typing is merged in,
not overwritten.

Limits of doing this over git:
- **Seconds, not keystrokes.** Others see your text 3 to 10 seconds later, with no cursors and no presence. Typing
  together in real time needs a relay server (a CRDT such as Yjs), as specgit runs.
- **Same word, same moment = conflict view.** Rare, but a real character-level editor never has it.
- **Every round is a commit.** About 6 a minute per person typing. The change's branch gets long; the squash merge at
  Publish turns it into one commit on `main`.
- **Text notes only.** A note added or deleted, or one that is not open, waits for the next full Sync.
- **Online only.** Offline, rounds fail quietly (the status bar says why); the next full Sync catches up.

### Approver: approve
1. While Obsidian is open, the plugin checks every 30 seconds (and when the panel opens) for changes that wait for you:
   `Vault: 2 changes wait for your approval`. The panel has a **Waiting for your approval** section at the top.
   Outside Obsidian, GitHub's own email and mobile notifications already cover this, at no cost.
2. Open one. You see the title, the "why", the counts `Added 1 · Edited 2 · Deleted 0`, and each note's diff
   with removed lines in red and added lines in green. The diff comes from GitHub, so the plugin computes nothing.
3. **Approve** or **Request changes** (with a comment), or **Open on GitHub**. On approval, GitHub merges the change.

GitHub enforces these rules too:
- No one can approve their own change.
- If anyone pushes after an approval, the change needs approving again, so what merges is exactly what was approved.
- The last person to push a change cannot be the one who approves it.

## Sync in a governed vault (what the plugin does)

A vault folder has one working copy. It shows `main`, plus the notes of each open change you are in, in that change's version.
Local `main` only ever moves forward to GitHub's `main`; the plugin never commits to it.

**Tracking (local, no network).** A file event (create, modify, delete, rename) in the vault's folder commits the
edits 3 s after the last one: a note held by an open change goes to that change, any other edit to your own draft.
One note is in at most one open change per person. Commits are built from git trees, so the working copy stays as
described above. Tracking pauses while conflicts wait to be fixed, so no markers get committed.

**Sync (automatic, or the AutoSync button).**
1. Fetch `main`, and the branch of every open change on GitHub you are in: yours (`change/<you>/*`, which also
   follow you between devices) and the ones you joined. A draft not published yet is only here.
2. Commit any edit not tracked yet, the same way.
3. If a change's branch moved on GitHub (a collaborator, another device, a GitHub web edit), merge its notes with
   what is here (edited, or committed here and not pushed yet); what is here beyond theirs is committed on top of theirs.
   If `main` changed a note held by a **draft**, merge `main` into the draft (a merge commit, so the pull request shows only
   the change's own notes). Conflicts open the existing conflict view.
   A **published** change is left alone: a push would cancel its approvals. GitHub merges it with `main` at the end;
   if that conflicts, the panel shows **Fix on GitHub**, which opens GitHub's Resolve conflicts page.
4. Push the shared changes (shared from here, joined by someone, or someone else's you joined), opening a draft PR
   for a new one. Your drafts are pushed only by **Publish**, and a published change of yours by **Publish update**.
5. Move local `main` forward to GitHub's `main`. Write `main`'s new version of every note that no open change holds.
6. Read each change's PR:
   - merged: drop its notes from the overlay (they are `main` now);
   - closed: put its notes back to `main`'s version. Nothing is lost: the branch stays, and reopening the PR on GitHub restores the change;
   - changes requested: show the comment.

The plugin tells a governed vault from an ungoverned one by asking GitHub which rules apply to `main`
(`GET /repos/{owner}/{repo}/rules/branches/main`). That call needs only the read access the app already has.
If `main` has a pull-request rule, the vault is governed. If not, Sync works exactly as today. So a repo becomes
governed when its ruleset is turned on. The plugin has no setting for it.

Right-click menu on a note in a governed vault: **Collaborate on this note**, **Move to a new change**, **Copy change link**
(if the note is in a change), **Open change on GitHub**, and **Discard my edits to this note** for your own changes or
**Leave this change** for one you joined. Selecting several notes offers **Move N notes to a new change**. None has a command yet.

The folder knows which `main` it shows, and that only moves after `main`'s notes are written. So a Sync that stops halfway
can't mistake `main`'s newer notes for edits made here. That is what happened in the two November rollbacks.

**Automatic Sync (0.7.0-rc.4).** A governed vault syncs by itself (main in, shared changes out, never a draft):
- when Obsidian starts (the plugin asks GitHub once per vault whether it has the rule; a vault pulled later is
  checked right after its Pull);
- every 5 minutes;
- within a few seconds of `main` moving on GitHub, or of someone pushing to a shared change you are in. A check every 5 s (Obsidian in front) only lists GitHub's branches: one small git request, not counted in the API's 5,000-an-hour limit. A failed check waits a minute. A full round every 5 s would use 2,000-3,000 API calls an hour per vault and device, so the round only runs when something moved.
- on return to the foreground, if the last Sync was over 5 minutes ago.
Edits don't wait for it: tracking commits them locally as you work.

These automatic runs are quiet, and after a failure they wait 5 minutes before trying again. A vault without the rule is
never synced automatically, because there a Sync writes to `main`. If the rule is removed, the next automatic run
stops and leaves the vault manual.

## GitHub setup (an org owner, about 15 minutes per repo, no code)

Checked on 2026-12-07: the org is on Enterprise, so rulesets work. No vault repo has a rule on `main`, and none has a CODEOWNERS file.

1. **Approvers, per repo**: one team per vault repo, e.g. `vault-approvers`, `customervault-notes-approvers`,
   with write access to that repo. Each repo's `.github/CODEOWNERS` names its team: `* @IsometriaInternal/vault-approvers`.
   An org owner changes who approves by changing the team. Changing the CODEOWNERS file is itself a change that needs approval.
   A folder can have its own approvers: `customers/ @IsometriaInternal/customer-approvers`.
2. **Ruleset** on `main` (one org ruleset can target all vault repos):
   - require a pull request: 1 approval, code-owner review, dismiss stale approvals on push, require approval of the most recent push;
   - block force pushes and deletion;
   - bypass: org admins (emergencies) and the bots below.
   
   Recommended: a second ruleset on `change/**` that blocks force pushes and deletion, so nobody rewrites or deletes a
   change others are working on. Then GitHub can't delete a change's branch after merging, and the plugin's cleanup of an
   emptied change leaves the branch behind. Org admins (bypass) can clean them up. If that clutter bothers you, block
   only force pushes.
3. **Repo settings**:
   - allow auto-merge: on today for Vault, CustomerVault-Notes and CustomerVault-Staging; off for VaultGlobals and CustomerVault-Calls;
   - automatically delete head branches: off everywhere today;
   - squash merge only.
4. **GitHub App** `obsidian-github-connect`: add **Pull requests: read & write**. Today it has Contents: write and
   Metadata: read only. An org owner accepts the new permission.
5. **Who can propose**: pushing a change branch needs write access. Give team `isometria` write on the governed repos
   (today it has only triage on Vault). Once `main` is protected, write access lets people:
   - propose changes, but not land them;
   - merge a change only once an approver approved it;
   - push to and delete branches other than `main`.
   Approvals from people who are not code owners do not count.

**Bots** (decided: they keep writing to `main` directly for now). A ruleset can exempt apps, teams, roles and
deploy keys, but not one person.
- Easy, both are apps. Add them to the bypass list:
  - `github-actions[bot]`: the workflows in CustomerVault-Calls;
  - `customer-jobs[bot]`: CustomerVault-Notes.
- Not as easy, these push as a person:
  - Claude sessions committing as `claude` but pushing as oran-ov;
  - metricInch's `auto: sweep` on Vault.

  Either they open pull requests (Oran's sessions mostly do already), or a team holding those people is exempted.
  The exemption also covers those people's own git pushes. Their Obsidian should still ask for approval,
  since the plugin follows the rule (not checked yet).

**Rollout order:** release the plugin first. Then turn on the ruleset one repo at a time.
An old plugin version on a governed repo fails safely: GitHub refuses the push. But that user can't Sync until BRAT updates the plugin.

## Build order

1. **Ground truth.** GitHub setup + governed Sync + Publish + the approver inbox and review. This alone closes the stale-folder problem.
   *Plugin side built (0.7.0).* `npm test` runs it against a local git server and a fake GitHub API:
   - edits, additions and deletions go to a draft and never to `main`;
   - `main` is merged into a draft;
   - a Sync interrupted after the download;
   - a second device picking the change up;
   - a conflict between devices;
   - publish, merge (squash) and discard;
   - a vault turned governed while a refused commit was waiting.
2. **Collaboration.** *Built (0.7.0).* `npm test` also covers:
   - moving a note to a new change;
   - publishing part of a draft;
   - collaborating on an unchanged note;
   - joining by link, and refused links;
   - a joined change on the joiner's second device;
   - near-live merges (different lines, the same line, someone pushing first, the same word);
   - leaving.

   Not covered by tests, because they need a real Obsidian: the menus, the editor wiring and the status bar.
   Not covered because they need the real GitHub: assignees, and a pull request for a change with no edit yet (an empty commit).

Not planned until someone needs it:
- typing together in real time: needs a relay server we would run;
- Slack notifications: GitHub's own notifications cover outside Obsidian;
- comments on lines in the review window.

## Decided (2026-12-07)

1. **Which repos are governed**: chosen later, by hand, one repo at a time by turning on its ruleset. The plugin needs nothing per repo.
2. **Approvers**: per vault repo, through a team per repo (not `modifier`).
3. **Bots**: they stay on `main` through the ruleset's bypass list (see Bots above).
4. **Who can propose**: `isometria` gets write on the governed repos. With `main` protected, that means it can propose changes but not land them.
