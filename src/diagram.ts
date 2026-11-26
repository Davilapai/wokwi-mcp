import type { Connection, Diagram, LintIssue, LintResult, Part } from '@wokwi/diagram-lint';
import { linter, registry } from './catalog.js';

export interface PartInput {
  type: string;
  id?: string;
  top?: number;
  left?: number;
  rotate?: number;
  attrs?: Record<string, string>;
}

export interface ConnectionInput {
  from: string;
  to: string;
  color?: string;
  waypoints?: string[];
}

export interface EnrichedIssue extends LintIssue {
  validPins?: string[];
}

export interface ValidationReport {
  valid: boolean;
  stats: LintResult['stats'];
  errors: EnrichedIssue[];
  warnings: EnrichedIssue[];
  infos: EnrichedIssue[];
}

const SHORT_PREFIXES: Record<string, string> = {
  'wokwi-arduino-uno': 'uno',
  'wokwi-arduino-nano': 'nano',
  'wokwi-arduino-mega': 'mega',
  'board-esp32-devkit-c-v4': 'esp',
  'board-esp32-devkit-v1': 'esp',
  'wokwi-pi-pico': 'pico',
  'wokwi-resistor': 'r',
  'wokwi-led': 'led',
  'wokwi-rgb-led': 'rgb',
  'wokwi-pushbutton': 'btn',
  'wokwi-potentiometer': 'pot',
  'wokwi-servo': 'servo',
  'wokwi-buzzer': 'bz',
};

export function generatePartId(type: string, existingIds: Set<string>): string {
  const short = SHORT_PREFIXES[type];
  if (short && !existingIds.has(short) && registry.isBoard(type)) {
    return short;
  }
  const base =
    (short ??
      type
        .replace(/^(wokwi|board|chip)-/, '')
        .replace(/[^a-zA-Z0-9]+/g, '')
        .slice(0, 12)) ||
    'part';
  let i = 1;
  while (existingIds.has(`${base}${i}`)) {
    i++;
  }
  return `${base}${i}`;
}

// ponytail: simple 4-column grid heuristic; replace with bounding-box layout only if visual overlap becomes an issue
export function computeAutoPosition(
  existingParts: Part[],
  isBoard: boolean,
): { top: number; left: number } {
  if (isBoard) {
    const boardCount = existingParts.filter((p) => registry.isBoard(p.type)).length;
    return { top: boardCount * 320, left: 0 };
  }
  const nonBoardCount = existingParts.filter((p) => !registry.isBoard(p.type)).length;
  const col = nonBoardCount % 4;
  const row = Math.floor(nonBoardCount / 4);
  return {
    left: 340 + col * 130,
    top: -60 + row * 120,
  };
}

export function validateDiagram(diagram: Diagram): ValidationReport {
  const result = linter.lint(diagram);
  const partMap = new Map(diagram.parts.map((p) => [p.id, p]));

  const enrich = (issue: LintIssue): EnrichedIssue => {
    if (issue.rule === 'invalid-pin' && issue.partId) {
      const part = partMap.get(issue.partId);
      if (part) {
        const pins = registry.getPins(part.type);
        if (pins.length > 0) {
          return { ...issue, validPins: pins };
        }
      }
    }
    return issue;
  };

  const issues = result.issues.map(enrich);
  return {
    valid: result.valid,
    stats: result.stats,
    errors: issues.filter((i) => i.severity === 'error'),
    warnings: issues.filter((i) => i.severity === 'warning'),
    infos: issues.filter((i) => i.severity === 'info'),
  };
}

export function assertValidDiagram(diagram: Diagram, strict = true): ValidationReport {
  const report = validateDiagram(diagram);
  if (strict && !report.valid) {
    const details = report.errors
      .map((e) => {
        const hint = e.validPins ? ` (valid pins: ${e.validPins.slice(0, 20).join(', ')}${e.validPins.length > 20 ? ', ...' : ''})` : '';
        return `[${e.rule}] ${e.message}${hint}`;
      })
      .join('\n');
    throw new Error(`Invalid diagram.json:\n${details}`);
  }
  return report;
}

export function normalizeDiagram(raw: Partial<Diagram>): Diagram {
  return {
    version: raw.version ?? 1,
    author: raw.author ?? 'WowkiMCP',
    editor: raw.editor ?? 'wokwi',
    parts: Array.isArray(raw.parts) ? raw.parts.map((p) => ({ ...p, attrs: { ...(p.attrs ?? {}) } })) : [],
    connections: Array.isArray(raw.connections) ? raw.connections.map((c) => [...c] as Connection) : [],
    ...(raw.serialMonitor ? { serialMonitor: raw.serialMonitor } : {}),
    ...(raw.dependencies ? { dependencies: raw.dependencies } : {}),
  };
}

export function addPart(diagram: Diagram, input: PartInput): { diagram: Diagram; part: Part } {
  const next = normalizeDiagram(diagram);
  const existingIds = new Set(next.parts.map((p) => p.id));
  const id = input.id?.trim() || generatePartId(input.type, existingIds);

  if (existingIds.has(id)) {
    throw new Error(`Part with id "${id}" already exists`);
  }

  const pos = computeAutoPosition(next.parts, registry.isBoard(input.type));
  const part: Part = {
    type: input.type,
    id,
    top: input.top ?? pos.top,
    left: input.left ?? pos.left,
    ...(input.rotate !== undefined ? { rotate: input.rotate } : {}),
    attrs: input.attrs ? { ...input.attrs } : {},
  };

  next.parts.push(part);
  return { diagram: next, part };
}

export function updatePart(
  diagram: Diagram,
  id: string,
  patch: { top?: number; left?: number; rotate?: number; attrs?: Record<string, string> },
): { diagram: Diagram; part: Part } {
  const next = normalizeDiagram(diagram);
  const idx = next.parts.findIndex((p) => p.id === id);
  if (idx === -1) {
    throw new Error(`Part "${id}" not found`);
  }
  const current = next.parts[idx];
  const updated: Part = {
    ...current,
    ...(patch.top !== undefined ? { top: patch.top } : {}),
    ...(patch.left !== undefined ? { left: patch.left } : {}),
    ...(patch.rotate !== undefined ? { rotate: patch.rotate } : {}),
    attrs: patch.attrs ? { ...(current.attrs ?? {}), ...patch.attrs } : current.attrs ?? {},
  };
  next.parts[idx] = updated;
  return { diagram: next, part: updated };
}

export function removePart(diagram: Diagram, id: string): { diagram: Diagram; removedConnections: number } {
  const next = normalizeDiagram(diagram);
  const beforeParts = next.parts.length;
  next.parts = next.parts.filter((p) => p.id !== id);
  if (next.parts.length === beforeParts) {
    throw new Error(`Part "${id}" not found`);
  }
  const prefix = `${id}:`;
  const beforeConns = next.connections.length;
  next.connections = next.connections.filter(
    ([from, to]) => !from.startsWith(prefix) && !to.startsWith(prefix),
  );
  return { diagram: next, removedConnections: beforeConns - next.connections.length };
}

export function connectPins(diagram: Diagram, input: ConnectionInput): { diagram: Diagram; connection: Connection; duplicate: boolean } {
  const next = normalizeDiagram(diagram);
  const exists = next.connections.some(
    ([a, b]) => (a === input.from && b === input.to) || (a === input.to && b === input.from),
  );
  const connection: Connection = [
    input.from,
    input.to,
    input.color ?? 'green',
    input.waypoints ?? ['v0'],
  ];
  if (exists) {
    return { diagram: next, connection, duplicate: true };
  }
  next.connections.push(connection);
  return { diagram: next, connection, duplicate: false };
}

export function disconnectPins(diagram: Diagram, from: string, to: string): { diagram: Diagram; removed: number } {
  const next = normalizeDiagram(diagram);
  const before = next.connections.length;
  next.connections = next.connections.filter(
    ([a, b]) => !((a === from && b === to) || (a === to && b === from)),
  );
  return { diagram: next, removed: before - next.connections.length };
}

export function buildDiagram(spec: {
  parts: PartInput[];
  connections?: ConnectionInput[];
  author?: string;
}): Diagram {
  let diagram = normalizeDiagram({ author: spec.author ?? 'WowkiMCP' });
  for (const partInput of spec.parts) {
    diagram = addPart(diagram, partInput).diagram;
  }
  for (const connInput of spec.connections ?? []) {
    diagram = connectPins(diagram, connInput).diagram;
  }
  return diagram;
}
