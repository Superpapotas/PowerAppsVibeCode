import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  diffScreens,
  findControl,
  parseAppYaml,
  parseScreenYaml,
  serializeControlForClipboard,
  serializeScreen,
} from "../yaml.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, "../../../../fixtures/powerapps_v2.pa");
const fixtureText = readFileSync(fixturePath, "utf8");

describe("parseAppYaml", () => {
  it("parses the powerapps_v2 fixture", () => {
    const doc = parseAppYaml(fixtureText);
    expect(doc.screens).toHaveLength(1);
    const screen = doc.screens[0]!;
    expect(screen.name).toBe("scrForecast");
    expect(screen.children.length).toBeGreaterThan(5);
  });

  it("preserves Power Fx expressions verbatim", () => {
    const doc = parseAppYaml(fixtureText);
    const screen = doc.screens[0]!;
    expect(screen.properties.Fill).toBe("=RGBA(240, 242, 245, 1)");
    expect(screen.properties.OnVisible).toContain("Set(varToday, Today())");
  });

  it("parses control types correctly", () => {
    const doc = parseAppYaml(fixtureText);
    const screen = doc.screens[0]!;
    const rect = screen.children.find((c) => c.name === "rectHeader");
    expect(rect).toBeDefined();
    expect(rect!.control).toBe("Rectangle");
    const lbl = screen.children.find((c) => c.name === "lblTitle");
    expect(lbl?.control).toBe("Label");
    expect(lbl?.properties.Text).toBe('="Weekly Revenue Forecast"');
  });
});

describe("findControl", () => {
  it("finds a top-level control by name", () => {
    const screen = parseScreenYaml(fixtureText);
    const ctrl = findControl(screen, ["lblTitle"]);
    expect(ctrl).not.toBeNull();
    expect(ctrl!.control).toBe("Label");
  });

  it("returns null for missing controls", () => {
    const screen = parseScreenYaml(fixtureText);
    expect(findControl(screen, ["doesNotExist"])).toBeNull();
  });
});

describe("diffScreens", () => {
  it("detects modified property", () => {
    const a = parseScreenYaml(fixtureText);
    const b = parseScreenYaml(fixtureText);
    const lbl = b.children.find((c) => c.name === "lblTitle")!;
    lbl.properties.Text = '="Forecast Semanal"';
    const changes = diffScreens(a, b);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.path).toEqual(["lblTitle"]);
    expect(changes[0]!.kind).toBe("modified");
  });

  it("detects added control", () => {
    const a = parseScreenYaml(fixtureText);
    const b = parseScreenYaml(fixtureText);
    b.children.push({
      name: "lblNew",
      control: "Label",
      properties: { Text: '="Hi"' },
      children: [],
    });
    const changes = diffScreens(a, b);
    const added = changes.find((c) => c.kind === "added");
    expect(added?.path).toEqual(["lblNew"]);
  });

  it("returns no changes when identical", () => {
    const a = parseScreenYaml(fixtureText);
    const b = parseScreenYaml(fixtureText);
    expect(diffScreens(a, b)).toEqual([]);
  });
});

describe("serializeControlForClipboard", () => {
  it("emits a single-control YAML block parseable round-trip", () => {
    const screen = parseScreenYaml(fixtureText);
    const lbl = findControl(screen, ["lblTitle"])!;
    const text = serializeControlForClipboard(lbl);
    expect(text).toContain("lblTitle:");
    expect(text).toContain("Control: Label");
    expect(text).toContain('Text: ="Weekly Revenue Forecast"');
  });
});

describe("serializeScreen round-trip", () => {
  it("re-parses to the same structure", () => {
    const a = parseScreenYaml(fixtureText);
    const text = serializeScreen(a);
    const b = parseScreenYaml(text);
    expect(b.name).toBe(a.name);
    expect(b.children.length).toBe(a.children.length);
    expect(b.properties).toEqual(a.properties);
    for (let i = 0; i < a.children.length; i++) {
      expect(b.children[i]!.name).toBe(a.children[i]!.name);
      expect(b.children[i]!.control).toBe(a.children[i]!.control);
      expect(b.children[i]!.properties).toEqual(a.children[i]!.properties);
    }
  });
});
