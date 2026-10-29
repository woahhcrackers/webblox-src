import json
import pickle
import re
import struct
import sys

old = pickle.load(open('old.idx', 'rb'))
new = pickle.load(open('new.idx', 'rb'))
fmap = pickle.load(open('map2.pkl', 'rb'))
cm = pickle.load(open('constmap2.pkl', 'rb'))
W = {v: pickle.load(open(f'{v}.watidx', 'rb')) for v in ['old', 'new']}
I = {v: pickle.load(open(f'{v}.img', 'rb')) for v in ['old', 'new']}
E = {v: pickle.load(open(f'{v}.elem', 'rb')) for v in ['old', 'new']}

fmap.update({162694: 164270, 918: 1659, 50269: 51368})
TRUSTED = {162694}
MUT_BASE = 24203936 + 2048
for _c in range(21790064, 21790160, 4):
    cm.setdefault(_c, MUT_BASE + (_c - 21790064))
SUPPORT = pickle.load(open('support.pkl', 'rb'))
cm.update({2901554: 2894530, 20833920: 17817724, 8803436: 7889176, 8806876: 7894244, 8806744: 7894304, 8806804: 7894088, 9105828: 8193204})
DROP_CALLS = {150980}
FNPTR_CONSTS = {(3999, 3641)}
REPLACE = {4035: 4835, 4071: 4689, 4172: 4727, 4177: 4764, 4198: 4696, 4199: 4784}
OLD_DATA_HI = 27222160

new_types = {}
for t in W['new']['types']:
    m = re.match(r'\(type \(;(\d+);\) (.*)\)$', t)
    new_types.setdefault(m.group(2), int(m.group(1)))
old_types = {}
for t in W['old']['types']:
    m = re.match(r'\(type \(;(\d+);\) (.*)\)$', t)
    old_types[int(m.group(1))] = m.group(2)
for k, sig in list(old_types.items()):
    if sig not in new_types:
        print('type missing in new:', k, sig)


def old_text(f):
    with open('old.wat', 'rb') as fh:
        fh.seek(W['old']['offs'][f])
        out = []
        first = True
        for ln in fh:
            if not first and ln.startswith(b'  (') and not ln.startswith(b'   '):
                break
            first = False
            out.append(ln.decode())
        return out


def rd(v, a, n=4):
    o = a - I[v]['lo']
    return I[v]['img'][o:o + n] if 0 <= o and o + n <= len(I[v]['img']) else None


def cstr(v, a):
    o = a - I[v]['lo']
    img = I[v]['img']
    if not (0 < o < len(img)):
        return None
    e = img.find(b'\0', o)
    s = img[o:e]
    if 0 < len(s) < 4096 and all(32 <= c < 127 or c in (9, 10, 13) for c in s):
        return s
    return None


new_tidx = {}
for i, f in enumerate(E['new']['funcs']):
    new_tidx.setdefault(f, i + E['new']['base'])

appended = []
newidx = {}
next_func = len(W['new']['offs']) + 273
next_table = E['new']['base'] + len(E['new']['funcs'])
table_add = []
data_objects = {}
needs = []
unresolved = []
ported_text = {}


IMPORTS = pickle.load(open('importmap.pkl', 'rb'))


def new_index_for(f):
    if f < 273:
        return IMPORTS[f]
    if f in REPLACE:
        return REPLACE[f]
    if f in fmap and (old[f][0] == new[fmap[f]][0] or f in TRUSTED or SUPPORT.get(f, 0) >= 3):
        return fmap[f]
    if f in newidx:
        return newidx[f]
    global next_func
    newidx[f] = next_func
    next_func += 1
    appended.append(f)
    needs.append(f)
    return newidx[f]


def table_index_for_old(t):
    f = E['old']['funcs'][t - E['old']['base']]
    nf = new_index_for(f)
    if nf in new_tidx:
        return new_tidx[nf]
    global next_table
    new_tidx[nf] = next_table
    table_add.append(nf)
    next_table += 1
    return new_tidx[nf]


def is_old_tidx(w):
    return E['old']['base'] <= w < E['old']['base'] + len(E['old']['funcs'])


def data_object(c):
    if c in data_objects:
        return data_objects[c]['new']
    base = c & ~3
    tag = c & 3
    words = []
    for k in range(64):
        w = struct.unpack('<I', rd('old', base + 4 * k))[0]
        if w != 0 and not is_old_tidx(w):
            break
        words.append(w)
    while len(words) > 2 and words[-1] == 0 and words[-2] == 0:
        words.pop()
    out = []
    for w in words:
        if w == 0:
            out.append(0)
        elif is_old_tidx(w):
            out.append(('T', w))
        elif w in cm:
            out.append(cm[w])
        else:
            out.append(('?', w))
    data_objects[c] = {'base': base, 'tag': tag, 'words': out, 'new': None}
    return None


def map_const(c, fn):
    if c in cm:
        return cm[c]
    if c == 21790028:
        data_objects.setdefault(('raw', c), {'raw': b'ingame' + bytes(5) + bytes([6]), 'new': None})
        return ('R', c)
    if c < 65536 or c >= OLD_DATA_HI or c < 0:
        return c
    s = cstr('old', c)
    if s is not None:
        img = I['new']['img']
        p = img.find(b'\0' + s + b'\0')
        if p >= 0:
            return p + 1 + I['new']['lo']
        data_objects.setdefault(('str', c), {'str': s, 'new': None})
        return ('S', c)
    b = rd('old', c & ~3, 4)
    if b is not None and is_old_tidx(struct.unpack('<I', b)[0]):
        data_object(c)
        return ('D', c)
    unresolved.append((fn, c))
    return ('U', c)


call_re = re.compile(r'^(\s*)call (\d+)$')
const_re = re.compile(r'^(\s*)(i32|i64)\.const (-?\d+)$')
type_re = re.compile(r'\(type (\d+)\)')


def port(f):
    lines = old_text(f)
    out = []
    for ln in lines:
        s = ln.rstrip('\n')
        m = call_re.match(s)
        if m:
            callee = int(m.group(2))
            if callee in DROP_CALLS:
                continue
            out.append(f'{m.group(1)}call {new_index_for(callee)}')
            continue
        m = const_re.match(s)
        if m:
            v = int(m.group(3))
            if (f, v) in FNPTR_CONSTS:
                out.append(f'{m.group(1)}{m.group(2)}.const {table_index_for_old(v)}')
                continue
            nv = map_const(v, f)
            out.append((m.group(1), m.group(2), nv) if isinstance(nv, tuple) else f'{m.group(1)}{m.group(2)}.const {nv}')
            continue
        s = type_re.sub(lambda mm: '(type ' + str(new_types[old_types[int(mm.group(1))]]) + ')', s)
        if re.search(r'\b(ref\.func|table\.|memory\.init|data\.drop|elem\.drop)\b', s):
            unresolved.append((f, 'instr:' + s.strip()))
        out.append(s)
    out[0] = re.sub(r'\(func \(;\d+;\)', '(func', out[0])
    ported_text[f] = out


for f in REPLACE:
    needs.append(f)
done = set()
while needs:
    f = needs.pop()
    if f in done:
        continue
    done.add(f)
    port(f)
    for c, obj in list(data_objects.items()):
        if isinstance(c, int) and obj.get('new') is None and not obj.get('scanned'):
            obj['scanned'] = True
            obj['words'] = [('T2', table_index_for_old(w[1])) if isinstance(w, tuple) and w[0] == 'T' else w for w in obj['words']]

print('ported', len(done), 'replace', len(REPLACE), 'appended', len(appended), appended)
print('table adds', len(table_add), table_add)
print('data objects', len(data_objects))
for c, o in data_objects.items():
    print('  ', c, o.get('words', o.get('str', b'')[:60]))
print('unresolved', unresolved)
pickle.dump({'ported_text': ported_text, 'appended': appended, 'newidx': newidx, 'table_add': table_add,
             'data_objects': data_objects, 'replace': REPLACE, 'next_func': next_func, 'next_table': next_table,
             'new_tidx_added': {f: new_tidx[f] for f in table_add}}, open('portplan.pkl', 'wb'))
