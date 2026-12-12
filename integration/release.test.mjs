import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { needsPublish, releaseInfo } from "../scripts/release-info.mjs";

test("release metadata requires the exact version tag and separates prereleases", () => {
  assert.deepEqual(releaseInfo("1.2.3", "refs/tags/v1.2.3"), { tag: "v1.2.3", channel: "latest" });
  assert.equal(releaseInfo("1.2.3-rc.1").channel, "next");
  for (const ref of ["refs/heads/main", "refs/tags/v1.2.4", "refs/tags/1.2.3", ""]) {
    assert.throws(() => releaseInfo("1.2.3", ref), /Expected/);
  }
  for (const bad of ["01.2.3", "1.2.3-rc.01", "1.2.3-rc..1", "1.2.3+test", "patch"]) {
    assert.throws(() => releaseInfo(bad), /Invalid release version/);
  }
});

test("npm retries require a matching gitHead and reject invalid registry data", () => {
  const data = { versions: { "1.0.0": { gitHead: "abc" }, "0.9.0": {} } };
  assert.equal(needsPublish(data, "1.0.1", "def"), true);
  assert.equal(needsPublish(data, "1.0.0", "abc"), false);
  assert.throws(() => needsPublish(data, "1.0.0", "def"), /Cannot verify/);
  assert.throws(() => needsPublish(data, "0.9.0", "abc"), /Cannot verify/);
  assert.throws(() => needsPublish({}, "1.0.0", "abc"), /Invalid npm/);
});

// Only local Git transports are allowed. No registry, real remote or package build.
function fixture(t, check = 'node -e "process.exit(0)"') {
  const cwd = mkdtempSync(join(tmpdir(), "voidmix-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      npm_config_offline: "true",
    },
  };
  const git = (...args) => execFileSync("git", args, options).trim();
  const release = (...args) =>
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, "../scripts/release.mjs"), ...args],
      options,
    );
  git("init", "--initial-branch=main");
  git("config", "user.name", "Release Test");
  git("config", "user.email", "test@example.invalid");
  git("init", "--bare", ".git/test-origin");
  git("remote", "add", "origin", join(cwd, ".git/test-origin"));
  const file = join(cwd, "package.json");
  writeFileSync(
    file,
    JSON.stringify({ name: "release-test", version: "1.0.0", scripts: { check } }),
  );
  git("add", "package.json");
  git("commit", "-m", "initial");
  git("push", "origin", "main");
  return { git, release, version: () => JSON.parse(readFileSync(file, "utf8")).version };
}

test("preview never changes refs, current tags HEAD, patch publishes just one increment to a local remote", (t) => {
  const { git, release, version } = fixture(t);
  const original = git("rev-parse", "HEAD");
  assert.match(release("patch", "--dry-run"), /v1.0.1/);
  assert.equal(git("tag"), "");
  assert.equal(version(), "1.0.0");
  release("current");
  assert.equal(git("rev-parse", "v1.0.0"), original);
  assert.throws(() => release("current"), /already exists/);
  release("patch");
  assert.equal(version(), "1.0.1");
  assert.equal(git("rev-parse", "v1.0.1^"), original);
  assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "origin/main"));
  assert.match(
    git("ls-remote", "origin", "refs/tags/v1.0.1"),
    new RegExp("^" + git("rev-parse", "HEAD")),
  );
  assert.equal(git("status", "--porcelain"), "");
});

test("failed candidate checks restore the original manifest and leave no release refs", (t) => {
  const { git, release, version } = fixture(t, 'node -e "process.exit(1)"');
  assert.throws(() => release("patch"), /bun run check/);
  assert.equal(version(), "1.0.0");
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("tag"), "");
  assert.equal(git("ls-remote", "--tags", "origin"), "");
});
