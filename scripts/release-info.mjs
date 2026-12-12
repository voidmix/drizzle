// Shared by the local release command and the tag workflow.
export function releaseInfo(version, ref = `refs/tags/v${version}`) {
  const valid =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
      version,
    );
  if (!valid || valid[4]?.split(".").some((part) => /^0\d+$/.test(part))) {
    throw new Error(`Invalid release version: ${version}`);
  }
  const tag = `v${version}`;
  if (ref !== `refs/tags/${tag}`) throw new Error(`Expected refs/tags/${tag}, received ${ref}`);
  return { tag, channel: valid[4] ? "next" : "latest" };
}

export function needsPublish(metadata, version, sha) {
  if (!metadata?.versions) throw new Error("Invalid npm registry response");
  const published = metadata.versions[version];
  if (!published) return true;
  if (!sha || published.gitHead !== sha) {
    throw new Error(`Cannot verify that npm version ${version} belongs to this commit`);
  }
  return false;
}
