#!/usr/bin/env python3
"""Cut the waits out of a recorded demo: still stretches beyond each caption's reading time are dropped, then the
whole cut is sped up to land near a target length.   python3 scripts/demo-cut.py <in.mp4> <out.mp4> [target seconds]"""
import subprocess, sys
src, dst = sys.argv[1], sys.argv[2]
target = float(sys.argv[3]) if len(sys.argv) > 3 else 245
FPS, READ, TAIL = 4, 5.0, 3  # samples a second; still seconds kept per caption; still samples kept before motion resumes

def frames(vf, size):
    raw = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', src, '-vf', vf, '-f', 'rawvideo', '-'], capture_output=True, check=True).stdout
    return [raw[i:i + size] for i in range(0, len(raw) - size + 1, size)]
def changed(a, b, thr):
    return sum(1 for x, y in zip(a, b) if abs(x - y) > thr)

cap = frames(f'fps={FPS},crop=1280:76:0:644,scale=320:19,format=gray', 320 * 19)    # the caption bar
body = frames(f'fps={FPS},crop=1280:640:0:0,scale=320:160,format=gray', 320 * 160)  # the page above it
n = min(len(cap), len(body))
keep, used = [True] * n, 0.0
for i in range(1, n):
    new_caption = changed(cap[i - 1], cap[i], 40) > 60
    if new_caption: used = 0.0
    if not new_caption and changed(body[i - 1], body[i], 25) < 20:
        used += 1 / FPS
        if used > READ: keep[i] = False
for i in range(1, n):
    if keep[i] and not keep[i - 1]:
        for j in range(max(0, i - TAIL), i): keep[j] = True
segs, start = [], None
for i in range(n + 1):
    on = i < n and keep[i]
    if on and start is None: start = i
    if not on and start is not None: segs.append((start / FPS, i / FPS)); start = None
kept = sum(b - a for a, b in segs)
speed = max(1.0, min(1.35, kept / target))
select = '+'.join(f'between(t,{a},{b - 0.001})' for a, b in segs)
subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', src, '-vf', f"select='{select}',setpts=N/FRAME_RATE/TB,setpts=PTS/{speed:.3f}", '-r', '25', '-an',
                '-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-pix_fmt', 'yuv420p', dst], check=True)
print(f'{n / FPS:.0f} s in, {kept:.0f} s after cutting waits, played at {speed:.2f}x: {kept / speed:.0f} s out')
