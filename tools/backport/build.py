import pickle
import re
import struct
import subprocess
import sys

SRC = 'new/WebClient.wasm'
OUT = sys.argv[1] if len(sys.argv) > 1 else 'built.wasm'
BASE = 24203936
RESERVE = 4096
SBRK_WORD = 8506052
APP_GETTER = 4863
MAIN = 489
P = pickle.load(open('portplan.pkl', 'rb'))
W = pickle.load(open('new.watidx', 'rb'))

new_types = {}
for t in W['types']:
    m = re.match(r'\(type \(;(\d+);\) (.*)\)$', t)
    new_types.setdefault(m.group(2), int(m.group(1)))
T_II = new_types['(func (param i32 i32))']

blob = bytearray()
addr = {}


def place(key, data, align):
    while (BASE + len(blob)) % align:
        blob.append(0)
    addr[key] = BASE + len(blob)
    blob.extend(data)


for key, obj in P['data_objects'].items():
    if isinstance(key, tuple) and key[0] == 'str':
        place(('S', key[1]), obj['str'] + b'\0', 1)
    elif isinstance(key, tuple) and key[0] == 'raw':
        place(('R', key[1]), obj['raw'], 4)
    else:
        words = []
        for w in obj['words']:
            if w == 0:
                words.append(0)
            elif isinstance(w, tuple) and w[0] == 'T2':
                words.append(w[1])
            elif isinstance(w, int):
                words.append(w)
            else:
                raise SystemExit(f'unresolved word {w} in {key}')
        place(('D', key), bytes(8) + struct.pack('<' + 'I' * len(words), *words), 8)
        addr[('D', key)] += 8
        addr[('D', key)] |= key & 3
assert len(blob) <= 2048, len(blob)
print('data block', len(blob), 'bytes')

d = open(SRC, 'rb').read()


def uleb(i):
    r = s = 0
    while True:
        b = d[i]; i += 1; r |= (b & 0x7f) << s; s += 7
        if b < 0x80:
            return r, i


def enc_u(v):
    out = bytearray()
    while True:
        b = v & 0x7f; v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b); return bytes(out)


def enc_s(v):
    out = bytearray()
    while True:
        b = v & 0x7f; v >>= 7
        if (v == 0 and not b & 0x40) or (v == -1 and b & 0x40):
            out.append(b); return bytes(out)
        out.append(b | 0x80)


sections = []
i = 8
while i < len(d):
    sid = d[i]; size, j = uleb(i + 1)
    sections.append([sid, d[j:j + size]]); i = j + size

n_imports = 273
n_defined = len(W['offs'])
appended = P['appended']
home_idx = n_imports + n_defined + len(appended)
assert P['next_func'] == home_idx


def render(f):
    out = []
    import os
    instr = os.environ.get('INSTR') == '1'
    for n, l in enumerate(P['ported_text'][f]):
        if isinstance(l, tuple):
            indent, ty, ph = l
            out.append(f'{indent}{ty}.const {addr[ph]}')
        else:
            if instr and re.match(r'\s*call(_indirect)? ', l):
                ind = re.match(r'(\s*)', l).group(1)
                site = (f % 65536) * 65536 + n
                for t in [f'i32.const {BASE + 3000}', f'i32.const {BASE + 2996}', 'i32.load', 'i32.const 63', 'i32.and', 'i32.const 2', 'i32.shl', 'i32.add', f'i32.const {site}', 'i32.store', f'i32.const {BASE + 2996}', f'i32.const {BASE + 2996}', 'i32.load', 'i32.const 1', 'i32.add', 'i32.store']:
                    out.append(ind + t)
            out.append(l)
    return '\n'.join(out)


DBG = BASE + 4000


def guarded(n, body):
    return f"""    i32.const {DBG}
    i32.const {n}
    i32.store
    block
      block
        try_table (catch_all 0)
{body}
          i32.const {DBG + 4}
          i32.const {DBG + 4}
          i32.load
          i32.const {1 << n}
          i32.or
          i32.store
          br 2
        end
      end
      i32.const {DBG + 8}
      i32.const {DBG + 8}
      i32.load
      i32.const {1 << n}
      i32.or
      i32.store
    end
"""


def vcall(arg, off):
    return f"""          local.get 0
          {arg}
          local.get 0
          i32.load
          i32.load offset={off}
          call_indirect (type {T_II})"""


home = f"""  (func (type {new_types["(func)"]})
    (local i32 i32)
    call {APP_GETTER}
    local.set 0
    i32.const 1024
    call {{MALLOC}}
    local.tee 1
    i32.const 0
    i32.const 1024
    memory.fill
    local.get 1
    i32.const 1
    i32.store8 offset=8
    local.get 1
    i32.const 1
    i32.store offset=64
""" + guarded(1, vcall('local.get 1', 12)) + guarded(2, vcall('i32.const 17531164', 76)) + guarded(3, vcall('local.get 1', 156)) + """  )"""

exports = None
for sid, body in sections:
    if sid == 7:
        n, k = 0, 0
        cnt, p = uleb_b = None, None
mal = None
for sid, body in sections:
    if sid != 7:
        continue
    j = 0
    def ub(j):
        r = s = 0
        while True:
            b = body[j]; j += 1; r |= (b & 0x7f) << s; s += 7
            if b < 0x80:
                return r, j
    cnt, j = ub(j)
    for _ in range(cnt):
        l, j = ub(j); name = body[j:j + l].decode(); j += l
        kind = body[j]; j += 1
        idx, j = ub(j)
        if name == 'malloc':
            mal = idx
home = home.replace('{MALLOC}', str(mal))
print('malloc', mal, 'home func', home_idx)

order = list(P['replace'].values()) + [P['newidx'][f] for f in appended] + [home_idx]
srcs = [render(f) for f in P['replace']] + [render(f) for f in appended] + [home]
wat = '(module\n' + '\n'.join('  ' + t for t in W['types']) + '\n' + '\n'.join(srcs) + '\n)\n'
open('ported.wat', 'w').write(wat)
r = subprocess.run(['wasm-tools', 'parse', 'ported.wat', '-o', 'ported.wasm'], capture_output=True, text=True)
if r.returncode:
    raise SystemExit(r.stderr[:3000])
pb = open('ported.wasm', 'rb').read()


def sections_of(b):
    out = {}
    i = 8
    while i < len(b):
        sid = b[i]
        r = s = 0; j = i + 1
        while True:
            x = b[j]; j += 1; r |= (x & 0x7f) << s; s += 7
            if x < 0x80:
                break
        out[sid] = b[j:j + r]; i = j + r
    return out


ps = sections_of(pb)


def vec_items(body):
    r = s = 0; j = 0
    while True:
        x = body[j]; j += 1; r |= (x & 0x7f) << s; s += 7
        if x < 0x80:
            break
    return r, j


cnt, j = vec_items(ps[10])
bodies = []
for _ in range(cnt):
    r = s = 0
    k = j
    while True:
        x = ps[10][k]; k += 1; r |= (x & 0x7f) << s; s += 7
        if x < 0x80:
            break
    bodies.append(ps[10][j:k + r]); j = k + r
cnt3, j = vec_items(ps[3])
ftypes = []
for _ in range(cnt3):
    r = s = 0
    while True:
        x = ps[3][j]; j += 1; r |= (x & 0x7f) << s; s += 7
        if x < 0x80:
            break
    ftypes.append(r)
assert len(bodies) == len(order)

replace_bodies = {}
append_bodies = []
append_types = []
for idx, body, ft in zip(order, bodies, ftypes):
    if idx < n_imports + n_defined:
        replace_bodies[idx - n_imports] = body
    else:
        append_bodies.append(body); append_types.append(ft)

out_sections = []
for sid, body in sections:
    if sid == 3:
        cnt, j = vec_items(body)
        nb = enc_u(cnt + len(append_types)) + body[j:] + b''.join(enc_u(t) for t in append_types)
        out_sections.append((sid, nb))
    elif sid == 4:
        cnt, j = vec_items(body)
        assert cnt == 1 and body[j] == 0x70
        flags = body[j + 1]
        k = j + 2
        mn, k2 = 0, k
        r = s = 0
        while True:
            x = body[k2]; k2 += 1; r |= (x & 0x7f) << s; s += 7
            if x < 0x80:
                break
        mn = r
        rest = body[k2:]
        newmin = mn + len(P['table_add'])
        if flags & 1:
            r = s = 0; k3 = 0
            while True:
                x = rest[k3]; k3 += 1; r |= (x & 0x7f) << s; s += 7
                if x < 0x80:
                    break
            rest = enc_u(newmin) + rest[k3:]
        nb = enc_u(1) + bytes([0x70, flags]) + enc_u(newmin) + rest
        print('table', mn, '->', newmin)
        out_sections.append((sid, nb))
    elif sid == 9:
        cnt, j = vec_items(body)
        assert cnt == 1 and body[j] == 0
        k = j + 1
        assert body[k] == 0x41
        k += 1
        while body[k] & 0x80:
            k += 1
        k += 1
        assert body[k] == 0x0b
        k += 1
        expr = body[j:k]
        r = s = 0; k2 = k
        while True:
            x = body[k2]; k2 += 1; r |= (x & 0x7f) << s; s += 7
            if x < 0x80:
                break
        n_el = r
        nb = enc_u(1) + expr + enc_u(n_el + len(P['table_add'])) + body[k2:] + b''.join(enc_u(f) for f in P['table_add'])
        out_sections.append((sid, nb))
    elif sid == 10:
        cnt, j = vec_items(body)
        parts = [enc_u(cnt + len(append_bodies))]
        k = j
        for idx in range(cnt):
            r = s = 0; k2 = k
            while True:
                x = body[k2]; k2 += 1; r |= (x & 0x7f) << s; s += 7
                if x < 0x80:
                    break
            orig = body[k:k2 + r]
            if idx == MAIN - n_imports:
                pat = (b'\x41' + enc_s(2824533) + b'\x41\x00\x10' + enc_u(163158) + b'\x41' + enc_s(8548711) + b'\x41' + enc_s(2835588)
                       + b'\x41\x00\x10\x06\x41' + enc_s(17531072) + b'\x41\x01\x3a\x00\x00')
                assert orig.count(pat) == 1, orig.count(pat)
                rep = b'\x10' + enc_u(home_idx)
                rep += b'\x01' * (len(pat) - len(rep))
                orig = orig.replace(pat, rep)
                print('main patched')
            parts.append(replace_bodies.get(idx, orig))
            k = k2 + r
        parts.extend(append_bodies)
        out_sections.append((sid, b''.join(parts)))
    elif sid == 11:
        cnt, j = vec_items(body)
        segs = bytearray(body[j:])
        seg = b'\x00\x41' + enc_s(BASE) + b'\x0b' + enc_u(len(blob)) + bytes(blob)
        out_sections.append((sid, enc_u(cnt + 1) + bytes(segs) + seg))
    elif sid == 12:
        cnt, _ = vec_items(body)
        out_sections.append((sid, enc_u(cnt + 1)))
    else:
        out_sections.append((sid, body))

out = bytearray(d[:8])
for sid, body in out_sections:
    out += bytes([sid]) + enc_u(len(body)) + body

img = pickle.load(open('new.img', 'rb'))
segs = img['segs']
o = 8
secs = []
while o < len(out):
    sid = out[o]
    r = s = 0; j = o + 1
    while True:
        x = out[j]; j += 1; r |= (x & 0x7f) << s; s += 7
        if x < 0x80:
            break
    secs.append((sid, j, j + r)); o = j + r
ds = [x for x in secs if x[0] == 11][0]
k = ds[1]
r = s = 0
while True:
    x = out[k]; k += 1; r |= (x & 0x7f) << s; s += 7
    if x < 0x80:
        break
patched = False
for n in range(r):
    flag = out[k]; k += 1
    off = None
    if flag == 0:
        k += 1
        v = 0; sh = 0
        while True:
            x = out[k]; k += 1; v |= (x & 0x7f) << sh; sh += 7
            if x < 0x80:
                if x & 0x40:
                    v -= 1 << sh
                break
        k += 1
        off = v
    size = 0; sh = 0
    while True:
        x = out[k]; k += 1; size |= (x & 0x7f) << sh; sh += 7
        if x < 0x80:
            break
    if off is None and n < len(segs):
        off = segs[n][0]
    if off is not None and off <= SBRK_WORD < off + size:
        p = k + SBRK_WORD - off
        assert struct.unpack('<I', out[p:p + 4])[0] == BASE
        out[p:p + 4] = struct.pack('<I', BASE + RESERVE)
        patched = True
    k += size
assert patched
open(OUT, 'wb').write(out)
print('wrote', OUT, len(out))
import hashlib, json
main_pat = (b'\x41' + enc_s(2824533) + b'\x41\x00\x10' + enc_u(163158) + b'\x41' + enc_s(8548711) + b'\x41' + enc_s(2835588)
            + b'\x41\x00\x10\x06\x41' + enc_s(17531072) + b'\x41\x01\x3a\x00\x00')
main_rep = b'\x10' + enc_u(home_idx)
main_rep += b'\x01' * (len(main_pat) - len(main_rep))
plan = {
    'sourceSha256': hashlib.sha256(d).hexdigest(),
    'patchedSha256': hashlib.sha256(out).hexdigest(),
    'imports': n_imports,
    'order': order,
    'tableAdd': P['table_add'],
    'dataBase': BASE,
    'dataHex': bytes(blob).hex(),
    'sbrkWord': SBRK_WORD,
    'reserve': RESERVE,
    'mainIndex': MAIN,
    'mainPatternHex': main_pat.hex(),
    'mainReplacementHex': main_rep.hex(),
}
json.dump(plan, open('luaapp-plan.json', 'w'), indent=1)
import shutil
shutil.copy('ported.wasm', 'luaapp-bodies.wasm')
print('plan written')
