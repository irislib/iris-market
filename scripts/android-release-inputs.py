#!/usr/bin/env python3
# Copyright (c) 2026 lauri000. Adapted under the MIT license (../LICENSE).
"""Install reviewed Android build inputs in an owned directory on Linux x64.

--local writes environment.json for our own computers; hosted CI gets its own files.

--check is source-only. Downloads reuse the release installer's bounded verifier;
no SDK manager, mutable Java resolver, system SDK changes or rustup are used.
Adapted from irislib/iris-chat-rs commit 7a8f6d53b273af98ce4451ab3b3b429f5fdfe6d6 (MIT).
Market links directly with the NDK; it does not install cargo-ndk.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import platform
import posixpath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.parse
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PINS = Path(__file__).with_suffix(".json")
sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location("release_build_inputs", ROOT / "scripts/release-build-inputs.py")
SHARED = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SHARED)
require, digest = SHARED.require, SHARED.digest
HOST_TOOL_EXPORTS = {}



def archive_pin(pin):
    return {**pin, "size": pin["bytes"]}


def check_pins(pins):
    require(pins["schema"] == 1, "Unknown Android input schema")
    packages = {pin["package"] for pin in pins["sdk_linux"]}
    require(packages == {"platforms;android-36", "build-tools;36.0.0", "ndk;28.2.13676358"},
            "Unexpected Android SDK package set")
    require(pins["jdk"]["version"] == "17.0.20+8", "Unexpected reviewed JDK version")
    node = pins["node"]
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", node["version"]) and
            node["root"] == f"node-v{node['version']}-linux-x64" and
            node["url"] == f"https://nodejs.org/dist/v{node['version']}/{node['root']}.tar.gz" and
            node["binary"] == node["root"] + "/bin/node" and node["format"] == "tar.gz", "Unexpected Node distribution")
    entries = [*pins["sdk_linux"], pins["jdk"], node]
    for pin in entries:
        SHARED.native_url(pin["url"])
        parsed = urllib.parse.urlsplit(pin["url"])
        require(not parsed.query and "/latest/" not in parsed.path,
                "Input URL must identify a fixed release")
        require(re.fullmatch("[0-9a-f]{64}", pin["sha256"]) is not None and
                0 < pin["bytes"] <= 1024**3, "Input requires a fixed size and SHA-256")
    for pin in pins["sdk_linux"]:
        require(pin["url"].startswith("https://dl.google.com/android/repository/") and
                pin["format"] == "zip" and "Pkg.Revision" in pin["source_properties"],
                "Invalid SDK source binding")
    wrapper = properties(ROOT / "android/gradle/wrapper/gradle-wrapper.properties")
    require(wrapper.get("distributionUrl", "").replace(r"\:", ":") == pins["gradle"]["distribution_url"] and
            wrapper.get("distributionSha256Sum") == pins["gradle"]["distribution_sha256"] and
            digest(ROOT / "android/gradle/wrapper/gradle-wrapper.jar") == pins["gradle"]["wrapper_jar_sha256"],
            "Gradle wrapper differs from reviewed distribution/JAR pins")


def properties(path):
    return {key.strip(): value.strip().strip('"') for line in Path(path).read_text().splitlines()
            if "=" in line and not line.lstrip().startswith("#")
            for key, value in [line.split("=", 1)]}


def safe_name(name):
    require(name and not name.startswith("/") and "\\" not in name and ":" not in name and
            not {".", ".."}.intersection(name.rstrip("/").split("/")), "Unsafe archive path")
    return PurePosixPath(name)


def unpack_sdk(archive_path, pin, destination):
    SHARED.verify_native(archive_path, archive_pin(pin))  # Before even ZIP parsing.
    require(not destination.exists(), "SDK extraction directory already exists")
    with zipfile.ZipFile(archive_path) as archive:
        members = archive.infolist()
        require(len(members) <= 100000 and sum(m.file_size for m in members) <= 8 * 1024**3,
                "SDK extraction exceeds its bound")
        names = [safe_name(member.filename) for member in members]
        roots = {name.parts[0] for name in names}
        require(len(roots) == 1 and len(set(map(str, names))) == len(names),
                "SDK archive requires one root and unique paths")
        root = next(iter(roots))
        links = {}
        for member, name in zip(members, names):
            mode = stat.S_IFMT(member.external_attr >> 16)
            require(mode in (0, stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK), "Special SDK archive file")
            if mode == stat.S_IFLNK:
                require(member.file_size <= 4096, "Oversized SDK symlink")
                target = archive.read(member).decode("utf-8")
                require(target and not target.startswith("/") and "\\" not in target and ":" not in target,
                        "Absolute SDK symlink")
                resolved = posixpath.normpath(posixpath.join(str(name.parent), target))
                require(resolved.startswith(root + "/"), "SDK symlink escapes its package")
                links[str(name)] = target
        require(not any(str(name).startswith(link + "/") for name in names for link in links),
                "SDK archive writes through a symlink")
        destination.mkdir()
        for member, name in zip(members, names):
            if str(name) in links:
                continue
            target = destination / str(name)
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(member) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output, length=1024 * 1024)
                mode = (member.external_attr >> 16) & 0o777
                if mode:
                    target.chmod(mode)
        for name, target in links.items():
            link = destination / name
            link.parent.mkdir(parents=True, exist_ok=True)
            link.symlink_to(target)
        package_root = (destination / root).resolve()
        for name in links:
            resolved = (destination / name).resolve(strict=True)
            require(package_root in resolved.parents, "Resolved SDK symlink escapes its package")
    package = destination / root
    actual = properties(package / "source.properties")
    require(all(actual.get(key) == value for key, value in pin["source_properties"].items()),
            "Installed SDK source.properties differs from reviewed package")
    return package


def rust_environment(rust_work, local=False):
    receipt = json.loads((rust_work / "receipt.json").read_text())
    require(receipt.get("passed") is True and receipt["sourceCommit"] == SHARED.checkout_commit() and
            receipt["pinsSHA256"] == digest(SHARED.PINS) and
            receipt["installerSHA256"] == digest(ROOT / "scripts/release-build-inputs.py"),
            "Android requires this source's successful pinned Rust installation")
    prefix = rust_work / "toolchain"
    env = SHARED.local_environment(rust_work) if local else dict(os.environ)
    for key, binary in (("CARGO", "cargo"), ("RUSTC", "rustc"), ("RUSTDOC", "rustdoc")):
        require(env.get(key) == str(prefix / "bin" / binary), "Pinned Rust executable differs: " + key)
    SHARED.validate_install(prefix, "x86_64-unknown-linux-gnu",
                            ["x86_64-unknown-linux-gnu", "aarch64-linux-android"], [], env)
    return env, digest(rust_work / "receipt.json")


def host_prerequisites():
    compiler = shutil.which("cc")
    require(compiler is not None, "A host C compiler is required")
    return {"cc": {"sha256": digest(compiler), "version": subprocess.check_output([compiler, "--version"], text=True, timeout=30).strip()}, "system": platform.platform()}


def prepare_gradle_home():
    # Cache only downloaded modules at their real paths. Even a modules-2
    # symlink breaks cold Kotlin DSL plugin classpaths in Gradle 9.3.1.
    home = Path.home().resolve() / ".cache/iris-market-android-gradle"
    modules = home / "caches/modules-2"
    require(modules.resolve() == modules, "Android Gradle cache paths must not be symlinked")
    home.mkdir(parents=True, exist_ok=True)
    require({p.name for p in home.iterdir()} <= {"caches"},
            "Android Gradle home contains restored wrapper or generated state")
    (home / "caches").mkdir(exist_ok=True)
    require({p.name for p in (home / "caches").iterdir()} <= {"modules-2"},
            "Android Gradle cache contains restored generated state")
    modules.mkdir(exist_ok=True)
    return home


def prepare_web(work, receipt, environment, acquire):
    """Use only the pinned Node/npm and materialize the reviewed npm lock offline."""
    pin = json.loads(PINS.read_text())["node"]
    require(receipt.get("node", {}).get("input") == pin, "Android receipt lacks the reviewed Node input")
    SHARED.verify_native_install(work / "archives/node.tar.gz", archive_pin(pin), work / "node")
    home = work / "node" / pin["root"]
    binary = home / "bin/node"
    environment["PATH"] = str(binary.parent) + os.pathsep + environment.get("PATH", "")
    for key in ("ESBUILD_BINARY_PATH", "NODE_OPTIONS", "NODE_PATH"):
        environment.pop(key, None)

    web = ROOT / "web"
    lock = web / "package-lock.json"
    require(receipt.get("webLockSHA256") == digest(lock), "Android receipt does not match the web dependency lock")
    packages = json.loads(lock.read_text())["packages"]
    require(all(re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==", entry.get("integrity", "")) and
                entry.get("resolved", "").startswith("https://")
                for name, entry in packages.items() if name), "Every npm package needs a locked HTTPS tarball and integrity")
    # npm ci replaces node_modules. An official release starts from an isolated checkout.
    require(not os.path.lexists(web / "node_modules"), "Use a clean release checkout without web/node_modules")
    ci = [binary, home / "lib/node_modules/npm/bin/npm-cli.js", "ci", "--ignore-scripts",
          "--no-audit", "--no-fund", "--no-update-notifier", "--include=dev", "--include=optional", "--cache", work / "npm-cache"]
    if acquire:
        subprocess.run(ci, cwd=web, env=environment, check=True)
    subprocess.run([*ci, "--offline"], cwd=web, env=environment, check=True)


def install(pins, work, rust_work, local=False):
    check_pins(pins)
    context = SHARED.installation_context(local)
    require(platform.system() == "Linux" and platform.machine() == "x86_64",
            "Android installation requires Linux x64")
    require(hasattr(tarfile, "data_filter"), "Python with tarfile.data_filter is required")
    require(work.is_absolute() and rust_work.is_absolute() and not any(c in str(work) for c in "\r\n"),
            "Absolute safe work directories are required")
    require(not (ROOT / "android/local.properties").exists(), "Preexisting SDK override requires review")
    env, rust_receipt_sha = rust_environment(rust_work, local)
    work.mkdir(mode=0o700, parents=True, exist_ok=False)
    archives, sdk = work / "archives", work / "sdk"
    archives.mkdir()
    sdk.mkdir()
    receipt = {"passed": False, "pinsSHA256": digest(PINS), "installerSHA256": digest(Path(__file__)),
               "sharedInstallerSHA256": digest(ROOT / "scripts/release-build-inputs.py"),
               "sourceCommit": SHARED.checkout_commit(), "rustReceiptSHA256": rust_receipt_sha,
               "executionContext": context,
               "sdk": [], "externalAssumptions": pins["external_assumptions"]}
    try:
        gradle_home = prepare_gradle_home()
        receipt["hostPrerequisites"] = host_prerequisites()
        env.update(HOST_TOOL_EXPORTS)
        jdk_pin = archive_pin(pins["jdk"])
        jdk_archive = SHARED.download_native(jdk_pin, archives / "jdk.tar.gz")
        java = SHARED.unpack_native(jdk_archive, jdk_pin, work / "jdk")
        java_home = java.parent.parent
        release = properties(java_home / "release")
        require(release.get("JAVA_RUNTIME_VERSION") == pins["jdk"]["version"], "Installed JDK version mismatch")
        version = subprocess.check_output([str(java), "-version"], stderr=subprocess.STDOUT,
                                          text=True, timeout=30).strip()
        require(pins["jdk"]["version"] in version, "JDK executable version mismatch")
        receipt["jdk"] = {"input": pins["jdk"], "version": version}
        node_pin = pins["node"]
        archive = SHARED.download_native(archive_pin(node_pin), archives / "node.tar.gz")
        SHARED.unpack_native(archive, archive_pin(node_pin), work / "node")
        node_home = work / "node" / node_pin["root"]
        node_version = subprocess.check_output([node_home / "bin/node", "--version"], text=True).strip()
        npm_version = json.loads((node_home / "lib/node_modules/npm/package.json").read_text())["version"]
        require(node_version == "v" + node_pin["version"] and npm_version == node_pin["npm_version"],
                "Installed Node/npm version mismatch")
        receipt["node"] = {"input": node_pin, "version": node_version, "npmVersion": npm_version}
        receipt["webLockSHA256"] = digest(ROOT / "web/package-lock.json")
        for index, pin in enumerate(pins["sdk_linux"]):
            archive = SHARED.download_native(archive_pin(pin), archives / f"sdk-{index}.zip")
            package = unpack_sdk(archive, pin, work / f"sdk-extract-{index}")
            target = sdk / pin["package"].replace(";", "/")
            target.parent.mkdir(parents=True, exist_ok=True)
            package.rename(target)
            receipt["sdk"].append({"input": pin, "sourcePropertiesSHA256": digest(target / "source.properties")})
        # The cache action restores only modules-2. The checked wrapper verifies
        # its fresh ZIP; wrapper distributions and generated state are not reused.
        exports = {"JAVA_HOME": str(java_home), "ANDROID_HOME": str(sdk), "ANDROID_SDK_ROOT": str(sdk),
                   **HOST_TOOL_EXPORTS,
                   "GRADLE_USER_HOME": str(gradle_home),
                   "ANDROID_NDK_HOME": str(sdk / "ndk/28.2.13676358")}
        if local:
            (work / "environment.json").write_text(json.dumps({"variables": exports, "path": [str(java.parent)]}, indent=2))
        else:
            with open(os.environ["GITHUB_ENV"], "a") as output:
                for key, value in exports.items():
                    output.write(key + "=" + value + "\n")
            with open(os.environ["GITHUB_PATH"], "a") as output:
                output.write(str(java.parent) + "\n")
        receipt["passed"] = True
    finally:
        (work / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--install", action="store_true")
    parser.add_argument("--work", type=Path)
    parser.add_argument("--rust-work", type=Path)
    parser.add_argument("--local", action="store_true", help="Install on this computer instead of hosted CI")
    args = parser.parse_args()
    pins = json.loads(PINS.read_text())
    check_pins(pins)
    if args.install:
        require(args.work is not None and args.rust_work is not None, "--work and --rust-work are required")
        install(pins, args.work, args.rust_work, args.local)
    else:
        print("Reviewed Android SDK, JDK and Node/npm pins; no native process or download executed.")


if __name__ == "__main__":
    main()
