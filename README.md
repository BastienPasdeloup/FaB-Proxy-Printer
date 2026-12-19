# FaB Proxy Printer

A static web app to print Flesh and Blood proxies from a decklist, hosted on GitHub Pages:
**https://bastienpasdeloup.github.io/FaB-Proxy-Printer/**

It is the Flesh and Blood sibling of [MtG Proxy Printer](https://github.com/BastienPasdeloup/MtG-Proxy-Printer),
with the same features.

## Usage

1. Pick the **decklist source** tab: **FaBrary**, **Precons** or **Manual entry**. Only the active
   tab is read, and the tab is remembered in the browser.
   - **FaBrary** decks cannot be read from their URL: FaBrary does not let other sites read its
     decks. Its tab gives the steps above its paste box (the other tabs only have their field):
     1. on the deck's FaBrary page, show the cards as images (not as a list);
     2. select everything (Ctrl/⌘ + A), copy, and paste in the box;
     3. optionally, add the *As on the imported deck page* criterion (see **Preferred
        versions**) to print exactly the printings the page shows.

     None of FaBrary's exports says which printing of each card a deck uses; only the page does,
     through its card images, which are named after the printing. The pasted page is turned into
     a list with those printings (`3x Bittering Thorns [ASR007]`), its inventory as the
     sideboard.

     The list given by **Copy card list**, in the page's **⋮** (*Deck actions*) menu, can be
     pasted as well: it has the cards without their printings. The address of FaBrary's *Print
     on Flesh Proxy* link (`…?id=1HP089,ASR009,ASR009,…`, one
     printing id per copy) is read too, but those are printings FaBrary picks for that proxy
     site, not the deck page's. A link built the same way to this site
     (`…/FaB-Proxy-Printer/?id=ASR009,ASR009,…`) opens with that list ready to load.
   - **Precons** lists the official preconstructed decks (blitz decks, armory decks, Silver Age
     decks, welcome decks…), searched by deck name, set code or set name, with a type filter. A
     precon loads with each card's own printing and ticks **Tokens**.
   - **Manual entry** takes a plain-text decklist, one card per line with its quantity. Cards that
     exist in several colors take their color in parentheses (`3 Flying Kick (red)`); a printing id
     in brackets picks a printing (`1 Command and Conquer [1HP360]`); a blank line or a `Sideboard`
     line starts the sideboard, `Maybeboard` the "Considering" board. Names can be typed in English
     or in the card language.

   With the active tab's field empty, **Load Cards** offers to start an empty deck built card by
   card with the "+" tile.
2. Pick a **card language** (English, French, German, Italian, Spanish or Japanese; it starts on
   the interface language), the **preferred versions**, and tick under **Also include** the
   sideboard, the "Considering" board (both only offered when the deck has one) and the **tokens**
   the deck's cards create (they get their own category at the end of the grid, and go away when
   their last producing card is removed).
   **Preferred versions** is an ordered list of criteria (drag to reorder): *extended art*,
   *full art (Marvel)*, *alternate art*, *first printing*, *most recent printing*, *as on the
   imported deck page* (the printing the decklist gives, in the chosen language when it was
   printed in it, else in English with the translation overlay; offered only with a pasted
   FaBrary deck page, a precon or a list with printing ids, or a loaded list that has them), or *a
   specific set*. A card takes the first criterion it has a printing for. Cards no criterion
   matches get the fewest translations, with no setting: a scan in the chosen language whenever
   one exists (the decklist's own printing when it was printed in that language), else the
   decklist's printing, or the most classic-looking one, in English with the overlay.
3. **Load Cards**. Each card shows its picked printing; under it, a button opens a panel with the
   thumbnails of every printing (in the chosen language and in English), each with the badge it
   would get. `−` / `+` change the number of copies, `✕` removes the card, and the **+** tiles add
   a card (or, in the token category, a token) by name, with suggestions as you type. Once a list
   is loaded, the options box edits it as a whole (**Update the list**): another language, other
   preferred versions, boards and tokens — cards added, removed or recounted by hand are kept.
4. **Generate PDF**: A4 or US Letter, 9 cards per page, at 62 × 87 mm (fits perfect-fit inner
   sleeves) or 63 × 88 mm (real size), with optional cut lines and **card backs** (a page of backs
   after each page, mirrored for duplex printing; a double-faced card gets its other face there).

## Language fallback

Every card ends up in the chosen language:

- If the card was printed in the chosen language, the scan of that printing is used (green **✓**
  badge).
- Otherwise the English scan is used and its **name, rules text and type line** are repainted with
  the translation, each box picking up the color of the frame it covers. The translation is, in
  this order:
  1. the official text of the card in that language, when another printing of it has one (blue
     **T** badge);
  2. for the type line, the official vocabulary gathered from every card printed in that language
     (classes, talents, types, subtypes), and for texts made of keywords only, the official
     keyword names (blue **T** badge);
  3. machine translation — a FaB-aware AI translator (default, fed with the official glossary and
     similar official translations), Google Translate, Microsoft Translator or MyMemory —
     (orange **MT** badge).
- Click the badge of a translated card to keep it in English (gray **EN** badge), and click a
  repainted area to edit its text by hand: `**bold**`, `_italic_`, and symbols in braces
  (`{r}` resource, `{p}` power, `{d}` defense, `{h}` life, `{i}` intellect, `{c}` chi, `{t}` tap,
  `{u}` untap), which are drawn as icons.

The overlay follows the Flesh and Blood frame: the name on its banner (between the pitch and cost
icons when the card has them), the type line on the bar at the bottom, and the text box, whose top
edge is found in the scan itself since it moves with the frame (extended-art printings have a much
shorter box, or a see-through one laid over the art: that one is found by its border, or by its
lines of text). Full-art printings (Marvels) and the cards laid out differently (mentors, events,
game aids without a type line) keep their English scan.

## Card data

The site reads a snapshot of the card data from `data/`, built by `tools/build-data.mjs`:

```bash
cd tools && npm install && node build-data.mjs
```

- `data/cards.json`: every card with its English text, and every printing in every language, from
  the public card data of Legend Story Studios' [Card Vault](https://cardvault.fabtcg.com/), with
  the release date of its product; the art treatment of each printing (extended, full or
  alternate art) and the tokens each card calls for come from FaBrary's
  [`@flesh-and-blood/cards`](https://www.npmjs.com/package/@flesh-and-blood/cards) package.
- `data/lang-<language>.json`: the official name, type line and text of every card printed in that
  language, and the type and keyword vocabulary derived from them.
- `data/precons.json`: the preconstructed decklists, from `tools/precons-source.json`.

`tools/precons-source.json` is kept by hand: one entry per deck, with the id of its page on FaBrary
(`fabrary.net/decks/<id>`, as listed by the `@flesh-and-blood/cards` package for each
preconstructed product), its name and one printing id per copy, as that page shows them. A new
preconstructed product appears in the **Precons** tab once its entry is added there. The other
files need nothing: new sets, printings and translations come with the daily rebuild.
`tools/scan-check.json` remembers which localized printings were found to only have the English
scan (they are left out), so that only new products are checked.

The workflow in `.github/workflows/deploy.yml` rebuilds this snapshot every day and at each push,
then publishes the site to the `gh-pages` branch (if a source is unreachable, the snapshot
committed here is published as it is).

## Technical notes

- Pure static HTML/CSS/JS, no backend. `i18n.js` must be loaded before `app.js`. PDF generation via
  [jsPDF](https://github.com/parallax/jsPDF).
- Card scans come from Legend Story Studios' image host. It does not allow cross-origin reads,
  which painting on a scan and putting it in a PDF both need, so scans are fetched through public
  image proxies (wsrv.nl, then others — tried in order). Thumbnails are loaded directly.
- Scans are 546 px wide: the translation overlay is painted on a larger copy, so the new text
  prints sharp.
- The interface is available in the six card languages (flag button at the top right, remembered
  in the browser). Translations live in `i18n.js`.
- Nothing is stored anywhere but the browser's local storage (interface language, source tab and
  print options).

## Legal

FaB Proxy Printer is in no way affiliated with Legend Story Studios. Legend Story Studios®, Flesh
and Blood™, and set names are trademarks of Legend Story Studios. Flesh and Blood characters,
cards, logos, and art are property of Legend Story Studios. Proxies are meant for playtesting and
casual play: they are not legal in sanctioned tournaments.
