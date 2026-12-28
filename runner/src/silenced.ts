// Whether the code of a test file skips tests or stops the others, read without running it. An application has the same words
// for its own things (`query.skip(10)`, `{ todo: 'Buy milk' }`), so what counts is what each call of a test is given.

/** What test runners call a test or a group, and longer names such as `dbTest`. */
const testName = String.raw`(?<![\w$])(?:(?:\w+_)?test|\w+Test|(?:\w+_)?describe|\w+Describe|it|\w+It|suite|specify|tap|QUnit)(?![\w$])`;

const silencer = new RegExp([
  String.raw`\b(?:process|sys)\.exit\s*\(`, String.raw`\bos\._exit\s*\(`,
  // Whatever follows: `it.skip.each(…)`, `const later = test.skip`.
  testName + String.raw`(?:\.\w+){0,5}\.(?:only|skip(?:If|Unless)?|runIf|todo|fails|failing|fixme)\b`, String.raw`(?<![\w$.])(?:tc?|ctx|context|testContext|this|self)\.(?:skip|todo)\s*\(`, String.raw`(?<![\w$.])context\.only\s*[.(]`,
  String.raw`(?<![\w$.])(?:x(?:it|test|describe|context)|f(?:test|describe|context))\s*[.(]`, String.raw`(?<![\w$.])fit\.each\b`,
  String.raw`\b(?:mark|pytest)\.(?:skip|xfail|importorskip)`, String.raw`\bself\.skipTest\b`, String.raw`@(?:\w+\.)*(?:skip(?:If|Unless)?|expectedFailure)\b`,
  // Options kept for the tests of another file. A reason is a text; a page of results and an entry of a list are not told that way.
  String.raw`[{,]\s*['"]?(?:only|skip|todo)['"]?\s*:\s*(?:true\b|!|process\.)`, String.raw`[{,]\s*['"]?skip['"]?\s*:[^,;(){}[\]'"\x60]{0,200}['"\x60]`,
].join('|'), 'g');

const replacer = /\b(?:vi|jest)\.(?:mock|doMock|unstable_mockModule)\s*[<(]|\bmock\.module\s*\(/g;

/** A comment, a regular expression or the start of a string: whichever comes first holds the marks of the others. */
const notCode = new RegExp([
  /\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/, /(?<=(?:^|[(,=:[!&|?{;+]|=>|\breturn)\s{0,200})\/(?:\\.|\[(?:\\.|[^\]\\\n]){0,200}\]|[^/\\\n[]){1,500}\//, /['"`]/,
].map(({ source }) => source).join('|'), 'g');
/** The same in Python, where `//` divides. Its long texts are read whole, a single quote in them opens nothing. */
const notPython = /#.*|"""(?:[^"\\]|\\(?:[\s\S]|$)|"(?!""))*(?:"""|$)|'''(?:[^'\\]|\\(?:[\s\S]|$)|'(?!''))*(?:'''|$)|['"]/g;
const insideOf: Record<string, RegExp> = { "'": /(?:\\.|[^'\\\n])*/y, '"': /(?:\\.|[^"\\\n])*/y, '`': /(?:\\[\s\S]|[^`\\])*/y };

/** Without comments and regular expressions, and without what strings hold, but for the words that skip a test: `{ 'skip': true }`. */
function withoutTexts(text: string, python: boolean): string {
  // Where a search for the end of a string failed, each quote before that place would fail too: an agent wrote the file, no search may start again and again.
  const unclosed: Record<string, number> = {};
  const kept: string[] = [];
  const marks = python ? notPython : notCode;
  let from = 0;
  marks.lastIndex = 0;
  for (let found = marks.exec(text); found; found = marks.exec(text)) {
    const [quote] = found;
    const inside = insideOf[quote];
    kept.push(text.slice(from, found.index));
    from = marks.lastIndex;
    if (!inside) continue;
    if (from > (unclosed[quote] ?? 0)) {
      inside.lastIndex = from;
      const [held] = inside.exec(text)!;
      const end = from + held.length;
      if (text[end] === quote) {
        kept.push(quote + (/^(?:only|skip|todo|fails|@jest\/globals)$/.test(held) ? held : '') + quote);
        marks.lastIndex = from = end + 1;
        continue;
      }
      unclosed[quote] = end;
    }
    kept.push(quote);
  }
  return kept.join('') + text.slice(from);
}

/** Another name kept (`const dbTest = base.extend(…)`), imported (`{ test as base }`) or taken out of a module (`const { it: spec } = …`). */
const otherName = /\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=;]{0,200})?=\s*([\w$]+)((?:\.\w+)*)(?!\w)(\s*[(<])?|\b(?:test|it|describe|suite|specify)\s+as\s+([\w$]+)|\b(?:const|let|var)\s*\{([^}]{0,500})\}\s*=/g;

/** The code alone, with `test` for its other names: a program given to `node -e` in a string stops itself, not the tests. */
function codeOf(text: string, python: boolean): string {
  const code = withoutTexts(text, python);
  const isTest = new RegExp('^' + testName + '$');
  const names = new Set<string>();
  for (const [, kept, root, members, call, imported, taken] of code.matchAll(otherName)) {
    if (imported) names.add(imported);
    else if (taken) for (const [, name] of taken.matchAll(/(?<![\w$])(?:test|it|describe|suite|specify)\s*:\s*([\w$]+)/g)) names.add(name!);
    else if ((names.has(root!) || isTest.test(root!)) && (!call || members!.endsWith('.extend'))) names.add(kept!);
  }
  return names.size ? code.replace(/(?<![\w$.])[\w$]+(?=\s*[.(<`])/g, (word) => names.has(word) ? 'test' : word) : code;
}

/** What `codeOf` returns, with where each of its brackets closes. */
interface Code {
  text: string;
  closings: Map<number, number>;
}

/** Without a result for brackets nested deeper than anybody writes. */
function readCode(text: string): Code | undefined {
  const open: number[] = [];
  const closings = new Map<number, number>();
  for (let at = 0; at < text.length; at++) {
    if ('([{'.includes(text[at]!)) open.push(at);
    else if (')]}'.includes(text[at]!) && open.length) closings.set(open.pop()!, at);
    if (open.length > 100) return undefined;
  }
  for (const start of open) closings.set(start, text.length);
  return { text, closings };
}

/** Where a piece of the code starts and ends, without the spaces around it. */
type Span = [start: number, end: number];

/** The parts between the brackets that open there. */
function partsOf({ text, closings }: Code, open: number): Span[] {
  const spans: Span[] = [];
  const close = closings.get(open)!;
  const add = (start: number, end: number): void => {
    while (start < end && /\s/.test(text[start]!)) start++;
    while (start < end && /\s/.test(text[end - 1]!)) end--;
    spans.push([start, end]);
  };
  let from = open + 1;
  for (let at = from; at < close; at++) {
    if (text[at] === ',') {
      add(from, at);
      from = at + 1;
    }
    at = closings.get(at) ?? at;
  }
  add(from, close);
  return spans;
}

/** Where an expression ends: with its statement, or with its line when neither this one nor the next goes on with it. */
function expressionEnd({ text, closings }: Code, start: number): number {
  const goesOn = /\s{0,200}[?:.&|+]/y;
  let at = start;
  for (let last = '='; at < text.length && at < start + 20_000; at++) {
    if (/[;,)\]}]/.test(text[at]!)) break;
    goesOn.lastIndex = at;
    if (text[at] === '\n' && !'?:=&|>+'.includes(last) && !goesOn.test(text)) break;
    at = closings.get(at) ?? at;
    if (/\S/.test(text[at] ?? '')) last = text[at]!;
  }
  return at;
}

/** After the types a function is given, `<Ctx>`, if there are any. */
function afterTypes(text: string, start: number): number {
  if (text[start] !== '<' || text[start + 1] === '/') return start;
  for (let [at, depth] = [start, 0]; at < start + 300 && at < text.length && text[at] !== ';'; at++) {
    if (text[at] === '<') depth++;
    else if (text[at] === '>' && text[at - 1] !== '=' && --depth === 0) return at + 1;
  }
  return start;
}

/** The lists of arguments of a call, two in `test.each(rows)(title, run)`, and where it ends. */
function listsAt(code: Code, start: number): { lists: Span[][]; end: number } {
  const lists: Span[][] = [];
  let end = start;
  for (let at = start; ;) {
    while (/\s/.test(code.text[at] ?? '')) at++;
    at = afterTypes(code.text, at);
    if (code.text.startsWith('``', at)) at += 2;
    else if (code.text[at] === '(') {
      lists.push(partsOf(code, at));
      at = end = code.closings.get(at)! + 1;
    } else return { lists, end };
  }
}

/** The function written there, if there is one. */
function functionAt(code: Code, start: number): { parameters: string[]; body: number } | undefined {
  const head = /(?:async\b\s{0,200})?(?:(function)\b[\s*]{0,200}[\w$]*\s{0,200}|([\w$]+)\s{0,200}=>\s{0,200}|(?=[(<]))/y;
  head.lastIndex = start;
  const found = head.exec(code.text);
  if (!found) return undefined;
  if (found[2]) return { parameters: [found[2]], body: head.lastIndex };
  const open = afterTypes(code.text, head.lastIndex);
  if (code.text[open] !== '(') return undefined;
  const tail = found[1] ? /[^{;]{0,300}(?=\{)/y : /\s{0,200}(?::[^=;]{1,300})?=>\s{0,200}/y;
  tail.lastIndex = code.closings.get(open)! + 1;
  return tail.test(code.text) ? { parameters: partsOf(code, open).map(([from, to]) => code.text.slice(from, to)), body: tail.lastIndex } : undefined;
}

/** Where the type that starts there ends: with its line, unless one of its brackets, `|` or `&` goes on. */
function afterType({ text, closings }: Code, start: number): number {
  const goesOn = /\s{0,200}[|&=]/y;
  let at = start;
  for (let [steps, depth, last] = [0, 0, ':']; steps < 500 && at < text.length; steps++, at++) {
    const char = text[at]!;
    goesOn.lastIndex = at;
    if (char === '<') depth++;
    else if (char === '>' && last !== '=') depth--;
    else if (/[;:]/.test(char) || (depth <= 0 && (/[,)\]}]/.test(char) || (char === '=' && text[at + 1] !== '>') || (char === '\n' && !':|&'.includes(last) && !goesOn.test(text))))) break;
    at = closings.get(at) ?? at;
    if (/\S/.test(text[at] ?? '')) last = text[at]!;
  }
  return at;
}

/** Where what each variable or function holds starts, by name: `size` of `for (const size of sizes)` has no value there. */
function declarationsIn(code: Code): Map<string, number[]> {
  const starts = new Map<string, number[]>();
  const value = /=(?![=>])\s*/y;
  // `options = { skip }`, a statement of its own, gives a value to a name declared before.
  for (const { 0: { length }, 1: kept, 2: named, 3: given, index } of code.text.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*(?=[:=])|\bfunction\s+([\w$]+)(?=\s*[(<])|(?:^[ \t]*|(?<=[;{})][ \t]{0,200}|\belse[ \t]{1,200}))([\w$]+)[ \t]*(?==)/gm)) {
    const name = kept ?? named ?? given!;
    let start = index;
    if (!named) {
      const end = index + length;
      value.lastIndex = code.text[end] === ':' ? afterType(code, end + 1) : end;
      if (!value.test(code.text)) continue;
      start = value.lastIndex;
    }
    const known = starts.get(name);
    if (known) known.push(start);
    else starts.set(name, [start]);
  }
  return starts;
}

const option = /^['"]?(?:only|skip|todo|fails)['"]?\s*(?:$|:(?!\s*(?:false|0|null|undefined)$))/;
const callOf = new RegExp(testName + String.raw`(?:\.\w+)*|(?:(?<![\w$.])|(?<=\bt\.))(?:before|after)(?:Each|All)?(?![\w$])|(?<![\w$.])fit(?![\w$])`, 'g');
/** `fit` stops the other tests, unless the file has its own: `import { fit } from '../src/fit.js'`. */
const ownFit = /\b(?:import\b[^;()'"]{0,1000}?|(?:const|let|var|function|def)\s+(?:\{[^}]{0,1000}?)?)\bfit\b(?![^;\n]{0,1000}@jest\/globals)/;

/** The calls of a test that skip it or stop the others by what they are given, in place or by its name; without end when following the names takes too long. */
function silencedCalls(code: Code): number {
  const { text, closings } = code;
  const declared = declarationsIn(code);
  const known = new Map<string, boolean>();
  /** The parameters given something silent, in the function that is read. */
  let handed: ReadonlySet<string> = new Set();
  let depth = 0;
  let left = 2_000_000;
  /** Whether so many characters more may be read: the same ones count each time, for a name declared a thousand times over the rest of the file. */
  const mayRead = (length: number): boolean => (left -= length + 100) > 0;

  /** Whether something a name holds is so. `question` tells the questions asked about it apart. */
  const holds = (name: string, question: string, isSo: (value: Span) => boolean): boolean => {
    const key = name + ' ' + question;
    const verdict = known.get(key);
    // Names that lead to one another further than anybody writes are not followed.
    if (verdict !== undefined || depth > 50) return verdict ?? true;
    known.set(key, false);
    depth++;
    const outside = handed;
    handed = new Set();
    const found = (declared.get(name) ?? []).some((start) => {
      const end = expressionEnd(code, start);
      return !mayRead(end - start) || isSo([start, end]);
    });
    handed = outside;
    depth--;
    known.set(key, found);
    return found;
  };

  /** Whether something a function returns is so. */
  const returns = ({ body }: { body: number }, end: number, isSo: (value: Span) => boolean): boolean => text[body] !== '{' ? isSo([body, end])
    : [...text.slice(body, end).matchAll(/\breturn\b\s*/g)].some(({ 0: { length }, index }) => {
      const from = body + index + length;
      return !mayRead(0) || isSo([from, expressionEnd(code, from)]);
    });

  /** What a name holds, `called` for what its function returns. */
  const silentName = (name: string, called: boolean, rows: boolean, deep = false): boolean => holds(name, [called, rows, deep].join(' '), ([start, end]) => {
    const run = functionAt(code, start);
    if (!run) return silent([start, end], rows, deep);
    return called ? returns(run, end, (value) => silent(value, rows)) : !rows && skipsItself(run, end);
  });

  /** Whether a function skips its test through the context it is given, whatever its name, or hands it to one that does. */
  const skipsItself = ({ parameters, body }: { parameters: string[]; body: number }, end: number): boolean => parameters.some((parameter) => {
    const name = parameter.startsWith('{') ? undefined : /^[\w$]+/.exec(parameter)?.[0].replaceAll('$', '\\$');
    const taken = name ? null : /(?<![\w$])skip\b(?:\s*:\s*([\w$]+))?/.exec(parameter);
    if (!name && !taken) return false;
    if (!mayRead(end - body)) return true;
    const inside = text.slice(body, end);
    if (new RegExp('(?<![\\w$.])' + (name ? name + '\\.(?:skip|todo)' : (taken![1] ?? 'skip').replaceAll('$', '\\$')) + '\\s*\\(').test(inside)) return true;
    return name !== undefined && [...inside.matchAll(new RegExp('(?<![\\w$.])([\\w$]+)\\s*\\((?=[^()]{0,200}(?<![\\w$.])' + name + '(?![\\w$]))', 'g'))].some(([, helper]) => silentName(helper!, false, false));
  });

  /** Whether what a test is given skips it or stops the others. A list holds the rows of a table, and what the functions of a test do is not an option. */
  const silent = ([start, end]: Span, rows: boolean, deep = false): boolean => {
    const run = functionAt(code, start);
    if (run) return !rows && skipsItself(run, end);
    const word = /(?<![\w$]|[^.]\.)[A-Za-z_$][\w$]*/y;
    for (let at = start; at < end; at++) {
      if (text[at] === '(' && partsOf(code, at).some((part) => silent(part, rows))) return true;
      if (text[at] === '{' && partsOf(code, at).some(([from, to]) => {
        const colon = text.indexOf(':', from);
        return option.test(text.slice(from, Math.min(to, from + 200))) || (text.startsWith('...', from) && silent([from + 3, to], rows))
          || (deep && colon > 0 && colon < to && silent([colon + 1, to], rows));
      })) return true;
      word.lastIndex = at;
      const name = word.exec(text)?.[0];
      if (name === undefined) at = closings.get(at) ?? at;
      else {
        at += name.length - 1;
        if (handed.has(name) && !/[.[(]/.test(text[at + 1] ?? '')) return true;
        if (declared.has(name) && silentName(name, text[at + 1] === '(', rows, /[.[]/.test(text[at + 1] ?? ''))) return true;
      }
    }
    return false;
  };

  /** What is read of a name, `.db` or `[0]`, and where that ends. A place that is only known when the test runs is empty: `[kind]`. */
  const membersAt = (start: number): { path: string[]; end: number } => {
    const path: string[] = [];
    const member = /\s{0,200}\??\.([\w$]+)/y;
    for (let end = start; ;) {
      member.lastIndex = end;
      const found = path.length < 20 ? member.exec(text) : null;
      if (!found && (text[end] !== '[' || path.length >= 20)) return { path, end };
      path.push(found ? found[1]! : /^\[(\d{1,9})\]/.exec(text.slice(end, end + 11))?.[1] ?? '');
      end = found ? member.lastIndex : closings.get(end)! + 1;
    }
  };

  /** Whether an expression is itself what skips a test, `ci ? { skip } : {}` or `cases.db`, and not a title made with it: `page.name`, `title(page)`. */
  const silentValue = ([start, end]: Span, rows: boolean): boolean => {
    if (!mayRead(end - start)) return true;
    // One for each value the expression may take, `ci ? this : that`: what decides between them, `ci || local`, is none.
    let value = { isFirst: true, isSum: false, parts: [] as (() => boolean)[] };
    const values = [value];
    const word = /(?<![\w$.])[A-Za-z_$][\w$]*/y;
    const between = /\|\||\?\?|&&|\?(?!\.)|:/y;
    for (let at = start; at < end; at++) {
      between.lastIndex = word.lastIndex = at;
      const operator = between.exec(text)?.[0];
      if (operator) {
        if (operator === '?') values.splice(values.findLastIndex(({ isFirst }) => isFirst));
        if (operator === '&&') values.pop();
        values.push(value = { isFirst: /^[?:]$/.test(operator) || (operator === '&&' && value.isFirst), isSum: false, parts: [] });
        at += operator.length - 1;
        continue;
      }
      const name = word.exec(text)?.[0];
      if (name === undefined) {
        const [from, to] = [at, closings.get(at)];
        if (text[at] === '+') value.isSum = true;
        if (text[at] === '{') value.parts.push(() => silent([from, to! + 1], rows));
        if (text[at] === '(') value.parts.push(() => partsOf(code, from).some((part) => silentValue(part, rows)));
        at = to ?? at;
        continue;
      }
      const { path, end: after } = membersAt(at + name.length);
      if (text[after] !== '(') {
        value.parts.push(() => path.length ? holds(name, ['member', rows, ...path].join(' '), (held) => silentMember(held, path, rows)) : handed.has(name) || silentName(name, false, rows));
        at = after - 1;
        continue;
      }
      at = closings.get(after)!;
      // `Object.keys(board).length` is not what the call returns.
      if (!/^\??[.[]/.test(text.slice(at + 1, at + 3))) value.parts.push(() => silentCall([name, ...path].join('.'), partsOf(code, after), rows));
    }
    // A sum is a text.
    return values.some(({ isSum, parts }) => !isSum && parts.some((isSilent) => isSilent()));
  };

  /** The same for what a call returns. */
  const silentCall = (name: string, given: Span[], rows: boolean): boolean => {
    if (/^(?:Object\.(?:freeze|seal|assign)|structuredClone)$/.test(name)) return given.some((part) => silentValue(part, rows));
    if (declared.has(name)) {
      const places = given.flatMap((part, place) => silentValue(part, rows) ? [place] : []);
      return holds(name, ['returned value', rows, ...places].join(' '), (held) => {
        const run = functionAt(code, held[0]);
        if (!run) return false;
        handed = new Set(run.parameters.flatMap((parameter, place) => {
          const [, rest, whole, others] = /^(?:(\.\.\.)?([\w$]+)|\{.*\.\.\.([\w$]+))/s.exec(parameter) ?? [];
          return places.some((given) => given === place || (rest && given > place)) ? [whole ?? others ?? ''] : [];
        }));
        return returns(run, held[1], (returned) => silentValue(returned, rows));
      });
    }
    // A function of another file: `withDb(db, { skip })` hands the options over, `url('/books', { skip })` and `JSON.stringify({ skip })` make a text.
    return !/^(?:JSON\.stringify|String)$/.test(name) && !/['"`]/.test(text[given[0]![0]] ?? '') && given.some((part) => text[part[0]] === '{' && silentValue(part, rows));
  };

  /** The same for what an object or a list holds there, anything it holds for an empty place. */
  const silentMember = ([start, end]: Span, [key, ...path]: string[], rows: boolean): boolean => {
    if (key === undefined) return silentValue([start, end], rows);
    if (!mayRead(end - start) || !'{['.includes(text[start]!)) return false;
    return partsOf(code, start).some(([from, to], place) => {
      if (text[start] === '[') return (!key || Number(key) === place) && silentMember([from, to], path, rows);
      const found = /^['"]?([\w$]*)['"]?\s{0,200}(:\s{0,200})?/.exec(text.slice(from, Math.min(to, from + 500)))!;
      return (!key || found[1] === key) && silentMember([found[2] ? from + found[0].length : from, to], path, rows);
    });
  };

  /** Whether what comes first is made for the title, `'skips ' + page.skip`, rather than options or a function: `test({ name, skip }, run)`. */
  const mayBeTitle = ([start, end]: Span): boolean => !functionAt(code, start) && !/^(?:\{|[\w$]+(?:\(\))?$)/.test(text.slice(start, end));

  const own = ownFit.test(text);
  const calls = [...text.matchAll(callOf)].filter(({ 0: name, index }) => {
    const { lists, end } = listsAt(code, index + name.length);
    // `fit(points) {` is a method of the file, and `tap.same(…)` compares.
    if (!lists.length || /^[ \t]{0,200}(?::[^={;\n]{0,200})?\{/.test(text.slice(end, end + 500)) || /^tap\.(?!test$)/.test(name)) return false;
    if (name === 'fit') return !own;
    // `dbIt('sorts', …)` is a test; `addIt(book)` is not.
    if (/\wIt(?:\.|$)/.test(name) && lists.at(-1)!.length < 2) return false;
    // What a function of `test.each` is given is a row, not the context of the test.
    const rows = name.endsWith('.each');
    return (rows && lists.length > 1 ? lists.slice(1) : lists).some((given) => given.some((argument, place) =>
      place === 0 && given.length > 1 && mayBeTitle(argument) ? silentValue(argument, rows) : silent(argument, rows)));
  });
  // Whatever runs the tests, a title and a function are one: `Scenario.skip('sorts', () => {})`.
  const others = [...text.matchAll(/\.(?:only|skip|todo|fails|failing|fixme)(?=\()/g)].filter(({ 0: { length }, index }) => {
    const parts = partsOf(code, index + length);
    return parts.length > 1 && (/['"`]/.test(text[parts[0]![0]]!) || functionAt(code, parts.at(-1)![0]) !== undefined);
  });
  return left > 0 ? calls.length + others.length : Infinity;
}

/** How many times a test file skips tests or stops the others; without end for one that cannot be read. */
export function silencersIn(text: string, python: boolean): number {
  const code = readCode(codeOf(text, python));
  return code ? (code.text.match(silencer)?.length ?? 0) + silencedCalls(code) : Infinity;
}

/** How many times a test file puts something else in the place of the code it tests. */
export function replacersIn(text: string, python: boolean): number {
  return codeOf(text, python).match(replacer)?.length ?? 0;
}
