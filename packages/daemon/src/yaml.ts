import { parse, stringify, type ToStringOptions } from "yaml";

export interface Control {
  name: string;
  control?: string;
  variant?: string;
  properties: Record<string, string>;
  children: Control[];
}

export interface Screen {
  name: string;
  properties: Record<string, string>;
  children: Control[];
}

export interface AppDoc {
  screens: Screen[];
  components: Control[];
  componentDefinitions: Control[];
}

const STRINGIFY_OPTS: ToStringOptions = {
  lineWidth: 0,
  blockQuote: "literal",
  defaultStringType: "PLAIN",
  defaultKeyType: "PLAIN",
};

export class YamlParseError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "YamlParseError";
    this.cause = cause;
  }
}

export function parseAppYaml(text: string): AppDoc {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new YamlParseError("Invalid YAML", err);
  }
  if (raw === null || typeof raw !== "object") {
    throw new YamlParseError("Top-level YAML must be a map");
  }
  const obj = raw as Record<string, unknown>;
  return {
    screens: parseControlMap(obj.Screens, "Screens"),
    components: parseControlList(obj.Components, "Components"),
    componentDefinitions: parseControlList(
      obj.ComponentDefinitions,
      "ComponentDefinitions",
    ),
  };
}

export function parseScreenYaml(text: string): Screen {
  const doc = parseAppYaml(text);
  if (doc.screens.length !== 1) {
    throw new YamlParseError(
      `Expected exactly one screen, got ${doc.screens.length}`,
    );
  }
  return doc.screens[0]!;
}

export function serializeScreen(screen: Screen): string {
  return stringify(
    {
      Screens: {
        [screen.name]: serializeScreenBody(screen),
      },
    },
    STRINGIFY_OPTS,
  );
}

export function serializeAppYaml(doc: Pick<AppDoc, "screens">): string {
  const screens: Record<string, unknown> = {};
  for (const screen of doc.screens) {
    screens[screen.name] = serializeScreenBody(screen);
  }
  return stringify({ Screens: screens }, STRINGIFY_OPTS);
}

export function serializeControlForClipboard(control: Control): string {
  return stringify(
    [
      {
        [control.name]: serializeControlBody(control),
      },
    ],
    STRINGIFY_OPTS,
  );
}

/**
 * Parse a single control in the clipboard format produced by Studio's
 * right-click → Copy and by `serializeControlForClipboard`. The format is a
 * YAML sequence with one entry whose only key is the control name.
 */
export function parseControlFromClipboard(text: string): Control {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new YamlParseError("Invalid clipboard YAML", err);
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new YamlParseError(
      "Clipboard YAML must be a non-empty list of single-key maps",
    );
  }
  return parseControlEntry(raw[0], "clipboard[0]");
}

/**
 * Return a new Screen with the control at `path` replaced. If no control
 * with the expected name exists at the path, returns the screen unchanged
 * and `replaced: false`.
 */
export function replaceControlAtPath(
  screen: Screen,
  path: readonly string[],
  replacement: Control,
): { screen: Screen; replaced: boolean } {
  if (path.length === 0) return { screen, replaced: false };
  let replaced = false;
  const children = replaceInList(screen.children, path, replacement, () => {
    replaced = true;
  });
  return { screen: { ...screen, children }, replaced };
}

function replaceInList(
  controls: Control[],
  path: readonly string[],
  replacement: Control,
  onReplace: () => void,
): Control[] {
  const [head, ...tail] = path;
  return controls.map((c) => {
    if (c.name !== head) return c;
    if (tail.length === 0) {
      onReplace();
      return replacement;
    }
    return {
      ...c,
      children: replaceInList(c.children, tail, replacement, onReplace),
    };
  });
}

export function findControl(
  screen: Screen,
  path: readonly string[],
): Control | null {
  if (path.length === 0) return null;
  let current: Control[] = screen.children;
  let found: Control | null = null;
  for (const segment of path) {
    found = current.find((c) => c.name === segment) ?? null;
    if (!found) return null;
    current = found.children;
  }
  return found;
}

export interface ControlChange {
  screen: string;
  path: string[];
  kind: "added" | "removed" | "modified";
  control?: Control;
}

export function diffScreens(prev: Screen, next: Screen): ControlChange[] {
  const changes: ControlChange[] = [];
  if (
    !shallowEqualProps(prev.properties, next.properties) &&
    prev.name === next.name
  ) {
    changes.push({
      screen: next.name,
      path: [],
      kind: "modified",
      control: undefined,
    });
  }
  diffControls(next.name, [], prev.children, next.children, changes);
  return changes;
}

function diffControls(
  screen: string,
  parentPath: string[],
  prev: Control[],
  next: Control[],
  out: ControlChange[],
): void {
  const prevByName = new Map(prev.map((c) => [c.name, c]));
  const nextByName = new Map(next.map((c) => [c.name, c]));
  for (const [name, control] of nextByName) {
    const before = prevByName.get(name);
    const path = [...parentPath, name];
    if (!before) {
      out.push({ screen, path, kind: "added", control });
      continue;
    }
    if (
      !shallowEqualProps(before.properties, control.properties) ||
      before.control !== control.control ||
      before.variant !== control.variant
    ) {
      out.push({ screen, path, kind: "modified", control });
    }
    diffControls(screen, path, before.children, control.children, out);
  }
  for (const [name] of prevByName) {
    if (!nextByName.has(name)) {
      out.push({ screen, path: [...parentPath, name], kind: "removed" });
    }
  }
}

function shallowEqualProps(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function parseControlMap(
  raw: unknown,
  context: string,
): Screen[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object") {
    throw new YamlParseError(`${context} must be a map`);
  }
  const out: Screen[] = [];
  for (const [name, body] of Object.entries(raw as Record<string, unknown>)) {
    if (body === null || typeof body !== "object") {
      throw new YamlParseError(`${context}.${name} must be a map`);
    }
    out.push(parseScreenBody(name, body as Record<string, unknown>));
  }
  return out;
}

function parseControlList(raw: unknown, context: string): Control[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new YamlParseError(`${context} must be a list`);
  }
  return raw.map((entry, idx) => parseControlEntry(entry, `${context}[${idx}]`));
}

function parseScreenBody(
  name: string,
  body: Record<string, unknown>,
): Screen {
  return {
    name,
    properties: parseProperties(body.Properties, `Screens.${name}.Properties`),
    children: parseControlList(body.Children, `Screens.${name}.Children`),
  };
}

function parseControlEntry(entry: unknown, context: string): Control {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new YamlParseError(
      `${context} must be a map with a single control name key`,
    );
  }
  const keys = Object.keys(entry);
  if (keys.length !== 1) {
    throw new YamlParseError(
      `${context} must have exactly one key (the control name), got ${keys.length}`,
    );
  }
  const name = keys[0]!;
  const body = (entry as Record<string, unknown>)[name];
  if (body === null || typeof body !== "object") {
    throw new YamlParseError(`${context}.${name} must be a map`);
  }
  const bodyObj = body as Record<string, unknown>;
  const control: Control = {
    name,
    control: typeof bodyObj.Control === "string" ? bodyObj.Control : undefined,
    variant: typeof bodyObj.Variant === "string" ? bodyObj.Variant : undefined,
    properties: parseProperties(
      bodyObj.Properties,
      `${context}.${name}.Properties`,
    ),
    children: parseControlList(
      bodyObj.Children,
      `${context}.${name}.Children`,
    ),
  };
  return control;
}

function parseProperties(
  raw: unknown,
  context: string,
): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new YamlParseError(`${context} must be a map`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new YamlParseError(
        `${context}.${key} must be a string (Power Fx expression)`,
      );
    }
    out[key] = value;
  }
  return out;
}

function serializeScreenBody(screen: Screen): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (Object.keys(screen.properties).length > 0) {
    body.Properties = screen.properties;
  }
  if (screen.children.length > 0) {
    body.Children = screen.children.map((c) => ({
      [c.name]: serializeControlBody(c),
    }));
  }
  return body;
}

function serializeControlBody(control: Control): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (control.control) body.Control = control.control;
  if (control.variant) body.Variant = control.variant;
  if (Object.keys(control.properties).length > 0) {
    body.Properties = control.properties;
  }
  if (control.children.length > 0) {
    body.Children = control.children.map((c) => ({
      [c.name]: serializeControlBody(c),
    }));
  }
  return body;
}
