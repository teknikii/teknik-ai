# Reads a raw `adb exec-out screencap` (no -p): a header of 12 or 16 bytes (width, height, format[, colour space])
# and RGBA pixels. Prints the size, the share of pure black pixels (each channel under 8), the share of the
# app's own backgrounds and the most common colours, as key=value lines (android-smoke.sh, android-smoke-report.mjs).
import struct
import sys
from collections import Counter

data = open(sys.argv[1], 'rb').read()
w, h, fmt = struct.unpack('<III', data[:12])
n = w * h * 4
head = len(data) - n
if head not in (12, 16) or w == 0 or h == 0:
    print(f'error=unreadable screencap ({len(data)} bytes, {w}x{h})')
    sys.exit(0)
px = data[head:]
step = 7  # every 7th pixel is plenty
black = app_dark = app_light = total = 0
counts = Counter()
top_band = black_below_top = below_total = 0
for i in range(0, w * h, step):
    r, g, b = px[i * 4], px[i * 4 + 1], px[i * 4 + 2]
    total += 1
    y = i // w
    if r < 8 and g < 8 and b < 8:
        black += 1
        if y > h * 0.06:
            black_below_top += 1
    if y > h * 0.06:
        below_total += 1
    if abs(r - 0x0d) < 6 and abs(g - 0x1f) < 6 and abs(b - 0x1c) < 6:
        app_dark += 1
    if abs(r - 0xf4) < 6 and abs(g - 0xf7) < 6 and abs(b - 0xf6) < 6:
        app_light += 1
    counts[(r >> 3 << 3, g >> 3 << 3, b >> 3 << 3)] += 1
top = ', '.join(f'#{r:02x}{g:02x}{b:02x} {c * 100 // total}%' for (r, g, b), c in counts.most_common(5))
distinct = len(counts)
print(f'size={w}x{h}')
print(f'black={black / total:.3f}')
print(f'black_below_status={black_below_top / max(below_total, 1):.3f}')
print(f'app_dark_bg={app_dark / total:.3f}')
print(f'app_light_bg={app_light / total:.3f}')
print(f'distinct_colours={distinct}')
print(f'top={top}')
