#!/usr/bin/env python3
"""Build one signed native alpha from accepted source; never upload it.

Requires checksum-verified build inputs and externally provisioned signing state.
Generated bindings/projects remain in a new ignored artifact staging directory.
"""
import argparse
import datetime
import fnmatch
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import shlex
import subprocess
import sys
import zipfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('alpha_release', Path(__file__).with_name('alpha-release.py'))
release = importlib.util.module_from_spec(spec); spec.loader.exec_module(release)
ROOT = release.ROOT


def run(command, environment):
    # Do not echo commands: signing arguments can identify private local credentials.
    subprocess.run([str(value) for value in command], cwd=ROOT, env=environment, check=True)


def rust(environment, *arguments):
    run([environment.get('CARGO', 'cargo'), *arguments], environment)


def private_path_remaps(environment):
    """Stable virtual source roots; no local identity enters release diagnostics."""
    roots = [(Path.home().resolve(), '/build/home')]
    cargo_home = Path(environment.get('CARGO_HOME', Path.home()/'.cargo')).resolve()
    roots += [(cargo_home, '/build/cargo'), (ROOT.resolve(), '/source/iris-market')]
    return roots


def release_environment(environment):
    result = dict(environment)
    # An empty override also disables wrappers inherited from Cargo config files.
    # Release inputs must execute the verified compiler directly, without a
    # host-wide compiler cache or an unrecorded wrapper executable.
    result['RUSTC_WRAPPER'] = ''
    result['RUSTC_WORKSPACE_WRAPPER'] = ''
    # Encoded flags avoid shell splitting when a legitimate source path has spaces.
    flags = (result.get('CARGO_ENCODED_RUSTFLAGS', '').split('\x1f') if result.get('CARGO_ENCODED_RUSTFLAGS')
             else shlex.split(result.get('RUSTFLAGS', '')))
    flags += ['--remap-path-prefix='+str(path)+'='+virtual for path, virtual in private_path_remaps(result)]
    result['CARGO_ENCODED_RUSTFLAGS'] = '\x1f'.join(flags)
    result.pop('RUSTFLAGS', None)
    return result


def verify_release_paths(artifact, environment):
    markers = [str(path).encode() for path, _ in private_path_remaps(environment)]
    overlap = max(map(len, markers)) - 1
    with zipfile.ZipFile(artifact) as archive:
        release.require(sum(entry.file_size for entry in archive.infolist()) <= 1024**3, 'Native archive exceeds verification bound')
        for entry in archive.infolist():
            previous = b''
            with archive.open(entry) as stream:
                while block := stream.read(1024*1024):
                    data = previous + block
                    release.require(not any(marker in data for marker in markers), 'Native release payload contains a private build path')
                    previous = data[-overlap:]


def binding_library(cache, host, target=None):
    directory = cache/target/'release' if target else cache/'release'
    return directory/('libiris_market_app.dylib' if (target or host).endswith('apple-darwin') else 'libiris_market_app.so')


def bindings(stage, cache, environment, language, target=None):
    host = subprocess.check_output([environment.get('RUSTC', 'rustc'), '-vV'], env=environment, text=True)
    host = next(line.split(': ', 1)[1] for line in host.splitlines() if line.startswith('host: '))
    built_target = target if target and target == host else None
    bindgen_env = dict(environment)
    if not host.endswith('apple-darwin'):
        # uniffi_bindgen extracts ELF metadata from .symtab, which release strip="symbols" removes.
        bindgen_env['CARGO_PROFILE_RELEASE_STRIP'] = 'none'
    if built_target:
        rust(bindgen_env, 'build', '--locked', '--release', '-p', 'iris-market-bindgen')
        rust(bindgen_env, 'build', '--locked', '--release', '-p', 'iris-market-app', '--features', 'iris-market-app/cashu-wallet', '--target', built_target)
    else:
        rust(bindgen_env, 'build', '--locked', '--release', '-p', 'iris-market-app', '--features', 'iris-market-app/cashu-wallet', '-p', 'iris-market-bindgen')
    bindgen = cache/'release'/('iris-market-bindgen.exe' if host.endswith('windows-msvc') else 'iris-market-bindgen')
    run([bindgen, 'generate', '--library', binding_library(cache, host, built_target), '--language', language, '--out-dir', stage/'Bindings', '--config', ROOT/'crates/market-app/uniffi.toml'], environment)
    expected = stage/'Bindings/to/iris/market/core/iris_market_app.kt' if language == 'kotlin' else stage/'Bindings/IrisMarketCore.swift'
    release.require(expected.is_file() and expected.stat().st_size > 0, 'UniFFI bindgen produced no bindings: '+expected.name)
    return built_target


def apple_headers(stage):
    headers = stage/'headers'; headers.mkdir()
    shutil.copyfile(stage/'Bindings/IrisMarketCoreFFI.h', headers/'IrisMarketCoreFFI.h')
    shutil.copyfile(stage/'Bindings/IrisMarketCoreFFI.modulemap', headers/'module.modulemap')
    return headers


def apple_ios_framework(stage, dylib, marketing_version, build_number, environment, platform='iPhoneOS'):
    """Package the iOS Rust cdylib as an embedded framework shared by the app and NSE."""
    framework = stage/'IrisMarketCoreFFI.framework'
    (framework/'Headers').mkdir(parents=True)
    (framework/'Modules').mkdir(parents=True)
    binary = framework/'IrisMarketCoreFFI'
    shutil.copyfile(dylib, binary)
    binary.chmod(0o755)
    run(['install_name_tool', '-id', '@rpath/IrisMarketCoreFFI.framework/IrisMarketCoreFFI', binary], environment)
    shutil.copyfile(stage/'Bindings/IrisMarketCoreFFI.h', framework/'Headers/IrisMarketCoreFFI.h')
    (framework/'Modules/module.modulemap').write_text('framework module IrisMarketCoreFFI {\n    header "IrisMarketCoreFFI.h"\n    export *\n}\n')
    info = {
        'CFBundleDevelopmentRegion': 'en',
        'CFBundleExecutable': 'IrisMarketCoreFFI',
        'CFBundleIdentifier': 'to.iris.market.IrisMarketCoreFFI',
        'CFBundleInfoDictionaryVersion': '6.0',
        'CFBundleName': 'IrisMarketCoreFFI',
        'CFBundlePackageType': 'FMWK',
        'CFBundleShortVersionString': marketing_version,
        'CFBundleVersion': str(build_number),
        'CFBundleSupportedPlatforms': [platform],
        'MinimumOSVersion': '16.0',
    }
    with (framework/'Info.plist').open('xb') as stream:
        plistlib.dump(info, stream)
    return framework


def apple_project(stage, platform, environment):
    headers = stage/'headers'
    if not headers.is_dir(): apple_headers(stage)
    source = ROOT/('ios' if platform == 'ios-arm64' else 'macos')
    text = (source/'project.yml').read_text()
    # Release projects reference immutable sources outside the generated project
    # directory. XcodeGen's intermediate-group walker cannot reach that parent
    # and loops on absolute paths; group layout has no effect on build inputs.
    text = text.replace('createIntermediateGroups: true', 'createIntermediateGroups: false')
    replacements = {'- path: Sources': '- path: '+str(ROOT/'ios/Sources'), '- path: Bindings': '- path: '+str(stage/'Bindings'), '- path: UITests': '- path: '+str(ROOT/'ios/UITests'), '- path: Tests': '- path: '+str(source/'Tests'), '- path: ../ios/Sources': '- path: '+str(ROOT/'ios/Sources'), '- path: ../ios/Bindings': '- path: '+str(stage/'Bindings'), 'INFOPLIST_FILE: Info.plist': 'INFOPLIST_FILE: '+str(source/'Info.plist'), 'Frameworks/IrisMarketCore.xcframework': str(stage/'IrisMarketCore.xcframework'), '$(PROJECT_DIR)/.build/headers': str(headers)}
    replacements['- path: ../shared/escrow'] = '- path: '+str(ROOT/'shared/escrow')
    for old, new in replacements.items(): text = text.replace(old, new)
    if platform == 'ios-arm64':
        push = release.ios_push_enabled(environment)
        filtering = release.ios_notification_filtering_enabled(environment)
        info = plistlib.loads((source/'Info.plist').read_bytes())
        info['MarketPushConfigured'] = 'YES' if push else 'NO'
        if push:
            info['UIBackgroundModes'] = ['remote-notification']
            info['MarketNotificationKeychainGroup'] = '$(AppIdentifierPrefix)to.iris.market.notifications'
            text = text.replace('CODE_SIGN_ENTITLEMENTS: NonPush.entitlements', 'CODE_SIGN_ENTITLEMENTS: Market.entitlements')
            dependency = '      - target: MarketNotificationService\n        embed: true\n'
            marker = '      - sdk: libsqlite3.tbd\n'
            release.require(marker in text, 'Expected iOS app framework dependencies')
            text = text.replace(marker, marker+dependency, 1)
            nse_info = plistlib.loads((source/'NotificationService/Info.plist').read_bytes())
            nse_info['MarketPushConfigured'] = 'YES'
            nse_info['MarketNotificationFilteringConfigured'] = 'YES' if filtering else 'NO'
            nse_info_path = stage/'NotificationService-Info.plist'
            with nse_info_path.open('xb') as stream: plistlib.dump(nse_info, stream)
            nse_info_path.chmod(0o600)
            text = text.replace('INFOPLIST_FILE: NotificationService/Info.plist', 'INFOPLIST_FILE: '+str(nse_info_path))
            if filtering:
                text = text.replace('CODE_SIGN_ENTITLEMENTS: NotificationService/NotificationService.entitlements', 'CODE_SIGN_ENTITLEMENTS: NotificationService/Filtering.entitlements')
        else:
            info.pop('UIBackgroundModes', None)
            info.pop('MarketNotificationKeychainGroup', None)
            # Retain the push target in source, but keep it out of this release.
            text, count = re.subn(r'^  MarketNotificationService:\n.*?(?=^  [A-Za-z0-9_]+:\n|\Z)', '', text, flags=re.MULTILINE | re.DOTALL)
            release.require(count == 1, 'Expected exactly one iOS notification target')
        info_path = stage/'Info.plist'
        with info_path.open('xb') as stream: plistlib.dump(info, stream)
        info_path.chmod(0o600)
        text = text.replace('INFOPLIST_FILE: '+str(source/'Info.plist'), 'INFOPLIST_FILE: '+str(info_path))
        paths = {
            '- path: NotificationService': '- path: '+str(source/'NotificationService'),
            'INFOPLIST_FILE: NotificationService/Info.plist': 'INFOPLIST_FILE: '+str(source/'NotificationService/Info.plist'),
            'CODE_SIGN_ENTITLEMENTS: Market.entitlements': 'CODE_SIGN_ENTITLEMENTS: '+str(source/'Market.entitlements'),
            'CODE_SIGN_ENTITLEMENTS: NonPush.entitlements': 'CODE_SIGN_ENTITLEMENTS: '+str(source/'NonPush.entitlements'),
            'CODE_SIGN_ENTITLEMENTS: NotificationService/NotificationService.entitlements': 'CODE_SIGN_ENTITLEMENTS: '+str(source/'NotificationService/NotificationService.entitlements'),
            'CODE_SIGN_ENTITLEMENTS: NotificationService/Filtering.entitlements': 'CODE_SIGN_ENTITLEMENTS: '+str(source/'NotificationService/Filtering.entitlements'),
            'CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]": Simulator.entitlements': 'CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]": '+str(source/'Simulator.entitlements'),
        }
        for old, new in paths.items(): text = text.replace(old, new)
        # Xcode command-line profile overrides apply to every target. Scope each
        # distribution profile in its own target, including the embedded NSE.
        profiles = [('IrisMarket', 'to.iris.market', 'MARKET_IOS_PROFILE_UUID')]
        if push: profiles.append(('MarketNotificationService', 'to.iris.market.NotificationService', 'MARKET_IOS_NSE_PROFILE_UUID'))
        for _, _, key in profiles: release.require(environment.get(key), 'Missing '+key)
        header, separator, targets = text.partition('\ntargets:\n')
        release.require(separator, 'Expected exactly one iOS signing target section')
        for target, bundle, key in profiles:
            pattern = r'(^  '+re.escape(target)+r':\n)(.*?)(?=^  [A-Za-z0-9_]+:\n|\Z)'
            matches = list(re.finditer(pattern, targets, re.MULTILINE | re.DOTALL))
            release.require(len(matches) == 1, 'Expected exactly one iOS signing target: '+target)
            match = matches[0]; block = match.group(0)
            identifier = 'PRODUCT_BUNDLE_IDENTIFIER: '+bundle+'\n'
            valid_identifier = identifier in block or (target == 'IrisMarket' and 'PRODUCT_BUNDLE_IDENTIFIER:' not in block and identifier in header)
            release.require(valid_identifier, 'Unexpected iOS bundle identifier: '+target)
            base = '    settings:\n      base:\n'
            release.require(block.count(base) == 1, 'Expected iOS target signing settings: '+target)
            block = block.replace(base, base+'        PROVISIONING_PROFILE_SPECIFIER: '+json.dumps(environment[key])+'\n')
            targets = targets[:match.start()]+block+targets[match.end():]
        text = header+separator+targets
    # Future source asset catalogs remain relative to the original platform tree.
    text = text.replace('- path: Assets.xcassets', '- path: '+str(source/'Assets.xcassets'))
    project = stage/'project.yml'; project.write_text(text); project.chmod(0o600)
    run([environment.get('MARKET_XCODEGEN', 'xcodegen'), 'generate', '--spec', project, '--project', stage], environment)
    return headers


def ios_signing_preflight(environment):
    """Verify exact App Store signing and every entitlement for the selected mode."""
    push = release.ios_push_enabled(environment)
    filtering = release.ios_notification_filtering_enabled(environment)
    team = environment.get('MARKET_APPLE_TEAM_ID', '')
    release.require(team, 'Missing MARKET_APPLE_TEAM_ID')
    directories = (Path.home()/'Library/MobileDevice/Provisioning Profiles',
                   Path.home()/'Library/Developer/Xcode/UserData/Provisioning Profiles')
    profiles = []
    for directory in directories:
        for path in directory.glob('*.mobileprovision'):
            try:
                raw = subprocess.check_output(['security', 'cms', '-D', '-i', str(path)], stderr=subprocess.DEVNULL)
                profiles.append(plistlib.loads(raw))
            except (subprocess.CalledProcessError, plistlib.InvalidFileException, ValueError):
                continue
    targets = [('MARKET_IOS_PROFILE_UUID', 'to.iris.market', 'Market.entitlements' if push else 'NonPush.entitlements')]
    if push: targets.append(('MARKET_IOS_NSE_PROFILE_UUID', 'to.iris.market.NotificationService', 'NotificationService/Filtering.entitlements' if filtering else 'NotificationService/NotificationService.entitlements'))
    for key, bundle, filename in targets:
        selected = environment.get(key)
        matches = [p for p in profiles if selected and selected in (p.get('UUID'), p.get('Name'))]
        release.require(len(matches) == 1, 'Install exactly one matching distribution profile for '+key)
        profile = matches[0]; allowed = profile.get('Entitlements', {})
        expiry = profile.get('ExpirationDate')
        release.require(isinstance(expiry, datetime.datetime) and expiry.replace(tzinfo=datetime.timezone.utc) > datetime.datetime.now(datetime.timezone.utc), 'Expired distribution profile for '+key)
        release.require(profile.get('TeamIdentifier') == [team] and allowed.get('com.apple.developer.team-identifier') == team, 'Distribution profile team mismatch for '+key)
        release.require(allowed.get('application-identifier') == team+'.'+bundle and allowed.get('get-task-allow') is False and not profile.get('ProvisionedDevices') and not profile.get('ProvisionsAllDevices'), 'Expected exact App Store distribution profile for '+key)
        requested = plistlib.loads((ROOT/'ios'/filename).read_bytes())
        for entitlement, value in requested.items():
            def expand(item):
                return item.replace('$(APS_ENVIRONMENT)', 'production').replace('$(AppIdentifierPrefix)', team+'.').replace('$(CFBundleIdentifier)', bundle) if isinstance(item, str) else item
            value = [expand(item) for item in value] if isinstance(value, list) else expand(value)
            permission = allowed.get(entitlement)
            if isinstance(value, list):
                valid = isinstance(permission, list) and all(any(isinstance(pattern, str) and fnmatch.fnmatchcase(item, pattern) for pattern in permission) for item in value)
            else:
                valid = permission == value
            release.require(valid, 'Distribution profile lacks required '+entitlement+' for '+key)


def build_ios(args, stage, cache, environment):
    release.require(sys.platform == 'darwin', 'iOS release requires macOS/Xcode')
    release.require((ROOT/'ios/Assets.xcassets/AppIcon.appiconset/Contents.json').is_file(), 'iOS distribution needs a reviewed AppIcon asset catalog')
    ios_signing_preflight(environment)
    bindings(stage, cache, environment, 'swift')
    environment.update(IPHONEOS_DEPLOYMENT_TARGET='16.0', CFLAGS_aarch64_apple_ios='-miphoneos-version-min=16.0', MARKET_APS_ENVIRONMENT='production')
    environment['CFLAGS_aarch64_apple_ios'] += ' '+ ' '.join(shlex.quote('-ffile-prefix-map='+str(path)+'='+virtual) for path, virtual in private_path_remaps(environment))
    sdk = Path(subprocess.check_output(['xcrun', '--sdk', 'iphoneos', '--show-sdk-path'], text=True).strip())
    release.require((sdk/'usr/lib/libsqlite3.tbd').is_file(), 'Selected iOS SDK lacks system SQLite')
    # libsqlite3-sys supports explicit system linkage even when another crate
    # enables its bundled feature. Never resolve a host Homebrew/pkg-config lib.
    ios_env = dict(environment)
    ios_env.update(LIBSQLITE3_SYS_USE_PKG_CONFIG='1', SQLITE3_NO_PKG_CONFIG='1',
                   SQLITE3_STATIC='0', SQLITE3_LIB_DIR=str(sdk/'usr/lib'), SQLITE3_INCLUDE_DIR=str(sdk/'usr/include'))
    ios_flags = ios_env.get('CARGO_ENCODED_RUSTFLAGS', '').split('\x1f') if ios_env.get('CARGO_ENCODED_RUSTFLAGS') else []
    ios_flags += ['-C', 'link-arg=-Wl,-install_name,@rpath/IrisMarketCoreFFI.framework/IrisMarketCoreFFI']
    ios_env['CARGO_ENCODED_RUSTFLAGS'] = '\x1f'.join(ios_flags)
    rust(ios_env, 'build', '--locked', '--release', '-p', 'iris-market-app', '--features', 'iris-market-app/cashu-wallet', '--target', 'aarch64-apple-ios')
    apple_headers(stage)
    marketing_version = args.tag[1:].split('-')[0]
    framework = apple_ios_framework(stage, cache/'aarch64-apple-ios/release/libiris_market_app.dylib', marketing_version, args.build_number, environment)
    run(['xcodebuild', '-create-xcframework', '-framework', framework, '-output', stage/'IrisMarketCore.xcframework'], environment)
    apple_project(stage, args.platform, environment)
    archive = stage/'IrisMarket.xcarchive'
    push = release.ios_push_enabled(environment)
    run(['xcodebuild', '-project', stage/'IrisMarket.xcodeproj', '-scheme', 'IrisMarket', '-configuration', 'Release', '-destination', 'generic/platform=iOS', '-archivePath', archive, '-derivedDataPath', environment.get('MARKET_IOS_RELEASE_DERIVED_DATA', ROOT/'ios/.build/ReleaseDerivedData'), '-jobs', '2', 'CODE_SIGN_STYLE=Manual', 'CODE_SIGN_IDENTITY='+environment['MARKET_IOS_SIGNING_IDENTITY'], 'DEVELOPMENT_TEAM='+environment['MARKET_APPLE_TEAM_ID'], 'MARKETING_VERSION='+marketing_version, 'CURRENT_PROJECT_VERSION='+str(args.build_number), 'MARKET_PUSH_CONFIGURED='+('YES' if push else 'NO'), 'archive'], environment)
    profiles = {'to.iris.market': environment['MARKET_IOS_PROFILE_UUID']}
    if push: profiles['to.iris.market.NotificationService'] = environment['MARKET_IOS_NSE_PROFILE_UUID']
    options = {'method': 'app-store-connect', 'destination': 'export', 'signingStyle': 'manual', 'teamID': environment['MARKET_APPLE_TEAM_ID'], 'signingCertificate': environment['MARKET_IOS_SIGNING_IDENTITY'], 'provisioningProfiles': profiles, 'testFlightInternalTestingOnly': True, 'uploadSymbols': False, 'manageAppVersionAndBuildNumber': False}
    export_options = stage/'ExportOptions.plist'
    with export_options.open('xb') as stream: plistlib.dump(options, stream)
    export_options.chmod(0o600)
    run(['xcodebuild', '-exportArchive', '-archivePath', archive, '-exportPath', stage/'export', '-exportOptionsPlist', export_options], environment)
    artifacts = list((stage/'export').glob('*.ipa'))
    release.require(len(artifacts) == 1, 'Expected exactly one exported IPA')
    shutil.copyfile(artifacts[0], args.output/release.asset_name(args.tag, args.platform))


def build_macos(args, stage, cache, environment):
    release.require(sys.platform == 'darwin', 'macOS release requires macOS/Xcode')
    environment['MACOSX_DEPLOYMENT_TARGET'] = '14.0'
    sdk = Path(subprocess.check_output(['xcrun', '--sdk', 'macosx', '--show-sdk-path'], text=True).strip())
    release.require((sdk/'usr/lib/libsqlite3.tbd').is_file(), 'Selected macOS SDK lacks system SQLite')
    environment.update(LIBSQLITE3_SYS_USE_PKG_CONFIG='1', SQLITE3_NO_PKG_CONFIG='1',
                       SQLITE3_STATIC='0', SQLITE3_LIB_DIR=str(sdk/'usr/lib'), SQLITE3_INCLUDE_DIR=str(sdk/'usr/include'))
    if bindings(stage, cache, environment, 'swift', target='aarch64-apple-darwin') != 'aarch64-apple-darwin':
        rust(environment, 'build', '--locked', '--release', '-p', 'iris-market-app', '--features', 'iris-market-app/cashu-wallet', '--target', 'aarch64-apple-darwin')
    apple_project(stage, args.platform, environment)
    derived = Path(environment.get('MARKET_MACOS_RELEASE_DERIVED_DATA', ROOT/'macos/.build/ReleaseDerivedData'))
    archive = stage/'IrisMarket.xcarchive'
    # Archive performs Xcode's normal install/strip/sign sequence. A plain build
    # retains linker debug-map paths in the app even with release optimization.
    run(['xcodebuild', '-project', stage/'IrisMarketMac.xcodeproj', '-scheme', 'IrisMarketMac', '-configuration', 'Release', '-sdk', 'macosx', '-destination', 'generic/platform=macOS', '-archivePath', archive, '-derivedDataPath', derived, '-jobs', '2', 'ARCHS=arm64', 'ONLY_ACTIVE_ARCH=YES', 'CODE_SIGN_STYLE=Manual', 'CODE_SIGN_IDENTITY='+environment['MARKET_MACOS_SIGNING_IDENTITY'], 'DEVELOPMENT_TEAM='+environment['MARKET_APPLE_TEAM_ID'], 'ENABLE_HARDENED_RUNTIME=YES', 'MARKET_MACOS_STATIC_LIB='+str(cache/'aarch64-apple-darwin/release/libiris_market_app.a'), 'MARKET_RELEASE_VERSION='+args.tag[1:], 'MARKETING_VERSION='+args.tag[1:].split('-')[0], 'CURRENT_PROJECT_VERSION='+str(args.build_number), 'archive'], environment)
    app = archive/'Products/Applications/IrisMarket.app'
    run(['codesign', '--verify', '--deep', '--strict', app], environment)
    entitlements = subprocess.check_output(['codesign', '--display', '--entitlements', '-', '--xml', app], env=environment, stderr=subprocess.DEVNULL)
    release.require(plistlib.loads(entitlements).get('com.apple.security.device.camera') is True,
                    'The signed Mac app must allow camera access for QR scanning')
    # Notarization/stapling and exact-archive runtime acceptance remain promotion gates.
    run(['ditto', '-c', '-k', '--sequesterRsrc', '--zlibCompressionLevel', '9', '--keepParent', app, args.output/release.asset_name(args.tag, args.platform)], environment)


def build_android(args, stage, cache, environment):
    release.require(sys.platform == 'linux', 'Pinned Android release inputs currently require Linux x64')
    release.require(args.android_inputs is not None, 'Android release requires --android-inputs with its verified installer receipt')
    android = release.read_json(args.android_inputs)
    release.require(android.get('passed') is True and android.get('sourceCommit') == args.commit and android.get('pinsSHA256') == release.sha256(ROOT/'scripts/android-release-inputs.json') and android.get('installerSHA256') == release.sha256(ROOT/'scripts/android-release-inputs.py') and android.get('rustReceiptSHA256') == release.sha256(args.inputs), 'Android input receipt does not match this source and Rust toolchain')
    work = args.android_inputs.resolve().parent
    sdk = work/'sdk'
    release.require(environment.get('ANDROID_HOME') == str(sdk) and environment.get('ANDROID_SDK_ROOT') == str(sdk), 'Android environment differs from verified SDK input')
    java = Path(environment.get('JAVA_HOME', ''))
    release.require(java.is_absolute() and java.is_relative_to(work/'jdk') and (java/'bin/java').is_file(), 'Java environment differs from verified JDK input')
    ndk = sdk/'ndk/28.2.13676358'
    release.require(ndk.is_dir() and (sdk/'platforms/android-36/android.jar').is_file(), 'Provision reviewed Android36 SDK and NDK28.2.13676358 inputs before building')
    release.require('Pkg.Revision = 28.2.13676358' in (ndk/'source.properties').read_text(), 'Unexpected Android NDK revision')
    release.require((ROOT/'android/gradle/wrapper/gradle-wrapper.jar').is_file(), 'Missing Gradle wrapper')
    release.require(release.sha256(ROOT/'android/gradle/wrapper/gradle-wrapper.jar') == 'b3a875ddc1f044746e1b1a55f645584505f4a10438c1afea9f15e92a7c42ec13', 'Gradle wrapper checksum mismatch')
    spec = importlib.util.spec_from_file_location("android_release_inputs", ROOT/"scripts/android-release-inputs.py")
    android_inputs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(android_inputs)
    android_inputs.prepare_web(work, android, environment, args.acquire_android_dependencies)
    bindings(stage, cache, environment, 'kotlin')
    host = 'darwin-x86_64' if sys.platform == 'darwin' else 'linux-x86_64'
    tools = ndk/'toolchains/llvm/prebuilt'/host/'bin'
    android_env = dict(environment)
    android_env.update(CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=str(tools/'aarch64-linux-android29-clang'), CC_aarch64_linux_android=str(tools/'aarch64-linux-android29-clang'), AR_aarch64_linux_android=str(tools/'llvm-ar'))
    android_flags = android_env.get('CARGO_ENCODED_RUSTFLAGS', '').split('\x1f') if android_env.get('CARGO_ENCODED_RUSTFLAGS') else []
    android_flags += ['-C', 'force-unwind-tables=no', '-C', 'link-arg=-Wl,--pack-dyn-relocs=android', '-C', 'link-arg=-Wl,--icf=safe']
    android_env['CARGO_ENCODED_RUSTFLAGS'] = '\x1f'.join(android_flags)
    rust(android_env, 'build', '--locked', '--release', '-p', 'iris-market-app', '--features', 'iris-market-app/cashu-wallet', '--target', 'aarch64-linux-android')
    jni = stage/'jniLibs/arm64-v8a'; jni.mkdir(parents=True)
    shutil.copyfile(cache/'aarch64-linux-android/release/libiris_market_app.so', jni/'libiris_market_app.so')
    environment.update(MARKET_ANDROID_BINDINGS_DIR=str(stage/'Bindings'), MARKET_ANDROID_JNI_DIR=str(stage/'jniLibs'), MARKET_RELEASE_VERSION=args.tag[1:], MARKET_ANDROID_VERSION_CODE=str(args.build_number), ANDROID_HOME=str(sdk))
    if args.unsigned_android: environment['MARKET_ANDROID_UNSIGNED_RELEASE'] = '1'
    else: environment.pop('MARKET_ANDROID_UNSIGNED_RELEASE', None)
    gradle = [ROOT/'android/gradlew', '-p', ROOT/'android', '--no-daemon', '--max-workers=2', '--dependency-verification', 'strict', ':app:assembleRelease']
    if args.acquire_android_dependencies: run(gradle, environment)
    run([*gradle, '--offline'], environment)
    apk = ROOT/'android/app/build/outputs/apk/release'/('app-release-unsigned.apk' if args.unsigned_android else 'app-release.apk')
    release.require(apk.is_file(), 'Expected release APK')
    apksigner = sdk/'build-tools/36.0.0/apksigner'
    release.require(apksigner.is_file(), 'Reviewed Android build-tools36.0.0 are required for signature verification')
    if not args.unsigned_android: run([apksigner, 'verify', apk], environment)
    run([sdk/'build-tools/36.0.0/zipalign', '-c', '-P', '16', '4', apk], environment)
    shutil.copyfile(apk, args.output/artifact_name(args))


def compact_asset_hashes(apk, generated):
    """Bind the generated offline search bundle to the bytes shipped in the APK."""
    # AAPT decompresses .gz assets. The app serves the gzip bytes from .bin.
    expected = {"index.html", "page.js", "worker.js", "topic-vectors.bin", "THIRD_PARTY_NOTICES.txt",
                "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm.bin"}
    prefix = "assets/compact-search/"
    hashes = {}
    with zipfile.ZipFile(apk) as archive:
        packaged = [entry.filename[len(prefix):] for entry in archive.infolist()
                    if entry.filename.startswith(prefix) and not entry.is_dir()]
        release.require(sorted(packaged) == sorted(expected), "Unexpected compact search APK assets")
        for name in sorted(expected):
            with archive.open(prefix + name) as stream:
                h = hashlib.sha256()
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    h.update(block)
                digest = h.hexdigest()
            release.require(digest == release.sha256(generated / name), "APK contains a stale compact search asset: " + name)
            hashes[name] = digest
    return hashes


def artifact_name(args):
    name = release.asset_name(args.tag, args.platform)
    return name.removesuffix('.apk')+'.unsigned.apk' if args.unsigned_android else name


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--platform', choices=('ios-arm64','macos-arm64','android-arm64'), required=True)
    parser.add_argument('--tag', required=True); parser.add_argument('--commit', required=True); parser.add_argument('--build-number', type=int, required=True)
    parser.add_argument('--android-inputs', type=Path); parser.add_argument('--inputs', type=Path, required=True); parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--unsigned-android', action='store_true', help='Build an explicitly nonpublishable Android signing handoff')
    parser.add_argument('--acquire-android-dependencies', action='store_true', help='Acquire locked npm and Gradle dependencies, then replay offline')
    args = parser.parse_args(); inputs = release.preflight(args.tag, args.commit, args.platform, args.inputs, args.build_number, args.unsigned_android)
    release.require(not args.acquire_android_dependencies or args.platform == 'android-arm64', 'Dependency acquisition only applies to Android')
    args.output = args.output.resolve(); args.output.mkdir(parents=True, exist_ok=True)
    release.require(not (args.output/artifact_name(args)).exists(), 'Never overwrite an existing release artifact')
    stage = args.output/(args.platform+'-staging'); stage.mkdir(mode=0o700, exist_ok=False)
    environment = release_environment(release.verified_environment(args.inputs, inputs))
    if args.platform in ('ios-arm64', 'macos-arm64'):
        generator = next((tool for tool in inputs.get('nativeTools', []) if tool.get('name') == 'xcodegen'), None)
        release.require(generator is not None, 'Apple release requires checksum-verified XcodeGen in its input receipt')
        environment['MARKET_XCODEGEN'] = generator['binary']
    cache = Path(environment.get('CARGO_TARGET_DIR', ROOT/'target')).resolve()
    environment['CARGO_TARGET_DIR'] = str(cache)
    {'ios-arm64':build_ios,'macos-arm64':build_macos,'android-arm64':build_android}[args.platform](args,stage,cache,environment)
    release.exact_source(args.tag,args.commit)
    artifact = args.output/artifact_name(args)
    verify_release_paths(artifact, environment)
    receipt = {'platform':args.platform,'asset':artifact.name,'tag':args.tag,'sourceCommit':args.commit,'sha256':release.sha256(artifact),'readyForPublication':False,'signed':not args.unsigned_android,'buildNumber':args.build_number,'inputsSHA256':release.sha256(args.inputs),'sourcePathPolicy':'home=/build/home; cargo=/build/cargo; source=/source/iris-market'}
    if args.platform == 'android-arm64':
        receipt['androidInputsSHA256'] = release.sha256(args.android_inputs)
        receipt['webLockSHA256'] = release.sha256(ROOT/'web/package-lock.json')
        receipt['compactSearchAssetsSHA256'] = compact_asset_hashes(artifact, ROOT/'android/app/build/generated/compactAssets/compact-search')
    if args.platform == 'ios-arm64':
        receipt['iosPushEnabled'] = release.ios_push_enabled(environment)
        receipt['iosNotificationFilteringEnabled'] = release.ios_notification_filtering_enabled(environment)
    (args.output/(artifact.name+'.build.json')).write_text(json.dumps(receipt,indent=2)+'\n')
    print(json.dumps(receipt))


if __name__ == '__main__':
    try: main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr); sys.exit(1)
