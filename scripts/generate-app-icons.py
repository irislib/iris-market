#!/usr/bin/env python3
"""Render the existing Market SVG into checked-in Apple and Android app icons.

Local authoring inputs: Python 3, Pillow 11.3.0 and librsvg/rsvg-convert 2.63.3.
No downloads or build-time generation. Native builds consume committed assets.
Use --check to validate every icon slot without regenerating its images.
"""
from __future__ import annotations

import argparse
import io
import json
from pathlib import Path
import subprocess
import xml.etree.ElementTree as ET

from PIL import Image, __version__ as PILLOW_VERSION

ROOT = Path(__file__).resolve().parent.parent
BACKGROUND = '#050507'
INFO = {'version': 1, 'author': 'xcode'}
IOS_SLOTS = [('iphone', size, scale) for size in (20, 29, 40, 60) for scale in (2, 3)] + [
    ('ipad', size, scale) for size in (20, 29, 40, 76) for scale in (1, 2)
] + [('ipad', 83.5, 2), ('ios-marketing', 1024, 1)]
MAC_SLOTS = [('mac', size, scale) for size in (16, 32, 128, 256, 512) for scale in (1, 2)]
ANDROID_DENSITIES = [('mdpi', 48), ('hdpi', 72), ('xhdpi', 96), ('xxhdpi', 144), ('xxxhdpi', 192)]
ANDROID_ADAPTIVE_XML = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
    '    <background android:drawable="@color/ic_launcher_background" />\n'
    '    <foreground android:drawable="@mipmap/ic_launcher_foreground" />\n'
    '    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />\n'
    '</adaptive-icon>\n'
)
ANDROID_BACKGROUND_XML = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<resources>\n'
    f'    <color name="ic_launcher_background">{BACKGROUND}</color>\n'
    '</resources>\n'
)


def catalog(platform: str, slots: list[tuple]) -> dict:
    return {'images': [{'size': f'{size}x{size}', 'idiom': idiom, 'filename': f'Icon-{round(size * scale)}.png', 'scale': f'{scale}x'} for idiom, size, scale in slots], 'info': INFO}


def source_svg(platform: str) -> bytes:
    source = ET.parse(ROOT / 'web/icon.svg').getroot()
    if source.get('viewBox') != '0 0 64 64':
        raise ValueError('Review the icon layout after changing the source viewBox.')
    # Reuse the source geometry and gradient, without an independent logo copy.
    logo = ''.join(ET.tostring(child, encoding='unicode') for child in source)
    if platform == 'ios':
        canvas = f'<rect width="1024" height="1024" fill="{BACKGROUND}"/>'
        transform = 'translate(96 96) scale(13)'
    elif platform == 'macos':
        canvas = f'<rect x="100" y="100" width="824" height="824" rx="184" fill="{BACKGROUND}"/>'
        transform = 'translate(144 144) scale(11.5)'
    elif platform == 'android-foreground':
        # 108dp adaptive canvas: visible mask is 72dp (radius 36dp), safe zone is 66dp (radius 33dp).
        # Scaling the 64-unit logo to 60 units (margin 24dp) keeps arrow tips at 28.8dp radius,
        # matching the iOS proportion inside the visible circle while staying inside the safe zone.
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 108 108">'
            f'<g transform="translate(24 24) scale(0.9375)">{logo}</g></svg>'
        ).encode()
    elif platform == 'android-round':
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 72 72">'
            f'<circle cx="36" cy="36" r="36" fill="{BACKGROUND}"/>'
            f'<g transform="translate(6 6) scale(0.9375)">{logo}</g></svg>'
        ).encode()
    else:
        raise ValueError(f'Unknown icon platform: {platform}')
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">{canvas}<g transform="{transform}">{logo}</g></svg>'.encode()


def android_monochrome_xml() -> str:
    source = ET.parse(ROOT / 'web/icon.svg').getroot()
    if source.get('viewBox') != '0 0 64 64':
        raise ValueError('Review the icon layout after changing the source viewBox.')
    paths = [
        node.get('d')
        for node in source.findall('.//{http://www.w3.org/2000/svg}clipPath/{http://www.w3.org/2000/svg}path')
        if node.get('d')
    ]
    if not paths:
        raise ValueError('Expected arrow clip paths in web/icon.svg.')
    body = '\n'.join(f'        <path android:fillColor="#FFFFFF" android:pathData="{d}" />' for d in paths)
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:width="108dp"\n'
        '    android:height="108dp"\n'
        '    android:viewportWidth="108"\n'
        '    android:viewportHeight="108">\n'
        '    <group\n'
        '        android:translateX="24"\n'
        '        android:translateY="24"\n'
        '        android:scaleX="0.9375"\n'
        '        android:scaleY="0.9375">\n'
        f'{body}\n'
        '    </group>\n'
        '</vector>\n'
    )


def _render_png(svg: bytes, pixels: int, mode: str, dest: Path) -> None:
    png = subprocess.check_output(['rsvg-convert', '--width', str(pixels), '--height', str(pixels)], input=svg)
    with Image.open(io.BytesIO(png)) as image:
        image.convert(mode).save(dest, format='PNG', optimize=False, compress_level=9)


def generate() -> None:
    if PILLOW_VERSION != '11.3.0':
        raise RuntimeError('Use reviewed Pillow 11.3.0 for regeneration; release builds do not need Pillow.')
    version = subprocess.check_output(['rsvg-convert', '--version'], text=True).splitlines()[0]
    if version != 'rsvg-convert version 2.63.3':
        raise RuntimeError('Use reviewed rsvg-convert 2.63.3 for regeneration.')
    for platform, slots in [('ios', IOS_SLOTS), ('macos', MAC_SLOTS)]:
        assets = ROOT / platform / 'Assets.xcassets'
        icons = assets / 'AppIcon.appiconset'
        icons.mkdir(parents=True, exist_ok=True)
        value = catalog(platform, slots)
        (assets / 'Contents.json').write_text(json.dumps({'info': INFO}, indent=2) + '\n')
        (icons / 'Contents.json').write_text(json.dumps(value, indent=2) + '\n')
        svg = source_svg(platform)
        for pixels in sorted({round(size * scale) for _, size, scale in slots}):
            _render_png(svg, pixels, 'RGB' if platform == 'ios' else 'RGBA', icons / f'Icon-{pixels}.png')

    android_res = ROOT / 'android/app/src/main/res'
    (android_res / 'values').mkdir(parents=True, exist_ok=True)
    (android_res / 'values/ic_launcher_background.xml').write_text(ANDROID_BACKGROUND_XML)
    anydpi = android_res / 'mipmap-anydpi-v26'
    anydpi.mkdir(parents=True, exist_ok=True)
    (anydpi / 'ic_launcher.xml').write_text(ANDROID_ADAPTIVE_XML)
    (anydpi / 'ic_launcher_round.xml').write_text(ANDROID_ADAPTIVE_XML)
    (android_res / 'drawable').mkdir(parents=True, exist_ok=True)
    (android_res / 'drawable/ic_launcher_monochrome.xml').write_text(android_monochrome_xml())

    legacy_svg = source_svg('ios')
    round_svg = source_svg('android-round')
    foreground_svg = source_svg('android-foreground')
    for density, legacy_px in ANDROID_DENSITIES:
        bucket = android_res / f'mipmap-{density}'
        bucket.mkdir(parents=True, exist_ok=True)
        foreground_px = legacy_px * 9 // 4
        _render_png(legacy_svg, legacy_px, 'RGB', bucket / 'ic_launcher.png')
        _render_png(round_svg, legacy_px, 'RGBA', bucket / 'ic_launcher_round.png')
        _render_png(foreground_svg, foreground_px, 'RGBA', bucket / 'ic_launcher_foreground.png')


def check() -> None:
    files, retained = set(), 0
    for platform, slots in [('ios', IOS_SLOTS), ('macos', MAC_SLOTS)]:
        icons = ROOT / platform / 'Assets.xcassets/AppIcon.appiconset'
        value = json.loads((icons / 'Contents.json').read_text())
        if value != catalog(platform, slots):
            raise ValueError(f'{platform} icon catalog slots do not match the reviewed set.')
        for item in value['images']:
            path = icons / item['filename']
            pixels = round(float(item['size'].split('x')[0]) * int(item['scale'][0]))
            with Image.open(path) as image:
                if image.format != 'PNG' or image.size != (pixels, pixels):
                    raise ValueError(f'Wrong image size or format: {path.name}')
                if platform == 'ios' and image.mode != 'RGB':
                    raise ValueError('iOS icons must be opaque RGB images without an alpha channel.')
                if platform == 'macos' and (image.mode != 'RGBA' or image.getpixel((0, 0))[3] != 0):
                    raise ValueError('macOS icons must preserve the transparent tile margin.')
            if path not in files:
                files.add(path); retained += path.stat().st_size

    android_res = ROOT / 'android/app/src/main/res'
    if (android_res / 'drawable/ic_launcher.xml').exists():
        raise ValueError('Remove legacy non-adaptive drawable/ic_launcher.xml; use mipmap adaptive icons.')
    if (android_res / 'values/ic_launcher_background.xml').read_text() != ANDROID_BACKGROUND_XML:
        raise ValueError('Android launcher background color does not match the reviewed value.')
    for name in ('ic_launcher.xml', 'ic_launcher_round.xml'):
        if (android_res / 'mipmap-anydpi-v26' / name).read_text() != ANDROID_ADAPTIVE_XML:
            raise ValueError(f'Android adaptive icon {name} does not match the reviewed definition.')
    if (android_res / 'drawable/ic_launcher_monochrome.xml').read_text() != android_monochrome_xml():
        raise ValueError('Android monochrome icon does not match web/icon.svg.')
    for density, legacy_px in ANDROID_DENSITIES:
        bucket = android_res / f'mipmap-{density}'
        foreground_px = legacy_px * 9 // 4
        for name, expected_px, expected_mode, transparent_corner in (
            ('ic_launcher.png', legacy_px, 'RGB', False),
            ('ic_launcher_round.png', legacy_px, 'RGBA', True),
            ('ic_launcher_foreground.png', foreground_px, 'RGBA', True),
        ):
            path = bucket / name
            with Image.open(path) as image:
                if image.format != 'PNG' or image.size != (expected_px, expected_px):
                    raise ValueError(f'Wrong Android icon size or format: {path}')
                if image.mode != expected_mode:
                    raise ValueError(f'Wrong Android icon mode ({image.mode}): {path}')
                if transparent_corner and image.getpixel((0, 0))[3] != 0:
                    raise ValueError(f'Android icon must keep transparent corners: {path}')
            files.add(path); retained += path.stat().st_size

    print(f'Validated {len(IOS_SLOTS) + len(MAC_SLOTS)} Apple slots and {len(ANDROID_DENSITIES) * 3} Android PNGs ({len(files)} PNG files, {retained:,} bytes).')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    if not args.check:
        generate()
    check()
