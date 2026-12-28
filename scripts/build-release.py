#!/usr/bin/env python3
"""Build a release's command-line files and Android app on our own computers.

    python3 scripts/build-release.py --tag v0.2.0-alpha.1 --build-number 50

- mac: both Mac command-line files, on this Mac.
- linux: the Linux command-line file and the unsigned Android app, in a fresh
  Ubuntu container. MARKET_LINUX_DOCKER names the Docker context of an x64
  computer; without it Docker's current one is used.
- windows: the Windows command-line file, on the computer that MARKET_WINDOWS_SSH
  names. It needs Git and the Visual Studio C++ build tools.

All of them build at the same time from this checkout's commit, which does not
have to be public yet, with the pinned inputs. Nothing stays behind there, and
nothing is signed or uploaded: android-sign.py signs the Android app here, and
native-alpha.py builds the iPhone and Mac apps.
"""
import argparse
import base64
import concurrent.futures
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('alpha_release', Path(__file__).with_name('alpha-release.py'))
release = importlib.util.module_from_spec(spec); spec.loader.exec_module(release)
ROOT, require = release.ROOT, release.require
PLATFORMS = {'mac': ('cli-macos-arm64', 'cli-macos-x64'),
             'linux': ('cli-linux-x64', 'android-arm64'),
             'windows': ('cli-windows-x64',)}
IMAGE = 'iris-market-build'
# Builds give way to other work on the same computer and can't use up its memory.
SHARED = ('--cpu-shares', '256', '--memory', '10g', '--env', 'CARGO_BUILD_JOBS=4')
# A short folder outside any profile, so no user name can end up in the file.
WINDOWS = 'C:/iris-market-build'


def asset_name(tag, platform):
    name = release.asset_name(tag, platform)
    return name.removesuffix('.apk')+'.unsigned.apk' if platform == 'android-arm64' else name


def docker():
    context = os.environ.get('MARKET_LINUX_DOCKER')
    return ['docker', '--context', context] if context else ['docker']


def windows_host():
    host = os.environ.get('MARKET_WINDOWS_SSH', '')
    require(host and not host.startswith('-'), 'Set MARKET_WINDOWS_SSH to the Windows computer that builds, or choose others with --only')
    return host


def build_mac(args, bundle, partial, log):
    require(sys.platform == 'darwin', 'The Mac command-line files are built on a Mac')
    inputs = args.mac_inputs.resolve()
    environment = {**os.environ, 'CARGO_TARGET_DIR': str(partial/'target')}
    def script(*command): subprocess.run([sys.executable, *map(str, command)], cwd=ROOT, env=environment, stdout=log, stderr=log, check=True)
    script('scripts/release-build-inputs.py', '--install', '--local', '--tools', 'macos-cli', '--work', inputs,
           '--target', 'aarch64-apple-darwin', '--target', 'x86_64-apple-darwin', *(['--reuse'] if inputs.exists() else []))
    for platform in PLATFORMS['mac']:
        script('scripts/alpha-release.py', 'build-cli', '--tag', args.tag, '--commit', args.commit, '--platform', platform,
               '--inputs', inputs/'receipt.json', '--output', partial)
    shutil.copyfile(inputs/'receipt.json', partial/'inputs-mac.json')


def build_linux(args, bundle, partial, log):
    with (ROOT/'scripts/build-release/Dockerfile').open('rb') as recipe:
        subprocess.run([*docker(), 'build', '--platform', 'linux/amd64', '--tag', IMAGE, '-'], stdin=recipe, stdout=log, stderr=log, check=True)
    # The source goes in and the finished files come out through the same pipe.
    inside = ('exec 3>&1 1>&2; cat > source.bundle && git clone --quiet source.bundle market && cd market && '
              'exec bash scripts/build-release/linux.sh "$@"')
    with bundle.open('rb') as source, (partial/'files.tar').open('xb') as files:
        subprocess.run([*docker(), 'run', '--rm', '--interactive', '--platform', 'linux/amd64', *SHARED, IMAGE,
                        'bash', '-c', inside, 'build', args.tag, args.commit, str(args.build_number)],
                       stdin=source, stdout=files, stderr=log, check=True)
    with tarfile.open(partial/'files.tar') as archive: archive.extractall(partial, filter='data')


def build_windows(args, bundle, partial, log):
    host = windows_host()
    def powershell(command, check=True):
        # Encoded, so it means the same whichever shell the computer answers with.
        text = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; "+command
        encoded = base64.b64encode(text.encode('utf-16-le')).decode()
        return subprocess.run(['ssh', '-o', 'BatchMode=yes', host, 'powershell -NoProfile -NonInteractive -EncodedCommand '+encoded],
                              stdin=subprocess.DEVNULL, stdout=log, stderr=log, check=check)
    powershell(f"if (Test-Path {WINDOWS}) {{ throw 'Another build is using {WINDOWS}' }}; New-Item -ItemType Directory {WINDOWS} | Out-Null")
    try:
        subprocess.run(['scp', '-q', '-o', 'BatchMode=yes', str(bundle), f'{host}:{WINDOWS}/source.bundle'], stdout=log, stderr=log, check=True)
        powershell(f"git clone --quiet -c core.autocrlf=false {WINDOWS}/source.bundle {WINDOWS}/market; if ($LASTEXITCODE) {{ exit 1 }}; "
                   f"powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File {WINDOWS}/market/scripts/build-release/windows.ps1 "
                   f"-Tag {args.tag} -Commit {args.commit}; exit $LASTEXITCODE")
        subprocess.run(['scp', '-q', '-r', '-o', 'BatchMode=yes', f'{host}:{WINDOWS}/out/.', str(partial)], stdout=log, stderr=log, check=True)
    finally:
        powershell(f'Remove-Item -Recurse -Force {WINDOWS}', check=False)


def collect(builder, partial, output, tag, commit):
    """Take over one computer's files only when all of them are there and are what their receipts say."""
    files = []
    for platform in PLATFORMS[builder]:
        file = partial/asset_name(tag, platform); receipt = partial/(file.name+'.build.json')
        require(file.is_file() and receipt.is_file(), 'Missing after the build: '+file.name)
        record = release.read_json(receipt)
        require(record.get('asset') == file.name and record.get('tag') == tag and record.get('sourceCommit') == commit and
                record.get('platform') == platform and record.get('sha256') == release.sha256(file),
                'The build receipt names another file, source or tag: '+file.name)
        files += [file, receipt]
    records = sorted(partial.glob('inputs-*.json'))
    for file in [*files, *records]: require(not (output/file.name).exists(), 'Never overwrite '+file.name)
    for file in [*files, *records]: shutil.move(file, output/file.name)
    return [file.name for file in files if not file.name.endswith('.build.json')]


def build(builder, args, bundle):
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='.'+builder+'-', dir=args.output) as folder:
        with (args.output/('build-'+builder+'.log')).open('w') as log:
            {'mac': build_mac, 'linux': build_linux, 'windows': build_windows}[builder](args, bundle, Path(folder), log)
        names = collect(builder, Path(folder), args.output, args.tag, args.commit)
    print(f'{builder}: {", ".join(names)} ({(time.monotonic()-started)/60:.0f} min)', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--tag', required=True); parser.add_argument('--build-number', type=int, required=True)
    parser.add_argument('--commit', help='Full commit to build; it must be checked out (default: the current one)')
    parser.add_argument('--output', type=Path, help='Default: work/alpha/TAG')
    parser.add_argument('--only', action='append', choices=PLATFORMS, help='Build only here; repeat for several')
    parser.add_argument('--mac-inputs', type=Path, default=ROOT/'work/alpha/cli-inputs', help='Pinned Mac tools, installed there once and checked again every time')
    args = parser.parse_args()
    args.commit = args.commit or release.git('rev-parse', 'HEAD')
    release.exact_source(args.tag, args.commit)
    require(hasattr(tarfile, 'data_filter'), 'Python with tarfile.data_filter is required')
    builders = args.only or list(PLATFORMS)
    if 'windows' in builders: windows_host()
    args.output = (args.output or ROOT/'work/alpha'/args.tag).resolve(); args.output.mkdir(parents=True, exist_ok=True)
    os.nice(10)
    failed = []
    with tempfile.TemporaryDirectory() as folder, concurrent.futures.ThreadPoolExecutor(len(PLATFORMS)) as pool:
        bundle = Path(folder)/'source.bundle'
        subprocess.run(['git', '-C', str(ROOT), 'bundle', 'create', '--quiet', str(bundle), 'HEAD'], check=True)
        jobs = {pool.submit(build, builder, args, bundle): builder for builder in dict.fromkeys(builders)}
        for job in concurrent.futures.as_completed(jobs):
            try: job.result()
            except (ValueError, OSError, tarfile.TarError, subprocess.CalledProcessError) as error:
                failed.append(jobs[job])
                # A command can name a private computer; the log stays in the private release folder.
                reason = 'a build step failed' if isinstance(error, subprocess.CalledProcessError) else str(error)
                print(f'{jobs[job]}: {reason}; see {args.output/("build-"+jobs[job]+".log")}', file=sys.stderr, flush=True)
    return 1 if failed else 0


if __name__ == '__main__':
    try: sys.exit(main())
    except ValueError as error: sys.exit(str(error))
