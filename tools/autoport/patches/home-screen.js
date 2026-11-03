'use strict';

const crypto = require('crypto');
const { uleb, sleb, readInstruction, bodyStart, KIND, SECTION } = require('../wasm/module');
const { wasmSections, vecEntries, readLeb, codeBodies, spliceBackport } = require('../wasm/splice');
const { MemoryImage } = require('../wasm/image');
const { encode, seq, i32, call, store8, hole: v, findAll } = require('../wasm/asm');
const { PortError, value } = require('../context');
const { HOW, HOW_NAMES } = require('../match/matcher');

const MAIN_EXIT_TEXT = '[LIFECYCLE] no startup place id; exiting\n';
const ASYNC_JS_IMPORT = 'emscripten_asm_const_async_on_main_thread';
const NOP = 0x01;
const WEAK_MATCHES = new Set([HOW.FUZZY, HOW.TWIN]);

function sha(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function parseBodies(bin) {
  const sections = wasmSections(bin);
  const code = codeBodies(sections.find(section => section.id === SECTION.CODE).body);
  const functionSection = sections.find(section => section.id === SECTION.FUNCTION).body;
  const types = [];
  const { count, start } = vecEntries(functionSection);
  for (let n = 0, at = start; n < count; n++) {
    const [type, next] = readLeb(functionSection, at);
    types.push(type);
    at = next;
  }
  const bodies = code.map((entry, index) => {
    const [size, begin] = readLeb(entry, 0);
    return { bytes: entry.subarray(begin, begin + size), type: types[index] };
  });
  return { bodies, typeSection: sections.find(section => section.id === SECTION.TYPE).body };
}

function encodeType(type) {
  return Buffer.concat([uleb(type)]);
}

class HomeScreenPort {
  constructor(ctx, plan, bodiesBin) {
    this.ctx = ctx;
    this.plan = plan;
    this.parsed = parseBodies(bodiesBin);
    this.oldModule = ctx.oldModule;
    this.module = ctx.newModule;
    this.oldImage = ctx.identity ? new MemoryImage(this.oldModule) : ctx.matcher.from.image;
    this.newImage = ctx.identity ? this.oldImage : ctx.matcher.to.image;
    this.problems = [];
    this.warnings = [];
    this.extraStrings = new Map();
    this.extraTable = [];
    this.heapBase = this.findHeapBase();
    this.oldTableEnd = this.tableEnd(this.oldModule);
    this.newTableEnd = this.tableEnd(this.module);
    this.oldFunctionEnd = this.oldModule.functionCount;
    this.newFunctionEnd = this.module.functionCount;
    this.strings = new Map();
  }

  tableEnd(module) {
    return Math.max(...module.elementSegments.map(segment => segment.base + segment.functions.length));
  }

  findHeapBase() {
    const candidate = this.module.globals[0] && this.module.globals[0].value;
    if (!candidate) throw new PortError('the first global no longer holds the heap start');
    return candidate;
  }

  problem(kind, detail) {
    this.problems.push({ kind, ...detail });
  }

  mapFunction(oldFunc, where) {
    if (oldFunc >= this.oldFunctionEnd) return this.newFunctionEnd + (oldFunc - this.oldFunctionEnd);
    if (oldFunc < this.oldModule.importCount) {
      const name = this.oldModule.functionImports[oldFunc].name;
      const index = this.module.importIndexByName.get(name);
      if (index === undefined) this.problem('import', { name, where });
      return index === undefined ? 0 : index;
    }
    if (this.ctx.identity) return oldFunc;
    const target = this.ctx.matcher.map[oldFunc];
    if (target < 0) {
      this.problem('function', { old: oldFunc, where, size: this.ctx.matcher.from.sizes[oldFunc] });
      return 0;
    }
    if (WEAK_MATCHES.has(this.ctx.matcher.how[oldFunc])) this.warnings.push(`function ${oldFunc} (${where}) maps to ${target} by a ${HOW_NAMES[this.ctx.matcher.how[oldFunc]]} match`);
    return target;
  }

  mapType(oldType, where) {
    const type = this.oldModule.types[oldType];
    const index = this.module.typeIndexByKey.get(type.key);
    if (index === undefined) {
      this.problem('type', { key: type.key, where });
      return 0;
    }
    return index;
  }

  mapSlot(oldSlot, where) {
    if (oldSlot >= this.oldTableEnd) {
      const offset = oldSlot - this.oldTableEnd;
      if (offset >= this.plan.tableAdd.length) throw new PortError(`slot ${oldSlot} is past the backport's own table entries`);
      return this.newTableEnd + offset;
    }
    const func = this.oldModule.slotFunctions.get(oldSlot);
    if (func === undefined) {
      this.problem('slot', { old: oldSlot, where });
      return 0;
    }
    const target = this.mapFunction(func, `slot ${oldSlot} in ${where}`);
    const slot = this.module.tableSlots.get(target);
    if (slot !== undefined) return slot;
    let position = this.extraTable.indexOf(target);
    if (position < 0) {
      position = this.extraTable.length;
      this.extraTable.push(target);
    }
    return this.newTableEnd + this.plan.tableAdd.length + position;
  }

  mapOwn(address) {
    return address - this.plan.dataBase + this.heapBase;
  }

  mapString(address, where) {
    const whole = this.oldImage.wholeStringAt(address);
    if (!whole) {
      this.problem('string', { old: address, where, reason: 'the old address no longer reads as text' });
      return 0;
    }
    const cached = this.strings.get(whole.text);
    if (cached !== undefined) return cached + whole.offset;
    if (this.ctx.identity) {
      this.strings.set(whole.text, whole.start);
      return address;
    }
    const hits = this.newImage.findString(whole.text);
    if (hits.length) {
      this.strings.set(whole.text, hits[0]);
      return hits[0] + whole.offset;
    }
    this.extraStrings.set(whole.text, null);
    return { pendingString: whole.text, offset: whole.offset };
  }

  mapAddress(address, where) {
    const resolved = this.ctx.resolveAddress(address);
    if (!resolved) {
      this.problem('address', { old: address, where });
      return 0;
    }
    if (resolved.how.includes('layout')) this.warnings.push(`address ${address} (${where}) was placed at ${resolved.value} from the ${resolved.how}`);
    return resolved.value;
  }

  translateConstant(constant, kind, where) {
    if (constant >= this.plan.dataBase && constant < this.plan.dataBase + this.plan.reserve) return this.mapOwn(constant);
    switch (kind) {
      case 'own': return this.mapOwn(constant);
      case 'slot': return this.mapSlot(constant, where);
      case 'string': return this.mapString(constant, where);
      case 'address': return this.mapAddress(constant, where);
      default: throw new PortError(`unknown relocation kind ${kind}`);
    }
  }

  translateBody(index) {
    const { bytes } = this.parsed.bodies[index];
    const relocations = new Map(this.plan.relocations.bodies[index]);
    const code = bodyStart(bytes, 0);
    const parts = [bytes.subarray(0, code)];
    let at = code;
    let position = 0;
    const where = `backport function ${index}`;
    const instruction = {};
    while (at < bytes.length) {
      readInstruction(bytes, at, instruction);
      const start = at;
      at = instruction.end;
      const raw = bytes.subarray(start, at);
      const op = instruction.op;
      if (op === 0x10 || op === 0x12) {
        parts.push(Buffer.from([op]), uleb(this.mapFunction(instruction.a, where)));
      } else if (op === 0x11 || op === 0x13) {
        parts.push(Buffer.from([op]), uleb(this.mapType(instruction.a, where)), uleb(instruction.b));
      } else if (instruction.kind === KIND.BLOCK || instruction.kind === KIND.TRY_TABLE) {
        if (instruction.a >= 0) {
          parts.push(Buffer.from([op]), sleb(this.mapType(instruction.a, where)));
          parts.push(bytes.subarray(start + 1 + this.blockTypeSize(bytes, start + 1), at));
        } else {
          parts.push(raw);
        }
      } else if (op === 0x41 && relocations.has(position)) {
        const translated = this.translateConstant(instruction.a, relocations.get(position), where);
        if (translated && translated.pendingString !== undefined) parts.push({ pending: translated });
        else parts.push(Buffer.from([0x41]), sleb(translated));
      } else if (instruction.kind === KIND.GLOBAL && instruction.a !== 0) {
        this.problem('global', { index: instruction.a, where });
        parts.push(raw);
      } else if (instruction.kind === KIND.REF_FUNC) {
        throw new PortError('the backport uses ref.func, which this tool does not translate');
      } else {
        parts.push(raw);
      }
      position++;
    }
    return parts;
  }

  blockTypeSize(bytes, at) {
    let size = 1;
    while (bytes[at + size - 1] & 0x80) size++;
    return size;
  }

  buildBlob() {
    const blob = Buffer.from(this.plan.dataHex, 'hex');
    for (const at of this.plan.relocations.dataSlots) {
      blob.writeUInt32LE(this.mapSlot(blob.readUInt32LE(at), `backport data at ${at}`), at);
    }
    const parts = [blob];
    let size = blob.length;
    for (const text of this.extraStrings.keys()) {
      const bytes = Buffer.from(`${text}\0`, 'latin1');
      this.extraStrings.set(text, this.heapBase + size);
      this.strings.set(text, this.heapBase + size);
      parts.push(bytes);
      size += bytes.length;
    }
    if (size > this.plan.ownDataLimit) throw new PortError(`the backport data grew to ${size} bytes, past the ${this.plan.ownDataLimit} byte area it has`);
    return Buffer.concat(parts);
  }

  mainPatch() {
    const { ctx, plan, module } = this;
    const main = ctx.identity ? plan.mainIndex : ctx.matcher.map[plan.mainIndex];
    if (main === undefined || main < 0) throw new PortError('no match for main');
    const messages = this.newImage.findString(MAIN_EXIT_TEXT);
    const decoded = module.decode(main);
    const asyncCall = module.importIndexByName.get(ASYNC_JS_IMPORT);
    if (asyncCall === undefined) throw new PortError(`the engine no longer imports ${ASYNC_JS_IMPORT}`);
    const pattern = seq(i32(v('message')), i32(0), call(v('print')), i32(v('code')), i32(v('signature')), i32(0), call(asyncCall), i32(v('exitFlag')), i32(1), store8());
    let hits = findAll(decoded, pattern);
    if (messages.length) hits = hits.filter(hit => messages.includes(value(hit.bindings, 'message')));
    if (hits.length !== 1) throw new PortError(`the "no startup place" exit in main matched ${hits.length} places`, { symbol: 'MAIN' });
    const hit = hits[0];
    const base = module.bodyBounds(main).start;
    const body = module.body(main);
    const patternBytes = body.subarray(hit.start - base, hit.end - base);
    const replacement = Buffer.concat([encode(call(this.homeIndex))]);
    if (replacement.length > patternBytes.length) throw new PortError('the home screen call does not fit in place of the main exit');
    const padded = Buffer.alloc(patternBytes.length, NOP);
    replacement.copy(padded);
    return { main, patternHex: patternBytes.toString('hex'), replacementHex: padded.toString('hex') };
  }

  run() {
    const { plan, module } = this;
    const count = this.parsed.bodies.length;
    const order = plan.order.map((target, index) => {
      if (target >= this.oldFunctionEnd) return this.newFunctionEnd + (target - this.oldFunctionEnd);
      const mapped = this.ctx.identity ? target : this.ctx.matcher.map[target];
      if (mapped === undefined || mapped < 0) {
        this.problem('stub', { old: target, index });
        return -1;
      }
      return mapped;
    });
    this.homeIndex = order[count - 1];
    const translated = [];
    for (let index = 0; index < count; index++) translated.push(this.translateBody(index));
    const blob = this.buildBlob();
    const tableAdd = plan.tableAdd.map(func => (func >= this.oldFunctionEnd ? this.newFunctionEnd + (func - this.oldFunctionEnd) : this.mapFunction(func, 'table entry')));
    if (this.problems.length) return { ok: false, problems: this.problems, warnings: this.warnings };
    const bodies = translated.map(parts => Buffer.concat(parts.map(part => {
      if (!part.pending) return part;
      return Buffer.concat([Buffer.from([0x41]), sleb(this.strings.get(part.pending.pendingString) + part.pending.offset)]);
    })));
    const types = this.parsed.bodies.map(({ type }) => this.mapType(type, 'backport function type'));
    if (this.problems.length) return { ok: false, problems: this.problems, warnings: this.warnings };
    const typeSection = module.section(SECTION.TYPE);
    const typeBytes = module.buffer.subarray(typeSection.start, typeSection.end);
    const functionSection = Buffer.concat([uleb(count), ...types.map(encodeType)]);
    const codeSection = Buffer.concat([uleb(count), ...bodies.flatMap(body => [uleb(body.length), body])]);
    const section = (id, body) => Buffer.concat([Buffer.from([id]), uleb(body.length), body]);
    const bodiesBin = Buffer.concat([module.buffer.subarray(0, 8), section(SECTION.TYPE, typeBytes), section(SECTION.FUNCTION, functionSection), section(SECTION.CODE, codeSection)]);
    const main = this.mainPatch();
    const nextPlan = {
      ...plan,
      sourceSha256: sha(module.buffer),
      imports: module.importCount,
      order,
      tableAdd: [...tableAdd, ...this.extraTable],
      dataBase: this.heapBase,
      dataHex: blob.toString('hex'),
      mainIndex: main.main,
      mainPatternHex: main.patternHex,
      mainReplacementHex: main.replacementHex,
    };
    const result = spliceBackport(module.buffer, bodiesBin, nextPlan);
    nextPlan.patchedSha256 = sha(result);
    return { ok: true, plan: nextPlan, bodiesBin, result, warnings: this.warnings };
  }
}

function port(ctx, plan, bodiesBin) {
  return new HomeScreenPort(ctx, plan, bodiesBin).run();
}

module.exports = { port, parseBodies, sha };
