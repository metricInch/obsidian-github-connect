import { Buffer } from "buffer";
import git, { GitHttpRequest, GitHttpResponse } from "isomorphic-git";
// @ts-ignore: no types; the 3-way line merge isomorphic-git itself uses
import diff3Merge from "diff3";
import {
  App, DataAdapter, ExtraButtonComponent, setTooltip, ItemView, MarkdownView, Modal, Notice, Plugin, PluginSettingTab, Setting, Stat, TAbstractFile, TFile, WorkspaceLeaf,
  RequestUrlResponse, normalizePath, requestUrl,
} from "obsidian";

// isomorphic-git needs Node's Buffer; Obsidian mobile has none.
(globalThis as any).Buffer ??= Buffer;

// synced: repo -> last successful sync (ms). merging: repo -> unfinished merge waiting for the user.
interface Settings {
  login: string; id: number; expires: number;
  synced: Record<string, number>;
  merging: Record<string, { theirs: string; files: string[] }>;
  vaultlessLinks: boolean; // "Copy Obsidian URL (no vault)" in the file menu
  changes: Record<string, Change[]>; // governed vaults: repo -> your open changes on this device
  seen: Record<string, string>; // governed vaults: repo -> the main commit this folder shows
  moves: Record<string, Move[]>; // governed vaults: notes to move to a new change on the next Sync
}
// Notes going to a new change (branch named up front, so its link can be copied before the Sync).
// hold: keep them in it even while unchanged (a note shared to work on together).
interface Move { branch: string; files: string[]; hold?: boolean }
// Where text is read and written: the open editor, or the note on disk.
export interface Doc { read(): string | Promise<string>; write(now: string, next: string): void | Promise<void> }
// A change: notes on their way to main, on branch change/<login>/<stamp>. Edits are committed to it on this device
// as you work; it reaches GitHub (with a pull request) only when you publish it, or share it to work on together.
// tip = the branch commit this folder shows (local); pushed = the commit GitHub has, as last sent or downloaded
// (none: only on this device); base = the main commit it was last brought up to date with.
interface Change {
  branch: string; tip: string; base: string; files: string[]; pushed?: string;
  pr?: number; id?: string; url?: string; title?: string; state?: string;
  hold?: string[]; // notes kept in the change while unchanged (shared to work on together)
  people?: string[]; // assignees: who joined it from a change link
}
// A pull request that waits for your approval.
interface Ask { repo: string; number: number; title: string; url: string; by: string }
const DEFAULTS: Settings = { login: "", id: 0, expires: 0, synced: {}, merging: {}, vaultlessLinks: true, changes: {}, seen: {}, moves: {} };
// GitHub App "Obsidian-GitHub-Connect", owned by and installable only on IsometriaInternal.
const CLIENT_ID = "Iv23liN72h2n3K7zuhDS"; // public by design: device flow has no secret
const OWNER = "IsometriaInternal";
const SECRET = "github-connect-token";
const REFRESH = "github-connect-refresh";
const VIEW = "github-vaults";
const FORM = { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" };

export default class GitHubConnect extends Plugin {
  s: Settings = { ...DEFAULTS };
  base = "https://github.com"; // git host; tests point it at a local server
  busy = new Set<string>();
  // Background jobs: run in the plugin, not in any view, so closing the panel doesn't stop them.
  jobs = new Map<string, { step: string; frac?: number; t0: number }>();
  errors: Record<string, string> = {};
  names?: string[]; // cached vault list
  listeners = new Set<(structural: boolean) => void>();
  statusEl?: HTMLElement;

  // Token lives in Obsidian's secret storage, not in the vault's data.json.
  get token() { return this.app.secretStorage.getSecret(SECRET) ?? ""; }
  set token(v: string) { this.app.secretStorage.setSecret(SECRET, v); }
  get refresh() { return this.app.secretStorage.getSecret(REFRESH) ?? ""; }
  set refresh(v: string) { this.app.secretStorage.setSecret(REFRESH, v); }
  renewing?: Promise<boolean>;

  // Expiring tokens: 8h access token + refresh token. Without expiry GitHub sends no expires_in.
  keep(t: { access_token: string; refresh_token?: string; expires_in?: number }) {
    this.token = t.access_token;
    this.refresh = t.refresh_token ?? "";
    this.s.expires = t.expires_in ? Date.now() + t.expires_in * 1000 : 0;
  }

  async signOut() {
    this.token = this.refresh = this.s.login = "";
    this.names = undefined;
    this.s.expires = this.s.id = 0;
    await this.save();
  }

  // Device-flow tokens refresh without a client secret (GitHub docs). One refresh at a time:
  // refresh tokens rotate, so a second parallel refresh with the old one would fail.
  renew() {
    return (this.renewing ??= (async () => {
      if (!this.refresh) return false;
      const t = (await requestUrl({ url: "https://github.com/login/oauth/access_token", method: "POST", throw: false, headers: FORM,
        body: `client_id=${CLIENT_ID}&grant_type=refresh_token&refresh_token=${encodeURIComponent(this.refresh)}` })).json;
      if (!t.access_token) return false;
      this.keep(t);
      await this.save();
      return true;
    })().finally(() => (this.renewing = undefined)));
  }

  async fresh() {
    if (this.s.expires && Date.now() > this.s.expires - 60_000) await this.renew();
  }

  async onload() {
    const d = (await this.loadData()) ?? {};
    if (d.token) { this.token = d.token; delete d.token; } // move 0.1.0 plaintext token out of data.json
    this.s = { ...DEFAULTS, synced: {}, merging: {}, changes: {}, seen: {}, moves: {}, ...d };
    // 0.7.0-rc.1..3 pushed every change at once: what it synced is what GitHub has
    for (const cs of Object.values(this.s.changes)) for (const c of cs) if (c.pr && c.pushed === undefined) c.pushed = c.tip;
    await this.save();
    this.addSettingTab(new Tab(this.app, this));
    this.registerView(VIEW, (leaf) => new VaultsView(leaf, this));
    this.addRibbonIcon("github", "GitHub vaults", () => this.openView());
    this.statusEl = this.addStatusBarItem(); // desktop only; mobile has no status bar
    // First run (nothing pulled yet): open the panel so nobody has to find the icon.
    this.app.workspace.onLayoutReady(() => { if (!Object.keys(this.s.synced).length) this.openView(); });
    this.app.workspace.onLayoutReady(() => this.claudeMd().catch(() => {}));
    // Changes waiting for your approval: now, then every 10 minutes while Obsidian is open.
    this.app.workspace.onLayoutReady(() => this.checkInbox());
    const fail = (repo: string) => (e: any) => new Notice(`${repo}: ${e.message}`, 15000);
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      const [repo, ...rest] = file.path.split("/"), f = rest.join("/");
      if (!(file instanceof TFile) || !this.s.seen[repo]) return; // notes of governed vaults only
      const c = this.s.changes[repo]?.find((x) => x.files.includes(f)), own = !c || owns(c, this.s.login);
      menu.addItem((i) => i.setTitle("Collaborate on this note").setIcon("users").onClick(() => {
        const link = this.collaborate(repo, f);
        navigator.clipboard.writeText(link).then(() => new Notice("Change link copied. It works for people with access to this vault."));
        this.run(repo);
      }));
      if (own) menu.addItem((i) => i.setTitle("Move to a new change").setIcon("git-branch").onClick(() => { this.move(repo, [f]); this.run(repo); }));
      if (!c) return;
      if (c.pr) menu.addItem((i) => i.setTitle("Copy change link").setIcon("link").onClick(() =>
        navigator.clipboard.writeText(changeLink(repo, c.branch, f)).then(() => new Notice("Change link copied"))));
      if (c.url) menu.addItem((i) => i.setTitle("Open change on GitHub").setIcon("git-pull-request").onClick(() => window.open(c.url)));
      if (own) menu.addItem((i) => i.setTitle("Discard my edits to this note").setIcon("undo").onClick(() => this.discard(repo, f).catch(fail(repo))));
      else menu.addItem((i) => i.setTitle("Leave this change").setIcon("log-out").onClick(() =>
        this.leave(repo, c).then(() => new Notice(`${repo}: left "${c.title}"`), fail(repo))));
    }));
    this.registerEvent(this.app.workspace.on("files-menu", (menu, all) => {
      const files = all.filter((x) => x instanceof TFile), repo = files[0]?.path.split("/")[0] ?? "";
      const fs = files.map((x) => x.path.slice(repo.length + 1));
      if (!this.s.seen[repo] || files.some((x) => !x.path.startsWith(`${repo}/`))) return;
      if (fs.some((f) => this.s.changes[repo]?.some((c) => !owns(c, this.s.login) && c.files.includes(f)))) return;
      menu.addItem((i) => i.setTitle(`Move ${fs.length} notes to a new change`).setIcon("git-branch").onClick(() => { this.move(repo, fs); this.run(repo); }));
    }));
    this.registerObsidianProtocolHandler("github-connect", (q) => {
      this.join(q).catch((e) => new Notice(`GitHub: ${e.message}`, 15000));
    });
    // Near-live: a shared note open in the editor syncs its change every few seconds.
    this.registerEvent(this.app.workspace.on("editor-change", () => { this.typed = Date.now(); }));
    // Edits in a vault that needs approval are committed to your local draft as you work, no button, no network.
    // "create" also fires for every file while Obsidian loads, so it is hooked once the layout is ready.
    const watch = (f: TAbstractFile, old?: string) => { this.touched(f.path); if (old) this.touched(old); };
    this.registerEvent(this.app.vault.on("modify", (f) => watch(f)));
    this.registerEvent(this.app.vault.on("delete", (f) => watch(f)));
    this.registerEvent(this.app.vault.on("rename", (f, old) => watch(f, old)));
    this.app.workspace.onLayoutReady(() => this.registerEvent(this.app.vault.on("create", (f) => watch(f))));
    this.register(() => Object.values(this.timers).forEach((t) => clearTimeout(t)));
    this.registerInterval(window.setInterval(() => this.liveTick(), 1000));
    // Vaults that need approval download main by themselves: at start, then every 5 min. Others stay manual.
    this.app.workspace.onLayoutReady(() => this.whoami().then(() => this.autoStart()));
    this.registerInterval(window.setInterval(() => this.autoTick(), 1000));
    this.addCommand({ id: "sign-in", name: "Sign in", callback: () => this.signIn().catch((e) => new Notice(`GitHub: ${e.message}`)) });
    this.addCommand({ id: "vaults", name: "Open vaults", callback: () => this.openView() });
    this.addCommand({ id: "sync-current", name: "Sync the vault of the current note", checkCallback: (checking) => {
      const repo = this.app.workspace.getActiveFile()?.path.split("/")[0];
      if (!repo || !this.s.synced[repo]) return false;
      if (!checking) this.run(repo);
      return true;
    } });
    this.addCommand({ id: "resolve", name: "Resolve sync conflicts", checkCallback: (checking) => {
      const repo = this.app.workspace.getActiveFile()?.path.split("/")[0];
      if (!repo || !this.s.merging[repo]) return false;
      if (!checking) this.resolve(repo);
      return true;
    } });
    // Everyone's local vault name differs, so leave it out: the link opens in whichever vault is focused.
    // Every "Copy Obsidian URL" in Obsidian (Copy path → as Obsidian URL, the command, tab menus) goes
    // through app.getObsidianUrl(file). Undocumented, so if it is missing we add our own menu item instead.
    const app = this.app as any, own = app.getObsidianUrl, plugin = this;
    if (typeof own === "function") {
      app.getObsidianUrl = function (file: TFile) {
        const url = own.call(this, file);
        return plugin.s.vaultlessLinks ? dropVault(url) : url;
      };
      this.register(() => { app.getObsidianUrl = own; });
    } else {
      this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
        if (this.s.vaultlessLinks) menu.addItem((i) => i.setTitle("Copy Obsidian URL (no vault)").setIcon("link")
          .onClick(() => navigator.clipboard.writeText(vaultlessUrl(file.path)).then(() => new Notice("Copied"))));
      }));
    }
  }

  save() { return this.saveData(this.s); }

  // Agent rules at the vault root: AGENTS.md points at the shared rules, CLAUDE.md (read by Claude Code)
  // points at AGENTS.md. Each is written only if missing, never overwritten.
  async claudeMd() {
    const a = this.app.vault.adapter;
    for (const [f, text] of [["AGENTS.md", "@VaultGlobals/AGENTS.md\n"], ["CLAUDE.md", "@AGENTS.md\n"]])
      if (!(await a.exists(f))) await a.write(f, text);
  }

  async openView() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW)[0];
    if (!leaf) { leaf = ws.getRightLeaf(false)!; await leaf.setViewState({ type: VIEW, active: true }); }
    ws.revealLeaf(leaf);
  }

  // Start Pull / Link / Sync in the background; progress goes to listeners and the status bar.
  // auto: an automatic Sync. Quiet: only news (merged, closed, changes requested) and conflicts get a notice;
  // errors show in the panel, and the next try waits 5 minutes.
  run(repo: string, auto = false) {
    if (this.jobs.has(repo)) return;
    delete this.errors[repo];
    this.jobs.set(repo, { step: "Starting", t0: Date.now() });
    this.changed(true);
    this.sync(repo, (step, frac) => { this.jobs.set(repo, { ...this.jobs.get(repo)!, step, frac }); this.changed(false); }, auto)
      .then((m) => {
        if (!auto) new Notice(`${repo}: ${m}`);
        else if (this.news[repo]?.length) new Notice(`${repo}: ${this.news[repo].join(". ")}`, 10000);
      }, (e) => {
        this.errors[repo] = e.message;
        if (!auto) {
          new Notice(`${repo}: ${e.message}`, 15000);
          if (this.s.merging[repo]) this.resolve(repo);
        } else {
          this.failed[repo] = Date.now();
          if (this.s.merging[repo]) new Notice(`${repo}: conflicts to fix. GitHub vaults → Resolve`, 15000);
        }
      })
      .finally(() => { this.jobs.delete(repo); this.changed(true); });
  }

  failed: Record<string, number> = {}; // repo -> last failed automatic Sync (ms)
  news: Record<string, string[]> = {}; // repo -> what the last Sync found: merged, closed, changes requested
  autoOn(repo: string) { return !!this.s.seen[repo] || !!this.s.changes[repo]?.length; }

  // Track edits: a file of a vault that needs approval changed; commit it to your local branch 3 s after the
  // last change in that vault. Busy (a Sync or near-live round on it): try again after the delay.
  timers: Record<string, ReturnType<typeof setTimeout>> = {};
  trackDelay = 3000;
  touched(path: string) {
    const repo = path.split("/")[0];
    if (!path.includes("/") || path.includes("/.git/") || path.endsWith("/.git") || !this.autoOn(repo)) return;
    clearTimeout(this.timers[repo]);
    this.timers[repo] = setTimeout(() => {
      if (this.busy.has(repo)) return this.touched(path);
      this.track(repo).catch((e) => { this.errors[repo] = e.message; this.changed(true); });
    }, this.trackDelay);
  }

  // At start: ask GitHub once per pulled vault whether it needs approval, and sync those.
  async autoStart() {
    if (!this.token) return;
    for (const repo of Object.keys(this.s.synced)) {
      if (!(await this.app.vault.adapter.exists(`${repo}/.git`))) continue;
      const branch = (await git.currentBranch({ fs: this.g.fs, dir: repo }).catch(() => null)) ?? "main";
      if (this.autoOn(repo) || (await this.governed(repo, branch).catch(() => false))) this.run(repo, true);
    }
  }

  autoTick() {
    if (!this.token || document.hidden) return;
    const now = Date.now();
    // changes waiting for your approval: every 30 s while Obsidian is in front (GitHub's search allows 30 a minute)
    if (now - this.inboxAt >= 30_000) { this.inboxAt = now; this.checkInbox(); }
    for (const repo of Object.keys(this.s.synced)) {
      if (!this.autoOn(repo) || this.s.merging[repo] || (this.live?.repo === repo && this.live.running)) continue;
      const running = this.jobs.has(repo) || this.busy.has(repo);
      if (autoDue(now, this.s.synced[repo], this.failed[repo] ?? 0, running)) this.run(repo, true);
      else if (!running && now - (this.probed[repo] ?? 0) >= 5_000 && now - (this.failed[repo] ?? 0) >= 300_000) this.probe(repo);
    }
  }

  // Every 5 s between rounds (Obsidian in front): did main move, or did someone push to a shared change of yours?
  // One small git request (GitHub's list of branches, not counted in the API's hourly limit); only if something
  // moved does the round run, so an approval shows up as merged in seconds. ponytail: GitHub publishes no limit for
  // frequent git requests; a failed check waits a minute.
  probed: Record<string, number> = {};
  async probe(repo: string) {
    this.probed[repo] = Date.now();
    await this.fresh();
    const { fs, onAuth } = this.g, branch = (await git.currentBranch({ fs, dir: repo }).catch(() => null)) ?? "main";
    const refs = await git.listServerRefs({ http: { request: gitHttp }, onAuth, url: `${this.base}/${OWNER}/${repo}.git`, protocolVersion: 1 })
      .catch(() => null);
    if (!refs) { this.probed[repo] = Date.now() + 55_000; return false; } // offline or throttled: next check in a minute
    const at = new Map(refs.map((r) => [r.ref, r.oid])), main = at.get(`refs/heads/${branch}`);
    const moved = (!!main && main !== this.s.seen[repo]) ||
      !!this.s.changes[repo]?.some((c) => c.pushed && at.has(`refs/heads/${c.branch}`) && at.get(`refs/heads/${c.branch}`) !== c.pushed);
    if (moved && !this.jobs.has(repo) && !this.busy.has(repo)) this.run(repo, true);
    return moved;
  }

  // One conflict window per vault: asking again while it is open does nothing (rounds kept finding the same conflict).
  resolving = new Set<string>();
  resolve(repo: string) {
    if (this.resolving.has(repo)) return;
    this.resolving.add(repo);
    new ConflictModal(this, repo, [...(this.s.merging[repo]?.files ?? [])]).open();
  }

  changed(structural: boolean) {
    const [repo, j] = [...this.jobs][0] ?? [];
    this.statusEl?.setText(j ? `GitHub: ${repo} ${jobText(j)}${this.jobs.size > 1 ? ` (+${this.jobs.size - 1})` : ""}` : "");
    this.listeners.forEach((f) => f(structural));
  }

  // OAuth device flow: only the public client ID is needed, no secret ships in the plugin.
  async signIn() {
    const d = (await requestUrl({ url: "https://github.com/login/device/code", method: "POST", throw: false,
      headers: FORM, body: `client_id=${CLIENT_ID}` })).json;
    if (!d.device_code) return new Notice(`GitHub: ${d.error_description ?? d.error ?? "check the client ID and that Device Flow is enabled"}`);
    // iOS may refuse clipboard writes after an await; the notice still shows the code.
    const copied = await navigator.clipboard.writeText(d.user_code).then(() => true, () => false);
    const n = new Notice(`Code ${d.user_code}${copied ? " (copied)" : ""}. Enter it on the GitHub page.`, 0);
    window.open(d.verification_uri);

    let wait: number = d.interval;
    const deadline = Date.now() + d.expires_in * 1000;
    while (Date.now() < deadline) {
      await sleep(wait * 1000);
      const t = (await requestUrl({ url: "https://github.com/login/oauth/access_token", method: "POST", throw: false, headers: FORM,
        body: `client_id=${CLIENT_ID}&device_code=${d.device_code}&grant_type=urn:ietf:params:oauth:grant-type:device_code` })).json;
      if (t.access_token) {
        this.keep(t);
        const me = (await this.gh("/user")).json;
        this.s.login = me.login; this.s.id = me.id;
        await this.save();
        n.hide();
        return new Notice(`Signed in as ${this.s.login}`);
      }
      if (t.error === "slow_down") wait = t.interval ?? wait + 5;
      else if (t.error !== "authorization_pending") { n.hide(); return new Notice(`GitHub login failed: ${t.error}`); }
    }
    n.hide();
    new Notice("GitHub login timed out");
  }

  async gh(path: string, method = "GET", body?: object, retry = true): Promise<RequestUrlResponse> {
    await this.fresh();
    const r = await requestUrl({ url: `https://api.github.com${path}`, method, throw: false,
      body: body && JSON.stringify(body),
      headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json" } });
    if (r.status === 401) {
      if (retry && (await this.renew())) return this.gh(path, method, body, false);
      await this.signOut();
      throw new Error("session expired, run Sign in again");
    }
    return r;
  }

  async json(path: string, method = "GET", body?: object) {
    const r = await this.gh(path, method, body);
    if (r.status >= 400) {
      const m: string = r.json?.message ?? `HTTP ${r.status}`;
      throw new Error(hint(m));
    }
    return r.json;
  }

  async gql(query: string, variables: object) {
    const r = await this.json("/graphql", "POST", { query, variables });
    if (r.errors?.length) throw new Error(hint(r.errors[0].message)); // GraphQL refusals come back as 200
    return r.data;
  }

  // Governed vault: main only takes approved pull requests (a ruleset with a pull-request rule). GitHub
  // enforces it; this only decides where Sync sends edits. Open changes keep a vault governed until they close.
  async governed(repo: string, branch: string) {
    if (this.s.changes[repo]?.length) return true;
    const r = await this.gh(`/repos/${OWNER}/${repo}/rules/branches/${encodeURIComponent(branch)}`);
    // Rules unreadable: sync as before. Safe, because GitHub refuses a push to a governed main, and the next
    // Sync that can read the rules moves the refused commit into a change.
    return r.status < 400 && r.json.some((x: any) => x.type === "pull_request");
  }

  // Your open changes in a repo, as GitHub has them.
  async onGitHub(repo: string): Promise<any[]> {
    const d = await this.gql(`query($o:String!,$r:String!){repository(owner:$o,name:$r){pullRequests(states:OPEN,first:100){nodes{
      id number title url isDraft reviewDecision mergeable headRefName headRefOid files(first:100){nodes{path}}
      assignees(first:20){nodes{login}}}}}}`, { o: OWNER, r: repo });
    // ponytail: first 100 open pull requests and 100 files each; page when a vault has more
    const me = this.s.login;
    return d.repository.pullRequests.nodes.filter((x: any) => x.headRefName.startsWith(`change/${me}/`)
      || x.assignees.nodes.some((a: any) => a.login === me));
  }

  inbox: Ask[] = []; inboxAt = 0;
  async checkInbox() {
    if (!this.token) return;
    const q = encodeURIComponent(`is:pr is:open draft:false review-requested:@me org:${OWNER}`);
    const r = await this.json(`/search/issues?q=${q}&per_page=50`).catch(() => null);
    if (!r) return;
    const was = new Set(this.inbox.map((x) => x.url));
    this.inbox = r.items.map((i: any) => ({ repo: i.repository_url.split("/").pop(), number: i.number, title: i.title, url: i.html_url, by: i.user.login }));
    const fresh = this.inbox.filter((x) => !was.has(x.url)).length;
    if (fresh) new Notice(`${fresh} vault change${fresh > 1 ? "s wait" : " waits"} for your approval. Open GitHub vaults to review.`, 10000);
    this.changed(true);
  }

  // Publish: push the branch and open its pull request for approval (a shared draft's is marked ready).
  // Sync first, so main is in and what they approve is what is here. Auto-merge lands it once approved.
  // leaveOut: notes unticked in the Publish window; they move to a new draft first.
  async publish(repo: string, c: Change, title: string, why: string, leaveOut: string[] = []) {
    if (leaveOut.length) this.move(repo, leaveOut);
    await this.sync(repo, () => {});
    if (!this.s.changes[repo]?.includes(c) || !c.tip) throw new Error("this change is no longer open");
    await this.send(repo, c);
    const body = `${why ? `${why}\n\n` : ""}Proposed in Obsidian by ${this.s.login}.`;
    if (!c.pr) {
      const branch = (await git.currentBranch({ fs: this.g.fs, dir: repo }).catch(() => null)) ?? "main";
      const pr = await this.json(`/repos/${OWNER}/${repo}/pulls`, "POST", { title, head: c.branch, base: branch, body });
      Object.assign(c, { pr: pr.number, id: pr.node_id, url: pr.html_url });
    } else {
      await this.json(`/repos/${OWNER}/${repo}/pulls/${c.pr}`, "PATCH", { title, body });
      if (isDraft(c)) await this.gql(`mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){clientMutationId}}`, { id: c.id });
    }
    Object.assign(c, { title, state: "In review" });
    await this.save();
    this.changed(true);
    try {
      await this.gql(`mutation($id:ID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:SQUASH}){clientMutationId}}`, { id: c.id });
      return "sent for approval; it goes into main once approved";
    } catch (e: any) {
      return `sent for approval. It will not merge by itself (${e.message}): the approver merges it`;
    }
  }

  // Publish update: a published change's edits since, pushed. Sync first, so main and others' commits are in.
  async publishUpdate(repo: string, c: Change) {
    await this.sync(repo, () => {});
    if (!this.s.changes[repo]?.includes(c)) throw new Error("this change is no longer open");
    const had = c.tip !== c.pushed;
    await this.send(repo, c);
    await this.save();
    this.changed(true);
    return had ? `"${c.title}" updated on GitHub` : `"${c.title}" is already up to date on GitHub`;
  }

  // Push a change's branch as it is here. GitHub refuses if someone pushed meanwhile: the next Sync merges theirs.
  async send(repo: string, c: Change) {
    if (!c.tip || c.tip === c.pushed) return;
    const r = await git.push({ ...this.g, dir: repo, ref: c.branch, remoteRef: `refs/heads/${c.branch}` });
    if (!r.ok) throw new Error(`GitHub refused the push: ${r.error ?? "unknown"}`);
    c.pushed = c.tip;
  }

  // "Needs 1 approval from code owners": main's pull-request rule, for the Publish window.
  async approvalRule(repo: string) {
    const r = await this.gh(`/repos/${OWNER}/${repo}/rules/branches/main`).catch(() => null);
    const p = r && r.status < 400 ? r.json.find((x: any) => x.type === "pull_request")?.parameters : null;
    return p ? ruleText(p) : "";
  }

  // Notes to a new change of yours, done by the next Sync. Returns the new branch.
  move(repo: string, files: string[], hold = false) {
    const branch = `change/${this.s.login}/${stamp()}`;
    (this.s.moves[repo] ??= []).push({ branch, files, hold });
    this.save();
    return branch;
  }

  // Share a note: it gets a change of its own (unless it already has one) and the link to it.
  collaborate(repo: string, f: string) {
    const c = this.s.changes[repo]?.find((x) => x.files.includes(f));
    if (c && (!owns(c, this.s.login) || c.files.length === 1)) {
      if (owns(c, this.s.login)) c.hold = [f];
      return changeLink(repo, c.branch, f);
    }
    return changeLink(repo, this.move(repo, [f], true), f);
  }

  // A change link was opened: join that change (as an assignee of its pull request), Sync, open the note.
  async join(q: Record<string, string>) {
    // a link can start Obsidian: wait until it has loaded, and until the login is known
    await new Promise<void>((r) => this.app.workspace.onLayoutReady(r));
    if (!this.token) throw new Error("sign in first, then open the link again");
    if (!(await this.whoami())) throw new Error("could not read your GitHub login: check the connection");
    const { repo = "", change: branch = "", file = "" } = q, me = this.s.login;
    if (!branch.startsWith("change/") || file.split("/").includes("..")) throw new Error("this is not a change link");
    if (!(this.names ??= await this.vaults()).includes(repo)) throw new Error(`You don't have access to ${repo}. Ask an owner.`);
    if (!(await this.app.vault.adapter.exists(`${repo}/.git`))) await this.sync(repo, () => {});
    const [pr] = await this.json(`/repos/${OWNER}/${repo}/pulls?state=open&head=${OWNER}:${encodeURIComponent(branch)}`);
    if (!pr) throw new Error("this change is no longer open: it was merged or closed");
    if (!branch.startsWith(`change/${me}/`) && !pr.assignees.some((x: any) => x.login === me)) {
      const r = await this.json(`/repos/${OWNER}/${repo}/issues/${pr.number}/assignees`, "POST", { assignees: [me] });
      if (!r.assignees.some((x: any) => x.login === me)) throw new Error(`you can read this change but not edit it: that needs write access to ${repo}`);
    }
    const list = (this.s.changes[repo] ??= []);
    let c = list.find((x) => x.branch === branch);
    if (!c) list.push((c = { branch, tip: "", base: "", files: [] }));
    if (file && !c.files.includes(file)) c.files.push(file);
    if (file) c.hold = [...new Set([...(c.hold ?? []), file])];
    await this.sync(repo, () => {});
    if (file && !(await this.app.vault.adapter.exists(`${repo}/${file}`)))
      throw new Error(`joined "${pr.title}", but ${file} is not in it (renamed or removed?). See it on GitHub: ${pr.html_url}`);
    if (file) await this.app.workspace.openLinkText(`${repo}/${file}`, "", false);
    new Notice(`Joined "${pr.title}". Your edits go to it while the note is open.`);
    this.changed(true);
    return c;
  }

  // Stop working on someone else's change: your last edits reach it first, then its notes go back to main here.
  async leave(repo: string, c: Change) {
    await this.sync(repo, () => {});
    if (c.pr) await this.json(`/repos/${OWNER}/${repo}/issues/${c.pr}/assignees`, "DELETE", { assignees: [this.s.login] });
    const list = this.s.changes[repo] ?? [];
    if (list.includes(c)) list.splice(list.indexOf(c), 1);
    for (const f of c.files) await this.put(repo, this.s.seen[repo], f);
    await this.save();
    this.changed(true);
  }

  // Back to the version of main this folder shows (a new note is removed); tracking takes it out of its change.
  async discard(repo: string, f: string) {
    await this.put(repo, this.s.seen[repo], f);
    await this.track(repo);
  }

  async statuses(repo: string, c: Change) {
    const { fs } = this.g, oid = (c: string, filepath: string) => git.readBlob({ fs, dir: repo, oid: c, filepath }).then((b) => b.oid, () => null);
    return Promise.all(c.files.map(async (f) => {
      const t = await oid(c.tip, f), m = await oid(this.s.seen[repo], f);
      return [f, !t ? "Deleted" : !m ? "Added" : t === m ? "Unchanged" : "Edited"] as const;
    }));
  }

  // Write a commit's version of one note into the folder (removed if the commit has none).
  async put(repo: string, commit: string, f: string) {
    const { fs } = this.g, a = this.app.vault.adapter, x = `${repo}/${f}`;
    const b = await git.readBlob({ fs, dir: repo, oid: commit, filepath: f }).catch(() => null);
    if (!b) {
      if (await a.exists(x)) await a.remove(x);
      await git.remove({ fs, dir: repo, filepath: f });
      return;
    }
    await mkdirs(a, x);
    await a.writeBinary(x, b.blob.buffer.slice(b.blob.byteOffset, b.blob.byteOffset + b.blob.byteLength) as ArrayBuffer);
    await git.add({ fs, dir: repo, filepath: f }); // index as a cache only: governed Sync never commits from it
  }

  // Vaults = OWNER repos the app is installed on AND this user can access (GitHub does the intersection).
  async vaults(): Promise<string[]> {
    const { installations } = await this.json("/user/installations?per_page=100");
    const inst = installations.find((i: any) => i.account.login.toLowerCase() === OWNER.toLowerCase());
    if (!inst) return [];
    const names: string[] = [];
    for (let page = 1; ; page++) {
      const r = await this.json(`/user/installations/${inst.id}/repositories?per_page=100&page=${page}`);
      names.push(...r.repositories.map((x: any) => x.name));
      if (!r.repositories.length || names.length >= r.total_count) break;
    }
    return names.sort((a, b) => a.localeCompare(b));
  }

  // Shared options for every isomorphic-git call. Each vault folder "<repo>/" is its own git repo.
  get g() {
    const auth = () => ({ username: "x-access-token", password: this.token });
    return {
      fs: vaultFs(this.app.vault.adapter), http: { request: gitHttp }, onAuth: auth,
      onAuthFailure: async () => ((await this.renew()) ? auth() : { cancel: true }),
    };
  }

  // Your GitHub login names your branches and your commits. A device can hold a token without it (signed in by an
  // older version, or its settings were reset): ask GitHub, and rename drafts made without it ("change//…").
  async whoami() {
    if (this.s.login) return true;
    const me = this.token ? await this.json("/user").catch(() => null) : null;
    if (!me?.login) return false;
    this.s.login = me.login; this.s.id = me.id;
    for (const list of Object.values(this.s.changes))
      for (const c of list) if (c.branch.startsWith("change//")) c.branch = c.branch.replace("change//", `change/${me.login}/`);
    await this.save();
    return true;
  }

  get author() {
    return { name: this.s.login, email: `${this.s.id ? `${this.s.id}+` : ""}${this.s.login}@users.noreply.github.com` };
  }

  // Pull (first time: shallow clone) or sync: commit local changes, fetch, merge, push.
  // Returns a one-line summary; throws with a readable message.
  async sync(repo: string, say: (step: string, done?: number) => void, auto = false): Promise<string> {
    if (!this.token) throw new Error("sign in first");
    if (!(await this.whoami())) throw new Error("could not read your GitHub login: check the connection, or Sign in again");
    if (this.live?.repo === repo) await this.live.running; // a near-live round finishes first
    await this.tracking[repo]?.catch(() => {}); // so does a tracking commit
    await this.app.workspace.getActiveViewOfType(MarkdownView)?.save(); // the editor's newest text is on disk
    // Another Sync of this vault is running (an automatic round, often right when a link brings Obsidian forward):
    // wait for it rather than fail, so joining, Publish and Leave go through. ponytail: 2-minute cap, then give up.
    for (let i = 0; this.busy.has(repo) && i < 1200; i++) await new Promise((r) => setTimeout(r, 100));
    if (this.busy.has(repo)) throw new Error("already syncing");
    this.busy.add(repo);
    try {
      await this.fresh();
      const g = this.g, fs = g.fs, dir = repo, a = this.app.vault.adapter;
      // done = 0..1 when git knows the total, undefined while waiting (e.g. the download itself).
      const onProgress = (p: { phase: string; loaded: number; total?: number }) =>
        say(p.phase, p.total ? p.loaded / p.total : undefined);

      // A .git that never finished a Pull on this device (app closed mid-download, out of memory) holds
      // nothing of the user's: drop it and link the folder again. Notes in the folder are not touched.
      let unfinished = false;
      if (!this.s.synced[repo] && (await a.exists(`${repo}/.git`))) {
        say("Cleaning up an unfinished pull");
        await a.rmdir(`${repo}/.git`, true);
        unfinished = true;
      }

      if (!(await a.exists(`${repo}/.git`))) {
        delete this.s.seen[repo]; delete this.s.changes[repo]; // a new copy: changes on GitHub are found again
        if (await a.exists(repo)) {
          try { const m = await this.adopt(repo, onProgress, unfinished); await this.seeRule(repo); return this.done(repo, m); }
          catch (e) { await a.rmdir(`${repo}/.git`, true).catch(() => {}); throw e; } // undo only what we added
        }
        say("Downloading");
        try {
          await git.clone({ ...g, dir, url: `${this.base}/${OWNER}/${repo}.git`, depth: 1, singleBranch: true, noTags: true, onProgress });
        } catch (e) {
          if (await a.exists(repo)) await a.rmdir(repo, true); // a half-cloned folder would block the next Pull
          throw e;
        }
        // Empty repo: isomorphic-git would start on "master"; GitHub's default is "main".
        if (!(await git.resolveRef({ fs, dir, ref: "HEAD" }).catch(() => null)))
          await git.writeRef({ fs, dir, ref: "HEAD", value: "refs/heads/main", symbolic: true, force: true });
        await this.seeRule(repo);
        return this.done(repo, "pulled");
      }

      const author = this.author, branch = (await git.currentBranch({ fs, dir })) ?? "main";

      // Pulled while the repo was empty, and GitHub has commits now: link to them like an existing
      // folder (notes made here meanwhile are kept and sent on the next Sync).
      if (!(await git.resolveRef({ fs, dir, ref: "HEAD" }).catch(() => null))) {
        say("Checking GitHub");
        await git.fetch({ ...g, dir, singleBranch: true, ref: branch, tags: false });
        if (await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${branch}` }).catch(() => null)) {
          await a.rmdir(`${repo}/.git`, true);
          delete this.s.seen[repo]; delete this.s.changes[repo];
          return this.done(repo, await this.adopt(repo, onProgress));
        }
      }
      const merging = this.s.merging[repo];
      if (merging) {
        for (const f of merging.files)
          if ((await a.exists(`${repo}/${f}`)) && (await a.read(`${repo}/${f}`)).includes("<<<<<<<"))
            throw new Error(`still has conflict markers: ${f}. Edit it, then Sync`);
      }
      if ((await git.resolveRef({ fs, dir, ref: "HEAD" }).catch(() => null)) && (await this.governed(repo, branch)))
        return this.done(repo, await this.syncChanges(repo, branch, say, onProgress));
      if (auto) { // the rule is gone (or unreadable): here a Sync writes to main, so only by hand
        delete this.s.seen[repo];
        await this.save();
        this.news[repo] = ["no approval rule here any more, so it syncs only when you press Sync"];
        return this.news[repo][0];
      }

      say("Saving your changes");
      const changed = await stageAll(fs, dir);
      if (merging) {
        const ours = await git.resolveRef({ fs, dir, ref: "HEAD" });
        await git.commit({ fs, dir, author, parent: [ours, merging.theirs], message: `Merge from GitHub (resolved in Obsidian by ${author.name})` });
        delete this.s.merging[repo];
        await this.save();
      } else if (changed) {
        await git.commit({ fs, dir, author, message: `Obsidian: ${changed} file${changed > 1 ? "s" : ""} by ${author.name}` });
      }

      say("Downloading new commits");
      // No depth here: in a shallow repo this brings only the commits since our last sync.
      await git.fetch({ ...g, dir, singleBranch: true, ref: branch, tags: false, onProgress });
      const theirs = await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${branch}` }).catch(() => null);
      const before = await git.resolveRef({ fs, dir, ref: "HEAD" }).catch(() => null);
      if (!before) return this.done(repo, "empty: add a note to this folder, then Sync");
      if (theirs) try {
        await git.merge({ fs, dir, ours: branch, theirs, author, abortOnConflict: false,
          message: `Merge from GitHub into ${author.name}'s Obsidian` });
      } catch (e: any) {
        if (e?.code !== "MergeConflictError") throw e;
        const files: string[] = e.data.bothModified.length ? e.data.bothModified : e.data.filepaths;
        // isomorphic-git labels the halves "main" and a 40-char commit id; say whose each half is.
        const who = (await git.readCommit({ fs, dir, oid: theirs })).commit.author.name;
        for (const f of files) {
          const x = `${repo}/${f}`;
          if (await a.exists(x)) await a.write(x, relabel(await a.read(x), who));
        }
        this.s.merging[repo] = { theirs, files };
        await this.save();
        throw new Error(`edited here and on GitHub: ${files.join(", ")}. Fix the <<<<<<< / >>>>>>> parts in those notes, then Sync`);
      }
      if ((await git.resolveRef({ fs, dir, ref: "HEAD" })) !== before) {
        say("Updating notes");
        await git.checkout({ fs, dir, ref: branch, onProgress });
      }

      say("Sending");
      const r = await git.push({ ...g, dir, ref: branch, onProgress });
      if (!r.ok) throw new Error(`GitHub refused the push: ${r.error ?? "unknown"}`);
      return this.done(repo, changed ? `${changed} change${changed > 1 ? "s" : ""} sent` : "up to date");
    } finally {
      this.busy.delete(repo);
    }
  }

  // Right after a Pull or Link: a vault that needs approval is tracked from now on, not only after its first Sync.
  async seeRule(repo: string) {
    const head = await git.resolveRef({ fs: this.g.fs, dir: repo, ref: "HEAD" }).catch(() => null);
    if (head && (await this.governed(repo, "main").catch(() => false))) this.s.seen[repo] = head;
  }

  // Edits here, committed to your local branches: no network, no button. A note a change holds goes to it, any
  // other note to your own draft (made on the first edit). Nothing leaves this device here: Publish, Collaborate
  // and the Sync of shared changes push. Skipped while conflicts wait to be fixed, so no markers get committed.
  tracking: Record<string, Promise<number>> = {};
  track(repo: string): Promise<number> {
    return (this.tracking[repo] ??= this.trackNow(repo).finally(() => delete this.tracking[repo]));
  }
  async trackNow(repo: string) {
    if (this.busy.has(repo) || this.s.merging[repo] || !this.s.seen[repo]) return 0;
    if (!(await this.whoami())) return 0; // offline with no login yet: the edits wait on disk for the next try
    this.busy.add(repo);
    try {
      const fs = this.g.fs, dir = repo, a = this.app.vault.adapter, author = this.author, me = this.s.login, B = this.s.seen[repo];
      const list = (this.s.changes[repo] ??= []);
      const blob = (c: string, f: string) => git.readBlob({ fs, dir, oid: c, filepath: f }).then((b) => b.oid, () => null);
      const disk = async (f: string) => (await a.exists(`${repo}/${f}`))
        ? (await git.hashBlob({ object: new Uint8Array(await a.readBinary(`${repo}/${f}`)) })).oid : null;
      await this.dedupe(repo);
      const holder = new Map<string, Change>(), edits = new Map<Change, string[]>(), loose: string[] = [];
      for (const c of list) for (const f of c.files) holder.set(f, c);
      for (const [f, c] of holder) if (c.tip && (await disk(f)) !== (await blob(c.tip, f))) edits.set(c, [...(edits.get(c) ?? []), f]);
      for (const [f, h, w] of await git.statusMatrix({ fs, dir, ref: B }))
        if (!holder.has(f) && (h ? w !== 1 : w !== 0)) loose.push(f);
      let d: Change | undefined;
      if (loose.length) {
        d = list.find((c) => owns(c, me) && isDraft(c) && c.base && !c.hold?.length && !c.people?.length);
        if (!d) list.push((d = { branch: `change/${me}/${stamp()}`, tip: "", base: B, files: [] }));
        edits.set(d, [...(edits.get(d) ?? []), ...loose]);
      }
      let n = 0;
      for (const [c, fl] of edits) {
        // your draft behind the main shown here takes it first, as main plus its notes (only if main didn't touch
        // them; if it did, the next Sync merges main in), so a note new to it is a change from that main
        let follow = c === d && !!c.tip && c.base !== B;
        if (follow) for (const f of c.files) if ((await blob(B, f)) !== (await blob(c.base, f))) { follow = false; break; }
        const onMain = follow || !c.tip, files = [...new Set([...c.files, ...fl])], put: Record<string, string | null> = {};
        for (const f of onMain ? files : fl) put[f] = await this.store(repo, f);
        const oid = await git.commit({ fs, dir, author, tree: await treeWith(fs, dir, onMain ? B : c.tip, put),
          parent: !c.tip ? [B] : follow ? [c.tip, B] : [c.tip], ref: `refs/heads/${c.branch}`,
          message: `Obsidian: ${fl.length} file${fl.length > 1 ? "s" : ""} by ${author.name}` });
        Object.assign(c, { tip: oid, files, base: onMain ? B : c.base });
        n += fl.length;
      }
      if (!n) return 0;
      // a change holds the notes its tip changed from its base (and shared ones); a draft only here with none goes
      for (const c of [...list]) {
        if (!c.base || !c.tip) continue;
        const left: string[] = [];
        for (const f of c.files) if (await this.holds(repo, c, f)) left.push(f);
        c.files = left; c.hold = c.hold?.filter((f) => left.includes(f));
        if (!left.length && owns(c, me) && !c.pushed && !c.pr) list.splice(list.indexOf(c), 1);
      }
      // one of yours already on GitHub with nothing left: the round closes it (and its pull request) right away
      if (list.some((c) => !c.files.length && owns(c, me) && (c.pr || c.pushed))) setTimeout(() => this.run(repo, true), 0);
      await this.save();
      this.changed(true);
      return n;
    } finally {
      this.busy.delete(repo);
    }
  }

  // A change holds a note its tip changed from its base, or a shared note it was started for while the note exists.
  // (A note made and then deleted in it is no change at all, even if it was shared.)
  async holds(repo: string, c: Change, f: string) {
    const blob = (oid: string) => git.readBlob({ fs: this.g.fs, dir: repo, oid, filepath: f }).then((b) => b.oid, () => null);
    const tip = await blob(c.tip);
    return (!!c.hold?.includes(f) && tip !== null) || tip !== (await blob(c.base));
  }

  // One note, one change. A note also in a change you share or joined leaves your own draft, whose branch gets the
  // note's base version back; what is on disk then counts for the shared change.
  async dedupe(repo: string) {
    const list = this.s.changes[repo] ?? [], me = this.s.login, fs = this.g.fs, dir = repo;
    for (const c of [...list]) {
      if (!c.people?.length && !c.hold?.length && owns(c, me)) continue; // only a shared or joined change wins
      for (const f of c.files) for (const d of [...list]) {
        if (d === c || !owns(d, me) || d.people?.length || d.hold?.length || !d.files.includes(f)) continue;
        d.files = d.files.filter((x) => x !== f);
        if (d.tip && d.base) {
          const b = await git.readBlob({ fs, dir, oid: d.base, filepath: f }).then((x) => x.oid, () => null);
          d.tip = await git.commit({ fs, dir, author: this.author, message: `${f} is in "${c.title ?? c.branch}" now`, parent: [d.tip],
            tree: await treeWith(fs, dir, d.tip, { [f]: b }), ref: `refs/heads/${d.branch}` });
        }
        if (!d.files.length && !d.pr && !d.pushed) list.splice(list.indexOf(d), 1);
      }
    }
  }

  // Sync in a governed vault. Nothing goes to main: edits here go to your changes (committed here; drafts stay on
  // this device until you publish them), main comes in for every note no change holds, and shared changes (the ones
  // you work on together) go out and come in. The folder shows main + your changes.
  async syncChanges(repo: string, branch: string, say: (step: string, done?: number) => void, onProgress: (p: any) => void) {
    const g = this.g, fs = g.fs, dir = repo, a = this.app.vault.adapter, author = this.author, me = this.s.login;
    const list = (this.s.changes[repo] ??= []);
    // B: the main this folder shows. It moves only after main's notes are written here, so an interrupted
    // Sync can't mistake main's newer notes for edits made here (the 2026-11 stale-folder rollbacks).
    const B = (this.s.seen[repo] ??= await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${branch}` })
      .catch(() => git.resolveRef({ fs, dir, ref: "HEAD" })));
    const resolved = this.s.merging[repo]; // conflicts fixed by hand since the last Sync
    delete this.s.merging[repo];
    try {
      say("Downloading new commits");
      await git.fetch({ ...g, dir, singleBranch: true, ref: branch, tags: false, onProgress });
      const M = await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${branch}` });
      say("Checking GitHub");
      const open = await this.onGitHub(repo);

      const blob = (c: string, f: string) => git.readBlob({ fs, dir, oid: c, filepath: f }).then((b) => b.oid, () => null);
      const disk = async (f: string) => (await a.exists(`${repo}/${f}`))
        ? (await git.hashBlob({ object: new Uint8Array(await a.readBinary(`${repo}/${f}`)) })).oid : null;
      const conflicts: string[] = [];
      const stop = async (theirs: string) => {
        this.s.merging[repo] = { theirs, files: conflicts };
        throw new Error(`edited here and on GitHub: ${conflicts.join(", ")}. Fix the <<<<<<< / >>>>>>> parts in those notes, then Sync`);
      };
      // 3-way merge commit `theirs`'s version of a note into the one here; base = the version both started from
      const text = async (oid: string | null) => (oid ? new TextDecoder().decode((await git.readBlob({ fs, dir, oid })).blob) : "");
      const mergeIn = async (f: string, base: string | null, theirs: string) => {
        const x = `${repo}/${f}`, here = await a.exists(x), tb = await blob(theirs, f);
        if (!here && !tb) return true; // deleted on both sides
        const mine = here ? await a.read(x) : "", t = await text(tb);
        if ((mine + t).includes("\0")) return true; // ponytail: binary file edited on both sides keeps yours
        const who = (await git.readCommit({ fs, dir, oid: theirs })).commit.author.name;
        const m = merge3(await text(base), mine, t, who);
        await mkdirs(a, x);
        await a.write(x, m.text);
        return m.clean;
      };

      // 1. Edits made here: a note a change holds against that change, any other note against B
      await this.dedupe(repo);
      const holder = new Map<string, Change>();
      for (const c of list) for (const f of c.files) holder.set(f, c);
      const edits = new Map<string, Change | undefined>(), baseOf = new Map<string, string | null>();
      for (const [f, c] of holder) if ((await disk(f)) !== (await blob(c.tip, f))) edits.set(f, c);
      for (const [f, h, w] of await git.statusMatrix({ fs, dir, ref: B }))
        if (!holder.has(f) && (h ? w !== 1 : w !== 0)) { edits.set(f, undefined); baseOf.set(f, await blob(B, f)); }

      // 2. Changes GitHub merged or closed: notes untouched since go back to main, newer edits (made here, or
      //    committed here after the last push) start a new change
      const notes: string[] = [], news: string[] = [], reset = new Set<string>();
      for (const c of [...list]) {
        if (!c.pr || open.some((o) => o.headRefName === c.branch)) continue;
        const pr = await this.json(`/repos/${OWNER}/${repo}/pulls/${c.pr}`);
        list.splice(list.indexOf(c), 1);
        news.push(pr.merged ? `"${c.title}" is in main` : `"${c.title}" was closed, its notes are back to main's version`);
        const had = c.pushed || c.tip; // what GitHub had
        for (const f of c.files) {
          holder.delete(f);
          if (edits.has(f) || (await blob(c.tip, f)) !== (await blob(had, f))) { edits.set(f, undefined); baseOf.set(f, await blob(had, f)); }
          else reset.add(f);
        }
      }

      const own = new Set(edits.keys()); // edits made here, as opposed to main merged in below

      // 3. Changes that moved on GitHub (a collaborator, your other device, a conflict fixed on github.com), and yours
      //    this device doesn't know yet: their notes come here, merged with what is here (edited, or committed and
      //    not pushed yet), and what is here beyond theirs is committed on top of theirs below.
      const gone = new Map<Change, string[]>(); // notes leaving a change of yours for another one
      for (const o of open) {
        let c = list.find((x) => x.branch === o.headRefName);
        if (!c) list.push((c = { branch: o.headRefName, tip: "", base: B, files: [] }));
        const was = c.state;
        Object.assign(c, { pr: o.number, id: o.id, url: o.url, title: o.title, state: stateOf(o), people: o.assignees.nodes.map((x: any) => x.login) });
        if (c.state === "Changes requested" && was !== c.state) news.push(`"${c.title}": changes requested`);
        if (o.headRefOid === c.pushed) continue; // GitHub has what was last sent or downloaded
        say(`Downloading "${c.title}"`);
        await git.fetch({ ...g, dir, singleBranch: true, ref: c.branch, tags: false });
        const T: string = o.headRefOid, R = c.pushed || B, files = [...new Set([...c.files, ...o.files.nodes.map((x: any) => x.path as string), ...(c.hold ?? [])])];
        for (const f of files) {
          const base = await blob(R, f), theirs = await blob(T, f), mine = await disk(f), other = holder.get(f);
          // ponytail: a note already in another change of yours (edited here, and in this one elsewhere) leaves it
          if (other && other !== c && owns(other, me)) gone.set(other, [...(gone.get(other) ?? []), f]);
          holder.set(f, c);
          if (theirs === base || mine === theirs) continue;
          if (mine === base) await this.put(repo, T, f);
          else if (!(await mergeIn(f, base, T))) conflicts.push(f);
        }
        c.base = await this.mergeBase(repo, branch, M, T).catch(() => ""); // "": unknown, GitHub merges it
        c.tip = c.pushed = T; c.files = files;
        for (const f of files) if ((await disk(f)) !== (await blob(T, f))) edits.set(f, c); else edits.delete(f);
      }
      if (conflicts.length) await stop("");

      // 3b. Notes moving to a new change (Move to a new change, Collaborate, unticked at Publish): they leave
      //     their change, which gets them back at its base version, and the new draft takes them as they are here.
      const dest = new Map<string, Change>();
      for (const mv of this.s.moves[repo] ?? []) {
        let d = list.find((x) => x.branch === mv.branch);
        for (const f of mv.files) {
          const c = holder.get(f);
          if (c && (c === d || !owns(c, me) || !c.base)) continue; // already there; a change you joined keeps its notes
          if (!c && !edits.has(f) && !mv.hold) continue; // nothing here to move
          if (!d) list.push((d = { branch: mv.branch, tip: "", base: M, files: [] }));
          if (mv.hold) d.hold = [...new Set([...(d.hold ?? []), f])];
          if (c) { gone.set(c, [...(gone.get(c) ?? []), f]); baseOf.set(f, await blob(c.base, f)); holder.delete(f); }
          else if (!edits.has(f)) baseOf.set(f, await blob(B, f));
          edits.set(f, undefined);
          dest.set(f, d);
        }
      }

      // 4. Main comes into drafts (a published change is left alone: GitHub merges it, or shows a conflict to
      //    fix on github.com) and into edits in no change yet. A note fixed by hand already has main's version.
      const since = async (f: string, base: string | null) =>
        resolved?.theirs && resolved.files.includes(f) ? blob(resolved.theirs, f) : base;
      const follow = new Set<Change>();
      for (const c of list.filter(isDraft)) {
        if (!c.base || c.base === M) continue; // no known base (history too shallow): GitHub merges it
        for (const f of c.files) {
          if (dest.has(f)) continue; // moving out
          const theirs = await blob(M, f);
          if (theirs === (await blob(c.base, f))) continue; // main didn't touch this note
          follow.add(c);
          edits.set(f, c);
          const base = await since(f, await blob(c.base, f));
          if (theirs === base) continue;
          if ((await disk(f)) === base) await this.put(repo, M, f);
          else if (!(await mergeIn(f, base, M))) conflicts.push(f);
        }
      }
      for (const [f, c] of edits) {
        if (c) continue;
        const base = await since(f, baseOf.get(f) ?? null), theirs = await blob(M, f);
        if (theirs === base) continue;
        if ((await disk(f)) === theirs) edits.delete(f); // main already has this edit
        else if (!(await mergeIn(f, base, M))) conflicts.push(f);
      }
      if (conflicts.length) await stop(M);

      // 5. Moved notes go to their new change. Other edits in no change go to your draft (never to a shared
      //    change, nor one you joined), or start one.
      for (const [f, d] of dest) edits.set(f, d);
      if (dest.size) notes.push(`${dest.size} note${dest.size > 1 ? "s" : ""} moved to a new change`);
      const loose = [...edits].filter(([, c]) => !c).map(([f]) => f);
      if (loose.length) {
        let d = list.find((c) => owns(c, me) && isDraft(c) && c.base && !c.hold?.length && !c.people?.length);
        if (!d) list.push((d = { branch: `change/${me}/${stamp()}`, tip: "", base: M, files: [] }));
        if (d.base !== M) follow.add(d);
        for (const f of loose) edits.set(f, d);
      }

      // 6. Commit each change with edits, here. A change following main is main plus its notes, any other is its
      //    branch plus the edits.
      let saved = 0;
      for (const c of list) {
        const mine = [...edits].filter(([, x]) => x === c).map(([f]) => f), n = mine.filter((f) => own.has(f)).length;
        const out = new Set(gone.get(c) ?? []); // notes moving to another change
        if (!mine.length && !follow.has(c) && !out.size) continue;
        say(`Sending "${c.title ?? "your change"}"`);
        const onMain = follow.has(c) || !c.tip, files = [...new Set([...c.files, ...mine])], put: Record<string, string | null> = {};
        // following main, a moved note simply takes main's version; otherwise its version at the change's base
        for (const f of onMain ? files.filter((x) => !out.has(x)) : mine) put[f] = await this.store(repo, f);
        if (!onMain) for (const f of out) put[f] = await blob(c.base, f);
        const oid = await git.commit({ fs, dir, author, tree: await treeWith(fs, dir, onMain ? M : c.tip, put),
          parent: !c.tip ? [M] : follow.has(c) ? [c.tip, M] : [c.tip], ref: `refs/heads/${c.branch}`,
          message: n ? `Obsidian: ${n} file${n > 1 ? "s" : ""} by ${author.name}`
            : out.size ? `Move ${out.size} note${out.size > 1 ? "s" : ""} to another change`
            : c.tip ? "Bring main into this change" : `Start a change with ${files.length} note${files.length > 1 ? "s" : ""}`,
        });
        Object.assign(c, { tip: oid, files, base: onMain ? M : c.base });
        saved += n;
      }
      // Shared changes (worked on together, or someone's you joined) go out. Your drafts stay on this device until
      // you publish them, and a published change of yours goes out with Publish update.
      let sent = 0;
      for (const c of list) if (shared(c, me) && c.tip && c.tip !== c.pushed) {
        say(`Sending "${c.title ?? "shared change"}"`);
        await this.send(repo, c);
        sent++;
      }
      // a draft pull request for each shared change pushed without one (also retries one that failed before)
      for (const c of list.filter((x) => x.pushed && !x.pr && shared(x, me))) {
        const title = titleOf(c.files);
        const pr = await this.json(`/repos/${OWNER}/${repo}/pulls`, "POST",
          { title, head: c.branch, base: branch, draft: true, body: `Proposed in Obsidian by ${me}.` });
        Object.assign(c, { pr: pr.number, id: pr.node_id, url: pr.html_url, title, state: "Draft" });
      }

      // 7. A change holds the notes its tip changed from its base (and the ones shared to work on); one of yours
      //    with none left closes. A change you joined is its owner's to close.
      for (const c of [...list]) {
        if (!c.base) continue;
        const left: string[] = [];
        for (const f of c.files) if (await this.holds(repo, c, f)) left.push(f); else reset.add(f);
        c.files = left; c.hold = c.hold?.filter((f) => left.includes(f));
        if (left.length || !owns(c, me)) continue;
        list.splice(list.indexOf(c), 1);
        if (!c.pr) continue; // a draft only here just goes
        await this.json(`/repos/${OWNER}/${repo}/pulls/${c.pr}`, "PATCH", { state: "closed" });
        await this.gh(`/repos/${OWNER}/${repo}/git/refs/heads/${c.branch}`, "DELETE");
        notes.push(`"${c.title}" closed, nothing left in it`);
      }

      // 8. Main's newer notes come in wherever no change holds the note; then the folder shows main M
      say("Updating notes");
      const held = new Set(([] as string[]).concat(...list.map((c) => c.files)));
      for (const f of new Set([...(await changedPaths(fs, dir, B, M)), ...reset])) if (!held.has(f)) await this.put(repo, M, f);
      await git.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: M, force: true });
      this.s.seen[repo] = M;
      delete this.s.moves[repo];
      this.news[repo] = news;
      const head = [saved ? `${saved} change${saved > 1 ? "s" : ""} saved here` : "", sent ? `${sent} shared change${sent > 1 ? "s" : ""} sent` : ""];
      return [head.filter(Boolean).join(", ") || "up to date", ...news, ...notes].join(". ");
    } finally {
      await this.save();
    }
  }

  // Near-live co-authoring over git: while a shared note is open, its change syncs every few seconds.
  live?: { repo: string; c: Change; f: string; ran: number; ok: number; err?: string; running?: Promise<void> };
  typed = 0; // last keystroke (ms)
  liveTick() {
    const info = this.app.workspace.activeEditor, ed = info?.editor, path = info?.file?.path ?? "";
    const [repo, ...rest] = path.split("/"), f = rest.join("/");
    const c = this.s.changes[repo]?.find((x) => x.people?.length && x.files.includes(f));
    if (!ed || !c || document.hidden) {
      if (this.live && !this.live.running) { this.live = undefined; this.changed(false); }
      return;
    }
    if (this.live?.c !== c || this.live.f !== f) this.live = { repo, c, f, ran: 0, ok: 0 };
    const l = this.live, now = Date.now();
    if (!this.jobs.size) this.statusEl?.setText(`Live: ${f.split("/").pop()} · ${l.err ? `paused: ${l.err}`
      : l.ok ? `synced ${Math.round((now - l.ok) / 1000)} s ago` : "starting"}`);
    if (l.running || this.busy.has(repo) || this.s.merging[repo] || !due(now, this.typed, l.ran)) return; // a conflict waits: nothing syncs
    l.ran = now;
    const here = () => { if (info?.file?.path !== path) throw new Error("the note was closed"); };
    const doc: Doc = {
      read: () => (here(), ed.getValue()),
      write: (was, next) => { here(); const e = smallestEdit(was, next); ed.replaceRange(e.text, ed.offsetToPos(e.from), ed.offsetToPos(e.to)); },
    };
    l.running = this.liveSync(repo, c, f, doc)
      .then((r) => {
        if (r === "ok") { l.ok = Date.now(); l.err = undefined; }
        if (r === "conflict") { l.err = "conflict to fix"; this.resolve(repo); }
      }, (e) => { l.err = e.message; })
      .finally(() => { l.running = undefined; });
  }

  // One round for one change: its branch's newest text comes in (merged word by word with what is here), edits
  // here go out. No main, no other changes. A refused push (someone pushed first) is retried up to 3 times.
  async liveSync(repo: string, c: Change, docPath = "", doc?: Doc): Promise<"ok" | "conflict" | "busy"> {
    if (this.busy.has(repo)) return "busy";
    this.busy.add(repo);
    try {
      const g = this.g, fs = g.fs, dir = repo, a = this.app.vault.adapter, author = this.author;
      const text = (oid: string, f: string) => git.readBlob({ fs, dir, oid, filepath: f }).then((b) => new TextDecoder().decode(b.blob), () => null);
      const disk = (f: string): Doc => ({ read: () => a.read(`${repo}/${f}`), write: (_, t) => a.write(`${repo}/${f}`, t) });
      const read = async (f: string): Promise<[Doc, string] | null> => {
        if (doc && f === docPath) try { return [doc, await doc.read()]; } catch { /* closed meanwhile: use the file */ }
        return (await a.exists(`${repo}/${f}`)) ? [disk(f), await a.read(`${repo}/${f}`)] : null;
      };
      for (let round = 1; ; round++) {
        await git.fetch({ ...g, dir, singleBranch: true, ref: c.branch, tags: false });
        const T = await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${c.branch}` }), R = c.pushed || c.tip;
        const who = (await git.readCommit({ fs, dir, oid: T })).commit.author.name;
        const plan: { f: string; d: Doc; cur: string; next: string }[] = [], put: Record<string, string | null> = {};
        for (const f of c.files) {
          // base: what GitHub had (commits made here since are in what is here; history kept as content, see below)
          const here = await read(f), base = await text(R, f), theirs = await text(T, f);
          if (!here || base === null || theirs === null) continue; // ponytail: adds and deletes wait for the full Sync
          const [d, cur] = here;
          if (cur.includes("<<<<<<<")) { this.s.merging[repo] ??= { theirs: "", files: [f] }; return "conflict"; }
          const m = cur === base ? { text: theirs, clean: true } : theirs === base ? { text: cur, clean: true } : merge3(base, cur, theirs, who);
          if (!m.clean) { // the same word changed here and there: markers, then the conflict view
            await d.write(cur, m.text);
            c.tip = c.pushed = T;
            this.s.merging[repo] = { theirs: "", files: [f] };
            return "conflict";
          }
          if (m.text !== theirs) put[f] = await git.writeBlob({ fs, dir, blob: new TextEncoder().encode(m.text) });
          plan.push({ f, d, cur, next: m.text });
        }
        // ponytail: one commit on top of theirs; the small commits tracked here meanwhile are kept as content, not
        // as history. Notes the round skips (added, deleted) are on disk, so tracking commits them again.
        let tip = T;
        if (Object.keys(put).length) {
          tip = await git.commit({ fs, dir, author, tree: await treeWith(fs, dir, T, put), parent: [T], ref: `refs/heads/${c.branch}`,
            message: `Obsidian (live): ${Object.keys(put).length} file${Object.keys(put).length > 1 ? "s" : ""} by ${author.name}` });
          const r = await git.push({ ...g, dir, ref: c.branch, remoteRef: `refs/heads/${c.branch}` }).catch((e: any) => ({ ok: false, error: e.message }));
          if (!r.ok) {
            if (round < 3) continue;
            throw new Error(`GitHub refused the push 3 times: ${(r as any).error ?? "unknown"}`);
          }
        }
        c.tip = c.pushed = tip;
        let clean = true;
        for (const x of plan) if (x.next !== x.cur) {
          // typed meanwhile? applyText merges instead of overwriting; a closed note gets it on disk
          const ok = await applyText(x.d, x.cur, x.next).catch(async () => applyText(disk(x.f), x.cur, x.next));
          if (!ok) { clean = false; this.s.merging[repo] = { theirs: "", files: [x.f] }; }
        }
        return clean ? "ok" : "conflict";
      }
    } finally {
      this.busy.delete(repo);
      await this.save();
    }
  }

  // Where a change branched from main. GitHub knows; a shallow copy may not have that commit yet, so
  // download main's history back to it.
  async mergeBase(repo: string, branch: string, main: string, tip: string) {
    const { fs } = this.g, has = (oid: string) => git.readCommit({ fs, dir: repo, oid }).then(() => true, () => false);
    const cmp = await this.json(`/repos/${OWNER}/${repo}/compare/${main}...${tip}`), mb: string = cmp.merge_base_commit.sha;
    if (!(await has(mb))) await git.fetch({ ...this.g, dir: repo, singleBranch: true, ref: branch, tags: false, depth: cmp.behind_by + 1, relative: true });
    return (await has(mb)) ? mb : "";
  }

  // An edit here as a git blob (null: the note was deleted).
  async store(repo: string, f: string) {
    const a = this.app.vault.adapter, x = `${repo}/${f}`;
    if (!(await a.exists(x))) return null;
    return git.writeBlob({ fs: this.g.fs, dir: repo, blob: new Uint8Array(await a.readBinary(x)) });
  }

  // Turn an existing folder (e.g. pulled by 0.4.0 without git) into a git repo in place. Never overwrites
  // a local edit: 0.4.0's per-file record (s.base, "<repo>/<path>" -> blob sha) tells untouched files
  // from edited ones. Untouched or missing files get GitHub's version; edited and new ones wait for Sync.
  // fromUnfinishedPull: the folder's copies of repo files came from our own interrupted clone, not from
  // the user, so (without a 0.4.0 record) GitHub's version wins for them; notes not in the repo are kept.
  async adopt(repo: string, onProgress: (p: any) => void, fromUnfinishedPull = false) {
    const g = this.g, fs = g.fs, dir = repo, a = this.app.vault.adapter;
    const base: Record<string, string> = (this.s as any).base ?? {};
    const trustRemote = fromUnfinishedPull && !Object.keys(base).some((k) => k.startsWith(`${repo}/`));
    await git.init({ fs, dir, defaultBranch: "main" });
    await git.addRemote({ fs, dir, remote: "origin", url: `${this.base}/${OWNER}/${repo}.git` });
    onProgress({ phase: "Downloading", loaded: 0 });
    const f = await git.fetch({ ...g, dir, depth: 1, singleBranch: true, tags: false, onProgress });
    if (!f.fetchHead) return "linked (GitHub repo is empty)";
    const branch = (f.defaultBranch ?? "refs/heads/main").replace("refs/heads/", "");
    await git.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: f.fetchHead, force: true });
    await git.writeRef({ fs, dir, ref: `refs/remotes/origin/${branch}`, value: f.fetchHead, force: true });
    await git.writeRef({ fs, dir, ref: "HEAD", value: `refs/heads/${branch}`, symbolic: true, force: true });
    await git.setConfig({ fs, dir, path: `branch.${branch}.remote`, value: "origin" });
    await git.setConfig({ fs, dir, path: `branch.${branch}.merge`, value: `refs/heads/${branch}` });

    const take: string[] = [];
    let kept = 0;
    for (const file of await git.listFiles({ fs, dir, ref: f.fetchHead })) {
      const local = `${repo}/${file}`;
      if (!(await a.exists(local))) { take.push(file); continue; }
      const { oid } = await git.hashBlob({ object: new Uint8Array(await a.readBinary(local)) });
      const remote = (await git.readBlob({ fs, dir, oid: f.fetchHead, filepath: file })).oid;
      if (oid === remote) take.push(file); // same content: just record it in the index
      else if (base[local] && oid === base[local]) take.push(file); // untouched here, changed on GitHub
      else if (trustRemote) take.push(file); // left over from our interrupted clone
      else kept++; // edited here (or unknown): keep, Sync will commit it
    }
    if (take.length) await git.checkout({ fs, dir, ref: branch, filepaths: take, force: true, onProgress });
    return kept ? `linked; ${kept} note${kept > 1 ? "s" : ""} edited here will be sent on Sync` : "linked";
  }

  async done(repo: string, msg: string) {
    this.s.synced[repo] = Date.now();
    await this.save();
    return msg;
  }
}

export const vaultlessUrl = (path: string) => `obsidian://open?file=${encodeURIComponent(path)}`;
export const dropVault = (url: string) => url.replace(/([?&])vault=[^&]*(&|$)/, "$1").replace(/[?&]$/, "");

// Conflict blocks as isomorphic-git writes them: <<<<<<< label / ours / ======= / theirs / >>>>>>> label.
const HUNK = /^<<<<<<<[^\n]*\n([\s\S]*?)^=======\n([\s\S]*?)^>>>>>>>([^\n]*)(?:\n|$)/gm;
export const relabel = (text: string, who: string) =>
  text.replace(/^<<<<<<< .*$/gm, "<<<<<<< Yours").replace(/^>>>>>>> .*$/gm, `>>>>>>> GitHub (last sync by ${who})`);
type Hunk = { ours: string; theirs: string; label: string };
// The note as unchanged text and conflicts, in order.
export function parts(text: string) {
  const out: (string | Hunk)[] = [];
  let at = 0;
  for (let m; (m = HUNK.exec(text)); at = HUNK.lastIndex) {
    out.push(text.slice(at, m.index), { ours: m[1], theirs: m[2], label: m[3].trim() });
  }
  out.push(text.slice(at));
  return out;
}
export const hunks = (text: string) => parts(text).filter((x): x is Hunk => typeof x !== "string");
export type Pick = "ours" | "theirs" | "both";
export const pick = (text: string, picks: Pick[]) => {
  let i = 0;
  return text.replace(HUNK, (_, o: string, t: string) => { const k = picks[i++]; return k === "ours" ? o : k === "theirs" ? t : o + t; });
};

const hint = (m: string) =>
  /not accessible by integration/i.test(m) ? `${m}: the GitHub app needs the Pull requests permission (an org owner adds it)` : m;
// "2 edited, 1 deleted": what a change does, for its row
export const summary = (sts: readonly (readonly [string, string])[]) => {
  const n = (k: string) => sts.filter(([, s]) => s === k).length;
  return ([["Edited", "edited"], ["Added", "new"], ["Deleted", "deleted"], ["Unchanged", "shared, no edit yet"]] as const)
    .filter(([k]) => n(k)).map(([k, w]) => `${n(k)} ${w}`).join(", ");
};
const isDraft = (c: Change) => !c.state || c.state === "Draft";
const owns = (c: Change, login: string) => c.branch.startsWith(`change/${login}/`);
// worked on together: shared from here, joined by someone, or someone else's you joined. These go out by themselves.
const shared = (c: Change, login: string) => !!(c.hold?.length || c.people?.length || !owns(c, login));
export const changeLink = (repo: string, branch: string, file: string) =>
  `obsidian://github-connect?repo=${encodeURIComponent(repo)}&change=${encodeURIComponent(branch)}&file=${encodeURIComponent(file)}`;
export const ruleText = (p: any) => {
  const n = p.required_approving_review_count ?? 0, team = p.required_reviewers?.length ? " from the required reviewers" : "";
  return n ? `Needs ${n} approval${n > 1 ? "s" : ""}${p.require_code_owner_review ? " from code owners" : team}` : "Needs no approval";
};
// Near-live timing: 3 s after typing stops, at least every 10 s while it goes on, every 10 s when idle.
// Automatic Sync of a vault that needs approval (main comes in, shared changes go out): every 5 min; never while
// a job runs, and not within 5 min of a failure (offline, GitHub down). Edits are tracked locally meanwhile.
export const autoDue = (now: number, synced: number, failed: number, running: boolean) =>
  !running && now - failed >= 300_000 && now - synced >= 300_000;
export const due = (now: number, typed: number, ran: number) =>
  typed > ran ? now - typed >= 3000 || now - ran >= 10_000 : now - ran >= 10_000;
// The one replacement that turns a into b: common start and end kept, so a cursor outside it stays put.
export function smallestEdit(a: string, b: string) {
  let i = 0, j = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return { from: i, to: a.length - j, text: b.slice(i, b.length - j) };
}
// Put `next` (computed from `was`) into a doc. If the doc changed since `was` (typing), merge rather than
// overwrite. False: the same word changed both ways; the doc gets conflict markers.
export async function applyText(d: Doc, was: string, next: string) {
  const now = await d.read();
  const m = now === was ? { text: next, clean: true } : merge3(was, now, next, "GitHub");
  if (m.text !== now) await d.write(now, m.text);
  return m.clean;
}
const stamp = () => new Date().toISOString().slice(0, 16).replace(/\D/g, "") + "-" + Math.random().toString(36).slice(2, 6);
export const titleOf = (files: string[]) => {
  const n = files[0].split("/").pop()!.replace(/\.md$/, "");
  return files.length > 1 ? `${n} and ${files.length - 1} more` : n;
};
const stateOf = (o: any) => o.isDraft ? "Draft" : o.mergeable === "CONFLICTING" ? "Conflicts with main"
  : o.reviewDecision === "CHANGES_REQUESTED" ? "Changes requested" : o.reviewDecision === "APPROVED" ? "Approved" : "In review";

// 3-way merge of one note, line by line, then word by word inside lines both sides changed. Conflicts get the
// markers the conflict view reads.
export function merge3(base: string, ours: string, theirs: string, who: string) {
  const lines = (s: string) => s.match(/^.*(\n|$)/gm)!.filter((l) => l !== "");
  const side = (ls: string[]) => { const s = ls.join(""); return s && !s.endsWith("\n") ? `${s}\n` : s; };
  let text = "", clean = true;
  const words = (ls: string[]) => ls.join("").split(/(\s+)/).filter((w) => w);
  for (const r of diff3Merge(lines(ours), lines(base), lines(theirs))) {
    if (r.ok) { text += r.ok.join(""); continue; }
    // same lines changed both ways: merge those lines word by word; markers only if the same word changed
    const w = diff3Merge(words(r.conflict.a), words(r.conflict.o), words(r.conflict.b));
    if (w.every((x: any) => x.ok)) { text += w.map((x: any) => x.ok.join("")).join(""); continue; }
    clean = false;
    text += `<<<<<<< Yours\n${side(r.conflict.a)}=======\n${side(r.conflict.b)}>>>>>>> GitHub (last sync by ${who})\n`;
  }
  return { text, clean };
}

// The tree of commit `base` with some files replaced (blob oid) or removed (null). Modes are kept, so an
// executable script stays executable.
export async function treeWith(fs: any, dir: string, base: string | undefined, edits: Record<string, string | null>): Promise<string> {
  const t = new Map((base ? (await git.readTree({ fs, dir, oid: base })).tree : []).map((e) => [e.path, e]));
  const sub: Record<string, Record<string, string | null>> = {};
  for (const [p, oid] of Object.entries(edits)) {
    const i = p.indexOf("/");
    if (i >= 0) (sub[p.slice(0, i)] ??= {})[p.slice(i + 1)] = oid;
    else if (oid) t.set(p, { mode: t.get(p)?.mode ?? "100644", path: p, oid, type: "blob" });
    else t.delete(p);
  }
  for (const [d, e] of Object.entries(sub)) {
    const old = t.get(d), oid = await treeWith(fs, dir, old?.type === "tree" ? old.oid : undefined, e);
    if ((await git.readTree({ fs, dir, oid })).tree.length) t.set(d, { mode: "040000", path: d, oid, type: "tree" });
    else t.delete(d); // folder left empty
  }
  return git.writeTree({ fs, dir, tree: [...t.values()] });
}

// The folders a file goes in, made one level at a time (the adapter's mkdir isn't documented as recursive).
async function mkdirs(a: DataAdapter, file: string) {
  const parts = file.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const d = parts.slice(0, i).join("/");
    if (!(await a.exists(d))) await a.mkdir(d);
  }
}

// Files that differ between two commits.
async function changedPaths(fs: any, dir: string, a: string, b: string): Promise<string[]> {
  if (a === b) return [];
  return git.walk({ fs, dir, trees: [git.TREE({ ref: a }), git.TREE({ ref: b })], map: async (f, [x, y]) => {
    if ((await x?.oid()) === (await y?.oid())) return null; // same file or same folder: skip it
    if ((await x?.type()) === "tree" || (await y?.type()) === "tree") return undefined; // look inside
    return f;
  } });
}

// git add -A; returns how many files changed since the last commit.
async function stageAll(fs: ReturnType<typeof vaultFs>, dir: string) {
  let n = 0;
  for (const [filepath, head, work, stage] of await git.statusMatrix({ fs, dir })) {
    if (head === 1 && work === 1 && stage === 1) continue;
    if (work === 0) { if (stage) await git.remove({ fs, dir, filepath }); }
    else await git.add({ fs, dir, filepath });
    if (!(head === 1 && work === 1)) n++;
  }
  return n;
}

// isomorphic-git over Obsidian's file adapter, so the same code works on desktop and mobile.
export function vaultFs(a: DataAdapter) {
  const p = (x: string) => normalizePath(x);
  const fail = (code: string, x: string) => Object.assign(new Error(`${code}: ${x}`), { code });
  const parentOf = (x: string) => (x.includes("/") ? x.slice(0, x.lastIndexOf("/")) : "");
  const stats = (s: Stat) => ({
    type: s.type === "folder" ? "dir" : "file", mode: s.type === "folder" ? 0o40000 : 0o100644, size: s.size,
    ino: 0, uid: 0, gid: 0, dev: 0, ctimeMs: s.ctime, mtimeMs: s.mtime,
    isFile: () => s.type === "file", isDirectory: () => s.type === "folder", isSymbolicLink: () => false,
  });
  const must = async (x: string) => { const s = await a.stat(x); if (!s) throw fail("ENOENT", x); return s; };
  const promises = {
    async readFile(path: string, opts?: string | { encoding?: string }) {
      const x = p(path);
      if ((await must(x)).type === "folder") throw fail("EISDIR", x);
      const buf = await a.readBinary(x);
      return (typeof opts === "string" ? opts : opts?.encoding) ? new TextDecoder().decode(buf) : new Uint8Array(buf);
    },
    async writeFile(path: string, data: string | Uint8Array) {
      const x = p(path), dir = parentOf(x);
      if (dir && !(await a.exists(dir))) throw fail("ENOENT", x);
      const b = typeof data === "string" ? new TextEncoder().encode(data) : data;
      await a.writeBinary(x, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
    },
    async mkdir(path: string) {
      const x = p(path), dir = parentOf(x);
      if (await a.exists(x)) throw fail("EEXIST", x);
      if (dir && !(await a.exists(dir))) throw fail("ENOENT", x);
      await a.mkdir(x);
    },
    async rmdir(path: string) {
      const x = p(path), l = await a.list(x);
      if (l.files.length || l.folders.length) throw fail("ENOTEMPTY", x);
      await a.rmdir(x, false);
    },
    async unlink(path: string) { const x = p(path); await must(x); await a.remove(x); },
    async stat(path: string) { return stats(await must(p(path))); },
    async lstat(path: string) { return stats(await must(p(path))); },
    async readdir(path: string) {
      const x = p(path);
      if ((await must(x)).type !== "folder") throw fail("ENOTDIR", x);
      const l = await a.list(x);
      return [...l.files, ...l.folders].map((f) => f.slice(f.lastIndexOf("/") + 1));
    },
    async readlink(path: string): Promise<string> { throw fail("ENOENT", path); },
    async symlink(_t: string, path: string) { throw fail("ENOSYS", path); },
  };
  return { promises };
}

// isomorphic-git HTTP through requestUrl: no CORS limits, works on mobile.
export async function gitHttp({ url, method = "GET", headers = {}, body }: GitHttpRequest): Promise<GitHttpResponse> {
  let data: ArrayBuffer | undefined;
  if (body) {
    const parts: Uint8Array[] = [];
    for await (const c of body as AsyncIterable<Uint8Array>) parts.push(c);
    const all = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of parts) { all.set(c, o); o += c.length; }
    data = all.buffer;
  }
  const r = await requestUrl({ url, method, headers, body: data, throw: false });
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.headers)) h[k.toLowerCase()] = v;
  const bytes = new Uint8Array(r.arrayBuffer);
  return { url, method, statusCode: r.status, statusMessage: String(r.status), headers: h, body: (async function* () { yield bytes; })() };
}

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

const jobText = (j: { step: string; frac?: number; t0: number }) =>
  j.frac === undefined ? `${j.step} · ${Math.round((Date.now() - j.t0) / 1000)} s` : `${j.step} ${Math.round(j.frac * 100)}%`;

// Right-sidebar panel: one row per vault the user can access, each with its own Pull / Link / Sync button.
class VaultsView extends ItemView {
  rows = new Map<string, { label: HTMLElement; bar: HTMLProgressElement }>();
  gen = 0;
  constructor(leaf: WorkspaceLeaf, private p: GitHubConnect) { super(leaf); }
  getViewType() { return VIEW; }
  getDisplayText() { return "GitHub vaults"; }
  getIcon() { return "github"; }

  onChange = (structural: boolean) => (structural ? this.render() : this.tick());

  async onOpen() {
    this.addAction("refresh-cw", "Reload vault list", () => { this.p.names = undefined; this.render(); });
    this.p.listeners.add(this.onChange);
    this.p.checkInbox(); // opening the panel shows what waits for you now
    this.registerInterval(window.setInterval(() => this.tick(), 1000)); // elapsed seconds while downloading
    this.render();
  }

  async onClose() { this.p.listeners.delete(this.onChange); }

  tick() {
    for (const [repo, r] of this.rows) {
      const j = this.p.jobs.get(repo);
      if (!j) continue;
      r.label.setText(jobText(j));
      if (j.frac === undefined) r.bar.removeAttribute("value"); else r.bar.value = j.frac;
    }
  }

  async render() {
    const id = ++this.gen, p = this.p, el = this.contentEl, a = p.app.vault.adapter;
    if (!p.token) {
      el.empty();
      new Setting(el).setName("Not signed in").addButton((b) => b.setButtonText("Sign in").setCta()
        .onClick(async () => { await p.signIn(); this.render(); }));
      return;
    }
    if (!p.names) {
      el.empty();
      el.createEl("p", { text: "Loading vaults…" });
      try { p.names = await p.vaults(); }
      catch (e: any) { if (id === this.gen) { el.empty(); el.createEl("p", { text: `Could not load vaults: ${e.message}` }); } return; }
    }
    // Gather state first, then draw in one go, so overlapping renders can't duplicate rows.
    const info = await Promise.all(p.names.map(async (name) => {
      const here = await a.exists(`${name}/.git`);
      return { name, here, folder: here || (await a.exists(name)) };
    }));
    if (id !== this.gen) return;
    el.empty();
    this.rows.clear();
    if (p.inbox.length) {
      el.createEl("h6", { text: "Waiting for your approval" });
      for (const x of p.inbox) new Setting(el).setName(x.title).setDesc(`${x.repo} · by ${x.by}`)
        .addButton((b) => b.setButtonText("Review").setCta().onClick(() => new ReviewModal(p, x).open()));
      el.createEl("h6", { text: "Vaults" });
    }
    if (!info.length) el.createEl("p", { text: "No vaults yet. Ask an org owner to add the app to a repo." });
    for (const { name, here, folder } of info) {
      const row = new Setting(el).setName(name), job = p.jobs.get(name), m = p.s.merging[name];
      if (job) {
        const label = row.descEl.createDiv(), bar = row.descEl.createEl("progress", { attr: { max: "1" } });
        bar.style.width = "100%";
        this.rows.set(name, { label, bar });
      } else {
        row.setDesc(p.errors[name] ? `Failed: ${p.errors[name]}`
          : m ? `Conflicts to fix: ${m.files.join(", ")}`
          : here ? `In folder ${name}/ · synced ${p.s.synced[name] ? ago(p.s.synced[name]) : "never"}`
          : folder ? `Folder ${name}/ is here but not linked to git yet. Your notes are kept.` : "Not on this device");
      }
      if (m && !job) row.addButton((b) => b.setButtonText("Resolve").setCta().onClick(() => p.resolve(name)));
      row.addButton((b) => {
        const auto = here && p.autoOn(name);
        b.setButtonText(job ? "Working…" : auto ? "AutoSync" : here ? "Sync" : folder ? "Link" : "Pull").setDisabled(!!job).onClick(() => p.run(name));
        if (!here && !folder && !job) b.setCta();
        // governed vault: syncs by itself; green so it reads as a state, still a click syncs now
        if (auto) {
          b.setTooltip("Edits are saved to your drafts as you work, and main comes in by itself. Click to get main and send shared changes now.");
          b.buttonEl.style.cssText = "background:var(--color-green);color:var(--text-on-accent)";
        }
      });
      for (const c of p.s.changes[name] ?? []) {
        const n = c.files.length, conflict = c.state === "Conflicts with main", own = owns(c, p.s.login);
        const who = own ? (c.people?.length ? ` · with ${c.people.join(", ")}` : "") : ` · ${c.branch.split("/")[1]}'s change, you joined`;
        const here = !c.pushed && !c.pr; // a draft only on this device
        // one small line under its vault: title, status, small buttons; the details are in its tooltip
        const row = el.createDiv();
        row.style.cssText = "display:flex;align-items:center;gap:6px;padding:1px 0 1px 14px;font-size:var(--font-ui-smaller);line-height:1.5";
        const t = row.createSpan({ text: `↳ ${c.title ?? titleOf(c.files.length ? c.files : ["Your draft"])}` });
        t.style.cssText = "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
        const what = summary(await p.statuses(name, c).catch(() => []));
        if (id !== this.gen) return;
        row.createSpan({ text: `${c.state ?? "Draft"} · ${what || n}` }).style.color = "var(--text-muted)";
        setTooltip(row, `${c.state ?? "Draft"} · ${n} note${n === 1 ? "" : "s"}${who}` +
          (here ? " · on this device only: not on GitHub or your other devices until you publish" : ""));
        const btn = (text: string, f: () => void) => {
          const b = row.createEl("button", { text, cls: "mod-cta" });
          b.style.cssText = "font-size:var(--font-ui-smaller);padding:0 8px;height:20px";
          b.onclick = f;
        };
        const icon = (id: string, tip: string, f: () => void) => new ExtraButtonComponent(row).setIcon(id).setTooltip(tip).onClick(f);
        if (isDraft(c) && c.tip && !job) btn("Publish", () => new PublishModal(p, name, c).open());
        if (!isDraft(c) && own && !shared(c, p.s.login) && c.tip !== c.pushed && !job)
          btn("Update", () => p.publishUpdate(name, c).then((m) => new Notice(`${name}: ${m}`), (e) => new Notice(`${name}: ${e.message}`, 15000)));
        if (c.pr) icon("link", "Copy change link", () =>
          navigator.clipboard.writeText(changeLink(name, c.branch, c.hold?.[0] ?? c.files[0] ?? "")).then(() => new Notice("Change link copied")));
        if (!own && !job) icon("log-out", "Leave this change", () => p.leave(name, c).catch((e) => new Notice(`${name}: ${e.message}`)));
        if (c.url) icon(conflict ? "alert-triangle" : "github", conflict ? "Conflicts with main: fix on GitHub" : "Open on GitHub",
          () => window.open(conflict ? `${c.url}/conflicts` : c.url));
      }
    }
    new Setting(el).setName("Shareable links")
      .setDesc("Copy Obsidian URL leaves out the vault name, so the link opens for everyone, whatever they named their vault.")
      .addToggle((t) => t.setValue(p.s.vaultlessLinks).onChange(async (v) => { p.s.vaultlessLinks = v; await p.save(); }));
    this.tick();
  }
}

class Tab extends PluginSettingTab {
  constructor(app: App, private p: GitHubConnect) { super(app, p); }

  display() {
    const { containerEl: el, p } = this;
    el.empty();
    new Setting(el).setName("Account")
      .setDesc(p.token ? `Signed in as ${p.s.login}` : "Not signed in")
      .addButton((b) => b.setButtonText(p.token ? "Sign out" : "Sign in").onClick(async () => {
        if (p.token) await p.signOut(); else await p.signIn();
        this.display();
      }));
    new Setting(el).setName("Vaults")
      .setDesc(`Pull or sync any ${OWNER} repo you can access, in the right sidebar. Also on the ribbon (GitHub icon).`)
      .addButton((b) => b.setButtonText("Open vaults").setCta().onClick(() => p.openView()));
    new Setting(el).setName("Repository access")
      .setDesc(`The app only reaches ${OWNER} repos it is installed on. Org owners pick them here.`)
      .addButton((b) => b.setButtonText("Manage").onClick(() =>
        window.open(`https://github.com/organizations/${OWNER}/settings/installations`)));
  }
}

// Publish a draft change: title, why, the notes in it. Then it waits for an approver.
class PublishModal extends Modal {
  constructor(private p: GitHubConnect, private repo: string, private c: Change) { super(p.app); }
  onClose() { this.contentEl.empty(); }
  async onOpen() {
    const { p, repo, c } = this, el = this.contentEl;
    let title = c.title ?? "", why = "";
    this.setTitle("Publish for approval");
    new Setting(el).setName("Title").addText((t) => t.setValue(title).onChange((v) => (title = v)));
    new Setting(el).setName("Why").setDesc("Optional: what the approver should know.").addTextArea((t) => t.onChange((v) => (why = v)));
    const st = await p.statuses(repo, c), keep = new Set(st.map(([f]) => f)), n = (x: string) => st.filter(([, y]) => y === x).length;
    el.createEl("p", { text: `Added ${n("Added")} · Edited ${n("Edited")} · Deleted ${n("Deleted")}` });
    const warn = (text: string) => { el.createEl("p", { text, cls: "mod-warning" }); };
    if (n("Deleted")) warn("This deletes notes from main once approved.");
    if (st.length > 20) warn(`${st.length} notes is a lot to approve at once. Untick some: they go to a new draft to publish later.`);
    const rule = await p.approvalRule(repo);
    if (rule) el.createEl("p", { text: rule, cls: "setting-item-description" });
    let send: HTMLButtonElement;
    const list = el.createDiv();
    list.style.cssText = "max-height:40vh;overflow:auto";
    for (const [f, x] of st) { // unticked notes leave this change for a new draft
      const row = list.createEl("label"), box = row.createEl("input", { type: "checkbox" });
      row.style.display = "block";
      box.checked = true;
      box.onchange = () => { box.checked ? keep.add(f) : keep.delete(f); send.disabled = !keep.size; };
      row.appendText(` ${x}: ${f}`);
    }
    new Setting(el).addButton((b) => {
      send = b.buttonEl;
      b.setButtonText("Publish").setCta().onClick(async () => {
        b.setDisabled(true).setButtonText("Publishing…");
        try { new Notice(`${repo}: ${await p.publish(repo, c, title.trim() || c.title!, why.trim(), st.map(([f]) => f).filter((f) => !keep.has(f)))}`); this.close(); }
        catch (e: any) { new Notice(`${repo}: ${e.message}`, 15000); b.setDisabled(false).setButtonText("Publish"); }
      });
    });
  }
}

// One change waiting for your approval: what it adds, edits and deletes, as GitHub's diff. Approve or ask for changes.
class ReviewModal extends Modal {
  constructor(private p: GitHubConnect, private x: Ask) { super(p.app); }
  onClose() { this.contentEl.empty(); }
  async onOpen() {
    const { p, x } = this, el = this.contentEl, api = `/repos/${OWNER}/${x.repo}/pulls/${x.number}`;
    this.modalEl.style.width = "min(900px, 95vw)";
    this.setTitle(x.title);
    el.createDiv({ cls: "setting-item-description", text: `${x.repo} · by ${x.by}` });
    let pr: any, files: any[];
    try { [pr, files] = await Promise.all([p.json(api), p.json(`${api}/files?per_page=100`)]); }
    catch (e: any) { el.createEl("p", { text: `Could not load it: ${e.message}` }); return; }
    if (pr.body) el.createEl("p", { text: pr.body });
    const n = (...st: string[]) => files.filter((f) => st.includes(f.status)).length;
    el.createEl("p", { text: `Added ${n("added")} · Edited ${n("modified", "renamed", "changed")} · Deleted ${n("removed")}` });
    const box = el.createDiv();
    box.style.cssText = "max-height:55vh;overflow:auto;border:1px solid var(--background-modifier-border);border-radius:6px;" +
      "font-family:var(--font-monospace);font-size:var(--font-ui-small);line-height:1.6";
    const tint = (c: string) => `rgba(var(--color-${c}-rgb),0.14)`;
    const word: Record<string, string> = { added: "Added", removed: "Deleted", renamed: "Renamed" };
    for (const f of files) {
      const head = box.createDiv({ text: `${word[f.status] ?? "Edited"}: ${f.filename}` });
      head.style.cssText = "padding:3px 12px;background:var(--background-secondary);font-family:var(--font-interface);font-weight:600";
      // ponytail: GitHub leaves out the diff of very large or binary files; those show a pointer to GitHub
      for (const l of (f.patch ?? "(no preview here: open it on GitHub)").split("\n")) {
        const d = box.createDiv({ text: l || " " });
        d.style.cssText = `white-space:pre-wrap;padding:0 12px;background:${l[0] === "+" ? tint("green") : l[0] === "-" ? tint("red") : ""}` +
          (l.startsWith("@@") ? ";color:var(--text-faint)" : "");
      }
    }
    if (files.length >= 100) el.createEl("p", { text: "Showing the first 100 files. Open on GitHub for the rest." });
    let comment = "";
    new Setting(el).setName("Comment").setDesc("Needed to ask for changes.").addTextArea((t) => t.onChange((v) => (comment = v)));
    const review = (event: string) => async () => {
      if (event === "REQUEST_CHANGES" && !comment.trim()) return new Notice("Say what should change");
      try {
        await p.json(`${api}/reviews`, "POST", { event, body: comment.trim() || undefined });
        // auto-merge off in this repo: merge now (GitHub refuses if more approvals are needed)
        if (event === "APPROVE" && !pr.auto_merge) await p.json(`${api}/merge`, "PUT", { merge_method: "squash" }).catch(() => {});
        new Notice(event === "APPROVE" ? `Approved: ${x.title}` : `Asked for changes: ${x.title}`);
        this.close();
        p.checkInbox();
      } catch (e: any) { new Notice(`GitHub: ${e.message}`, 15000); }
    };
    new Setting(el)
      .addButton((b) => b.setButtonText("Open on GitHub").onClick(() => window.open(x.url)))
      .addButton((b) => b.setButtonText("Ask for changes").onClick(review("REQUEST_CHANGES")))
      .addButton((b) => b.setButtonText("Approve").setCta().onClick(review("APPROVE")));
  }
}

// Conflicts the way GitHub shows them: the whole note as text, each conflict inline with its two
// versions tinted and Accept yours / Accept GitHub's / Accept both above it. Long unchanged stretches
// fold. After the last note, Sync runs again and makes the merge commit.
class ConflictModal extends Modal {
  constructor(private p: GitHubConnect, private repo: string, private files: string[]) { super(p.app); }
  onOpen() { this.modalEl.style.width = "min(900px, 95vw)"; this.next(); }
  onClose() { this.contentEl.empty(); this.p.resolving.delete(this.repo); }

  async next() {
    const a = this.app.vault.adapter;
    let path = "", text = "";
    for (let f; (f = this.files.shift()); ) {
      path = `${this.repo}/${f}`;
      if ((await a.exists(path)) && hunks((text = await a.read(path))).length) break;
      path = "";
    }
    if (!path) { this.close(); this.p.run(this.repo); return; }
    const segs = parts(text), hs = segs.filter((x): x is Hunk => typeof x !== "string");
    const picks: (Pick | undefined)[] = hs.map(() => undefined), el = this.contentEl;
    el.empty();
    this.setTitle(path.slice(this.repo.length + 1));
    const status = el.createDiv({ cls: "setting-item-description" });
    const box = el.createDiv();
    box.style.cssText = "margin:8px 0;max-height:65vh;overflow:auto;border:1px solid var(--background-modifier-border);" +
      "border-radius:6px;font-family:var(--font-monospace);font-size:var(--font-ui-small);line-height:1.6";
    const tint = (c: string) => `rgba(var(--color-${c}-rgb),0.14)`;
    const lines = (parent: HTMLElement, s: string, bg = "") => {
      for (const l of s.replace(/\n$/, "").split("\n")) {
        const d = parent.createDiv({ text: l || " " });
        d.style.cssText = `white-space:pre-wrap;padding:0 12px;background:${bg}`;
      }
    };
    const strip = (parent: HTMLElement, label: string, bg: string) => {
      const d = parent.createDiv({ text: label });
      d.style.cssText = `padding:2px 12px;font-family:var(--font-interface);font-size:var(--font-ui-smaller);color:var(--text-muted);background:${bg}`;
    };
    let save: HTMLButtonElement;
    const update = () => {
      const n = picks.filter(Boolean).length;
      status.setText(`${n} of ${hs.length} conflict${hs.length > 1 ? "s" : ""} resolved`);
      save.disabled = n < hs.length;
    };
    let h = 0;
    segs.forEach((seg, si) => {
      if (typeof seg === "string") {
        // unchanged text: show 3 lines next to each conflict, fold the rest
        const ls = seg.replace(/\n$/, "").split("\n"), first = si === 0, last = si === segs.length - 1;
        const head = first ? 0 : 3, tail = last ? 0 : 3;
        if (!seg || ls.length <= head + tail + 1) { if (seg) lines(box, seg); return; }
        if (head) lines(box, ls.slice(0, head).join("\n"));
        const fold = box.createDiv({ text: `⋯ ${ls.length - head - tail} unchanged lines` });
        fold.style.cssText = "padding:2px 12px;cursor:pointer;color:var(--text-faint);background:var(--background-secondary);font-family:var(--font-interface);font-size:var(--font-ui-smaller)";
        const hidden = ls.slice(head, ls.length - tail).join("\n");
        fold.onclick = () => { const d = createDiv(); lines(d, hidden); fold.replaceWith(...Array.from(d.childNodes)); };
        if (tail) lines(box, ls.slice(-tail).join("\n"));
        return;
      }
      const i = h++, block = box.createDiv();
      block.style.cssText = "border-top:1px solid var(--background-modifier-border);border-bottom:1px solid var(--background-modifier-border)";
      const draw = () => {
        block.empty();
        const bar = block.createDiv();
        bar.style.cssText = "display:flex;gap:14px;flex-wrap:wrap;padding:3px 12px;background:var(--background-secondary);font-family:var(--font-interface);font-size:var(--font-ui-smaller)";
        bar.createSpan({ text: `Conflict ${i + 1} of ${hs.length}` }).style.color = "var(--text-muted)";
        const link = (text: string, f: () => void) => { const x = bar.createEl("a", { text, href: "#" }); x.onclick = (e) => { e.preventDefault(); f(); }; };
        const set = (k?: Pick) => () => { picks[i] = k; draw(); update(); };
        const theirs = seg.label.startsWith("GitHub") ? seg.label : "GitHub";
        const k = picks[i];
        if (!k) {
          link("Accept yours", set("ours")); link("Accept GitHub's", set("theirs")); link("Accept both", set("both"));
          strip(block, seg.ours ? "Yours" : "Yours: removed", tint("green")); if (seg.ours) lines(block, seg.ours, tint("green"));
          strip(block, seg.theirs ? theirs : `${theirs}: removed`, tint("blue")); if (seg.theirs) lines(block, seg.theirs, tint("blue"));
        } else {
          bar.createSpan({ text: `✓ ${k === "ours" ? "Yours" : k === "theirs" ? "GitHub's" : "Both"} kept` });
          link("Undo", set(undefined));
          const kept = k === "ours" ? seg.ours : k === "theirs" ? seg.theirs : seg.ours + seg.theirs;
          if (kept) lines(block, kept); else strip(block, "(removed)", "");
        }
      };
      draw();
    });
    new Setting(el)
      .addButton((b) => b.setButtonText("Edit by hand").onClick(() => { this.close(); this.app.workspace.openLinkText(path, "", false); }))
      .addButton((b) => {
        save = b.buttonEl;
        b.setButtonText(this.files.length ? "Save, next note" : "Save and sync").setCta().onClick(async () => {
          const out = pick(text, picks as Pick[]), file = this.app.vault.getFileByPath(path);
          if (file) await this.app.vault.modify(file, out); else await a.write(path, out);
          this.next();
        });
      });
    update();
  }
}
