import pickle
import sys

path, out = sys.argv[1], sys.argv[2]
d = open(path, 'rb').read()


def uleb(i):
    r = s = 0
    while True:
        b = d[i]; i += 1; r |= (b & 0x7f) << s; s += 7
        if b < 0x80:
            return r, i


def sleb(i):
    r = s = 0
    while True:
        b = d[i]; i += 1; r |= (b & 0x7f) << s; s += 7
        if b < 0x80:
            if b & 0x40:
                r -= 1 << s
            return r, i


sections = {}
i = 8
while i < len(d):
    sid = d[i]; size, j = uleb(i + 1)
    sections.setdefault(sid, []).append((j, j + size)); i = j + size

ds, de = sections[11][0]
count, i = uleb(ds)
segs = []
for _ in range(count):
    flag, i = uleb(i)
    off = None
    if flag == 0:
        off, i = sleb(i + 1); i += 1
    elif flag == 2:
        _, i = uleb(i); off, i = sleb(i + 1); i += 1
    size, i = uleb(i)
    segs.append([off, i, size]); i += size

cs, ce = sections[10][0]
k = cs
while True:
    k = d.find(b'\xfc\x08', k, ce)
    if k < 0:
        break
    seg, m = uleb(k + 2)
    if d[m] == 0 and seg < len(segs) and segs[seg][0] is None:
        back = d[max(cs, k - 24):k]
        consts = []
        p = 0
        while p < len(back):
            if back[p] == 0x41:
                try:
                    v, q = sleb(max(cs, k - 24) + p + 1)
                    consts.append((v, q))
                except IndexError:
                    pass
            p += 1
        chain = [c for c in consts if c[1] <= k]
        if len(chain) >= 3:
            segs[seg][0] = chain[-3][0]
    k += 2

lo = min(s[0] for s in segs if s[0] is not None)
hi = max(s[0] + s[2] for s in segs if s[0] is not None)
img = bytearray(hi - lo)
for off, start, size in segs:
    if off is not None:
        img[off - lo:off - lo + size] = d[start:start + size]
pickle.dump({'lo': lo, 'img': bytes(img), 'segs': [(o, s) for o, _, s in segs]}, open(out, 'wb'))
print('image', lo, hi, len(segs), 'unresolved', sum(1 for s in segs if s[0] is None))
