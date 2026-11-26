import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getPartInfo, listParts } from '../dist/catalog.js';
import {
  addPart,
  assertValidDiagram,
  buildDiagram,
  connectPins,
  disconnectPins,
  removePart,
  updatePart,
  validateDiagram,
} from '../dist/diagram.js';

function parseToolJson(result) {
  assert.ok(!result.isError, `Expected success but got error: ${JSON.stringify(result)}`);
  const text = result.content.find((c) => c.type === 'text')?.text;
  assert.ok(text, 'Missing text content in tool result');
  return JSON.parse(text);
}

console.log('1) Unit checks: catalog & diagram helpers');
{
  const leds = listParts({ category: 'leds' });
  assert.ok(leds.some((p) => p.type === 'wokwi-led'), 'wokwi-led missing from catalog');
  assert.equal(getPartInfo('board-lm35'), null, 'Unrenderable board-lm35 should be excluded from catalog');
  assert.ok(getPartInfo('board-esp32-devkit-v1')?.pins.includes('D34'), 'board-esp32-devkit-v1 missing from catalog');

  const uno = getPartInfo('wokwi-arduino-uno');
  assert.ok(uno && uno.pins.includes('13') && uno.pins.includes('GND.1'), 'Arduino Uno pins missing');

  const d0 = buildDiagram({
    parts: [
      { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0 },
      { type: 'wokwi-resistor', id: 'r1', attrs: { value: '220' } },
      { type: 'wokwi-led', id: 'led1', attrs: { color: 'red' } },
    ],
    connections: [
      { from: 'uno:13', to: 'r1:1', color: 'green' },
      { from: 'r1:2', to: 'led1:A', color: 'red' },
      { from: 'led1:C', to: 'uno:GND.1', color: 'black' },
    ],
  });
  const report = assertValidDiagram(d0, true);
  assert.equal(report.valid, true);
  assert.equal(report.stats.errors, 0);

  // Invalid pin detection with hint
  const bad = connectPins(d0, { from: 'uno:NO_SUCH_PIN', to: 'led1:A' }).diagram;
  const badReport = validateDiagram(bad);
  assert.equal(badReport.valid, false);
  assert.ok(badReport.errors[0].validPins?.includes('13'), 'Expected validPins hint on invalid-pin error');

  // Incremental mutations
  const { diagram: d1, part: added } = addPart(d0, { type: 'wokwi-led', attrs: { color: 'green' } });
  assert.equal(added.id, 'led2');
  const { diagram: d2, part: updated } = updatePart(d1, 'led2', { top: -150, left: 260, attrs: { color: 'blue' } });
  assert.equal(updated.attrs?.color, 'blue');
  const { diagram: d3 } = disconnectPins(d2, 'uno:13', 'r1:1');
  assert.equal(d3.connections.length, 2);
  const { diagram: d4, removedConnections } = removePart(d3, 'led1');
  assert.equal(removedConnections, 2);
  assert.equal(d4.parts.length, 3);
}
console.log('   OK');

console.log('2) End-to-end MCP stdio test against live wokwi.com');
const tempProfile = mkdtempSync(path.join(os.tmpdir(), 'wowki-mcp-test-'));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve('dist/index.js')],
  env: {
    ...process.env,
    WOKWI_HEADLESS: '1',
    WOKWI_PROFILE_DIR: tempProfile,
  },
});

const client = new Client({ name: 'wowki-mcp-verify', version: '0.1.0' });

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.equal(tools.length, 15, `Expected 15 tools, got ${tools.length}`);
  console.log(`   Registered ${tools.length} tools`);

  // Offline catalog tools via MCP
  const listed = parseToolJson(await client.callTool({ name: 'wokwi_list_parts', arguments: { category: 'leds' } }));
  assert.ok(listed.total >= 5);

  const ledInfo = parseToolJson(await client.callTool({ name: 'wokwi_get_part_info', arguments: { type: 'wokwi-led' } }));
  assert.ok(ledInfo.pins.includes('A') && ledInfo.pins.includes('C'));

  // Open new Arduino Uno project on wokwi.com
  const opened = parseToolJson(await client.callTool({ name: 'wokwi_open_project', arguments: { boardOrUrl: 'arduino-uno' } }));
  assert.ok(opened.url.includes('wokwi.com/projects/new/arduino-uno'));
  console.log(`   Opened: ${opened.url}`);

  // Build complete circuit + sketch.ino + libraries.txt
  const built = parseToolJson(
    await client.callTool({
      name: 'wokwi_build_circuit',
      arguments: {
        parts: [
          { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0 },
          { type: 'wokwi-resistor', id: 'r1', top: -70, left: 100, attrs: { value: '220' } },
          { type: 'wokwi-led', id: 'led1', top: -140, left: 140, attrs: { color: 'red' } },
          { type: 'wokwi-pushbutton', id: 'btn1', top: -140, left: 260, attrs: { color: 'blue' } },
        ],
        connections: [
          { from: 'uno:13', to: 'r1:1', color: 'green' },
          { from: 'r1:2', to: 'led1:A', color: 'red' },
          { from: 'led1:C', to: 'uno:GND.1', color: 'black' },
          { from: 'btn1:1.l', to: 'uno:2', color: 'blue' },
          { from: 'btn1:2.l', to: 'uno:GND.2', color: 'black' },
        ],
        code: `void setup() {\n  pinMode(13, OUTPUT);\n  pinMode(2, INPUT_PULLUP);\n}\nvoid loop() {\n  digitalWrite(13, digitalRead(2) == LOW ? HIGH : LOW);\n}\n`,
        libraries: ['LiquidCrystal I2C'],
      },
    }),
  );
  assert.equal(built.partCount, 4);
  assert.equal(built.connectionCount, 5);
  assert.equal(built.validation.valid, true);
  assert.ok(built.renderedElements >= 4, `Expected >= 4 rendered custom elements, got ${built.renderedElements}`);
  assert.ok(built.updatedFiles.includes('libraries.txt'));
  console.log(`   Built circuit (${built.renderedElements} rendered DOM parts)`);

  // Verify libraries.txt & sketch.ino readable back
  const libs = parseToolJson(await client.callTool({ name: 'wokwi_get_file', arguments: { filename: 'libraries.txt' } }));
  assert.ok(libs.content.includes('LiquidCrystal I2C'));

  // Regression: concurrent creation of multiple new files after libraries.txt must not concatenate names or race
  const [f1, f2] = await Promise.all([
    client.callTool({ name: 'wokwi_set_file', arguments: { filename: 'pantalla.h', content: '// pantalla\n' } }),
    client.callTool({ name: 'wokwi_set_file', arguments: { filename: 'cancion.h', content: '// cancion\n' } }),
  ]);
  assert.equal(parseToolJson(f1).filename, 'pantalla.h');
  assert.equal(parseToolJson(f2).filename, 'cancion.h');
  const h1 = parseToolJson(await client.callTool({ name: 'wokwi_get_file', arguments: { filename: 'pantalla.h' } }));
  const h2 = parseToolJson(await client.callTool({ name: 'wokwi_get_file', arguments: { filename: 'cancion.h' } }));
  assert.equal(h1.content, '// pantalla\n');
  assert.equal(h2.content, '// cancion\n');
  console.log('   Concurrent multi-file creation verified (pantalla.h, cancion.h)');

  // Regression: detect "Board not found" render errors from live canvas
  const brokenBoard = parseToolJson(
    await client.callTool({
      name: 'wokwi_add_part',
      arguments: { type: 'board-lm35', id: 'lm_bad', top: 0, left: -120, strict: false },
    }),
  );
  assert.ok(
    brokenBoard.renderErrors?.some((e) => e.includes('board-lm35')),
    `Expected renderErrors for board-lm35, got ${JSON.stringify(brokenBoard)}`,
  );
  parseToolJson(await client.callTool({ name: 'wokwi_remove_part', arguments: { id: 'lm_bad' } }));
  console.log(`   Live renderErrors verified: ${brokenBoard.renderErrors.join('; ')}`);

  // Verify strict validation rejects invalid pin via MCP
  const invalidConn = await client.callTool({
    name: 'wokwi_connect_pins',
    arguments: { from: 'uno:INVALID_PIN', to: 'led1:A' },
  });
  assert.equal(invalidConn.isError, true, 'Invalid pin should fail in strict mode');

  // Incremental edit: add green LED, update attrs, connect, screenshot, disconnect, remove
  const added = parseToolJson(
    await client.callTool({
      name: 'wokwi_add_part',
      arguments: { type: 'wokwi-led', id: 'led2', top: -140, left: 40, attrs: { color: 'green' } },
    }),
  );
  assert.equal(added.added.id, 'led2');

  const updated = parseToolJson(
    await client.callTool({
      name: 'wokwi_update_part',
      arguments: { id: 'led2', attrs: { color: 'yellow' } },
    }),
  );
  assert.equal(updated.updated.attrs.color, 'yellow');

  parseToolJson(
    await client.callTool({
      name: 'wokwi_connect_pins',
      arguments: { from: 'uno:12', to: 'led2:A', color: 'gold' },
    }),
  );

  // Capture PNG screenshot of live Wokwi circuit
  const shot = await client.callTool({ name: 'wokwi_screenshot', arguments: { scope: 'circuit' } });
  assert.ok(!shot.isError, `Screenshot failed: ${JSON.stringify(shot)}`);
  const img = shot.content.find((c) => c.type === 'image');
  assert.ok(img && img.mimeType === 'image/png' && img.data.length > 1000, 'Expected valid PNG base64 image');
  const pngBytes = Buffer.from(img.data, 'base64');
  assert.equal(pngBytes.subarray(0, 4).toString('hex'), '89504e47', 'Invalid PNG magic header');
  if (process.env.SAVE_VERIFY_SCREENSHOT) {
    writeFileSync(process.env.SAVE_VERIFY_SCREENSHOT, pngBytes);
  }
  console.log(`   Captured valid PNG screenshot (${pngBytes.length} bytes)`);

  // Disconnect and remove added LED
  const disc = parseToolJson(
    await client.callTool({
      name: 'wokwi_disconnect_pins',
      arguments: { from: 'uno:12', to: 'led2:A' },
    }),
  );
  assert.equal(disc.removed, 1);

  const rem = parseToolJson(await client.callTool({ name: 'wokwi_remove_part', arguments: { id: 'led2' } }));
  assert.equal(rem.removedPartId, 'led2');

  const finalState = parseToolJson(await client.callTool({ name: 'wokwi_get_circuit', arguments: {} }));
  assert.equal(finalState.diagram.parts.length, 4);
  assert.equal(finalState.validation.valid, true);
  console.log('   OK');
} finally {
  await client.close().catch(() => {});
  rmSync(tempProfile, { recursive: true, force: true });
}

console.log('ALL CHECKS PASSED');
