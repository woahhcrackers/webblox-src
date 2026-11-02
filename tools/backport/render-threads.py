import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SOURCE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'public', 'engine', 'WebClient.wasm')
PLAN = os.path.join(HERE, 'render-threads-plan.json')

FLAGS = 768
JOB_ACTIVE = 771
JOB_RUNNING = 1
JOB_PENDING = 2
THREAD_REQUEST = 770
JOB = 772
ATTR = 896
HELPER_ID = 960
BLOCK = 964
REQUEST_FLAG = 975
LOCK = 976
DEPTH = 980
LOCK_RELEASES = 984
MARKS_WRITE = 988
MARKS_READ = 992
MARKS_AT = 4 << 20
MARKS_CAPACITY = 65536
MARK_BYTES = 32
BLOCK_BYTES = 8 << 20

SKIP_LIGHT_CULL = 1
SHADOW_THREAD = 4
KICK = 0x7E5A0010
JOIN = 0x7E5A0011
SERVICE = 0x7E5A0012
THREAD_ARG = 0x7E5A0020

PTHREAD_CREATE = 464
PTHREAD_SELF = 163376
OPERATOR_NEW = 166572
FILL_PARTICLES = 14472
CURVE_TABLE = 14473
CURVE_COPY = 14414
CURVE_COPY_BYTES = 516
CURVE_PADDING = 16
SHADOW_UPDATE = 17978
TILE_JOB = 17952
RENDER_OUTER = 17050
RENDER_PERFORM = 17051
LIGHTING = 19374
LIGHT_UPLOAD = 17775
LIGHT_LIMIT = 228
LIGHT_BYTES = 80
LIGHT_RANGE_FIELD = 12
RASTER_STATE = 135466
DEPTH_CLAMP_BYTE = 3
GL_DEPTH_CLAMP = 0x864F
CULL_TREE = 17347
PACK_RECT = 17822
RECT_OF = 17830
CLEAR_PACKER = 17836
SCENE_PREPARE = 17417
BOUNDS_UPDATE = 14541
OCCLUSION = 14524
RENDER_CONFIG = 17320
TEXTURE_MARK = 18889
LOCKED = [15523, 16176, 17785]
CLUSTER_PREPARE = 15520
CLUSTER_DRAW = 15573
CLUSTER_NEW = 15476
CLUSTER_BYTES = 340
CLUSTER_FIELDS = [292, 296, 300]
BATCH_VECTOR = [18080148, 18080152, 18080156]
HELPER_VECTOR = 800
JOBS_BEGIN = 2098920
JOBS_END = 2098924
JOB_GROUPS = 2098932
GROUP_BYTES = 28
JOB_BYTES = 48
LIGHT_RECTS = 360
LIGHT_ENTRY_BYTES = 1728
LIGHT_RECT_FIELD = 1684
RECT_PADDING = 18

I32 = 0x7f
IF = b'\x04\x40'
BLOCK_OP = b'\x02\x40'
LOOP = b'\x03\x40'
ELSE = b'\x05'
END = b'\x0b'
RET = b'\x0f'
BR0 = b'\x0c\x00'
BR_IF0 = b'\x0d\x00'
BR_IF1 = b'\x0d\x01'
GET_SP = b'\x23\x00'
SET_SP = b'\x24\x00'
ADD, SUB, MUL, DIV_S = b'\x6a', b'\x6b', b'\x6c', b'\x6d'
EQ, NE, EQZ, LT_S, GE_U = b'\x46', b'\x47', b'\x45', b'\x48', b'\x4f'
LT_U = b'\x49'
AND, OR = b'\x71', b'\x72'
F32_CONST_ZERO = b'\x43\x00\x00\x00\x00'
F32_FROM_I32 = b'\xb2'
F32_DIV = b'\x95'
ATOMIC_LOAD = b'\xfe\x10\x02\x00'
ATOMIC_STORE = b'\xfe\x17\x02\x00'
CMPXCHG = b'\xfe\x48\x02\x00'


def uleb(value):
    out = bytearray()
    while True:
        byte = value & 127
        value >>= 7
        if value:
            out.append(byte | 128)
        else:
            out.append(byte)
            return bytes(out)


def sleb(value):
    out = bytearray()
    while True:
        byte = value & 127
        value >>= 7
        if (value == 0 and not byte & 64) or (value == -1 and byte & 64):
            out.append(byte)
            return bytes(out)
        out.append(byte | 128)


def read_leb(data, at):
    result = shift = 0
    while True:
        byte = data[at]
        at += 1
        result |= (byte & 127) << shift
        shift += 7
        if not byte & 128:
            return result, at


class Module:
    def __init__(self, data):
        self.data = data
        self.sections = {}
        at = 8
        while at < len(data):
            section = data[at]
            size, start = read_leb(data, at + 1)
            self.sections[section] = (start, size)
            at = start + size
        self.read_types()
        self.read_imports()
        self.read_functions()
        self.read_bodies()

    def read_types(self):
        at, _ = self.sections[1]
        count, at = read_leb(self.data, at)
        self.types = []
        for _ in range(count):
            at += 1
            params, at = read_leb(self.data, at)
            param_types = list(self.data[at:at + params])
            at += params
            results, at = read_leb(self.data, at)
            result_types = list(self.data[at:at + results])
            at += results
            self.types.append((param_types, result_types))

    def read_imports(self):
        at, _ = self.sections[2]
        count, at = read_leb(self.data, at)
        self.function_imports = []
        for _ in range(count):
            size, at = read_leb(self.data, at)
            at += size
            size, at = read_leb(self.data, at)
            name = self.data[at:at + size].decode()
            at += size
            kind = self.data[at]
            at += 1
            if kind == 0:
                _, at = read_leb(self.data, at)
                self.function_imports.append(name)
            elif kind == 1:
                at += 1
                flags = self.data[at]
                at += 1
                _, at = read_leb(self.data, at)
                if flags & 1:
                    _, at = read_leb(self.data, at)
            elif kind == 2:
                flags = self.data[at]
                at += 1
                _, at = read_leb(self.data, at)
                if flags & 1:
                    _, at = read_leb(self.data, at)
            elif kind == 3:
                at += 2
            else:
                raise ValueError(f'unknown import kind {kind}')
        self.imports = len(self.function_imports)

    def read_functions(self):
        at, _ = self.sections[3]
        count, at = read_leb(self.data, at)
        self.function_types = []
        for _ in range(count):
            type_index, at = read_leb(self.data, at)
            self.function_types.append(type_index)

    def read_bodies(self):
        at, _ = self.sections[10]
        count, at = read_leb(self.data, at)
        self.bodies = []
        for _ in range(count):
            size, at = read_leb(self.data, at)
            self.bodies.append((at, size))
            at += size

    def body(self, func):
        start, size = self.bodies[func - self.imports]
        return self.data[start:start + size]

    def signature(self, func):
        return self.types[self.function_types[func - self.imports]]

    def type_of(self, func):
        return self.function_types[func - self.imports]

    def type_index(self, params, results):
        return self.types.index((params, results))

    def import_index(self, name):
        return self.function_imports.index(name)

    def next_index(self, added=0):
        return self.imports + len(self.bodies) + added


def i32(value):
    return b'\x41' + sleb(value)


def get(index):
    return b'\x20' + uleb(index)


def put(index):
    return b'\x21' + uleb(index)


def tee(index):
    return b'\x22' + uleb(index)


def call(func):
    return b'\x10' + uleb(func)


def load(offset=0):
    return b'\x28\x02' + uleb(offset)


def store(offset=0):
    return b'\x36\x02' + uleb(offset)


def loadf(offset=0):
    return b'\x2a\x02' + uleb(offset)


def storef(offset=0):
    return b'\x38\x02' + uleb(offset)


def load8(offset=0):
    return b'\x2d\x00' + uleb(offset)


def store8(offset=0):
    return b'\x3a\x00' + uleb(offset)


def flag(mask):
    return i32(FLAGS) + load8() + i32(mask) + AND


def instructions(body, at):
    size = len(body)
    while at < size:
        start = at
        op = body[at]
        at += 1
        offset = None
        if op in (2, 3, 4):
            _, at = read_leb(body, at)
        elif op == 0x1f:
            _, at = read_leb(body, at)
            count, at = read_leb(body, at)
            for _ in range(count):
                kind = body[at]
                at += 1
                if kind in (0, 1):
                    _, at = read_leb(body, at)
                _, at = read_leb(body, at)
        elif op in (0x08, 0x0c, 0x0d, 0x10, 0x20, 0x21, 0x22, 0x23, 0x24, 0xd2):
            _, at = read_leb(body, at)
        elif op == 0x0e:
            count, at = read_leb(body, at)
            for _ in range(count + 1):
                _, at = read_leb(body, at)
        elif op == 0x11:
            _, at = read_leb(body, at)
            _, at = read_leb(body, at)
        elif op == 0x1c:
            count, at = read_leb(body, at)
            at += count
        elif 0x28 <= op <= 0x3e:
            _, at = read_leb(body, at)
            offset, at = read_leb(body, at)
        elif op in (0x3f, 0x40, 0xd0):
            at += 1
        elif op in (0x41, 0x42):
            _, at = read_leb(body, at)
        elif op == 0x43:
            at += 4
        elif op == 0x44:
            at += 8
        elif op == 0xfc:
            sub, at = read_leb(body, at)
            if sub == 8:
                _, at = read_leb(body, at)
                at += 1
            elif sub == 9:
                _, at = read_leb(body, at)
            elif sub == 10:
                at += 2
            elif sub == 11:
                at += 1
            elif sub > 11:
                raise ValueError(f'unhandled 0xfc instruction {sub}')
        elif op == 0xfd:
            sub, at = read_leb(body, at)
            if sub <= 11 or sub in (92, 93):
                _, at = read_leb(body, at)
                _, at = read_leb(body, at)
            elif sub in (12, 13):
                at += 16
            elif 21 <= sub <= 34:
                at += 1
            elif 84 <= sub <= 91:
                _, at = read_leb(body, at)
                _, at = read_leb(body, at)
                at += 1
        elif op == 0xfe:
            sub, at = read_leb(body, at)
            if sub == 3:
                at += 1
            else:
                _, at = read_leb(body, at)
                _, at = read_leb(body, at)
        yield start, at, op, offset


def helper_copy(body):
    head = after_locals(body)
    out = bytearray(body[:head])
    vector = {address: HELPER_VECTOR + index * 4 for index, address in enumerate(BATCH_VECTOR)}
    encoded = {i32(address): i32(value) for address, value in vector.items()}
    fields = {field: CLUSTER_BYTES + index * 4 for index, field in enumerate(CLUSTER_FIELDS)}
    constants = fields_moved = 0
    for start, end, op, offset in instructions(body, head):
        raw = body[start:end]
        if raw in encoded:
            out += encoded[raw]
            constants += 1
        elif offset in fields:
            align = raw[1:end - start - len(uleb(offset))]
            out += bytes([op]) + align + uleb(fields[offset])
            fields_moved += 1
        else:
            out += raw
    if not constants or not fields_moved:
        raise ValueError('the helper copy changed nothing')
    return bytes(out)


def after_locals(body):
    count, at = read_leb(body, 0)
    for _ in range(count):
        _, at = read_leb(body, at)
        at += 1
    return at


def add_locals(body, count):
    groups, at = read_leb(body, 0)
    total = 0
    end = at
    for _ in range(groups):
        size, end = read_leb(body, end)
        total += size
        end += 1
    return uleb(groups + 1) + body[at:end] + uleb(count) + bytes([I32]) + body[end:], total


def find_once(body, pattern):
    at = body.find(pattern)
    if at < 0 or body.find(pattern, at + 1) >= 0:
        raise ValueError(f'pattern {pattern.hex()} is not in the function exactly once')
    return at


def insert_before(body, pattern, code, offset=0):
    at = find_once(body, pattern) + offset
    return body[:at] + code + body[at:]


class Patch:
    def __init__(self, module):
        self.module = module
        self.gate = call(module.import_index('glPixelStorei'))

    def gate_call(self, code):
        return i32(code) + i32(0) + self.gate

    def join_if_active(self):
        return i32(JOB_ACTIVE) + load8() + IF + self.gate_call(JOIN) + END

    def fill_particles(self):
        body = self.module.body(FILL_PARTICLES)
        lookup = lambda key, slot: get(0) + load(4) + get(key) + i32(slot) + call(CURVE_TABLE)
        old = lookup(23, 0) + put(15) + lookup(21, 1) + put(17) + lookup(22, 2) + tee(26)
        at = find_once(body, old)
        new = get(23) + load(8) + put(15) + get(21) + load(8) + put(17) + get(22) + load(8) + tee(26)
        return body[:at] + new + body[at + len(old):]

    def curve_copy(self):
        body = self.module.body(CURVE_COPY)
        site = i32(CURVE_COPY_BYTES) + call(OPERATOR_NEW)
        at = find_once(body, site)
        body = body[:at] + i32(CURVE_COPY_BYTES + CURVE_PADDING) + body[at + len(i32(CURVE_COPY_BYTES)):]
        refcount = get(4) + i32(1) + store(CURVE_COPY_BYTES - 4)
        padding = b''.join(get(4) + i32(0) + store(CURVE_COPY_BYTES + offset) for offset in range(0, CURVE_PADDING, 4))
        return insert_before(body, refcount, padding, len(refcount))

    def render_outer(self):
        body = self.module.body(RENDER_OUTER)
        site = call(RENDER_PERFORM)
        return insert_before(body, site, self.join_if_active(), len(site))

    def scene_prepare(self):
        body = self.module.body(SCENE_PREPARE)
        site = get(0) + load() + load(2872) + put(3)
        kick = i32(JOB_ACTIVE) + load8() + i32(JOB_PENDING) + EQ + IF + self.gate_call(KICK) + END
        return insert_before(body, site, kick)

    def bounds_update(self):
        body = self.module.body(BOUNDS_UPDATE)
        head = after_locals(body)
        load64 = lambda offset: b'\x29\x03' + uleb(offset)
        same = lambda new, old: get(1) + load64(new) + get(0) + load64(old) + b'\x51'
        kinds = get(0) + load(12) + load(2860) + load(56) + load(12) + get(0) + load(48) + ADD + load8()
        check = (
            get(2) + EQZ + get(0) + load(48) + i32(0) + b'\x4e' + AND + get(0) + load(4) + i32(-1) + NE + AND + IF
            + same(0, 24) + same(8, 32) + AND + same(16, 40) + AND + IF
            + kinds + get(0) + load(8) + i32(255) + AND + EQ + IF
            + RET
            + END + END + END
        )
        return body[:head] + check + body[head:]

    def cluster_new(self):
        body = self.module.body(CLUSTER_NEW)
        site = i32(CLUSTER_BYTES) + call(OPERATOR_NEW)
        at = find_once(body, site)
        return body[:at] + i32(CLUSTER_BYTES + 4 * len(CLUSTER_FIELDS)) + body[at + len(i32(CLUSTER_BYTES)):]

    def helper_dispatch(self, func, copy):
        body = self.module.body(func)
        head = after_locals(body)
        args = b''.join(get(index) for index in range(len(self.module.signature(func)[0])))
        check = (
            i32(JOB_ACTIVE) + load8() + IF
            + call(PTHREAD_SELF) + i32(HELPER_ID) + load() + EQ + IF
            + args + call(copy) + RET
            + END + END
        )
        return body[:head] + check + body[head:]

    def shadow_update(self):
        body = self.module.body(SHADOW_UPDATE)
        packing = i32(0) + put(0) + i32(0) + put(14)
        skip = flag(SHADOW_THREAD) + IF + i32(0x7FFFFFFF) + put(0) + END
        body = insert_before(body, packing + LOOP + get(6) + b'\x28', skip, len(packing))
        occlusion = put(9) + i32(0) + put(0)
        body = insert_before(body, occlusion + LOOP + get(6) + load(JOB_GROUPS + 4), skip, len(occlusion))
        job = get(6) + get(3) + get(15) + get(8) + get(14) + get(4) + call(TILE_JOB)
        at = body.find(job)
        jobs = get(6) + load(JOBS_END) + get(6) + load(JOBS_BEGIN) + SUB + i32(JOB_BYTES) + DIV_S
        args = [get(6), get(3), get(15), jobs, i32(0), get(4)]
        stores = b''.join(i32(JOB + index * 4) + value + store() for index, value in enumerate(args))
        pending = i32(JOB_ACTIVE) + i32(JOB_PENDING) + store8()
        kick = flag(SHADOW_THREAD) + IF + stores + pending + ELSE + job + END
        return body[:at] + kick + body[at + len(job):]

    def lighting(self):
        body = self.module.body(LIGHTING)
        site = i32(0) + put(16) + i32(0) + put(12) + i32(0) + put(9)
        skip = flag(SKIP_LIGHT_CULL) + BR_IF0
        body = insert_before(body, site + BLOCK_OP + b'\x02\x69', skip, len(site) + len(BLOCK_OP))
        head = after_locals(body)
        create = (
            i32(THREAD_REQUEST) + load8() + IF
            + i32(THREAD_REQUEST) + i32(0) + store8()
            + i32(BLOCK) + i32(BLOCK_BYTES) + call(OPERATOR_NEW) + store()
            + i32(HELPER_ID) + i32(ATTR) + i32(1) + i32(THREAD_ARG) + call(PTHREAD_CREATE) + b'\x1a'
            + END
        )
        return body[:head] + create + body[head:]

    def light_list_end(self):
        this, lights, count = 0, 7, 8
        site = get(6) + get(count) + GE_U + IF
        terminator = (
            get(count) + get(this) + load(LIGHT_LIMIT) + LT_U + get(lights) + i32(0) + NE + AND + IF
            + get(lights) + get(count) + i32(LIGHT_BYTES) + MUL + ADD + F32_CONST_ZERO + storef(LIGHT_RANGE_FIELD)
            + END
        )
        return insert_before(self.module.body(LIGHT_UPLOAD), site, terminator, len(site))

    def raster_depth_clamp(self):
        site = get(0) + get(1) + b'\x29\x02\x00' + b'\x37\x03' + uleb(120)
        enable = i32(GL_DEPTH_CLAMP) + call(self.module.import_index('glEnable'))
        disable = i32(GL_DEPTH_CLAMP) + call(self.module.import_index('glDisable'))
        toggle = get(1) + load8(DEPTH_CLAMP_BYTE) + IF + enable + ELSE + disable + END
        return insert_before(self.module.body(RASTER_STATE), site, toggle, len(site))

    def cull_tree(self):
        body = self.module.body(CULL_TREE)
        head = after_locals(body)
        return body[:head] + self.join_if_active() + body[head:]

    def lock(self):
        me, spins = 0, 1
        body = bytearray(uleb(1) + uleb(2) + bytes([I32]))
        body += call(PTHREAD_SELF) + put(me)
        body += i32(LOCK) + ATOMIC_LOAD + get(me) + EQ + IF
        body += i32(DEPTH) + i32(DEPTH) + load() + i32(1) + ADD + store() + RET + END
        body += LOOP
        body += i32(LOCK) + i32(0) + get(me) + CMPXCHG + EQZ + IF
        body += i32(DEPTH) + i32(1) + store() + RET + END
        body += get(spins) + i32(1) + ADD + tee(spins) + i32(65535) + AND + EQZ
        body += i32(REQUEST_FLAG) + load8() + OR + IF
        body += get(me) + i32(HELPER_ID) + load() + NE + IF
        body += self.gate_call(SERVICE)
        body += END + END
        body += BR0 + END + END
        return bytes(body)

    def unlock(self):
        body = bytearray(uleb(0))
        body += i32(DEPTH) + i32(DEPTH) + load() + i32(1) + SUB + store()
        body += i32(DEPTH) + load() + EQZ + IF
        body += i32(LOCK_RELEASES) + i32(LOCK_RELEASES) + load() + i32(1) + ADD + store()
        body += i32(LOCK) + i32(0) + ATOMIC_STORE + END + END
        return bytes(body)

    def shadow_batches(self):
        this, ctx, scratch, jobs, last = 0, 1, 2, 3, 5
        index, first, count, job, rect, sp, res, entry = 6, 7, 8, 9, 10, 11, 12, 13
        flush = get(this) + get(ctx) + get(scratch) + get(first) + get(count) + get(last) + call(TILE_JOB)
        pack = get(job) + get(scratch) + get(sp) + call(PACK_RECT)
        job_at = get(this) + load(JOBS_BEGIN) + get(index) + i32(JOB_BYTES) + MUL + ADD + put(job)
        entry_at = get(job) + load() + load(20) + get(job) + load(4) + i32(LIGHT_ENTRY_BYTES) + MUL + ADD
        rect_at = get(this) + i32(LIGHT_RECTS) + ADD
        config = get(this) + load(4) + load(2860)
        body = bytearray(uleb(1) + uleb(8) + bytes([I32]))
        body += GET_SP + i32(64) + SUB + tee(sp) + SET_SP
        body += i32(HELPER_VECTOR + 4) + i32(HELPER_VECTOR) + load() + store()
        body += BLOCK_OP + LOOP
        body += get(index) + get(jobs) + GE_U + BR_IF1
        body += job_at
        body += entry_at + put(entry)
        body += rect_at + get(entry) + load(LIGHT_RECT_FIELD) + call(RECT_OF) + put(rect)
        body += get(sp) + i32(0) + store(16)
        body += get(sp) + get(entry) + i32(832) + ADD + store(20)
        body += get(sp) + i32(0) + store(24)
        body += get(sp) + i32(0) + store(28)
        body += get(sp) + config + call(RENDER_CONFIG) + loadf(56) + get(rect) + load(12) + F32_FROM_I32 + F32_DIV + storef(32)
        body += get(sp) + F32_CONST_ZERO + storef(36)
        body += config + load(56) + get(sp) + i32(16) + ADD
        body += get(this) + load(JOB_GROUPS) + get(index) + i32(GROUP_BYTES) + MUL + ADD
        body += i32(0) + call(OCCLUSION)
        body += get(index) + i32(1) + ADD + put(index)
        body += BR0 + END + END
        body += i32(0) + put(index)
        body += BLOCK_OP + LOOP
        body += get(index) + get(jobs) + GE_U + BR_IF1
        body += job_at
        body += rect_at + entry_at + load(LIGHT_RECT_FIELD)
        body += call(RECT_OF) + put(rect)
        body += get(sp) + get(rect) + load(8) + i32(RECT_PADDING) + ADD + store()
        body += get(sp) + get(rect) + load(12) + i32(RECT_PADDING) + ADD + store(4)
        body += pack + tee(res) + store(12)
        body += get(res) + i32(0) + LT_S + IF
        body += flush
        body += get(scratch) + call(CLEAR_PACKER)
        body += pack + store(12)
        body += i32(0) + put(count) + get(index) + put(first)
        body += END
        body += get(count) + i32(1) + ADD + put(count)
        body += get(index) + i32(1) + ADD + put(index)
        body += BR0 + END + END
        body += flush
        body += get(sp) + i32(64) + ADD + SET_SP + END
        return bytes(body)

    def mark_slot(self, at):
        return i32(BLOCK) + load() + i32(MARKS_AT) + ADD + get(at) + i32(MARKS_CAPACITY - 1) + AND + i32(MARK_BYTES) + MUL + ADD

    def texture_mark(self, moved):
        at, slot = 8, 9
        args = b''.join(get(index) for index in range(8))
        body = bytearray(uleb(1) + uleb(2) + bytes([I32]))
        body += i32(JOB_ACTIVE) + load8() + i32(JOB_RUNNING) + EQ + IF
        body += call(PTHREAD_SELF) + i32(HELPER_ID) + load() + NE + IF
        body += i32(MARKS_WRITE) + load() + put(at)
        body += get(at) + i32(MARKS_READ) + ATOMIC_LOAD + SUB + i32(MARKS_CAPACITY) + LT_U + IF
        body += self.mark_slot(at) + put(slot)
        for index in range(8):
            if index in (5, 7):
                body += get(slot) + get(index) + storef(index * 4)
            else:
                body += get(slot) + get(index) + store(index * 4)
        body += i32(MARKS_WRITE) + get(at) + i32(1) + ADD + ATOMIC_STORE
        body += RET + END + END + END
        body += args + call(moved) + END
        return bytes(body)

    def drain_marks(self, moved):
        at, slot = 0, 1
        body = bytearray(uleb(1) + uleb(2) + bytes([I32]))
        body += LOOP
        body += i32(MARKS_READ) + load() + put(at)
        body += get(at) + i32(MARKS_WRITE) + ATOMIC_LOAD + EQ + IF + RET + END
        body += self.mark_slot(at) + put(slot)
        for index in range(8):
            body += get(slot) + (loadf(index * 4) if index in (5, 7) else load(index * 4))
        body += call(moved)
        body += i32(MARKS_READ) + get(at) + i32(1) + ADD + ATOMIC_STORE
        body += BR0 + END + END
        return bytes(body)

    def locked_wrapper(self, func, moved, lock, unlock):
        params = self.module.signature(func)[0]
        if self.module.signature(func)[1]:
            raise ValueError(f'function {func} returns a value')
        args = b''.join(get(index) for index in range(len(params)))
        body = bytearray(uleb(0))
        body += i32(JOB_ACTIVE) + load8() + i32(JOB_RUNNING) + NE + IF + args + call(moved) + RET + END
        body += call(lock)
        body += b'\x02\x69'
        body += b'\x1f\x40\x01\x03\x00'
        body += args + call(moved) + call(unlock) + RET
        body += END + b'\x00' + END
        body += call(unlock) + b'\x0a' + END
        return bytes(body)


def shrink(old, new):
    prefix = 0
    limit = min(len(old), len(new))
    while prefix < limit and old[prefix] == new[prefix]:
        prefix += 1
    suffix = 0
    while suffix < limit - prefix and old[len(old) - 1 - suffix] == new[len(new) - 1 - suffix]:
        suffix += 1
    return prefix, suffix, new[prefix:len(new) - suffix]


def build(module, edits, added, exports):
    data = module.data
    chunks = [data[:8]]
    at = 8
    while at < len(data):
        section = data[at]
        size, start = read_leb(data, at + 1)
        end = start + size
        if section == 3:
            count, first = read_leb(data, start)
            content = uleb(count + len(added)) + data[first:end] + b''.join(uleb(entry['type']) for entry in added)
        elif section == 7:
            count, first = read_leb(data, start)
            extra = b''.join(uleb(len(name)) + name.encode() + b'\x00' + uleb(func) for name, func in exports)
            content = uleb(count + len(exports)) + data[first:end] + extra
        elif section == 10:
            pieces = [uleb(len(module.bodies) + len(added))]
            for index, (body_start, body_size) in enumerate(module.bodies):
                body = edits.get(index + module.imports)
                if body is None:
                    body = data[body_start:body_start + body_size]
                pieces.append(uleb(len(body)))
                pieces.append(body)
            for entry in added:
                pieces.append(uleb(len(entry['body'])))
                pieces.append(entry['body'])
            content = b''.join(pieces)
        else:
            chunks.append(data[at:end])
            at = end
            continue
        chunks.append(bytes([section]) + uleb(len(content)) + content)
        at = end
    return b''.join(chunks)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main():
    data = open(SOURCE, 'rb').read()
    module = Module(data)
    patch = Patch(module)
    edits = {
        FILL_PARTICLES: patch.fill_particles(),
        CURVE_COPY: patch.curve_copy(),
        SCENE_PREPARE: patch.scene_prepare(),
        BOUNDS_UPDATE: patch.bounds_update(),
        RENDER_OUTER: patch.render_outer(),
        SHADOW_UPDATE: patch.shadow_update(),
        LIGHTING: patch.lighting(),
        LIGHT_UPLOAD: patch.light_list_end(),
        RASTER_STATE: patch.raster_depth_clamp(),
        CULL_TREE: patch.cull_tree(),
        CLUSTER_NEW: patch.cluster_new(),
    }
    void_type = module.type_index([], [])
    added = [
        {'type': void_type, 'body': patch.lock()},
        {'type': void_type, 'body': patch.unlock()},
    ]
    lock = module.next_index(0)
    unlock = module.next_index(1)
    batches = module.next_index(len(added))
    added.append({'type': module.type_of(TILE_JOB), 'body': patch.shadow_batches()})
    for func in (CLUSTER_PREPARE, CLUSTER_DRAW):
        copy = module.next_index(len(added))
        added.append({'type': module.type_of(func), 'body': helper_copy(module.body(func))})
        edits[func] = patch.helper_dispatch(func, copy)
    for func in LOCKED:
        moved = module.next_index(len(added))
        added.append({'type': module.type_of(func), 'body': module.body(func), 'moved': func})
        edits[func] = patch.locked_wrapper(func, moved, lock, unlock)
    moved_mark = module.next_index(len(added))
    added.append({'type': module.type_of(TEXTURE_MARK), 'body': module.body(TEXTURE_MARK), 'moved': TEXTURE_MARK})
    edits[TEXTURE_MARK] = patch.texture_mark(moved_mark)
    drain = module.next_index(len(added))
    added.append({'type': void_type, 'body': patch.drain_marks(moved_mark)})
    exports = [('wb_thread_create', PTHREAD_CREATE), ('wb_shadow_tiles', batches), ('wb_drain_marks', drain)]
    result = build(module, edits, added, exports)
    plan = {
        'sourceSha256': sha(data),
        'patchedSha256': sha(result),
        'imports': module.imports,
        'edits': [],
        'added': [
            {'type': entry['type'], 'moved': entry['moved']} if 'moved' in entry else {'type': entry['type'], 'hex': entry['body'].hex()}
            for entry in added
        ],
        'exports': exports,
    }
    for func in sorted(edits):
        keep_start, keep_end, middle = shrink(module.body(func), edits[func])
        plan['edits'].append({'func': func, 'keepStart': keep_start, 'keepEnd': keep_end, 'hex': middle.hex()})
    with open(PLAN, 'w') as out:
        json.dump(plan, out, indent=1)
        out.write('\n')
    if len(sys.argv) > 2:
        open(sys.argv[2], 'wb').write(result)
    print(plan['sourceSha256'], plan['patchedSha256'], len(plan['edits']), len(plan['added']))


if __name__ == '__main__':
    main()
