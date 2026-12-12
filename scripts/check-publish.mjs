import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { needsPublish, releaseInfo } from "./release-info.mjs";

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
const { channel } = releaseInfo(version, process.env.GITHUB_REF ?? "");
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

// A retry after publishing must only create the missing GitHub Release.
// Never interpret a registry/network error as permission to republish.
const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
  signal: AbortSignal.timeout(15000),
});
if (!response.ok) throw new Error(`Cannot verify npm versions (HTTP ${response.status})`);
const publish = needsPublish(await response.json(), version, sha);
console.log(
  `${name}@${version} (${channel}) — ${publish ? "ready to publish" : "already published from this commit"}`,
);
appendFileSync(process.env.GITHUB_OUTPUT, `publish=${publish}\nchannel=${channel}\n`);
