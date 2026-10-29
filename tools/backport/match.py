import collections
import pickle
import sys

old = pickle.load(open('old.idx', 'rb'))
new = pickle.load(open('new.idx', 'rb'))

by_hash_old = collections.defaultdict(list)
by_hash_new = collections.defaultdict(list)
for k, v in old.items():
    by_hash_old[v[0]].append(k)
for k, v in new.items():
    by_hash_new[v[0]].append(k)

m = {}
for h, olds in by_hash_old.items():
    news = by_hash_new.get(h)
    if news and len(olds) == 1 and len(news) == 1:
        m[olds[0]] = news[0]
print('unique hash matches', len(m))

changed = True
rounds = 0
while changed and rounds < 20:
    changed = False
    rounds += 1
    added = 0
    used = set(m.values())
    for o, n in list(m.items()):
        oc, nc = old[o][2], new[n][2]
        if len(oc) != len(nc):
            continue
        for a, b in zip(oc, nc):
            if a in m or b in used:
                continue
            if a in old and b in new and (old[a][0] == new[b][0] or (old[a][1] == new[b][1] and abs(old[a][4] - new[b][4]) <= max(3, old[a][4] // 20))):
                m[a] = b
                used.add(b)
                added += 1
                changed = True
    print('round', rounds, 'added', added, 'total', len(m))

pickle.dump(m, open('map.pkl', 'wb'))

entries = [int(x) for x in sys.argv[1:]]
seen = set()
missing = []
stack = list(entries)
while stack:
    f = stack.pop()
    if f in seen or f not in old:
        continue
    seen.add(f)
    if f in m and f not in entries:
        continue
    if f not in entries:
        missing.append(f)
    stack.extend(old[f][2])
print('closure from entries', entries, 'needs porting:', len(missing))
print(sorted(missing)[:200])
print('lines to port', sum(old[f][4] for f in missing) + sum(old[f][4] for f in entries))
