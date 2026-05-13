import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validateProperty, validateScreen } from "../fx.js";
import { parseScreenYaml } from "../yaml.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, "../../../../fixtures/powerapps_v2.pa");
const fixtureText = readFileSync(fixturePath, "utf8");

describe("validateProperty", () => {
  it("accepts a simple literal", () => {
    expect(validateProperty('="Hello"')).toEqual([]);
  });

  it("accepts a balanced expression", () => {
    expect(validateProperty("=Set(x, Today())")).toEqual([]);
  });

  it("accepts escaped quotes", () => {
    expect(validateProperty('="He said ""hi"""')).toEqual([]);
  });

  it("accepts identifier with single-quote escape", () => {
    expect(validateProperty("=LookUp('My Table''s', x = 1)")).toEqual([]);
  });

  it("flags unbalanced parens", () => {
    const errs = validateProperty("=Set(x, Today()");
    expect(errs.some((e) => e.includes("unclosed '('"))).toBe(true);
  });

  it("flags unmatched closing paren", () => {
    const errs = validateProperty("=Today())");
    expect(errs.some((e) => e.includes("unmatched ')'"))).toBe(true);
  });

  it("flags unterminated string", () => {
    const errs = validateProperty('="oops');
    expect(errs.some((e) => e.includes("unterminated"))).toBe(true);
  });

  it("flags missing leading =", () => {
    const errs = validateProperty('"plain text"');
    expect(errs.some((e) => e.includes("must start with '='"))).toBe(true);
  });

  it("flags '&&&' operator typo", () => {
    const errs = validateProperty("=A &&& B");
    expect(errs.some((e) => e.includes("'&&&'"))).toBe(true);
  });

  it("ignores empty values", () => {
    expect(validateProperty("")).toEqual([]);
  });
});

describe("validateScreen", () => {
  it("validates the fixture as clean", () => {
    const screen = parseScreenYaml(fixtureText);
    const result = validateScreen(screen);
    if (!result.ok) {
      console.log("issues:", result.issues);
    }
    expect(result.ok).toBe(true);
  });

  it("flags issues with control paths", () => {
    const screen = parseScreenYaml(fixtureText);
    const lbl = screen.children.find((c) => c.name === "lblTitle")!;
    lbl.properties.Text = '="oops';
    const result = validateScreen(screen);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.controlPath[0] === "lblTitle")).toBe(true);
  });
});
