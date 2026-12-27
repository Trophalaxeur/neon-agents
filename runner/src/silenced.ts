// Whether the code of a test file skips tests or stops the others, read without running it. An application has the same words
// for its own things (`query.skip(10)`, `{ todo: 'Buy milk' }`), so what counts is what each call of a test is given.

/** What test runners call a test or a group, and longer names such as `dbTest`. */
const testCall = String.raw`(?<![\w$])(?:(?:\w+_)?test|\w+Test|(?:\w+_)?describe|\w+Describe|it|\w+It|suite|specify|tap|QUnit)(?:\.\w+)*`;

const silencer = new RegExp([
  String.raw`\b(?:process|sys)\.exit\s*\(`, String.raw`\bos\._exit\s*\(`,
  // Whatever follows: `it.skip.each(…)`, `const later = test.skip`.
  testCall + String.raw`\.(?:only|skip(?:If|Unless)?|runIf|todo|fails|failing|fixme)\b`, String.raw`(?<![\w$.])(?:tc?|ctx|context|testContext|this)\.(?:skip|todo)\s*\(`, String.raw`(?<![\w$.])context\.only\s*[.(]`,
  String.raw`(?<![\w$.])(?:x(?:it|test|describe|context)|f(?:test|describe|context))\s*[.(]`, String.raw`(?<![\w$.])fit\.each\b`,
  String.raw`\b(?:mark|pytest)\.(?:skip|xfail|importorskip)`, String.raw`\bself\.skipTest\b`, String.raw`@(?:\w+\.)*(?:skip(?:If|Unless)?|expectedFailure)\b`,
  // Options kept for the tests of another file.
  String.raw`[{,]\s*['"]?(?:only|skip|todo)['"]?\s*:\s*(?:true\b|!|process\.)`,
].join('|'), 'g');

const replacer = /\b(?:vi|jest)\.(?:mock|doMock|unstable_mockModule)\s*[<(]|\bmock\.module\s*\(/g;

/** Comments, regular expressions, strings: whichever starts first holds the marks of the others. Every search here is bounded: an agent wrote the file. */
const notCode = new RegExp([
  /\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/, /(?<=(?:^|[(,=:[!&|?{;+]|=>|\breturn)\s{0,200})\/(?:\\.|\[(?:\\.|[^\]\\\n]){0,200}\]|[^/\\\n[]){1,500}\//,
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/,
].map(({ source }) => source).join('|'), 'g');

/** Other names of a test: `const dbTest = base.extend(…)`, `import { test as base }`. */
const otherName = new RegExp(String.raw`\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:[\w$]+\.extend\b|` + testCall + String.raw`)|\btest\s+as\s+([\w$]+)`, 'g');

/** The code without its comments and what its strings hold, and with `test` for its other names: a program given to `node -e` stops itself, not the tests. */
function codeOf(text: string): string {
  const code = text.replace(notCode, (found) => /^\//.test(found) ? '' : /^.(?:only|skip|todo|fails|@jest\/globals).$/.test(found) ? found : found.slice(0, 1).repeat(2));
  const names = [...code.matchAll(otherName)].map(([, kept, imported]) => escaped(kept ?? imported!));
  return names.length ? code.replace(new RegExp('(?<![\\w$.])(?:' + names.join('|') + ')(?=\\s*[.(<`])', 'g'), 'test') : code;
}

function escaped(name: string): string {
  return name.replaceAll('$', '\\$');
}

/** The parts between the brackets that open at `start`, and where these close, in what `codeOf` returns. */
function partsOf(code: string, start: number): { parts: string[]; end: number } {
  const parts: string[] = [];
  let [from, depth, at] = [start + 1, 0, start + 1];
  for (; at < code.length; at++) {
    if ('([{'.includes(code[at]!)) depth++;
    else if (')]}'.includes(code[at]!) && depth-- === 0) break;
    else if (code[at] === ',' && depth === 0) {
      parts.push(code.slice(from, at).trim());
      from = at + 1;
    }
  }
  return { parts: [...parts, code.slice(from, at).trim()], end: at + 1 };
}

/** The expression that starts there: it ends with its statement, or with its line when neither this one nor the next goes on with it. */
function expressionAt(code: string, start: number): string {
  let [depth, at] = [0, start];
  for (; at < code.length; at++) {
    if ('([{'.includes(code[at]!)) depth++;
    else if (')]}'.includes(code[at]!)) {
      if (depth-- === 0) break;
    } else if (depth === 0 && (/[;,]/.test(code[at]!) || (code[at] === '\n' && !/[?:=&|>]\s*$/.test(code.slice(start, at)) && !/^\s*[?:.&|]/.test(code.slice(at, at + 200))))) break;
  }
  return code.slice(start, at).trim();
}

/** Where what each variable or function holds starts, by name. */
function declarationsIn(code: string): Map<string, number[]> {
  const starts = new Map<string, number[]>();
  for (const { 0: { length }, 1: head, 2: kept, 3: named, index } of code.matchAll(/\b(?:const|let|var)\s+(?=(([\w$]+)[^=;]{0,300}?=(?![=>])\s*))|\b(?=function\s+([\w$]+)\s*\()/g)) {
    const name = kept ?? named!;
    starts.set(name, [...starts.get(name) ?? [], index + length + (head?.length ?? 0)]);
  }
  return starts;
}

const aFunction = /^(?:async\b\s*)?(?:function\b|[\w$]+\s*=>|\((?:[^()]|\([^()]*\))*\)\s*(?::[^=]+)?=>)/;
const option = /^['"]?(?:only|skip|todo|fails)['"]?\s*(?:$|:(?!\s*(?:false|0|null|undefined)$))/;

/** Whether an argument, wherever its object stands in it, is an option that skips a test or stops the others. What a function does is not one. */
function hasOption(argument: string): boolean {
  if (aFunction.test(argument)) return false;
  for (let at = 0; at < argument.length; at++) {
    if (!'([{'.includes(argument[at]!)) continue;
    const { parts, end } = partsOf(argument, at);
    // A list holds the rows of `test.each`.
    if (argument[at] === '{' ? parts.some((part) => option.test(part) || (part.startsWith('...') && hasOption(part.slice(3)))) : argument[at] === '(' && parts.some(hasOption)) return true;
    at = end - 1;
  }
  return false;
}

/** Whether a function skips its test through the context it is given, whatever its name. */
function skipsItself(argument: string): boolean {
  const context = /^(?:async\s+)?(?:function\b\s*[\w$]*\s*)?\(?\s*(?:([\w$]+)|\{[^}]{0,300}?\bskip\b)/.exec(argument);
  if (context && context[1] === undefined) return /(?<![\w$.])skip\s*\(/.test(argument);
  return context !== null && new RegExp('(?<![\\w$.])' + escaped(context[1]!) + '\\.(?:skip|todo)\\s*\\(').test(argument);
}

const callOf = new RegExp('(?:' + testCall + String.raw`|(?<![\w$])(?:before|after)(?:Each|All)?|(?<![\w$.])fit)(?=\s*[(<\x60])`, 'g');
/** `fit` stops the other tests, unless the file has its own: `import { fit } from '../src/fit.js'`. */
const ownFit = /\b(?:import\b[^;()'"]{0,1000}?|(?:const|let|var|function|def)\s+(?:\{[^}]{0,1000}?)?)\bfit\b(?![^;\n]{0,1000}@jest\/globals)/;

/** The calls of a test that skip it or stop the others by what they are given, in place or by its name. */
function silencedCalls(code: string): number {
  const silent = (argument: string, rows: boolean): boolean => hasOption(argument) || (!rows && skipsItself(argument));
  const declared = declarationsIn(code);
  const known = new Map<string, boolean>();
  const silentName = (name: string, rows: boolean): boolean => {
    const key = name + ' ' + rows;
    const verdict = known.get(key) ?? (declared.get(name) ?? []).some((start) => silent(expressionAt(code, start), rows));
    known.set(key, verdict);
    return verdict;
  };
  return [...code.matchAll(callOf)].filter(({ 0: name, index }) => {
    // `test.each(rows)(title, run)` holds two lists of arguments.
    const lists: string[][] = [];
    const opening = /(?:\s|``|<[^;()]{0,200}>){0,200}\(/y;
    opening.lastIndex = index + name.length;
    while (opening.test(code)) {
      const { parts, end } = partsOf(code, opening.lastIndex - 1);
      lists.push(parts);
      opening.lastIndex = end;
    }
    if (name === 'fit') return lists.length > 0 && !ownFit.test(code);
    // `dbIt('sorts', …)` is a test; `addIt(book)` is not.
    if (/\wIt(?:\.|$)/.test(name) && !/^['"`]/.test(lists.at(-1)?.[0] ?? '')) return false;
    // What a function of `test.each` is given is a row, not the context of the test.
    const rows = name.endsWith('.each');
    return lists.flat().some((argument) => {
      const names = /^[\w$]+$/.test(argument) ? [argument] : aFunction.test(argument) ? [] : [...argument.matchAll(/\.\.\.([\w$]+)/g)].map((found) => found[1]!);
      return silent(argument, rows) || names.some((kept) => silentName(kept, rows));
    });
  }).length;
}

/** Brackets nested deeper than anybody writes, which would take for ever to read. */
function tooDeep(code: string): boolean {
  let depth = 0;
  for (const char of code) {
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char) && depth > 0) depth--;
    if (depth > 100) return true;
  }
  return false;
}

/** How many times a test file skips tests or stops the others; without end for one that cannot be read. */
export function silencersIn(text: string): number {
  const code = codeOf(text);
  if (tooDeep(code)) return Infinity;
  return (code.match(silencer)?.length ?? 0) + silencedCalls(code);
}

/** How many times a test file puts something else in the place of the code it tests. */
export function replacersIn(text: string): number {
  return codeOf(text).match(replacer)?.length ?? 0;
}
