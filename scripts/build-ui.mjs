#!/usr/bin/env node
/**
 * Modular UI Builder for Taskboard (`scripts/ui/modules/*` -> `scripts/ui/app.html`).
 * Produces a zero-external-dependency single-file MCP App HTML bundle while keeping
 * styles, HTML shell, and domain JS cleanly separated during development.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODULES_DIR = path.join(__dirname, 'ui', 'modules');
const OUT_HTML_PATH = path.join(__dirname, 'ui', 'app.html');

const CSS_MODULES = ['01-base.css', '02-redesign.css', '02b-triage.css'];
const SHELL_MODULE = '03-shell.html';
const JS_MODULES = [
  '04-core-and-markdown.js',
  '05-header-and-overview.js',
  '06-kanban-list-and-modals.js',
  '07-settings-and-catalog.js',
  '08-bootstrap-and-events.js',
  '09-triage-and-connectors.js',
];

export function composeAppHtml() {
  const cssText = CSS_MODULES.map((f) => fs.readFileSync(path.join(MODULES_DIR, f), 'utf8').trimEnd()).join('\n\n');
  const shellHtml = fs.readFileSync(path.join(MODULES_DIR, SHELL_MODULE), 'utf8').trimEnd();
  const jsBody = JS_MODULES.map((f) => fs.readFileSync(path.join(MODULES_DIR, f), 'utf8').trimEnd()).join('\n\n');

  const assembled = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN" data-theme="dark">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '  <title>Taskboard</title>',
    '  <style id="mcp-host-fonts"></style>',
    '  <style>',
    cssText,
    '  </style>',
    '  <!--TB_MD_VENDOR_AND_CSS-->',
    '</head>',
    '<body>',
    shellHtml,
    '',
    '  <script>',
    '    (() => {',
    jsBody,
    '    })();',
    '  </script>',
    '  <!--TB_MD_EXTERNAL_SCRIPTS-->',
    '</body>',
    '</html>',
    '',
  ].join('\n');

  // Sanity-check compiled JS syntax immediately at build time
  const scriptMatch = assembled.match(/<script>([\s\S]*?)<\/script>/);
  if (!scriptMatch) {
    throw new Error('Failed to locate inline <script> block in assembled app.html');
  }
  // eslint-disable-next-line no-new-func
  new Function(scriptMatch[1]);
  return assembled;
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();

if (isDirectEntry) {
  const isCheckOnly = process.argv.includes('--check');
  const output = composeAppHtml();

  if (isCheckOnly) {
    const current = fs.existsSync(OUT_HTML_PATH) ? fs.readFileSync(OUT_HTML_PATH, 'utf8') : '';
    if (current !== output) {
      process.stderr.write('[build-ui] scripts/ui/app.html is out of sync with scripts/ui/modules/*. Run `npm run build:ui`.\n');
      process.exit(1);
    }
    process.stdout.write('[build-ui] OK: scripts/ui/app.html is up to date and JS syntax is valid.\n');
  } else {
    fs.writeFileSync(OUT_HTML_PATH, output, 'utf8');
    process.stdout.write(`[build-ui] Built scripts/ui/app.html (${Buffer.byteLength(output, 'utf8')} bytes).\n`);
  }
}

