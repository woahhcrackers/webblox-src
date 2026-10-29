import collections
import pickle

old = pickle.load(open('old.idx', 'rb'))
new = pickle.load(open('new.idx', 'rb'))
m = pickle.load(open('map2.pkl', 'rb'))
votes = collections.defaultdict(collections.Counter)
for a, b in m.items():
    if a not in old or b not in new:
        continue
    oc, nc = old[a][3], new[b][3]
    if old[a][0] != new[b][0] or len(oc) != len(nc):
        continue
    for x, y in zip(oc, nc):
        votes[x][y] += 1
cm = {}
conflicts = 0
for x, c in votes.items():
    (y, n), = c.most_common(1)
    if n >= 1 and (len(c) == 1 or n >= 3 * sum(c.values()) // 4):
        cm[x] = y
    else:
        conflicts += 1
pickle.dump(cm, open('constmap.pkl', 'wb'))
print('consts mapped', len(cm), 'conflicts', conflicts)
