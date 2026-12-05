import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const MAX_HTML_BYTES = 10 * 1024 * 1024;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outHtmlPath = resolve(repoRoot, 'dist', 'app-panel.html');

function escapeInlineScript(code) {
  return code.replace(/<\/script>/gi, '<\\/script>');
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style>/gi, '<\\/style>');
}

async function buildUi() {
  const result = await esbuild.build({
    entryPoints: [resolve(repoRoot, 'ui', 'main.tsx')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022', 'chrome110', 'edge110', 'firefox115', 'safari16'],
    minify: true,
    jsx: 'automatic',
    jsxImportSource: 'preact',
    outdir: resolve(repoRoot, 'dist', '_ui_tmp'),
    logLevel: 'silent',
  });

  let js = '';
  let css = '';
  for (const file of result.outputFiles) {
    if (file.path.endsWith('.js')) js += file.text;
    else if (file.path.endsWith('.css')) css += file.text;
  }

  if (!js.trim()) {
    throw new Error('esbuild produced empty JS bundle for ui/main.tsx');
  }

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:;" />
  <link rel="icon" href="data:," />
  <title>Evolve Studio</title>
  <style>${escapeInlineStyle(css)}</style>
</head>
<body>
  <div id="root"></div>
  <script>${escapeInlineScript(js)}</script>
</body>
</html>
`;

  const size = Buffer.byteLength(html, 'utf8');
  if (size >= MAX_HTML_BYTES) {
    throw new Error(`Compiled dist/app-panel.html exceeds 10 MiB limit (${size} bytes)`);
  }

  mkdirSync(dirname(outHtmlPath), { recursive: true });
  writeFileSync(outHtmlPath, html, 'utf8');
  console.log(`Built dist/app-panel.html (${(size / 1024).toFixed(1)} KiB)`);
}

buildUi().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
