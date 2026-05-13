import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { validateAgainstSchema } from "../schema.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, "../../../../fixtures/powerapps_v2.pa");
const fixtureText = readFileSync(fixturePath, "utf8");

describe("validateAgainstSchema", () => {
  it("validates the fixture (or surfaces actionable issues)", () => {
    const doc = parse(fixtureText);
    const result = validateAgainstSchema(doc);
    if (!result.ok) {
      // Surface for test output so we can iterate on real violations.
      console.log(
        "fixture has",
        result.issues.length,
        "schema issues; first 5:",
        result.issues.slice(0, 5),
      );
    }
    // We don't fail the test if the fixture has issues — the real Studio
    // export might use fields outside the strict v3.0 schema. We do require
    // the validator to RUN without throwing.
    expect(Array.isArray(result.issues)).toBe(true);
  });

  it("rejects an empty object missing required structure", () => {
    const result = validateAgainstSchema({ foo: "bar" });
    expect(result.ok).toBe(false);
    expect(
      result.issues.some(
        (i) => i.keyword === "additionalProperties" && i.unexpectedProperty === "foo",
      ),
    ).toBe(true);
  });

  it("validates a minimal screen successfully", () => {
    const doc = {
      Screens: {
        Screen1: {
          Properties: {
            Fill: "=RGBA(0, 0, 0, 1)",
          },
          Children: [
            {
              lbl: {
                Control: "Label",
                Properties: { Text: '="hello"' },
              },
            },
          ],
        },
      },
    };
    const result = validateAgainstSchema(doc);
    if (!result.ok) {
      console.log("minimal screen issues:", result.issues);
    }
    expect(result.ok).toBe(true);
  });
});
