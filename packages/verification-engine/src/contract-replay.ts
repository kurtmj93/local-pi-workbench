import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type {
  AuditFinding,
  ReplayCheckFileRef,
  ReplayCheckInputValue,
  ReplayCheckOutcome,
  ReplayCheckSpec,
  ReplayCheckStatus,
} from "@pi-workbench/shared";

const MAX_CHECKS_PER_CALL = 12;
const MAX_SAVED_CHECKS = 32;
const MAX_RAW_CHARS = 24_000;
const MAX_INPUT_FILES = 16;
const MAX_TOTAL_BYTES = 32_000_000;
const MAX_MEMBER_BYTES = 9_500_000;
const MAX_EXPR_CHARS = 512;
const MAX_AST_NODES = 96;
const MAX_VECTOR_ROWS = 5_000;
const MAX_SWEEP_COMBINATIONS = 128;
const MAX_ROW_COMBINATIONS = 10_000;

/**
 * Strict JSON parser: rejects duplicate object keys (at any nesting depth)
 * and non-finite numbers (`NaN`, `Infinity`, `-Infinity`), matching `ple-harness`'s `strict_json`.
 */
export function parseStrictJson(text: string): unknown {
  let i = 0;
  const n = text.length;

  const skipWs = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i += 1;
      else break;
    }
  };

  const parseString = (): string => {
    if (text[i] !== '"') throw new Error(`Expected '"' at position ${i}`);
    const start = i;
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(text.slice(start, i)) as string;
      }
      if (text.charCodeAt(i) < 0x20) {
        throw new Error(`Unescaped control character in string at position ${i}`);
      }
      i += 1;
    }
    throw new Error("Unterminated JSON string");
  };

  const parseNumber = (): number => {
    const start = i;
    if (text[i] === "-") i += 1;
    if (i >= n) throw new Error(`Invalid number at position ${start}`);
    if (text[i] === "0") {
      i += 1;
    } else if (text[i] >= "1" && text[i] <= "9") {
      while (i < n && text[i] >= "0" && text[i] <= "9") i += 1;
    } else {
      throw new Error(`Invalid number at position ${start}`);
    }
    if (text[i] === ".") {
      i += 1;
      if (i >= n || text[i] < "0" || text[i] > "9") {
        throw new Error(`Invalid decimal fraction at position ${start}`);
      }
      while (i < n && text[i] >= "0" && text[i] <= "9") i += 1;
    }
    if (text[i] === "e" || text[i] === "E") {
      i += 1;
      if (text[i] === "+" || text[i] === "-") i += 1;
      if (i >= n || text[i] < "0" || text[i] > "9") {
        throw new Error(`Invalid exponent at position ${start}`);
      }
      while (i < n && text[i] >= "0" && text[i] <= "9") i += 1;
    }
    const raw = text.slice(start, i);
    const val = Number(raw);
    if (!Number.isFinite(val)) {
      throw new Error(`non-finite number ${raw}`);
    }
    return val;
  };

  const parseValue = (): unknown => {
    skipWs();
    if (i >= n) throw new Error("Unexpected end of JSON input");
    const ch = text[i];
    if (ch === '"') return parseString();
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === "t") {
      if (text.startsWith("true", i)) {
        i += 4;
        return true;
      }
      throw new Error(`Invalid token at position ${i}`);
    }
    if (ch === "f") {
      if (text.startsWith("false", i)) {
        i += 5;
        return false;
      }
      throw new Error(`Invalid token at position ${i}`);
    }
    if (ch === "n") {
      if (text.startsWith("null", i)) {
        i += 4;
        return null;
      }
      throw new Error(`Invalid token at position ${i}`);
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    throw new Error(`Unexpected token ${JSON.stringify(text.slice(i, i + 12))} at position ${i}`);
  };

  const parseObject = (): Record<string, unknown> => {
    i += 1; // '{'
    skipWs();
    const obj: Record<string, unknown> = {};
    if (text[i] === "}") {
      i += 1;
      return obj;
    }
    while (true) {
      skipWs();
      const key = parseString();
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        throw new Error(`duplicate JSON key ${JSON.stringify(key)}`);
      }
      skipWs();
      if (text[i] !== ":") throw new Error(`Expected ':' at position ${i}`);
      i += 1;
      const val = parseValue();
      obj[key] = val;
      skipWs();
      if (text[i] === "}") {
        i += 1;
        return obj;
      }
      if (text[i] !== ",") throw new Error(`Expected ',' or '}' at position ${i}`);
      i += 1;
    }
  };

  const parseArray = (): unknown[] => {
    i += 1; // '['
    skipWs();
    const arr: unknown[] = [];
    if (text[i] === "]") {
      i += 1;
      return arr;
    }
    while (true) {
      arr.push(parseValue());
      skipWs();
      if (text[i] === "]") {
        i += 1;
        return arr;
      }
      if (text[i] !== ",") throw new Error(`Expected ',' or ']' at position ${i}`);
      i += 1;
    }
  };

  const clean = text.replace(/^\uFEFF/, "");
  if (clean !== text) return parseStrictJson(clean);
  const val = parseValue();
  skipWs();
  if (i !== n) throw new Error(`Unexpected trailing data at position ${i}`);
  return val;
}

// --- RFC-4180 CSV Parser ---

export function parseCsvRows(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (clean[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

// --- Built-in Dimensional Unit Algebra (SI + Engineering + Data + Currency) ---
// Dimensions vector: [L(m), M(kg), T(s), I(A), Angle(rad), Data(B), Currency(USD)]
type DimVec = [number, number, number, number, number, number, number];

interface UnitDef {
  scale: number;
  dim: DimVec;
}

const ZERO_DIM: DimVec = [0, 0, 0, 0, 0, 0, 0];

const BASE_UNITS: Record<string, UnitDef> = {
  "": { scale: 1, dim: ZERO_DIM },
  dimensionless: { scale: 1, dim: ZERO_DIM },
  "%": { scale: 0.01, dim: ZERO_DIM },
  percent: { scale: 0.01, dim: ZERO_DIM },
  // Length
  m: { scale: 1, dim: [1, 0, 0, 0, 0, 0, 0] },
  meter: { scale: 1, dim: [1, 0, 0, 0, 0, 0, 0] },
  meters: { scale: 1, dim: [1, 0, 0, 0, 0, 0, 0] },
  cm: { scale: 0.01, dim: [1, 0, 0, 0, 0, 0, 0] },
  mm: { scale: 0.001, dim: [1, 0, 0, 0, 0, 0, 0] },
  um: { scale: 1e-6, dim: [1, 0, 0, 0, 0, 0, 0] },
  km: { scale: 1000, dim: [1, 0, 0, 0, 0, 0, 0] },
  in: { scale: 0.0254, dim: [1, 0, 0, 0, 0, 0, 0] },
  inch: { scale: 0.0254, dim: [1, 0, 0, 0, 0, 0, 0] },
  ft: { scale: 0.3048, dim: [1, 0, 0, 0, 0, 0, 0] },
  yd: { scale: 0.9144, dim: [1, 0, 0, 0, 0, 0, 0] },
  // Area / Volume
  L: { scale: 1e-3, dim: [3, 0, 0, 0, 0, 0, 0] },
  l: { scale: 1e-3, dim: [3, 0, 0, 0, 0, 0, 0] },
  mL: { scale: 1e-6, dim: [3, 0, 0, 0, 0, 0, 0] },
  gal: { scale: 0.003785411784, dim: [3, 0, 0, 0, 0, 0, 0] },
  // Mass
  kg: { scale: 1, dim: [0, 1, 0, 0, 0, 0, 0] },
  g: { scale: 1e-3, dim: [0, 1, 0, 0, 0, 0, 0] },
  mg: { scale: 1e-6, dim: [0, 1, 0, 0, 0, 0, 0] },
  t: { scale: 1000, dim: [0, 1, 0, 0, 0, 0, 0] },
  lb: { scale: 0.45359237, dim: [0, 1, 0, 0, 0, 0, 0] },
  lbs: { scale: 0.45359237, dim: [0, 1, 0, 0, 0, 0, 0] },
  // Time
  s: { scale: 1, dim: [0, 0, 1, 0, 0, 0, 0] },
  sec: { scale: 1, dim: [0, 0, 1, 0, 0, 0, 0] },
  ms: { scale: 1e-3, dim: [0, 0, 1, 0, 0, 0, 0] },
  us: { scale: 1e-6, dim: [0, 0, 1, 0, 0, 0, 0] },
  min: { scale: 60, dim: [0, 0, 1, 0, 0, 0, 0] },
  h: { scale: 3600, dim: [0, 0, 1, 0, 0, 0, 0] },
  hr: { scale: 3600, dim: [0, 0, 1, 0, 0, 0, 0] },
  day: { scale: 86400, dim: [0, 0, 1, 0, 0, 0, 0] },
  // Frequency
  Hz: { scale: 1, dim: [0, 0, -1, 0, 0, 0, 0] },
  kHz: { scale: 1e3, dim: [0, 0, -1, 0, 0, 0, 0] },
  MHz: { scale: 1e6, dim: [0, 0, -1, 0, 0, 0, 0] },
  GHz: { scale: 1e9, dim: [0, 0, -1, 0, 0, 0, 0] },
  // Force (kg*m/s^2)
  N: { scale: 1, dim: [1, 1, -2, 0, 0, 0, 0] },
  kN: { scale: 1e3, dim: [1, 1, -2, 0, 0, 0, 0] },
  MN: { scale: 1e6, dim: [1, 1, -2, 0, 0, 0, 0] },
  lbf: { scale: 4.4482216152605, dim: [1, 1, -2, 0, 0, 0, 0] },
  kip: { scale: 4448.2216152605, dim: [1, 1, -2, 0, 0, 0, 0] },
  // Pressure / Stress (N/m^2 = kg/(m*s^2))
  Pa: { scale: 1, dim: [-1, 1, -2, 0, 0, 0, 0] },
  kPa: { scale: 1e3, dim: [-1, 1, -2, 0, 0, 0, 0] },
  MPa: { scale: 1e6, dim: [-1, 1, -2, 0, 0, 0, 0] },
  GPa: { scale: 1e9, dim: [-1, 1, -2, 0, 0, 0, 0] },
  bar: { scale: 1e5, dim: [-1, 1, -2, 0, 0, 0, 0] },
  psi: { scale: 6894.757293168, dim: [-1, 1, -2, 0, 0, 0, 0] },
  ksi: { scale: 6894757.293168, dim: [-1, 1, -2, 0, 0, 0, 0] },
  // Energy (kg*m^2/s^2)
  J: { scale: 1, dim: [2, 1, -2, 0, 0, 0, 0] },
  kJ: { scale: 1e3, dim: [2, 1, -2, 0, 0, 0, 0] },
  MJ: { scale: 1e6, dim: [2, 1, -2, 0, 0, 0, 0] },
  Wh: { scale: 3600, dim: [2, 1, -2, 0, 0, 0, 0] },
  kWh: { scale: 3.6e6, dim: [2, 1, -2, 0, 0, 0, 0] },
  MWh: { scale: 3.6e9, dim: [2, 1, -2, 0, 0, 0, 0] },
  BTU: { scale: 1055.05585262, dim: [2, 1, -2, 0, 0, 0, 0] },
  // Power (kg*m^2/s^3)
  W: { scale: 1, dim: [2, 1, -3, 0, 0, 0, 0] },
  mW: { scale: 1e-3, dim: [2, 1, -3, 0, 0, 0, 0] },
  kW: { scale: 1e3, dim: [2, 1, -3, 0, 0, 0, 0] },
  MW: { scale: 1e6, dim: [2, 1, -3, 0, 0, 0, 0] },
  GW: { scale: 1e9, dim: [2, 1, -3, 0, 0, 0, 0] },
  hp: { scale: 745.6998715822702, dim: [2, 1, -3, 0, 0, 0, 0] },
  // Electrical
  A: { scale: 1, dim: [0, 0, 0, 1, 0, 0, 0] },
  mA: { scale: 1e-3, dim: [0, 0, 0, 1, 0, 0, 0] },
  kA: { scale: 1e3, dim: [0, 0, 0, 1, 0, 0, 0] },
  V: { scale: 1, dim: [2, 1, -3, -1, 0, 0, 0] },
  mV: { scale: 1e-3, dim: [2, 1, -3, -1, 0, 0, 0] },
  kV: { scale: 1e3, dim: [2, 1, -3, -1, 0, 0, 0] },
  ohm: { scale: 1, dim: [2, 1, -3, -2, 0, 0, 0] },
  // Angle
  rad: { scale: 1, dim: [0, 0, 0, 0, 1, 0, 0] },
  deg: { scale: Math.PI / 180, dim: [0, 0, 0, 0, 1, 0, 0] },
  // Digital Data
  B: { scale: 1, dim: [0, 0, 0, 0, 0, 1, 0] },
  KB: { scale: 1024, dim: [0, 0, 0, 0, 0, 1, 0] },
  MB: { scale: 1024 ** 2, dim: [0, 0, 0, 0, 0, 1, 0] },
  GB: { scale: 1024 ** 3, dim: [0, 0, 0, 0, 0, 1, 0] },
  kB: { scale: 1000, dim: [0, 0, 0, 0, 0, 1, 0] },
  // Currency
  USD: { scale: 1, dim: [0, 0, 0, 0, 0, 0, 1] },
};

const SIMPLE_UNIT_RE = /^[a-zA-Z%_]+(?:\^[23])?(?:[*/][a-zA-Z_]+(?:\^[23])?){0,3}$/;

interface Quantity {
  /** Magnitude expressed in canonical SI/base units. */
  baseVal: number;
  dim: DimVec;
  /** Original display unit scale & label (when directly parsed). */
  unitLabel: string;
  unitScale: number;
}

function dimsEqual(a: DimVec, b: DimVec): boolean {
  for (let i = 0; i < 7; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function addDims(a: DimVec, b: DimVec, sign = 1): DimVec {
  return [
    a[0] + sign * b[0],
    a[1] + sign * b[1],
    a[2] + sign * b[2],
    a[3] + sign * b[3],
    a[4] + sign * b[4],
    a[5] + sign * b[5],
    a[6] + sign * b[6],
  ];
}

function scaleDims(a: DimVec, factor: number): DimVec {
  return [
    a[0] * factor,
    a[1] * factor,
    a[2] * factor,
    a[3] * factor,
    a[4] * factor,
    a[5] * factor,
    a[6] * factor,
  ];
}

function isDimensionless(d: DimVec): boolean {
  return dimsEqual(d, ZERO_DIM);
}

export function parseUnit(unit: string): UnitDef {
  const trimmed = (unit || "").trim();
  if (!trimmed || trimmed === "dimensionless") {
    return { scale: 1, dim: [...ZERO_DIM] as DimVec };
  }
  if (!SIMPLE_UNIT_RE.test(trimmed)) {
    throw new Error(`use simple units such as kW, m/s, mm, MB or N/mm^2 (got ${JSON.stringify(trimmed)})`);
  }
  // Parse sequence of term ([*/] term)* where term is ident (^2|^3)?
  const tokens = trimmed.match(/([*/])?([a-zA-Z%_]+)(?:\^([23]))?/g);
  if (!tokens || tokens.join("") !== trimmed) {
    throw new Error(`invalid unit expression: ${trimmed}`);
  }
  let scale = 1;
  let dim: DimVec = [...ZERO_DIM] as DimVec;
  for (const tok of tokens) {
    const m = /^([*/])?([a-zA-Z%_]+)(?:\^([23]))?$/.exec(tok);
    if (!m) throw new Error(`invalid unit token: ${tok}`);
    const op = m[1] === "/" ? -1 : 1;
    const sym = m[2];
    const exp = m[3] ? Number(m[3]) : 1;
    const def = BASE_UNITS[sym];
    if (!def) {
      throw new Error(`unsupported unit symbol ${JSON.stringify(sym)} in ${JSON.stringify(trimmed)}`);
    }
    scale *= (def.scale ** exp) ** op;
    dim = addDims(dim, scaleDims(def.dim, exp), op);
  }
  return { scale, dim };
}

function makeQuantity(value: unknown, unit = ""): Quantity {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") {
    throw new Error("expected a finite number");
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new Error(`expected a finite number (got ${String(value)})`);
  }
  const def = parseUnit(unit);
  return {
    baseVal: num * def.scale,
    dim: def.dim,
    unitLabel: unit.trim() || "dimensionless",
    unitScale: def.scale,
  };
}

// --- Safe Arithmetic AST Parser (strictly + - * / ** abs min max; no eval) ---

type ExprToken =
  | { kind: "num"; value: number }
  | { kind: "id"; name: string }
  | { kind: "op"; op: "+" | "-" | "*" | "/" | "**" }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" };

type ExprNode =
  | { kind: "num"; value: number }
  | { kind: "id"; name: string }
  | { kind: "unary"; op: "+" | "-"; operand: ExprNode }
  | { kind: "binary"; op: "+" | "-" | "*" | "/" | "**"; left: ExprNode; right: ExprNode }
  | { kind: "call"; fn: "abs" | "min" | "max"; args: ExprNode[] };

function tokenizeExpr(text: string): ExprToken[] {
  if (text.length > MAX_EXPR_CHARS) {
    throw new Error("expression too long");
  }
  const tokens: ExprToken[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" });
      i += 1;
      continue;
    }
    if (ch === "*" && text[i + 1] === "*") {
      tokens.push({ kind: "op", op: "**" });
      i += 2;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", op: ch });
      i += 1;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && text[i + 1] >= "0" && text[i + 1] <= "9")) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
      if (!m) throw new Error(`invalid number near ${text.slice(i, i + 10)}`);
      const num = Number(m[0]);
      if (!Number.isFinite(num)) throw new Error("non-finite literal");
      tokens.push({ kind: "num", value: num });
      i += m[0].length;
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(text.slice(i));
      if (!m) throw new Error(`invalid identifier near ${text.slice(i, i + 10)}`);
      tokens.push({ kind: "id", name: m[0] });
      i += m[0].length;
      continue;
    }
    throw new Error(`unsupported character ${JSON.stringify(ch)} in expression`);
  }
  return tokens;
}

function parseArithmeticExpr(text: string): ExprNode {
  const tokens = tokenizeExpr(text);
  let pos = 0;
  let nodeCount = 0;

  const bump = <T extends ExprNode>(node: T): T => {
    nodeCount += 1;
    if (nodeCount > MAX_AST_NODES) throw new Error("expression too complex");
    return node;
  };

  const peek = (): ExprToken | undefined => tokens[pos];

  const parseAddSub = (): ExprNode => {
    let left = parseMulDiv();
    while (true) {
      const tok = peek();
      if (tok?.kind === "op" && (tok.op === "+" || tok.op === "-")) {
        pos += 1;
        left = bump({ kind: "binary", op: tok.op, left, right: parseMulDiv() });
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): ExprNode => {
    let left = parseUnary();
    while (true) {
      const tok = peek();
      if (tok?.kind === "op" && (tok.op === "*" || tok.op === "/")) {
        pos += 1;
        left = bump({ kind: "binary", op: tok.op, left, right: parseUnary() });
      } else {
        break;
      }
    }
    return left;
  };

  const parseUnary = (): ExprNode => {
    const tok = peek();
    if (tok?.kind === "op" && (tok.op === "+" || tok.op === "-")) {
      pos += 1;
      return bump({ kind: "unary", op: tok.op, operand: parseUnary() });
    }
    return parsePow();
  };

  const parsePow = (): ExprNode => {
    const base = parsePrimary();
    const tok = peek();
    if (tok?.kind === "op" && tok.op === "**") {
      pos += 1;
      const exp = parseUnary();
      return bump({ kind: "binary", op: "**", left: base, right: exp });
    }
    return base;
  };

  const parsePrimary = (): ExprNode => {
    const tok = peek();
    if (!tok) throw new Error("unexpected end of expression");
    if (tok.kind === "num") {
      pos += 1;
      return bump({ kind: "num", value: tok.value });
    }
    if (tok.kind === "id") {
      pos += 1;
      if (peek()?.kind === "lparen") {
        if (tok.name !== "abs" && tok.name !== "min" && tok.name !== "max") {
          throw new Error(`unsupported function ${tok.name}`);
        }
        pos += 1; // '('
        const args: ExprNode[] = [];
        if (peek()?.kind !== "rparen") {
          while (true) {
            args.push(parseAddSub());
            if (peek()?.kind === "comma") {
              pos += 1;
              continue;
            }
            break;
          }
        }
        if (peek()?.kind !== "rparen") throw new Error("expected ')'");
        pos += 1;
        if (args.length === 0) throw new Error(`${tok.name}() requires arguments`);
        if (tok.name === "abs" && args.length !== 1) throw new Error("abs() takes 1 argument");
        return bump({ kind: "call", fn: tok.name, args });
      }
      return bump({ kind: "id", name: tok.name });
    }
    if (tok.kind === "lparen") {
      pos += 1;
      const inner = parseAddSub();
      if (peek()?.kind !== "rparen") throw new Error("expected ')'");
      pos += 1;
      return inner;
    }
    throw new Error("unsupported expression");
  };

  const root = parseAddSub();
  if (pos !== tokens.length) throw new Error("unexpected trailing token in expression");
  return root;
}

function evalExpr(node: ExprNode, env: Record<string, Quantity>): Quantity {
  switch (node.kind) {
    case "num":
      return { baseVal: node.value, dim: ZERO_DIM, unitLabel: "dimensionless", unitScale: 1 };
    case "id": {
      const q = env[node.name];
      if (!q) throw new Error(`unknown variable ${JSON.stringify(node.name)}`);
      return q;
    }
    case "unary": {
      const v = evalExpr(node.operand, env);
      return node.op === "+" ? v : { ...v, baseVal: -v.baseVal };
    }
    case "call": {
      const vals = node.args.map((a) => evalExpr(a, env));
      if (node.fn === "abs") {
        return { ...vals[0], baseVal: Math.abs(vals[0].baseVal) };
      }
      for (let i = 1; i < vals.length; i += 1) {
        if (!dimsEqual(vals[0].dim, vals[i].dim)) {
          throw new Error(`incompatible units inside ${node.fn}()`);
        }
      }
      const best =
        node.fn === "min"
          ? Math.min(...vals.map((v) => v.baseVal))
          : Math.max(...vals.map((v) => v.baseVal));
      return { ...vals[0], baseVal: best };
    }
    case "binary": {
      const l = evalExpr(node.left, env);
      const r = evalExpr(node.right, env);
      if (node.op === "+" || node.op === "-") {
        if (!dimsEqual(l.dim, r.dim)) {
          throw new Error(`cannot ${node.op === "+" ? "add" : "subtract"} incompatible units (${l.unitLabel} vs ${r.unitLabel})`);
        }
        return {
          baseVal: node.op === "+" ? l.baseVal + r.baseVal : l.baseVal - r.baseVal,
          dim: l.dim,
          unitLabel: l.unitLabel,
          unitScale: l.unitScale,
        };
      }
      if (node.op === "*") {
        const dim = addDims(l.dim, r.dim, 1);
        const unitScale = l.unitScale * r.unitScale;
        const unitLabel = isDimensionless(l.dim)
          ? r.unitLabel
          : isDimensionless(r.dim)
            ? l.unitLabel
            : `${l.unitLabel}*${r.unitLabel}`;
        return { baseVal: l.baseVal * r.baseVal, dim, unitLabel, unitScale };
      }
      if (node.op === "/") {
        if (r.baseVal === 0) throw new Error("division by zero");
        const dim = addDims(l.dim, r.dim, -1);
        const unitScale = l.unitScale / r.unitScale;
        const unitLabel = isDimensionless(r.dim) ? l.unitLabel : `${l.unitLabel}/${r.unitLabel}`;
        return { baseVal: l.baseVal / r.baseVal, dim, unitLabel, unitScale };
      }
      // "**"
      if (!isDimensionless(r.dim) || !Number.isFinite(r.baseVal) || Math.abs(r.baseVal) > 6) {
        throw new Error("use a dimensionless numeric exponent between -6 and 6");
      }
      if (!isDimensionless(l.dim) && !Number.isInteger(r.baseVal)) {
        throw new Error("fractional exponent on dimensional quantity is unsupported");
      }
      const exp = r.baseVal;
      const baseVal = l.baseVal ** exp;
      if (!Number.isFinite(baseVal)) throw new Error("non-finite exponentiation result");
      return {
        baseVal,
        dim: scaleDims(l.dim, exp),
        unitLabel: isDimensionless(l.dim) ? "dimensionless" : `${l.unitLabel}^${exp}`,
        unitScale: l.unitScale ** exp,
      };
    }
  }
}

// --- File & Archive Resolution ---

function isFileRef(v: unknown): v is ReplayCheckFileRef {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof (v as ReplayCheckFileRef).file === "string");
}

function resolveWorkspacePath(workspaceDir: string, filePath: string): string {
  const resolved = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(workspaceDir, filePath);
  const rel = path.relative(path.resolve(workspaceDir), resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path escapes workspace: ${filePath}`);
  }
  return resolved;
}

function readZipOrXlsxViaPython(absFile: string, ref: ReplayCheckFileRef, member: string): unknown {
  const pyScript = `
import csv, io, json, re, sys, zipfile
abs_file, member, ref_json = sys.argv[1], sys.argv[2], sys.argv[3]
ref = json.loads(ref_json)
with open(abs_file, "rb") as f:
    data = f.read()
if member:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        info = z.getinfo(member)
        if info.file_size > ${MAX_MEMBER_BYTES}:
            raise ValueError("member exceeds read limit")
        data = z.read(info)
name = member or abs_file
ext = name.lower().rsplit(".", 1)[-1] if "." in name else ""
if ext == "json":
    val = json.loads(data.decode("utf-8"))
    for k in ref.get("path") or []:
        val = val[k]
    if ref.get("keys"):
        val = list(val.keys())
    elif "column" in ref:
        val = [r[ref["column"]] for r in val]
    print(json.dumps(val))
elif ext == "csv":
    rows = csv.DictReader(io.StringIO(data.decode("utf-8-sig")))
    if (rows.fieldnames or []).count(ref["column"]) != 1:
        raise ValueError("missing or ambiguous CSV column")
    print(json.dumps([r[ref["column"]] for r in rows]))
elif ext == "xlsx":
    import openpyxl
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        if sum(i.file_size for i in z.infolist()) > 64_000_000:
            raise ValueError("expanded workbook too large")
    book = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    try:
        ws = book[ref["sheet"]]
        if not ws.max_row or not ws.max_column or ws.max_row * ws.max_column > 500_000:
            raise ValueError("worksheet exceeds replay budget")
        if "cell" in ref:
            if not re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,5}", ref["cell"]):
                raise ValueError("use one A1 cell")
            print(json.dumps(ws[ref["cell"]].value))
        else:
            rows = ws.values
            header = next(rows)
            if header.count(ref["column"]) != 1:
                raise ValueError("missing or ambiguous worksheet column")
            idx = header.index(ref["column"])
            out = [r[idx] if len(r) > idx else None for r in rows if any(x is not None for x in r)]
            print(json.dumps(out))
    finally:
        book.close()
else:
    raise ValueError("expected CSV, JSON or XLSX reference")
`;
  const pyBins = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let lastErr: unknown;
  for (const bin of pyBins) {
    try {
      const out = execFileSync(bin, ["-c", pyScript, absFile, member, JSON.stringify(ref)], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      return parseStrictJson(out);
    } catch (err) {
      lastErr = err;
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(`Python bridge failed reading ${ref.file}: ${msg.slice(0, 220)}`);
}

function readRefValue(
  workspaceDir: string,
  fileCache: Map<string, Buffer>,
  totalBytesRef: { total: number },
  ref: ReplayCheckInputValue,
): unknown {
  if (typeof ref === "number" || Array.isArray(ref)) return ref;
  if (!isFileRef(ref)) {
    throw new Error("input must be a number, list, or file reference object");
  }
  const sepIdx = ref.file.indexOf("::");
  const filePart = sepIdx >= 0 ? ref.file.slice(0, sepIdx) : ref.file;
  const member = sepIdx >= 0 ? ref.file.slice(sepIdx + 2) : "";
  const absPath = resolveWorkspacePath(workspaceDir, filePart);

  if (!existsSync(absPath)) {
    throw new Error(`file not found: ${filePart}`);
  }
  if (!fileCache.has(absPath)) {
    const st = statSync(absPath);
    if (fileCache.size >= MAX_INPUT_FILES || totalBytesRef.total + st.size > MAX_TOTAL_BYTES) {
      throw new Error("file read budget exhausted");
    }
    const buf = readFileSync(absPath);
    fileCache.set(absPath, buf);
    totalBytesRef.total += buf.length;
  }

  const ext = path.extname(member || filePart).toLowerCase();
  if (member || ext === ".xlsx") {
    return readZipOrXlsxViaPython(absPath, ref, member);
  }

  const buf = fileCache.get(absPath)!;
  if (ext === ".json") {
    let val: unknown = parseStrictJson(buf.toString("utf8"));
    if (Array.isArray(ref.path)) {
      for (const seg of ref.path) {
        if (val === null || val === undefined || typeof val !== "object") {
          throw new Error(`cannot traverse key ${JSON.stringify(seg)} in ${ref.file}`);
        }
        val = (val as Record<string | number, unknown>)[seg];
        if (val === undefined) {
          throw new Error(`missing path segment ${JSON.stringify(seg)} in ${ref.file}`);
        }
      }
    }
    if (ref.keys) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new Error(`keys:true requires a JSON object in ${ref.file}`);
      }
      return Object.keys(val as Record<string, unknown>);
    }
    if (ref.column !== undefined) {
      if (!Array.isArray(val)) {
        throw new Error(`column requires a JSON array of records in ${ref.file}`);
      }
      return val.map((row, idx) => {
        if (!row || typeof row !== "object" || !(ref.column! in (row as Record<string, unknown>))) {
          throw new Error(`missing column ${JSON.stringify(ref.column)} at row ${idx + 1}`);
        }
        return (row as Record<string, unknown>)[ref.column!];
      });
    }
    return val;
  }

  if (ext === ".csv") {
    if (!ref.column) throw new Error("CSV reference requires a column name");
    const rows = parseCsvRows(buf.toString("utf8"));
    if (rows.length === 0) throw new Error(`empty CSV file: ${filePart}`);
    const header = rows[0];
    const matches = header.filter((h) => h === ref.column).length;
    if (matches !== 1) {
      throw new Error(`missing or ambiguous CSV column ${JSON.stringify(ref.column)}`);
    }
    const colIdx = header.indexOf(ref.column);
    return rows.slice(1).map((r) => (colIdx < r.length ? r[colIdx] : ""));
  }

  throw new Error(`expected CSV, JSON or XLSX reference (got ${ext || "none"})`);
}

// --- ID Set Comparison ---

export function checkIdSet(
  actual: string[],
  expected: string[] | null,
  label: string,
): Array<{ location: string; message: string }> {
  const problems: Array<{ location: string; message: string }> = [];
  const counts = new Map<string, number>();
  for (const id of actual) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const dupes = Array.from(counts.entries())
    .filter(([k, n]) => n > 1 || k.trim().length === 0)
    .map(([k]) => k);
  if (dupes.length > 0) {
    problems.push({
      location: label,
      message: `Duplicate or empty identifiers ${JSON.stringify(dupes.slice(0, 8))}`,
    });
  }
  if (expected !== null) {
    const expSet = new Set(expected);
    const missing = expected.filter((e) => !counts.has(e)).sort();
    const extra = Array.from(counts.keys())
      .filter((k) => !expSet.has(k))
      .sort();
    if (missing.length > 0 || extra.length > 0) {
      problems.push({
        location: label,
        message: `ID set differs. Missing ${JSON.stringify(missing.slice(0, 8))}, unexpected ${JSON.stringify(extra.slice(0, 8))}`,
      });
    }
  }
  return problems;
}

// --- Core Check Evaluation ---

function toNumericValues(
  raw: unknown,
  ref: ReplayCheckInputValue,
): Quantity | Quantity[] {
  const unit = isFileRef(ref) ? ref.unit ?? "" : "";
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.length > MAX_VECTOR_ROWS) {
      throw new Error(`use 1 to ${MAX_VECTOR_ROWS} rows`);
    }
    if (isFileRef(ref) && ref.reduce) {
      const nums = raw.map((v) => {
        if (typeof v === "boolean" || v === null || v === undefined || v === "") {
          throw new Error("non-numeric element in reduced column");
        }
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error("non-finite element in reduced column");
        return n;
      });
      const reduced =
        ref.reduce === "min"
          ? Math.min(...nums)
          : ref.reduce === "max"
            ? Math.max(...nums)
            : nums.reduce((a, b) => a + b, 0);
      return makeQuantity(reduced, unit);
    }
    return raw.map((v) => makeQuantity(v, unit));
  }
  return makeQuantity(raw, unit);
}

function cartesianProduct(lists: number[][]): number[][] {
  if (lists.length === 0) return [[]];
  let acc: number[][] = [[]];
  for (const list of lists) {
    const next: number[][] = [];
    for (const prefix of acc) {
      for (const item of list) {
        next.push([...prefix, item]);
      }
    }
    acc = next;
  }
  return acc;
}

function matchesJsonType(val: unknown, expected: NonNullable<ReplayCheckSpec["type"]>): boolean {
  switch (expected) {
    case "number":
      return typeof val === "number" && Number.isFinite(val);
    case "integer":
      return typeof val === "number" && Number.isInteger(val);
    case "string":
      return typeof val === "string";
    case "boolean":
      return typeof val === "boolean";
    case "object":
      return Boolean(val && typeof val === "object" && !Array.isArray(val));
    case "array":
      return Array.isArray(val);
  }
}

export function evaluateReplayCheck(
  workspaceDir: string,
  check: ReplayCheckSpec,
  fileCache = new Map<string, Buffer>(),
  totalBytesRef = { total: 0 },
): { status: ReplayCheckStatus; detail: string } {
  const vars = check.inputs;
  const varKeys = Object.keys(vars ?? {});
  if (varKeys.length < 1 || varKeys.length > 24) {
    throw new Error("use 1 to 24 inputs");
  }

  // 1. ID-set check
  if (check.ids) {
    if (!Array.isArray(check.ids) || check.ids.length !== 2) {
      throw new Error('ids must be a 2-element array ["actual", "expected"]');
    }
    const [actualKey, expectedKey] = check.ids;
    if (!(actualKey in vars) || !(expectedKey in vars)) {
      throw new Error("ids keys must exist in inputs");
    }
    const actual = readRefValue(workspaceDir, fileCache, totalBytesRef, vars[actualKey]);
    const expected = readRefValue(workspaceDir, fileCache, totalBytesRef, vars[expectedKey]);
    if (!Array.isArray(actual) || !Array.isArray(expected) || expected.length === 0) {
      throw new Error("ID checks require two lists, with nonempty expected IDs");
    }
    const errs = checkIdSet(actual.map(String), expected.map(String), "IDs");
    return errs.length > 0
      ? { status: "FAIL", detail: errs[0].message }
      : { status: "PASS", detail: `${actual.length} unique IDs` };
  }

  // 2. Field type / enum check
  if (check.field) {
    if (!(check.field in vars)) {
      throw new Error(`field ${JSON.stringify(check.field)} not found in inputs`);
    }
    const raw = readRefValue(workspaceDir, fileCache, totalBytesRef, vars[check.field]);
    const rows = Array.isArray(raw) ? raw : [raw];
    if (rows.length === 0 || (check.type === undefined && check.enum === undefined)) {
      throw new Error("specify type or enum and a nonempty selection");
    }
    for (let idx = 0; idx < rows.length; idx += 1) {
      const value = rows[idx];
      if (check.type !== undefined && !matchesJsonType(value, check.type)) {
        return {
          status: "FAIL",
          detail: `invalid type in row ${idx + 1} (expected ${check.type}, got ${typeof value})`,
        };
      }
      if (check.enum !== undefined && !check.enum.some((e) => Object.is(e, value))) {
        return {
          status: "FAIL",
          detail: `invalid enum value ${JSON.stringify(value)} in row ${idx + 1}`,
        };
      }
    }
    return { status: "PASS", detail: `${rows.length} values` };
  }

  // 3. Governing unit-checked calculation + optional scalar sweep
  const normalizeExprSide = (side: unknown): string | null => {
    if (typeof side === "string" && side.trim().length > 0) return side;
    if (typeof side === "number" && Number.isFinite(side)) return String(side);
    return null;
  };
  const lhsExpr = normalizeExprSide(check.lhs);
  const rhsExpr = normalizeExprSide(check.rhs);
  if (lhsExpr === null || rhsExpr === null) {
    throw new Error("calculation check requires lhs and rhs (expression strings or finite numbers) and op");
  }
  const op = check.op;
  if (op !== "<=" && op !== ">=" && op !== "==") {
    throw new Error("op must be <=, >=, or ==");
  }
  const tol = Number(check.tolerance ?? 0);
  if (!Number.isFinite(tol) || tol < 0) {
    throw new Error("invalid absolute tolerance");
  }

  const values: Record<string, Quantity | Quantity[]> = {};
  for (const k of varKeys) {
    const raw = readRefValue(workspaceDir, fileCache, totalBytesRef, vars[k]);
    values[k] = toNumericValues(raw, vars[k]);
  }
  const vecSizes = new Set(
    Object.values(values)
      .filter((v): v is Quantity[] => Array.isArray(v))
      .map((v) => v.length),
  );
  if (vecSizes.size > 1) {
    throw new Error("columns differ in length");
  }
  const rowCount = vecSizes.size === 1 ? Array.from(vecSizes)[0] : 1;

  const leftTree = parseArithmeticExpr(lhsExpr);
  const rightTree = parseArithmeticExpr(rhsExpr);

  const sweep = check.sweep ?? {};
  const sweepKeys = Object.keys(sweep);
  for (const k of sweepKeys) {
    const targetVal = values[k];
    const sweepList = sweep[k];
    if (!targetVal || Array.isArray(targetVal) || !Array.isArray(sweepList) || sweepList.length === 0) {
      throw new Error("sweep scalar inputs with nonempty lists");
    }
  }
  const sweepLists = sweepKeys.map((k) => sweep[k]);
  const combinations = sweepKeys.length > 0 ? sweepLists.reduce((a, b) => a * b.length, 1) : 0;
  if (combinations > MAX_SWEEP_COMBINATIONS || rowCount * (1 + combinations) > MAX_ROW_COMBINATIONS) {
    throw new Error("reduce rows or sweep size");
  }

  const cases: number[][] = [
    [],
    ...(sweepKeys.length > 0 ? cartesianProduct(sweepLists) : []),
  ];

  let nominalViolations = 0;
  let worstResidual = -Infinity;
  let witness = "";
  const feasibleCases: number[][] = [];

  for (let caseIdx = 0; caseIdx < cases.length; caseIdx += 1) {
    const sweepVals = cases[caseIdx];
    const overrides: Record<string, Quantity> = {};
    for (let s = 0; s < sweepVals.length; s += 1) {
      const key = sweepKeys[s];
      const baseQ = values[key] as Quantity;
      const num = Number(sweepVals[s]);
      if (!Number.isFinite(num)) throw new Error("non-finite sweep value");
      overrides[key] = {
        ...baseQ,
        baseVal: num * baseQ.unitScale,
      };
    }

    let failed = 0;
    for (let r = 0; r < rowCount; r += 1) {
      const env: Record<string, Quantity> = {};
      for (const k of varKeys) {
        const v = values[k];
        env[k] = Array.isArray(v) ? v[r] : v;
      }
      Object.assign(env, overrides);

      const a = evalExpr(leftTree, env);
      const b = evalExpr(rightTree, env);
      if (!dimsEqual(a.dim, b.dim)) {
        throw new Error(`unit mismatch between lhs (${a.unitLabel}) and rhs (${b.unitLabel})`);
      }
      // Express both sides in rhs display units so tolerance matches rhs units
      const scale = b.unitScale || 1;
      const actual = a.baseVal / scale;
      const target = b.baseVal / scale;
      const delta = actual - target;
      const residual = op === "<=" ? delta : op === ">=" ? -delta : Math.abs(delta);
      if (!Number.isFinite(residual)) {
        throw new Error("non-finite result");
      }
      const relClose =
        Math.abs(actual - target) <= 1e-12 * Math.max(Math.abs(actual), Math.abs(target), 1);
      if (residual > tol && !relClose) {
        failed += 1;
      }
      if (residual > worstResidual) {
        worstResidual = residual;
        const caseMap: Record<string, number> = {};
        for (let s = 0; s < sweepVals.length; s += 1) {
          caseMap[sweepKeys[s]] = sweepVals[s];
        }
        witness = `row ${r + 1}, ${Number(actual.toPrecision(6))} ${op} ${Number(target.toPrecision(6))} ${b.unitLabel}, case ${JSON.stringify(caseMap)}`;
      }
    }

    if (caseIdx === 0) {
      nominalViolations = failed;
    } else if (failed === 0) {
      feasibleCases.push(sweepVals);
    }
  }

  const status: ReplayCheckStatus =
    nominalViolations > 0
      ? "FAIL"
      : sweepKeys.length > 0 && feasibleCases.length < combinations
        ? "SENSITIVE"
        : "PASS";
  let detail = `${nominalViolations}/${rowCount} nominal violations. Worst residual ${Number(worstResidual.toPrecision(6))} (${witness}).`;
  if (sweepKeys.length > 0) {
    detail += ` Feasible ${feasibleCases.length}/${combinations} for ${JSON.stringify(sweepKeys)}: ${JSON.stringify(feasibleCases.slice(0, 6))}`;
  }
  return { status, detail };
}

// --- Session Registration & Replay ---

export function runReplayChecks(
  workspaceDir: string,
  specs: ReplayCheckSpec[],
): ReplayCheckOutcome[] {
  const fileCache = new Map<string, Buffer>();
  const totalBytesRef = { total: 0 };
  const now = Date.now();
  return specs.map((spec) => {
    try {
      const { status, detail } = evaluateReplayCheck(workspaceDir, spec, fileCache, totalBytesRef);
      return {
        id: spec.id,
        source: spec.source,
        status,
        detail: detail.slice(0, 500),
        updatedAt: now,
        spec,
      };
    } catch (err) {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return {
        id: spec.id,
        source: spec.source,
        status: "UNKNOWN" as const,
        detail: detail.slice(0, 500),
        updatedAt: now,
        spec,
      };
    }
  });
}

export function registerReplayChecks(params: {
  workspaceDir: string;
  existing: ReplayCheckOutcome[];
  rawJson: string;
}): {
  outcomes: ReplayCheckOutcome[];
  registry: ReplayCheckOutcome[];
  outputText: string;
} {
  if (typeof params.rawJson !== "string" || params.rawJson.length > MAX_RAW_CHARS) {
    throw new Error(`provide a JSON array up to ${MAX_RAW_CHARS} characters`);
  }
  const parsed = parseStrictJson(params.rawJson);
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > MAX_CHECKS_PER_CALL) {
    throw new Error(`submit 1 to ${MAX_CHECKS_PER_CALL} checks`);
  }

  const checks: ReplayCheckSpec[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("each check must be a JSON object");
    }
    const c = item as Record<string, unknown>;
    if (
      typeof c.id !== "string" ||
      c.id.trim().length < 1 ||
      c.id.length > 80 ||
      !c.inputs ||
      typeof c.inputs !== "object" ||
      Array.isArray(c.inputs) ||
      typeof c.source !== "string" ||
      c.source.trim().length === 0
    ) {
      throw new Error("each check needs an id (1-80 chars), non-empty source, and inputs object");
    }
    checks.push(c as unknown as ReplayCheckSpec);
  }

  const registryMap = new Map<string, ReplayCheckOutcome>();
  for (const item of params.existing) {
    registryMap.set(item.id, item);
  }

  const fileBackedIds = new Set(
    checks
      .filter((c) => Object.values(c.inputs).some((v) => isFileRef(v)))
      .map((c) => c.id),
  );
  const projectedSize = new Set([...registryMap.keys(), ...fileBackedIds]).size;
  if (projectedSize > MAX_SAVED_CHECKS) {
    throw new Error(`at most ${MAX_SAVED_CHECKS} saved checks per session`);
  }

  const outcomes = runReplayChecks(params.workspaceDir, checks);
  for (const out of outcomes) {
    if (out.status !== "UNKNOWN" && fileBackedIds.has(out.id)) {
      registryMap.set(out.id, out);
    }
  }

  const outputText = outcomes
    .map((o) => `${o.id} ${o.status} ${o.detail}`)
    .join("\n");

  return {
    outcomes,
    registry: Array.from(registryMap.values()),
    outputText,
  };
}

function primaryFileOfSpec(spec: ReplayCheckSpec): string {
  for (const v of Object.values(spec.inputs)) {
    if (isFileRef(v)) return v.file;
  }
  return "contract";
}

export function replayOutcomesToFindings(outcomes: ReplayCheckOutcome[]): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const o of outcomes) {
    if (o.status === "FAIL") {
      findings.push({
        severity: "error",
        category: "contract_replay",
        code: o.id,
        path: primaryFileOfSpec(o.spec),
        location: o.source,
        message: `Contract check "${o.id}" (${o.source}) FAILED on replay: ${o.detail}`,
      });
    } else if (o.status === "UNKNOWN") {
      findings.push({
        severity: "error",
        category: "contract_replay",
        code: o.id,
        path: primaryFileOfSpec(o.spec),
        location: o.source,
        message: `Contract check "${o.id}" (${o.source}) could not be evaluated on replay: ${o.detail}`,
      });
    } else if (o.status === "SENSITIVE") {
      findings.push({
        severity: "warning",
        category: "contract_replay",
        code: o.id,
        path: primaryFileOfSpec(o.spec),
        location: o.source,
        message: `Contract check "${o.id}" (${o.source}) is SENSITIVE under sweep: ${o.detail}`,
      });
    }
  }
  return findings;
}

// --- Explicit Task-Contract Extraction (port of ple-harness task_contract.py) ---

export interface ExtractedFileRules {
  file: string;
  keys: string[];
  columns: string[];
  uniqueKey?: string;
  requiredIds?: string[];
}

const IGNORE_PROSE_RE = /\b(optional|example|may|suggested|either|such as|not required)\b/i;
const FILE_MENTION_RE = /`([^`\r\n]+?\.(?:json|csv|xlsx))`/i;
const RULE_LINE_RE =
  /(?:^|\s)(required (?:top-level )?keys|(?:required )?columns?(?: headers?)?|unique (?:key|column)|required IDs)\s*:\s*(`[^`]+`(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)`[^`]+`)*)/i;

/**
 * Extracts unambiguous file-level declarations from the task prompt
 * (required keys, required columns, unique key, required IDs).
 * Ignores optional/example prose so only strict declarations are promoted.
 */
export function extractExplicitFileContracts(instruction: string): ExtractedFileRules[] {
  const byFile = new Map<string, ExtractedFileRules>();
  let currentFile = "";

  for (const rawLine of instruction.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const fm = FILE_MENTION_RE.exec(line);
    if (fm) {
      currentFile = fm[1].trim();
    }
    if (!currentFile || IGNORE_PROSE_RE.test(line)) continue;
    const rm = RULE_LINE_RE.exec(line);
    if (!rm) continue;

    const kind = rm[1].toLowerCase();
    const names = Array.from(rm[2].matchAll(/`([^`]+)`/g), (m) => m[1]);
    if (names.length === 0) continue;

    let rules = byFile.get(currentFile);
    if (!rules) {
      rules = { file: currentFile, keys: [], columns: [] };
      byFile.set(currentFile, rules);
    }
    if (kind.includes("keys")) {
      rules.keys.push(...names);
    } else if (kind.startsWith("unique") && names.length === 1) {
      rules.uniqueKey = names[0];
    } else if (kind === "required ids") {
      rules.requiredIds = names;
    } else if (kind.includes("column")) {
      rules.columns.push(...names);
    }
  }

  return Array.from(byFile.values()).filter(
    (r) => r.keys.length > 0 || r.columns.length > 0 || Boolean(r.uniqueKey),
  );
}

/**
 * Deterministically validates extracted file contracts against saved `.json` / `.csv` files.
 */
export function auditExplicitFileContracts(
  workspaceDir: string,
  instruction: string,
): AuditFinding[] {
  const contracts = extractExplicitFileContracts(instruction);
  const findings: AuditFinding[] = [];

  for (const rule of contracts) {
    let absPath: string;
    try {
      absPath = resolveWorkspacePath(workspaceDir, rule.file);
    } catch {
      continue;
    }
    if (!existsSync(absPath)) continue;
    const ext = path.extname(absPath).toLowerCase();

    if (ext === ".json" && rule.keys.length > 0) {
      try {
        const obj = parseStrictJson(readFileSync(absPath, "utf8"));
        for (const key of rule.keys) {
          if (!obj || typeof obj !== "object" || Array.isArray(obj) || !(key in (obj as Record<string, unknown>))) {
            findings.push({
              severity: "error",
              category: "explicit_contract",
              code: "missing_json_key",
              path: rule.file,
              location: key,
              message: `Required JSON key ${JSON.stringify(key)} is missing.`,
            });
          }
        }
      } catch (err) {
        findings.push({
          severity: "error",
          category: "explicit_contract",
          code: "strict_json",
          path: rule.file,
          message: `Strict JSON validation failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else if (ext === ".csv" && (rule.columns.length > 0 || rule.uniqueKey)) {
      try {
        const rows = parseCsvRows(readFileSync(absPath, "utf8"));
        const expected = new Set(rule.columns);
        if (rule.uniqueKey) expected.add(rule.uniqueKey);
        let headers: string[] = [];
        let headerRowIdx = 0;
        for (let r = 0; r < Math.min(5, rows.length); r += 1) {
          const cand = rows[r];
          const overlap = cand.filter((c) => expected.has(c)).length;
          const prevOverlap = headers.filter((c) => expected.has(c)).length;
          if (overlap > prevOverlap) {
            headers = cand;
            headerRowIdx = r;
          }
          if (Array.from(expected).every((e) => cand.includes(e))) break;
        }
        let allHeadersOk = true;
        for (const col of Array.from(expected).sort()) {
          if (headers.filter((h) => h === col).length !== 1) {
            allHeadersOk = false;
            findings.push({
              severity: "error",
              category: "explicit_contract",
              code: "missing_csv_column",
              path: rule.file,
              location: col,
              message: `Expected exactly one header ${JSON.stringify(col)} on a single header row.`,
            });
          }
        }
        if (rule.uniqueKey && allHeadersOk) {
          const idx = headers.indexOf(rule.uniqueKey);
          const ids = rows
            .slice(headerRowIdx + 1)
            .map((r) => (idx < r.length ? r[idx] : ""));
          for (const prob of checkIdSet(ids, rule.requiredIds ?? null, rule.uniqueKey)) {
            findings.push({
              severity: "error",
              category: "explicit_contract",
              code: "invalid_ids",
              path: rule.file,
              location: prob.location,
              message: prob.message,
            });
          }
        }
      } catch (err) {
        findings.push({
          severity: "error",
          category: "explicit_contract",
          code: "csv_parse",
          path: rule.file,
          message: `CSV contract check failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  return findings;
}
