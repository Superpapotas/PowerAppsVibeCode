import { describe, expect, it } from "vitest";
import type { Control, Screen } from "../yaml.js";
import {
  validateAppReferences,
  validateScreenReferences,
} from "../refs.js";

function ctrl(
  name: string,
  control: string,
  properties: Record<string, string>,
  children: Control[] = [],
): Control {
  return { name, control, properties, children };
}

function screen(
  name: string,
  properties: Record<string, string>,
  children: Control[] = [],
): Screen {
  return { name, properties, children };
}

describe("validateAppReferences", () => {
  it("accepts a known control + modern prop", () => {
    const s = screen(
      "scr1",
      { Fill: "=RGBA(0, 0, 0, 1)" },
      [
        ctrl("txtA", "TextInput", { X: "=0" }),
        ctrl("btnA", "Button", { X: "=0", Text: "=txtA.Value" }),
      ],
    );
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(true);
  });

  it("flags '.Text' on modern TextInput", () => {
    const s = screen("scr1", {}, [
      ctrl("txtA", "TextInput", { X: "=0" }),
      ctrl("btnA", "Button", { X: "=0", Text: "=txtA.Text" }),
    ]);
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(false);
    expect(
      result.issues.some(
        (i) => i.message.includes("'Text'") && i.message.includes("TextInput"),
      ),
    ).toBe(true);
  });

  it("flags '.Fill' / '.Color' on modern Button", () => {
    const s = screen("scr1", {}, [
      ctrl("btnA", "Button", { X: "=0", Text: '="ok"' }),
      ctrl("lblA", "Label", {
        X: "=0",
        Color: "=btnA.Color",
        Fill: "=btnA.Fill",
      }),
    ]);
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(false);
    expect(
      result.issues.some(
        (i) => i.message.includes("'Color'") && i.message.includes("Button"),
      ),
    ).toBe(true);
    expect(
      result.issues.some(
        (i) => i.message.includes("'Fill'") && i.message.includes("Button"),
      ),
    ).toBe(true);
  });

  it("strips @version suffix on control type for allowlist lookup", () => {
    const s = screen("scr1", {}, [
      ctrl("txtA", "TextInput@0.0.54", { X: "=0" }),
      ctrl("lblA", "Label@2.5.1", { X: "=0", Text: "=txtA.Value" }),
    ]);
    const ok = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(ok.ok).toBe(true);

    const bad = screen("scr1", {}, [
      ctrl("txtA", "TextInput@0.0.54", { X: "=0" }),
      ctrl("lblA", "Label@2.5.1", { X: "=0", Text: "=txtA.Text" }),
    ]);
    const fail = validateAppReferences({
      screens: [bad],
      components: [],
      componentDefinitions: [],
    });
    expect(fail.ok).toBe(false);
  });

  it("flags an unknown control name in a formula", () => {
    const s = screen("scr1", {}, [
      ctrl("lblA", "Label", { X: "=0", Text: "=txtTypo.Value" }),
    ]);
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.message.includes("unknown name 'txtTypo'")),
    ).toBe(true);
  });

  it("accepts built-in namespaces like DisplayMode and Color", () => {
    const s = screen("scr1", {}, [
      ctrl("btnA", "Button", {
        X: "=0",
        Text: '="hi"',
        DisplayMode: "=DisplayMode.Edit",
      }),
    ]);
    const result = validateScreenReferences(s);
    expect(result.ok).toBe(true);
  });

  it("accepts Set() vars referenced as Name.Field", () => {
    const s = screen("scr1", {}, [
      ctrl("lblA", "Label", {
        X: "=0",
        OnSelect: '=Set(varSelected, { id: 1, name: "x" })',
        Text: "=varSelected.name",
      }),
    ]);
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(true);
  });

  it("accepts ClearCollect() collections used in CountRows etc.", () => {
    const s = screen("scr1", {}, [
      ctrl("lblA", "Label", {
        X: "=0",
        OnSelect: "=ClearCollect(colItems, { v: 1 })",
        Text: "=Text(CountRows(colItems))",
      }),
    ]);
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(true);
  });

  it("flags Reset() on an unknown control", () => {
    const s = screen("scr1", {}, [
      ctrl("btnA", "Button", {
        X: "=0",
        Text: '="ok"',
        OnSelect: "=Reset(txtNotThere)",
      }),
    ]);
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) =>
        i.message.includes("Reset(): unknown control name 'txtNotThere'"),
      ),
    ).toBe(true);
  });

  it("ignores identifiers inside string literals", () => {
    const s = screen("scr1", {}, [
      ctrl("lblA", "Label", {
        X: "=0",
        Text: '="visit txtTypo.Value to upgrade"',
      }),
    ]);
    const result = validateAppReferences({
      screens: [s],
      components: [],
      componentDefinitions: [],
    });
    expect(result.ok).toBe(true);
  });
});
