/**
 * Pragmatic Power Fx validator.
 *
 * Goal: catch the most common syntax errors that would corrupt a canvas app
 * if pasted into Studio (unbalanced delimiters, unterminated strings, etc.)
 * without bringing in the full Microsoft Power Fx parser.
 *
 * This is intentionally permissive: a clean validation does NOT mean the
 * formula is semantically valid — only that it's *probably* well-formed
 * enough to round-trip through Studio without breaking the app.
 */
import type { Control, Screen } from "./yaml.js";

export interface ValidationIssue {
  controlPath: string[];
  property: string;
  message: string;
  excerpt: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

const SHORT_EXCERPT = 80;

export function validateProperty(value: string): string[] {
  const errors: string[] = [];

  // 1. Power Fx values are expected to start with `=`. Empty values OK.
  if (value.length > 0 && !value.startsWith("=")) {
    errors.push("Power Fx values must start with '='");
  }

  // 2. Delimiter and string balance.
  errors.push(...checkBalance(value));

  // 3. Cheap typo guards.
  if (/&&&/.test(value)) errors.push("'&&&' is not a valid operator");
  if (/\|\|\|/.test(value)) errors.push("'|||' is not a valid operator");
  if (/(?<!;);;(?!;)/.test(value)) {
    // single ;; can be intentional in some Power Apps locales (statement
    // separator) so we only warn on *triple* or higher; permissive default.
  }

  return errors;
}

export function validateControl(
  control: Control,
  parentPath: string[] = [],
): ValidationIssue[] {
  const path = [...parentPath, control.name];
  const issues: ValidationIssue[] = [];
  for (const [property, value] of Object.entries(control.properties)) {
    for (const message of validateProperty(value)) {
      issues.push({
        controlPath: path,
        property,
        message,
        excerpt:
          value.length > SHORT_EXCERPT
            ? value.slice(0, SHORT_EXCERPT) + "…"
            : value,
      });
    }
  }
  for (const child of control.children) {
    issues.push(...validateControl(child, path));
  }
  return issues;
}

export function validateScreen(screen: Screen): ValidationResult {
  const issues: ValidationIssue[] = [];
  for (const [property, value] of Object.entries(screen.properties)) {
    for (const message of validateProperty(value)) {
      issues.push({
        controlPath: [],
        property,
        message,
        excerpt:
          value.length > SHORT_EXCERPT
            ? value.slice(0, SHORT_EXCERPT) + "…"
            : value,
      });
    }
  }
  for (const child of screen.children) {
    issues.push(...validateControl(child));
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Balance check that respects Power Fx string and identifier rules:
 *   - "..." string literals; embedded `""` is an escaped quote
 *   - '...' identifier quoting; embedded `''` is an escaped quote
 * Returns one short error per problem found.
 */
function checkBalance(text: string): string[] {
  const errors: string[] = [];
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let inDQ = false;
  let inSQ = false;
  let dqStart = -1;
  let sqStart = -1;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];

    if (inDQ) {
      if (c === '"') {
        if (next === '"') {
          i++;
          continue;
        }
        inDQ = false;
      }
      continue;
    }
    if (inSQ) {
      if (c === "'") {
        if (next === "'") {
          i++;
          continue;
        }
        inSQ = false;
      }
      continue;
    }
    if (c === '"') {
      inDQ = true;
      dqStart = i;
      continue;
    }
    if (c === "'") {
      inSQ = true;
      sqStart = i;
      continue;
    }
    if (c === "(") parens++;
    else if (c === ")") parens--;
    else if (c === "[") brackets++;
    else if (c === "]") brackets--;
    else if (c === "{") braces++;
    else if (c === "}") braces--;

    if (parens < 0) {
      errors.push(`unmatched ')' at offset ${i}`);
      parens = 0;
    }
    if (brackets < 0) {
      errors.push(`unmatched ']' at offset ${i}`);
      brackets = 0;
    }
    if (braces < 0) {
      errors.push(`unmatched '}' at offset ${i}`);
      braces = 0;
    }
  }

  if (inDQ) errors.push(`unterminated "..." string starting at offset ${dqStart}`);
  if (inSQ) errors.push(`unterminated '...' identifier starting at offset ${sqStart}`);
  if (parens > 0) errors.push(`${parens} unclosed '(' parentheses`);
  if (brackets > 0) errors.push(`${brackets} unclosed '[' brackets`);
  if (braces > 0) errors.push(`${braces} unclosed '{' braces`);
  return errors;
}
