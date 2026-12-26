#!/usr/bin/env node
/* ============================================================
 * FaB Proxy Printer — card data snapshot
 *
 * Builds the JSON files the site reads (data/*.json) from:
 * - Legend Story Studios' public card data (the CSV offered for download
 *   on Card Vault): every printing in every language, with its image,
 *   its printed (localized) texts and the card's current English text;
 * - Card Vault's product list, for the release date of each product;
 * - the @flesh-and-blood/cards package (FaBrary), for the art treatment
 *   of each printing (extended / full / alternate art) and the list of
 *   preconstructed products;
 * - tools/precons-source.json, the preconstructed decklists.
 *
 * Usage: node tools/build-data.mjs
 *   FAB_CACHE=<dir>  keep the downloads there and reuse them (development)
 * ============================================================ */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "data");
const CACHE = process.env.FAB_CACHE || null;

const CSV_URL = "https://d1pn9y8e99aays.cloudfront.net/public_card_data.csv";
const API = "https://api.cardvault.fabtcg.com/carddb/api/v1";
const IMAGE_BASE = "https://legendstory-production-s3-public.s3.amazonaws.com/media/cards/large/";
const LANGS = ["en", "fr", "de", "it", "es", "ja"];

/* ------------------------------------------------------------
 * Downloads (optionally cached on disk)
 * ---------------------------------------------------------- */

async function cached(name, produce) {
  if (CACHE) {
    const file = path.join(CACHE, name);
    if (existsSync(file)) return readFile(file, "utf8");
    const text = await produce();
    await mkdir(CACHE, { recursive: true });
    await writeFile(file, text);
    return text;
  }
  return produce();
}

async function fetchText(url, tries = 4) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    try {
      const resp = await fetch(url, { redirect: "follow" });
      if (resp.ok) return await resp.text();
      last = new Error(`HTTP ${resp.status} for ${url}`);
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw last;
}

// Every page of a paginated Card Vault list
async function fetchAll(url) {
  const out = [];
  while (url) {
    const page = JSON.parse(await fetchText(url));
    out.push(...(page.results || []));
    url = page.next;
  }
  return out;
}

/* ------------------------------------------------------------
 * CSV (quoted fields may hold commas, quotes and line breaks)
 * ---------------------------------------------------------- */

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch !== "\r") field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const head = rows.shift();
  return rows.filter((r) => r.length === head.length)
    .map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

/* ------------------------------------------------------------
 * Build
 * ---------------------------------------------------------- */

const RARITY = {
  common: "C", rare: "R", "super-rare": "S", majestic: "M", legendary: "L", fabled: "F",
  marvel: "V", promo: "P", token: "T", basic: "B", "promo-marvel": "PV", gold: "G", "gold-marvel": "GV",
};
const FINISH = { regular: "", "rainbow-foil": "R", "cold-foil": "C", "gold-foil": "G" };
const TREATMENT = {
  "Extended Art": "E", "Full Art": "F", "Alternate Art": "A", "Alternate Border": "B", "Alternate Text": "T",
};

const imageId = (url) => (url || "").slice(IMAGE_BASE.length).replace(/\.webp$/, "");
const boldTerms = (text) => [...(text || "").matchAll(/\*\*(.+?)\*\*/g)].map((m) => m[1].trim());
// "Ward 10" and "Ward 3" are one keyword
const termKey = (term) => term.toLowerCase().replace(/\d+/g, "#");

function topVote(votes) {
  let best = null, n = 0;
  for (const [value, count] of votes) if (count > n) { best = value; n = count; }
  return [best, n];
}

// The card data lists printings in every language, but for some of them the
// image host only holds a copy of the English scan: the very same file, with
// the same ETag. Those are no printings to offer (the site would show an
// English card as a translated one), and their localized texts are not
// trusted either. Finding them takes a request per image, so the answers
// are kept in tools/scan-check.json: the printings found, and how many
// printings of each product were looked at — a product is looked at again
// only when it gets new ones.
async function englishScans(byCard) {
  const file = path.join(ROOT, "tools", "scan-check.json");
  const known = existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : { same: [], products: {} };
  const byProduct = new Map(); // product -> [[print id, image, English image]]
  for (const list of byCard.values()) {
    const english = new Map(list.filter((r) => r.print_language === "en")
      .map((r) => [r.print_id, r.face_1_thumbnail_large]));
    for (const r of list) {
      if (r.print_language === "en" || !r.face_1_thumbnail_large) continue;
      const twin = english.get(r.print_id.replace(/^[A-Z]{2}_/, ""));
      if (!twin) continue;
      if (!byProduct.has(r.product_name)) byProduct.set(r.product_name, []);
      byProduct.get(r.product_name).push([r.print_id, r.face_1_thumbnail_large, twin]);
    }
  }
  const todo = [...byProduct].filter(([name, prints]) => known.products[name] !== prints.length);
  const same = new Set(known.same);
  if (!todo.length || process.env.FAB_SKIP_SCAN_CHECK) return same;
  const count = todo.reduce((n, [, prints]) => n + prints.length, 0);
  console.log(`Checking the scans of ${count} localized printings (${todo.length} products)…`);

  // The file's ETag; null when the image is missing, undefined when unknown
  const tagFile = CACHE && path.join(CACHE, "etags.json");
  const stored = tagFile && existsSync(tagFile) ? JSON.parse(await readFile(tagFile, "utf8")) : {};
  const head = async (url) => {
    if (stored[url]) return stored[url];
    for (let i = 0; i < 3; i++) {
      try {
        const resp = await fetch(url, { method: "HEAD" });
        if (resp.ok) return (stored[url] = resp.headers.get("etag"));
        if (resp.status === 403 || resp.status === 404) return null;
      } catch { /* try again */ }
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
    return undefined;
  };
  const tags = new Map();
  const tagOf = (url) => {
    if (!tags.has(url)) tags.set(url, head(url));
    return tags.get(url);
  };
  const jobs = todo.flatMap(([name, prints]) => prints.map((print) => [name, ...print]));
  const unknown = new Set(); // products with an image that could not be read
  let next = 0;
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (next < jobs.length) {
      const [name, id, image, twin] = jobs[next++];
      const [a, b] = await Promise.all([tagOf(image), tagOf(twin)]);
      if (a === undefined || b === undefined) unknown.add(name);
      else if (a && a === b) same.add(id);
      else same.delete(id);
    }
  }));
  for (const [name, prints] of todo) if (!unknown.has(name)) known.products[name] = prints.length;
  if (tagFile) await writeFile(tagFile, JSON.stringify(stored));
  await writeFile(file, JSON.stringify({ same: [...same].sort(), products: known.products }, null, 1));
  console.log(`  ${same.size} localized printings only have the English scan`);
  return same;
}

async function main() {
  console.log("Downloading the public card data…");
  const rows = parseCsv(await cached("public_card_data.csv", () => fetchText(CSV_URL)))
    .filter((r) => LANGS.includes(r.print_language));
  console.log(`  ${rows.length} printings`);

  console.log("Downloading the product list…");
  const productList = JSON.parse(await cached("products.json",
    async () => JSON.stringify(await fetchAll(`${API}/products/`))));
  const productDate = new Map(productList.map((p) =>
    [p.product_name, p.release_date || p.product_group?.release_date || ""]));
  const productType = new Map(productList.map((p) =>
    [p.product_name, p.product_type || p.product_group?.product_type || ""]));

  // Art treatments and preconstructed products, from FaBrary's package
  let fabrary = null;
  try {
    fabrary = await import("@flesh-and-blood/cards");
  } catch (e) {
    console.warn(`  @flesh-and-blood/cards not installed (${e.code || e.message}): no art treatments`);
  }
  const artOf = new Map(); // image id -> treatment letters
  for (const card of fabrary?.cards || []) {
    for (const p of card.printings || []) {
      const letters = (p.treatments || []).map((t) => TREATMENT[t] || "").join("");
      if (letters && p.image) artOf.set(p.image, letters);
    }
  }

  /* ---------- products ---------- */
  const products = [];
  const productIndex = new Map();
  const productOf = (r) => {
    const key = `${r.product_name}\u0000${r.set_code}\u0000${r.print_language}`;
    if (!productIndex.has(key)) {
      productIndex.set(key, products.length);
      products.push({
        n: r.product_name.replace(/\s*\[[A-Z]{2}\]\s*$/, ""),
        s: r.set_code,
        d: productDate.get(r.product_name) || "",
        l: r.print_language,
        t: productType.get(r.product_name) || "",
      });
    }
    return productIndex.get(key);
  };

  /* ---------- cards ---------- */
  const face = (r, k) => {
    const g = (f) => r[`face_${k}_${f}`] || "";
    if (!g("true_name") && !g("name")) return null;
    const f = { n: g("true_name") || g("name"), t: g("true_typebox"), x: g("true_textbox") };
    const add = (key, value) => { if (value) f[key] = value; };
    add("y", g("types"));
    add("s", g("subtypes"));
    add("pi", g("true_pitch"));
    add("co", g("true_cost"));
    add("po", g("true_power"));
    add("de", g("true_defense"));
    add("li", g("true_life"));
    add("in", g("true_intellect"));
    add("tr", g("true_traitbox"));
    return f;
  };

  const byCard = new Map();
  for (const r of rows) {
    if (!byCard.has(r.card_id)) byCard.set(r.card_id, []);
    byCard.get(r.card_id).push(r);
  }

  const englishScan = await englishScans(byCard);

  const cards = [];
  for (const [id, list] of byCard) {
    // The card's own (English) data is the same on every row; prefer an
    // English printing, and one that lists both faces
    const ref = list.slice().sort((a, b) =>
      (Number(b.print_language === "en") - Number(a.print_language === "en")) ||
      (Number(!!b.face_2_face_id) - Number(!!a.face_2_face_id)))[0];
    const faces = [face(ref, 1), face(ref, 2)].filter(Boolean);
    if (!faces.length) continue;
    const prints = list.filter((r) => !englishScan.has(r.print_id)).map((r) => {
      const prefix = r.print_id.match(/^[A-Z]{2}_/)?.[0] || "";
      const english = r.print_id.slice(prefix.length);
      let art = artOf.get(english) || "";
      if (/marvel/.test(r.rarity) && !art.includes("F")) art += "F";
      const img = imageId(r.face_1_thumbnail_large);
      const img2 = imageId(r.face_2_thumbnail_large);
      const p = [r.print_id, productOf(r), RARITY[r.rarity] || "", FINISH[r.face_1_finish_type] || "", art,
        img && img !== r.print_id ? img : "", img2 || ""];
      while (p.length > 2 && !p[p.length - 1]) p.pop();
      return p;
    });
    const card = { id, n: faces[0].n, f: faces, p: prints };
    if (ref.face_1_true_color) card.c = ref.face_1_true_color;
    cards.push(card);
  }
  cards.sort((a, b) => a.n.localeCompare(b.n) || a.id.localeCompare(b.id));

  /* ---------- tokens and game aids each card calls for ---------- */
  const isToken = (c) => /(^|;)Token(;|$)/.test(c.f[0].y || "");
  const tokenByName = new Map();
  for (const c of cards) if (isToken(c) && !tokenByName.has(c.n)) tokenByName.set(c.n, c.id);
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp(`\\b(${[...tokenByName.keys()].sort((a, b) => b.length - a.length)
    .map(escapeRe).join("|")})\\b`, "g");
  const marked = cards.find((c) => c.n === "Marked" && !c.f[0].y)?.id;
  const agents = cards.filter((c) => c.f.some((f) => f.tr === "Agent of Chaos")).map((c) => c.id);
  // FaBrary also lists what each card creates, keyword-implied tokens
  // (heave → Seismic Surge) and ephemeral cards (Crouching Tiger) included
  const cardKey = (name, pitch) => `${name}\u0000${pitch || ""}`;
  const idByKey = new Map(cards.map((c) => [cardKey(c.n, c.f[0].pi), c.id]));
  const idByName = new Map();
  for (const c of cards) if (!idByName.has(c.n)) idByName.set(c.n, c.id);
  const fabById = new Map((fabrary?.cards || []).map((c) => [c.cardIdentifier, c]));
  const fabExtras = new Map(); // our card id -> ids of the cards it creates
  for (const c of fabrary?.cards || []) {
    const id = idByKey.get(cardKey(c.name, c.pitch));
    if (!id || !c.createdExtras?.length) continue;
    const made = c.createdExtras.map((x) => fabById.get(x))
      .map((x) => x && (idByKey.get(cardKey(x.name, x.pitch)) || idByName.get(x.name))).filter(Boolean);
    if (made.length) fabExtras.set(id, made);
  }
  for (const c of cards) {
    if (isToken(c)) continue;
    const text = c.f.map((f) => f.x).join("\n");
    const made = new Set((fabExtras.get(c.id) || []).filter((id) => id !== c.id));
    if (/\btokens?\b/.test(text)) {
      for (const m of text.matchAll(tokenRe)) made.add(tokenByName.get(m[1]));
    }
    if (marked && c.id !== marked && /\bmark(s|ed)?\b/i.test(text.replace(/\*\*/g, ""))) made.add(marked);
    if (/Agent of Chaos/.test(text)) for (const a of agents) if (a !== c.id) made.add(a);
    if (made.size) c.k = [...made];
  }

  /* ---------- localized texts and vocabulary ---------- */
  const dateOf = (r) => productDate.get(r.product_name) || "";
  const langFiles = {};
  for (const lang of LANGS.filter((l) => l !== "en")) {
    const texts = {};
    const typeVotes = new Map();   // English type line -> votes
    const wordVotes = new Map();   // English bold term -> votes
    const traitVotes = new Map();
    const vote = (map, key, value) => {
      if (!key || !value) return;
      if (!map.has(key)) map.set(key, new Map());
      const v = map.get(key);
      v.set(value, (v.get(value) || 0) + 1);
    };
    const fieldsOf = (r) => {
      const fields = [[r.face_1_name, r.face_1_typebox, r.face_1_rules_text]];
      if (r.face_2_name) fields.push([r.face_2_name, r.face_2_typebox, r.face_2_rules_text]);
      return fields;
    };
    for (const [id, list] of byCard) {
      const loc = list.filter((r) => r.print_language === lang && r.face_1_name && !englishScan.has(r.print_id))
        .sort((a, b) => dateOf(b).localeCompare(dateOf(a)));
      if (!loc.length) continue;
      const r = loc[0];
      texts[id] = fieldsOf(r);
      for (const k of [1, 2]) {
        vote(typeVotes, r[`face_${k}_true_typebox`], r[`face_${k}_typebox`]);
        vote(traitVotes, r[`face_${k}_true_traitbox`], r[`face_${k}_traitbox`]);
        // Keywords are printed in bold, in the same order in both languages
        const en = boldTerms(r[`face_${k}_true_textbox`]);
        const tr = boldTerms(r[`face_${k}_rules_text`]);
        if (en.length && en.length === tr.length) {
          en.forEach((term, i) => {
            const digits = (s) => (s.match(/\d+/g) || []).join(",");
            if (digits(term) === digits(tr[i])) vote(wordVotes, termKey(term), tr[i].replace(/\d+/g, "#"));
          });
        }
      }
    }
    const typebox = {};
    for (const [en, votes] of typeVotes) typebox[en] = topVote(votes)[0];
    // Cards whose printings in that language only have the English scan:
    // their texts are kept when the type line is the one the real printings
    // give for that type (some of these rows hold another card's texts)
    for (const [id, list] of byCard) {
      if (texts[id]) continue;
      const r = list.filter((x) => x.print_language === lang && x.face_1_name && englishScan.has(x.print_id))
        .sort((a, b) => dateOf(b).localeCompare(dateOf(a)))[0];
      if (!r) continue;
      const sound = [1, 2].every((k) => !r[`face_${k}_typebox`] ||
        typebox[r[`face_${k}_true_typebox`]] === r[`face_${k}_typebox`]);
      if (sound) texts[id] = fieldsOf(r);
    }
    const traits = {};
    for (const [en, votes] of traitVotes) traits[en] = topVote(votes)[0];
    const keywords = {};
    for (const [en, votes] of wordVotes) {
      const [value, n] = topVote(votes);
      const total = [...votes.values()].reduce((s, v) => s + v, 0);
      // A stable pairing only: the same translation most of the time
      if (n >= 2 && n / total >= 0.6) keywords[en] = value;
    }
    langFiles[lang] = { cards: texts, typebox, traits, keywords };
    console.log(`  ${lang}: ${Object.keys(texts).length} cards, ${Object.keys(typebox).length} type lines, ` +
      `${Object.keys(keywords).length} keywords`);
  }

  /* ---------- preconstructed decks ---------- */
  let precons = [];
  const sourceFile = path.join(ROOT, "tools", "precons-source.json");
  if (existsSync(sourceFile)) {
    const source = JSON.parse(await readFile(sourceFile, "utf8"));
    const known = new Set(rows.map((r) => r.print_id));
    const releases = new Map((fabrary?.releases || []).flatMap((rel) =>
      (rel.deckLinks || []).map((d) => [d.url.split("/").pop(), rel])));
    const heroOf = new Map(rows.filter((r) => /(^|;)Hero(;|$)/.test(r.face_1_types || ""))
      .map((r) => [r.print_id, r.face_1_true_name || r.face_1_name]));
    const sameName = new Map();
    for (const deck of source.decks || []) sameName.set(deck.name, (sameName.get(deck.name) || 0) + 1);
    let unknown = 0;
    for (const deck of source.decks || []) {
      const rel = releases.get(deck.id);
      const counts = new Map();
      for (const pid of deck.cards) {
        if (known.has(pid)) counts.set(pid, (counts.get(pid) || 0) + 1);
        else unknown++;
      }
      // A product whose list is not out yet only shows a few cards
      if ([...counts.values()].reduce((n, q) => n + q, 0) < 20) continue;
      // Decks sold under one name (Round the Table) are told apart by their hero
      const hero = sameName.get(deck.name) > 1 && deck.cards.map((pid) => heroOf.get(pid)).find(Boolean);
      precons.push({
        n: hero ? `${deck.name}: ${hero}` : deck.name,
        t: rel?.releaseType || deck.type || "",
        d: (rel?.releaseDate || deck.date || "").slice(0, 10),
        s: (rel?.setIdentifiers || deck.sets || []).map((s) => s.toUpperCase()),
        c: [...counts],
      });
    }
    precons.sort((a, b) => b.d.localeCompare(a.d) || a.n.localeCompare(b.n));
    console.log(`  ${precons.length} preconstructed decks (${unknown} cards of unknown printings left out)`);
  }

  /* ---------- write ---------- */
  if (cards.length < 4000 || cards.reduce((n, c) => n + c.p.length, 0) < 30000) {
    throw new Error("Suspiciously little data: not publishing it");
  }
  await mkdir(OUT, { recursive: true });
  const built = new Date().toISOString().slice(0, 10);
  const write = async (name, data) => {
    const text = JSON.stringify(data);
    await writeFile(path.join(OUT, name), text);
    console.log(`  data/${name}: ${(text.length / 1024).toFixed(0)} kB`);
  };
  await write("cards.json", { v: 1, built, images: IMAGE_BASE, products, cards });
  for (const [lang, data] of Object.entries(langFiles)) await write(`lang-${lang}.json`, { v: 1, built, ...data });
  await write("precons.json", { v: 1, built, decks: precons });

  // The card back, as shown by Card Vault (its file name changes with each
  // release of that site, so it is read from the site's script). Kept as it
  // was when it cannot be fetched.
  try {
    const site = "https://cardvault.fabtcg.com";
    const script = await fetchText(`${site}/index.js`);
    const asset = script.match(/\/assets\/card_back-[A-Za-z0-9_-]+\.png/)?.[0];
    if (!asset) throw new Error("not found in the site's script");
    const resp = await fetch(site + asset);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const bytes = Buffer.from(await resp.arrayBuffer());
    if (bytes.length < 5000) throw new Error("unexpectedly small file");
    await writeFile(path.join(OUT, "card-back.png"), bytes);
    console.log(`  data/card-back.png: ${(bytes.length / 1024).toFixed(0)} kB`);
  } catch (e) {
    console.warn(`  Card back not refreshed: ${e.message}`);
  }

  const prints = cards.reduce((s, c) => s + c.p.length, 0);
  const undated = products.filter((p) => !p.d).length;
  const withArt = cards.reduce((s, c) => s + c.p.filter((p) => p[4]).length, 0);
  console.log(`Done: ${cards.length} cards, ${prints} printings, ${products.length} products ` +
    `(${undated} without a date), ${withArt} printings with an art treatment, ` +
    `${cards.filter((c) => c.k).length} cards calling for tokens.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
