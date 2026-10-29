import hashlib
import pickle
import re
import sys

wat, out = sys.argv[1], sys.argv[2]
types = {}
funcs = {}
head = re.compile(r'^  \(func \(;(\d+);\) \(type (\d+)\)')
type_re = re.compile(r'^  \(type \(;(\d+);\) (.*)\)$')
call_re = re.compile(r'\bcall (\d+)\b')
num_re = re.compile(r'\b(i32|i64)\.const (-?\d+)')
ctype_re = re.compile(r'\(type (\d+)\)')

cur = None
lines = []


def finish():
    if cur is None:
        return
    idx, tidx = cur
    calls = []
    consts = []
    norm = []
    for ln in lines:
        s = ln.strip()
        m = call_re.search(s)
        if s.startswith('call ') and m:
            calls.append(int(m.group(1)))
            s = 'call X'
        elif s.startswith('i32.const') or s.startswith('i64.const'):
            v = int(s.split()[1])
            if abs(v) >= 65536:
                consts.append(v)
                s = s.split()[0] + ' A'
        s = ctype_re.sub(lambda m: '(type ' + types.get(m.group(1), m.group(1)) + ')', s)
        norm.append(s)
    h = hashlib.sha1('\n'.join(norm).encode()).hexdigest()
    funcs[idx] = (h, types.get(tidx, tidx), calls, consts, len(lines))


with open(wat, 'r', errors='replace') as f:
    for ln in f:
        if ln.startswith('  (type ('):
            m = type_re.match(ln.rstrip('\n'))
            if m:
                types[m.group(1)] = m.group(2)
            continue
        if ln.startswith('  (func ('):
            finish()
            m = head.match(ln)
            cur = (int(m.group(1)), m.group(2))
            lines = []
            continue
        if ln.startswith('  (') and cur is not None and not ln.startswith('  (func'):
            finish()
            cur = None
            lines = []
            continue
        if cur is not None:
            lines.append(ln)
finish()
pickle.dump(funcs, open(out, 'wb'))
print(len(funcs), 'functions indexed')
