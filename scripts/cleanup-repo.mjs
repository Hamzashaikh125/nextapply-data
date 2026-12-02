#!/usr/bin/env node
/**
 * scripts/cleanup-repo.mjs — safe, repeatable data-repo cleanup.
 *
 * DEFAULT IS A DRY RUN. Pass --apply to write anything.
 *
 * What it does (in order):
 *
 *   1. Duplicate-slug records
 *      Groups opportunity records by normalised title. When one slug in the
 *      group is the published one in public/data/index.json and another slug is
 *      an unindexed duplicate, the unindexed file is removed from BOTH planes
 *      (public/data/opportunities and public/data/admin/opportunities).
 *      A 301 redirect /<removed-slug> -> /<canonical-slug> is added so any old
 *      link keeps working.
 *
 *   2. Privacy scrub
 *      Replaces the personal admin email in every activity_logs.json with the
 *      literal "redacted", and makes sure both log paths are gitignored (logs
 *      are runtime state, not source).
 *
 *   3. Obsolete tooling
 *      Removes scripts/compact-repo.py and scripts/compact-toolkit/ (the old
 *      two-plane compaction helpers; nothing references them and the root
 *      data/ plane is gone).
 *
 *   4. Expire past deadlines
 *      Runs scripts/expire-past-deadlines.mjs --apply (skip with --no-expire).
 *
 *   5. Admin-plane sync
 *      Copies status/isOpen/expiredAt from the freshly swept public records to
 *      their admin-plane copies (and to public/data/admin/index.json) so the
 *      admin source cannot re-publish a listing the sweep just closed.
 *
 * Usage:
 *   node scripts/cleanup-repo.mjs                 # dry run
 *   node scripts/cleanup-repo.mjs --apply         # write
 *   node scripts/cleanup-repo.mjs --apply --no-expire
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APPLY = process.argv.includes("--apply");
const NO_EXPIRE = process.argv.includes("--no-expire");
const NOW_ISO = new Date().toISOString();

const PLANE = "public/data";
const ADMIN = "public/data/admin";
const OPP = `${PLANE}/opportunities`;
const ADMIN_OPP = `${ADMIN}/opportunities`;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const abs = (rel) => path.join(ROOT, rel);
const exists = (rel) => existsSync(abs(rel));
const read = (rel) => readFileSync(abs(rel), "utf8");

function eolOf(raw) {
  return raw.includes("\r\n") ? "\r\n" : "\n";
}

/** Serialize in the repo's compact (single-line) style, preserving the
 *  file's trailing-newline convention. Testing `raw.includes("\n")` would
 *  wrongly pretty-print every single-line file that ends with a newline. */
function serializeLike(obj, raw) {
  const trailing = /\r?\n$/.test(raw) ? eolOf(raw) : "";
  return JSON.stringify(obj) + trailing;
}

function writeJson(rel, obj, raw) {
  const next = serializeLike(obj, raw);
  if (next === raw) return false;
  if (APPLY) writeFileSync(abs(rel), next, "utf8");
  return true;
}

function writeText(rel, text, raw) {
  if (text === raw) return false;
  if (APPLY) writeFileSync(abs(rel), text, "utf8");
  return true;
}

const actions = [];

// ── 1. duplicate-slug records ────────────────────────────────────────────────

const indexRaw = read(`${PLANE}/index.json`);
const index = JSON.parse(indexRaw);
const indexSlugs = new Set(index.map((e) => e.slug));

const publicFiles = readdirSync(abs(OPP)).filter((f) => f.endsWith(".json"));
const records = publicFiles.map((file) => {
  const raw = read(`${OPP}/${file}`);
  return { file, raw, obj: JSON.parse(raw) };
});

const normaliseTitle = (s) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const byTitle = new Map();
for (const rec of records) {
  const key = normaliseTitle(rec.obj.title);
  if (!key) continue;
  const group = byTitle.get(key) ?? [];
  group.push(rec);
  byTitle.set(key, group);
}

const removals = []; // { slug, canonical, file }
for (const group of byTitle.values()) {
  if (group.length < 2) continue;
  const canonical = group.find((r) => indexSlugs.has(r.obj.slug));
  if (!canonical) continue;
  for (const rec of group) {
    if (rec === canonical) continue;
    if (indexSlugs.has(rec.obj.slug)) continue; // never delete an indexed record
    removals.push({
      slug: rec.obj.slug,
      canonical: canonical.obj.slug,
      file: rec.file,
    });
  }
}

for (const r of removals) {
  actions.push(
    `remove duplicate record ${r.slug} (canonical: ${r.canonical}) from ${OPP}/${r.file}`
  );
  if (exists(`${ADMIN_OPP}/${r.file}`)) {
    actions.push(`remove duplicate record ${r.slug} from ${ADMIN_OPP}/${r.file}`);
  }
  if (APPLY) {
    rmSync(abs(`${OPP}/${r.file}`), { force: true });
    rmSync(abs(`${ADMIN_OPP}/${r.file}`), { force: true });
  }
}

// ── 2. 301 redirects for removed duplicate slugs ─────────────────────────────

function addRedirects(rel, isAdmin) {
  if (!exists(rel)) return;
  const raw = read(rel);
  const list = JSON.parse(raw);
  const sources = new Set(list.map((x) => x.source));
  let changed = false;
  for (const r of removals) {
    const source = `/${r.slug}`;
    if (sources.has(source)) continue;
    const entry = {
      source,
      destination: `/${r.canonical}`,
      type: 301,
    };
    if (isAdmin) {
      entry.id = r.slug;
      entry.createdAt = NOW_ISO;
    }
    list.push(entry);
    sources.add(source);
    changed = true;
    actions.push(`add 301 ${source} -> /${r.canonical} in ${rel}`);
  }
  if (changed) writeJson(rel, list, raw);
}

addRedirects(`${PLANE}/redirects.json`, false);
addRedirects(`${ADMIN}/redirects.json`, true);

// ── 3. privacy: scrub admin email + ignore runtime logs ──────────────────────

const logFiles = [`${ADMIN}/activity_logs.json`, `${PLANE}/activity_logs.json`];
for (const rel of logFiles) {
  if (!exists(rel)) continue;
  const raw = read(rel);
  const scrubbed = raw.replace(EMAIL_RE, "redacted");
  if (scrubbed !== raw) {
    actions.push(`scrub personal email(s) from ${rel}`);
    writeText(rel, scrubbed, raw);
  }
}

const ignoreEntries = [
  "public/data/activity_logs.json",
  "public/data/admin/activity_logs.json",
];
if (exists(".gitignore")) {
  const raw = read(".gitignore");
  const lines = raw.split(/\r?\n/);
  const missing = ignoreEntries.filter((e) => !lines.includes(e));
  if (missing.length) {
    actions.push(`gitignore runtime admin log(s): ${missing.join(", ")}`);
    const eol = eolOf(raw);
    const base = raw.endsWith(eol) ? raw : raw + eol;
    writeText(".gitignore", base + missing.join(eol) + eol, raw);
  }
}

// ── 4. obsolete compaction tooling ───────────────────────────────────────────

const obsolete = ["scripts/compact-repo.py", "scripts/compact-toolkit"];
for (const rel of obsolete) {
  if (!exists(rel)) continue;
  actions.push(`remove obsolete ${rel}`);
  if (APPLY) rmSync(abs(rel), { recursive: true, force: true });
}

// ── report before the destructive sweep ──────────────────────────────────────

console.log("nextapply-data · repo cleanup");
console.log(`mode  ${APPLY ? "APPLY (writing)" : "DRY RUN (no writes)"}`);
console.log("");
console.log(`Planned changes (${actions.length}):`);
if (actions.length === 0) console.log("  (none — already clean)");
for (const a of actions) console.log(`  ${a}`);
console.log("");

if (!APPLY) {
  console.log("Dry run — nothing written. Re-run with --apply to execute.");
  console.log(
    "The expire sweep runs after the duplicate removals, so it is only executed with --apply."
  );
  console.log("");
}

// ── 5. expire past deadlines (after duplicates are gone) ─────────────────────

if (APPLY && !NO_EXPIRE) {
  const args = ["scripts/expire-past-deadlines.mjs", "--quiet"];
  if (APPLY) args.push("--apply");
  console.log(`$ node ${args.join(" ")}`);
  const res = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
  if (res.error) {
    console.error(`failed to run expire sweep: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) process.exit(res.status ?? 1);
  console.log("");
}

// ── 6. keep the admin plane in sync with the swept public plane ──────────────

if (APPLY && exists(ADMIN_OPP)) {
  const pubBySlug = new Map();
  for (const file of readdirSync(abs(OPP)).filter((f) => f.endsWith(".json"))) {
    const obj = JSON.parse(read(`${OPP}/${file}`));
    pubBySlug.set(obj.slug, obj);
  }

  const SYNC_FIELDS = ["status", "isOpen", "expiredAt"];
  let synced = 0;

  for (const file of readdirSync(abs(ADMIN_OPP)).filter((f) => f.endsWith(".json"))) {
    const rel = `${ADMIN_OPP}/${file}`;
    const raw = read(rel);
    const obj = JSON.parse(raw);
    const pub = pubBySlug.get(obj.slug);
    if (!pub) continue;
    let changed = false;
    for (const key of SYNC_FIELDS) {
      if (pub[key] !== obj[key]) {
        if (pub[key] === undefined) delete obj[key];
        else obj[key] = pub[key];
        changed = true;
      }
    }
    if (changed && writeJson(rel, obj, raw)) synced += 1;
  }

  const adminIndexRel = `${ADMIN}/index.json`;
  if (exists(adminIndexRel)) {
    const raw = read(adminIndexRel);
    const list = JSON.parse(raw);
    let changed = false;
    for (const entry of list) {
      const pub = pubBySlug.get(entry.slug);
      if (!pub) continue;
      for (const key of SYNC_FIELDS) {
        if (pub[key] !== entry[key]) {
          if (pub[key] === undefined) delete entry[key];
          else entry[key] = pub[key];
          changed = true;
        }
      }
    }
    if (changed && writeJson(adminIndexRel, list, raw)) synced += 1;
  }

  console.log(`Admin plane synced: ${synced} file(s) updated.`);
  console.log("");
}
