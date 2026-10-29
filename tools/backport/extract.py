import sys

src, out = sys.argv[1], sys.argv[2]
wanted = [int(x) for x in sys.argv[3:]]
d = open(src, 'rb').read()


def uleb(i):
    r = s = 0
    while True:
        b = d[i]
        i += 1
        r |= (b & 0x7f) << s
        s += 7
        if b < 0x80:
            return r, i


def enc(v):
    out = bytearray()
    while True:
        b = v & 0x7f
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


sections = []
i = 8
while i < len(d):
    sid = d[i]
    size, j = uleb(i + 1)
    sections.append((sid, j, j + size))
    i = j + size

imports = next(s for s in sections if s[0] == 2)
n, k = uleb(imports[1])
nfunc_imports = 0
for _ in range(n):
    l, k = uleb(k); k += l
    l, k = uleb(k); k += l
    kind = d[k]; k += 1
    if kind == 0:
        _, k = uleb(k); nfunc_imports += 1
    elif kind == 1:
        k += 1; fl = d[k]; k += 1; _, k = uleb(k)
        if fl & 1: _, k = uleb(k)
    elif kind == 2:
        fl = d[k]; k += 1; _, k = uleb(k)
        if fl & 1: _, k = uleb(k)
    elif kind == 3:
        k += 2
    elif kind == 4:
        k += 1; _, k = uleb(k)

funcs = next(s for s in sections if s[0] == 3)
count, k = uleb(funcs[1])
types = []
for _ in range(count):
    t, k = uleb(k)
    types.append(t)

code = next(s for s in sections if s[0] == 10)
count, k = uleb(code[1])
bodies = []
for idx in range(count):
    size, b = uleb(k)
    bodies.append(d[k:b + size])
    k = b + size

local = [w - nfunc_imports for w in wanted]
fsec = enc(len(local)) + b''.join(enc(types[x]) for x in local)
csec = enc(len(local)) + b''.join(bodies[x] for x in local)

parts = [d[:8]]
for sid, a, b in sections:
    if sid == 3:
        body = fsec
    elif sid == 10:
        body = csec
    elif sid in (7, 8, 9, 0, 11, 12):
        continue
    else:
        body = d[a:b]
    parts.append(bytes([sid]) + enc(len(body)) + body)
open(out, 'wb').write(b''.join(parts))
print('imports', nfunc_imports, 'extracted', wanted, '-> local', local)
