import collections
import pickle
import struct

old = pickle.load(open('old.idx', 'rb'))
new = pickle.load(open('new.idx', 'rb'))
m = pickle.load(open('map.pkl', 'rb'))
E = {v: pickle.load(open(f'{v}.elem', 'rb')) for v in ['old', 'new']}
I = {v: pickle.load(open(f'{v}.img', 'rb')) for v in ['old', 'new']}


def fn(v, t):
    i = t - E[v]['base']
    return E[v]['funcs'][i] if 0 <= i < len(E[v]['funcs']) else None


def rd(v, a):
    o = a - I[v]['lo']
    if o < 0 or o + 4 > len(I[v]['img']):
        return None
    return struct.unpack('<I', I[v]['img'][o:o + 4])[0]


def similar(a, b):
    return old[a][1] == new[b][1] and abs(old[a][4] - new[b][4]) <= max(6, old[a][4] // 6)


def add_vtable(old_base, new_base, slots):
    n = 0
    used = set(m.values())
    for k in range(-slots, slots):
        to, tn = rd('old', old_base + 4 * k), rd('new', new_base + 4 * k)
        if to is None or tn is None:
            continue
        a, b = fn('old', to), fn('new', tn)
        if a is None or b is None or a in m or b in used:
            continue
        if similar(a, b):
            m[a] = b
            used.add(b)
            n += 1
    return n


print('vtable pairs added', add_vtable(2900796 + 4 * 60, 2893924, 200))


def propagate():
    total = 0
    for _ in range(30):
        added = 0
        used = set(m.values())
        for o, n in list(m.items()):
            oc, nc = old[o][2], new[n][2]
            if len(oc) == len(nc):
                pairs = zip(oc, nc)
            else:
                pairs = []
                sm = collections.Counter(oc)
                if abs(len(oc) - len(nc)) <= 3:
                    import difflib
                    sq = difflib.SequenceMatcher(None, [old[c][1] if c in old else 'imp' for c in oc], [new[c][1] if c in new else 'imp' for c in nc], autojunk=False)
                    for tag, i1, i2, j1, j2 in sq.get_opcodes():
                        if tag == 'equal':
                            pairs.extend(zip(oc[i1:i2], nc[j1:j2]))
            for a, b in pairs:
                if a in m or b in used or a not in old or b not in new:
                    continue
                if old[a][0] == new[b][0] or similar(a, b):
                    m[a] = b
                    used.add(b)
                    added += 1
        total += added
        if not added:
            break
    return total


print('propagated', propagate(), 'total', len(m))
pickle.dump(m, open('map2.pkl', 'wb'))

entries = {4172: 4727, 4035: 4835, 4070: 4697, 4071: 4689, 4177: 4764}
for a, b in entries.items():
    print('entry', a, '->', b, 'types', old[a][1] == new[b][1], old[a][1])
seen = set()
missing = []
stack = list(entries)
while stack:
    f = stack.pop()
    if f in seen or f not in old:
        continue
    seen.add(f)
    if f not in entries:
        if f in m:
            continue
        missing.append(f)
    stack.extend(old[f][2])
print('needs porting', len(missing), sorted(missing))
print('lines', sum(old[f][4] for f in missing) + sum(old[f][4] for f in entries))
pickle.dump({'entries': entries, 'missing': missing}, open('port.pkl', 'wb'))
