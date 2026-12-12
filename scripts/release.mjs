import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { releaseInfo } from "./release-info.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "dry-run": { type: "boolean" } },
});
const [bump] = positionals;
if (positionals.length !== 1) {
  console.error("Usage: bun run release <current|patch|minor|major|x.y.z> [--dry-run]");
  process.exit(1);
}

const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit" });
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const current = JSON.parse(readFileSync("package.json", "utf8")).version;

function targetVersion() {
  if (bump === "current") return current;
  if (!["patch", "minor", "major"].includes(bump)) return bump;
  // Use npm's own prerelease and increment rules without changing the checkout.
  const cwd = mkdtempSync(join(tmpdir(), "voidmix-version-"));
  try {
    const manifest = join(cwd, "package.json");
    writeFileSync(manifest, JSON.stringify({ name: "release-preview", version: current }));
    execFileSync("npm", ["version", bump, "--no-git-tag-version", "--ignore-scripts"], { cwd });
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

const version = targetVersion();
const { tag, channel } = releaseInfo(version);
console.log(`Release plan: ${current} -> ${tag} (npm ${channel})`);
if (git("tag", "--list", tag)) throw new Error(`Local tag ${tag} already exists`);
if (values["dry-run"]) {
  console.log("Preview only. Remote state and working tree were not checked.");
  process.exit(0);
}

if (git("branch", "--show-current") !== "main") throw new Error("Expected main branch");
if (git("status", "--porcelain")) throw new Error("Working tree must be clean before releasing");
const remote = git("ls-remote", "--refs", "origin", "refs/heads/main", `refs/tags/${tag}`);
if (remote.includes(`refs/tags/${tag}`)) throw new Error(`Remote tag ${tag} already exists`);
const remoteMain = remote.split(/\s+/)[0];
if (!remoteMain) throw new Error("origin/main was not found");
git("merge-base", "--is-ancestor", remoteMain, "HEAD");

const head = git("rev-parse", "HEAD");
const before = readFileSync("package.json", "utf8");
if (version !== current) run("npm", "version", version, "--no-git-tag-version", "--ignore-scripts");
const candidate = readFileSync("package.json", "utf8");
try {
  if (JSON.parse(candidate).version !== version) throw new Error("Unexpected npm version");
  run("bun", "run", "check");
} catch (error) {
  if (version !== current && readFileSync("package.json", "utf8") === candidate)
    writeFileSync("package.json", before);
  throw error;
}

if (
  git("branch", "--show-current") !== "main" ||
  git("rev-parse", "HEAD") !== head ||
  git("status", "--porcelain", "--", ".", ":(exclude)package.json") ||
  readFileSync("package.json", "utf8") !== candidate
) {
  throw new Error("Checkout changed during checks. Inspect the working tree before retrying.");
}
if (version !== current) run("git", "commit", "-m", `chore: release ${tag}`, "--", "package.json");
run("git", "tag", tag);
run("git", "push", "--atomic", "origin", "refs/heads/main", `refs/tags/${tag}`);
console.log(`Pushed ${tag}. GitHub Actions will verify and publish to npm.`);
