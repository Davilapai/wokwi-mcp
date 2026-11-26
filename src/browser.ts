import type { Diagram } from '@wokwi/diagram-lint';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { normalizeDiagram } from './diagram.js';

const WOKWI_ORIGIN = 'https://wokwi.com';
const SPECIAL_TABS = new Set(['Library Manager', 'Simulation']);

function resolveChromiumPath(): string {
  const envPath = process.env.WOKWI_CHROME_PATH;
  if (envPath && existsSync(envPath)) return envPath;

  const pwPath = chromium.executablePath();
  if (pwPath && existsSync(pwPath)) return pwPath;

  const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (existsSync(cacheDir)) {
    const dirs = readdirSync(cacheDir)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = path.join(cacheDir, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  for (const sysPath of [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/brave',
  ]) {
    if (existsSync(sysPath)) return sysPath;
  }

  throw new Error(
    'No Chromium binary found. Install Chromium or set WOKWI_CHROME_PATH to a valid executable.',
  );
}

function resolveProjectUrl(boardOrUrl: string): string {
  const trimmed = boardOrUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.hostname !== 'wokwi.com' && !parsed.hostname.endsWith('.wokwi.com')) {
      throw new Error(`Refusing non-Wokwi URL: ${trimmed}`);
    }
    return parsed.toString();
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw new Error(
      `Invalid board template slug "${trimmed}". Use a slug like "arduino-uno", "esp32", "pi-pico", or a full https://wokwi.com/projects/... URL.`,
    );
  }
  return `${WOKWI_ORIGIN}/projects/new/${trimmed}`;
}

export class WokwiBrowser {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  // ponytail: single-page promise queue; fine while one Chromium tab is active
  private queue: Promise<unknown> = Promise.resolve();

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private get headless(): boolean {
    const v = process.env.WOKWI_HEADLESS?.toLowerCase();
    return v === '1' || v === 'true';
  }

  private get profileDir(): string {
    return process.env.WOKWI_PROFILE_DIR || path.join(os.homedir(), '.wokwi-mcp', 'profile');
  }

  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) {
      return this.page;
    }

    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }

    const executablePath = resolveChromiumPath();
    mkdirSync(this.profileDir, { recursive: true });

    this.context = await chromium.launchPersistentContext(this.profileDir, {
      headless: this.headless,
      executablePath,
      viewport: { width: 1440, height: 900 },
    });

    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();
    this.page.on('dialog', (dialog) => {
      void dialog.accept().catch(() => {});
    });

    return this.page;
  }

  private requireOpenProject(): Page {
    if (!this.page || this.page.isClosed() || !this.page.url().startsWith(WOKWI_ORIGIN)) {
      throw new Error(
        'No Wokwi project is currently open. Call wokwi_open_project first (e.g. "arduino-uno" or "esp32").',
      );
    }
    return this.page;
  }

  async openProject(boardOrUrl: string): Promise<{ url: string; title: string; files: string[] }> {
    return this.serialize(async () => {
      const url = resolveProjectUrl(boardOrUrl);
      const page = await this.ensurePage();

      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('.monaco-editor', { timeout: 25000 });
      await page.waitForFunction(
        () => {
          const w = window as unknown as { monaco?: { editor?: { getModels: () => unknown[] } } };
          return Boolean(w.monaco?.editor && w.monaco.editor.getModels().length > 0);
        },
        { timeout: 15000 },
      );
      await page.waitForTimeout(600);

      const files = await this._listFiles();
      return {
        url: page.url(),
        title: await page.title(),
        files,
      };
    });
  }

  getCurrentUrl(): string | null {
    if (!this.page || this.page.isClosed()) return null;
    return this.page.url();
  }

  async listFiles(): Promise<string[]> {
    return this.serialize(() => this._listFiles());
  }

  private async _listFiles(): Promise<string[]> {
    const page = this.requireOpenProject();
    const names = await page.evaluate((specialList: string[]) => {
      const special = new Set(specialList);
      const found = new Set<string>();

      for (const btn of document.querySelectorAll('button[class*="tabs_tab"]')) {
        const name = (btn.textContent ?? '').trim();
        if (name && !special.has(name)) found.add(name);
      }

      const w = window as unknown as {
        monaco?: { editor?: { getModels: () => Array<{ uri: { toString: () => string } }> } };
      };
      for (const m of w.monaco?.editor?.getModels() ?? []) {
        const uri = m.uri.toString();
        if (uri.startsWith('vfs:')) {
          const decoded = decodeURIComponent(uri.slice(4));
          if (decoded && !special.has(decoded)) found.add(decoded);
        }
      }
      return [...found];
    }, [...SPECIAL_TABS]);

    return names;
  }

  private async hasMonacoModel(page: Page, filename: string): Promise<boolean> {
    return page.evaluate((name: string) => {
      const w = window as unknown as {
        monaco?: { editor?: { getModels: () => Array<{ uri: { toString: () => string } }> } };
      };
      const models = w.monaco?.editor?.getModels() ?? [];
      return models.some((m) => {
        const uri = m.uri.toString();
        return uri === `vfs:${name}` || uri === `vfs:${encodeURIComponent(name)}`;
      });
    }, filename);
  }

  private async ensureFileModel(filename: string, createIfMissing: boolean): Promise<Page> {
    const page = this.requireOpenProject();
    if (await this.hasMonacoModel(page, filename)) {
      return page;
    }

    // Try clicking an existing tab with this filename
    const tab = page.locator('button[class*="tabs_tab"]').filter({
      hasText: new RegExp(`^${filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
    });
    if ((await tab.count()) > 0) {
      await tab.first().click();
      await page.waitForFunction(
        (name: string) => {
          const w = window as unknown as {
            monaco?: { editor?: { getModels: () => Array<{ uri: { toString: () => string } }> } };
          };
          return (w.monaco?.editor?.getModels() ?? []).some(
            (m) => m.uri.toString() === `vfs:${name}` || m.uri.toString() === `vfs:${encodeURIComponent(name)}`,
          );
        },
        filename,
        { timeout: 5000 },
      );
      return page;
    }

    if (!createIfMissing) {
      const available = await this._listFiles();
      throw new Error(`File "${filename}" not found. Available files: ${available.join(', ')}`);
    }

    // Create new file via Wokwi's tab dropdown menu
    await page.locator('button[class*="tabs_dropdown"]').first().click();
    await page.locator('[role="menuitem"]', { hasText: /^New file/i }).first().click();
    const nameInput = page.locator('[role="dialog"] input[type="text"], [role="dialog"] input:not([type])').first();
    await nameInput.waitFor({ state: 'visible', timeout: 3000 });
    await nameInput.fill(filename);
    await nameInput.press('Enter');

    await page.waitForFunction(
      (name: string) => {
        const w = window as unknown as {
          monaco?: { editor?: { getModels: () => Array<{ uri: { toString: () => string } }> } };
        };
        return (w.monaco?.editor?.getModels() ?? []).some(
          (m) => m.uri.toString() === `vfs:${name}` || m.uri.toString() === `vfs:${encodeURIComponent(name)}`,
        );
      },
      filename,
      { timeout: 6000 },
    );

    return page;
  }

  async readFile(filename: string): Promise<string> {
    return this.serialize(() => this._readFile(filename));
  }

  private async _readFile(filename: string): Promise<string> {
    const page = await this.ensureFileModel(filename, false);
    const value = await page.evaluate((name: string) => {
      const w = window as unknown as {
        monaco?: {
          editor?: {
            getModels: () => Array<{ uri: { toString: () => string }; getValue: () => string }>;
          };
        };
      };
      const model = (w.monaco?.editor?.getModels() ?? []).find(
        (m) => m.uri.toString() === `vfs:${name}` || m.uri.toString() === `vfs:${encodeURIComponent(name)}`,
      );
      return model ? model.getValue() : null;
    }, filename);

    if (value === null) {
      throw new Error(`Could not read Monaco model for "${filename}"`);
    }
    return value;
  }

  async writeFile(filename: string, content: string): Promise<void> {
    return this.serialize(() => this._writeFile(filename, content));
  }

  private async _writeFile(filename: string, content: string): Promise<void> {
    const page = await this.ensureFileModel(filename, true);
    const updated = await page.evaluate(
      ({ name, text }: { name: string; text: string }) => {
        const w = window as unknown as {
          monaco?: {
            editor?: {
              getModels: () => Array<{
                uri: { toString: () => string };
                setValue: (val: string) => void;
              }>;
            };
          };
        };
        const model = (w.monaco?.editor?.getModels() ?? []).find(
          (m) => m.uri.toString() === `vfs:${name}` || m.uri.toString() === `vfs:${encodeURIComponent(name)}`,
        );
        if (!model) return false;
        model.setValue(text);
        return true;
      },
      { name: filename, text: content },
    );

    if (!updated) {
      throw new Error(`Failed to update Monaco model for "${filename}"`);
    }
    await page.waitForTimeout(300);
  }

  async readDiagram(): Promise<Diagram> {
    return this.serialize(async () => {
      const raw = await this._readFile('diagram.json');
      const parsed = JSON.parse(raw) as Partial<Diagram>;
      return normalizeDiagram(parsed);
    });
  }

  async writeDiagram(diagram: Diagram): Promise<{ renderedElements: number; renderErrors: string[] }> {
    return this.serialize(async () => {
      await this._writeFile('diagram.json', JSON.stringify(diagram, null, 2));
      const page = this.requireOpenProject();
      // Allow React/custom elements to sync the live Wokwi canvas
      await page.waitForTimeout(500);
      return page.evaluate(() => {
        const items = Array.from(document.querySelectorAll('[class*="diagram-part_diagramItem"]'));
        const renderErrors: string[] = [];
        for (const el of items) {
          const text = (el.textContent ?? '').trim();
          const m = text.match(/^Board not found\s*(.+)$/i);
          if (m) {
            renderErrors.push(`Board not found: ${m[1].trim()}`);
          }
        }
        return {
          renderedElements: items.length - renderErrors.length,
          renderErrors,
        };
      });
    });
  }

  async fitAndScreenshot(scope: 'circuit' | 'full' = 'circuit'): Promise<{ base64: string; mimeType: 'image/png' }> {
    return this.serialize(async () => {
      const page = this.requireOpenProject();

      // Fit diagram view cleanly before capture
      try {
        const zoomBtn = page.locator('button[aria-label="Zoom, grid, and more"]').first();
        if ((await zoomBtn.count()) > 0) {
          await zoomBtn.click({ timeout: 3000 });
          const fitItem = page.locator('[role="menuitem"]', { hasText: /^Fit/i }).first();
          if ((await fitItem.count()) > 0) {
            await fitItem.click({ timeout: 3000 });
          }
          await page.keyboard.press('Escape');
          await page
            .locator('[role="menu"]')
            .first()
            .waitFor({ state: 'hidden', timeout: 1500 })
            .catch(() => {});
          await page.mouse.move(0, 0).catch(() => {});
          await page.waitForTimeout(350);
        }
      } catch {
        await page.keyboard.press('Escape').catch(() => {});
      }

      let buffer: Buffer;
      if (scope === 'circuit') {
        const viewer = page.locator('div[class*="diagram-editor_viewer"]').first();
        if ((await viewer.count()) > 0) {
          buffer = await viewer.screenshot({ type: 'png' });
        } else {
          buffer = await page.screenshot({ type: 'png' });
        }
      } else {
        buffer = await page.screenshot({ type: 'png' });
      }

      return { base64: buffer.toString('base64'), mimeType: 'image/png' };
    });
  }

  async saveProject(options: { name?: string; unlisted?: boolean } = {}): Promise<{
    url: string;
    saved: boolean;
    message: string;
  }> {
    return this.serialize(async () => {
      const page = this.requireOpenProject();
      const saveBtn = page.locator('button', { hasText: /^Save$/ }).first();
      if ((await saveBtn.count()) === 0) {
        throw new Error('Save button not found in Wokwi UI');
      }
      if (await saveBtn.isDisabled()) {
        return {
          url: page.url(),
          saved: !page.url().includes('/projects/new/'),
          message: 'No unsaved changes (Save button is disabled).',
        };
      }

      await saveBtn.click();
      await page.waitForTimeout(800);

      const dialog = page.locator('[role="dialog"]').first();
      if ((await dialog.count()) > 0) {
        const dialogText = (await dialog.textContent()) ?? '';
        if (/sign in|log in/i.test(dialogText) && !/Save Your Project/i.test(dialogText)) {
          return {
            url: page.url(),
            saved: false,
            message:
              'Wokwi requires signing in to save this project. Sign in inside the open browser window and retry.',
          };
        }

        if (options.name) {
          const nameInput = dialog.locator('input[type="text"], input:not([type])').first();
          if ((await nameInput.count()) > 0) {
            await nameInput.fill(options.name);
          }
        }

        if (options.unlisted) {
          const unlistedOpt = dialog.locator('label', { hasText: /Unlisted/i }).first();
          if ((await unlistedOpt.count()) > 0) {
            await unlistedOpt.click().catch(() => {});
          }
        }

        const confirmSave = dialog.locator('button', { hasText: /^Save$/ }).first();
        if ((await confirmSave.count()) > 0) {
          await confirmSave.click();
        }

        await page
          .waitForFunction(() => !location.pathname.includes('/projects/new/'), { timeout: 10000 })
          .catch(() => {});
        await page.waitForTimeout(500);
      }

      const finalUrl = page.url();
      const saved = !finalUrl.includes('/projects/new/');
      return {
        url: finalUrl,
        saved,
        message: saved
          ? `Project saved at ${finalUrl}`
          : 'Save was triggered, but URL did not change (Wokwi may require sign-in or confirmation in the browser).',
      };
    });
  }

  async close(): Promise<void> {
    return this.serialize(async () => {
      if (this.context) {
        await this.context.close().catch(() => {});
        this.context = null;
        this.page = null;
      }
    });
  }
}
