// Runs main.ts against a stubbed Obsidian, a fake GitHub API and a local git server. `npm test`
import { build } from "esbuild";
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const stub = `
export class Plugin { constructor(app) { this.app = app } async loadData() { return {} } async saveData() {} }
export class PluginSettingTab {} export class Setting {} export class ItemView {}
export class Notice { constructor(m) { (globalThis.notices ??= []).push(m) } hide() {} }
export class Modal { constructor(app) { this.app = app; this.contentEl = { empty() {} } } open() { (globalThis.modals ??= []).push(this) } close() { this.onClose?.() } } export class ExtraButtonComponent {} export const setTooltip = () => {}; export class Component {} export class MarkdownView {} export class TFile {} export const MarkdownRenderer = {};
export const normalizePath = (x) => x.split("/").filter(Boolean).join("/") || "/";
// Local git server goes over real HTTP; everything else to the fake GitHub API.
export async function requestUrl(o) {
  if (!o.url.startsWith("http://127.0.0.1")) return globalThis.github(o);
  await globalThis.beforeGit?.(o);
  const r = await fetch(o.url, { method: o.method, headers: o.headers, body: o.body });
  return { status: r.status, headers: Object.fromEntries(r.headers), arrayBuffer: await r.arrayBuffer() };
}`;
const out = await build({ entryPoints: ["main.ts"], bundle: true, write: false, format: "esm", logLevel: "error",
  plugins: [{ name: "obsidian", setup(b) {
    b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: stub, loader: "js" }));
  } }] });
const { autoDue, default: GitHubConnect, vaultlessUrl, dropVault, hunks, parts, pick, merge3, titleOf, changeLink, ruleText, due, smallestEdit, applyText, summary } = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));

function setup(refreshWorks = true) {
  const secrets = new Map();
  const p = new GitHubConnect({ secretStorage: { getSecret: (k) => secrets.get(k) ?? null, setSecret: (k, v) => secrets.set(k, v) } });
  p.s = { login: "me", expires: 0, repo: "r", branch: "main" };
  p.token = "old"; p.refresh = "r1";
  const calls = { refresh: 0 };
  globalThis.github = async ({ url, body, headers }) => {
    if (url.endsWith("/access_token")) {
      calls.refresh++;
      await new Promise((r) => setTimeout(r, 10));
      if (!refreshWorks || !body.includes("refresh_token=r1")) return { status: 200, json: { error: "bad_refresh_token" } };
      return { status: 200, json: { access_token: "new", refresh_token: "r2", expires_in: 28800 } };
    }
    return headers.Authorization === "Bearer new" ? { status: 200, json: { ok: 1 } } : { status: 401, json: {} };
  };
  return { p, calls };
}

{ // expired token: refresh once, retry, rotate refresh token
  const { p, calls } = setup();
  assert.equal((await p.gh("/user")).status, 200);
  assert.deepEqual([p.token, p.refresh, calls.refresh], ["new", "r2", 1]);
  assert.ok(p.s.expires > Date.now());
}
{ // two calls hit 401 together: only one refresh, both succeed
  const { p, calls } = setup();
  const rs = await Promise.all([p.gh("/a"), p.gh("/b")]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200]);
  assert.equal(calls.refresh, 1);
}
{ // refresh rejected: signed out, error says sign in again
  const { p } = setup(false);
  await assert.rejects(p.gh("/user"), /Sign in again/);
  assert.deepEqual([p.token, p.refresh, p.s.login], ["", "", ""]);
}
console.log("ok: refresh, single-flight, sign-out on failed refresh");

{ // vaults: picks the OWNER installation, pages through repositories, sorts
  const { p } = setup();
  p.token = "new";
  const pages = { 1: ["zeta", "alpha"], 2: ["mid"] };
  globalThis.github = async ({ url }) => {
    if (url.includes("/user/installations?")) return { status: 200, json: { installations: [
      { id: 9, account: { login: "someone-else" } }, { id: 7, account: { login: "isometriainternal" } }] } };
    const m = url.match(/installations\/(\d+)\/repositories.*page=(\d+)/);
    assert.equal(m[1], "7");
    return { status: 200, json: { total_count: 3, repositories: (pages[m[2]] ?? []).map((name) => ({ name })) } };
  };
  assert.deepEqual(await p.vaults(), ["alpha", "mid", "zeta"]);
}
console.log("ok: vaults");

{ // conflict picker: keep yours / GitHub's / both per block; an empty side and a block at the very end
  const t = "a\n<<<<<<< Yours\nx\n=======\ny\n>>>>>>> GitHub (last sync by z)\nb\n<<<<<<< Yours\n=======\ngone\n>>>>>>> GitHub (last sync by z)";
  assert.deepEqual(hunks(t).map((h) => [h.ours, h.theirs]), [["x\n", "y\n"], ["", "gone\n"]]);
  assert.equal(pick(t, ["ours", "theirs"]), "a\nx\nb\ngone\n");
  assert.equal(pick(t, ["both", "ours"]), "a\nx\ny\nb\n");
  assert.equal(pick(t, ["theirs", "both"]), "a\ny\nb\ngone\n");
  assert.equal(hunks("no conflict\n").length, 0);
  assert.deepEqual(parts(t).map((x) => (typeof x === "string" ? x : "#")), ["a\n", "#", "b\n", "#", ""]);
}
console.log("ok: conflict picker");

{ // 3-way merge of one note: both sides kept when apart, markers when on the same line, same edit is no conflict
  assert.deepEqual(merge3("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n", "z"), { text: "A\nb\nC\n", clean: true });
  assert.deepEqual(merge3("a\nb\n", "a\nX\n", "a\nX\n", "z"), { text: "a\nX\n", clean: true });
  const m = merge3("a\nb", "a\nmine", "a\ntheirs", "zoe");
  assert.equal(m.clean, false);
  assert.equal(m.text, "a\n<<<<<<< Yours\nmine\n=======\ntheirs\n>>>>>>> GitHub (last sync by zoe)\n");
  assert.deepEqual(hunks(m.text), [{ ours: "mine\n", theirs: "theirs\n", label: "GitHub (last sync by zoe)" }]);
  assert.equal(titleOf(["notes/pricing.md"]), "pricing");
  assert.equal(titleOf(["a.md", "b/c.md", "d.png"]), "a and 2 more");
}
console.log("ok: merge3, change titles");

{ // automatic Sync timing (vaults that need approval): every 5 min, 5 min back-off, never twice at once
  const m = 60_000, t = 10 * 60 * m;
  assert.equal(autoDue(t, t - 5 * m, 0, false), true, "5 min since the last Sync");
  assert.equal(autoDue(t, t - 4 * m, 0, false), false);
  assert.equal(autoDue(t, t - 6 * m, t - 4 * m, false), false, "failed 4 min ago");
  assert.equal(autoDue(t, t - 6 * m, t - 6 * m, false), true);
  assert.equal(autoDue(t, t - 6 * m, 0, true), false, "a job is running");
}
console.log("ok: automatic Sync timing");

{ // word-level merge: same line, different words merge; the same word changed both ways conflicts
  assert.deepEqual(merge3("the cat sat\n", "the dog sat\n", "the cat stood\n", "z"), { text: "the dog stood\n", clean: true });
  assert.equal(merge3("a b c\n", "a X c\n", "a Y c\n", "z").clean, false);
  // smallest edit: common start and end kept
  assert.deepEqual(smallestEdit("hello world", "hello there world"), { from: 6, to: 6, text: "there " });
  assert.deepEqual(smallestEdit("abc", "abc"), { from: 3, to: 3, text: "" });
  assert.deepEqual(smallestEdit("aXc", "aYYc"), { from: 1, to: 2, text: "YY" });
  assert.deepEqual(smallestEdit("aa", "a"), { from: 1, to: 2, text: "" });
  // applyText: incoming text goes in; typing since then is merged, not overwritten
  const doc = (t) => ({ t, read() { return this.t; }, write(now, next) { const e = smallestEdit(now, next); this.t = this.t.slice(0, e.from) + e.text + this.t.slice(e.to); } });
  const d1 = doc("one two\nthree\n");
  assert.equal(await applyText(d1, "one two\nthree\n", "one TWO\nthree\n"), true);
  assert.equal(d1.t, "one TWO\nthree\n");
  const d2 = doc("one two\nthree four\n"); // typed " four" after the round read "one two\nthree\n"
  assert.equal(await applyText(d2, "one two\nthree\n", "ONE two\nthree\n"), true);
  assert.equal(d2.t, "ONE two\nthree four\n");
  const d3 = doc("one mine\n");
  assert.equal(await applyText(d3, "one two\n", "one theirs\n"), false);
  assert.match(d3.t, /<<<<<<< Yours\none mine\n=======\none theirs\n>>>>>>>/);
  // live timing: 3 s after typing stops, at most 10 s apart while typing, every 10 s when idle
  assert.equal(due(10_000, 9_000, 0), true, "idle 10 s since the last round");
  assert.equal(due(5_000, 4_000, 3_000), false, "typing, paused 1 s");
  assert.equal(due(7_000, 4_000, 3_000), true, "typing paused 3 s");
  assert.equal(due(13_000, 12_500, 3_000), true, "typing for 10 s");
  assert.equal(due(8_000, 1_000, 3_000), false, "idle, 5 s since the last round");
  assert.equal(changeLink("Vault", "change/ann/1", "a b/c.md"), "obsidian://github-connect?repo=Vault&change=change%2Fann%2F1&file=a%20b%2Fc.md");
  assert.equal(ruleText({ required_approving_review_count: 2 }), "Needs 2 approvals");
  assert.equal(ruleText({ required_approving_review_count: 1, require_code_owner_review: true }), "Needs 1 approval from code owners");
}
console.log("ok: word merge, smallest edit, applyText, live timing, change link, rule text");


// ---- git sync, end to end: two devices against a local `git http-backend` ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ghc-"));
const sh = (cmd, cwd = tmp) => execSync(cmd, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const srv = path.join(tmp, "srv"), bare = path.join(srv, "IsometriaInternal", "vault1.git");
fs.mkdirSync(path.dirname(bare), { recursive: true });
sh(`git init -q --bare -b main ${bare} && git -C ${bare} config http.receivepack true`);
sh(`git init -q -b main seed && cd seed && git config user.email s@x && git config user.name seed && ` +
   `printf 'one\\ntwo\\nthree\\n' > n1.md && echo a > old.md && echo b > n2.md && mkdir -p sub && echo c > sub/deep.md && ` +
   `git add -A && git commit -qm c1 && echo b2 > n2.md && git commit -qam c2 && echo b3 > n2.md && git commit -qam c3 && ` +
   `git push -q ${bare} main`);

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const cgi = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: srv, GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method,
    CONTENT_TYPE: req.headers["content-type"] ?? "", REMOTE_USER: "tester" } });
  req.pipe(cgi.stdin);
  const chunks = [];
  cgi.stdout.on("data", (c) => chunks.push(c));
  cgi.on("close", () => {
    const out = Buffer.concat(chunks), i = out.indexOf("\r\n\r\n");
    const head = out.subarray(0, i).toString().split("\r\n");
    let status = 200;
    for (const line of head) {
      const [k, ...v] = line.split(": ");
      if (k.toLowerCase() === "status") status = parseInt(v.join(": "));
      else res.setHeader(k, v.join(": "));
    }
    res.statusCode = status;
    res.end(out.subarray(i + 4));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

function adapter(root) {
  fs.mkdirSync(root, { recursive: true });
  const P = (x) => path.join(root, x === "/" ? "" : x);
  return {
    exists: async (x) => fs.existsSync(P(x)),
    stat: async (x) => { try { const s = await fsp.stat(P(x)); return { type: s.isDirectory() ? "folder" : "file", ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size }; } catch { return null; } },
    list: async (x) => {
      const es = await fsp.readdir(P(x), { withFileTypes: true }), j = (n) => (x === "/" ? n : `${x}/${n}`);
      return { files: es.filter((e) => !e.isDirectory()).map((e) => j(e.name)), folders: es.filter((e) => e.isDirectory()).map((e) => j(e.name)) };
    },
    readBinary: async (x) => { const b = await fsp.readFile(P(x)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
    read: async (x) => fsp.readFile(P(x), "utf8"),
    write: async (x, d) => fsp.writeFile(P(x), d),
    writeBinary: async (x, d) => fsp.writeFile(P(x), Buffer.from(d)),
    mkdir: async (x) => fsp.mkdir(P(x)),
    rmdir: async (x, rec) => (rec ? fsp.rm(P(x), { recursive: true }) : fsp.rmdir(P(x))),
    remove: async (x) => fsp.unlink(P(x)),
  };
}
function device(name, login = name) {
  const root = path.join(tmp, name), secrets = new Map([["github-connect-token", "t"]]);
  const opened = [];
  const p = new GitHubConnect({ vault: { adapter: adapter(root) }, secretStorage: { getSecret: (k) => secrets.get(k) ?? null, setSecret: (k, v) => secrets.set(k, v) },
    workspace: { getActiveViewOfType: () => null, openLinkText: async (x) => opened.push(x), onLayoutReady: (f) => f() } });
  p.s = { login, id: 1, expires: 0, synced: {}, merging: {}, changes: {}, seen: {}, moves: {} };
  p.opened = opened;
  p.base = `http://127.0.0.1:${server.address().port}`;
  const file = (f) => path.join(root, "vault1", f);
  return { p, root, file, read: (f) => fs.readFileSync(file(f), "utf8"), write: (f, t) => fs.writeFileSync(file(f), t),
    sync: () => p.sync("vault1", () => {}) };
}
// Fake GitHub API: branch rules ("gov" is governed), pull requests over the local repos, GraphQL.
const bareOf = (repo) => path.join(srv, "IsometriaInternal", `${repo}.git`);
const prs = [], fail = { graphql: 0 }, governedRepos = new Set(["gov"]);
const ok = (json) => ({ status: 200, json });
globalThis.github = async ({ url, method = "GET", body }) => {
  const p = new URL(url).pathname, b = body ? JSON.parse(body) : {};
  let m;
  if ((m = p.match(/^\/repos\/IsometriaInternal\/([^/]+)\/rules\/branches\/main$/))) return ok(governedRepos.has(m[1]) ? [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }] : []);
  if (p === "/user") return ok({ login: "ivy", id: 9 });
  if (p === "/graphql") {
    if (fail.graphql && fail.graphql--) return { status: 502, json: { message: "Bad gateway" } };
    const pr = prs.find((x) => x.node_id === b.variables.id);
    if (b.query.includes("markPullRequestReadyForReview")) { pr.draft = false; return ok({ data: {} }); }
    if (b.query.includes("enablePullRequestAutoMerge")) { pr.auto = true; return ok({ data: {} }); }
    const nodes = prs.filter((x) => x.state === "open" && x.repo === b.variables.r).map((x) => ({
      id: x.node_id, number: x.number, title: x.title, url: `https://github.com/pr/${x.number}`, isDraft: x.draft,
      reviewDecision: null, mergeable: "MERGEABLE", headRefName: x.head, headRefOid: sh(`git -C ${bareOf(x.repo)} rev-parse ${x.head}`),
      files: { nodes: sh(`git -C ${bareOf(x.repo)} diff --name-only main...${x.head}`).split("\n").filter(Boolean).map((path) => ({ path })) },
      assignees: { nodes: x.assignees.map((login) => ({ login })) } }));
    return ok({ data: { repository: { pullRequests: { nodes } } } });
  }
  if ((m = p.match(/^\/repos\/IsometriaInternal\/([^/]+)\/pulls$/)) && method === "POST") {
    const x = { ...b, repo: m[1], number: prs.length + 1, node_id: `PR${prs.length + 1}`, state: "open", merged: false, assignees: [] };
    prs.push(x);
    return ok({ number: x.number, node_id: x.node_id, html_url: `https://github.com/pr/${x.number}` });
  }
  if ((m = p.match(/^\/repos\/IsometriaInternal\/([^/]+)\/pulls$/)) && method === "GET") {
    const head = decodeURIComponent(new URL(url).searchParams.get("head")).split(":")[1];
    return ok(prs.filter((x) => x.repo === m[1] && x.state === "open" && x.head === head)
      .map((x) => ({ number: x.number, assignees: x.assignees.map((login) => ({ login })) })));
  }
  if ((m = p.match(/^\/repos\/IsometriaInternal\/[^/]+\/issues\/(\d+)\/assignees$/))) {
    const x = prs[m[1] - 1];
    x.assignees = method === "POST" ? [...new Set([...x.assignees, ...b.assignees])] : x.assignees.filter((a) => !b.assignees.includes(a));
    return ok({ assignees: x.assignees.map((login) => ({ login })) });
  }
  if ((m = p.match(/^\/repos\/IsometriaInternal\/([^/]+)\/compare\/(\w+)\.\.\.(\w+)$/))) {
    const sha = sh(`git -C ${bareOf(m[1])} merge-base ${m[2]} ${m[3]}`);
    return ok({ merge_base_commit: { sha }, behind_by: +sh(`git -C ${bareOf(m[1])} rev-list --count ${sha}..${m[2]}`) });
  }
  if ((m = p.match(/^\/repos\/IsometriaInternal\/[^/]+\/pulls\/(\d+)$/))) {
    const x = prs[m[1] - 1];
    if (method === "PATCH") Object.assign(x, b);
    return ok({ merged: x.merged, state: x.state, auto_merge: null });
  }
  if ((m = p.match(/^\/repos\/IsometriaInternal\/([^/]+)\/git\/refs\/heads\/(.+)$/)) && method === "DELETE") {
    sh(`git -C ${bareOf(m[1])} branch -D ${m[2]}`);
    return { status: 204 };
  }
  return { status: 404, json: { message: `fake GitHub has no ${method} ${p}` } };
};

const A = device("alice"), B = device("bob"), log = () => sh(`git -C ${bare} log --format=%an:%s main`).split("\n");

try {
  // first Pull: shallow clone into vault1/
  const steps = [];
  assert.equal(await A.p.sync("vault1", (t, f) => steps.push([t, f])), "pulled");
  assert.equal(steps[0][0], "Downloading", "bar starts before the download");
  assert.ok(steps.some(([, f]) => f > 0 && f <= 1), "some step reports a percentage");
  assert.ok(steps.every(([, f]) => f === undefined || (f >= 0 && f <= 1)));
  assert.equal(A.read("n2.md"), "b3\n");
  assert.equal(A.read("sub/deep.md"), "c\n");
  assert.ok(fs.existsSync(path.join(A.root, "vault1/.git/shallow")), "clone is shallow");
  assert.equal(sh("git rev-list --count HEAD", path.join(A.root, "vault1")), "1", "only the latest commit downloaded");
  assert.equal(await B.sync(), "pulled");

  // background run(): progress reaches listeners, the job clears itself, errors are kept per vault
  const seen = [];
  const finished = new Promise((r) => A.p.listeners.add((structural) => {
    seen.push([...A.p.jobs.keys()].join());
    if (structural && !A.p.jobs.size) r();
  }));
  A.p.run("vault1");
  A.p.run("vault1"); // second click while running is ignored
  assert.equal(A.p.jobs.size, 1);
  await finished;
  assert.ok(seen.includes("vault1") && !A.p.jobs.size && !A.p.errors.vault1);
  A.p.listeners.clear();

  // Alice edits, adds and deletes, then syncs
  A.write("n1.md", "ONE\ntwo\nthree\n"); A.write("new.md", "hi\n"); fs.unlinkSync(A.file("old.md"));
  assert.equal(await A.sync(), "3 changes sent");
  assert.equal(log()[0], "alice:Obsidian: 3 files by alice");

  // Bob edits another note: his sync merges Alice's changes in and pushes both
  B.write("n2.md", "bob\n");
  assert.equal(await B.sync(), "1 change sent");
  assert.equal(B.read("new.md"), "hi\n");
  assert.ok(!fs.existsSync(B.file("old.md")), "Alice's delete reached Bob");
  assert.equal(B.read("n1.md"), "ONE\ntwo\nthree\n");
  assert.equal(await A.sync(), "up to date");
  assert.equal(A.read("n2.md"), "bob\n", "Bob's edit reached Alice");

  // both edit the same line: Bob gets conflict markers, must fix before Sync goes through
  A.write("n1.md", "ONE\ntwo\nalice\n"); await A.sync();
  B.write("n1.md", "ONE\ntwo\nbob\n");
  await assert.rejects(B.sync(), /edited here and on GitHub: n1.md/);
  assert.equal(B.read("n1.md"), "ONE\ntwo\n<<<<<<< Yours\nbob\n=======\nalice\n>>>>>>> GitHub (last sync by alice)\n");
  assert.deepEqual(hunks(B.read("n1.md")), [{ ours: "bob\n", theirs: "alice\n", label: "GitHub (last sync by alice)" }]);
  await assert.rejects(B.sync(), /still has conflict markers: n1.md/);
  B.write("n1.md", "ONE\ntwo\nalice and bob\n");
  assert.equal(await B.sync(), "1 change sent");
  await A.sync();
  assert.equal(A.read("n1.md"), "ONE\ntwo\nalice and bob\n");
  assert.equal(sh(`git -C ${bare} cat-file -p main`).split("\n").filter((l) => l.startsWith("parent")).length, 2, "merge commit has two parents");

  // a folder that already exists without git (0.4.0 pull) is linked in place, keeping local edits
  const ad = path.join(srv, "IsometriaInternal", "adopt.git");
  sh(`git init -q --bare -b main ${ad} && git -C ${ad} config http.receivepack true`);
  sh(`rm -rf s2 && git init -q -b main s2 && cd s2 && git config user.email s@x && git config user.name seed && ` +
     `echo a > a.md && echo b > b.md && echo same > same.md && echo '*.tmp' > .gitignore && git add -A && git commit -qm c1 && git push -q ${ad} main`);
  const E = device("erin"), hash = (t) => sh(`git hash-object --stdin <<'X'\n${t}X`);
  fs.mkdirSync(path.join(E.root, "adopt"));
  const ef = (f) => path.join(E.root, "adopt", f);
  fs.writeFileSync(ef("a.md"), "a edited\n");   // edited after the 0.4.0 pull
  fs.writeFileSync(ef("b.md"), "b\n");          // untouched
  fs.writeFileSync(ef("same.md"), "same\n");    // untouched, unchanged on GitHub
  fs.writeFileSync(ef("new.md"), "new\n");      // created after the pull
  E.p.s.base = { "adopt/a.md": hash("a\n"), "adopt/b.md": hash("b\n"), "adopt/same.md": hash("same\n") };
  sh(`cd s2 && echo b2 > b.md && git commit -qam c2 && git push -q ${ad} main`); // someone changes b.md on GitHub
  assert.match(await E.p.sync("adopt", () => {}), /linked; 1 note edited here/);
  assert.equal(fs.readFileSync(ef("a.md"), "utf8"), "a edited\n", "local edit kept");
  assert.equal(fs.readFileSync(ef("b.md"), "utf8"), "b2\n", "untouched note updated");
  assert.equal(fs.readFileSync(ef(".gitignore"), "utf8"), "*.tmp\n", "skipped dot file restored");
  assert.equal(fs.readFileSync(ef("new.md"), "utf8"), "new\n");
  assert.equal(await E.p.sync("adopt", () => {}), "2 changes sent");
  assert.equal(sh(`git -C ${ad} show main:a.md`), "a edited");
  assert.equal(sh(`git -C ${ad} show main:new.md`), "new");
  assert.equal(sh(`git -C ${ad} show main:b.md`), "b2", "GitHub's change not reverted");
  assert.equal(sh(`git -C ${ad} rev-list --count main`), "3");

  // interrupted Pull, case 1: only an empty .git on "master" was written (the iPhone report)
  const F = device("frank");
  fs.mkdirSync(path.join(F.root, "vault1"));
  sh(`git init -q -b master ${path.join(F.root, "vault1")}`);
  assert.equal(await F.sync(), "linked");
  assert.equal(F.read("n1.md"), "ONE\ntwo\nalice and bob\n");
  assert.equal(await F.sync(), "up to date");

  // case 2: clone got refs and half the files, app was killed before it finished (synced never set)
  const G = device("gina");
  await G.sync();
  fs.unlinkSync(G.file("n2.md"));                       // never written
  fs.writeFileSync(G.file("n1.md"), "older copy\n");    // our own stale copy
  fs.writeFileSync(G.file("mine.md"), "made by gina\n"); // a note she added meanwhile
  delete G.p.s.synced.vault1;
  const before = sh(`git -C ${bare} rev-parse main`);
  assert.equal(await G.sync(), "linked");
  assert.equal(G.read("n2.md"), "bob\n", "missing file restored, not deleted on GitHub");
  assert.equal(G.read("n1.md"), "ONE\ntwo\nalice and bob\n", "stale copy replaced");
  assert.equal(G.read("mine.md"), "made by gina\n", "her note kept");
  assert.equal(sh(`git -C ${bare} rev-parse main`), before, "nothing pushed while linking");
  assert.equal(await G.sync(), "1 change sent");
  assert.equal(sh(`git -C ${bare} show main:n2.md`), "bob");

  console.log("ok: shallow pull, sync both ways, deletes, conflict + resolve, link existing folder, unfinished pull");

  // empty repo (no commits yet): Pull works, first Sync creates the first commit
  sh(`git init -q --bare -b main ${path.join(srv, "IsometriaInternal", "empty.git")} && git -C ${path.join(srv, "IsometriaInternal", "empty.git")} config http.receivepack true`);
  const D = device("dave");
  assert.equal(await D.p.sync("empty", () => {}), "pulled");
  assert.match(await D.p.sync("empty", () => {}), /empty/);
  fs.writeFileSync(path.join(D.root, "empty", "first.md"), "first\n");
  assert.equal(await D.p.sync("empty", () => {}), "1 change sent");
  assert.equal(sh(`git -C ${path.join(srv, "IsometriaInternal", "empty.git")} show main:first.md`), "first");
  console.log("ok: empty repo");

  // pulled while empty, then the repo was filled elsewhere (a copy pushed to it): Sync brings it in
  const late = path.join(srv, "IsometriaInternal", "late.git");
  sh(`git init -q --bare -b main ${late} && git -C ${late} config http.receivepack true`);
  const H = device("hana");
  assert.equal(await H.p.sync("late", () => {}), "pulled");
  fs.writeFileSync(path.join(H.root, "late", "mine.md"), "hana\n");   // a note made meanwhile
  sh(`rm -rf s3 && git init -q -b main s3 && cd s3 && git config user.email s@x && git config user.name seed && ` +
     `mkdir -p notes && echo brain > notes/a.md && git add -A && git commit -qm c1 && git push -q ${late} main`);
  assert.match(await H.p.sync("late", () => {}), /^linked/);
  assert.equal(fs.readFileSync(path.join(H.root, "late", "notes/a.md"), "utf8"), "brain\n");
  assert.equal(fs.readFileSync(path.join(H.root, "late", "mine.md"), "utf8"), "hana\n", "her note kept");
  assert.equal(await H.p.sync("late", () => {}), "1 change sent");
  assert.equal(sh(`git -C ${late} show main:mine.md`), "hana");
  assert.equal(sh(`git -C ${late} show main:notes/a.md`), "brain");
  console.log("ok: empty repo filled later");

  // AGENTS.md + CLAUDE.md at the vault root: created once, never overwritten
  const C = device("cleo"), am = path.join(C.root, "AGENTS.md"), cm = path.join(C.root, "CLAUDE.md");
  await C.p.claudeMd();
  assert.equal(fs.readFileSync(am, "utf8"), "@VaultGlobals/AGENTS.md\n");
  assert.equal(fs.readFileSync(cm, "utf8"), "@AGENTS.md\n");
  fs.writeFileSync(am, "mine\n"); fs.rmSync(cm);
  await C.p.claudeMd();
  assert.equal(fs.readFileSync(am, "utf8"), "mine\n", "existing AGENTS.md kept");
  assert.equal(fs.readFileSync(cm, "utf8"), "@AGENTS.md\n", "missing CLAUDE.md recreated");
  console.log("ok: AGENTS.md + CLAUDE.md");

  // Shareable link: no vault= (names differ per person), path encoded
  assert.equal(vaultlessUrl("Vault/competitors/hue & co.md"), "obsidian://open?file=Vault%2Fcompetitors%2Fhue%20%26%20co.md");
  // Obsidian's own URL (app.getObsidianUrl, 1.15.1) minus the vault
  assert.equal(dropVault("obsidian://open?vault=Isometria%20Vault&file=Vault%2Fhue"), "obsidian://open?file=Vault%2Fhue");
  assert.equal(dropVault("obsidian://open?file=a&vault=x"), "obsidian://open?file=a");
  assert.equal(dropVault("obsidian://open?file=a"), "obsidian://open?file=a");
  console.log("ok: vault-less link");

  // ---- governed vault: edits are tracked on a local draft branch as you work; nothing leaves before Publish ----
  const gov = bareOf("gov"), gsh = (cmd) => sh(`cd sg && ${cmd}`), main = () => sh(`git -C ${gov} rev-parse main`);
  const onServer = (repo, b) => !!sh(`git -C ${bareOf(repo)} branch --list ${b}`);
  const until = async (f, ms = 5000) => { const end = Date.now() + ms; while (!(await f())) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };
  sh(`git init -q --bare -b main ${gov} && git -C ${gov} config http.receivepack true`);
  sh(`rm -rf sg && git init -q -b main sg && cd sg && git config user.email s@x && git config user.name bot && ` +
     `printf 'one\\ntwo\\nthree\\n' > n1.md && echo a > old.md && echo b > n2.md && mkdir -p sub && echo c > sub/deep.md && ` +
     `printf 'echo hi\\n' > run.sh && chmod +x run.sh && git add -A && git commit -qm c1 && git remote add origin ${gov} && git push -q origin main`);
  const devG = (name, login) => {
    const d = device(name, login), f = (x) => path.join(d.root, "gov", x);
    d.p.trackDelay = 5;
    return { ...d, f, read: (x) => fs.readFileSync(f(x), "utf8"), write: (x, t) => fs.writeFileSync(f(x), t), sync: () => d.p.sync("gov", () => {}),
      mine: () => d.p.s.changes.gov ?? [], here: (b, x) => sh(`git -C ${path.join(d.root, "gov")} show ${b}:${x}`) };
  };
  const ann = devG("ann"), ben = devG("ben"), phone = devG("ann-phone", "ann");
  assert.equal(await ann.sync(), "pulled");
  assert.equal(await ben.sync(), "pulled");
  assert.equal(await ann.sync(), "up to date");

  // Ann edits, adds (in a new folder), deletes: the file events commit it all to her local draft, no Sync, no button
  const m0 = main();
  fs.mkdirSync(ann.f("deep/er"), { recursive: true }); ann.write("deep/er/x.md", "x\n");
  ann.write("n1.md", "ONE\ntwo\nthree\n"); ann.write("new.md", "hi\n"); fs.unlinkSync(ann.f("old.md")); ann.write("run.sh", "echo ann\n");
  for (const x of ["deep/er/x.md", "n1.md", "new.md", "old.md", "run.sh", "deep/er"]) ann.p.touched(`gov/${x}`);
  ann.p.touched("gov/.git/index"); ann.p.touched("elsewhere.md"); // git's own files and notes in no vault: ignored
  await until(() => ann.mine()[0]?.files.length === 5 && !ann.p.tracking.gov);
  const [c1] = ann.mine();
  assert.match(c1.branch, /^change\/ann\/\d{12}-\w+$/);
  assert.deepEqual([c1.files, c1.pushed, c1.pr], [["deep/er/x.md", "n1.md", "new.md", "old.md", "run.sh"], undefined, undefined]);
  assert.equal(ann.here(c1.branch, "n1.md"), "ONE\ntwo\nthree");
  assert.throws(() => ann.here(c1.branch, "old.md"), "deletion is in the draft");
  assert.match(sh(`git -C ${path.join(ann.root, "gov")} ls-tree ${c1.branch} run.sh`), /^100755 /, "executable bit kept");
  assert.deepEqual([main(), onServer("gov", c1.branch), prs.length], [m0, false, 0], "nothing reached GitHub");
  assert.equal(await ann.sync(), "up to date", "AutoSync gets main; her draft stays here");
  assert.deepEqual([onServer("gov", c1.branch), prs.length], [false, 0]);

  // offline: GitHub can't be reached, an edit is tracked all the same
  ann.write("sub/off.md", "offline\n");
  globalThis.beforeGit = () => { throw new Error("offline"); };
  await assert.rejects(ann.sync(), /offline/);
  assert.equal(await ann.p.track("gov"), 1);
  globalThis.beforeGit = undefined;
  assert.equal(ann.here(c1.branch, "sub/off.md"), "offline");

  // Ben publishes his edit: the push goes, the pull request fails (the app lacks the permission); publishing again
  // opens it, ready for review (not a draft), with auto-merge on. His folder still shows his version.
  ben.write("n2.md", "ben\n");
  assert.equal(await ben.p.track("gov"), 1);
  const bc = ben.mine()[0], post = globalThis.github;
  globalThis.github = async (o) => o.method === "POST" && o.url.endsWith("/pulls")
    ? { status: 403, json: { message: "Resource not accessible by integration" } } : post(o);
  await assert.rejects(ben.p.publish("gov", bc, "Ben's note", ""), /needs the Pull requests permission/);
  globalThis.github = post;
  assert.equal(sh(`git -C ${gov} show ${bc.branch}:n2.md`), "ben", "the branch went out first");
  assert.equal(prs.length, 0, "no draft pull request made for a change of his own on the way");
  assert.match(await ben.p.publish("gov", bc, "Ben's note", ""), /sent for approval/);
  assert.deepEqual([prs[0].head, !!prs[0].draft, prs[0].auto, bc.state], [bc.branch, false, true, "In review"]);
  await ann.sync();
  assert.equal(ann.read("n2.md"), "b\n", "not in main yet");

  // a bot pushes to main: notes no change holds update; her draft follows main (a merge, still only here)
  gsh(`printf 'one\\ntwo\\n3\\n' > n1.md && echo c2 > sub/deep.md && git commit -qam bot && git push -q origin main`);
  assert.equal(await ann.sync(), "up to date");
  assert.equal(ann.read("sub/deep.md"), "c2\n");
  assert.equal(ann.read("n1.md"), "ONE\ntwo\n3\n");
  assert.equal(ann.here(c1.branch, "n1.md"), "ONE\ntwo\n3");
  assert.equal(sh(`git -C ${path.join(ann.root, "gov")} log -1 --format=%p ${c1.branch}`).split(" ").length, 2, "draft brought up to date with main by a merge");
  assert.equal(onServer("gov", c1.branch), false);

  // an interrupted Sync (GitHub down after the download) must not take main's newer notes for edits here
  gsh(`echo c3 > sub/deep.md && git commit -qam bot2 && git push -q origin main`);
  fail.graphql = 1;
  await assert.rejects(ann.sync(), /Bad gateway/);
  assert.equal(await ann.p.track("gov"), 0, "tracking takes nothing of main's for an edit");
  assert.match(await ann.sync(), /^up to date$/);
  assert.equal(ann.read("sub/deep.md"), "c3\n");
  assert.equal(ann.mine().length, 1, "no change proposing main's own update");

  // Ann publishes: her branch goes to GitHub with a ready pull request and auto-merge
  assert.match(await ann.p.publish("gov", c1, "Ann's edits", "why not"), /sent for approval/);
  const ap = prs.find((x) => x.head === c1.branch);
  assert.deepEqual([!!ap.draft, ap.auto, ap.title, ap.body, c1.pushed], [false, true, "Ann's edits", "why not\n\nProposed in Obsidian by ann.", c1.tip]);
  assert.equal(sh(`git -C ${gov} diff --name-only main...${c1.branch}`), "deep/er/x.md\nn1.md\nnew.md\nold.md\nrun.sh\nsub/off.md", "the PR shows only her notes");

  // her phone finds the published change and shows its notes
  assert.equal(await phone.sync(), "pulled");
  assert.equal(await phone.sync(), "up to date");
  assert.equal(phone.read("n1.md"), "ONE\ntwo\n3\n");
  assert.ok(!fs.existsSync(phone.f("old.md")));
  assert.equal(phone.read("deep/er/x.md"), "x\n", "new folders made one level at a time");
  assert.equal(phone.mine()[0].branch, c1.branch);
  assert.equal(phone.mine()[0].base, sh(`git -C ${gov} merge-base main ${c1.branch}`), "base found in the shallow copy");

  // an edit to a published note is committed here, and goes out with Publish update
  ann.write("new.md", "hi desk\n");
  assert.equal(await ann.p.track("gov"), 1);
  assert.notEqual(c1.tip, c1.pushed);
  assert.equal(sh(`git -C ${gov} show ${c1.branch}:new.md`), "hi", "not sent by itself");
  assert.match(await ann.p.publishUpdate("gov", c1), /updated on GitHub/);
  assert.equal(sh(`git -C ${gov} show ${c1.branch}:new.md`), "hi desk");
  const deskTip = c1.tip;

  // the phone edited the same line meanwhile: its Publish update merges first, conflict view, then the fix goes on top
  phone.write("new.md", "hi phone\n");
  assert.equal(await phone.p.track("gov"), 1);
  await assert.rejects(phone.p.publishUpdate("gov", phone.mine()[0]), /edited here and on GitHub: new.md/);
  assert.match(phone.read("new.md"), /<<<<<<< Yours\nhi phone\n=======\nhi desk\n>>>>>>> GitHub/);
  assert.equal(await phone.p.track("gov"), 0, "no conflict markers get committed");
  await assert.rejects(phone.p.publishUpdate("gov", phone.mine()[0]), /still has conflict markers/);
  phone.write("new.md", "hi both\n");
  assert.match(await phone.p.publishUpdate("gov", phone.mine()[0]), /updated on GitHub/);
  assert.equal(sh(`git -C ${gov} show ${c1.branch}:new.md`), "hi both");
  assert.equal(sh(`git -C ${gov} log -1 --format=%P ${c1.branch}`), deskTip, "on top of the desktop's commit");

  // a later unrelated edit starts a new draft here (the published change takes only its own notes)
  ann.write("sub/deep.md", "ann deep\n");
  assert.equal(await ann.p.track("gov"), 1);
  assert.deepEqual(ann.mine().map((c) => [c.state, c.files]), [["In review", c1.files], [undefined, ["sub/deep.md"]]]);

  // approved and merged (squash) on GitHub: her folder shows main, the change is gone
  gsh(`git fetch -q origin ${c1.branch} && git merge -q --squash FETCH_HEAD && git commit -qm "Ann's edits (#2)" && git push -q origin main`);
  Object.assign(ap, { state: "closed", merged: true });
  assert.match(await ann.sync(), /"Ann's edits" is in main/);
  assert.deepEqual(ann.mine().map((c) => c.files), [["sub/deep.md"]]);
  assert.equal(sh(`git -C ${gov} show main:new.md`), "hi both");
  assert.equal(ann.read("new.md"), "hi both\n");

  // discard: the note goes back to main's version; the draft, now empty and never sent, is gone
  await ann.p.discard("gov", "sub/deep.md");
  assert.equal(ann.read("sub/deep.md"), "c3\n");
  assert.equal(ann.mine().length, 0);
  assert.equal(await ben.sync(), "up to date");
  assert.equal(ben.read("new.md"), "hi both\n", "main reached Ben");
  assert.equal(ben.read("n2.md"), "ben\n", "his own change still shows");
  console.log("ok: governed vault: tracked here as you work (file events, offline), publish, publish update, main into drafts, interrupted sync, second device, conflict, merge, discard");

  // a device that has a token but lost its login (seen on an iPad): the login comes from GitHub, and a draft
  // named before that ("change//…", which git refuses) is renamed, so tracking works
  const ivy = devG("ivy", "");
  assert.equal(await ivy.sync(), "pulled");
  assert.equal(ivy.p.s.login, "ivy", "asked GitHub");
  await ivy.sync();
  ivy.p.s.login = "";
  ivy.p.s.changes.gov = [{ branch: "change//202612070759-sgj9", tip: "", base: ivy.p.s.seen.gov, files: [] }];
  ivy.write("ivy.md", "ivy\n"); ivy.p.touched("gov/ivy.md");
  assert.equal(await ivy.p.track("gov"), 1);
  assert.deepEqual(ivy.mine().map((c) => [c.branch, c.files]), [["change/ivy/202612070759-sgj9", ["ivy.md"]]]);
  assert.equal(ivy.here("change/ivy/202612070759-sgj9", "ivy.md"), "ivy");
  console.log("ok: login missing on a device: read from GitHub, broken draft name repaired");

  // the 30-second check: nothing moved, nothing runs; main moved on GitHub (an approved change merged), the round runs now
  await new Promise((r) => { const t = setInterval(() => { if (!ivy.p.jobs.size) { clearInterval(t); r(); } }, 50); });
  assert.equal(await ivy.p.probe("gov"), false);
  gsh(`git fetch -q origin main && git reset -q --hard FETCH_HEAD && echo merged > merged.md && git add merged.md && git commit -qm "approved change (#99)" && git push -q origin main`);
  assert.equal(await ivy.p.probe("gov"), true);
  await new Promise((r) => { const t = setInterval(() => { if (!ivy.p.jobs.size) { clearInterval(t); r(); } }, 50); });
  assert.equal(ivy.read("merged.md"), "merged\n", "main came in without a Sync press");
  assert.equal(await ivy.p.probe("gov"), false);
  console.log("ok: 30-second check: main moved on GitHub, round runs at once");

  // a conflict waiting to be fixed: one conflict window per vault, however often rounds find it; none sync meanwhile
  globalThis.modals = [];
  ivy.p.s.merging.gov = { theirs: "", files: ["ivy.md"] };
  ivy.p.resolve("gov"); ivy.p.resolve("gov"); ivy.p.resolve("gov");
  assert.equal(modals.length, 1, "no window on top of another");
  globalThis.document ??= { hidden: false };
  ivy.p.probed.gov = 0; ivy.p.s.synced.gov = 0; ivy.p.autoTick();
  assert.equal(ivy.p.jobs.size, 0, "no automatic round while the conflict waits");
  modals[0].close();
  ivy.p.resolve("gov");
  assert.equal(modals.length, 2, "after closing it, Resolve opens it again");
  modals[1].close(); delete ivy.p.s.merging.gov;
  console.log("ok: a waiting conflict: one window, no rounds until it is fixed");

  // ---- several notes per publish, sharing a change, near-live ----
  const team = bareOf("team");
  sh(`git init -q --bare -b main ${team} && git -C ${team} config http.receivepack true && cd sg && git push -q ${team} main`);
  governedRepos.add("team");
  const devT = (name, login) => {
    const d = device(name, login), f = (x) => path.join(d.root, "team", x);
    return { ...d, f, read: (x) => fs.readFileSync(f(x), "utf8"), write: (x, t) => fs.writeFileSync(f(x), t),
      sync: () => d.p.sync("team", () => {}), list: () => d.p.s.changes.team ?? [], of: (x) => (d.p.s.changes.team ?? []).find((c) => c.files.includes(x)),
      here: (c, x) => sh(`git -C ${path.join(d.root, "team")} show ${c.branch}:${x}`) };
  };
  const tmain = (f) => sh(`git -C ${team} show main:${f}`), at = (c, f) => sh(`git -C ${team} show ${c.branch}:${f}`);
  const A2 = devT("ann-t", "ann"), B2 = devT("ben-t", "ben"), B3 = devT("ben-t2", "ben");
  await A2.sync(); await A2.sync();

  // move one note of a draft to a new change: the draft gives it back (main's version), the new change has it
  A2.write("n1.md", "ann one\n"); A2.write("n2.md", "ann two\n");
  await A2.p.track("team");
  const d1 = A2.of("n1.md");
  assert.deepEqual(d1.files, ["n1.md", "n2.md"]);
  A2.p.move("team", ["n2.md"]);
  assert.match(await A2.sync(), /1 note moved to a new change/);
  const d2 = A2.of("n2.md");
  assert.notEqual(d2.branch, d1.branch);
  assert.deepEqual([d1.files, d2.files], [["n1.md"], ["n2.md"]]);
  assert.equal(A2.here(d1, "n2.md"), tmain("n2.md"), "left the old change");
  assert.equal(A2.here(d2, "n2.md"), "ann two");
  assert.equal(A2.read("n2.md"), "ann two\n", "the note here is untouched");
  assert.deepEqual([onServer("team", d1.branch), onServer("team", d2.branch), prs.some((x) => x.head === d2.branch)], [false, false, false], "drafts stay here");
  A2.write("sub/deep.md", "ann deep\n"); // a later edit goes to her first draft
  await A2.p.track("team");
  assert.equal(A2.of("sub/deep.md"), d1);

  // publish with a note unticked: it moves to a new draft first; the window shows the approval rule
  assert.equal(await A2.p.approvalRule("team"), "Needs 1 approval from code owners");
  await A2.p.publish("team", d1, "Ann's batch", "", ["sub/deep.md"]);
  const p1 = prs.find((x) => x.head === d1.branch);
  assert.deepEqual([!!p1.draft, d1.files], [false, ["n1.md"]]);
  assert.equal(at(d1, "sub/deep.md"), tmain("sub/deep.md"));
  const d3 = A2.of("sub/deep.md");
  assert.deepEqual([A2.here(d3, "sub/deep.md"), d3.state, onServer("team", d3.branch)], ["ann deep", undefined, false]);

  // collaborate on an unchanged note: its own change, pushed at once with a draft pull request, and a link to it
  const link = A2.p.collaborate("team", "new.md"), q = Object.fromEntries(new URL(link).searchParams);
  assert.match(q.change, /^change\/ann\//);
  assert.equal(link, changeLink("team", q.change, "new.md"));
  await A2.sync();
  const shared = A2.of("new.md");
  assert.deepEqual([shared.branch, shared.hold, shared.files], [q.change, ["new.md"], ["new.md"]]);
  assert.equal(sh(`git -C ${team} rev-parse ${q.change}^{tree}`), sh(`git -C ${team} rev-parse main^{tree}`), "on GitHub, no edit yet");
  const sp = prs.find((x) => x.head === q.change);
  assert.ok(sp && sp.draft);

  // Ben opens the link: bad links and vaults he can't reach are refused; then he joins and gets the note
  B2.p.names = ["team"];
  await assert.rejects(B2.p.join({ repo: "team", change: "main", file: "x.md" }), /not a change link/);
  await assert.rejects(B2.p.join({ repo: "team", change: q.change, file: "../x.md" }), /not a change link/);
  await assert.rejects(B2.p.join({ repo: "secret", change: q.change }), /You don't have access to secret/);
  // an automatic round is running when the link arrives (it brought Obsidian forward): join waits for it
  B2.p.run("team", true);
  assert.equal(B2.p.jobs.size, 1);
  const joined = await B2.p.join(q);
  assert.deepEqual(sp.assignees, ["ben"]);
  assert.deepEqual(B2.p.opened, ["team/new.md"]);
  assert.deepEqual([joined.branch, joined.people], [q.change, ["ben"]]);
  // he adds a commit on top of the shared change (it goes out by itself); his other edit is a draft of his own, here
  B2.write("new.md", "alpha beta\ngamma delta\n"); B2.write("n1.md", "ben one\n");
  assert.equal(await B2.p.track("team"), 2);
  assert.equal(B2.here(joined, "new.md"), "alpha beta\ngamma delta");
  assert.match(await B2.sync(), /1 shared change sent/);
  assert.equal(at(joined, "new.md"), "alpha beta\ngamma delta");
  assert.equal(sh(`git -C ${team} log -1 --format=%P ${q.change}`), shared.tip, "on top of Ann's commit");
  assert.match(B2.of("n1.md").branch, /^change\/ben\//);
  // one note, one change: a note in Ben's own draft and in the change he joined leaves his draft
  const bd = B2.of("n1.md");
  bd.files.push("new.md");
  await B2.p.track("team");
  assert.deepEqual(bd.files, ["n1.md"], "new.md left his own draft");
  const show = (ref) => { try { return sh(`git -C ${path.join(B2.root, "team")} show ${ref}:new.md`); } catch { return null; } };
  assert.equal(show(bd.branch), show(bd.base), "his draft's branch has the note as at its base, so it changes nothing there");
  assert.equal(onServer("team", B2.of("n1.md").branch), false);
  await A2.sync();
  assert.equal(A2.read("new.md"), "alpha beta\ngamma delta\n", "Ann gets it");
  assert.deepEqual(shared.people, ["ben"]);
  // the change he joined follows him to his phone; his draft does not
  B3.p.names = ["team"];
  await B3.sync(); await B3.sync();
  assert.equal(B3.of("new.md").branch, q.change);
  assert.equal(B3.read("new.md"), "alpha beta\ngamma delta\n");
  assert.equal(B3.of("n1.md"), undefined);

  // near-live: Ben's word comes into Ann's open editor next to what she is typing
  B2.write("new.md", "alpha BETA\ngamma delta\n");
  assert.equal(await B2.p.track("team"), 1, "tracked here first; near-live sends it");
  assert.equal(await B2.p.liveSync("team", joined), "ok");
  const editor = { t: "alpha beta\ngamma DELTA\n", read() { return this.t; }, write(now, next) { const e = smallestEdit(now, next); this.t = this.t.slice(0, e.from) + e.text + this.t.slice(e.to); } };
  assert.equal(await A2.p.liveSync("team", shared, "new.md", editor), "ok");
  assert.equal(editor.t, "alpha BETA\ngamma DELTA\n");
  assert.equal(at(shared, "new.md"), "alpha BETA\ngamma DELTA");
  // same line, different words: both kept
  B2.write("new.md", "alpha BETA\nGAMMA DELTA\n");
  assert.equal(await B2.p.liveSync("team", joined), "ok");
  assert.equal(B2.read("new.md"), "alpha BETA\nGAMMA DELTA\n");
  editor.t = "alpha BETA\ngamma DELTA done\n";
  assert.equal(await A2.p.liveSync("team", shared, "new.md", editor), "ok");
  assert.equal(editor.t, "alpha BETA\nGAMMA DELTA done\n");
  // someone pushes between Ann's download and her push: refused, downloaded again, retried
  let raced = 0;
  globalThis.beforeGit = async (o) => {
    if (!o.url.includes("service=git-receive-pack") || raced++) return;
    sh(`rm -rf race && git clone -q -b ${q.change} ${team} race && cd race && git config user.email r@x && git config user.name cleo && ` +
       `printf 'zero\\nalpha BETA\\nGAMMA DELTA done\\n' > new.md && git commit -qam race && git push -q origin ${q.change}`);
  };
  editor.t = "alpha BETA\nGAMMA DELTA done!\n";
  assert.equal(await A2.p.liveSync("team", shared, "new.md", editor), "ok");
  globalThis.beforeGit = undefined;
  assert.equal(raced, 2, "refused once, pushed on the second try");
  assert.equal(editor.t, "zero\nalpha BETA\nGAMMA DELTA done!\n");
  assert.equal(at(shared, "new.md"), "zero\nalpha BETA\nGAMMA DELTA done!");
  // the same word both ways: conflict markers and the conflict view
  await B2.sync();
  B2.write("new.md", "zero\nalpha BETA\nGAMMA DELTA ben\n");
  assert.equal(await B2.p.liveSync("team", joined), "ok");
  editor.t = "zero\nalpha BETA\nGAMMA DELTA ann\n";
  assert.equal(await A2.p.liveSync("team", shared, "new.md", editor), "conflict");
  assert.match(editor.t, /<<<<<<< Yours\nGAMMA DELTA ann\n=======\nGAMMA DELTA ben\n>>>>>>>/);
  assert.deepEqual(A2.p.s.merging.team.files, ["new.md"]);
  assert.equal(await A2.p.liveSync("team", shared, "new.md", editor), "conflict", "paused until fixed");
  editor.t = "zero\nalpha BETA\nGAMMA DELTA ann+ben\n";
  fs.writeFileSync(A2.f("new.md"), editor.t);
  delete A2.p.s.merging.team;
  assert.equal(await A2.p.liveSync("team", shared, "new.md", editor), "ok");
  assert.equal(at(shared, "new.md"), "zero\nalpha BETA\nGAMMA DELTA ann+ben");

  // Ben leaves: unassigned, the change is gone from his devices, the note shows main's version
  await B2.p.leave("team", joined);
  assert.deepEqual(sp.assignees, []);
  assert.equal(B2.of("new.md"), undefined);
  assert.equal(B2.read("new.md"), tmain("new.md") + "\n");
  await B2.sync();
  assert.equal(B2.of("new.md"), undefined, "not picked up again");
  // what a change does, for its row
  assert.equal(summary([["a", "Edited"], ["b", "Deleted"], ["c", "Edited"]]), "2 edited, 1 deleted");
  assert.equal(summary([["a", "Unchanged"]]), "1 shared, no edit yet");
  // a shared note made and then deleted is no change at all: tracking drops it, and the round closes its pull request
  A2.write("tmp.md", "tmp\n"); await A2.p.track("team");
  A2.p.collaborate("team", "tmp.md"); await A2.sync();
  const tc = A2.of("tmp.md"), tpr = prs.find((x) => x.head === tc.branch);
  assert.ok(tpr && onServer("team", tc.branch), "shared: on GitHub with a draft pull request");
  fs.unlinkSync(A2.f("tmp.md")); await A2.p.track("team");
  await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => { const t = setInterval(() => { if (!A2.p.jobs.size) { clearInterval(t); r(); } }, 50); });
  assert.equal(tpr.state, "closed", "its pull request closed");
  assert.equal(A2.list().some((c) => c.branch === tc.branch), false, "and the change is gone from the panel");
  console.log("ok: move notes to a new change, publish part of a draft, collaborate (pushed at once), join by link, commits on top, joined change on a 2nd device, near-live merge + retry + conflict, leave");

  // rollout: the ruleset goes on while an old plugin version has an edit committed here that GitHub refused
  const rr = bareOf("roll");
  sh(`git init -q --bare -b main ${rr} && git -C ${rr} config http.receivepack true && cd sg && git push -q ${rr} main`);
  const R = device("rita"), rdir = path.join(R.root, "roll");
  assert.equal(await R.p.sync("roll", () => {}), "pulled");
  fs.writeFileSync(path.join(rdir, "n2.md"), "rita\n");
  sh(`git -c user.name=rita -c user.email=r@x commit -qam "Obsidian: 1 file by rita"`, rdir);
  governedRepos.add("roll");
  const rmain = sh(`git -C ${rr} rev-parse main`);
  assert.match(await R.p.sync("roll", () => {}), /^1 change saved here$/);
  assert.equal(sh(`git -C ${rr} rev-parse main`), rmain, "main untouched");
  const rb = R.p.s.changes.roll[0].branch;
  assert.equal(sh(`git -C ${rdir} show ${rb}:n2.md`), "rita", "the refused edit is in her draft");
  assert.equal(onServer("roll", rb), false, "kept here until she publishes");
  console.log("ok: vault turned governed with a refused local commit");

  // automatic Sync: quiet in a vault that needs approval; never in one without the rule (there it writes to main)
  globalThis.document ??= { hidden: false };
  const settle = (p) => new Promise((r) => { const f = () => { if (!p.jobs.size) { p.listeners.delete(f); r(); } }; p.listeners.add(f); f(); });
  const notes0 = () => (globalThis.notices ?? []).length;
  const zed = devG("zed");
  assert.equal(await zed.sync(), "pulled");
  let n0 = notes0();
  await zed.p.autoStart(); // asks GitHub once: governed, so it syncs
  await settle(zed.p);
  assert.ok(zed.p.autoOn("gov") && !zed.p.errors.gov);
  zed.write("n1.md", "ONE\ntwo\n3\nzed\n");
  zed.p.touched("gov/n1.md");
  await until(() => zed.mine()[0]?.tip && !zed.p.tracking.gov);
  const zc = zed.mine()[0];
  assert.equal(zed.here(zc.branch, "n1.md"), "ONE\ntwo\n3\nzed", "tracked by the file event");
  // main moves under her draft: the automatic download brings it in, and the draft follows main (here only)
  gsh(`git pull -q origin main && printf 'uno\\ntwo\\n3\\n' > n1.md && git commit -qam bot3 && git push -q origin main`);
  zed.p.s.synced.gov = Date.now() - 6 * 60_000;
  zed.p.autoTick();
  assert.equal(zed.p.jobs.size, 1, "due after 5 min");
  await settle(zed.p);
  assert.equal(zed.read("n1.md"), "uno\ntwo\n3\nzed\n");
  assert.equal(zed.here(zc.branch, "n1.md"), "uno\ntwo\n3\nzed");
  assert.equal(sh(`git -C ${path.join(zed.root, "gov")} log -1 --format=%p ${zc.branch}`).split(" ").length, 2, "merged main in");
  assert.equal(notes0(), n0, "no notice from tracking or the automatic Sync");
  assert.equal(onServer("gov", zc.branch), false, "a draft never goes out by itself");
  zed.p.autoTick();
  assert.equal(zed.p.jobs.size, 0, "not due again right away");

  const v1 = sh(`git -C ${bareOf("vault1")} rev-parse main`);
  A.write("n1.md", "not sent by itself\n");
  A.p.s.synced.vault1 = Date.now() - 600_000;
  await A.p.autoStart(); A.p.autoTick(); A.p.touched("vault1/n1.md");
  assert.deepEqual([A.p.jobs.size, A.p.timers.vault1], [0, undefined], "a vault without the rule never syncs or tracks by itself");
  assert.equal(sh(`git -C ${bareOf("vault1")} rev-parse main`), v1);

  const yan = devG("yan"); // the rule is removed later: an automatic Sync stops, main untouched
  await yan.sync(); await yan.sync();
  assert.ok(yan.p.autoOn("gov"));
  governedRepos.delete("gov");
  yan.write("n1.md", "yan\n");
  const gm = main();
  assert.match(await yan.p.sync("gov", () => {}, true), /no approval rule here any more/);
  assert.equal(main(), gm, "an automatic Sync never writes to main");
  assert.ok(!yan.p.autoOn("gov"));
  governedRepos.add("gov");
  console.log("ok: automatic Sync: quiet in a governed vault, drafts stay here, never in others, stops when the rule goes");
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
