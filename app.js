"use strict";

/* ============================================================
 * FaB Proxy Printer
 * - Load a Flesh and Blood decklist: a deck page or a card list copied
 *   from FaBrary, a preconstructed deck, or a list typed by hand
 * - Show every card in a chosen language, from Legend Story Studios'
 *   own scans
 * - Fallback: English scan + official translated text overlay
 * - Generate an A4 or US Letter PDF, 9 cards per page, 62 x 87 or 63 x 88 mm each
 *
 * The card data is a snapshot built by tools/build-data.mjs (data/*.json):
 * every printing in every language, the cards' current English text and
 * their official translations.
 * ============================================================ */

const DATA_DIR = "data";

// Legend Story Studios' image host: small / normal / large, one file per
// printing. It sends no CORS headers, so thumbnails are plain <img> tags
// (no CORS needed) while the scans drawn on a canvas go through a CORS
// image proxy, tried in order.
const IMAGE_HOST = "https://legendstory-production-s3-public.s3.amazonaws.com/media/cards";
const scanUrl = (id) => `${IMAGE_HOST}/large/${encodeURIComponent(id)}.webp`;
const thumbOf = (id) => `${IMAGE_HOST}/small/${encodeURIComponent(id)}.webp`;
const IMAGE_PROXIES = [
  (u) => `https://wsrv.nl/?url=${encodeURIComponent(u)}&q=95`,
  (u) => `https://images.weserv.nl/?url=${encodeURIComponent(u)}&q=95`,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`,
];

// State: list of {name, qty, section, status, faces: [dataURL], printedName…}
let cards = [];
let emptyDeck = false; // "start empty and add cards one by one" mode
let deckTitle = "";

const $ = (id) => document.getElementById(id);

// Native name of the currently selected CARD language ("Français"…), as
// written in the dropdown — used in the status line while loading its texts.
const cardLangName = () => $("language").selectedOptions[0]?.textContent || $("language").value;

/* ------------------------------------------------------------
 * Small utilities
 * ---------------------------------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fetch with retry + exponential backoff (throttling can surface either as
// HTTP 429 or as a CORS/network failure).
async function fetchRetry(url, opts = undefined, tries = 6) {
  let lastError = null;
  for (let i = 0; i < tries; i++) {
    try {
      const resp = await fetch(url, opts);
      if (resp.status === 429 || resp.status >= 500) {
        lastError = new Error(`HTTP ${resp.status}`);
      } else {
        return resp; // includes 404 etc. — the caller decides
      }
    } catch (e) {
      lastError = e;
    }
    if (i < tries - 1) await sleep(Math.min(30000, 1000 * 2 ** i));
  }
  throw lastError || new Error("Request failed");
}

async function fetchJson(url) {
  const resp = await fetchRetry(url, undefined, 3);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

function setStatus(text, frac = null, isError = false) {
  $("status").classList.remove("hidden");
  const st = $("status-text");
  st.textContent = text;
  st.classList.toggle("error", isError);
  if (frac !== null) {
    $("progress-bar").style.width = `${Math.round(frac * 100)}%`;
  }
}

function hideStatus() {
  $("status").classList.add("hidden");
  $("progress-bar").style.width = "0%";
}

// Run `worker` over `items`, a few at a time; results keep the items' order.
async function pooled(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

/* ------------------------------------------------------------
 * Card database (data/cards.json)
 *
 * A card is one game piece: the three colors of "Flying Kick" are three
 * cards. card = { id, n (name), c (red / yellow / blue), f: faces, k: ids
 * of the tokens and game aids it calls for, prints }, with
 * face = { n, t (type line), x (rules text), y (types, ";"-separated),
 * pi (pitch), co (cost)… } and
 * print = { id, card, lang, set, product, date, kind, rarity, finish, art,
 * img, img2 } (art: letters among E extended, F full, A alternate art,
 * B alternate border, T alternate text).
 * ---------------------------------------------------------- */

let DB = null;
let dbPromise = null;

function loadDb() {
  dbPromise ||= fetchJson(`${DATA_DIR}/cards.json`).then((raw) => { DB = indexDb(raw); return DB; });
  dbPromise.catch(() => { dbPromise = null; }); // retry next time
  return dbPromise;
}

// Names are matched whatever their case, accents or punctuation
// ("Ira, Crimson Haze" = "ira crimson haze")
const nameKey = (name) => String(name).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const typesOf = (card, face = 0) => (card.f[face]?.y || "").split(";").filter(Boolean);
const hasType = (card, type) => typesOf(card).includes(type);
const byPitch = (a, b) => (Number(a.f[0].pi) || 9) - (Number(b.f[0].pi) || 9) || a.id.localeCompare(b.id);

// Promotional series: their printings are never picked by default
const PROMO_SETS = new Set(["FAB", "LGS", "HER", "JDG", "WIN", "GEM", "LSS", "XXX", "LOC", "CON", "OXO"]);

function indexDb(raw) {
  const db = { cards: raw.cards, byId: new Map(), byName: new Map(), prints: new Map(),
    sets: [], extras: [] };
  const setNames = new Map(); // code -> { names, date, count }
  for (const card of raw.cards) {
    db.byId.set(card.id, card);
    card.prints = card.p.map((a) => {
      const prod = raw.products[a[1]];
      return { id: a[0], card, lang: prod.l, set: prod.s, product: prod.n, date: prod.d, kind: prod.t,
        rarity: a[2] || "", finish: a[3] || "", art: a[4] || "", img: a[5] || a[0], img2: a[6] || "" };
    });
    for (const p of card.prints) {
      db.prints.set(p.id.toUpperCase(), p);
      if (!setNames.has(p.set)) setNames.set(p.set, { names: new Map(), date: "", count: 0 });
      const st = setNames.get(p.set);
      const name = p.product.replace(/\s+-\s+(Unlimited|Black Label|Treasure Pack)$/i, "");
      st.names.set(name, (st.names.get(name) || 0) + 1);
      if (p.date && (!st.date || p.date < st.date)) st.date = p.date;
      st.count++;
    }
    const key = nameKey(card.n);
    if (!db.byName.has(key)) db.byName.set(key, []);
    db.byName.get(key).push(card);
  }
  for (const list of db.byName.values()) list.sort(byPitch);

  // What the token "+" tile can add: tokens, game aids (helper cards with no
  // type) and everything some card calls for (ephemeral cards, agents…)
  const extra = new Set();
  for (const card of raw.cards) {
    if (hasType(card, "Token") || !typesOf(card).length) extra.add(card);
    for (const id of card.k || []) if (db.byId.has(id)) extra.add(db.byId.get(id));
  }
  db.extras = [...extra];
  db.extraSet = extra;

  // One entry per set code, named after its product (promotional series
  // gather many products under one code: they keep their common words)
  for (const [code, st] of setNames) {
    const names = [...st.names.keys()];
    let name = names.sort((a, b) => st.names.get(b) - st.names.get(a))[0];
    if (names.length > 2) {
      const words = names.map((n) => n.split(" - ")[0]);
      const top = new Map();
      for (const w of words) top.set(w, (top.get(w) || 0) + 1);
      const [common, n] = [...top].sort((a, b) => b[1] - a[1])[0];
      name = n > names.length / 2 ? common : "Promos";
    }
    db.sets.push({ code, name, released_at: st.date, count: st.count });
  }
  db.sets.sort((a, b) => (b.released_at || "").localeCompare(a.released_at || "") || a.code.localeCompare(b.code));
  db.setByCode = new Map(db.sets.map((st) => [st.code.toLowerCase(), st]));
  return db;
}

/* ------------------------------------------------------------
 * Official translations (data/lang-<code>.json), loaded with the first
 * deck in that language: per card the printed name, type line and rules
 * text of its latest printing in the language, plus the vocabulary found
 * by comparing printings (type lines, keywords).
 * ---------------------------------------------------------- */

const LANG = {}; // lang -> { cards, typebox, traits, keywords, names, typeLeft, typeRight, typeSep }
const langPromises = new Map();

function loadLang(lang) {
  if (lang === "en") return Promise.resolve(null);
  if (!langPromises.has(lang)) {
    const p = Promise.all([loadDb(), fetchJson(`${DATA_DIR}/lang-${lang}.json`)])
      .then(([db, raw]) => { LANG[lang] = indexLang(db, raw); return LANG[lang]; });
    p.catch(() => langPromises.delete(lang));
    langPromises.set(lang, p);
  }
  return langPromises.get(lang);
}

// "Ninja Action - Attack" -> ["Ninja Action", "Attack"] (Japanese prints a
// full-width dash)
const TYPE_DASH = /\s*[－–—]\s*|\s+-\s+/;
const typeParts = (line) => String(line).split(TYPE_DASH);

function indexLang(db, raw) {
  const names = new Map();
  for (const [id, faces] of Object.entries(raw.cards)) {
    const card = db.byId.get(id);
    if (!card || !faces[0]?.[0]) continue;
    const key = nameKey(faces[0][0]);
    if (!names.has(key)) names.set(key, []);
    names.get(key).push(card);
  }
  for (const list of names.values()) list.sort(byPitch);

  // Each side of the dash on its own ("Ninja Action", "Attack"), to compose
  // the type lines no printing gives as a whole
  const votes = [new Map(), new Map()];
  const seps = new Map();
  for (const [en, loc] of Object.entries(raw.typebox)) {
    const a = typeParts(en), b = typeParts(loc);
    const sep = String(loc).match(TYPE_DASH)?.[0];
    if (sep) seps.set(sep, (seps.get(sep) || 0) + 1);
    if (a.length !== b.length) continue;
    a.forEach((part, i) => {
      const map = votes[Math.min(i, 1)];
      if (!map.has(part)) map.set(part, new Map());
      map.get(part).set(b[i], (map.get(part).get(b[i]) || 0) + 1);
    });
  }
  const winners = (map) => new Map([...map].map(([en, v]) => [en, [...v].sort((x, y) => y[1] - x[1])[0][0]]));
  return { ...raw, names, typeLeft: winners(votes[0]), typeRight: winners(votes[1]),
    typeSep: [...seps].sort((x, y) => y[1] - x[1])[0]?.[0] || " - ",
    vocab: typeVocabulary(db, raw) };
}

// The words type lines are made of, each with its official translation, to
// compose the lines no printing in that language gives: the classes and
// talents ("Lightning", "Runeblade"), the types ("Action", "Defense
// Reaction") and the subtypes ("Arms", "(1H)").
// In the lines of one type, the translations all end with that type's name
// (French, German, Japanese: "Ninja Aktion") or all start with it, the
// classes following in reverse order (Italian, Spanish: "Azione Guerriero
// Luce" for "Light Warrior Action"). What is left translates the classes
// and talents, found one word at a time from the lines that have a single
// unknown one. Both orders are tried: the one that rebuilds more of the
// official lines is the language's.
function typeVocabulary(db, raw) {
  const pairs = Object.entries(raw.typebox);
  const joiner = pairs.filter(([, loc]) => loc.includes("・")).length > pairs.length / 2 ? "・" : " ";
  const tokens = (text) => text.split(joiner === "・" ? /[・\s]+/ : /\s+/).filter(Boolean);
  const top = (votes) => votes && [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
  const vote = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Map());
    map.get(key).set(value, (map.get(key).get(value) || 0) + 1);
  };
  const winners = (map) => new Map([...map].map(([word, votes]) => [word, top(votes)]));
  const types = [...new Set(db.cards.flatMap((c) => c.f.map((f) => f.y)).filter(Boolean))]
    .sort((a, b) => b.split(" ").length - a.split(" ").length);
  const typeOf = (left) => types.find((ty) => left === ty || left.endsWith(` ${ty}`));

  const lines = [];
  const rightVotes = new Map();
  for (const [en, loc] of pairs) {
    const [left, ...right] = typeParts(en);
    const [locLeft, ...locRight] = typeParts(loc);
    const type = typeOf(left);
    if (type && locLeft) {
      lines.push({ type, left, locLeft: tokens(locLeft).join(joiner), loc: tokens(locLeft),
        words: left.slice(0, left.length - type.length).trim().split(/\s+/).filter(Boolean) });
    }
    // Subtypes: word for word, when both sides have as many
    right.forEach((part, i) => {
      const a = part.split(/\s+/), b = tokens(locRight[i] || "");
      if (a.length === b.length) a.forEach((word, k) => vote(rightVotes, word, b[k]));
    });
  }

  const build = (typeFirst) => {
    // The type's name is at one end of the line, the classes at the other
    const nameOf = (loc, k) => (typeFirst ? loc.slice(0, k) : loc.slice(-k)).join(joiner);
    const restOf = (loc, k) => (typeFirst ? loc.slice(k) : loc.slice(0, loc.length - k));
    // Each type's name: what most of its lines share at that end (the
    // longest such run of words)
    const typeNames = new Map();
    for (const type of types) {
      const group = lines.filter((l) => l.type === type);
      if (new Set(group.map((l) => l.words.join(" "))).size < 2) continue;
      for (let k = 3; k >= 1; k--) {
        const found = new Map();
        for (const l of group) {
          if (l.loc.length < k + (l.words.length ? 1 : 0)) continue;
          found.set(nameOf(l.loc, k), (found.get(nameOf(l.loc, k)) || 0) + 1);
        }
        const best = [...found].sort((a, b) => b[1] - a[1])[0];
        if (best && best[1] >= 0.6 * group.length) { typeNames.set(type, best[0]); break; }
      }
    }
    // Classes and talents: what is left beside the type's name, peeling
    // the words already known off both ends until one remains
    const wordVotes = new Map();
    const known = (word) => top(wordVotes.get(word));
    for (let pass = 0; pass < 4; pass++) {
      for (const l of lines) {
        const name = typeNames.get(l.type);
        if (!name || !l.words.length) continue;
        const k = tokens(name).length;
        if (nameOf(l.loc, k) !== name) continue;
        let words = typeFirst ? l.words.slice().reverse() : l.words.slice();
        let rest = restOf(l.loc, k);
        while (pass > 0 && words.length > 1) {
          const first = known(words[0]), last = known(words[words.length - 1]);
          const n1 = first ? tokens(first).length : 0, n2 = last ? tokens(last).length : 0;
          if (first && rest.slice(0, n1).join(joiner) === first) {
            words = words.slice(1); rest = rest.slice(n1);
          } else if (last && rest.slice(-n2).join(joiner) === last) {
            words = words.slice(0, -1); rest = rest.slice(0, rest.length - n2);
          } else break;
        }
        if (words.length === 1 && rest.length && (pass === 0) === (l.words.length === 1)) {
          vote(wordVotes, words[0], rest.join(joiner));
        }
      }
    }
    const vocab = { joiner, types, typeFirst, typeNames, words: winners(wordVotes), subtypes: winners(rightVotes) };
    vocab.score = lines.filter((l) => composeTypeLeft(vocab, l.left) === l.locLeft).length;
    // Languages whose lines are too irregular to rebuild this way (Italian
    // and Spanish agree the words with each other) leave it to the translator
    vocab.reliable = vocab.score >= 0.85 * lines.length;
    return vocab;
  };
  const typeLast = build(false), typeFirst = build(true);
  return typeFirst.score > typeLast.score ? typeFirst : typeLast;
}

// The part of a type line before its dash ("Lightning Runeblade Action"),
// composed from the vocabulary `v`; null when a word of it is unknown.
function composeTypeLeft(v, part) {
  const type = v.types.find((ty) => part === ty || part.endsWith(` ${ty}`));
  if (!type || !v.typeNames.has(type)) return null;
  const words = part.slice(0, part.length - type.length).trim().split(/\s+/).filter(Boolean)
    .map((word) => (word === "/" ? "/" : v.words.get(word)));
  if (!words.every(Boolean)) return null;
  const line = v.typeFirst ? [v.typeNames.get(type), ...words.reverse()] : [...words, v.typeNames.get(type)];
  // Two classes sharing a card: "Assassin / Ninja"
  return line.join(v.joiner).replace(/・\/・/g, "/");
}

// Official [{ name, type, text }] of a card's faces in `lang`, or null
function officialTexts(card, lang) {
  const faces = LANG[lang]?.cards[card.id];
  if (!faces) return null;
  return faces.map(([name, type, text]) => ({ name: name || null, type: type || null,
    text: text ? fromMarkup(text) : null }));
}

// Rules texts mark paragraphs with "{br}": the overlay (and the edit box)
// work on plain line breaks
const fromMarkup = (text) => String(text).replace(/\s*\{br\}\s*/gi, "\n").trim();

/* ------------------------------------------------------------
 * Card names: colors, labels, lookups
 * ---------------------------------------------------------- */

const COLOR_NAMES = {
  en: { red: "red", yellow: "yellow", blue: "blue" },
  fr: { red: "rouge", yellow: "jaune", blue: "bleu" },
  de: { red: "rot", yellow: "gelb", blue: "blau" },
  it: { red: "rosso", yellow: "giallo", blue: "blu" },
  es: { red: "rojo", yellow: "amarillo", blue: "azul" },
  ja: { red: "赤", yellow: "黄", blue: "青" },
};
// Every way a color is written in a decklist: its name in any language, its
// initial, or its pitch value
const COLOR_WORDS = new Map([["r", "red"], ["y", "yellow"], ["b", "blue"],
  ["1", "red"], ["2", "yellow"], ["3", "blue"], ["rouge", "red"], ["bleue", "blue"]]);
for (const words of Object.values(COLOR_NAMES)) {
  for (const [color, word] of Object.entries(words)) COLOR_WORDS.set(word, color);
}
const colorOf = (word) => COLOR_WORDS.get(String(word).trim().toLowerCase()) || null;

const colorSuffix = (card, lang) => card.c ? ` (${COLOR_NAMES[lang]?.[card.c] || card.c})` : "";
// "Flying Kick (red)"
const englishLabel = (card) => card.n + colorSuffix(card, "en");
// "Coup de pied volant (rouge)", or the English label when the card was
// never printed in that language
function localLabel(card, lang) {
  const name = LANG[lang]?.cards[card.id]?.[0]?.[0];
  return name ? name + colorSuffix(card, lang) : englishLabel(card);
}

// "Flying Kick (red) [CRU063]" -> { name, color, print }
function splitCardName(raw) {
  let name = String(raw).trim();
  let print = null, color = null;
  const pm = name.match(/\s*[[{]\s*([A-Za-z0-9_-]{4,})\s*[\]}]\s*$/);
  if (pm) { print = pm[1]; name = name.slice(0, pm.index).trim(); }
  const cm = name.match(/\s*[(（]\s*([^()（）]+?)\s*[)）]\s*$/);
  if (cm && colorOf(cm[1])) { color = colorOf(cm[1]); name = name.slice(0, cm.index).trim(); }
  return { name, color, print };
}

// The card called `name` (in English, or in the card language), in that
// color when the name comes in several. Without a color, the first one
// (red) is taken.
function findCard(name, color, lang) {
  const key = nameKey(name);
  let list = DB.byName.get(key) || LANG[lang]?.names.get(key);
  if (!list) {
    for (const data of Object.values(LANG)) {
      list = data.names.get(key);
      if (list) break;
    }
  }
  if (!list) {
    // "Flying Kick red", "Flying Kick - Red"
    const m = String(name).match(/^(.*\S)\s+(\S+)$/);
    if (!color && m && colorOf(m[2])) return findCard(m[1].replace(/[\s,–-]+$/, ""), colorOf(m[2]), lang);
    return null;
  }
  return (color && list.find((c) => c.c === color)) || list[0];
}

const LANG_PREFIX = /^(?:FR|DE|IT|ES|JA|JP)_/i;
// A printing's id without its language: "FR_ASR009" -> "ASR009"
const baseId = (id) => id.replace(LANG_PREFIX, "");

// The printing with that id; a foiling or variant suffix we do not know
// ("-RF", "_V2") falls back to the plain printing.
function findPrint(id) {
  let key = String(id).trim().toUpperCase();
  for (;;) {
    const hit = DB.prints.get(key);
    if (hit) return hit;
    const shorter = key.replace(/[-_][A-Z0-9]+$/, "");
    if (shorter === key || !shorter) return null;
    key = shorter;
  }
}

/* ------------------------------------------------------------
 * Decklist loading (pasted text / proxy link / precon)
 * Returns { title, entries: [{name, qty, section, color, print, printId}] }
 * ---------------------------------------------------------- */

// FaBrary's "Print on Flesh Proxy" link (…?id=1HP089,ASR009,ASR009,…) lists
// one printing id per copy; a bare list of ids works too. Those are
// printings FaBrary picks for the proxy site, not the ones its deck page
// shows (see fabraryPageList for those).
function parsePrintIds(text) {
  const s = text.trim();
  let list = null;
  const m = s.match(/[?&]ids?=([^&#\s]+)/i);
  if (m && !/\s/.test(s)) {
    try { list = decodeURIComponent(m[1]); } catch { list = m[1]; }
  } else if (/^[A-Za-z0-9_-]{4,}(\s*[,;]\s*[A-Za-z0-9_-]{4,})+$/.test(s)) {
    list = s;
  }
  if (!list) return null;
  const counts = new Map();
  for (const id of list.split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const entries = [...counts].map(([id, qty]) => ({ name: id, printId: id, qty, section: "mainboard" }));
  return { title: t("deck.fabrary"), entries, sortByType: true, hasPrints: true };
}

// A FaBrary deck page copied whole (select all, copy), as the clipboard
// gives it in HTML: the only place where FaBrary tells which printing of
// each card the deck uses. Each copy is an image named after its printing
// (…/cards/ASR007.webp, the card's name as alternative text), under the
// heading of its group ("Arena (5)", "Deck (60 / 60)", "Inventory (3)").
// Returns the deck as a list this page reads ("3x Bittering Thorns
// [ASR007]"), or null when the HTML holds no such image.
const FABRARY_CARD_IMAGE = /content\.fabrary\.net\/cards\/([A-Za-z0-9_-]{4,})\.[a-z]+/i;
function fabraryPageList(html) {
  if (!FABRARY_CARD_IMAGE.test(html)) return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const groups = [];
  let title = "";
  for (const el of doc.querySelectorAll("h1, h2, h3, h4, h5, h6, img")) {
    if (el.tagName !== "IMG") {
      const text = el.textContent.replace(/\s+/g, " ").trim();
      const counted = text.match(/^(.*\S)\s*[(（]\s*\d+(\s*\/\s*\d+)?\s*[)）]$/);
      if (counted) groups.push({ head: counted[1], outOf: !!counted[2], cards: new Map() });
      else if (!groups.length && text) title = text; // the deck's name comes last
      continue;
    }
    const m = (el.getAttribute("src") || "").match(FABRARY_CARD_IMAGE);
    if (!m) continue;
    if (!groups.length) groups.push({ head: "", cards: new Map() });
    const cards = groups[groups.length - 1].cards;
    const item = cards.get(m[1]) || { qty: 0, name: (el.getAttribute("alt") || "").replace(/\s+/g, " ").trim() };
    item.qty++;
    cards.set(m[1], item);
  }
  const lines = [];
  if (title) lines.push(`Name: ${title}`);
  // The page lists the arena cards, the deck ("Deck (60 / 60)", the only
  // count out of a total), then the inventory, the extras and the maybe
  // board, under headings in the language of FaBrary's interface.
  let deckSeen = false;
  for (const g of groups) {
    let head;
    if (/^(invent|side)/i.test(g.head)) head = "Sideboard";
    else if (/^(extra|token|jeton)/i.test(g.head)) head = "Extras";
    else if (/^(maybe|peut|consider)/i.test(g.head)) head = "Maybeboard";
    else if (/^(arena|arène)/i.test(g.head)) head = "Arena cards";
    else if (g.outOf || /^(deck|main)/i.test(g.head) || !g.head) head = "Deck cards";
    else head = deckSeen ? "Maybeboard" : "Arena cards";
    if (head === "Deck cards") deckSeen = true;
    if (!g.cards.size) continue;
    lines.push("", head);
    for (const [id, { qty, name }] of g.cards) lines.push(`${qty}x ${name ? `${name} ` : ""}[${id}]`);
  }
  return lines.join("\n").trim();
}

// FaBrary's "Copy card list" ("Name: …", "Hero: …", "Arena cards",
// "Deck cards", lines such as "3x Flying Kick (red)"), or any list typed the
// same way.
function parseDeckText(text) {
  const link = parsePrintIds(text);
  if (link) return link;

  const entries = [];
  let title = "";
  let section = "mainboard";
  let sawMain = false;
  let rich = false; // a deck page's export: shown grouped by type
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (sawMain) section = "sideboard";
      continue;
    }
    if (/^(\/\/|#)/.test(line)) continue; // comments
    let m = line.match(/^(?:deck\s*)?name\s*:\s*(.+)$/i);
    if (m) { title = m[1].trim(); continue; }
    m = line.match(/^hero\s*:\s*(.+)$/i);
    if (m) {
      entries.push({ ...splitCardName(m[1]), qty: 1, section: "mainboard" });
      rich = true;
      continue;
    }
    if (/^(format|class|talents?|notes?|description)\s*:/i.test(line)) continue;
    const explicitSB = /^SB:/i.test(line);
    m = line.match(/^(?:SB:\s*)?\(?(\d+)\)?\s*x?\s+(.+)$/i);
    if (m) {
      const card = splitCardName(m[2]);
      if (card.print) rich = true;
      entries.push({ ...card, qty: parseInt(m[1], 10), section: explicitSB ? "sideboard" : section });
      if (section === "mainboard" && !explicitSB) sawMain = true;
      continue;
    }
    // FaBrary's "inventory" holds the cards registered beside the deck
    if (/^(sideboard|side|sb|inventory)\b/i.test(line)) { section = "sideboard"; continue; }
    if (/^(maybe|maybeboard|considering)\b/i.test(line)) { section = "maybeboard"; continue; }
    if (/^(deck|main|mainboard|maindeck|arena|equipment|weapons?|extras?|tokens?)\b[^:]*:?$/i.test(line)) {
      if (/^(arena|deck) cards/i.test(line)) rich = true;
      section = "mainboard";
    }
  }
  return { title: title || t("deck.pasted"), entries, sortByType: rich,
    hasPrints: entries.some((e) => e.print) };
}

// Preconstructed decks (data/precons.json): the products FaBrary lists with
// their decklist, each card with the printing found in the box.
let preconListPromise = null;
function preconDecks() {
  preconListPromise ||= fetchJson(`${DATA_DIR}/precons.json`)
    .then((json) => (json.decks || []).map((d) => ({ ...d, key: `${d.n}|${d.d}` }))
      .sort((a, b) => (b.d || "").localeCompare(a.d || "") || a.n.localeCompare(b.n)));
  preconListPromise.catch(() => { preconListPromise = null; }); // retry next time
  return preconListPromise;
}

async function loadPrecon(key) {
  const deck = (await preconDecks()).find((d) => d.key === key);
  if (!deck) throw new Error(t("err.precon"));
  const entries = deck.c.map(([id, qty]) => ({ name: id, printId: id, qty, section: "mainboard" }));
  return { title: deck.n, entries, sortByType: true, hasPrints: true, sets: deck.s || [] };
}

// Identity of what is currently typed in: the deck behind it is read once
// and shared between the board-filter preview and "Load Cards".
const deckSourceKey = () => {
  const { pasted, precon } = deckInputs();
  return `${deckSource}\u0000${pasted}\u0000${precon}`;
};

let deckCache = null; // { key, promise }

// Returns the deck behind the active source tab, or null when its input is
// empty. Repeated calls for the same inputs share a single read; a failed
// one is not remembered.
function loadDecklist() {
  const key = deckSourceKey();
  if (!deckCache || deckCache.key !== key) {
    deckCache = { key, promise: fetchDecklist() };
    deckCache.promise.catch(() => {
      if (deckCache?.key === key) deckCache = null;
    });
  }
  return deckCache.promise;
}

async function fetchDecklist() {
  const { pasted, precon } = deckInputs();
  if (deckSource === "precon") {
    if (!precon) throw new Error(t("err.precon"));
    return loadPrecon(precon);
  }
  if (pasted) {
    const parsed = parseDeckText(pasted);
    if (parsed.entries.length === 0) throw new Error(t("err.parse"));
    return parsed;
  }
  return null;
}

/* ------------------------------------------------------------
 * Translation fallback chain (for cards with no scan in the language):
 * official printed texts -> vocabulary found in the printings (type
 * lines, keywords) -> machine translation (flagged "MT")
 * ---------------------------------------------------------- */

/* Machine-translation providers (all free and CORS-enabled). The one chosen
 * in the "Translator" dropdown is tried first; the others act as fallback. */

const GOOGLE_LANG = { fr: "fr", de: "de", it: "it", es: "es", ja: "ja" };
const BING_LANG = { fr: "fr", de: "de", it: "it", es: "es", ja: "ja" };
const MYMEMORY_LANG = { fr: "fr", de: "de", it: "it", es: "es", ja: "ja" };

async function googleTranslateImpl(text, lang) {
  const url = "https://translate.googleapis.com/translate_a/single" +
    `?client=gtx&sl=en&tl=${GOOGLE_LANG[lang]}&dt=t&q=${encodeURIComponent(text)}`;
  const resp = await fetchRetry(url, undefined, 3);
  if (!resp.ok) throw new Error(`Google Translate error (HTTP ${resp.status})`);
  const data = await resp.json();
  return (data[0] || []).map((seg) => seg[0]).join("");
}

// Microsoft Translator, via the token endpoint used by the Edge browser
let bingToken = null;
let bingTokenTime = 0;
async function bingTranslateImpl(text, lang) {
  if (!bingToken || Date.now() - bingTokenTime > 8 * 60 * 1000) {
    const auth = await fetchRetry("https://edge.microsoft.com/translate/auth", undefined, 2);
    if (!auth.ok) throw new Error("Microsoft Translator auth failed");
    bingToken = await auth.text();
    bingTokenTime = Date.now();
  }
  const url = "https://api-edge.cognitive.microsofttranslator.com/translate" +
    `?api-version=3.0&from=en&to=${BING_LANG[lang]}`;
  const resp = await fetchRetry(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${bingToken}` },
    body: JSON.stringify([{ Text: text }]),
  }, 2);
  if (!resp.ok) throw new Error(`Microsoft Translator error (HTTP ${resp.status})`);
  const data = await resp.json();
  const out = data?.[0]?.translations?.[0]?.text;
  if (!out) throw new Error("Microsoft Translator: empty result");
  return out;
}

function decodeHtmlEntities(s) {
  const el = document.createElement("textarea");
  el.innerHTML = s;
  return el.value;
}

async function myMemoryTranslateImpl(text, lang) {
  // MyMemory rejects long queries: translate in <=450-char line groups
  const chunks = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (current && (current.length + line.length + 1) > 450) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);

  const out = [];
  for (const chunk of chunks) {
    const url = "https://api.mymemory.translated.net/get" +
      `?q=${encodeURIComponent(chunk)}&langpair=en|${MYMEMORY_LANG[lang]}`;
    const resp = await fetchRetry(url, undefined, 2);
    if (!resp.ok) throw new Error(`MyMemory error (HTTP ${resp.status})`);
    const data = await resp.json();
    const t = data.responseData?.translatedText;
    if (!t || data.responseStatus !== 200) throw new Error("MyMemory: no translation");
    out.push(decodeHtmlEntities(t));
    await sleep(150);
  }
  return out.join("\n");
}

// LLM-based translator (Pollinations, free and CORS-open): unlike generic
// MT engines it can be contextualized, so the prompt gives it the official
// vocabulary of the target language (the keywords found in the printings)
// and the official translation of the most similar card texts.
const LANG_NAME = { fr: "French", de: "German", it: "Italian", es: "Spanish", ja: "Japanese" };

const termKey = (term) => term.toLowerCase().replace(/\d+/g, "#");

function glossaryOf(lang) {
  const pairs = Object.entries(LANG[lang]?.keywords || {}).map(([en, loc]) => `${en} = ${loc}`);
  return pairs.length
    ? `Official ${LANG_NAME[lang]} keywords (use these exact terms; # stands for a number): ${pairs.join(", ")}.`
    : "";
}

// Official translations of the card texts closest to `text` (most words in
// common), as examples for the AI translator
const exampleIndex = {}; // lang -> [{ words, en, loc }]
const wordSet = (text) => new Set(text.toLowerCase().replace(/\{[^}]*\}|[*_]/g, " ").match(/[a-z]{3,}/g) || []);

function similarExamples(text, lang, n = 4) {
  const data = LANG[lang];
  if (!data || !DB) return [];
  if (!exampleIndex[lang]) {
    const seen = new Map();
    for (const [id, faces] of Object.entries(data.cards)) {
      const card = DB.byId.get(id);
      if (!card) continue;
      faces.forEach((f, i) => {
        const en = card.f[i]?.x;
        if (en && f[2] && !seen.has(en)) seen.set(en, f[2]);
      });
    }
    exampleIndex[lang] = [...seen].map(([en, loc]) =>
      ({ words: wordSet(en), en: fromMarkup(en), loc: fromMarkup(loc) }));
  }
  const words = wordSet(text);
  if (!words.size) return [];
  const scored = [];
  for (const ex of exampleIndex[lang]) {
    if (!ex.words.size || ex.en.length > 600) continue;
    let common = 0;
    for (const w of words) if (ex.words.has(w)) common++;
    if (common >= 2) scored.push([common / Math.sqrt(words.size * ex.words.size), ex]);
  }
  return scored.sort((a, b) => b[0] - a[0]).slice(0, n).map((s) => s[1]);
}

async function aiTranslateImpl(text, lang, opts = {}) {
  const name = LANG_NAME[lang];
  let system;
  if (opts.isName) {
    system = "You are an expert translator of the Flesh and Blood trading card game. The user gives " +
      `you the NAME (title) of a single card. Translate ONLY that name into ${name}, in the style of ` +
      `the official localized ${name} card names. It is a short title, NOT rules text: never output ` +
      "an ability, reminder text or explanation — only the translated name, on one line, with nothing added.";
  } else if (opts.isType) {
    system = "You are an expert translator of the Flesh and Blood trading card game. The user gives " +
      `you the TYPE LINE of a single card (class, card type, then subtypes after a dash). Translate ` +
      `ONLY that line into ${name}, with the words printed on official ${name} cards, on one line, ` +
      "with nothing added.";
  } else {
    const examples = similarExamples(text, lang)
      .map((ex) => `English:\n${ex.en}\n${name}:\n${ex.loc}`).join("\n\n");
    system = "You are an expert translator of the Flesh and Blood trading card game. Translate the " +
      `English card text given by the user into ${name}, using EXACTLY the official game terminology ` +
      `printed on localized ${name} Flesh and Blood cards. ${glossaryOf(lang)} ` +
      (examples ? `Official translations of similar cards, to imitate:\n\n${examples}\n\n` : "") +
      "Preserve line breaks, the **bold** and _italic_ markers and the symbols in braces like {r}, " +
      '{p}, {d} exactly. ALL-CAPS tokens like "CARDNAME" are placeholders for names: keep them ' +
      "EXACTLY as-is in your output, never drop or replace them. Output ONLY the translation, nothing else.";
  }
  const resp = await fetchRetry("https://text.pollinations.ai/openai", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "openai",
      messages: [
        { role: "system", content: system },
        { role: "user", content: text },
      ],
    }),
  }, 2);
  if (!resp.ok) throw new Error(`AI translator error (HTTP ${resp.status})`);
  const data = await resp.json();
  let out = data?.choices?.[0]?.message?.content?.trim();
  if (!out) throw new Error("AI translator: empty result");
  out = out.replace(/^["«\s]+|["»\s]+$/g, "");
  if (opts.isName || opts.isType) {
    // A name must stay a short single line — reject the model spilling into
    // rules text.
    if (out.includes("\n") || out.length > text.length * 2 + 20) {
      throw new Error("AI translator: name looks like rules text");
    }
  } else if (out.length > text.length * 4 + 200) {
    throw new Error("AI translator: implausible output"); // guard against chatting
  }
  return out;
}

// `rich` providers are given the text with its markup (**bold**, _italic_);
// the others get plain text, and the keywords are set in bold again after.
const MT_PROVIDERS = {
  ai: { label: "AI (FaB-aware)", fn: aiTranslateImpl, rich: true },
  google: { label: "Google Translate", fn: googleTranslateImpl },
  bing: { label: "Microsoft Translator", fn: bingTranslateImpl },
  mymemory: { label: "MyMemory", fn: myMemoryTranslateImpl },
};

const stripMarkup = (text) => text.replace(/\*\*/g, "").replace(/_([^_\n]+)_/g, "$1");

// Card-type words double as ability labels ("**Action** -- …"): those are
// only bold at the start of a paragraph, the true keywords everywhere.
const LABEL_TERMS = /^(?:once per turn )?(?:action|attack|instant|attack reaction|defense reaction|block|resource|effect)$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function reboldKeywords(text, lang) {
  const kw = LANG[lang]?.keywords;
  if (!kw) return text;
  const pattern = (terms) => terms.sort((a, b) => b.length - a.length)
    .map((term) => escapeRe(term).replace(/#/g, "(?:\\d+|X)")).join("|");
  const labels = [], words = [];
  for (const [en, loc] of Object.entries(kw)) (LABEL_TERMS.test(en) ? labels : words).push(loc);
  let out = text;
  if (words.length) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}*])(${pattern(words)})(?![\\p{L}\\p{N}*])`, "giu"), "**$1**");
  }
  if (labels.length) {
    out = out.replace(new RegExp(`^(${pattern(labels)})(?=\\s*(?:--|[—–:：]))`, "gimu"), "**$1**");
  }
  return out;
}

// Machine-translate with the provider chosen in the "Translator" dropdown,
// falling back to the other providers if it fails. One request at a time:
// cards are built several at once, and the free providers throttle bursts.
let mtQueue = Promise.resolve();
function machineTranslate(text, lang, opts = {}) {
  const run = () => machineTranslateNow(text, lang, opts);
  const result = mtQueue.then(run, run);
  mtQueue = result.catch(() => {});
  return result;
}

async function machineTranslateNow(text, lang, opts) {
  const selected = $("translator").value || "google";
  const order = [selected, ...Object.keys(MT_PROVIDERS).filter((k) => k !== selected)];
  const plain = opts.isName || opts.isType;
  let lastError = null;
  for (const key of order) {
    const provider = MT_PROVIDERS[key];
    try {
      let out = await provider.fn(provider.rich || plain ? text : stripMarkup(text), lang, opts);
      // Some providers emit the two characters "\n" instead of a newline
      out = out.replace(/\\n/g, "\n");
      return provider.rich || plain ? out : reboldKeywords(out, lang);
    } catch (e) {
      console.warn(`${provider.label} failed:`, e);
      lastError = e;
    }
  }
  throw lastError || new Error("All translators failed");
}

// A type line from the vocabulary of the printings: the whole line when some
// card is printed with it, else each side of the dash on its own
// ("Ninja Action" + "Attack").
function translateTypeLine(line, lang) {
  const data = LANG[lang];
  if (!data) return null;
  if (data.typebox[line]) return data.typebox[line];
  const v = data.vocab;
  // Each side of the dash as printed elsewhere, else composed word by word
  const compose = (part, i) => {
    if (!v.reliable) return null;
    if (i === 0) return composeTypeLeft(v, part);
    const words = part.split(/\s+/).map((word) => v.subtypes.get(word));
    return words.every(Boolean) ? words.join(v.joiner) : null;
  };
  const parts = typeParts(line)
    .map((part, i) => (i === 0 ? data.typeLeft : data.typeRight).get(part) || compose(part, i));
  return parts.every(Boolean) ? parts.join(data.typeSep) : null;
}

// Text boxes made only of keywords ("**Go again**", "**Blade Break**" then
// "**Arcane Barrier 1**") get the official printed wording, never machine
// translation.
function translateKeywordText(text, lang) {
  const kw = LANG[lang]?.keywords;
  if (!kw) return null;
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^\*\*([^*]+)\*\*$/);
    const loc = m && kw[termKey(m[1].trim())];
    if (!loc) return null;
    const numbers = m[1].match(/\d+/g) || [];
    out.push(`**${loc.replace(/#/g, () => numbers.shift() ?? "")}**`);
  }
  return out.join("\n");
}

// Build per-face {name, type, text} in the target language.
// With `dryRun`, machine translation is skipped (the English text is kept)
// but still reported in `usedMT`: it tells cheaply whether the overlay
// would get a T or an MT badge, for the pickers.
async function resolveTranslations(card, lang, { dryRun = false } = {}) {
  const mt = dryRun ? async (text) => text : machineTranslate;
  const official = officialTexts(card, lang) || [];
  const texts = [];
  let usedMT = false;

  for (let i = 0; i < card.f.length; i++) {
    const face = card.f[i];
    const tr = {
      name: official[i]?.name || null,
      type: official[i]?.type || null,
      text: official[i]?.text || null,
    };
    try {
      if (!tr.name) {
        tr.name = await mt(face.n, lang, { isName: true });
        usedMT = true;
      }
      if (!tr.type && face.t) {
        tr.type = translateTypeLine(face.t, lang);
        if (!tr.type) {
          tr.type = await mt(face.t, lang, { isType: true });
          usedMT = true;
        }
      }
      const engText = fromMarkup(face.x || "");
      if (!tr.text && engText) {
        // Keyword-only text ("Go again") → official wording
        tr.text = translateKeywordText(engText, lang);
      }
      if (!tr.text && engText) {
        // Cards referring to themselves: shield the name behind a token
        // that survives translation, then re-inject the translated name
        // (already resolved above).
        let src = engText;
        let substituted = false;
        if (tr.name && tr.name !== face.n) {
          const short = face.n.split(",")[0].trim();
          if (src.includes(face.n) || (short !== face.n && short.length > 3 && src.includes(short))) {
            src = src.split(face.n).join("CARDNAME");
            if (short !== face.n && short.length > 3) src = src.split(short).join("CARDNAME");
            substituted = true;
          }
        }
        tr.text = await mt(src, lang);
        if (substituted) tr.text = tr.text.replace(/cardname/gi, tr.name);
        usedMT = true;
      }
    } catch (e) {
      console.error(`Machine translation failed for ${face.n}:`, e);
    }
    texts.push(tr);
  }
  return { texts, usedMT };
}

/* ------------------------------------------------------------
 * Image processing (canvas + translated-text overlay)
 * ---------------------------------------------------------- */

// A scan as a bitmap, through the image proxies. A proxy answering 404 means
// the host has no such image: the others are not asked.
async function loadImage(url) {
  let lastError = null;
  for (const wrap of IMAGE_PROXIES) {
    try {
      const resp = await fetchRetry(wrap(url), undefined, 2);
      if (resp.status === 404) throw Object.assign(new Error("Image not found"), { missing: true });
      if (!resp.ok) throw new Error(`Image fetch failed (HTTP ${resp.status})`);
      const blob = await resp.blob();
      return await createImageBitmap(blob);
    } catch (e) {
      lastError = e;
      if (e.missing) break;
    }
  }
  throw lastError || new Error("Image fetch failed");
}

/* ------------------------------------------------------------
 * Low-resolution scans: a few old printings only have a small scan.
 * They print blurry, so they are upscaled and sharpened — the HD badge
 * on the card lets the user switch back to the original scan.
 * ---------------------------------------------------------- */
const LOW_RES_WIDTH = 500; // regular scans are 546 px wide

// One pass of a separable 3x3 (1-2-1) Gaussian blur; returns a new buffer.
function blur121(src, W, H) {
  const tmp = new Uint8ClampedArray(src.length);
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < H; y++) {
    const row = y * W * 4;
    for (let x = 0; x < W; x++) {
      const i = row + x * 4;
      const l = row + Math.max(0, x - 1) * 4;
      const r = row + Math.min(W - 1, x + 1) * 4;
      tmp[i] = (src[l] + 2 * src[i] + src[r]) / 4;
      tmp[i + 1] = (src[l + 1] + 2 * src[i + 1] + src[r + 1]) / 4;
      tmp[i + 2] = (src[l + 2] + 2 * src[i + 2] + src[r + 2]) / 4;
    }
  }
  for (let y = 0; y < H; y++) {
    const row = y * W * 4;
    const up = Math.max(0, y - 1) * W * 4;
    const dn = Math.min(H - 1, y + 1) * W * 4;
    for (let x = 0; x < W; x++) {
      const i = row + x * 4, u = up + x * 4, d = dn + x * 4;
      out[i] = (tmp[u] + 2 * tmp[i] + tmp[d]) / 4;
      out[i + 1] = (tmp[u + 1] + 2 * tmp[i + 1] + tmp[d + 1]) / 4;
      out[i + 2] = (tmp[u + 2] + 2 * tmp[i + 2] + tmp[d + 2]) / 4;
    }
  }
  return out;
}

// Unsharp mask, in place: `passes` blur passes widen the mask radius,
// `amount` scales how hard edges are pushed apart.
function unsharp(imgData, W, H, passes, amount) {
  const data = imgData.data;
  let blurred = data;
  for (let p = 0; p < passes; p++) blurred = blur121(blurred, W, H);
  for (let i = 0; i < data.length; i += 4) {
    data[i] += amount * (data[i] - blurred[i]);
    data[i + 1] += amount * (data[i + 1] - blurred[i + 1]);
    data[i + 2] += amount * (data[i + 2] - blurred[i + 2]);
  }
}

// Multi-stage enhancement of a low-resolution scan, aimed above all at
// making the small rules text legible:
//  1. At the scan's NATIVE resolution (where the blur actually lives),
//     sharpen twice — a fine 1px-radius pass to crisp glyph edges and a
//     wider pass to lift local contrast between ink and background.
//  2. Upscale 3x with smooth interpolation (capped near a highres "large"
//     scan tripled), giving the text enough pixels to stay sharp at 87 mm.
//  3. A final fine + wide unsharp pair to re-crisp the interpolated edges.
function enhanceBitmap(bitmap) {
  const w0 = bitmap.width, h0 = bitmap.height;
  const c0 = document.createElement("canvas");
  c0.width = w0; c0.height = h0;
  const ctx0 = c0.getContext("2d");
  ctx0.drawImage(bitmap, 0, 0);
  const img0 = ctx0.getImageData(0, 0, w0, h0);
  unsharp(img0, w0, h0, 1, 1.1); // fine: glyph edges
  unsharp(img0, w0, h0, 3, 0.9); // wide: ink/background contrast
  ctx0.putImageData(img0, 0, 0);

  const scale = Math.max(1, Math.min(3, 2016 / w0));
  const W = Math.round(w0 * scale);
  const H = Math.round(h0 * scale);
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(c0, 0, 0, W, H);

  const img = ctx.getImageData(0, 0, W, H);
  unsharp(img, W, H, 2, 0.8); // fine, at the upscaled resolution
  unsharp(img, W, H, 5, 0.5); // wide, to keep strokes solid
  ctx.putImageData(img, 0, 0);
  return canvas;
}

// A face image of the selected print, enhanced when only a low-resolution
// scan exists — unless the user clicked the HD badge to keep the original.
async function loadFaceImage(entry, id, first = true) {
  const bitmap = await loadImage(scanUrl(id));
  if (first) entry.lowResScan = Math.min(bitmap.width, bitmap.height) < LOW_RES_WIDTH;
  if (!entry.lowResScan || entry.useOriginalImage) return bitmap;
  const enhanced = enhanceBitmap(bitmap);
  bitmap.close?.();
  return enhanced;
}

/* ------------------------------------------------------------
 * Game symbols: "{r}" resource, "{p}" power, "{d}" defense, "{h}" life,
 * "{i}" intellect, "{c}" chi, "{t}" tap… are drawn as small icons, like
 * the ones printed in the rules text.
 * ---------------------------------------------------------- */

const SYMBOL_DISCS = {
  r: ["#cf2a2a", "#7a1212"], // resource point
  p: ["#f0c22e", "#6b5208"], // power
  d: ["#a9b4c0", "#3f4852"], // defense
  h: ["#63b04a", "#27521c"], // life
  g: ["#63b04a", "#27521c"], // life (gained / lost)
  i: ["#4f8fd6", "#1d3f6b"], // intellect
  c: ["#39b7c4", "#14555c"], // chi
  x: ["#cf2a2a", "#7a1212"], // X resources
};
const symbolKnown = (code) => {
  const c = String(code).toLowerCase();
  return c in SYMBOL_DISCS || /^(\d+|t|u|\^|v)$/.test(c);
};

// Draw symbol `code` in the square of side `size` at (x, y); `ink` is the
// text color (used by the tap / untap arrows).
function drawSymbol(ctx, code, x, y, size, ink) {
  const c = String(code).toLowerCase();
  const r = size / 2;
  ctx.save();
  ctx.translate(x + r, y + r);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (c === "t" || c === "u") {
    // Tap / untap: a bent arrow, clockwise or counter-clockwise
    if (c === "u") ctx.scale(-1, 1);
    ctx.strokeStyle = ink;
    ctx.fillStyle = ink;
    ctx.lineWidth = size * 0.13;
    ctx.beginPath();
    ctx.arc(0, 0.05 * size, 0.3 * size, Math.PI * 0.95, Math.PI * 1.95);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0.47 * size, 0.02 * size);
    ctx.lineTo(0.14 * size, 0.0 * size);
    ctx.lineTo(0.33 * size, 0.3 * size);
    ctx.closePath();
    ctx.fill();
  } else if (c === "^" || c === "v") {
    if (c === "v") ctx.scale(1, -1);
    ctx.fillStyle = ink;
    ctx.beginPath();
    ctx.moveTo(0, -0.36 * size);
    ctx.lineTo(0.36 * size, 0.3 * size);
    ctx.lineTo(-0.36 * size, 0.3 * size);
    ctx.closePath();
    ctx.fill();
  } else {
    const [fill, dark] = SYMBOL_DISCS[c] || SYMBOL_DISCS.r;
    ctx.fillStyle = dark;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.96, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = dark;
    ctx.fillStyle = dark;
    ctx.lineWidth = size * 0.09;
    if (c === "p") {
      // a blade across the disc
      ctx.beginPath();
      ctx.moveTo(-0.2 * size, 0.2 * size);
      ctx.lineTo(0.2 * size, -0.2 * size);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-0.2 * size, 0.02 * size);
      ctx.lineTo(-0.02 * size, 0.2 * size);
      ctx.stroke();
    } else if (c === "d") {
      // a shield
      ctx.beginPath();
      ctx.moveTo(-0.17 * size, -0.2 * size);
      ctx.lineTo(0.17 * size, -0.2 * size);
      ctx.lineTo(0.17 * size, 0.02 * size);
      ctx.quadraticCurveTo(0.15 * size, 0.2 * size, 0, 0.26 * size);
      ctx.quadraticCurveTo(-0.15 * size, 0.2 * size, -0.17 * size, 0.02 * size);
      ctx.closePath();
      ctx.lineWidth = size * 0.07;
      ctx.stroke();
    } else if (c === "x" || /^\d+$/.test(c)) {
      ctx.fillStyle = "#fff";
      ctx.font = `bold ${size * 0.62}px Georgia, serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(c.toUpperCase(), 0, size * 0.04);
    } else {
      // a swirl (resource, life, chi, intellect)
      ctx.lineWidth = size * 0.085;
      ctx.beginPath();
      ctx.arc(0, 0, 0.2 * size, Math.PI * 0.2, Math.PI * 1.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0.02 * size, 0.01 * size, 0.07 * size, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

/* ------------------------------------------------------------
 * Rich rules text: "**bold**" keywords, "_italic_" reminder text and
 * "{x}" symbols, one paragraph per line.
 * ---------------------------------------------------------- */

const FONT_FAMILY = '"Palatino Linotype", Palatino, "Book Antiqua", "URW Palladio L", "Hiragino Mincho ProN", "Yu Mincho", Georgia, serif';
const fontOf = (size, bold = false, italic = false) =>
  `${italic ? "italic " : ""}${bold ? "bold " : ""}${size}px ${FONT_FAMILY}`;

// Characters written without spaces (kana, kanji, full-width forms): a line
// may break after any of them, but not before closing punctuation.
const CJK_CHAR = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;
const NO_BREAK_BEFORE = /[、。，．・：；？！）」』】ー々ぁぃぅぇぉっゃゅょァィゥェォッャュョ]/;

// Split a paragraph into wrappable atoms of {text, bold, italic} / {sym}
// segments. `glue` means "no space before this atom".
function richAtoms(paragraph) {
  const source = paragraph.replace(/^\s*\*\s+/, "• ").replace(/\s--\s/g, " — ");
  const atoms = [];
  let current = null;
  let spaced = true; // whether a space (or the start) precedes what comes next
  let bold = false, italic = false;
  const open = () => {
    if (!current) {
      current = { segs: [], glue: !spaced };
      atoms.push(current);
      spaced = false;
    }
    return current;
  };
  const addText = (atom, ch) => {
    const last = atom.segs[atom.segs.length - 1];
    if (last && last.text !== undefined && last.bold === bold && last.italic === italic) last.text += ch;
    else atom.segs.push({ text: ch, bold, italic });
  };
  for (const token of source.split(/(\*\*|\{[^}]+\}|_|\s+)/)) {
    if (!token) continue;
    if (token === "**") { bold = !bold; continue; }
    if (token === "_") { italic = !italic; continue; }
    if (/^\s+$/.test(token)) { current = null; spaced = true; continue; }
    if (/^\{[^}]+\}$/.test(token)) { open().segs.push({ sym: token.slice(1, -1) }); continue; }
    for (const ch of token) {
      if (CJK_CHAR.test(ch)) {
        if (NO_BREAK_BEFORE.test(ch) && atoms.length) {
          addText(current || atoms[atoms.length - 1], ch);
        } else {
          current = null;
          addText(open(), ch);
        }
        current = null; // a line may break after it
      } else {
        addText(open(), ch);
      }
    }
  }
  return atoms;
}

// Wrap `text` into lines of atoms no wider than `maxW` at `fontSize`.
// Returns { lines, height }; a null line is the gap between paragraphs.
function layoutRich(ctx, text, fontSize, maxW) {
  const symW = fontSize * 0.98;
  const lineH = fontSize * 1.3;
  const gapH = fontSize * 0.55;
  ctx.font = fontOf(fontSize);
  const spaceW = ctx.measureText(" ").width;
  const widthOf = (atom) => {
    let w = 0;
    for (const s of atom.segs) {
      if (s.sym !== undefined) {
        if (symbolKnown(s.sym)) { w += symW; continue; }
        ctx.font = fontOf(fontSize);
        w += ctx.measureText(`{${s.sym}}`).width;
      } else {
        ctx.font = fontOf(fontSize, s.bold, s.italic);
        w += ctx.measureText(s.text).width;
      }
    }
    return w;
  };
  const lines = [];
  let height = 0;
  const paragraphs = text.split("\n").map((p) => p.trim()).filter(Boolean);
  paragraphs.forEach((paragraph, k) => {
    if (k > 0) { lines.push(null); height += gapH; }
    let line = [], lineW = 0;
    for (const atom of richAtoms(paragraph)) {
      const aw = widthOf(atom);
      const gap = line.length && !atom.glue ? spaceW : 0;
      if (line.length && lineW + gap + aw > maxW) {
        lines.push(line);
        height += lineH;
        line = [{ ...atom, glue: true, w: aw }];
        lineW = aw;
      } else {
        line.push({ ...atom, w: aw });
        lineW += gap + aw;
      }
    }
    lines.push(line);
    height += lineH;
  });
  return { lines, height, lineH, gapH, symW, spaceW };
}

function drawRich(ctx, layout, fontSize, x0, y0, ink) {
  ctx.fillStyle = ink;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  let y = y0;
  for (const line of layout.lines) {
    if (!line) { y += layout.gapH; continue; }
    let x = x0;
    const base = y + fontSize * 0.92;
    line.forEach((atom, i) => {
      if (i > 0 && !atom.glue) x += layout.spaceW;
      for (const seg of atom.segs) {
        if (seg.sym !== undefined) {
          if (symbolKnown(seg.sym)) {
            drawSymbol(ctx, seg.sym, x, base - layout.symW * 0.84, layout.symW, ink);
            ctx.fillStyle = ink;
            ctx.textBaseline = "alphabetic";
            ctx.textAlign = "left";
            x += layout.symW;
          } else {
            const raw = `{${seg.sym}}`;
            ctx.font = fontOf(fontSize);
            ctx.fillText(raw, x, base);
            x += ctx.measureText(raw).width;
          }
        } else {
          ctx.font = fontOf(fontSize, seg.bold, seg.italic);
          ctx.fillText(seg.text, x, base);
          x += ctx.measureText(seg.text).width;
        }
      }
    });
    y += layout.lineH;
  }
}

// While buildFaces paints a face, every parchment rectangle is logged here
// (as width/height fractions) — the grid uses it to make exactly the
// repainted areas clickable for manual text editing.
let regionLog = null;
function logRegion(ctx, x0, y0, x1, y1) {
  if (!regionLog) return;
  const W = ctx.canvas.width, H = ctx.canvas.height;
  regionLog.push([x0 / W, y0 / H, x1 / W, y1 / H]);
}

// Dominant color of the card area a box is about to cover, sampled from the
// canvas before painting (downscaled, then a coarse color histogram — the
// text glyphs on top of the background land in their own buckets and are
// outvoted, so the winner is the background of the covered box itself).
function regionBaseColor(ctx, x0, y0, x1, y1) {
  const S = 32;
  const c = document.createElement("canvas");
  c.width = S; c.height = S;
  const cx = c.getContext("2d");
  cx.drawImage(ctx.canvas, x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0), 0, 0, S, S);
  const d = cx.getImageData(0, 0, S, S).data;
  const buckets = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
    const b = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    b.n++; b.r += d[i]; b.g += d[i + 1]; b.b += d[i + 2];
    buckets.set(key, b);
  }
  let best = null;
  const mean = { r: 0, g: 0, b: 0 };
  for (const b of buckets.values()) {
    if (!best || b.n > best.n) best = b;
    mean.r += b.r / (S * S); mean.g += b.g / (S * S); mean.b += b.b / (S * S);
  }
  // `share`: how much of the area has that color; `mean`: its average color
  return { r: best.r / best.n, g: best.g / best.n, b: best.b / best.n, share: best.n / (S * S), mean };
}

// Fill / ink colors for a box, matched to the area it covers so it blends
// with the frame: the dark title bar of a black card gets a dark box with
// light text, not a glaring cream rectangle.
const SEE_THROUGH_SHARE = 0.26;
function boxStyle(ctx, x0, y0, x1, y1) {
  let base = null;
  try { base = regionBaseColor(ctx, x0, y0, x1, y1); } catch { /* keep the parchment default */ }
  if (!base) return { fill: "#f3eedf", ink: "#141210" };
  // A see-through text box laid over the art (old hero frames) has no color
  // of its own: it gets a light veil of the area's average color instead.
  if (base.share < SEE_THROUGH_SHARE) {
    const veil = (v, to) => Math.round(v + (to - v) * 0.55);
    return { fill: `rgb(${veil(base.mean.r, 243)}, ${veil(base.mean.g, 238)}, ${veil(base.mean.b, 223)})`, ink: "#141210" };
  }
  const fill = `rgb(${Math.round(base.r)}, ${Math.round(base.g)}, ${Math.round(base.b)})`;
  const lum = 0.299 * base.r + 0.587 * base.g + 0.114 * base.b;
  return { fill, ink: lum < 130 ? "#f3efe6" : "#141210" };
}

// Overlay boxes are drawn slightly smaller than the region they cover, so a
// sliver of the original frame stays visible around them. The clickable
// edit region and the text layout still use the full region.
const BOX_INSET = 0.008; // fraction of W

function paintParchment(ctx, W, x0, y0, x1, y1) {
  logRegion(ctx, x0, y0, x1, y1);
  const style = boxStyle(ctx, x0, y0, x1, y1);
  const d = BOX_INSET * W;
  const ix0 = x0 + d, iy0 = y0 + d, ix1 = x1 - d, iy1 = y1 - d;
  ctx.fillStyle = style.fill; // fully opaque or the English text ghosts through
  ctx.beginPath();
  ctx.roundRect(ix0, iy0, Math.max(0, ix1 - ix0), Math.max(0, iy1 - iy0), 0.008 * W);
  ctx.fill();
  return style;
}

/* ------------------------------------------------------------
 * Frame geometry, in fractions of the scan's width (x) and height (y).
 * Every regular Flesh and Blood frame shares it:
 * - the name sits centered on a banner at the top: a narrow one between
 *   the pitch (left) and cost (right) icons, a wide one on the cards that
 *   have neither (heroes, equipment, weapons, tokens);
 * - the rules text is left-aligned and centered vertically in the text
 *   box, whose top edge moves with the frame (lower on extended-art
 *   printings): it is found in the image itself (detectTextTop);
 * - the type line is centered on the bar at the bottom, between the power
 *   and defense (or intellect and life) icons.
 * ---------------------------------------------------------- */
const GEOM = {
  name: { y0: 0.056, y1: 0.122, narrow: [0.195, 0.81], wide: [0.11, 0.89] },
  type: { x0: 0.215, x1: 0.785, y0: 0.884, y1: 0.936 },
  text: { x0: 0.085, x1: 0.915, y1: 0.874, top: 0.611, plainMin: 0.585, plainMax: 0.64, topMin: 0.5, topMax: 0.82,
    // where the border of a full-height box runs, see-through boxes included
    ruleMin: 0.585, ruleMax: 0.645 },
};

// Top edge of the text box, as a fraction of the height. Three readings:
// - by color: going up from inside the box, rows stay mostly parchment-
//   colored until the box's border and the art. A line of dense text hides
//   the parchment too: the box goes on above it when clean parchment shows
//   again close by, with no straight edge (a border) in between;
// - by its border: a see-through box laid over the art (many extended-art
//   printings) has no color of its own, and the reading by color stops in
//   the middle of its text. Its border is a pair of straight rules across
//   the card, at the height where a full-height box starts;
// - by its text, when that border is not straight: lines of text above the
//   top read by color mean a full-height box.
function detectTextTop(ctx, W, H) {
  const G = GEOM.text;
  try {
    const x0 = Math.round(0.16 * W), x1 = Math.round(0.84 * W);
    const yA = Math.round(G.topMin * H), yB = Math.round(0.86 * H);
    const ref = regionBaseColor(ctx, x0, Math.round(0.83 * H), x1, Math.round(0.868 * H));
    const w = x1 - x0, rows = yB - yA;
    const data = ctx.getImageData(x0, yA, w, rows).data;

    const shares = new Float32Array(rows).fill(-1);
    const parchment = (row) => {
      if (shares[row] >= 0) return shares[row];
      let n = 0, total = 0;
      for (let x = 0; x < w; x += 2) {
        const i = (row * w + x) * 4;
        total++;
        if (Math.abs(data[i] - ref.r) + Math.abs(data[i + 1] - ref.g) + Math.abs(data[i + 2] - ref.b) < 96) n++;
      }
      return (shares[row] = n / total);
    };

    // Straight horizontal edge on a row: a long unbroken run of columns
    // getting lighter (+1) or darker (-1) across it. Text never makes one,
    // its strokes are cut by the gaps between letters and words.
    const lum = new Uint8Array(w * rows);
    for (let i = 0, j = 0; j < lum.length; i += 4, j++) {
      lum[j] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
    }
    const k = Math.max(2, Math.round(0.0026 * H));
    const edges = new Int8Array(rows).fill(2);
    const edge = (row) => {
      if (edges[row] !== 2) return edges[row];
      if (row < k || row >= rows - k) return (edges[row] = 0);
      let best = 0, run = 0, sign = 0;
      for (let x = 0; x < w; x++) {
        const d = lum[(row + k) * w + x] - lum[(row - k) * w + x];
        const s = d > 12 ? 1 : d < -12 ? -1 : 0;
        if (s !== 0 && s === sign) run++;
        else { sign = s; run = s ? 1 : 0; }
        if (run > Math.abs(best)) best = run * sign;
      }
      return (edges[row] = Math.abs(best) >= 0.3 * w ? Math.sign(best) : 0);
    };
    // Same change across most of a row's width, unbroken or not
    const across = (row) => {
      if (row < k || row >= rows - k) return 0;
      let up = 0, down = 0, total = 0;
      for (let x = 0; x < w; x += 2) {
        const d = lum[(row + k) * w + x] - lum[(row - k) * w + x];
        if (d > 12) up++;
        else if (d < -12) down++;
        total++;
      }
      return up >= 0.7 * total ? 1 : down >= 0.7 * total ? -1 : 0;
    };

    // Reading by color
    const band = Math.max(2, Math.round(0.004 * H));
    const look = Math.round(0.03 * H);
    // Past a band of rows without parchment (from `row` down), the row where
    // clean parchment resumes, or -1 at the box's border and the art.
    const pastTextLine = (row) => {
      for (let q = Math.min(rows - 1, row + band + k); q >= row; q--) if (edge(q)) return -1;
      for (let q = row - 1; q > 0 && q >= row - look; q--) {
        if (edge(q)) return -1;
        if (parchment(q) >= 0.85 && parchment(q - 1) >= 0.85) return q;
      }
      return -1;
    };
    let miss = 0;
    let top = null;
    for (let row = Math.round(0.84 * H) - yA; row >= 0; row--) {
      if (parchment(row) >= 0.4) { top = row; miss = 0; continue; }
      if (++miss < band) continue;
      const resume = pastTextLine(row);
      if (resume < 0) break;
      row = resume + 1;
      miss = 0;
    }
    const colored = top === null || top === 0 ? G.top : (yA + top) / H;
    const byColor = Math.min(G.topMax, Math.max(G.topMin, colored));
    // That top is the right one when it has what the edge of a box has: a
    // straight border on it, or a clean strip of parchment under it, above
    // the first line of text. In a see-through box the reading stops where
    // the art shows too much, with neither.
    if (top) {
      for (let row = Math.max(0, top - Math.round(0.012 * H)); row < Math.min(rows, top + Math.round(0.004 * H)); row++) {
        if (edge(row)) return byColor;
      }
      const from = top + Math.round(0.002 * H), to = Math.min(rows, top + Math.round(0.012 * H));
      let sum = 0;
      for (let row = from; row < to; row++) sum += parchment(row);
      if (to > from && sum / (to - from) >= 0.9) return byColor;
    }

    // Reading by the border: the lowest rule that has another one close by
    // (a border is a line, with two edges, or a double line). Right above
    // the top read by color, it is the border of that very box.
    const rules = [];
    const zA = Math.max(0, Math.round((G.ruleMin - 0.02) * H) - yA);
    const zB = Math.min(rows, Math.round(Math.min(G.ruleMax, colored) * H) - yA);
    for (let row = zA; row < zB; row++) {
      const s = edge(row);
      if (!s) continue;
      const last = rules[rules.length - 1];
      if (last && last.s === s && row - last.b <= 2) last.b = row;
      else rules.push({ s, a: row, b: row });
    }
    const near = 0.025 * H;
    for (let i = rules.length - 1; i >= 0; i--) {
      const r = rules[i];
      const end = (yA + r.b + 1) / H;
      if (end < G.ruleMin || end > colored - 0.015) break;
      if (rules.some((o) => o !== r && (o.a > r.b ? o.a - r.b : r.a - o.b) <= near)) return end;
    }

    // Reading by the text, for the see-through boxes whose border is not
    // straight: a line of text gets darker then lighter (or the reverse)
    // across most of the card's width, within a line's height. Lines of text
    // above the top read by color belong to a full-height box.
    const lineGap = 0.02 * H;
    let last = null;
    for (let row = Math.round(0.62 * H) - yA; row < Math.round((colored - 0.02) * H) - yA; row++) {
      const s = across(row);
      if (!s) continue;
      if (last && last.s !== s && row - last.row <= lineGap) return G.top;
      last = { s, row };
    }
    return byColor;
  } catch {
    return G.top;
  }
}

// The translated name, centered on its banner. The patch is only as wide as
// needed to cover the English name and hold the new one, so the banner's own
// ends stay as printed.
function paintName(ctx, W, H, name, face) {
  const G = GEOM.name;
  const [bx0, bx1] = face.pi !== undefined || face.co !== undefined ? G.narrow : G.wide;
  const y0 = G.y0 * H, y1 = G.y1 * H;
  const maxW = (bx1 - bx0) * W;
  const pad = 0.022 * W;
  const full = (y1 - y0) * 0.56;
  ctx.font = fontOf(full);
  const oldW = ctx.measureText(face.n).width * 1.1 + 2 * pad;
  let size = full;
  for (;;) {
    ctx.font = fontOf(size);
    if (ctx.measureText(name).width <= maxW - 2 * pad || size < full * 0.5) break;
    size *= 0.95;
  }
  const textW = ctx.measureText(name).width;
  const w = Math.min(maxW, Math.max(oldW, textW + 2 * pad, 0.2 * W));
  const cx = (bx0 + bx1) / 2 * W;
  const box = paintParchment(ctx, W, cx - w / 2, y0, cx + w / 2, y1);
  ctx.font = fontOf(size);
  ctx.fillStyle = box.ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(name, cx, (y0 + y1) / 2 + 0.03 * (y1 - y0), maxW - 2 * pad);
  ctx.textAlign = "left";
}

// Single line, shrunk to fit, centered in its bar
function paintBarText(ctx, W, text, x0, y0, x1, y1) {
  const box = paintParchment(ctx, W, x0, y0, x1, y1);
  const pad = 0.018 * W;
  const maxW = x1 - x0 - 2 * pad;
  let size = (y1 - y0) * 0.52;
  for (;;) {
    ctx.font = fontOf(size);
    if (ctx.measureText(text).width <= maxW || size < (y1 - y0) * 0.26) break;
    size *= 0.95;
  }
  ctx.fillStyle = box.ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, (x0 + x1) / 2, (y0 + y1) / 2 + 0.04 * (y1 - y0), maxW);
  ctx.textAlign = "left";
}

// Wrapped rules text, shrunk to fit its box and centered vertically, like
// the printed text
function paintTextBox(ctx, W, baseFontSize, text, x0, y0, x1, y1) {
  const padX = 0.03 * W;
  const padY = 0.012 * W;
  const box = paintParchment(ctx, W, x0, y0, x1, y1);
  const boxW = x1 - x0 - 2 * padX;
  const boxH = y1 - y0 - 2 * padY;
  let fontSize = baseFontSize;
  let layout;
  for (;;) {
    layout = layoutRich(ctx, text, fontSize, boxW);
    if (layout.height <= boxH || fontSize < baseFontSize * 0.4) break;
    fontSize *= 0.95;
  }
  const y = y0 + padY + Math.max(0, (boxH - layout.height) / 2);
  drawRich(ctx, layout, fontSize, x0 + padX, y, box.ink);
}

// Scans are 546 px wide: the overlay is painted on a larger copy so the new
// text prints as sharp as the scan allows.
const OVERLAY_WIDTH = 819;

// Draw the English scan, then paint the translated name, type line and
// rules text over their areas of the frame.
function drawWithOverlay(bitmap, tr, face, print) {
  const scale = bitmap.width < OVERLAY_WIDTH ? OVERLAY_WIDTH / bitmap.width : 1;
  const W = Math.round(bitmap.width * scale), H = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, W, H);

  if (tr.text) {
    const G = GEOM.text;
    // A regular printing's text box starts within a narrow band: a top found
    // outside it is a misreading (a see-through box laid over the art), only
    // art treatments move it further (extended art)
    let top = detectTextTop(ctx, W, H);
    if (!print?.art && (top < G.plainMin || top > G.plainMax)) top = G.top;
    top += 0.006;
    paintTextBox(ctx, W, 0.0256 * H, tr.text, G.x0 * W, top * H, G.x1 * W, G.y1 * H);
  }
  if (tr.name) paintName(ctx, W, H, tr.name, face);
  if (tr.type && face.t) {
    const G = GEOM.type;
    paintBarText(ctx, W, tr.type.replace(/\s-\s/g, " – "), G.x0 * W, G.y0 * H, G.x1 * W, G.y1 * H);
  }
  return canvas.toDataURL("image/jpeg", 0.92);
}

function bitmapToDataUrl(bitmap) {
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width; canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  return canvas.toDataURL("image/jpeg", 0.92);
}

/* ------------------------------------------------------------
 * Card pipeline: card + language -> entry with images
 * ---------------------------------------------------------- */

// Identity of a specific printing, used to tell whether two grid entries of
// the same card use the same version.
const printKey = (p) => p.id;

// Among the printings of a card, prefer the plain one: no art treatment
// (extended, full or alternate art), no foil, not a promo. English History
// Pack 1 cards are white-bordered. Ties go to the most recent printing.
const printScore = (p) => {
  let s = 0;
  for (const letter of p.art) s += letter === "T" ? 1 : 2;
  if (p.finish) s += p.finish === "R" ? 0.25 : 0.5;
  if (/^(P|V|PV|G|GV)$/.test(p.rarity)) s += 2;
  if (p.kind === "promo" || PROMO_SETS.has(p.set)) s += 2;
  if (p.set === "1HP" && p.lang === "en" && !/black label/i.test(p.product)) s += 1;
  if (p._missing) s += 100;
  return s;
};
const bestOf = (pool) => pool.slice()
  .sort((a, b) => printScore(a) - printScore(b) || (b.date || "").localeCompare(a.date || ""))[0];

// Frames the overlay geometry does not fit keep their English scan: full-art
// printings (Marvels), and the cards laid out differently (events, mentors,
// game aids with no type line).
const NO_OVERLAY_TYPES = new Set(["Event", "Mentor"]);
function overlayableFace(card, i, print) {
  const types = typesOf(card, i);
  if (!types.length || types.some((ty) => NO_OVERLAY_TYPES.has(ty))) return false;
  return !print || !print.art.includes("F");
}

async function buildCardEntry(card, lang, prefPrint, setPrefs = {}) {
  // The version picker offers the chosen language's printings AND the English
  // ones (translated on the fly), oldest release first.
  let prints = card.prints.filter((p) => p.lang === "en" || p.lang === lang);
  if (!prints.length) prints = card.prints.slice();
  prints.sort((a, b) => (a.date || "").localeCompare(b.date || "") || a.id.localeCompare(b.id));
  const langPrints = lang === "en" ? [] : prints.filter((p) => p.lang === lang);
  const engPrints = prints.filter((p) => p.lang === "en");

  // Default print selection. The user's preferred versions come first
  // (setPrefs.criteria, see preferredPrint): a printing of that kind, in the
  // chosen language if there is one, else in English ("deck": the decklist's
  // own printing). Then the fewest translations: with a decklist that names
  // printings (a pasted FaBrary deck page, a precon), that printing in the chosen
  // language, else any print in the chosen language, else that printing in
  // English (overlay).
  // Then the deck's own sets (setPrefs.last: a precon's). Without any of
  // these: best print in the language, else English.
  const inSets = (codes) => {
    for (const code of codes || []) {
      const same = (p) => p.set.toLowerCase() === String(code).toLowerCase();
      const hit = bestOf(prints.filter((p) => same(p) && p.lang === lang)) ||
        bestOf(prints.filter((p) => same(p) && p.lang === "en"));
      if (hit) return hit;
    }
    return null;
  };
  const twin = (l) =>
    prefPrint && prints.find((p) => p.lang === l && baseId(p.id) === baseId(prefPrint.id));
  const deckEnglish = () => twin("en") || (prints.includes(prefPrint) ? prefPrint : null);
  const deckPrint = () => twin(lang) || deckEnglish();
  let best = preferredPrint(card, prints, lang, setPrefs, inSets, deckPrint);
  if (!best && prefPrint) {
    best = twin(lang);
    if (!best && langPrints.length) best = bestOf(langPrints);
    if (!best) best = deckEnglish();
  }
  if (!best) best = inSets(setPrefs.last);
  if (!best) best = bestOf(langPrints.length ? langPrints : engPrints.length ? engPrints : prints);

  const entry = {
    lang, card,
    prints, printIndex: Math.max(0, prints.indexOf(best)),
    overlayTexts: null, usedMT: false, rotated: false,
  };
  entry.faces = await buildFaces(entry);
  entry.status = computeStatus(entry);
  entry.printedName = printedNameOf(entry);
  return entry;
}

// Name shown under the card: as printed in the chosen language (or as
// translated on the overlay), with its color
function printedNameOf(entry) {
  const { card, lang } = entry;
  const official = lang === "en" ? null : LANG[lang]?.cards[card.id]?.[0]?.[0];
  const name = official || entry.overlayTexts?.[0]?.name || null;
  return name ? name + colorSuffix(card, lang) : englishLabel(card);
}

// The printing asked for by the "Preferred versions" criteria, tried in the
// user's order (the first one the card has a printing for wins), or null
// when it has none of them (it then gets the fewest translations).
// - deck: the decklist's own printing (a pasted FaBrary deck page, a precon, a
//   list with printing ids), in the chosen language when it was printed in
//   it, else in English
// - extended: extended-art printings
// - fullart: full-art printings (Marvels)
// - altart: alternate art or alternate border
// - first / recent: its first / latest printing
// - set:<code>: its printing in that set
function preferredPrint(card, prints, lang, setPrefs, inSets, deckPrint) {
  for (const mode of setPrefs.criteria || []) {
    const hit = mode === "deck" ? deckPrint() : criterionPrint(mode, prints, lang, inSets);
    if (hit) return hit;
  }
  return null;
}

function criterionPrint(mode, prints, lang, inSets) {
  if (mode.startsWith("set:")) return inSets([mode.slice(4)]);
  if (!prints.length) return null;
  const inLangFirst = (pool) =>
    bestOf(pool.filter((p) => p.lang === lang)) || bestOf(pool.filter((p) => p.lang === "en")) || null;
  // Among the printings of a kind, the one with the fewest other treatments
  const only = (letters) => (p) => [...letters].some((l) => p.art.includes(l));
  switch (mode) {
    case "extended":
      return inLangFirst(prints.filter(only("E")));
    case "fullart":
      return inLangFirst(prints.filter(only("F")));
    case "altart":
      return inLangFirst(prints.filter(only("AB")));
    case "first":
    case "recent": {
      const today = new Date().toISOString().slice(0, 10);
      const dated = prints.filter((p) => p.date && p.date <= today);
      if (!dated.length) return null;
      const date = dated.map((p) => p.date).sort()[mode === "first" ? 0 : dated.length - 1];
      // That exact printing, in the chosen language when it was printed in it
      const target = bestOf(dated.filter((p) => p.date === date));
      return prints.find((p) => p.lang === lang && baseId(p.id) === baseId(target.id)) || target;
    }
    default:
      return null;
  }
}

// Whether the selected print could take a translation overlay (regardless
// of the user's "keep English" choice).
function printTranslatable(entry, print = entry.prints[entry.printIndex]) {
  return entry.lang !== "en" && print.lang !== entry.lang && !entry.rotated &&
    entry.card.f.some((_, i) => overlayableFace(entry.card, i, print));
}

function printNeedsOverlay(entry) {
  return printTranslatable(entry) && !entry.forceEnglish;
}

function computeStatus(entry, print = entry.prints[entry.printIndex]) {
  if (entry.lang === "en" || print.lang === entry.lang) return "localized";
  if (entry.forceEnglish || !printTranslatable(entry, print)) return "english";
  if (entry.overlayTexts) return entry.usedMT ? "mt" : "overlay";
  return "english";
}

// T or MT: whether translating this card would need machine translation,
// found by a dry run of resolveTranslations (nothing machine-translated).
async function dryRunStatus(card, lang) {
  const { usedMT } = await resolveTranslations(card, lang, { dryRun: true });
  return usedMT ? "mt" : "overlay";
}

// Badge `print` would get if picked in the version picker: a status, or a
// promise of one. The translation is per card, shared by all its English
// prints — until it has been resolved, a dry run tells T from MT.
function predictStatus(entry, print) {
  if (!printTranslatable(entry, print) || entry.forceEnglish || entry.overlayTexts) {
    return computeStatus(entry, print);
  }
  entry._overlayStatus ||= dryRunStatus(entry.card, entry.lang);
  return entry._overlayStatus;
}

// Same for a token in the token picker: ✓ when it has a printing in the
// chosen language, else T / MT / EN.
async function predictTokenStatus(card, lang) {
  if (lang === "en" || card.prints.some((p) => p.lang === lang)) return "localized";
  if (!card.f.some((_, i) => overlayableFace(card, i, null))) return "english";
  return dryRunStatus(card, lang);
}

// Render the faces of the currently selected printing (also used when the
// user picks another printing in the version picker). Translations are
// resolved lazily, the first time an English print needs the overlay.
// A printing whose scan is missing on the image host gives way to the best
// printing left (once).
async function buildFaces(entry, retried = false) {
  const print = entry.prints[entry.printIndex];
  const ids = [print.img, print.img2].filter(Boolean);
  if (ids.length === 0) throw new Error(`No image available for ${entry.card.n}`);

  let first;
  try {
    first = await loadFaceImage(entry, ids[0]);
  } catch (e) {
    const others = entry.prints.filter((p) => p !== print && !p._missing);
    if (!e.missing || retried || !others.length) throw e;
    print._missing = true;
    const twin = others.find((p) => p.lang === "en" && baseId(p.id) === baseId(print.id));
    entry.printIndex = entry.prints.indexOf(twin || bestOf(others.filter((p) => p.lang === print.lang)) ||
      bestOf(others));
    return buildFaces(entry, true);
  }
  // Landscape scans are shown as they are, and turned upright for printing
  entry.rotated = first.width > first.height;

  const needsOverlay = printNeedsOverlay(entry);
  if (needsOverlay && !entry.overlayTexts) {
    const { texts, usedMT } = await resolveTranslations(entry.card, entry.lang);
    entry.overlayTexts = texts;
    entry.usedMT = usedMT;
  }
  entry.editRegions = []; // per face, filled while painting (see logRegion)

  const faces = [];
  for (let i = 0; i < ids.length; i++) {
    const bitmap = i === 0 ? first : await loadFaceImage(entry, ids[i], false);
    const face = entry.card.f[i] || entry.card.f[0];
    const tr = needsOverlay && overlayableFace(entry.card, i, print) ? entry.overlayTexts?.[i] : null;
    regionLog = [];
    if (tr && (tr.name || tr.type || tr.text)) {
      faces.push(drawWithOverlay(bitmap, tr, face, print));
    } else {
      faces.push(bitmapToDataUrl(bitmap));
    }
    entry.editRegions.push(regionLog);
    regionLog = null;
    bitmap.close?.();
  }
  return faces;
}

/* ------------------------------------------------------------
 * Main "Load Cards" flow
 * ---------------------------------------------------------- */

let failedEntries = []; // entries that failed in the last load, for the retry button
let currentLang = "en";
// What a bulk edit needs from the loaded deck: how it is ordered, its own
// sets (a precon's) and the entries its board options left out
let deckState = { sortByType: false, sets: [], extra: [] };
let editMode = false; // a list is loaded: the options edit it as a whole
// The deck entered (or the list loaded) gives each card's printing: the
// "As on the imported deck page" criterion is offered
let deckGivesPrints = false;
// Preferred versions the list was built with (snapshot of the controls taken
// by Load / Update): retries and cards added with "+" follow the same rules
// even if the controls were changed since without updating the list.
// Also the language, translator and tokens choice, to tell what an update
// changes.
let pageRules = { criteria: [], lang: "en", translator: "",
  tokens: false, sideboard: true, maybeboard: false };
const currentRules = () => ({ criteria: [...versionCriteria],
  lang: $("language").value, translator: $("translator").value, tokens: $("include-tokens").checked,
  sideboard: $("include-sideboard").checked, maybeboard: $("include-maybeboard").checked });
// The "Also include" choices: changing only these needs no rebuild
const INCLUDES = ["tokens", "sideboard", "maybeboard"];
const takePageRules = () => { pageRules = currentRules(); };

// Deck-page display order: the hero first, then weapons and equipment, then
// the deck's cards by color (red, yellow, blue), alphabetical within each.
const SECTION_RANK = { mainboard: 1, sideboard: 2, maybeboard: 3, tokens: 4 };

function typeRank(card) {
  const types = card ? typesOf(card) : [];
  if (types.includes("Hero")) return 0;
  if (types.includes("Demi-Hero")) return 1;
  if (types.includes("Weapon")) return 2;
  if (types.includes("Equipment")) return 3;
  if (types.some((ty) => ty === "Companion" || ty === "Mentor" || ty === "Macro")) return 4;
  return 5;
}
const pitchRank = (card) => Number(card?.f[0].pi) || 4;

// Find the card (and the printing, when the decklist names one) behind a
// decklist entry. Tokens listed in a decklist go to the token category.
function resolveEntry(e, lang) {
  if (e.card) return e;
  let card = null, pref = null;
  if (e.printId) {
    pref = findPrint(e.printId);
    card = pref?.card || null;
  } else {
    card = findCard(e.name, e.color, lang);
    if (e.print) {
      // A printing id also tells the color a bare name leaves out ("Flying
      // Kick [CRU065]" is the blue one), and the card when the name is not
      // one we know ("[CRU065]" alone)
      const p = findPrint(e.print);
      const sameName = p && card && !e.color && nameKey(p.card.n) === nameKey(card.n);
      if (p && (p.card === card || sameName || !card)) {
        pref = p;
        card = p.card;
      }
    }
    if (!card && /\d/.test(e.name) && /^[A-Za-z0-9_-]{4,}$/.test(e.name)) {
      pref = findPrint(e.name); // a bare printing id
      card = pref?.card || null;
    }
  }
  if (!card) return e;
  const out = { ...e, card, pref, name: englishLabel(card) };
  // A token named in a decklist was put there on purpose: it stays whatever
  // the tokens option says
  if (hasType(card, "Token") && out.section !== "tokens") {
    out.section = "tokens";
    out.manual = true;
  }
  return out;
}

// Resolve and build the given entries, appending successes to `cards`.
// Entries may carry their card object in `card` (tokens found from the
// cards, entries of a list being rebuilt). Returns the entries that could
// not be loaded.
// `deckSets`: sets the deck itself comes from (a precon's), tried after the
// user's preferred sets and each card's own printing.
async function loadEntries(entries, lang, sortByType = false, deckSets = []) {
  setStatus(t("status.resolving"), 0.02);
  await loadDb();
  if (lang !== "en") {
    setStatus(t("status.lookuplang", { lang: cardLangName() }), 0.06);
    await loadLang(lang);
  }
  entries = mergeEntries(entries.map((e) => resolveEntry(e, lang)));

  if (sortByType) {
    entries = entries.slice().sort((a, b) =>
      ((SECTION_RANK[a.section] ?? 1) - (SECTION_RANK[b.section] ?? 1)) ||
      (typeRank(a.card) - typeRank(b.card)) ||
      (pitchRank(a.card) - pitchRank(b.card)) ||
      a.name.localeCompare(b.name));
  }

  const setPrefs = { criteria: pageRules.criteria, last: deckSets };
  const total = entries.length;
  let done = 0;

  // A few cards at a time: each scan comes through an image proxy
  const built = await pooled(entries, 4, async (entry) => {
    let result = null;
    if (entry.card) {
      try {
        result = await buildCardEntry(entry.card, lang, entry.pref, setPrefs);
      } catch (e) {
        console.error(`Failed to build ${entry.name}:`, e);
      }
    }
    done++;
    setStatus(t("status.images", { done, total, name: entry.name }), 0.12 + 0.88 * (done / total));
    return result;
  });

  const failed = [];
  entries.forEach((entry, i) => {
    if (!built[i]) { failed.push(entry); return; }
    cards.push({ name: entry.name, qty: entry.qty, section: entry.section,
      manual: entry.manual, deckToken: entry.deckToken, deckPrint: entry.pref, ...built[i] });
  });
  return failed;
}

// Tokens and game aids the given cards call for (each card's `k` list:
// the tokens it creates, the "Marked" reminder, the Agents of Chaos…), as
// loadEntries entries — those already in the grid left out.
function collectTokenEntries(list) {
  const already = new Set(cards.map((c) => c.card.id));
  const found = new Map();
  for (const card of list) {
    for (const id of card.k || []) {
      const token = DB.byId.get(id);
      if (token && !already.has(id) && !found.has(id)) found.set(id, token);
    }
  }
  return [...found.values()]
    .sort((a, b) => a.n.localeCompare(b.n) || byPitch(a, b))
    .map((card) => ({ name: englishLabel(card), qty: 1, section: "tokens", card }));
}

// Drop token-category entries whose producing cards have all been removed.
// Tokens added by hand (`manual`) are never dropped.
function pruneOrphanTokens() {
  if (!cards.some((c) => c.section === "tokens")) return;
  const wanted = new Set();
  for (const c of cards) {
    if (c.section !== "tokens") for (const id of c.card.k || []) wanted.add(id);
  }
  cards = cards.filter((c) => c.section !== "tokens" || c.manual || wanted.has(c.card.id));
}

function reportLoadResult() {
  renderGrid();
  if (editMode) updateOptionalControls();
  $("retry-btn").classList.toggle("hidden", failedEntries.length === 0);
  if (failedEntries.length > 0) {
    setStatus(t("status.donefailed", {
      n: failedEntries.length,
      list: failedEntries.map((e) => e.name).join(", "),
    }), 1, true);
  } else if (cards.length === 0) {
    setStatus(t("status.nocard"), 1, true);
  } else {
    hideStatus();
  }
}

async function onLoadCards() {
  const btn = $("load-btn");
  btn.disabled = true;
  $("retry-btn").classList.add("hidden");
  $("deck-section").classList.add("hidden");
  cards = [];
  failedEntries = [];

  try {
    setStatus(t("status.loadingdeck"), 0.02);
    const deck = await loadDecklist();
    // The preview's copy is good enough to start from, but a later reload
    // should read the inputs again.
    deckCache = null;
    if (!deck) {
      // Nothing provided: offer to start an empty deck built card by card
      hideStatus();
      if (await askEmptyDeck()) {
        deckTitle = t("deck.custom");
        currentLang = $("language").value;
        takePageRules();
        emptyDeck = true;
        deckState = { sortByType: false, sets: [], extra: [] };
        renderGrid();
        setEditMode(true);
      }
      return;
    }
    emptyDeck = false;
    deckTitle = deck.title;
    currentLang = $("language").value;

    setStatus(t("status.resolving"), 0.02);
    await loadDb();
    if (currentLang !== "en") await loadLang(currentLang);
    const entries = deck.entries.map((e) => resolveEntry(e, currentLang));

    const off = boardFilter();
    deckState = { sortByType: !!deck.sortByType, sets: deck.sets || [],
      extra: entries.filter(off) };
    takePageRules();
    failedEntries = await loadEntries(entries.filter((e) => !off(e)),
      currentLang, deckState.sortByType, deckState.sets);
    await loadDeckTokens();

    reportLoadResult();
    if (cards.length) setEditMode(true);
  } catch (e) {
    console.error(e);
    setStatus(t("status.error", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
  }
}

// Entries the board options leave out: the sideboard, the "Considering"
// board, and the tokens a decklist names itself when tokens are excluded
// (tokens added by hand always stay)
function boardFilter() {
  const want = (id) => $(id).checked;
  const keep = { sideboard: want("include-sideboard"), maybeboard: want("include-maybeboard"),
    tokens: want("include-tokens") };
  return (e) => e.section === "tokens" ? !!e.deckToken && !keep.tokens
    : (e.section === "sideboard" || e.section === "maybeboard") && !keep[e.section];
}

// Merge duplicates across all boards: a card can appear in both the main
// deck and the sideboard — print the total number of copies.
function mergeEntries(entries) {
  const merged = new Map();
  for (const e of entries) {
    const key = `${e.section === "tokens" ? "token" : "card"}|${e.card ? e.card.id : nameKey(e.name)}`;
    if (merged.has(key)) merged.get(key).qty += e.qty;
    else merged.set(key, { ...e });
  }
  return [...merged.values()];
}

// Tokens and game aids called for by the cards in the list, when tokens are
// included
async function loadDeckTokens() {
  if (!pageRules.tokens) return;
  const tokenEntries = collectTokenEntries(cards.map((c) => c.card));
  if (tokenEntries.length) {
    setStatus(t("status.tokens", { n: tokenEntries.length }), 0.02);
    failedEntries.push(...await loadEntries(tokenEntries, currentLang, false, deckState.sets));
  }
}

// A card of the list back to a decklist entry (kept aside in deckState.extra
// while its board is left out)
const cardToEntry = (c) => ({ name: c.name, qty: c.qty, section: c.section, card: c.card,
  pref: c.deckPrint, manual: c.manual, deckToken: c.deckToken });

// Bulk edit: the loaded list is built again with the current options
// (language, translator, preferred versions, boards, tokens). It starts from
// the list as it is now — cards added, removed or recounted by hand are
// kept — with each card's decklist printing; boards switched off move to
// deckState.extra and come back from there when switched on again. Tokens
// found from the cards are collected again; tokens added by hand stay.
async function onApplyBulk() {
  const btn = $("load-btn");
  btn.disabled = true;
  $("retry-btn").classList.add("hidden");
  try {
    const next = currentRules();
    const rest = (r) => JSON.stringify({ ...r, tokens: 0, sideboard: 0, maybeboard: 0 });
    if (INCLUDES.some((k) => next[k] !== pageRules[k]) && rest(next) === rest(pageRules)) {
      await applyIncludes(next);
      return;
    }
    const current = cards
      .filter((c) => c.section !== "tokens" || c.manual)
      .map(cardToEntry)
      .concat(failedEntries);
    const off = boardFilter();
    const back = deckState.extra.filter((e) => !off(e));
    deckState.extra = [...deckState.extra.filter(off), ...current.filter(off)];
    const entries = [...current.filter((e) => !off(e)), ...back];

    $("deck-section").classList.add("hidden");
    cards = [];
    failedEntries = [];
    currentLang = $("language").value;
    takePageRules();
    // Cards stay in the order they had on the page (cards added with "+"
    // included), rather than being sorted by type again
    failedEntries = await loadEntries(entries, currentLang, false, deckState.sets);
    await loadDeckTokens();
    reportLoadResult();
  } catch (e) {
    console.error(e);
    setStatus(t("status.error", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
  }
}

// Only the "Also include" choices changed: the rest of the list stays as it
// is (versions and texts picked by hand included).
// - A board switched off (sideboard, "Considering") goes to deckState.extra;
//   switched on, it comes back from there, after the main deck.
// - Tokens switched on: the decklist's own tokens come back and the missing
//   ones are collected; switched off, the tokens found from the cards go
//   (the decklist's own wait in deckState.extra), those added by hand stay.
// With tokens included, cards coming back bring their tokens, and tokens of
// cards that left are dropped.
async function applyIncludes(next) {
  const prev = pageRules;
  pageRules = { ...pageRules, tokens: next.tokens, sideboard: next.sideboard, maybeboard: next.maybeboard };
  const leaving = (c) =>
    ((c.section === "sideboard" || c.section === "maybeboard") && prev[c.section] && !next[c.section]) ||
    (c.section === "tokens" && prev.tokens && !next.tokens && (!c.manual || c.deckToken));
  const boardLeft = cards.some((c) => c.section !== "tokens" && leaving(c));
  deckState.extra.push(...cards.filter((c) => leaving(c) && (c.section !== "tokens" || c.deckToken))
    .map(cardToEntry));
  cards = cards.filter((c) => !leaving(c));

  const returning = (e) => next[e.section] && !prev[e.section];
  const back = deckState.extra.filter(returning);
  deckState.extra = deckState.extra.filter((e) => !returning(e));
  if (back.length) {
    failedEntries.push(...await loadEntries(back, currentLang, false, deckState.sets));
    // Tokens stay last, so the grid and the PDF keep the same order
    cards = [...cards.filter((c) => c.section !== "tokens"), ...cards.filter((c) => c.section === "tokens")];
  }
  if (next.tokens) {
    if (boardLeft) pruneOrphanTokens();
    await loadDeckTokens();
  }
  reportLoadResult();
}

// The boards of the loaded list (on the page or left aside), for the edit
// box's checkboxes
function loadedBoards() {
  const has = (section) => cards.some((c) => c.section === section) ||
    deckState.extra.some((e) => e.section === section) ||
    failedEntries.some((e) => e.section === section);
  return { sideboard: has("sideboard"), maybeboard: has("maybeboard") };
}

// Start page (choose a source, load) vs. bulk edit of the loaded list: the
// source is hidden and the options and button act on the list instead.
function setEditMode(on) {
  editMode = on;
  // A loaded deck switches the page to two columns (boxes left, cards right)
  document.querySelector("main").classList.toggle("loaded", on);
  $("source-row").classList.toggle("hidden", on);
  const title = $("controls-title");
  title.dataset.i18n = on ? "bulk.title" : "controls.title";
  title.textContent = t(title.dataset.i18n);
  title.classList.toggle("editing", on);
  const btn = $("load-btn");
  btn.dataset.i18n = on ? "btn.apply" : "btn.load";
  btn.textContent = t(btn.dataset.i18n);
  updateOptionalControls();
}

// The site title leads back to the start page (after confirming, since the
// loaded list is dropped; what was entered in the source tab stays).
async function goHome() {
  if (editMode) {
    const dlg = $("home-dialog");
    const ok = await new Promise((resolve) => {
      dlg.addEventListener("close", () => resolve(dlg.returnValue === "home"), { once: true });
      dlg.showModal();
    });
    if (!ok) return;
  }
  cards = [];
  failedEntries = [];
  emptyDeck = false;
  deckState = { sortByType: false, sets: [], extra: [] };
  $("deck-section").classList.add("hidden");
  $("retry-btn").classList.add("hidden");
  hideStatus();
  setEditMode(false);
  updateOptionalControls();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function onRetryFailed() {
  const btn = $("retry-btn");
  btn.disabled = true;
  $("load-btn").disabled = true;
  try {
    failedEntries = await loadEntries(failedEntries, currentLang, false, deckState.sets);
    reportLoadResult();
  } catch (e) {
    console.error(e);
    setStatus(t("status.error", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
    $("load-btn").disabled = false;
  }
}

/* ------------------------------------------------------------
 * Grid rendering
 * ---------------------------------------------------------- */

const BADGES = {
  localized: { cls: "badge-localized", label: "✓", titleKey: "badge.localized" },
  overlay: { cls: "badge-overlay", label: "T", titleKey: "badge.overlay" },
  mt: { cls: "badge-mt", label: "MT", titleKey: "badge.mt" },
  english: { cls: "badge-english", label: "EN", titleKey: "badge.english" },
};

function renderGrid() {
  window.__cards__ = cards; // exposed for debugging / testing
  closeThumbPicker?.(); // its button is about to be replaced
  const grid = $("card-grid");
  grid.innerHTML = "";

  // Cards sit under a "Cards" heading; tokens get their own category at the
  // end. Each category ends with its own "+" tile: a card after the last
  // regular card, a token after the last token. The token category is shown
  // even when empty (tokens not included automatically), so tokens can
  // always be added by hand.
  const regular = cards.filter((c) => c.section !== "tokens");
  const tokens = cards.filter((c) => c.section === "tokens");
  const sectionLabel = (text) => {
    const label = document.createElement("div");
    label.className = "section-label";
    label.textContent = text;
    grid.appendChild(label);
  };
  sectionLabel(t("grid.cards"));
  for (const card of regular) {
    grid.appendChild(makeTile(card));
  }
  grid.appendChild(makeAddTile());
  sectionLabel(t("grid.tokens"));
  for (const card of tokens) {
    grid.appendChild(makeTile(card));
  }
  grid.appendChild(makeAddTile(true));

  updateDeckStats();
  // A loaded list stays on screen once emptied by hand, with its categories
  // and their "+" tiles, so cards can be added again
  $("deck-section").classList.toggle("hidden", cards.length === 0 && !emptyDeck && !editMode);
}

// Cards / proxies / pages counters (pages named after the paper format).
// With the card backs option, every
// card is one proxy (a double-faced card gets its other face on the back)
// and each page of cards is followed by its page of backs.
function updateDeckStats() {
  const withBacks = $("print-backs").checked;
  const hasDfc = cards.some((c) => c.faces.length > 1);
  $("dfc-wrap").classList.toggle("hidden", !hasDfc);
  // Both faces of a double-faced card take two slots, unless the other face
  // goes on the back of the sheet
  const bothFaces = $("print-dfc").checked && !withBacks;
  const totalSlots = cards.reduce((s, c) => s + c.qty * (bothFaces ? c.faces.length : 1), 0);
  const pages = Math.ceil(totalSlots / 9) * (withBacks ? 2 : 1);
  $("deck-stats").textContent = t("grid.stats", {
    slots: totalSlots, pages,
    proxyword: plural("grid.proxy", totalSlots),
    pageword: plural("grid.page", pages, { format: paperFormat().label }),
  });
}

function updateBadge(badgeEl, card) {
  const badge = BADGES[card.status];
  badgeEl.className = `badge ${badge.cls}`;
  badgeEl.textContent = badge.label;
  badgeEl.title = t(badge.titleKey);
  if (printTranslatable(card)) {
    badgeEl.classList.add("badge-click");
    badgeEl.title = card.forceEnglish
      ? t("badge.translate")
      : t("badge.keepenglish", { title: t(badge.titleKey) });
  }
}

// Click on a translated area of a card: edit its overlay texts in a dialog,
// then repaint the faces with the edited content.
async function openEditDialog(card, img, tile) {
  if (!printNeedsOverlay(card) || !card.overlayTexts) return false;
  const print = card.prints[card.printIndex];
  const wrap = $("edit-fields");
  wrap.innerHTML = "";
  const fields = card.overlayTexts.map((face, i) => {
    const engFace = card.card.f[i];
    // Offer only the fields the overlay actually paints on this face
    if (!engFace || i >= card.faces.length || !overlayableFace(card.card, i, print)) return null;
    const showType = !!engFace.t;
    const showText = !!(face.text || engFace.x); // e.g. no text field on vanilla tokens

    const fs = document.createElement("fieldset");
    if (card.faces.length > 1) {
      const lg = document.createElement("legend");
      lg.textContent = engFace.n || t("edit.face", { n: i + 1 });
      fs.appendChild(lg);
    }
    const mkField = (label, value, isArea) => {
      const lab = document.createElement("label");
      lab.textContent = label;
      const el = document.createElement(isArea ? "textarea" : "input");
      if (isArea) el.rows = 5; else el.type = "text";
      el.value = value || "";
      lab.appendChild(el);
      fs.appendChild(lab);
      return el;
    };
    const name = mkField(t("edit.name"), face.name, false);
    const type = showType ? mkField(t("edit.type"), face.type, false) : null;
    const text = showText ? mkField(t("edit.text"), face.text, true) : null;
    wrap.appendChild(fs);
    return { name, type, text };
  });
  if (fields.every((f) => !f)) return false;

  const dlg = $("edit-dialog");
  const saved = await new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "save"), { once: true });
    dlg.showModal();
  });
  if (!saved) return false;

  card.overlayTexts = card.overlayTexts.map((face, i) => {
    const f = fields[i];
    if (!f) return face;
    return {
      ...face,
      name: f.name ? (f.name.value.trim() || null) : face.name,
      type: f.type ? (f.type.value.trim() || null) : face.type,
      text: f.text ? (f.text.value.trim() || null) : face.text,
    };
  });
  img.style.opacity = "0.4";
  try {
    card.faces = await buildFaces(card);
    img.src = card.faces[0];
    const name = card.overlayTexts[0]?.name;
    if (name) card.printedName = name + colorSuffix(card.card, card.lang);
    const nameDiv = tile.querySelector(".card-name");
    if (nameDiv) nameDiv.textContent = card.printedName;
  } catch (e) {
    console.error(e);
    setStatus(t("status.updatefail", { name: card.name, msg: e.message }), null, true);
  }
  img.style.opacity = "";
  return true;
}

/* ------------------------------------------------------------
 * Thumbnail picker: a panel dropping down under its button, listing
 * card images to choose from (printings of a card, or the tokens
 * matching a name)
 * ---------------------------------------------------------- */

let closeThumbPicker = null; // closes the open panel, if any
let thumbPickerAnchor = null; // the button that opened it

// items: [{ thumb, lines: [caption lines], title, flagged, badge }], where
// badge is the status badge picking it would give (a BADGES key, or a
// promise of one, shown as "…" meanwhile). Resolves with the chosen index,
// or null when dismissed (Escape, click outside, ✕).
function openThumbPicker(anchor, items, { selected = -1, heading = "" } = {}) {
  // Clicking the button of the open panel again just closes it
  const toggledOff = thumbPickerAnchor === anchor;
  closeThumbPicker?.();
  if (toggledOff) return Promise.resolve(null);
  thumbPickerAnchor = anchor;
  return new Promise((resolve) => {
    const panel = document.createElement("div");
    panel.className = "thumb-picker";
    panel.setAttribute("role", "listbox");

    const head = document.createElement("div");
    head.className = "thumb-picker-head";
    const title = document.createElement("span");
    title.textContent = heading;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "dialog-close";
    close.textContent = "✕";
    close.title = t("dlg.close");
    close.setAttribute("aria-label", t("dlg.close"));
    head.append(title, close);

    const list = document.createElement("div");
    list.className = "thumb-picker-list";
    const buttons = items.map((item, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "thumb-item";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(i === selected));
      btn.classList.toggle("selected", i === selected);
      btn.classList.toggle("flagged", !!item.flagged);
      btn.title = item.title || "";
      const img = document.createElement("img");
      img.src = item.thumb;
      img.alt = item.title || "";
      img.loading = "lazy";
      const imgBox = document.createElement("div");
      imgBox.className = "thumb-img";
      imgBox.appendChild(img);
      btn.appendChild(imgBox);
      if (item.badge) {
        const badge = document.createElement("span");
        const show = (status) => {
          const b = BADGES[status];
          if (!b) { badge.remove(); return; }
          badge.className = `badge thumb-badge ${b.cls}`;
          badge.textContent = b.label;
          badge.title = t(b.titleKey);
        };
        if (typeof item.badge === "string") {
          show(item.badge);
        } else {
          badge.className = "badge thumb-badge badge-pending";
          badge.textContent = "…";
          item.badge.then(show, () => badge.remove());
        }
        imgBox.appendChild(badge);
      }
      for (const line of item.lines || []) {
        if (!line) continue;
        const cap = document.createElement("span");
        cap.className = "thumb-caption";
        cap.textContent = line;
        btn.appendChild(cap);
      }
      btn.addEventListener("click", () => done(i));
      list.appendChild(btn);
      return btn;
    });
    panel.append(head, list);
    document.body.appendChild(panel);

    // Under the button (above it when there is clearly more room there),
    // kept inside the viewport horizontally. Positioned in page coordinates
    // so it scrolls along with its card.
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const width = Math.min(440, vw - 32);
      panel.style.width = `${width}px`;
      const left = Math.max(16, Math.min(r.left, vw - width - 16));
      const below = window.innerHeight - r.bottom;
      const above = r.top;
      const up = below < 320 && above > below;
      panel.style.maxHeight = `${Math.max(220, Math.min(520, (up ? above : below) - 16))}px`;
      panel.style.left = `${left + window.scrollX}px`;
      panel.style.top = up
        ? `${r.top + window.scrollY - panel.offsetHeight - 6}px`
        : `${r.bottom + window.scrollY + 6}px`;
    };
    place();
    // A picker opened above its button must be re-placed once its height
    // is known (thumbnails load lazily but have a fixed aspect ratio).
    requestAnimationFrame(place);

    const onDocDown = (e) => {
      if (!panel.contains(e.target) && !anchor.contains(e.target)) done(null);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); done(null); return; }
      const k = buttons.indexOf(document.activeElement);
      if (k === -1) return;
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (step) {
        e.preventDefault();
        buttons[(k + step + buttons.length) % buttons.length].focus();
      }
    };
    // Follow layout changes (window resize, mobile keyboard closing…)
    const onResize = () => place();
    function done(result) {
      document.removeEventListener("pointerdown", onDocDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      panel.remove();
      closeThumbPicker = null;
      thumbPickerAnchor = null;
      if (result === null) anchor.focus?.();
      resolve(result);
    }
    close.addEventListener("click", () => done(null));
    document.addEventListener("pointerdown", onDocDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    closeThumbPicker = () => done(null);

    const current = buttons[selected] || buttons[0];
    current?.focus({ preventScroll: true });
    current?.scrollIntoView({ block: "nearest" });
  });
}

// Short tags for a printing's art treatment and foiling, as players write them
const ART_TAGS = { E: "EA", F: "FA", A: "AA", B: "AB", T: "AT" };
const FINISH_TAGS = { R: "RF", C: "CF", G: "GF" };

function makeTile(card) {
  const tile = document.createElement("div");
  tile.className = "card-tile";

  const badgeEl = document.createElement("span");
  updateBadge(badgeEl, card);
  badgeEl.addEventListener("click", async () => {
    if (!printTranslatable(card) || badgeEl.dataset.busy) return;
    badgeEl.dataset.busy = "1";
    card.forceEnglish = !card.forceEnglish;
    img.style.opacity = "0.4";
    try {
      card.faces = await buildFaces(card);
      face = Math.min(face, card.faces.length - 1); // keep the viewed side
      img.src = card.faces[face];
      card.status = computeStatus(card);
      updateBadge(badgeEl, card);
    } catch (e) {
      console.error(e);
      setStatus(t("status.updatefail", { name: card.name, msg: e.message }), null, true);
    }
    img.style.opacity = "";
    delete badgeEl.dataset.busy;
  });

  tile.classList.toggle("wide", !!card.rotated);

  // HD badge (top left): shown when the selected print only has a
  // low-resolution scan, which the app upscales and sharpens by default —
  // clicking toggles back to the original image.
  const resEl = document.createElement("span");
  resEl.className = "badge badge-res badge-click";
  const updateResBadge = () => {
    resEl.classList.toggle("hidden", !card.lowResScan);
    if (!card.lowResScan) return;
    if (card.useOriginalImage) {
      resEl.textContent = "LR";
      resEl.title = t("badge.lr");
    } else {
      resEl.textContent = "HD";
      resEl.title = t("badge.hd");
    }
  };
  updateResBadge();
  resEl.addEventListener("click", async () => {
    if (resEl.dataset.busy) return;
    resEl.dataset.busy = "1";
    card.useOriginalImage = !card.useOriginalImage;
    img.style.opacity = "0.4";
    try {
      card.faces = await buildFaces(card);
      // Keep the side the user is looking at — toggling resolution must not
      // flip a double-faced card back to its front.
      face = Math.min(face, card.faces.length - 1);
      img.src = card.faces[face];
    } catch (e) {
      console.error(e);
      setStatus(t("status.updatefail", { name: card.name, msg: e.message }), null, true);
    }
    updateResBadge();
    img.style.opacity = "";
    delete resEl.dataset.busy;
  });

  const imgWrap = document.createElement("div");
  imgWrap.className = "img-wrap";
  // Right-side control stack, top to bottom: version/status badge, HD badge,
  // then (for double-faced cards) the flip button last. A hidden HD badge
  // collapses out, so the flip button moves up to fill its slot.
  const badges = document.createElement("div");
  badges.className = "card-badges";
  badges.appendChild(badgeEl);
  badges.appendChild(resEl);
  imgWrap.appendChild(badges);
  const img = document.createElement("img");
  img.src = card.faces[0];
  img.alt = card.name;
  img.loading = "lazy";
  imgWrap.appendChild(img);

  // The repainted (parchment) areas are clickable to edit the translation:
  // pointer cursor when hovering one, click opens the dialog.
  let face = 0; // face currently displayed (flip button below)
  const hitRegion = (e) => {
    if (!printNeedsOverlay(card)) return false;
    const r = img.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const fy = (e.clientY - r.top) / r.height;
    return (card.editRegions?.[face] || []).some(([x0, y0, x1, y1]) =>
      fx >= x0 && fx <= x1 && fy >= y0 && fy <= y1);
  };
  img.addEventListener("mousemove", (e) => {
    const hit = hitRegion(e);
    img.style.cursor = hit ? "pointer" : "";
    img.title = hit ? t("tile.edit") : "";
  });
  img.addEventListener("click", async (e) => {
    if (hitRegion(e) && await openEditDialog(card, img, tile)) face = 0;
  });

  // Flipping a double-sided card happens only via its icon, last in the
  // right-side control stack (below the badges).
  if (card.faces.length > 1) {
    const flipBtn = document.createElement("button");
    flipBtn.className = "flip-btn";
    flipBtn.title = t("tile.flip");
    flipBtn.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z"/></svg>';
    flipBtn.addEventListener("click", () => {
      face = (face + 1) % card.faces.length;
      img.src = card.faces[face];
    });
    badges.appendChild(flipBtn);
  }
  tile.appendChild(imgWrap);

  if (card.prints.length > 1) {
    // Version picker: a button showing the current printing, which opens a
    // panel with the thumbnails of every available printing.
    const sel = document.createElement("button");
    sel.type = "button";
    sel.className = "print-select";
    sel.title = t("tile.printing");
    sel.setAttribute("aria-haspopup", "listbox");
    const langTag = (p) => card.lang !== "en" ? `${p.lang.toUpperCase()} · ` : "";
    const year = (p) => (p.date || "").slice(0, 4);
    // "EA" extended art, "FA" full art, "AA" alternate art…, then the foil
    // (unless the printing's id already says so: "ARC159-RF")
    const traits = (p) => [...[...p.art].map((l) => ART_TAGS[l] || l), FINISH_TAGS[p.finish]]
      .filter((tag) => tag && !p.id.includes(`-${tag}`)).join(" ");
    const idTag = (p) => [baseId(p.id), traits(p)].filter(Boolean).join(" ");
    const refreshLabel = () => {
      const p = card.prints[card.printIndex];
      sel.textContent = `${langTag(p)}${idTag(p)} · ${p.product}` +
        (year(p) ? ` (${year(p)})` : "");
    };
    refreshLabel();
    sel.addEventListener("click", async () => {
      // Printings already used by another copy of the same card (a distinct
      // entry in the grid) are flagged: picking one merges the two copies.
      const sib = new Set();
      for (const c of cards) {
        if (c !== card && c.card === card.card) {
          sib.add(printKey(c.prints[c.printIndex]));
        }
      }
      const items = card.prints.map((p) => {
        const dup = sib.has(printKey(p));
        return {
          thumb: thumbOf(p.img),
          lines: [`${langTag(p)}${idTag(p)}`, year(p)],
          title: `${langTag(p)}${p.product}${year(p) ? ` (${year(p)})` : ""}${dup ? t("tile.merge") : ""}`,
          flagged: dup,
          badge: predictStatus(card, p),
        };
      });
      const chosen = await openThumbPicker(sel, items, {
        selected: card.printIndex,
        heading: t("picker.versions", { n: items.length }),
      });
      if (chosen === null || chosen === card.printIndex) return;
      // Picking a printing another copy already uses merges the two entries:
      // drop this one and add its quantity to that copy.
      const twin = cards.find((c) => c !== card &&
        c.card === card.card &&
        printKey(c.prints[c.printIndex]) === printKey(card.prints[chosen]));
      if (twin) {
        twin.qty += card.qty;
        cards = cards.filter((c) => c !== card);
        renderGrid();
        return;
      }
      card.printIndex = chosen;
      refreshLabel();
      sel.disabled = true;
      img.style.opacity = "0.4";
      try {
        card.faces = await buildFaces(card);
        face = Math.min(face, card.faces.length - 1); // keep the viewed side
        img.src = card.faces[face];
        card.status = computeStatus(card);
        updateBadge(badgeEl, card);
        updateResBadge(); // the new print may (not) be a low-res scan
      } catch (e) {
        console.error(e);
        setStatus(t("status.printfail", { name: card.name, msg: e.message }), null, true);
      }
      img.style.opacity = "";
      sel.disabled = false;
    });
    tile.appendChild(sel);
  }

  const nameEl = document.createElement("div");
  nameEl.className = "card-name";
  nameEl.textContent = card.printedName;
  nameEl.title = card.name;
  tile.appendChild(nameEl);

  const controls = document.createElement("div");
  controls.className = "card-controls";

  const minus = document.createElement("button");
  minus.className = "qty-btn";
  minus.textContent = "−";
  minus.title = t("tile.less");
  minus.addEventListener("click", () => {
    if (card.qty > 1) { card.qty--; renderGrid(); }
  });

  const qty = document.createElement("span");
  qty.className = "qty-display";
  qty.textContent = `×${card.qty}`;

  const plus = document.createElement("button");
  plus.className = "qty-btn";
  plus.textContent = "+";
  plus.title = t("tile.more");
  plus.addEventListener("click", () => { card.qty++; renderGrid(); });

  const remove = document.createElement("button");
  remove.className = "remove-btn";
  remove.textContent = "✕";
  remove.title = t("tile.remove");
  remove.addEventListener("click", () => {
    cards = cards.filter((c) => c !== card);
    // Removing a card may orphan tokens only that card produced
    if (card.section !== "tokens") pruneOrphanTokens();
    renderGrid();
  });

  controls.append(minus, qty, plus, remove);
  tile.appendChild(controls);
  return tile;
}

/* ------------------------------------------------------------
 * "+" tiles: add an extra card — or, in the token category, a
 * token or a game aid — by name (autocompleted from the card data)
 * ---------------------------------------------------------- */

let autocompleteTimer = null;

// Names containing `q`, in the card language first then in English, each
// with its color ("Flying Kick (red)"). [{ value, label }], where label is
// the English name of a localized suggestion. The token tile only offers
// what DB.extras holds (tokens, game aids, cards created by other cards).
function nameSuggestions(q, lang, forToken = false) {
  if (!DB) { loadDb().catch(() => {}); return []; }
  const key = nameKey(q);
  if (key.length < 2) return [];
  const loc = [], eng = [];
  for (const card of forToken ? DB.extras : DB.cards) {
    const english = englishLabel(card);
    const local = lang !== "en" ? LANG[lang]?.cards[card.id]?.[0]?.[0] : null;
    if (local) {
      const k = nameKey(local);
      if (k.includes(key)) loc.push({ value: local + colorSuffix(card, lang), label: english, starts: k.startsWith(key) });
    }
    const k = nameKey(card.n);
    if (k.includes(key)) eng.push({ value: english, starts: k.startsWith(key) });
  }
  // Names starting with what was typed first
  const rank = (list) => list
    .sort((a, b) => Number(b.starts) - Number(a.starts) || a.value.localeCompare(b.value)).slice(0, 15);
  return [...rank(loc), ...rank(eng)];
}

function makeAddTile(forToken = false) {
  const tile = document.createElement("div");
  tile.className = "card-tile add-tile";

  const plus = document.createElement("button");
  plus.className = "add-plus";
  plus.textContent = "+";
  plus.title = t(forToken ? "add.token.tile" : "add.tile");

  const form = document.createElement("div");
  form.className = "add-form hidden";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = t(forToken ? "add.token.placeholder" : "add.placeholder");
  const listId = forToken ? "token-name-suggestions" : "card-name-suggestions";
  input.setAttribute("list", listId);
  let datalist = $(listId);
  if (!datalist) {
    datalist = document.createElement("datalist");
    datalist.id = listId;
    document.body.appendChild(datalist);
  }
  const qtyInput = document.createElement("input");
  qtyInput.type = "number";
  qtyInput.min = "1";
  qtyInput.value = "1";
  qtyInput.className = "add-qty";
  qtyInput.title = t("add.qty");
  const addBtn = document.createElement("button");
  addBtn.className = "primary";
  addBtn.textContent = t("add.btn");
  const row = document.createElement("div");
  row.className = "add-row";
  row.append(qtyInput, addBtn);
  form.append(input, row);

  plus.addEventListener("click", () => {
    plus.classList.add("hidden");
    form.classList.remove("hidden");
    input.focus();
  });

  input.addEventListener("input", (e) => {
    clearTimeout(autocompleteTimer);
    // Picking a datalist suggestion fires an input event too
    // (inputType "insertReplacementText" / undefined): clear the list and
    // stay quiet until the user actually types again.
    if (!e.inputType || e.inputType === "insertReplacementText") {
      datalist.innerHTML = "";
      return;
    }
    const q = input.value.trim();
    if (q.length < 2) return;
    autocompleteTimer = setTimeout(() => {
      datalist.innerHTML = "";
      const seen = new Set();
      for (const s of nameSuggestions(q, currentLang, forToken)) {
        if (seen.has(s.value.toLowerCase())) continue;
        seen.add(s.value.toLowerCase());
        const opt = document.createElement("option");
        opt.value = s.value;
        if (s.label && s.label !== s.value) opt.label = s.label; // the English name
        datalist.appendChild(opt);
      }
    }, 120);
  });

  const submit = async () => {
    const name = input.value.trim();
    if (!name) return;
    const qty = Math.max(1, parseInt(qtyInput.value, 10) || 1);
    const setBusy = (busy) => {
      input.disabled = busy;
      qtyInput.disabled = busy;
      addBtn.disabled = busy;
    };
    setBusy(true);
    try {
      // On success the grid is re-rendered, replacing this tile
      const added = forToken ? await addTokenByName(name, qty, addBtn) : (await addCustomCard(name, qty), true);
      if (!added) { setBusy(false); input.focus(); }
    } catch (e) {
      console.error(e);
      setStatus(t("status.addfail", { name, msg: e.message }), null, true);
      setBusy(false);
    }
  };
  addBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });

  tile.append(plus, form);
  return tile;
}

// Tokens (and game aids) matching a name, typed in English or in the card
// language: the exact name first, else any name containing it. Several
// matches open a thumbnail picker anchored on `anchor`. Returns false if
// the picker was dismissed.
async function addTokenByName(name, qty, anchor) {
  setStatus(t("status.adding", { name }), null);
  await loadDb();
  const lang = currentLang;
  if (lang !== "en") await loadLang(lang);
  const typed = splitCardName(name);
  const key = nameKey(typed.name);
  const namesOf = (card) => [card.n, LANG[lang]?.cards[card.id]?.[0]?.[0]].filter(Boolean).map(nameKey);
  let matches = DB.extras.filter((c) => namesOf(c).includes(key));
  if (!matches.length) matches = DB.extras.filter((c) => namesOf(c).some((n) => n.includes(key)));
  if (typed.color && matches.some((c) => c.c === typed.color)) matches = matches.filter((c) => c.c === typed.color);
  if (!matches.length) throw new Error(t("err.notoken"));
  matches.sort((a, b) => a.n.localeCompare(b.n) || byPitch(a, b));

  let card = matches[0];
  if (matches.length > 1) {
    hideStatus();
    const stats = (c) => [c.f[0].po !== undefined ? `${c.f[0].po}⚔` : "", c.f[0].de !== undefined ? `${c.f[0].de}🛡` : ""]
      .filter(Boolean).join(" ");
    const items = matches.slice(0, 60).map((c) => {
      const p = bestOf(c.prints.filter((x) => x.lang === lang)) || bestOf(c.prints.filter((x) => x.lang === "en")) ||
        bestOf(c.prints);
      return {
        thumb: thumbOf(p.img),
        lines: [localLabel(c, lang), stats(c)],
        title: `${englishLabel(c)}${c.f[0].t ? ` — ${c.f[0].t}` : ""}${c.f[0].x ? `\n${fromMarkup(c.f[0].x)}` : ""}`,
        badge: predictTokenStatus(c, lang),
      };
    });
    const chosen = await openThumbPicker(anchor, items, {
      heading: t("picker.tokens", { n: items.length }),
    });
    if (chosen === null) return false;
    card = matches[chosen];
  }
  await addCustomCard(englishLabel(card), qty, { card, section: "tokens" });
  return true;
}

// Add a card by name to the grid — or, with `card` given (a token picked
// from its thumbnail), that exact card in the given section.
async function addCustomCard(name, qty = 1, { card = null, section = "mainboard" } = {}) {
  setStatus(t("status.adding", { name }), null);
  await loadDb();
  const lang = currentLang;
  if (lang !== "en") await loadLang(lang);
  let pref = null;
  if (!card) {
    // English name or name printed in the card language, with its color;
    // a printing id ("CRU063") works too
    const found = resolveEntry({ ...splitCardName(name), qty, section }, lang);
    if (!found.card) throw new Error(t("err.notfound"));
    card = found.card;
    pref = found.pref;
    section = found.section;
  }
  const isToken = section === "tokens";
  const existingEntries = cards.filter((c) => c.card === card);

  // The page's preferred versions, as when the list was loaded (a precon's
  // own sets included)
  const setPrefs = { criteria: pageRules.criteria, last: deckState.sets };
  const built = await buildCardEntry(card, lang, pref, setPrefs);

  // Card already in the list: add a SECOND entry only if we can give it a
  // different artwork from every copy already present (another art
  // treatment: extended, full or alternate art). If the card has none
  // left, just bump the first.
  if (existingEntries.length) {
    const used = new Set(existingEntries.map((c) => printKey(c.prints[c.printIndex])));
    if (used.has(printKey(built.prints[built.printIndex]))) {
      const usedArt = new Set(existingEntries.map((c) => c.prints[c.printIndex].art));
      const free = built.prints.filter((p) => !used.has(printKey(p)) && !usedArt.has(p.art));
      const inSets = (codes) => {
        for (const code of codes || []) {
          const same = (p) => p.set.toLowerCase() === String(code).toLowerCase();
          const hit = bestOf(free.filter((p) => same(p) && p.lang === lang)) ||
            bestOf(free.filter((p) => same(p) && p.lang === "en"));
          if (hit) return hit;
        }
        return null;
      };
      const alt = preferredPrint(card, free, lang, setPrefs, inSets) || inSets(setPrefs.last) ||
        bestOf(free.filter((p) => p.lang === lang)) || bestOf(free);
      if (!alt) {
        existingEntries[0].qty += qty;
        // A token asked for by hand stays even if its producing card goes
        if (isToken) existingEntries[0].manual = true;
        hideStatus();
        renderGrid();
        return;
      }
      built.printIndex = built.prints.indexOf(alt);
      built.faces = await buildFaces(built);
      built.status = computeStatus(built);
    }
  }

  if (isToken) {
    // Hand-added tokens go at the end of the token category
    cards.push({ name: englishLabel(card), qty, section, manual: true, ...built });
  } else {
    // Insert before the token category so display and PDF order match
    const firstToken = cards.findIndex((c) => c.section === "tokens");
    const insertAt = firstToken === -1 ? cards.length : firstToken;
    cards.splice(insertAt, 0, { name: englishLabel(card), qty, section, deckPrint: pref, ...built });
  }

  // If tokens are included, also add the tokens this card calls for
  // (skipping any already in the grid).
  if (!isToken && pageRules.tokens) {
    const tokenEntries = collectTokenEntries([card]);
    if (tokenEntries.length) await loadEntries(tokenEntries, lang, false, deckState.sets);
  }

  hideStatus();
  renderGrid();
}

/* ------------------------------------------------------------
 * PDF generation: A4 or US Letter, 3 x 3 grid, 62 x 87 or 63 x 88 mm cards
 * ---------------------------------------------------------- */

// Paper formats offered for the PDF, in mm. Both fit the grid of either card
// size (up to 189 x 264 mm), which stays centered so mirrored card backs line
// up on duplex prints.
const PAPER_FORMATS = {
  a4: { jspdf: "a4", label: "A4", w: 210, h: 297 },
  letter: { jspdf: "letter", label: "Letter", w: 215.9, h: 279.4 },
};
function paperFormat() {
  return PAPER_FORMATS[$("print-paper").value] || PAPER_FORMATS.a4;
}

// Printed card sizes, in mm: slightly under a real card so the proxy slides
// into perfect fit inner sleeves (default), or the real card size.
const CARD_SIZES = {
  sleeve: { w: 62, h: 87 },
  card: { w: 63, h: 88 },
};
function cardSize() {
  return CARD_SIZES[$("print-size").value] || CARD_SIZES.sleeve;
}

// Rotate a landscape face back to portrait for printing.
async function rotateToPortrait(dataUrl) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = dataUrl;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.height;
  canvas.height = img.width;
  const ctx = canvas.getContext("2d");
  ctx.translate(0, canvas.height);
  ctx.rotate(-Math.PI / 2);
  ctx.drawImage(img, 0, 0);
  return canvas.toDataURL("image/jpeg", 0.92);
}

// Square off a scan's rounded corners: each pixel outside the curve takes the
// color of the card just inside it, along the same radius, so the border (or
// borderless art) simply runs on to the square corner. Done in the image
// itself: vector triangles drawn on top never quite matched the scan, and
// showed as small crosses where four cards meet.
async function squareCorners(dataUrl) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = dataUrl;
  });
  const W = img.naturalWidth, H = img.naturalHeight;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  // Scans have a corner radius of ~4% of the card width: R covers it, with
  // the anti-aliased edge blended over the last few pixels
  const R = Math.max(4, Math.round(0.045 * Math.min(W, H)));
  const inner = 0.82 * R, edge = 0.91 * R;
  // Corner squares, with the curve's center in each square's own pixels
  for (const [ox, oy, cx, cy] of [[0, 0, R, R], [W - R, 0, 0, R], [0, H - R, R, 0], [W - R, H - R, 0, 0]]) {
    const data = ctx.getImageData(ox, oy, R, R);
    const px = data.data;
    for (let y = 0; y < R; y++) {
      for (let x = 0; x < R; x++) {
        const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
        const d = Math.hypot(dx, dy);
        if (d <= edge) continue;
        // Source: a 3 x 3 average (smooths out JPEG noise), clamped to the square
        const sx = Math.floor(cx + dx / d * inner), sy = Math.floor(cy + dy / d * inner);
        const src = [0, 0, 0];
        for (let v = -1; v <= 1; v++) {
          for (let u = -1; u <= 1; u++) {
            const j = (Math.min(R - 1, Math.max(0, sy + v)) * R + Math.min(R - 1, Math.max(0, sx + u))) * 4;
            for (let k = 0; k < 3; k++) src[k] += px[j + k] / 9;
          }
        }
        const a = Math.min(1, (d - edge) / (R - edge)), i = (y * R + x) * 4;
        for (let k = 0; k < 3; k++) px[i + k] += (src[k] - px[i + k]) * a;
      }
    }
    ctx.putImageData(data, ox, oy);
  }
  return canvas.toDataURL("image/jpeg", 0.95);
}

// No decklist given: propose starting an empty deck (cards added via "+").
function askEmptyDeck() {
  return new Promise((resolve) => {
    const dlg = $("empty-dialog");
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "start"), { once: true });
    dlg.showModal();
  });
}

// The Flesh and Blood card back, saved with the card data by the build
// script. It is a small image: it gets the low-resolution treatment.
const CARD_BACK_URL = `${DATA_DIR}/card-back.png`;
let cardBackPromise = null;
function cardBackDataUrl() {
  cardBackPromise ||= fetchRetry(CARD_BACK_URL, undefined, 3).then(async (resp) => {
    if (!resp.ok) throw new Error(`Card back: HTTP ${resp.status}`);
    const bmp = await createImageBitmap(await resp.blob());
    const big = bmp.width < LOW_RES_WIDTH ? enhanceBitmap(bmp) : bmp;
    const url = bitmapToDataUrl(big);
    bmp.close?.();
    return url;
  });
  cardBackPromise.catch(() => { cardBackPromise = null; }); // retry next time
  return cardBackPromise;
}

async function onGeneratePdf() {
  const btn = $("generate-btn");
  btn.disabled = true;
  try {
    const withBacks = $("print-backs").checked; // a page of backs after each page
    const cutLines = $("print-cutlines").checked;
    // Double-faced cards: both faces, or the front only. With card backs, the
    // other face goes behind the front instead of taking a slot of its own.
    const bothFaces = $("print-dfc").checked;
    const { jsPDF } = window.jspdf;
    const paper = paperFormat();
    const doc = new jsPDF({ unit: "mm", format: paper.jspdf });

    const PAGE_W = paper.w, PAGE_H = paper.h;
    const { w: CARD_W, h: CARD_H } = cardSize();
    const COLS = 3, ROWS = 3;
    // 62 x 87 mm cards: A4 12 x 18 mm, Letter 14.95 x 9.2 mm
    // 63 x 88 mm cards: A4 10.5 x 16.5 mm, Letter 13.45 x 7.7 mm
    const MARGIN_X = (PAGE_W - COLS * CARD_W) / 2;
    const MARGIN_Y = (PAGE_H - ROWS * CARD_H) / 2;

    // Flatten: each copy of each printed face is one slot. Landscape cards
    // are stored as scanned for display — rotate them to portrait here.
    // With card backs, each slot also carries what goes behind it: the
    // card's other face, or the regular card back.
    const cardBack = withBacks ? await cardBackDataUrl() : null;
    const slots = [];
    for (const card of cards) {
      const dfc = bothFaces && card.faces.length > 1;
      const faces = dfc && !withBacks ? card.faces : card.faces.slice(0, 1);
      for (let i = 0; i < card.qty; i++) {
        for (const f of faces) {
          slots.push({ url: f, rotated: !!card.rotated, back: withBacks ? (dfc ? card.faces[1] : cardBack) : null });
        }
      }
    }
    const portraitCache = new Map();
    for (const s of slots) {
      if (s.rotated && !portraitCache.has(s.url)) {
        portraitCache.set(s.url, await rotateToPortrait(s.url));
      }
    }

    // Square off the scans' rounded corners (baked into each image, see
    // squareCorners), so a straight cut looks clean. Cached per image.
    const squared = new Map();
    for (const s of slots) {
      for (const url of [s.rotated ? portraitCache.get(s.url) : s.url, s.back]) {
        if (url && !squared.has(url)) squared.set(url, await squareCorners(url));
      }
    }

    const drawCutMarks = () => {
      doc.setDrawColor(150);
      doc.setLineWidth(0.1);
      // 6 mm marks, shortened to stay 4 mm clear of the paper edge (Letter
      // only leaves 9.2 mm above and below the grid, 7.7 mm with 63 x 88 cards)
      const lenX = Math.min(6, MARGIN_X - 4), lenY = Math.min(6, MARGIN_Y - 4);
      for (let c = 0; c <= COLS; c++) {
        const x = MARGIN_X + c * CARD_W;
        doc.line(x, MARGIN_Y - lenY, x, MARGIN_Y);
        doc.line(x, MARGIN_Y + ROWS * CARD_H, x, MARGIN_Y + ROWS * CARD_H + lenY);
      }
      for (let r = 0; r <= ROWS; r++) {
        const y = MARGIN_Y + r * CARD_H;
        doc.line(MARGIN_X - lenX, y, MARGIN_X, y);
        doc.line(MARGIN_X + COLS * CARD_W, y, MARGIN_X + COLS * CARD_W + lenX, y);
      }
    };

    // Thin grey lines between adjacent cards, drawn on top of the images as
    // a cutting guide (the outer edge is covered by the cut marks).
    const drawInnerLines = () => {
      doc.setDrawColor(150);
      doc.setLineWidth(0.1); // ~1px hairline
      for (let c = 1; c < COLS; c++) {
        const x = MARGIN_X + c * CARD_W;
        doc.line(x, MARGIN_Y, x, MARGIN_Y + ROWS * CARD_H);
      }
      for (let r = 1; r < ROWS; r++) {
        const y = MARGIN_Y + r * CARD_H;
        doc.line(MARGIN_X, y, MARGIN_X + COLS * CARD_W, y);
      }
    };

    const placeCard = (dataUrl, col, row) => {
      const x = MARGIN_X + col * CARD_W;
      const y = MARGIN_Y + row * CARD_H;
      doc.addImage(squared.get(dataUrl), "JPEG", x, y, CARD_W, CARD_H);
    };

    const perPage = COLS * ROWS;
    for (let start = 0; start < slots.length; start += perPage) {
      const page = slots.slice(start, start + perPage);
      if (start > 0) doc.addPage();
      page.forEach((slot, k) => {
        placeCard(slot.rotated ? portraitCache.get(slot.url) : slot.url, k % COLS, Math.floor(k / COLS));
      });
      if (cutLines) {
        drawCutMarks();
        drawInnerLines();
      }
      // The backs page, printed on the other side of the sheet: flipped on
      // the long edge, each column lands mirrored (left ↔ right) behind its
      // card — the grid is centered, so mirrored positions line up exactly.
      // No cut lines there: they could show through a slight misalignment.
      if (withBacks) {
        doc.addPage();
        page.forEach((slot, k) => placeCard(slot.back, COLS - 1 - (k % COLS), Math.floor(k / COLS)));
      }
    }

    const safeTitle = (deckTitle || "proxies").replace(/[^\w\s-]/g, "").trim()
      .replace(/\s+/g, "_").toLowerCase() || "proxies";
    doc.save(`${safeTitle}_proxies.pdf`);
  } catch (e) {
    console.error(e);
    setStatus(t("status.pdffail", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------
 * Wire up
 * ---------------------------------------------------------- */

$("load-btn").addEventListener("click", () => (editMode ? onApplyBulk() : onLoadCards()));
$("home-link").addEventListener("click", (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // new tab / window
  e.preventDefault();
  goHome();
});
$("retry-btn").addEventListener("click", onRetryFailed);
$("generate-btn").addEventListener("click", onGeneratePdf);

// The left column (loaded deck) follows the cards as they scroll. It is
// sticky: when it fits in the window it simply stays at the top; when taller,
// its top moves with each scroll, between 16 px from the top and its bottom
// 16 px from the window's, so it scrolls along until its end shows and then
// stays there — and the same way back up.
{
  const side = $("side");
  const M = 16;
  let top = M;
  let lastY = window.scrollY;
  const place = () => {
    const y = window.scrollY;
    const lowest = Math.min(M, window.innerHeight - side.offsetHeight - M);
    top = Math.max(lowest, Math.min(M, top - (y - lastY)));
    lastY = y;
    side.style.top = `${top}px`;
  };
  window.addEventListener("scroll", place, { passive: true });
  window.addEventListener("resize", place);
  new ResizeObserver(place).observe(side);
}

// Print options, remembered in the browser (a per-viewer convenience)
for (const [id, key] of [
  ["print-backs", "fab-proxy-print-backs"],
  ["print-cutlines", "fab-proxy-print-cutlines"],
  ["print-dfc", "fab-proxy-print-dfc"],
]) {
  const box = $(id);
  try {
    const stored = localStorage.getItem(key);
    if (stored !== null) box.checked = stored === "1";
  } catch { /* private mode */ }
  box.addEventListener("change", () => {
    try { localStorage.setItem(key, box.checked ? "1" : "0"); } catch { /* private mode */ }
    updateDeckStats();
  });
}
{
  const paper = $("print-paper");
  try {
    const stored = localStorage.getItem("fab-proxy-print-paper");
    if (stored in PAPER_FORMATS) paper.value = stored;
  } catch { /* private mode */ }
  paper.addEventListener("change", () => {
    try { localStorage.setItem("fab-proxy-print-paper", paper.value); } catch { /* private mode */ }
    updateDeckStats();
  });
  const size = $("print-size");
  try {
    const stored = localStorage.getItem("fab-proxy-print-size");
    if (stored in CARD_SIZES) size.value = stored;
  } catch { /* private mode */ }
  size.addEventListener("change", () => {
    try { localStorage.setItem("fab-proxy-print-size", size.value); } catch { /* private mode */ }
  });
}

// Which boards the deck currently entered actually has, or null while that is
// unknown (nothing entered, or the source could not be read).
let deckBoards = null;

// Decklist sources, one tab each. The FaBrary and manual tabs read
// #deck-text (FaBrary decks cannot be fetched: its tab shows, above the
// field, how to copy the deck page, which keeps the printings), the precon
// tab its list. Only the active tab's input counts.
const SOURCES = {
  fabrary: { text: true },
  precon: { precon: true },
  manual: { text: true },
};
let deckSource = "fabrary";
const MANUAL_PLACEHOLDER = $("deck-text").placeholder; // an example decklist
let preconChoice = null; // key of the chosen precon

function deckInputs() {
  const src = SOURCES[deckSource];
  return {
    pasted: src.text ? $("deck-text").value.trim() : "",
    precon: src.precon ? preconChoice || "" : "",
  };
}

function showSource() {
  const src = SOURCES[deckSource];
  for (const tab of document.querySelectorAll(".source-tab")) {
    const on = tab.dataset.source === deckSource;
    tab.setAttribute("aria-selected", on);
    tab.tabIndex = on ? 0 : -1;
  }
  $("deck-text").classList.toggle("hidden", !src.text);
  $("precon-wrap").classList.toggle("hidden", !src.precon);
  $("fabrary-steps").classList.toggle("hidden", deckSource !== "fabrary");
  $("deck-text").placeholder = deckSource === "fabrary" ? t("source.paste") : MANUAL_PLACEHOLDER;
  if (src.precon) renderPrecons();
}

function selectSource(name, focus = false) {
  if (!(name in SOURCES) || name === deckSource) return;
  deckSource = name;
  try { localStorage.setItem("fab-proxy-source", name); } catch { /* private mode */ }
  // A precon comes with its tokens (the option stays visible and can be
  // switched back)
  if (name === "precon") $("include-tokens").checked = true;
  showSource();
  updateOptionalControls();
  refreshDeckBoards();
  if (focus) {
    const src = SOURCES[name];
    (src.text ? $("deck-text") : $("precon-search")).focus();
  }
}

// Precon list: filtered by type and by every word of the search, matched
// against the deck name, its set codes and set names.
let preconTypesFilled = false;

async function renderPrecons() {
  const list = $("precon-results");
  const note = (text) => {
    const li = document.createElement("li");
    li.className = "precon-note";
    li.textContent = text;
    return li;
  };
  if (!preconListPromise) list.replaceChildren(note(t("precon.loading")));
  let decks, db;
  try {
    [decks, db] = await Promise.all([preconDecks(), loadDb().catch(() => null)]);
  } catch (e) {
    list.replaceChildren(note(t("precon.fail", { msg: e.message })));
    return;
  }
  const typeSel = $("precon-type");
  if (!preconTypesFilled) {
    preconTypesFilled = true;
    const counts = new Map();
    for (const d of decks) if (d.t) counts.set(d.t, (counts.get(d.t) || 0) + 1);
    const types = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a));
    const all = new Option(t("precon.type.all"), "*");
    all.dataset.i18n = "precon.type.all";
    typeSel.replaceChildren(all, ...types.map((ty) => new Option(ty, ty)));
    typeSel.value = "*";
  }
  const setName = (code) => db?.setByCode.get(code.toLowerCase())?.name || "";
  const words = $("precon-search").value.toLowerCase().split(/\s+/).filter(Boolean);
  const type = typeSel.value;
  const matches = decks.filter((d) => {
    if (type !== "*" && d.t !== type) return false;
    const hay = `${d.n} ${d.s.join(" ")} ${d.s.map(setName).join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const items = matches.map((d) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "precon-item";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", d.key === preconChoice);
    const name = document.createElement("span");
    name.textContent = d.n;
    const meta = document.createElement("span");
    meta.className = "precon-meta";
    meta.textContent = [d.s.join(" / "), (d.d || "").slice(0, 4), type === "*" ? d.t : null]
      .filter(Boolean).join(" · ");
    btn.append(name, meta);
    btn.addEventListener("click", () => {
      preconChoice = d.key;
      for (const b of list.querySelectorAll(".precon-item")) b.setAttribute("aria-selected", b === btn);
      updateOptionalControls();
      refreshDeckBoards();
    });
    li.append(btn);
    return li;
  });
  if (!matches.length) items.push(note(t("precon.none")));
  list.replaceChildren(...items);
}

// Which of the optional controls are relevant right now:
// - the translator only matters when the cards are not kept in English,
// - the "As on the imported deck page" criterion needs a source that gives
//   the printing of each card (a pasted FaBrary deck page, a precon, or a list
//   with printing ids), or a loaded list that has them; once added, its
//   chip stays,
// - the sideboard and "Considering" filters are only offered once the deck
//   entered is known to have that board, so with nothing (or nothing
//   readable) entered only the tokens filter is left.
// The tokens filter is always shown: tokens are not a board, they are created
// by the deck's own cards and only known once every card is resolved.
function updateOptionalControls() {
  const { pasted, precon } = deckInputs();
  const rich = !!precon || !!parsePrintIds(pasted) || /[[{]\s*[A-Za-z0-9_-]{4,}\s*[\]}]\s*$/m.test(pasted);
  const translating = $("language").value !== "en";
  $("translator-wrap").classList.toggle("hidden", !translating);
  deckGivesPrints = editMode ? cards.some((c) => c.deckPrint) : rich;
  refreshCriteriaMenu();
  const boards = editMode ? loadedBoards() : deckBoards;
  $("sideboard-wrap").classList.toggle("hidden", !boards?.sideboard);
  $("maybeboard-wrap").classList.toggle("hidden", !boards?.maybeboard);
}

// Read the deck behind the current inputs to learn which boards it has. Runs
// debounced while typing. The read is the one "Load Cards" will reuse.
let boardsTimer = null;
let boardsToken = 0;

function refreshDeckBoards() {
  clearTimeout(boardsTimer);
  const token = ++boardsToken;
  const { pasted, precon } = deckInputs();
  if (!pasted && !precon) {
    deckBoards = null; // nothing usable to look at yet
    updateOptionalControls();
    return;
  }
  boardsTimer = setTimeout(async () => {
    let boards = null;
    try {
      const deck = await loadDecklist();
      if (deck) {
        boards = {
          sideboard: deck.entries.some((e) => e.section === "sideboard"),
          maybeboard: deck.entries.some((e) => e.section === "maybeboard"),
        };
      }
    } catch { /* unreadable for now: keep every filter available */ }
    if (token !== boardsToken) return; // the inputs changed meanwhile
    deckBoards = boards;
    updateOptionalControls();
  }, 600);
}

$("deck-text").addEventListener("input", () => { updateOptionalControls(); refreshDeckBoards(); });
// A FaBrary deck page pasted whole: its list, with the printings its images
// show, replaces what the clipboard holds as plain text (the page's text)
$("deck-text").addEventListener("paste", (e) => {
  const list = fabraryPageList(e.clipboardData?.getData("text/html") || "");
  if (!list) return;
  e.preventDefault();
  e.target.value = list;
  e.target.dispatchEvent(new Event("input", { bubbles: true }));
});
$("precon-search").addEventListener("input", renderPrecons);
$("precon-type").addEventListener("change", renderPrecons);

// Preferred versions: criteria tried in order (see preferredPrint), then
// the fewest translations. Remembered in the browser. The decklist's own
// printings used to be a fallback choice ("source", stored per source tab):
// where it was picked, it becomes a last criterion "deck".
// A specific set is a criterion of its own ("set:<code>"), so sets can sit
// between other criteria.
const CRITERIA = ["extended", "fullart", "altart", "first", "recent", "deck"];
const isCriterion = (c) => CRITERIA.includes(c) || /^set:[a-z0-9]+$/.test(c);
let versionCriteria = [];
try {
  let stored = JSON.parse(localStorage.getItem("fab-proxy-criteria") || "[]");
  if (!Array.isArray(stored)) stored = [];
  const fallbacks = Object.keys(localStorage).filter((k) => k.startsWith("fab-proxy-fallback-"));
  if (fallbacks.some((k) => localStorage.getItem(k) === "source")) stored.push("deck");
  fallbacks.forEach((k) => localStorage.removeItem(k));
  versionCriteria = [...new Set(stored.filter(isCriterion))];
  if (fallbacks.length) localStorage.setItem("fab-proxy-criteria", JSON.stringify(versionCriteria));
} catch { /* private mode or bad value */ }

function saveCriteria() {
  try { localStorage.setItem("fab-proxy-criteria", JSON.stringify(versionCriteria)); } catch { /* private mode */ }
}

// Chips in priority order, reordered by dragging one onto another. Used for
// the criteria and for the specific sets.
function chipList(container, items, labelOf, titleOf, onChange) {
  let dragged = null;
  container.replaceChildren(...items.map((item, i) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.draggable = items.length > 1;
    chip.title = [titleOf(item), items.length > 1 ? t("chip.drag") : ""].filter(Boolean).join(" · ");
    const label = document.createElement("span");
    label.textContent = items.length > 1 ? `${i + 1}. ${labelOf(item)}` : labelOf(item);
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "✕";
    del.setAttribute("aria-label", t("prefsets.remove", { set: titleOf(item) || labelOf(item) }));
    del.addEventListener("click", () => onChange(items.filter((x) => x !== item)));
    chip.addEventListener("dragstart", (e) => {
      dragged = item;
      e.dataTransfer.effectAllowed = "move";
      chip.classList.add("dragging");
    });
    chip.addEventListener("dragend", () => chip.classList.remove("dragging"));
    chip.addEventListener("dragover", (e) => { if (dragged !== null) e.preventDefault(); });
    chip.addEventListener("drop", (e) => {
      e.preventDefault();
      if (dragged === null || dragged === item) return;
      const next = items.filter((x) => x !== dragged);
      next.splice(next.indexOf(item) + (items.indexOf(dragged) < i ? 1 : 0), 0, dragged);
      dragged = null;
      onChange(next);
    });
    chip.append(label, del);
    return chip;
  }));
}

function renderCriteria() {
  const name = (c) => c.startsWith("set:")
    ? setLabel(c.slice(4))
    : t(`opt.version.${c}`).replace(/…$/, "");
  chipList($("criteria-chips"), versionCriteria, name, () => "", (next) => {
    versionCriteria = next;
    saveCriteria();
    renderCriteria();
  });
  refreshCriteriaMenu();
}

// The criteria not added yet ("A specific set…" can be added again and
// again, one set each time); the decklist's printings only with a deck that
// gives them
function refreshCriteriaMenu() {
  const add = $("criteria-add");
  for (const opt of add.options) {
    if (opt.value && opt.value !== "sets") {
      opt.hidden = versionCriteria.includes(opt.value) || (opt.value === "deck" && !deckGivesPrints);
    }
  }
  add.value = "";
}
$("criteria-add").addEventListener("change", async (e) => {
  const c = e.target.value;
  e.target.value = "";
  if (!c) return;
  const crit = c === "sets" ? await pickSet() : c;
  if (!crit || versionCriteria.includes(crit)) return;
  versionCriteria = [...versionCriteria, crit];
  saveCriteria();
  renderCriteria();
});

// Set names for the chips ("Welcome to Rathe (WTR)"), once the card data is
// in; until then the code alone.
const setLabel = (code) => DB?.setByCode.has(code)
  ? `${DB.setByCode.get(code).name} (${code.toUpperCase()})` : code.toUpperCase();

// Popup listing every set, newest first, filtered by every word typed
// (name or code). Resolves to "set:<code>", or null when closed.
function pickSet() {
  const dlg = $("set-dialog");
  const search = $("set-search");
  const list = $("set-results");
  const note = (text) => {
    const li = document.createElement("li");
    li.className = "precon-note";
    li.textContent = text;
    return li;
  };
  let sets = null;
  const render = () => {
    if (!sets) return;
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = sets.filter((st) => !versionCriteria.includes(`set:${st.code.toLowerCase()}`) &&
      words.every((w) => `${st.name} ${st.code}`.toLowerCase().includes(w)));
    list.replaceChildren(...shown.map((st) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "set-item";
      btn.setAttribute("role", "option");
      const name = document.createElement("span");
      name.className = "set-name";
      name.textContent = st.name;
      const meta = document.createElement("span");
      meta.className = "set-meta";
      meta.textContent = [st.code, (st.released_at || "").slice(0, 4)].filter(Boolean).join(" · ");
      btn.append(name, meta);
      btn.addEventListener("click", () => dlg.close(`set:${st.code.toLowerCase()}`));
      li.append(btn);
      return li;
    }));
    if (!shown.length) list.append(note(t("setdlg.none")));
  };
  search.value = "";
  search.oninput = render;
  // Enter picks the first match
  search.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    list.querySelector(".set-item")?.click();
  };
  list.replaceChildren(note(t("setdlg.loading")));
  loadDb().then((db) => {
    sets = db.sets;
    render();
  }, (err) => list.replaceChildren(note(t("err.data", { msg: err.message }))));
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => {
      const v = dlg.returnValue;
      resolve(v.startsWith("set:") ? v : null);
    }, { once: true });
    dlg.returnValue = "";
    dlg.showModal();
    search.focus();
  });
}
renderCriteria();

// Source tabs: click, or arrow keys between tabs (one tab stop for the group)
const sourceTabs = [...document.querySelectorAll(".source-tab")];
for (const tab of sourceTabs) {
  tab.addEventListener("click", () => selectSource(tab.dataset.source, true));
  tab.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = sourceTabs[(sourceTabs.indexOf(tab) + step + sourceTabs.length) % sourceTabs.length];
    selectSource(next.dataset.source);
    next.focus();
  });
}
try {
  const stored = localStorage.getItem("fab-proxy-source");
  if (stored in SOURCES) deckSource = stored;
} catch { /* private mode */ }
// A link made the way FaBrary writes its proxy links (…?id=ASR009,ASR009,…)
// opens with that list ready to load
{
  const ids = new URLSearchParams(location.search).get("id");
  if (ids && /^[A-Za-z0-9_,;\s-]+$/.test(ids)) {
    deckSource = "fabrary";
    $("deck-text").value = ids;
  }
}
showSource();
refreshDeckBoards();
$("language").addEventListener("change", updateOptionalControls);

// The card language defaults to the interface language, and keeps following
// it until the user picks a card language explicitly.
let cardLangPinned = false;
$("language").addEventListener("change", () => { cardLangPinned = true; });
const syncCardLang = () => {
  if (!cardLangPinned) $("language").value = uiLang;
  updateOptionalControls();
};
syncCardLang();

// The card data is fetched as soon as the page opens (and the texts of the
// card language when it is chosen), so that loading a deck starts at once;
// the set chips get their names when it arrives.
loadDb().then(() => {
  renderCriteria();
  if (SOURCES[deckSource].precon) renderPrecons();
}, (e) => console.warn("Card data not loaded yet:", e));
const preloadLang = () => {
  const lang = $("language").value;
  if (lang !== "en") loadLang(lang).catch(() => {});
};
$("language").addEventListener("change", preloadLang);
preloadLang();

// Switching the interface language (flag picker in the top-right corner):
// i18n.js retranslates the static markup, the grid is rebuilt here because
// its tiles, section labels and tooltips are created in JS.
document.addEventListener("uilangchange", () => {
  showSource();
  renderCriteria();
  syncCardLang();
  preloadLang();
  if (cards.length || emptyDeck || editMode) renderGrid();
});

// Nothing is persisted (no backend, no storage): warn before leaving once a
// deck has been loaded, so a built-up list isn't lost by accident.
window.addEventListener("beforeunload", (e) => {
  if (cards.length === 0 && !emptyDeck) return;
  e.preventDefault();
  e.returnValue = ""; // required for the native prompt in some browsers
});
