#!/usr/bin/env python3
"""Prepare an offline zsp configuration for an existing Iris Market alpha."""

import argparse
import hashlib
import json
import re
import shutil
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path, help="published release-manifest.json")
    parser.add_argument("destination", type=Path, help="new directory for the configuration and PNGs")
    args = parser.parse_args()
    release = json.loads(args.manifest.read_text())
    tag = release["tag"]
    repository = "https://github.com/irislib/iris-market"
    if (release["product"] != "iris-market" or release["source"]["github"] != repository
            or release["channel"] != "alpha" or not re.fullmatch(r"v\d+\.\d+\.\d+-alpha\.\d+", tag)):
        parser.error("Expected an Iris Market alpha release manifest")
    apk, = [asset for asset in release["artifacts"] if asset["platform"] == "android-arm64"]
    if (apk["name"] != f"iris-market-{tag}-android-arm64.apk"
            or not re.fullmatch("[0-9a-f]{64}", apk["sha256"])
            or not re.fullmatch("[0-9a-f]{40}", release["sourceCommit"])):
        parser.error("Invalid APK or release source identity")

    listings = Path(__file__).resolve().parents[1] / "listings"
    listing = json.loads((listings / "to.iris.market.json").read_text())
    artwork = [listing["icon"], *listing["images"]]
    for image in artwork:
        path = (listings / image["file"]).resolve()
        if path.parent != listings / "media" or path.suffix != ".png":
            parser.error("Expected a listing PNG in media/")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if image["url"] != f"https://cdn.zapstore.dev/{digest}.png":
            parser.error(f"Artwork differs from its reviewed digest: {path.name}")

    config = {key: listing[key] for key in ("name", "summary", "description")}
    config.update(repository=repository, release_source=repository,
                  release_filter=f"^{re.escape(tag)}$", match=f"^{re.escape(apk['name'])}$",
                  prerelease_channel="alpha", channel="alpha", license="MIT",
                  website="https://market.iris.to/", tags=["shopping", "nostr"],
                  icon=listing["icon"]["file"], images=[image["file"] for image in listing["images"]],
                  metadata_sources=[])
    args.destination.mkdir()
    (args.destination / "media").mkdir()
    for image in artwork:
        shutil.copyfile(listings / image["file"], args.destination / image["file"])
    # JSON is a YAML subset. Keeping it avoids a build-time YAML dependency.
    (args.destination / "zapstore.yaml").write_text(json.dumps(config, indent=2) + "\n")
    print(f"Commit {release['sourceCommit']}\nAPK SHA-256 {apk['sha256']}")


if __name__ == "__main__":
    main()
