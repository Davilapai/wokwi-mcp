#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Diagram } from '@wokwi/diagram-lint';
import { z } from 'zod';
import { WokwiBrowser } from './browser.js';
import {
  getCategories,
  getPartInfo,
  listParts,
  loadRemoteBoards,
  PROJECT_TEMPLATES,
} from './catalog.js';
import {
  addPart,
  assertValidDiagram,
  buildDiagram,
  connectPins,
  disconnectPins,
  normalizeDiagram,
  removePart,
  updatePart,
  validateDiagram,
} from './diagram.js';

const server = new McpServer({
  name: 'wowki-mcp',
  version: '0.1.0',
});

const browser = new WokwiBrowser();

function ok(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
  };
}

function fail(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
  };
}

async function run<T>(fn: () => Promise<T> | T) {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

const partInputSchema = z.object({
  type: z.string().describe('Wokwi part type (e.g. "wokwi-arduino-uno", "wokwi-led", "wokwi-resistor")'),
  id: z.string().optional().describe('Unique part ID (auto-generated if omitted)'),
  top: z.number().optional().describe('Y coordinate in pixels (auto-placed if omitted)'),
  left: z.number().optional().describe('X coordinate in pixels (auto-placed if omitted)'),
  rotate: z.number().optional().describe('Rotation in degrees (e.g. 90, 180, 270)'),
  attrs: z.record(z.string(), z.string()).optional().describe('Part attributes (e.g. { "color": "red" }, { "value": "220" })'),
});

const connectionInputSchema = z.object({
  from: z.string().describe('Source pin in "partId:pinName" format (e.g. "uno:13")'),
  to: z.string().describe('Target pin in "partId:pinName" format (e.g. "r1:1")'),
  color: z.string().optional().describe('Wire color (default "green", e.g. "red", "black", "blue")'),
  waypoints: z.array(z.string()).optional().describe('Routing hints like ["v0"] or ["h20", "v-40"]'),
});

// 1. wokwi_list_parts
server.registerTool(
  'wokwi_list_parts',
  {
    description:
      'List and search official Wokwi components and boards from @wokwi/diagram-lint. Use this before creating circuits to find valid part types.',
    inputSchema: {
      category: z.string().optional().describe('Filter by category (e.g. boards, leds, sensors, displays, input, motors, passive, logic)'),
      query: z.string().optional().describe('Substring search on part type or category'),
      includeUndocumented: z.boolean().optional().describe('Include undocumented parts (default true)'),
      loadRemoteBoards: z.boolean().optional().describe('Fetch latest board definitions from wokwi-boards bundle (default false)'),
    },
  },
  async ({ category, query, includeUndocumented, loadRemoteBoards: fetchRemote }) =>
    run(async () => {
      const remote = fetchRemote ? await loadRemoteBoards() : undefined;
      const parts = listParts({ category, query, includeUndocumented });
      return {
        total: parts.length,
        categories: getCategories(),
        projectTemplates: PROJECT_TEMPLATES,
        ...(remote ? { remoteBoards: remote } : {}),
        parts,
      };
    }),
);

// 2. wokwi_get_part_info
server.registerTool(
  'wokwi_get_part_info',
  {
    description:
      'Get exact valid pin names and supported attributes for a Wokwi part type (e.g. "wokwi-arduino-uno", "wokwi-led", "wokwi-lcd1602").',
    inputSchema: {
      type: z.string().describe('Exact Wokwi part type'),
    },
  },
  async ({ type }) =>
    run(() => {
      const info = getPartInfo(type);
      if (!info) {
        const suggestions = listParts({ query: type.replace(/^(wokwi|board)-/, '') })
          .slice(0, 8)
          .map((p) => p.type);
        throw new Error(
          `Unknown part type "${type}".${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ' Call wokwi_list_parts to browse available parts.'}`,
        );
      }
      return info;
    }),
);

// 3. wokwi_validate_diagram
server.registerTool(
  'wokwi_validate_diagram',
  {
    description:
      'Validate a diagram.json object (or the currently open Wokwi project diagram if omitted) using @wokwi/diagram-lint.',
    inputSchema: {
      diagram: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Optional diagram.json object to validate. Omit to validate the active project in wokwi.com.'),
    },
  },
  async ({ diagram }) =>
    run(async () => {
      const target: Diagram = diagram
        ? normalizeDiagram(diagram as Partial<Diagram>)
        : await browser.readDiagram();
      return validateDiagram(target);
    }),
);

// 4. wokwi_open_project
server.registerTool(
  'wokwi_open_project',
  {
    description:
      'Open a new Wokwi project from a board template (e.g. "arduino-uno", "esp32", "pi-pico", "arduino-nano", "arduino-mega", "stm32-blue-pill", "micropython-esp32") or an existing https://wokwi.com/projects/... URL in Chromium.',
    inputSchema: {
      boardOrUrl: z.string().describe('Template slug (e.g. "arduino-uno", "esp32") or full wokwi.com project URL'),
    },
  },
  async ({ boardOrUrl }) =>
    run(async () => {
      const opened = await browser.openProject(boardOrUrl);
      const diagram = await browser.readDiagram();
      return { ...opened, diagram };
    }),
);

// 5. wokwi_get_circuit
server.registerTool(
  'wokwi_get_circuit',
  {
    description:
      'Read the current open Wokwi project state: URL, open files, parsed diagram.json, and lint validation report.',
  },
  async () =>
    run(async () => {
      const url = browser.getCurrentUrl();
      const files = await browser.listFiles();
      const diagram = await browser.readDiagram();
      const validation = validateDiagram(diagram);
      return { url, files, diagram, validation };
    }),
);

// 6. wokwi_build_circuit
server.registerTool(
  'wokwi_build_circuit',
  {
    description:
      'Build or replace a complete circuit in wokwi.com in one step (parts + connections + optional firmware code and libraries.txt). Validates with @wokwi/diagram-lint before updating the live canvas.',
    inputSchema: {
      boardOrUrl: z
        .string()
        .optional()
        .describe('Optional template slug or wokwi.com URL to open first (uses current open project if omitted)'),
      parts: z.array(partInputSchema).min(1).describe('List of parts for the circuit'),
      connections: z.array(connectionInputSchema).optional().describe('Wire connections between part pins'),
      code: z.string().optional().describe('Optional firmware source code to write into sketch.ino / main.py'),
      codeFile: z.string().optional().describe('Target filename for code (auto-detects sketch.ino or main.py if omitted)'),
      libraries: z
        .array(z.string())
        .optional()
        .describe('Optional Arduino library names to write into libraries.txt (one per line)'),
      author: z.string().optional().describe('Author metadata in diagram.json'),
      strict: z.boolean().optional().describe('Block on lint errors before writing (default true)'),
    },
  },
  async ({ boardOrUrl, parts, connections, code, codeFile, libraries, author, strict }) =>
    run(async () => {
      const diagram = buildDiagram({ parts, connections, author });
      const validation = assertValidDiagram(diagram, strict ?? true);

      if (boardOrUrl) {
        await browser.openProject(boardOrUrl);
      }

      const { renderedElements, renderErrors } = await browser.writeDiagram(diagram);
      const updatedFiles = ['diagram.json'];

      if (code !== undefined) {
        let targetCodeFile = codeFile;
        if (!targetCodeFile) {
          const existing = await browser.listFiles();
          targetCodeFile =
            existing.find((f) => ['sketch.ino', 'main.py', 'src/main.rs', 'main.c'].includes(f)) ??
            'sketch.ino';
        }
        await browser.writeFile(targetCodeFile, code);
        updatedFiles.push(targetCodeFile);
      }

      if (libraries && libraries.length > 0) {
        const libsText = ['# Wokwi Library List', ...libraries].join('\n') + '\n';
        await browser.writeFile('libraries.txt', libsText);
        updatedFiles.push('libraries.txt');
      }

      return {
        url: browser.getCurrentUrl(),
        updatedFiles,
        partCount: diagram.parts.length,
        connectionCount: diagram.connections.length,
        renderedElements,
        ...(renderErrors.length ? { renderErrors } : {}),
        diagram,
        validation,
      };
    }),
);

// 7. wokwi_add_part
server.registerTool(
  'wokwi_add_part',
  {
    description: 'Add a single component to the active circuit in wokwi.com, validating before applying.',
    inputSchema: {
      ...partInputSchema.shape,
      strict: z.boolean().optional().describe('Block on lint errors (default true)'),
    },
  },
  async ({ type, id, top, left, rotate, attrs, strict }) =>
    run(async () => {
      const current = await browser.readDiagram();
      const { diagram, part } = addPart(current, { type, id, top, left, rotate, attrs });
      const validation = assertValidDiagram(diagram, strict ?? true);
      const { renderedElements, renderErrors } = await browser.writeDiagram(diagram);
      return { added: part, renderedElements, ...(renderErrors.length ? { renderErrors } : {}), validation };
    }),
);

// 8. wokwi_update_part
server.registerTool(
  'wokwi_update_part',
  {
    description: 'Move, rotate, or update attributes of an existing part in the active Wokwi circuit.',
    inputSchema: {
      id: z.string().describe('ID of the existing part to update'),
      top: z.number().optional().describe('New Y coordinate'),
      left: z.number().optional().describe('New X coordinate'),
      rotate: z.number().optional().describe('New rotation in degrees'),
      attrs: z.record(z.string(), z.string()).optional().describe('Attributes to merge into the part'),
      strict: z.boolean().optional().describe('Block on lint errors (default true)'),
    },
  },
  async ({ id, top, left, rotate, attrs, strict }) =>
    run(async () => {
      const current = await browser.readDiagram();
      const { diagram, part } = updatePart(current, id, { top, left, rotate, attrs });
      const validation = assertValidDiagram(diagram, strict ?? true);
      const { renderErrors } = await browser.writeDiagram(diagram);
      return { updated: part, ...(renderErrors.length ? { renderErrors } : {}), validation };
    }),
);

// 9. wokwi_remove_part
server.registerTool(
  'wokwi_remove_part',
  {
    description: 'Remove a component and all wires connected to it from the active Wokwi circuit.',
    inputSchema: {
      id: z.string().describe('ID of the part to remove'),
    },
  },
  async ({ id }) =>
    run(async () => {
      const current = await browser.readDiagram();
      const { diagram, removedConnections } = removePart(current, id);
      const validation = validateDiagram(diagram);
      const { renderedElements } = await browser.writeDiagram(diagram);
      return { removedPartId: id, removedConnections, renderedElements, validation };
    }),
);

// 10. wokwi_connect_pins
server.registerTool(
  'wokwi_connect_pins',
  {
    description: 'Wire two component pins together (e.g. "uno:13" -> "r1:1"), validating that both pins exist.',
    inputSchema: {
      ...connectionInputSchema.shape,
      strict: z.boolean().optional().describe('Block on lint errors (default true)'),
    },
  },
  async ({ from, to, color, waypoints, strict }) =>
    run(async () => {
      const current = await browser.readDiagram();
      const { diagram, connection, duplicate } = connectPins(current, { from, to, color, waypoints });
      const validation = assertValidDiagram(diagram, strict ?? true);
      if (!duplicate) {
        await browser.writeDiagram(diagram);
      }
      return { connection, duplicate, validation };
    }),
);

// 11. wokwi_disconnect_pins
server.registerTool(
  'wokwi_disconnect_pins',
  {
    description: 'Remove wire connection(s) between two pins in the active Wokwi circuit.',
    inputSchema: {
      from: z.string().describe('First pin in "partId:pinName" format'),
      to: z.string().describe('Second pin in "partId:pinName" format'),
    },
  },
  async ({ from, to }) =>
    run(async () => {
      const current = await browser.readDiagram();
      const { diagram, removed } = disconnectPins(current, from, to);
      if (removed > 0) {
        await browser.writeDiagram(diagram);
      }
      return { from, to, removed };
    }),
);

// 12. wokwi_set_file
server.registerTool(
  'wokwi_set_file',
  {
    description:
      'Create or overwrite any file in the open Wokwi project (e.g. "sketch.ino", "main.py", "libraries.txt", "config.h", "diagram.json").',
    inputSchema: {
      filename: z.string().min(1).describe('Project filename (e.g. "sketch.ino", "libraries.txt")'),
      content: z.string().describe('Full text content to write'),
    },
  },
  async ({ filename, content }) =>
    run(async () => {
      if (filename === 'diagram.json') {
        const parsed = normalizeDiagram(JSON.parse(content) as Partial<Diagram>);
        const validation = assertValidDiagram(parsed, true);
        const { renderedElements, renderErrors } = await browser.writeDiagram(parsed);
        return {
          filename,
          bytes: content.length,
          renderedElements,
          ...(renderErrors.length ? { renderErrors } : {}),
          validation,
        };
      }
      await browser.writeFile(filename, content);
      return { filename, bytes: content.length };
    }),
);

// 13. wokwi_get_file
server.registerTool(
  'wokwi_get_file',
  {
    description: 'Read the contents of any file in the open Wokwi project (e.g. "sketch.ino", "diagram.json", "libraries.txt").',
    inputSchema: {
      filename: z.string().min(1).describe('Filename to read'),
    },
  },
  async ({ filename }) =>
    run(async () => {
      const content = await browser.readFile(filename);
      return { filename, content };
    }),
);

// 14. wokwi_screenshot
server.registerTool(
  'wokwi_screenshot',
  {
    description: 'Fit the Wokwi diagram canvas and return a PNG screenshot of the circuit (or full editor window).',
    inputSchema: {
      scope: z.enum(['circuit', 'full']).optional().describe('"circuit" (default) captures only the diagram canvas; "full" captures the entire editor'),
    },
  },
  async ({ scope }) => {
    try {
      const shot = await browser.fitAndScreenshot(scope ?? 'circuit');
      return {
        content: [
          {
            type: 'image' as const,
            data: shot.base64,
            mimeType: shot.mimeType,
          },
        ],
      };
    } catch (err) {
      return fail(err);
    }
  },
);

// 15. wokwi_save_project
server.registerTool(
  'wokwi_save_project',
  {
    description: 'Save the current project on wokwi.com and return its shareable URL.',
    inputSchema: {
      name: z.string().optional().describe('Optional project title for the Save dialog'),
      unlisted: z.boolean().optional().describe('Mark project as Unlisted if supported by the current account'),
    },
  },
  async ({ name, unlisted }) => run(() => browser.saveProject({ name, unlisted })),
);

async function shutdown() {
  await browser.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

const transport = new StdioServerTransport();
transport.onclose = () => {
  void browser.close();
};
await server.connect(transport);
console.error('wowki-mcp server running on stdio');
