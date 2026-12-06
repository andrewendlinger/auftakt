/**
 * Ein Zeilenanfang ist kein Befehl (WP-85), write half — see docs/DECISIONS.md under that heading.
 * The vendor's `escapeMarkdownSyntax` escapes inline syntax character by character, but every
 * CommonMark block construct is decided at the start of a line: `+ Punkt A`, `# Titel`,
 * `2026. Jubiläum`, `1) eins`, `---` — and, after a hard break, a setext `===` or a GFM delimiter
 * row — were stored verbatim and read back as structure.
 *
 * So the unit is the line, and this runs on the serialized paragraph, after the vendor's escape and
 * `encodeHtmlEntities`. Each construct is decided by one position — the first non-space character,
 * or the punctuation after an ordered list's digits — so a line needs at most one backslash, and a
 * line already beginning with one matches no rule.
 *
 * Deliberately no rule for:
 * - `>` — `encodeHtmlEntities` has made it a character reference, which starts no block. That is
 *   semantics the dialect rests on (the reader whitelists `<u>` and the colour span because
 *   everything else is encoded); `quote` and `colorInQuote` in `check-markdown.ts` pin it.
 * - `<` — eaten by the same encoding. The dialect's two raw tags are not CommonMark type-6 tags and
 *   never alone on their line, so they open no HTML block (`colorWholeParagraph`).
 * - A backtick, `~`, `_` — already dead through the vendor's inline escape. An implementation
 *   detail, so `check-markdown.ts` guards each with a serialize case rather than a rule here.
 * - A bare leading pipe — a header row alone is no table; the delimiter row (fourth rule) is.
 *
 * `*` rides along in the bullet class anyway, so correctness does not hang on the vendor's set.
 */

/**
 * One rule per construct, tried in order; the first that changes the line wins. Each matches the
 * indent (`$1`) and the one character to defuse (`$2`), the rest in a lookahead, so the replacement
 * is always the insertion `'$1\\$2'`. Any indentation, tabs included, not CommonMark's three spaces:
 * with `codeIndented` disabled (WP-49), `    - vier` is a list to the reader.
 */
const LINE_RULES: readonly RegExp[] = [
  // Aufzählung: `- `, `+ `, `* ` — auch allein auf der Zeile, das ist ein leerer Listenpunkt.
  /^([ \t]*)([-+*])(?=[ \t]|$)/,
  // Nummerierung: `1.` und `1)`. Höchstens **neun** Ziffern, denn `1234567890.` ist keine Liste —
  // und der Backslash steht vor der Interpunktion, nicht vor der Ziffer: `\1.` ist in CommonMark
  // kein Escape (Ziffern sind keine ASCII-Interpunktion) und bliebe sichtbar im Text stehen.
  /^([ \t]*\d{1,9})([.)])(?=[ \t]|$)/,
  // Überschrift: ein bis sechs `#`, gefolgt von Leerraum oder Zeilenende. Nur das erste `#` wird
  // escaped — danach beginnt die Zeile mit einem Backslash und ist keine Überschrift mehr.
  /^([ \t]*)(#)(?=#{0,5}(?:[ \t]|$))/,
  // Trennlinie (`---`, `- - -`), Setext-Unterstrich der Ebene 2 (`--`) und die Trennzeile einer
  // GFM-Tabelle (`| --- | --- |`, `--- | ---`, `:-:|:-:`) sind **eine** Form: eine Zeile aus nichts
  // als Strich, Doppelpunkt, Pipe und Leerraum, die mindestens einen Strich enthält. Die Kopfzeile
  // der Tabelle braucht keinen eigenen Fall — ohne Trennzeile gibt es keine Tabelle.
  /^([ \t]*)(?=[-:| \t]*-)([-:|])(?=[-:| \t]*$)/,
  // Setext-Überschrift der Ebene 1: eine Zeile aus nichts als `=`.
  /^([ \t]*)(=)(?==*[ \t]*$)/,
];

/** The one backslash a line needs, or the line unchanged. */
function escapeLine(line: string): string {
  for (const rule of LINE_RULES) {
    const escaped = line.replace(rule, '$1\\$2');
    if (escaped !== line) return escaped;
  }
  return line;
}

/**
 * Defuse every line of a serialized block that would otherwise open a construct nobody wrote.
 * Idempotent: after a rule fires, the tested position holds a backslash, in no rule's class. Every
 * escaped character is ASCII punctuation, so both parsers consume the backslash on the way in.
 */
export function escapeBlockStarts(markdown: string): string {
  return markdown.split('\n').map(escapeLine).join('\n');
}
