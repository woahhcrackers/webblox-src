import collections
import difflib
import pickle
import struct

old = pickle.load(open('old.idx', 'rb'))
new = pickle.load(open('new.idx', 'rb'))
m = pickle.load(open('map2.pkl', 'rb'))
cm = pickle.load(open('constmap.pkl', 'rb'))
I = {v: pickle.load(open(f'{v}.img', 'rb')) for v in ['old', 'new']}
E = {v: pickle.load(open(f'{v}.elem', 'rb')) for v in ['old', 'new']}

votes = collections.defaultdict(collections.Counter)
for a, b in m.items():
    if a not in old or b not in new or old[a][0] == new[b][0]:
        continue
    oc, nc = old[a][3], new[b][3]
    if not oc or not nc:
        continue
    key_o = [cm.get(x, ('u', x)) for x in oc]
    sq = difflib.SequenceMatcher(None, key_o, nc, autojunk=False)
    ops = sq.get_opcodes()
    for tag, i1, i2, j1, j2 in ops:
        if tag == 'replace' and i2 - i1 == j2 - j1:
            for x, y in zip(oc[i1:i2], nc[j1:j2]):
                if x not in cm:
                    votes[x][y] += 1
    if len(oc) == len(nc):
        for x, y in zip(oc, nc):
            if x not in cm:
                votes[x][y] += 1

added = 0
for x, c in votes.items():
    (y, n), = c.most_common(1)
    if n >= 2 and n >= 0.7 * sum(c.values()):
        cm[x] = y
        added += 1
print('vote mapped', added)


def cstr(v, a):
    o = a - I[v]['lo']
    img = I[v]['img']
    if o <= 0 or o >= len(img):
        return None
    e = img.find(b'\0', o)
    if e < 0 or e - o > 4000 or e == o:
        return None
    s = img[o:e]
    if all(32 <= ch < 127 or ch in (9, 10, 13) for ch in s):
        return s
    return None


def find_str(s):
    img = I['new']['img']
    lo = I['new']['lo']
    p = img.find(b'\0' + s + b'\0')
    hits = []
    while p >= 0 and len(hits) < 3:
        hits.append(p + 1 + lo)
        p = img.find(b'\0' + s + b'\0', p + 1)
    return hits


def substr_in_new(v, a):
    o = a - I[v]['lo']
    img = I[v]['img']
    st = img.rfind(b'\0', 0, o) + 1
    full = cstr(v, st + I[v]['lo'])
    if full is None:
        return None
    hits = find_str(full)
    if len(hits) == 1:
        return hits[0] + (o - st)
    return None


port = [4172, 4035, 4070, 4071, 4177, 4160, 4181, 4208, 4229, 4249, 50273, 150980]
allc = set()
for f in port:
    allc.update(old[f][3])
for x in sorted(allc):
    if x in cm:
        continue
    s = cstr('old', x)
    if s is not None:
        hits = find_str(s)
        if len(hits) == 1:
            cm[x] = hits[0]
            continue
    y = substr_in_new('old', x)
    if y is not None:
        cm[x] = y
pickle.dump(cm, open('constmap2.pkl', 'wb'))
left = [x for x in sorted(allc) if x not in cm]
print('left', len(left))
for x in left:
    s = cstr('old', x)
    print(x, repr(s[:80]) if s else '', 'votes', votes.get(x, {}).most_common(3) if x in votes else '')
