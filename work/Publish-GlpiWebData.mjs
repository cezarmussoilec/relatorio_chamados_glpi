import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const [, , inputPath, siteDataDirectory, settingsPath] = process.argv;
if (!inputPath || !siteDataDirectory || !settingsPath) {
  throw new Error("Uso: node Publish-GlpiWebData.mjs <glpi-executive.json> <site/data> <report-settings.json>");
}

const input = JSON.parse(await fs.readFile(inputPath, "utf8"));
const settings = JSON.parse((await fs.readFile(settingsPath, "utf8")).replace(/^\uFEFF/, ""));
if (!Array.isArray(input.tickets) || !input.bounds || !Array.isArray(input.endpoints)) {
  throw new Error("O conjunto analítico não possui tickets, bounds e endpoints válidos.");
}

const payload = {
  schema_version: 1,
  generated_at: input.generated_at,
  collected_at: input.collected_at,
  source: input.source,
  bounds: input.bounds,
  tickets: input.tickets,
  endpoints: input.endpoints,
  method: input.method,
};
const currentText = JSON.stringify(payload);
const version = crypto.createHash("sha256").update(currentText).digest("hex").slice(0, 20);
const manifest = {
  schema_version: 1,
  status: "success",
  version,
  collected_at: input.collected_at,
  published_at: new Date().toISOString(),
  ticket_count: input.tickets.length,
  data_url: `data/current.${version}.json`,
  browser_poll_seconds: Number(settings.browser_manifest_poll_seconds) || 30,
};

await fs.mkdir(siteDataDirectory, { recursive: true });

async function atomicWrite(fileName, content) {
  const destination = path.join(siteDataDirectory, fileName);
  const temporary = `${destination}.tmp`;
  await fs.writeFile(temporary, content, "utf8");
  await fs.rename(temporary, destination).catch(async error => {
    if (process.platform !== "win32") throw error;
    await fs.rm(destination, { force: true });
    await fs.rename(temporary, destination);
  });
}

// Dados versionados primeiro; manifesto por último. A versão anterior continua
// disponível durante toda a publicação, inclusive no Windows.
await atomicWrite(`current.${version}.json`, currentText);
await atomicWrite("current.json", currentText);
await atomicWrite("manifest.json", JSON.stringify(manifest, null, 2));

const versioned = (await fs.readdir(siteDataDirectory))
  .filter(name => /^current\.[a-f0-9]{20}\.json$/.test(name) && name !== `current.${version}.json`)
  .sort();
for (const name of versioned.slice(0, Math.max(0, versioned.length - 1))) {
  await fs.rm(path.join(siteDataDirectory, name), { force: true });
}

console.log(JSON.stringify({
  status: "success",
  version,
  ticket_count: input.tickets.length,
  collected_at: input.collected_at,
  output: path.resolve(siteDataDirectory),
}, null, 2));

