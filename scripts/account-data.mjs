/**
 * Backup, restore, or sync Accounti company data (company row + tenant table + that company's accounts).
 *
 *   npm run account:backup
 *   npm run account:backup -- harbour
 *   npm run account:backup -- "Harbour Office"
 *   npm run account:restore --yes
 *   npm run account:restore -- harbour --yes
 *   npm run account:restore -- "Harbour Office" --file backups/dev/harbour/<stamp>.json --yes
 *   npm run account:sync -- harbour --from=dev --to=prod --yes
 *   npm run account:sync -- "Harbour Office" --from=dev --to=prod --yes
 *   npm run account:sync -- harbour --from=dev --to=prod --use-local-backup --yes
 *
 * With no company argument, every company is backed up, restored, or synced (each under backups/<stage>/<slug>/).
 * With a slug or name, only that company is touched.
 * Sync backs up on the source platform, then restores onto the destination (creating the data table if needed).
 * --use-local-backup skips the source backup when backups/<from>/<slug>/ already has a JSON file.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BatchWriteItemCommand,
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  PutItemCommand,
  ScanCommand,
  waitUntilTableExists,
} from "@aws-sdk/client-dynamodb";

const FORMAT = "accounti-account-backup-v1";
const REGION_DEFAULT = "ap-southeast-2";
const COMPANIES_TABLE = "accounti-companies";
const ACCOUNTS_TABLE = "accounti-accounts";
const PLATFORMS = {
  dev: { stage: "dev", profile: "default" },
  test: { stage: "test", profile: "dev-test-1" },
  prod: { stage: "prod", profile: "prod-1" },
};

function isValidCompanySlug(slug) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length >= 1 && slug.length <= 64;
}

function tenantDataTableName(slug) {
  return `accounti-${slug}-data`;
}

function backupDir(stage, slug) {
  return path.join("backups", stage, slug);
}

function usage() {
  console.error(`Usage:
  npm run account:backup -- [<slug|company-name>] [--stage dev] [--profile default] [--region ${REGION_DEFAULT}]
  npm run account:restore -- [<slug|company-name>] [--file <backup.json>] --yes [--stage dev] [--profile default]
  npm run account:sync -- [<slug|company-name>] --from=dev --to=prod --yes [--use-local-backup] [--region ${REGION_DEFAULT}]

  Omit the company to backup, restore, or sync every company.
  One company writes/reads backups/<stage>/<slug>/<stamp>.json.
  Restore without --file uses the newest backup in that folder (--file is only for a single company).
  Sync platforms: ${Object.keys(PLATFORMS).join(", ")} (aliases --source/--dest).
  --use-local-backup: if a backup already exists for that company on the source stage, skip backup and restore from it.`);
}

function parseArgs(argv) {
  const command = argv[0];
  const flags = {
    stage: "dev",
    region: REGION_DEFAULT,
    profile: "",
    yes: false,
    file: "",
    from: "",
    to: "",
    useLocalBackup: false,
  };
  const positionals = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--yes") {
      flags.yes = true;
      continue;
    }
    if (token === "--use-local-backup") {
      flags.useLocalBackup = true;
      continue;
    }
    if (token.startsWith("--from=") || token.startsWith("--source=")) {
      flags.from = token.slice(token.indexOf("=") + 1);
      continue;
    }
    if (token.startsWith("--to=") || token.startsWith("--dest=")) {
      flags.to = token.slice(token.indexOf("=") + 1);
      continue;
    }
    if (
      token === "--stage" ||
      token === "--profile" ||
      token === "--region" ||
      token === "--file" ||
      token === "--from" ||
      token === "--to" ||
      token === "--source" ||
      token === "--dest"
    ) {
      const value = argv[i + 1];
      if (!value) throw new Error(`${token} needs a value`);
      const key =
        token === "--source" ? "from" : token === "--dest" ? "to" : token.slice(2);
      flags[key] = value;
      i += 1;
      continue;
    }
    if (token.startsWith("--")) throw new Error(`Unknown option ${token}`);
    positionals.push(token);
  }
  return { command, company: positionals[0] ?? "", flags };
}

function platformOf(name) {
  const key = String(name || "").trim().toLowerCase();
  const platform = PLATFORMS[key];
  if (!platform) {
    throw new Error(`Unknown platform "${name}". Use one of: ${Object.keys(PLATFORMS).join(", ")}`);
  }
  return { id: key, ...platform };
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function toJsonSafe(value) {
  if (value instanceof Uint8Array) return { __bin: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = toJsonSafe(child);
    return out;
  }
  return value;
}

function fromJsonSafe(value) {
  if (Array.isArray(value)) return value.map(fromJsonSafe);
  if (value && typeof value === "object") {
    if (typeof value.__bin === "string" && Object.keys(value).length === 1) return Buffer.from(value.__bin, "base64");
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = fromJsonSafe(child);
    return out;
  }
  return value;
}

function clientFor(flags) {
  const profile = flags.profile || platformOf(flags.stage).profile;
  // Bind the profile on the client so source and dest can coexist in one process.
  return {
    profile,
    client: new DynamoDBClient({ region: flags.region, profile }),
  };
}

async function tableExists(client, tableName) {
  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }));
    return true;
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
    if (name === "ResourceNotFoundException") return false;
    throw error;
  }
}

async function ensureTenantTable(client, slug) {
  const tableName = tenantDataTableName(slug);
  if (await tableExists(client, tableName)) return tableName;
  console.log(`Creating ${tableName}…`);
  try {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      }),
    );
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
    if (name !== "ResourceInUseException") throw error;
  }
  await waitUntilTableExists({ client, maxWaitTime: 60 }, { TableName: tableName });
  return tableName;
}

async function scanAll(client, tableName) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await client.send(new ScanCommand({ TableName: tableName, ExclusiveStartKey }));
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function writeBatches(client, tableName, requests) {
  for (let i = 0; i < requests.length; i += 25) {
    let pending = { [tableName]: requests.slice(i, i + 25) };
    let attempt = 0;
    while (pending[tableName]?.length) {
      const result = await client.send(new BatchWriteItemCommand({ RequestItems: pending }));
      const left = result.UnprocessedItems?.[tableName] ?? [];
      if (!left.length) break;
      attempt += 1;
      if (attempt > 8) throw new Error(`DynamoDB left ${left.length} writes unfinished on ${tableName}`);
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      pending = { [tableName]: left };
    }
  }
}

function keyOf(item) {
  if (!item.pk || !item.sk) throw new Error("Backup item is missing pk or sk");
  return { pk: item.pk, sk: item.sk };
}

function accountBelongs(item, slug) {
  return item.companySlug?.S === slug;
}

function companyLabel(item) {
  return item.name?.S?.trim() || item.slug?.S || "";
}

async function listCompanies(client) {
  const companies = (await scanAll(client, COMPANIES_TABLE))
    .filter((item) => item.slug?.S && item.slug.S !== "__signin")
    .map((item) => ({ slug: item.slug.S, name: companyLabel(item), item }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
  if (!companies.length) throw new Error(`No companies found in ${COMPANIES_TABLE}`);
  return companies;
}

/** Resolve a slug or company display name to one company. */
async function resolveCompany(client, identifier) {
  const needle = identifier.trim();
  if (!needle) throw new Error("Pass a company slug or name");

  const companies = await listCompanies(client);
  const slugNeedle = needle.toLowerCase();
  const bySlug = companies.filter((item) => item.slug === slugNeedle);
  if (bySlug.length === 1) return bySlug[0];

  const nameNeedle = needle.toLowerCase();
  const byName = companies.filter((item) => item.name.toLowerCase() === nameNeedle);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    const slugs = byName.map((item) => item.slug).join(", ");
    throw new Error(`Several companies are named "${needle}". Use a slug instead: ${slugs}`);
  }

  if (isValidCompanySlug(slugNeedle)) {
    throw new Error(`No company with slug "${slugNeedle}"`);
  }
  throw new Error(`No company named "${needle}"`);
}

async function latestBackupFile(stage, slug) {
  const dir = backupDir(stage, slug);
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") throw new Error(`No backup folder for ${slug} at ${dir}`);
    throw error;
  }
  const files = names.filter((name) => name.endsWith(".json")).sort();
  if (!files.length) throw new Error(`No backup JSON files in ${dir}`);
  return path.join(dir, files.at(-1));
}

async function findLocalBackup(stage, slug) {
  try {
    return await latestBackupFile(stage, slug);
  } catch {
    return null;
  }
}

async function backupOne(client, profile, company, flags, { requireTable = true } = {}) {
  const { slug, name } = company;
  const tableName = tenantDataTableName(slug);
  if (!(await tableExists(client, tableName))) {
    const message = `Table ${tableName} does not exist. Open the company once so it can be created.`;
    if (requireTable) throw new Error(message);
    console.warn(`Skipping ${name} (${slug}): ${message}`);
    return null;
  }
  const items = await scanAll(client, tableName);
  const accounts = (
    (await tableExists(client, ACCOUNTS_TABLE)) ? await scanAll(client, ACCOUNTS_TABLE) : []
  ).filter((item) => accountBelongs(item, slug));
  const fileBody = {
    format: FORMAT,
    stage: flags.stage,
    region: flags.region,
    profile,
    slug,
    name,
    exportedAt: new Date().toISOString(),
    company: company.item,
    table: tableName,
    items,
    accounts,
  };
  const dir = backupDir(flags.stage, slug);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${stamp()}.json`);
  await writeFile(file, `${JSON.stringify(toJsonSafe(fileBody), null, 2)}\n`);
  console.log(`Backed up ${name} (${slug}) — ${flags.stage}, profile ${profile}`);
  console.log(`  ${tableName}: ${items.length}`);
  console.log(`  accounts: ${accounts.length}`);
  console.log(`  folder: ${dir}`);
  console.log(`  file: ${file}`);
  return file;
}

async function restoreOne(
  client,
  profile,
  company,
  flags,
  { requireBackup = true, crossStage = false, createTable = false, backupStage = "" } = {},
) {
  const { slug, name } = company;
  let file;
  try {
    file = flags.file || (await latestBackupFile(backupStage || flags.stage, slug));
  } catch (error) {
    if (requireBackup) throw error;
    console.warn(`Skipping ${name} (${slug}): ${error instanceof Error ? error.message : error}`);
    return false;
  }
  const backupFile = fromJsonSafe(JSON.parse(await readFile(file, "utf8")));
  if (backupFile.format !== FORMAT) throw new Error(`Unrecognised backup format in ${file}`);
  if (backupFile.slug !== slug) throw new Error(`File is for "${backupFile.slug}", not "${slug}" (${name})`);
  if (!crossStage && backupFile.stage !== flags.stage) {
    throw new Error(`File is from stage "${backupFile.stage}". Pass --stage ${backupFile.stage}.`);
  }
  const tableName = tenantDataTableName(slug);
  console.log(`Restore ${name} (${slug}) from ${file}`);
  console.log(`  ${tableName}: ${backupFile.items.length} items will replace the live table for this company only`);
  if (crossStage && backupFile.stage !== flags.stage) {
    console.log(`  cross-stage: backup from ${backupFile.stage} → ${flags.stage}`);
  }
  if (!flags.yes) {
    console.log("Re-run with --yes to replace the live rows.");
    return false;
  }
  if (createTable) {
    await ensureTenantTable(client, slug);
  } else if (!(await tableExists(client, tableName))) {
    const message = `Table ${tableName} does not exist. Open the company once before restoring.`;
    if (requireBackup) throw new Error(message);
    console.warn(`Skipping ${name} (${slug}): ${message}`);
    return false;
  }
  console.log(`Writing with profile ${profile}`);
  const current = await scanAll(client, tableName);
  await writeBatches(
    client,
    tableName,
    current.map((item) => ({ DeleteRequest: { Key: keyOf(item) } })),
  );
  await writeBatches(
    client,
    tableName,
    backupFile.items.map((item) => ({ PutRequest: { Item: item } })),
  );
  if (backupFile.company) {
    await client.send(new PutItemCommand({ TableName: COMPANIES_TABLE, Item: backupFile.company }));
  }
  if (Array.isArray(backupFile.accounts) && (await tableExists(client, ACCOUNTS_TABLE))) {
    const existing = (await scanAll(client, ACCOUNTS_TABLE)).filter((item) => accountBelongs(item, slug));
    await writeBatches(
      client,
      ACCOUNTS_TABLE,
      existing.map((item) => ({ DeleteRequest: { Key: { email: item.email } } })),
    );
    await writeBatches(
      client,
      ACCOUNTS_TABLE,
      backupFile.accounts.map((item) => ({ PutRequest: { Item: item } })),
    );
  }
  console.log(`Restored ${name} (${slug}) on ${flags.stage}.`);
  return true;
}

async function backup(companyId, flags) {
  const { client, profile } = clientFor(flags);
  if (companyId.trim()) {
    await backupOne(client, profile, await resolveCompany(client, companyId), flags);
    return;
  }
  const companies = await listCompanies(client);
  console.log(`Backing up ${companies.length} companies on ${flags.stage}…`);
  let done = 0;
  for (const company of companies) {
    const file = await backupOne(client, profile, company, flags, { requireTable: false });
    if (file) done += 1;
  }
  console.log(`Done. Backed up ${done} of ${companies.length} companies.`);
}

async function restore(companyId, flags) {
  const { client, profile } = clientFor(flags);
  if (companyId.trim()) {
    await restoreOne(client, profile, await resolveCompany(client, companyId), flags);
    return;
  }
  if (flags.file) {
    throw new Error("Restore-all cannot use --file. Pass a company slug/name with --file, or omit both to restore each company from its newest backup.");
  }
  const companies = await listCompanies(client);
  console.log(`Restoring ${companies.length} companies on ${flags.stage}…`);
  if (!flags.yes) {
    for (const company of companies) {
      await restoreOne(client, profile, company, flags, { requireBackup: false });
    }
    console.log("Re-run with --yes to replace the live rows.");
    return;
  }
  let done = 0;
  for (const company of companies) {
    if (await restoreOne(client, profile, company, flags, { requireBackup: false })) done += 1;
  }
  console.log(`Done. Restored ${done} of ${companies.length} companies.`);
}

async function sync(companyId, flags) {
  const from = platformOf(flags.from || "dev");
  const to = platformOf(flags.to || "prod");
  if (from.id === to.id) throw new Error(`Source and destination are both ${from.id}`);
  if (flags.file) throw new Error("Sync creates a fresh backup; do not pass --file");

  const sourceFlags = { ...flags, stage: from.stage, profile: from.profile, file: "" };
  const destFlags = { ...flags, stage: to.stage, profile: to.profile, file: "" };
  const source = clientFor(sourceFlags);
  const dest = clientFor(destFlags);

  const companies = companyId.trim()
    ? [await resolveCompany(source.client, companyId)]
    : await listCompanies(source.client);

  console.log(
    `Sync ${companies.length} compan${companies.length === 1 ? "y" : "ies"} ${from.id} → ${to.id}` +
      ` (profiles ${from.profile} → ${to.profile})` +
      (flags.useLocalBackup ? ", prefer local backup" : ""),
  );
  if (!flags.yes) {
    for (const company of companies) {
      const local = flags.useLocalBackup ? await findLocalBackup(from.stage, company.slug) : null;
      console.log(
        local
          ? `Would sync ${company.name} (${company.slug}) from local ${local}`
          : `Would sync ${company.name} (${company.slug})` +
              (flags.useLocalBackup ? " (no local backup — would fetch from source)" : ""),
      );
    }
    console.log("Re-run with --yes to backup on the source and restore on the destination.");
    return;
  }

  let done = 0;
  for (const company of companies) {
    console.log(`\n=== ${company.name} (${company.slug}) ===`);
    let file = flags.useLocalBackup ? await findLocalBackup(from.stage, company.slug) : null;
    if (file) {
      console.log(`Using local backup ${file}`);
    } else {
      if (flags.useLocalBackup) {
        console.log(`No local backup in ${backupDir(from.stage, company.slug)} — backing up from ${from.id}`);
      }
      file = await backupOne(source.client, source.profile, company, sourceFlags, {
        requireTable: companies.length === 1,
      });
    }
    if (!file) continue;
    const ok = await restoreOne(dest.client, dest.profile, company, { ...destFlags, file }, {
      crossStage: true,
      createTable: true,
      backupStage: from.stage,
    });
    if (ok) done += 1;
  }
  console.log(`\nDone. Synced ${done} of ${companies.length} companies from ${from.id} to ${to.id}.`);
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.command !== "backup" && parsed.command !== "restore" && parsed.command !== "sync") {
  usage();
  process.exit(1);
}

try {
  if (parsed.command === "backup") await backup(parsed.company, parsed.flags);
  else if (parsed.command === "restore") await restore(parsed.company, parsed.flags);
  else await sync(parsed.company, parsed.flags);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
