# Reads raw `adb exec-out screencap` files (no -p), one per screen (screen-<display id>.raw): an optional warning
# line, then a header of 12 or 16 bytes (width, height, format[, colour space]) and RGBA pixels. Picks the screen in
# use (the size given with --want WxH, else the one with the most colours) and prints its size, the share of pure
# black pixels (each channel under 8), the share of the app's own backgrounds and the most common colours, as
# key=value lines (android-smoke.sh, android-smoke-report.mjs).
import os
import struct
import sys
from collections import Counter

args = sys.argv[1:]
want = ''
if args[:1] == ['--want']:
    want, args = args[1], args[2:]


def load(path):
    data = open(path, 'rb').read()
    # screencap writes a warning line first on a device with several screens
    while data[:1] == b'[' and b'\n' in data[:400]:
        data = data[data.index(b'\n') + 1:]
    if len(data) < 16:
        return None
    w, h = struct.unpack('<II', data[:8])
    n = w * h * 4
    head = len(data) - n
    if head not in (12, 16) or w == 0 or h == 0:
        return None
    return w, h, data[head:]


def analyse(w, h, px):
    step = 7  # every 7th pixel is plenty
    black = app_dark = app_light = total = black_below = below = 0
    counts = Counter()
    for i in range(0, w * h, step):
        r, g, b = px[i * 4], px[i * 4 + 1], px[i * 4 + 2]
        total += 1
        low = i // w > h * 0.06  # below the status bar
        if low:
            below += 1
        if r < 8 and g < 8 and b < 8:
            black += 1
            if low:
                black_below += 1
        if abs(r - 0x0d) < 6 and abs(g - 0x1f) < 6 and abs(b - 0x1c) < 6:
            app_dark += 1
        if abs(r - 0xf4) < 6 and abs(g - 0xf7) < 6 and abs(b - 0xf6) < 6:
            app_light += 1
        counts[(r >> 3 << 3, g >> 3 << 3, b >> 3 << 3)] += 1
    return {
        'size': f'{w}x{h}',
        'black': f'{black / total:.3f}',
        'black_below_status': f'{black_below / max(below, 1):.3f}',
        'app_dark_bg': f'{app_dark / total:.3f}',
        'app_light_bg': f'{app_light / total:.3f}',
        'distinct_colours': len(counts),
        'top': ', '.join(f'#{r:02x}{g:02x}{b:02x} {c * 100 // total}%' for (r, g, b), c in counts.most_common(5)),
    }


shots = []
for path in args:
    name = os.path.basename(path)
    display = name[len('screen-'):-len('.raw')] if name.startswith('screen-') and name.endswith('.raw') else name
    got = load(path)
    if got:
        shots.append((display, analyse(*got)))
if not shots:
    print(f'error=no readable screencap ({", ".join(f"{os.path.basename(p)} {os.path.getsize(p)} bytes" for p in args)})')
    sys.exit(0)
match = [s for s in shots if s[1]['size'] == want]
display, best = (match or sorted(shots, key=lambda s: -s[1]['distinct_colours']))[0]
print(f'display={display}')
for k, v in best.items():
    print(f'{k}={v}')
print('screens=' + '; '.join(f'{d} {s["size"]} black {s["black"]}' for d, s in shots))
