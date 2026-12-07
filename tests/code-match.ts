import assert from 'node:assert/strict';

/**
 * Source-text checks were written against compact, unformatted code such as `a=b` and `f(x,y)`.
 * Prettier lays the same code out as `a = b` and `f(x, y)`, or across several lines. `codePattern`
 * turns a pattern into one that accepts any whitespace between code tokens and still requires
 * every token in the same order, so a check means the same thing whatever the layout.
 *
 * Whitespace is allowed wherever one side is punctuation; two word characters stay joined, and a
 * literal space between two word characters still needs at least one whitespace character.
 */
type Atom = {
  text: string;
  kind: 'word' | 'punct' | 'space' | 'other' | 'open' | 'close' | 'alt' | 'anchor';
};

function atomsOf(source: string): Atom[] {
  const atoms: Atom[] = [];
  let index = 0;
  const quantifier = () => {
    const match = /^(?:[*+?]|\{\d+(?:,\d*)?\})\??/.exec(source.slice(index));
    if (!match) return '';
    index += match[0].length;
    return match[0];
  };
  while (index < source.length) {
    const char = source[index];
    let text: string;
    let kind: Atom['kind'];
    if (char === '\\') {
      const rest = source.slice(index);
      const match =
        /^\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[A-Za-z]|[pPk][{<][^}>]*[}>]|\d+|[\s\S])/.exec(
          rest
        );
      text = match ? match[0] : rest.slice(0, 2);
      index += text.length;
      const escaped = text.slice(1);
      if (escaped.length === 1 && /[^A-Za-z0-9]/.test(escaped))
        kind = /\w/.test(escaped) ? 'word' : 'punct';
      else kind = 'other';
    } else if (char === '[') {
      let end = index + 1;
      if (source[end] === '^') end++;
      if (source[end] === ']') end++;
      while (end < source.length && source[end] !== ']') end += source[end] === '\\' ? 2 : 1;
      text = source.slice(index, end + 1);
      index = end + 1;
      kind = 'other';
    } else if (char === '(') {
      const match = /^\((?:\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>))?/.exec(source.slice(index))!;
      text = match[0];
      index += text.length;
      atoms.push({ text, kind: 'open' });
      continue;
    } else if (char === ')') {
      index++;
      atoms.push({ text: ')' + quantifier(), kind: 'close' });
      continue;
    } else if (char === '|') {
      index++;
      atoms.push({ text: '|', kind: 'alt' });
      continue;
    } else if (char === '^' || char === '$') {
      index++;
      atoms.push({ text: char, kind: 'anchor' });
      continue;
    } else {
      text = char;
      index++;
      kind = char === ' ' ? 'space' : char === '.' ? 'other' : /\w/.test(char) ? 'word' : 'punct';
      // In compact code one line held a whole function; formatted, the same code spans lines.
      if (char === '.') text = '[\\s\\S]';
    }
    const quantified = quantifier();
    atoms.push({ text: text + quantified, kind: quantified && kind !== 'space' ? 'other' : kind });
  }
  return atoms;
}

/**
 * What Prettier may put between two tokens, none of which changes the code: whitespace, grouping
 * parentheses it adds or drops (around JSX, ternaries, `await` and mixed operators), the `{' '}`
 * it writes to keep a space in JSX text across a line break, and the semicolon it adds before a
 * closing brace.
 */
const layout = "(?:\\{' '\\}|[\\s()])";
const flexible = `${layout}*`;
const separator = `${layout}+`;

function layoutBefore(_previous: Atom, atom: Atom) {
  if (atom.text === '\\}' || atom.text === '}') return "(?:\\{' '\\}|[\\s();])*";
  return flexible;
}
const cache = new Map<string, RegExp>();

export function codePattern(pattern: RegExp): RegExp {
  const key = `${pattern.source}/${pattern.flags}`;
  const cached = cache.get(key);
  if (cached) return new RegExp(cached.source, cached.flags);
  const atoms = atomsOf(pattern.source);
  let output = '';
  for (let at = 0; at < atoms.length; at++) {
    const atom = atoms[at];
    const previous = atoms[at - 1];
    const next = atoms[at + 1];
    if (atom.kind === 'space') {
      const quantifier = atom.text.slice(1);
      const required =
        quantifier.startsWith('+') ||
        (!quantifier && previous?.kind === 'word' && next?.kind === 'word');
      output += required ? separator : flexible;
      continue;
    }
    if (
      previous &&
      previous.kind !== 'space' &&
      !['open', 'alt', 'anchor'].includes(previous.kind) &&
      !['close', 'alt', 'anchor'].includes(atom.kind) &&
      !(previous.kind === 'word' && atom.kind === 'word')
    )
      output += layoutBefore(previous, atom);
    output += atom.text;
  }
  const result = new RegExp(output, pattern.flags);
  cache.set(key, result);
  return new RegExp(result.source, result.flags);
}

/** The source just after the longest leading part of `pattern` that matches, to show where a check stops. */
function stoppedAt(source: string, pattern: RegExp) {
  let best = '';
  for (let length = pattern.source.length - 1; length > 0; length--) {
    let partial: RegExp;
    try {
      partial = codePattern(new RegExp(pattern.source.slice(0, length), pattern.flags));
    } catch {
      continue;
    }
    const match = partial.exec(source);
    if (match) {
      const end = match.index + match[0].length;
      best = `matched /${pattern.source.slice(0, length)}/ then found: ${JSON.stringify(source.slice(end, end + 160))}`;
      break;
    }
  }
  return best || 'no leading part of the pattern matched';
}

export function codeMatch(source: string, pattern: RegExp, message?: string | Error) {
  const flexiblePattern = codePattern(pattern);
  if (flexiblePattern.test(source)) return;
  const detail = stoppedAt(source, pattern);
  assert.fail(
    `${message ? `${message instanceof Error ? message.message : message}: ` : ''}${detail}`
  );
}

export function codeDoesNotMatch(source: string, pattern: RegExp, message?: string | Error) {
  assert.doesNotMatch(source, codePattern(pattern), message);
}

const literal = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));

function globalPattern(pattern: RegExp) {
  const flexiblePattern = codePattern(pattern);
  return new RegExp(
    flexiblePattern.source,
    flexiblePattern.flags.includes('g') ? flexiblePattern.flags : `${flexiblePattern.flags}g`
  );
}

/** Where `text` first appears in `source` at or after `from`, whatever the layout; -1 when it does not. */
export function codeIndex(source: string, text: string, from = 0) {
  const pattern = globalPattern(literal(text));
  pattern.lastIndex = Math.max(0, from);
  return pattern.exec(source)?.index ?? -1;
}

/** Whether `source` contains `text`, whatever the layout. */
export function codeIncludes(source: string, text: string) {
  return codeIndex(source, text) >= 0;
}

/** What `source.match(pattern)` would give if the source were laid out as the pattern expects. */
export function codeMatchText(source: string, pattern: RegExp) {
  return source.match(codePattern(pattern));
}

/** What `source.matchAll(pattern)` would give if the source were laid out as the pattern expects. */
export function codeMatchAll(source: string, pattern: RegExp) {
  return source.matchAll(globalPattern(pattern));
}
