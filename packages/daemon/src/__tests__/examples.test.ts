import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseScreenYaml } from "../yaml.js";
import { validateScreen } from "../fx.js";
import { validateAgainstSchema } from "../schema.js";
import { validateScreenReferences } from "../refs.js";

const here = dirname(fileURLToPath(import.meta.url));
const examplesDir = resolve(here, "../../../../examples");

const examples = [
  {
    name: "habit-tracker",
    file: "habit-tracker/Src/scrHabits.pa.yaml",
    screen: "scrHabits",
    minControls: 15,
  },
];

describe("examples", () => {
  for (const ex of examples) {
    describe(ex.name, () => {
      const text = readFileSync(resolve(examplesDir, ex.file), "utf8");

      it("parses as a Screen", () => {
        const screen = parseScreenYaml(text);
        expect(screen.name).toBe(ex.screen);
        expect(screen.children.length).toBeGreaterThanOrEqual(ex.minControls);
      });

      it("validates against the pa-yaml v3.0 schema", () => {
        const doc = parse(text);
        const result = validateAgainstSchema(doc);
        if (!result.ok) {
          console.log(`${ex.name} schema issues:`, result.issues);
        }
        expect(result.ok).toBe(true);
      });

      it("passes Power Fx validation (balanced delimiters, =-prefix, etc.)", () => {
        const screen = parseScreenYaml(text);
        const result = validateScreen(screen);
        if (!result.ok) {
          console.log(`${ex.name} fx issues:`, result.issues);
        }
        expect(result.ok).toBe(true);
      });

      it("passes cross-reference validation (no unknown names, valid props on modern controls)", () => {
        const screen = parseScreenYaml(text);
        const result = validateScreenReferences(screen);
        if (!result.ok) {
          console.log(`${ex.name} ref issues:`, result.issues);
        }
        expect(result.ok).toBe(true);
      });
    });
  }
});
