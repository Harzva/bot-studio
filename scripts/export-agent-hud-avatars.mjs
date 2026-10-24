#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { stripTypeScriptTypes, createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vendorSrc = path.join(projectRoot, "vendor/agent-hud-artwork/src");
const outputDir = path.join(projectRoot, "renderer/assets/agent-hud");
const contactSheetPath = process.env.AGENT_HUD_CONTACT_SHEET
  ? path.resolve(process.env.AGENT_HUD_CONTACT_SHEET)
  : null;
const modules = [
  "agent-artwork.ts",
  "bots/artwork.ts",
  "bots/bot-fins.ts",
  "bots/bot-form.ts",
  "bots/bot-hairline.ts",
  "bots/bot-motion.ts",
  "bots/bot-moves.ts",
  "bots/bot-renderer.ts",
  "bots/bot-signs.ts",
  "bots/bot-spec.ts",
  "bots/bot-state.ts",
  "bots/bot-still.ts",
  "bots/scratch.ts",
];

const localRequire = createRequire(import.meta.url);
let playwright;
try {
  const searchPaths = [
    projectRoot,
    path.resolve(projectRoot, "../../openbot-consolidated"),
  ];
  playwright = localRequire(localRequire.resolve("playwright-core", { paths: searchPaths }));
} catch (error) {
  throw new Error(
    "playwright-core is required for the offline canvas export. Set NODE_PATH or make the existing OpenBot node_modules reachable.",
    { cause: error },
  );
}

function rewriteRelativeImports(js) {
  return js.replace(/((?:from\s+|import\s*)["'])(\.{1,2}\/[^"']+)(["'])/g, (whole, prefix, specifier, suffix) => {
    if (/\.[a-z0-9]+$/i.test(specifier)) return whole;
    return `${prefix}${specifier}.js${suffix}`;
  });
}

function contentType(file) {
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  return "application/octet-stream";
}

const tempRoot = await mkdtemp(path.join(tmpdir(), "agent-hud-avatar-export-"));
let server;
let browser;
try {
  const srcDir = path.join(tempRoot, "src");
  await mkdir(path.join(srcDir, "bots"), { recursive: true });
  await mkdir(path.join(srcDir, "assets"), { recursive: true });
  for (const relative of modules) {
    const source = await readFile(path.join(vendorSrc, relative), "utf8");
    const js = rewriteRelativeImports(stripTypeScriptTypes(source, { mode: "transform" }));
    const destination = path.join(srcDir, relative.replace(/\.ts$/, ".js"));
    await writeFile(destination, js);
  }
  for (const file of await readdir(path.join(vendorSrc, "assets"))) {
    if (file.endsWith(".png"))
      await cp(path.join(vendorSrc, "assets", file), path.join(srcDir, "assets", file));
  }

  const html = `<!doctype html><meta charset="utf-8"><title>Agent HUD avatar export</title><script type="module">
    import { loadArtwork } from "/src/bots/artwork.js";
    import { makeForm } from "/src/bots/bot-form.js";
    import { BotMotion } from "/src/bots/bot-motion.js";
    import { drawBot } from "/src/bots/bot-renderer.js";
    import { botSpecs } from "/src/bots/bot-spec.js";

    const keys = Object.keys(botSpecs(true)).filter((key) => key !== "claude");
    const themes = [{ name: "light", light: true }, { name: "dark", light: false }];
    const toDataURL = (canvas) => canvas.toDataURL("image/png");
    const render = async (key, light) => {
      const artwork = await loadArtwork(key, light);
      if (!artwork) throw new Error("Missing upstream artwork for " + key);
      if (key === "claude") return toDataURL(artwork);
      const form = makeForm(key, artwork, light);
      if (!form) throw new Error("Missing BotSpec for " + key);
      const motion = new BotMotion(0);
      motion.fit(form.spec);
      motion.morph = 1;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 256;
      const context = canvas.getContext("2d");
      context.scale(256, 256);
      drawBot(context, form, motion, { pose: false, signs: false });
      return toDataURL(canvas);
    };
    const files = {};
    try {
      for (const key of ["claude", ...keys]) {
        for (const theme of themes) {
          files[key + "-" + theme.name + ".png"] = await render(key, theme.light);
        }
      }

      const itemKeys = ["claude", ...keys];
      const sheet = document.createElement("canvas");
      const cellW = 188, cellH = 116, cols = 5, rows = Math.ceil(itemKeys.length / cols);
      const panelW = cellW * cols, headerH = 58, gap = 24;
      sheet.width = panelW * 2 + gap;
      sheet.height = headerH + rows * cellH;
      const c = sheet.getContext("2d");
      const panels = [
        { title: "LIGHT · 64px DISPLAY", x: 0, light: true, bg: "#f5f5f7", fg: "#171719" },
        { title: "DARK · 64px DISPLAY", x: panelW + gap, light: false, bg: "#171719", fg: "#f5f5f7" },
      ];
      for (const panel of panels) {
        c.fillStyle = panel.bg;
        c.fillRect(panel.x, 0, panelW, sheet.height);
        c.fillStyle = panel.fg;
        c.font = "600 22px -apple-system, BlinkMacSystemFont, Arial, sans-serif";
        c.fillText(panel.title, panel.x + 16, 36);
        for (let i = 0; i < itemKeys.length; i++) {
          const key = itemKeys[i];
          const x = panel.x + (i % cols) * cellW;
          const y = headerH + Math.floor(i / cols) * cellH;
          const image = new Image();
          image.src = files[key + "-" + (panel.light ? "light" : "dark") + ".png"];
          await image.decode();
          c.drawImage(image, x + (cellW - 64) / 2, y + 4, 64, 64);
          c.fillStyle = panel.fg;
          c.font = "13px -apple-system, BlinkMacSystemFont, Arial, sans-serif";
          c.textAlign = "center";
          c.fillText(key, x + cellW / 2, y + 91);
          c.textAlign = "start";
        }
      }
      window.__avatarOutput = { files, contactSheet: toDataURL(sheet), keys: itemKeys };
    } catch (error) {
      window.__avatarError = String(error?.stack || error);
    }
  </script>`;
  await writeFile(path.join(tempRoot, "index.html"), html);

  server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
      const relative = pathname === "/" ? "index.html" : pathname.replace(/^\//, "");
      const file = path.resolve(tempRoot, relative);
      if (!file.startsWith(tempRoot + path.sep) && file !== path.join(tempRoot, "index.html")) {
        response.writeHead(403).end();
        return;
      }
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": contentType(file), "cache-control": "no-store" });
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  browser = await playwright.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-background-networking"] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: "load" });
  await page.waitForFunction(() => window.__avatarOutput || window.__avatarError, null, { timeout: 120000 });
  const result = await page.evaluate(() => ({ output: window.__avatarOutput, error: window.__avatarError }));
  if (result.error) throw new Error(result.error);
  await mkdir(outputDir, { recursive: true });
  for (const [name, dataURL] of Object.entries(result.output.files)) {
    const bytes = Buffer.from(dataURL.slice(dataURL.indexOf(",") + 1), "base64");
    await writeFile(path.join(outputDir, name), bytes);
  }
  if (contactSheetPath) {
    await mkdir(path.dirname(contactSheetPath), { recursive: true });
    const sheetBytes = Buffer.from(result.output.contactSheet.slice(result.output.contactSheet.indexOf(",") + 1), "base64");
    await writeFile(contactSheetPath, sheetBytes);
  }

  const names = Object.keys(result.output.files).sort();
  const lines = [];
  for (const name of names) {
    const bytes = await readFile(path.join(outputDir, name));
    lines.push(`${createHash("sha256").update(bytes).digest("hex")}  ${name}`);
  }
  await writeFile(path.join(outputDir, "SHA256SUMS.txt"), `${lines.join("\n")}\n`);
  console.log(`Exported ${names.length} transparent PNG avatars at 256x256 to ${outputDir}`);
  console.log(`Contact sheet: ${contactSheetPath ?? "not written (set AGENT_HUD_CONTACT_SHEET to choose a path)"}`);
  console.log(`Keys: ${result.output.keys.join(", ")}`);
} finally {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tempRoot, { recursive: true, force: true });
}
