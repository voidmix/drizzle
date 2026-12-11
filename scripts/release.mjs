import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const bump = process.argv[2];
if (!bump || !/^(patch|minor|major|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.test(bump)) {
  console.error("Usage: pnpm run release <patch|minor|major|x.y.z>");
  process.exit(1);
}

const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });
const capture = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

const branch = capture("git", ["branch", "--show-current"]);
if (branch !== "main") {
  console.error(`Expected to release from main branch (currently on ${branch}).`);
  process.exit(1);
}

if (capture("git", ["status", "--porcelain"])) {
  console.error("Working tree must be clean before releasing.");
  process.exit(1);
}

run("pnpm", ["run", "check"]);
run("npm", ["version", bump, "--no-git-tag-version"]);

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const tag = `v${version}`;

run("git", ["add", "package.json"]);
run("git", ["commit", "-m", `chore: release ${tag}`]);
run("git", ["tag", tag]);
run("git", ["push", "origin", "main", tag]);

console.log(`Pushed ${tag}. GitHub Actions will verify and publish to npm.`);
