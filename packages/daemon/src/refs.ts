/**
 * Cross-reference validator for Power Apps source code.
 *
 * Beyond Power Fx syntax (balanced delimiters, leading `=`) and the
 * structural pa-yaml schema, this layer catches a class of errors that
 * Studio's runtime compiler reports but pure linting misses:
 *
 *   - "Name 'foo' isn't valid" — a control name typo in a formula
 *   - "'.Text' isn't recognized" — using a property not exposed by the
 *     modern variant of a control (e.g. modern TextInput exposes Value,
 *     not Text)
 * It's intentionally permissive: when we don't know a control type we
 * skip the property check rather than block. The allowlists are best-effort
 * and drift from Microsoft's first-party set over time — keep them small
 * enough to maintain rather than exhaustive.
 */
import type { AppDoc, Control, Screen } from "./yaml.js";

export interface ReferenceIssue {
  screen: string;
  controlPath: string[];
  property: string;
  message: string;
  excerpt: string;
}

export interface ReferenceResult {
  ok: boolean;
  issues: ReferenceIssue[];
}

/** Properties that essentially every control surface offers. */
const COMMON_PROPS = new Set([
  "X",
  "Y",
  "Width",
  "Height",
  "Visible",
  "DisplayMode",
  "TabIndex",
  "Tooltip",
  "AccessibleLabel",
  "LiveSpeak",
  "Role",
  "ContentLanguage",
  "Group",
  "PaddingTop",
  "PaddingBottom",
  "PaddingLeft",
  "PaddingRight",
]);

/**
 * Per-control-type property allowlist. Only includes controls common in
 * canvas apps. Modern variants are stricter than classic — when the same
 * control type can be either, we keep the *modern* allowlist (so missing
 * `.Text` on a TextInput is caught).
 */
const CONTROL_PROPS: Record<string, Set<string>> = {
  Label: new Set([
    ...COMMON_PROPS,
    "Text",
    "Size",
    "Color",
    "Fill",
    "Align",
    "VerticalAlign",
    "FontWeight",
    "Italic",
    "Underline",
    "Strikethrough",
    "Font",
    "FontStyle",
    "Bold",
    "BorderColor",
    "BorderThickness",
    "BorderStyle",
    "RadiusTopLeft",
    "RadiusTopRight",
    "RadiusBottomLeft",
    "RadiusBottomRight",
    "DisabledColor",
    "DisabledFill",
    "DisabledBorderColor",
    "AutoHeight",
    "Overflow",
    "Wrap",
    "HoverColor",
    "HoverFill",
    "HoverBorderColor",
    "PressedColor",
    "PressedFill",
    "PressedBorderColor",
  ]),
  Rectangle: new Set([
    ...COMMON_PROPS,
    "Fill",
    "BorderColor",
    "BorderThickness",
    "BorderStyle",
    "RadiusTopLeft",
    "RadiusTopRight",
    "RadiusBottomLeft",
    "RadiusBottomRight",
    "DisabledFill",
    "DisabledBorderColor",
    "FocusedBorderColor",
    "FocusedBorderThickness",
    "HoverFill",
    "HoverBorderColor",
    "PressedFill",
    "PressedBorderColor",
  ]),
  // Modern Button. Does NOT accept Fill/Color/Size — use a theme.
  Button: new Set([
    ...COMMON_PROPS,
    "Text",
    "Label",
    "OnSelect",
    "Appearance",
    "Icon",
    "IconPosition",
    "Pressed",
  ]),
  // Modern TextInput. Exposes Value, not Text.
  TextInput: new Set([
    ...COMMON_PROPS,
    "Value",
    "Placeholder",
    "MaxLength",
    "Multiline",
    "Reset",
    "OnChange",
    "OnReset",
    "Mode",
    "Format",
  ]),
  Dropdown: new Set([
    ...COMMON_PROPS,
    "Items",
    "Selected",
    "DefaultSelectedItems",
    "OnChange",
    "OnSelect",
    "SelectMultiple",
    "SearchFields",
    "ChevronBackground",
    "ChevronFill",
  ]),
  ComboBox: new Set([
    ...COMMON_PROPS,
    "Items",
    "Selected",
    "DefaultSelectedItems",
    "SelectMultiple",
    "OnChange",
    "OnSelect",
    "SearchFields",
    "InputTextPlaceholder",
  ]),
  Gallery: new Set([
    ...COMMON_PROPS,
    "Items",
    "Default",
    "Selected",
    "AllItems",
    "AllItemsCount",
    "TemplateSize",
    "TemplatePadding",
    "TemplateFill",
    "ShowScrollbar",
    "WrapCount",
    "Layout",
    "OnReset",
    "OnSelect",
    "ItemAccessibleLabel",
  ]),
  Toggle: new Set([
    ...COMMON_PROPS,
    "Value",
    "Default",
    "OnText",
    "OffText",
    "OnChange",
    "OnCheck",
    "OnUncheck",
  ]),
  Checkbox: new Set([
    ...COMMON_PROPS,
    "Value",
    "Default",
    "OnCheck",
    "OnUncheck",
    "OnChange",
    "Text",
  ]),
  Image: new Set([
    ...COMMON_PROPS,
    "Image",
    "ImagePosition",
    "ImageRotation",
    "Transparency",
    "OnSelect",
  ]),
  Icon: new Set([
    ...COMMON_PROPS,
    "Icon",
    "Color",
    "Fill",
    "Rotation",
    "OnSelect",
  ]),
};

/** Built-in Power Fx namespaces where `Namespace.Member` is always valid. */
const BUILTIN_NAMESPACES = new Set([
  "Color",
  "ColorFade",
  "DisplayMode",
  "Align",
  "VerticalAlign",
  "FontWeight",
  "FontStyle",
  "Font",
  "BorderStyle",
  "TimeUnit",
  "StartOfWeek",
  "DateTimeFormat",
  "NotificationType",
  "Layout",
  "LayoutDirection",
  "LayoutMode",
  "LayoutAlignItems",
  "LayoutJustifyContent",
  "SortOrder",
  "MatchOptions",
  "ImagePosition",
  "TextFormat",
  "ScreenTransition",
  "RemoveFlags",
  "ErrorKind",
  "ErrorSeverity",
  "Direction",
  "TextMode",
  "TextRole",
  "Justify",
  "Calendar",
  "Clock",
  "Connection",
  "Compass",
  "Location",
  "Acceleration",
]);

/** Identifiers that always resolve at runtime regardless of context. */
const RESERVED_LHS = new Set([
  "Self",
  "Parent",
  "App",
  "ThisItem",
  "ThisRecord",
  "Blank",
  "Empty",
]);

const IDENT_DOT_IDENT_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g;
const SET_RE = /\bSet\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,/g;
const COLLECT_RE = /\b(?:ClearCollect|Collect)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,/g;
const WITH_AS_RE = /\bAs\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;

export function validateAppReferences(doc: AppDoc): ReferenceResult {
  const issues: ReferenceIssue[] = [];
  // Symbol tables built once across the whole app
  const globalSymbols = collectGlobalSymbols(doc);
  for (const screen of doc.screens) {
    validateScreenRefs(screen, globalSymbols, issues);
  }
  return { ok: issues.length === 0, issues };
}

export function validateScreenReferences(
  screen: Screen,
  globalSymbols: GlobalSymbols = emptyGlobals(),
): ReferenceResult {
  const issues: ReferenceIssue[] = [];
  validateScreenRefs(screen, globalSymbols, issues);
  return { ok: issues.length === 0, issues };
}

interface GlobalSymbols {
  /** Set() targets — global variables. */
  globalVars: Set<string>;
  /** Collect() / ClearCollect() targets. */
  collections: Set<string>;
  /** Screen names — used to allow cross-screen references like `Screen1.<prop>`. */
  screens: Set<string>;
}

function emptyGlobals(): GlobalSymbols {
  return {
    globalVars: new Set(),
    collections: new Set(),
    screens: new Set(),
  };
}

function collectGlobalSymbols(doc: AppDoc): GlobalSymbols {
  const g: GlobalSymbols = emptyGlobals();
  for (const screen of doc.screens) {
    g.screens.add(screen.name);
    collectFromControl(screen, g);
  }
  return g;
}

function collectFromControl(
  node: { properties: Record<string, string>; children?: Control[] },
  g: GlobalSymbols,
): void {
  for (const value of Object.values(node.properties)) {
    let m: RegExpExecArray | null;
    SET_RE.lastIndex = 0;
    while ((m = SET_RE.exec(value)) !== null) g.globalVars.add(m[1]!);
    COLLECT_RE.lastIndex = 0;
    while ((m = COLLECT_RE.exec(value)) !== null) g.collections.add(m[1]!);
  }
  for (const child of node.children ?? []) collectFromControl(child, g);
}

function validateScreenRefs(
  screen: Screen,
  g: GlobalSymbols,
  out: ReferenceIssue[],
): void {
  const controls = flattenControls(screen);
  const controlNames = new Map<string, string | undefined>();
  for (const c of controls) controlNames.set(c.name, c.control);

  const walk = (node: Control, parentPath: string[]): void => {
    const path = [...parentPath, node.name];
    for (const [propName, value] of Object.entries(node.properties)) {
      checkExpression(
        value,
        propName,
        path,
        screen.name,
        controlNames,
        g,
        out,
      );
    }
    for (const child of node.children) walk(child, path);
  };

  for (const [propName, value] of Object.entries(screen.properties)) {
    checkExpression(value, propName, [], screen.name, controlNames, g, out);
  }
  for (const child of screen.children) walk(child, []);
}

function flattenControls(screen: Screen): Control[] {
  const out: Control[] = [];
  const walk = (controls: Control[]): void => {
    for (const c of controls) {
      out.push(c);
      walk(c.children);
    }
  };
  walk(screen.children);
  return out;
}

function checkExpression(
  expr: string,
  propName: string,
  controlPath: string[],
  screenName: string,
  controlNames: Map<string, string | undefined>,
  g: GlobalSymbols,
  out: ReferenceIssue[],
): void {
  // Strip string literals so identifiers inside strings don't confuse us.
  const stripped = stripStringLiterals(expr);

  // Local With() / ForAll() As-bindings live only inside the expression.
  const localAs = new Set<string>();
  let m: RegExpExecArray | null;
  WITH_AS_RE.lastIndex = 0;
  while ((m = WITH_AS_RE.exec(stripped)) !== null) localAs.add(m[1]!);

  IDENT_DOT_IDENT_RE.lastIndex = 0;
  while ((m = IDENT_DOT_IDENT_RE.exec(stripped)) !== null) {
    const lhs = m[1]!;
    const rhs = m[2]!;
    // Function-call patterns like `Text(x)` come through as `Text` only
    // when followed by `(`. The regex caught `Text.<rhs>` so this is a
    // member access — fine.
    if (BUILTIN_NAMESPACES.has(lhs)) continue;
    if (RESERVED_LHS.has(lhs)) continue;
    if (g.collections.has(lhs)) continue; // record-field access on a collection
    if (g.globalVars.has(lhs)) continue; // record-field access on a variable
    if (g.screens.has(lhs)) continue; // cross-screen reference
    if (localAs.has(lhs)) continue;

    if (controlNames.has(lhs)) {
      const ctrlType = controlNames.get(lhs);
      // Studio annotates control types with `@<version>` after a pull
      // (e.g. `Button@0.0.45`). Strip the suffix for the allowlist lookup.
      const baseType = ctrlType ? ctrlType.split("@")[0] : undefined;
      const allow = baseType ? CONTROL_PROPS[baseType] : undefined;
      if (allow && !allow.has(rhs)) {
        out.push({
          screen: screenName,
          controlPath,
          property: propName,
          message: `unknown property '${rhs}' on ${baseType ?? "control"} '${lhs}' (allowed: ${[
            ...allow,
          ]
            .slice(0, 6)
            .join(", ")}, …)`,
          excerpt: shortExcerpt(expr),
        });
      }
      continue;
    }

    out.push({
      screen: screenName,
      controlPath,
      property: propName,
      message: `unknown name '${lhs}' referenced as '${lhs}.${rhs}'`,
      excerpt: shortExcerpt(expr),
    });
  }

  // Also check standalone identifiers that look like control references:
  //   `Reset(txtNewHabit)`  — Reset expects a control identifier
  //   `Patch(colHabits, …)` — Collection function targets
  // We only validate that single-identifier args to known *control-targeting*
  // functions resolve. Too many false positives otherwise.
  validateSingleArgControlTargets(stripped, screenName, controlPath, propName, controlNames, g, out);
}

const CONTROL_TARGET_FNS = new Set(["Reset", "SetFocus", "RequestHide"]);
const CONTROL_TARGET_RE = new RegExp(
  `\\b(${[...CONTROL_TARGET_FNS].join("|")})\\s*\\(\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\)`,
  "g",
);

function validateSingleArgControlTargets(
  expr: string,
  screenName: string,
  controlPath: string[],
  propName: string,
  controlNames: Map<string, string | undefined>,
  g: GlobalSymbols,
  out: ReferenceIssue[],
): void {
  CONTROL_TARGET_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CONTROL_TARGET_RE.exec(expr)) !== null) {
    const fn = m[1]!;
    const arg = m[2]!;
    if (controlNames.has(arg)) continue;
    if (g.globalVars.has(arg)) continue;
    if (g.collections.has(arg)) continue;
    out.push({
      screen: screenName,
      controlPath,
      property: propName,
      message: `${fn}(): unknown control name '${arg}'`,
      excerpt: shortExcerpt(expr),
    });
  }
}

function stripStringLiterals(s: string): string {
  // Replace contents of "..." and '...' with spaces so identifiers inside
  // strings don't get picked up. Power Fx uses doubled quotes to escape.
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const quote = c;
      out += " ";
      i++;
      while (i < s.length) {
        if (s[i] === quote) {
          if (s[i + 1] === quote) {
            out += "  ";
            i += 2;
            continue;
          }
          out += " ";
          i++;
          break;
        }
        out += s[i] === "\n" ? "\n" : " ";
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function shortExcerpt(s: string): string {
  const trimmed = s.replace(/\s+/g, " ").trim();
  return trimmed.length > 80 ? trimmed.slice(0, 80) + "…" : trimmed;
}
