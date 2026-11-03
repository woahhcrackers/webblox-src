'use strict';

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'extends', 'false', 'finally', 'for', 'function', 'if', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
  'Array', 'BigInt', 'Boolean', 'Date', 'Error', 'Float32Array', 'Float64Array', 'Function', 'Infinity', 'Int32Array', 'JSON', 'Map', 'Math', 'MessageChannel', 'NaN', 'Number', 'Object', 'Promise', 'Reflect', 'RegExp', 'Set', 'String', 'Symbol', 'Uint32Array', 'Uint8Array', 'URL', 'URLSearchParams', 'WeakMap', 'WebAssembly', 'Worker',
  'console', 'document', 'fetch', 'globalThis', 'importScripts', 'localStorage', 'location', 'navigator', 'parseFloat', 'parseInt', 'performance', 'requestAnimationFrame', 'self', 'sessionStorage', 'setInterval', 'setTimeout', 'clearTimeout', 'clearInterval', 'window', 'arguments',
]);

const TOKEN = /\s+|[A-Za-z_$][\w$]*|0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[\s\S]/g;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const MAX_MINIFIED_NAME = 3;

function tokenize(text) {
  return text.match(TOKEN) || [];
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

function significant(tokens, index, step) {
  for (let at = index + step; at >= 0 && at < tokens.length; at += step) {
    if (!/^\s+$/.test(tokens[at])) return tokens[at];
  }
  return null;
}

function isRenameable(tokens, index) {
  const token = tokens[index];
  if (token.length > MAX_MINIFIED_NAME || !IDENTIFIER.test(token) || KEYWORDS.has(token)) return false;
  const before = significant(tokens, index, -1);
  const after = significant(tokens, index, 1);
  if (before === '.' || before === '?.') return false;
  if (after === ':' && (before === '{' || before === ',')) return false;
  return true;
}

function templateIdentifiers(token) {
  const names = new Set();
  for (const match of token.matchAll(/\$\{([^}]*)\}/g)) {
    for (const piece of tokenize(match[1])) if (IDENTIFIER.test(piece) && !KEYWORDS.has(piece)) names.add(piece);
  }
  return names;
}

function compile(text) {
  const tokens = tokenize(text);
  const groupOf = new Map();
  let source = '';
  tokens.forEach((token, index) => {
    if (isRenameable(tokens, index)) {
      const known = groupOf.get(token);
      if (known) source += `\\k<${known}>`;
      else {
        const group = `n${groupOf.size}`;
        groupOf.set(token, group);
        source += `${index === 0 ? '(?<![\\w$])' : '(?<![\\w$.])'}(?<${group}>[A-Za-z_$][\\w$]*)(?![\\w$])`;
      }
    } else {
      source += escapeRegExp(token);
    }
  });
  return { regex: new RegExp(source, 'g'), groupOf, tokens };
}

function freshName(base, taken) {
  for (let suffix = 0; ; suffix++) {
    const candidate = `_wb${base.replace(/\W/g, '')}${suffix || ''}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function rewrite(text, local, shared, inFile) {
  const tokens = tokenize(text);
  const mapped = new Set(local.values());
  const introduced = new Map();
  return tokens.map((token, index) => {
    if (!isRenameable(tokens, index)) {
      if (token[0] === '`') return token.replace(/\$\{([^}]*)\}/g, (all, inner) => `\${${rewrite(inner, local, shared, inFile)}}`);
      return token;
    }
    if (local.has(token)) return local.get(token);
    if (shared.has(token)) return shared.get(token);
    if (introduced.has(token)) return introduced.get(token);
    const name = mapped.has(token) || [...shared.values()].includes(token) ? freshName(token, inFile) : token;
    introduced.set(token, name);
    return name;
  }).join('');
}

function findBestPrefix(text, tokens, renameable) {
  let low = 1;
  let high = tokens.length;
  let best = 0;
  let where = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const prefix = tokens.slice(0, mid).join('');
    let regex;
    try {
      regex = compile(prefix).regex;
    } catch {
      high = mid - 1;
      continue;
    }
    const match = regex.exec(text);
    if (match) {
      best = mid;
      where = match.index + match[0].length;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { matchedTokens: best, totalTokens: tokens.length, continuesWith: tokens.slice(best, best + 12).join(''), found: where >= 0 ? text.slice(where, where + 120) : '' };
}

function isPlainText(from) {
  const tokens = tokenize(from);
  return !tokens.some((token, index) => isRenameable(tokens, index));
}

function mentionsRename(text, shared) {
  const renamed = name => shared.has(name) && shared.get(name) !== name;
  const tokens = tokenize(text);
  return tokens.some((token, index) => {
    if (token[0] === '`') return [...templateIdentifiers(token)].some(renamed);
    return isRenameable(tokens, index) && renamed(token);
  });
}

function portList(newText, patches) {
  const results = [];
  const sharedVotes = new Map();
  const matched = patches.map(([from, to, count]) => {
    const compiled = compile(from);
    const hits = [...newText.matchAll(compiled.regex)];
    const verbatim = newText.split(from).length - 1;
    const bindings = new Map();
    if (hits.length) {
      for (const [name, group] of compiled.groupOf) bindings.set(name, hits[0].groups[group]);
      const consistent = hits.every(hit => [...compiled.groupOf].every(([name, group]) => hit.groups[group] === bindings.get(name)));
      if (!consistent) return { from, to, count, hits, compiled, verbatim, bindings, inconsistent: true };
      for (const [name, value] of bindings) {
        if (!sharedVotes.has(name)) sharedVotes.set(name, new Map());
        const votes = sharedVotes.get(name);
        votes.set(value, (votes.get(value) || 0) + 1);
      }
    }
    return { from, to, count, hits, compiled, verbatim, bindings };
  });
  const shared = new Map();
  for (const [name, votes] of sharedVotes) if (votes.size === 1) shared.set(name, [...votes.keys()][0]);
  const inFile = new Set(tokenize(newText).filter(token => IDENTIFIER.test(token)));
  for (const entry of matched) {
    const { from, to, count, hits, verbatim } = entry;
    if (entry.inconsistent) {
      results.push({ status: 'failed', from, reason: 'the pattern matched places that use different variable names' });
      continue;
    }
    if (!hits.length) {
      results.push({ status: 'failed', from, reason: 'not found', closest: findBestPrefix(newText, entry.compiled.tokens) });
      continue;
    }
    const plain = isPlainText(from);
    if (hits.length !== count && !plain) {
      results.push({ status: 'failed', from, reason: `expected ${count} match(es), found ${hits.length}` });
      continue;
    }
    const nextFrom = hits[0][0];
    const nextTo = verbatim === hits.length && [...entry.bindings].every(([name, value]) => name === value) && !mentionsRename(to, shared) ? to : rewrite(to, entry.bindings, shared, inFile);
    results.push({ status: nextFrom === from ? 'unchanged' : 'renamed', from: nextFrom, to: nextTo, count: hits.length, renames: [...entry.bindings].filter(([name, value]) => name !== value), countChanged: hits.length !== count });
  }
  return results;
}

function apply(text, list) {
  let out = text;
  for (const [from, to] of list) out = out.split(from).join(to);
  return out;
}

module.exports = { portList, apply, tokenize, compile, rewrite, isRenameable, findBestPrefix, templateIdentifiers };
