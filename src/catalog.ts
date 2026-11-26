import {
  DiagramLinter,
  partDefinitions,
  type AttributeDefinition,
  type BoardBundle,
  type PartDefinition,
} from '@wokwi/diagram-lint';

const BOARDS_BUNDLE_URL = 'https://wokwi.github.io/wokwi-boards/bundle.json';

export const PROJECT_TEMPLATES = [
  'arduino-uno',
  'arduino-nano',
  'arduino-mega',
  'esp32',
  'esp32-s3',
  'esp32-c3',
  'pi-pico',
  'stm32-blue-pill',
  'micropython-esp32',
  'micropython-pi-pico',
  'rust-nostd-esp32',
] as const;

export const linter = new DiagramLinter();
export const registry = linter.getRegistry();

// ponytail: boards present in @wokwi/diagram-lint but missing from wokwi.com's live renderer; live renderErrors in browser.ts catches any future ones
const UNRENDERABLE_BOARDS = new Set([
  'board-esp32-cam',
  'board-lm35',
  'board-stm32-blackpill',
]);

const partsIndex = new Map<string, PartDefinition>();
for (const part of partDefinitions) {
  if (!UNRENDERABLE_BOARDS.has(part.type)) {
    partsIndex.set(part.type, part);
  }
}

let remoteBoardsLoaded = false;

export async function loadRemoteBoards(): Promise<{ loaded: number; alreadyLoaded: boolean }> {
  if (remoteBoardsLoaded) {
    return { loaded: 0, alreadyLoaded: true };
  }
  const res = await fetch(BOARDS_BUNDLE_URL, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch wokwi-boards bundle: HTTP ${res.status}`);
  }
  const bundle = (await res.json()) as BoardBundle;
  const loaded = registry.loadBoardsBundle(bundle);
  for (const boardId of Object.keys(bundle)) {
    const type = `board-${boardId}`;
    if (UNRENDERABLE_BOARDS.has(type)) continue;
    partsIndex.set(type, {
      type,
      pins: registry.getPins(type),
      attrs: registry.getAttributes(type),
      documented: registry.isDocumented(type),
      isBoard: true,
      category: 'boards',
    });
  }
  remoteBoardsLoaded = true;
  return { loaded, alreadyLoaded: false };
}

export function getCategories(): string[] {
  const set = new Set<string>();
  for (const p of partsIndex.values()) {
    set.add(p.category ?? 'misc');
  }
  return [...set].sort();
}

export interface ListPartsOptions {
  category?: string;
  query?: string;
  includeUndocumented?: boolean;
}

export interface PartSummary {
  type: string;
  category: string;
  isBoard: boolean;
  documented: boolean;
  pinCount: number;
}

export function listParts(options: ListPartsOptions = {}): PartSummary[] {
  const cat = options.category?.toLowerCase().trim();
  const q = options.query?.toLowerCase().trim();
  const includeUndoc = options.includeUndocumented ?? true;

  const out: PartSummary[] = [];
  for (const p of partsIndex.values()) {
    if (!includeUndoc && !p.documented) continue;
    const partCat = (p.category ?? 'misc').toLowerCase();
    if (cat && partCat !== cat) continue;
    if (q && !p.type.toLowerCase().includes(q) && !partCat.includes(q)) continue;
    out.push({
      type: p.type,
      category: p.category ?? 'misc',
      isBoard: Boolean(p.isBoard),
      documented: p.documented,
      pinCount: p.pins.length,
    });
  }
  return out.sort((a, b) => a.type.localeCompare(b.type));
}

export interface PartInfo {
  type: string;
  category: string;
  isBoard: boolean;
  documented: boolean;
  pins: string[];
  attrs: AttributeDefinition[];
}

export function getPartInfo(type: string): PartInfo | null {
  const def = partsIndex.get(type);
  if (!def) return null;
  return {
    type: def.type,
    category: def.category ?? 'misc',
    isBoard: Boolean(def.isBoard),
    documented: def.documented,
    pins: def.pins,
    attrs: def.attrs ?? [],
  };
}
