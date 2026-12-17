import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcJs = path.join(__dirname, "src", "monitor.js");
const srcCss = path.join(__dirname, "src", "monitor.css");
const distDir = path.join(__dirname, "dist");
const outHtml = path.join(distDir, "monitor.html");

fs.mkdirSync(distDir, { recursive: true });

const result = await build({
  entryPoints: [srcJs],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});

const jsCode = result.outputFiles[0].text;
const cssCode = fs.readFileSync(srcCss, "utf8").replace(/\r\n/g, "\n");

// Escape </script> defensively so inline bundle can never prematurely close the tag
const safeJs = jsCode.replaceAll("</script>", "<\\/script>");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Codex Live</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
  <script>${safeJs}</script>
</body>
</html>
`;

fs.writeFileSync(outHtml, html, "utf8");
const kb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
console.log(`Built ${outHtml} (${kb} KiB)`);
