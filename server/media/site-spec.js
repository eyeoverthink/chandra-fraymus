// Brief → site spec. A short brief (vertical, brand, locales, pages wanted, a few facts) becomes a complete, valid
// spec for server/media/site-builder.js without anyone writing 200 lines of JSON.
//
//   briefToSpec(brief, { imageDir, chat, strictTranslations })  → { spec, report }
//   translateSpec(spec, chat, { from })                         → fills missing locales, each cell { text, needsReview }
//   buildFromBrief(brief, { outDir, imageDir, chat, gate })     → briefToSpec + buildSite (+ the quality gate)
//
// Deterministic first: each vertical (hospitality, clinic, restaurant, professional, retail) has a starter whose copy
// ships in English, French and Spanish, so a brief in those languages builds and passes the gate with no model at all.
// Round 17: the hotel and clinic starters also ship in ar, ja, zh-Hans, zh-Hant, sw, pt, pt-BR, de, it, nl, vi, th, pl,
// uk and hi (site-starter-i18n.js, looked up by the English text), so only the brief's own free text waits for a model.
// A model (the model pool, when one answers: pass chat, or useModel: true) only does two things, both checked:
//   1. fillCopy: rewrite the default-locale copy strings for this brand (same keys, length-bounded, no new facts);
//      a rewritten string drops its other-language cells, so they are re-translated rather than left stale;
//   2. translateSpec: fill every locale cell that is missing (another language, or brief text given in one language),
//      marking each { text, needsReview: true }. The build passes and reports them, the CMS shows a review badge, and
//      strictTranslations: true makes the build refuse them until a person has edited (reviewed) each one.
// Without a model, a locale the starters do not cover stays missing and the build fails with the list of strings —
// never an English fallback.
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { buildSite, uiTable, claimsIn, copyPrompt, eachLocalised, cellText, isUntranslated, missingUiStrings, placeholderList, runQualityGate, SiteBuildError, UI_STRINGS } from './site-builder.js';
import { applyGeneratedPhotos, SITE_IMAGE_MODES, workerPainter } from './site-photos.js';
import { offlineMapArt, validGeo } from './site-map.js';
import { artPhoto, artSettingFor, clinicSetting, detectSetting, initialsOf, OUTDOOR_SETTINGS, propertySetting } from './site-art.js';
import { embeddingEvidence, localEmbedder, pickKind, scoreKinds } from './site-classify.js';
import { checkEmergencyNumber, countryCode, emergencyNumbersFor, emergencyText } from './emergency-numbers.js';
import { koParticles, LABELS_EXTRA, pickLocale } from './site-ui-strings.js';
import { CLINIC_COUNT, STARTER_I18N } from './site-starter-i18n.js';
import { pickZipTable } from './zip-centroids.js';
import { bidiFields, bidiMessage } from './bidi.js';
import { siteUrlNormal, siteUrlPlain, siteUrlProblem } from './public-url.js';
import { foldDigits } from './digits.js';
import { aliasProblems, placeNameProblems, placeNames } from './city-names.js';

const hashSeed = s => { let h = 2166136261; for (const ch of String(s || '')) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0; return h; };

export const VERTICALS = ['hospitality', 'clinic', 'restaurant', 'professional', 'retail'];
const VERTICAL_ALIASES = { hotel: 'hospitality', hotels: 'hospitality', 'hotel-group': 'hospitality', lodging: 'hospitality', healthcare: 'clinic', medical: 'clinic', clinics: 'clinic', health: 'clinic', food: 'restaurant', cafe: 'restaurant', services: 'professional', 'professional-services': 'professional', consulting: 'professional', law: 'professional', accounting: 'professional', shop: 'retail', store: 'retail', product: 'retail', products: 'retail' };
export const normaliseVertical = v => { const k = String(v || '').toLowerCase().trim(); return VERTICALS.includes(k) ? k : VERTICAL_ALIASES[k] || null; };

// ── small helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const slug = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const T = (en, fr, es) => ({ en, fr, es });
// round 18 review: a value may be an English starter line marked untranslated (see starterCell); filling one, or filling
// one into a template, gives a marked line too, so English never reaches a non-English page unmarked
const isMarked = x => isObj(x) && x.needsTranslation === true && typeof x.text === 'string';
const fill = (s, vars) => {
  let marked = isMarked(s);
  let out = String(marked ? s.text : s).replace(/\{(\w+)\}/g, (m, k) => { const v = vars[k]; if (v == null) return m; if (isMarked(v)) { marked = true; return v.text; } return String(v); });
  // round 19: a Korean particle written as a pair after a placeholder ("{brand}이(가)") follows the filled-in word
  if (/[가-힣]\)|\(으\)/u.test(out)) out = koParticles(out);
  return marked ? { text: out, needsTranslation: true, from: 'en' } : out;
};
const clip = (s, n) => String(s ?? '').slice(0, n);

/**
 * A starter phrase's text in one locale: its own cell (full tag first, see localeChain), else the round-17 starter table
 * (site-starter-i18n.js) or the round-11 label table, both keyed by the English text. undefined when none has it: a
 * Traditional Chinese locale never takes the Simplified (zh) line, and nothing falls back to English.
 */
const starterCell = (p, c) => pickLocale(p, c) ?? (p?.en != null ? pickLocale(STARTER_I18N[p.en], c) ?? pickLocale(LABELS_EXTRA[p.en], c) ?? englishFallback(p) : undefined);
/**
 * Round 18 review: on a site that serves no English (el / cs), a starter line with no text in a site locale used to be
 * dropped, so no English source was left to translate from, nothing was flagged and the build failed on empty cells.
 * While briefToSpec builds such a site (NO_ENGLISH), the line is the English text marked untranslated: the preview shows
 * it as [EN], publishProblems names its starter key, and translateSpec translates it when a model answers. Sites that
 * serve English keep the old path (translateSpec marks the missing cells from the English cell).
 */
const NO_ENGLISH = new AsyncLocalStorage();
/** On a site with no English: every site locale still missing in obj gets en() as a marked English line. */
const withEnglish = (obj, codes, en) => { if (NO_ENGLISH.getStore() !== true) return obj; for (const c of codes) if (obj[c] == null) obj[c] = { text: String(en()), needsTranslation: true, from: 'en' }; return obj; };
const englishFallback = p => (NO_ENGLISH.getStore() === true && typeof p.en === 'string' ? { text: p.en, needsTranslation: true, from: 'en' } : undefined);
/** A starter phrase { en, fr, es } with {vars} filled, keeping only the site's locales (others are left missing). */
function phrase(p, vars, codes) {
  const out = {};
  for (const c of codes) { const v = starterCell(p, c); if (v != null) out[c] = fill(v, vars); }
  return out;
}
/**
 * A counted phrase { <locale>: { one, few, many, other… } } for n, per locale: Intl.PluralRules picks the category,
 * falling back to "other" (and to "one" when n is 1 and the locale has no "one" form of its own). {n} is filled.
 */
export function plural(forms, n, codes, vars = {}) {
  const out = {};
  for (const c of codes) {
    const f = pickLocale(forms, c);
    if (!f) { if (NO_ENGLISH.getStore() === true && forms.en) { const e = forms.en; out[c] = { text: fill((n === 1 ? e.one : null) ?? e.other, { ...vars, n }), needsTranslation: true, from: 'en' }; } continue; }
    let cat = 'other';
    try { cat = new Intl.PluralRules(c).select(n); } catch { /* unknown tag: other */ }
    const s = f[cat] ?? (n === 1 ? f.one : null) ?? f.other;
    if (s != null) out[c] = fill(s, { ...vars, n });
  }
  return out;
}
/**
 * Brief text: an object is per locale already; a string is stored under the site locale it is written in (round 7:
 * an English tagline in a ja/en brief was filed as Japanese and shown as "[JA] …" on the English page), else under
 * the default locale. The other locales are then translated from it (or marked for translation without a model).
 */
function briefText(v, def, codes = [def]) {
  if (v == null || v === '') return null;
  if (isObj(v)) return { ...v };
  // round 21: text written in a language the site does not list (R21: an English tagline on an ar/fr/hy hotel site was
  // taken as the French text and shown on /fr/ unflagged) is that language's text in every locale, marked untranslated:
  // the owner's review list says "not translated", the page marks it lang="en", and publishing waits for a translation
  const foreign = foreignLang(String(v), codes);
  if (foreign) return Object.fromEntries(codes.map(c => [c, { text: String(v), needsTranslation: true, from: foreign }]));
  return { [detectLang(String(v), codes, def)]: String(v) };
}
/**
 * Round 21: the language a Latin-script string is clearly written in when that language is not one of the site's
 * locales (codes), else null. Clear: at least two function words or trade words of that language, and more than twice
 * as many as the best of the site's own languages scores (plus one).
 */
export function foreignLang(text, codes = []) {
  const s = String(text || '');
  const latin = (s.match(/[A-Za-zÀ-ɏ]/g) || []).length;
  if (latin < 6 || latin < s.replace(/[\s\p{P}\p{N}]/gu, '').length * 0.8) return null;
  const bases = new Set(codes.map(c => String(c).toLowerCase().split('-')[0]));
  const words = s.toLowerCase().match(/\p{L}+/gu) || [];
  const score = l => words.filter(w => FW[l]?.has(w)).length;
  const own = Math.max(0, ...[...bases].map(score));
  let best = null, top = 0;
  for (const l of Object.keys(FUNCTION_WORDS)) { if (bases.has(l)) continue; const n = score(l); if (n > top) { top = n; best = l; } }
  return best && top >= 2 && top >= own * 2 + 1 ? best : null;
}

// ── which of the site's languages a piece of brief text is written in (round 7) ─────────────────────────────────────
// Script first (kana → ja, Hangul → ko, Arabic, Hebrew, Greek, Cyrillic, Thai, Devanagari, Han), then, among the site's
// Latin-script languages, common function words. Only the site's own locales are candidates; with no clear winner
// the default locale keeps the text (the old behaviour). Deterministic and offline.
const SCRIPT_OF_LANG = { ja: 'jpan', zh: 'han', ko: 'hang', ar: 'arab', fa: 'arab', ur: 'arab', he: 'hebr', el: 'grek', ru: 'cyrl', uk: 'cyrl', bg: 'cyrl', sr: 'cyrl', mk: 'cyrl', th: 'thai', hi: 'deva', mr: 'deva', ne: 'deva' };
const SCRIPTS = [['jpan', /[぀-ヿ]/gu], ['hang', /[가-힯ᄀ-ᇿ]/gu], ['han', /[一-鿿㐀-䶿]/gu], ['arab', /[؀-ۿ]/gu], ['hebr', /[֐-׿]/gu], ['grek', /[Ͱ-Ͽ]/gu], ['cyrl', /[Ѐ-ӿ]/gu], ['thai', /[฀-๿]/gu], ['deva', /[ऀ-ॿ]/gu], ['latn', /[A-Za-zÀ-ɏḀ-ỿ]/gu]];
const FUNCTION_WORDS = {
  en: 'the and of to in on with for is are our your from by at an we you this that near edge each every',
  fr: 'le la les et des du au aux un une est sur avec pour dans nos vos chez bord où très',
  es: 'el la los las y del al un una es con para en nuestro nuestra junto cada muy',
  pt: 'o a os as e do da dos das um uma com para em no na nosso nossa é ao à cada muito',
  it: 'il lo gli e di del della dei con per un una è nel nella sul sulla ogni molto',
  de: 'der die das und mit für im am ein eine ist auf zum zur den dem des von bei unsere ihre jeden',
  nl: 'de het een en van met voor op aan bij ons onze is in elke',
  da: 'og i på med til af en et er vores hver',
  sv: 'och i på med till av en ett är vår varje',
  sw: 'na ya wa za kwa katika ni la cha vya pa mahali kila',
  tr: 've bir ile için bu da de en çok her',
  vi: 'và của tại cho với các những một là ở',
  ht: 'ak nan pou yon ki se lan sou',
  af: 'en die van met vir in op is ons elke',
  nb: 'og i på med til av en et er vår hver som for over ved fra',
  pl: 'i w na z do się jest dla od po przy nasz nasza każdy',
};
// round 8: short brief strings (an amenity, a tagline) often carry one or no function word ("Rooftop mezcal bar" in an
// es/en brief was filed as Spanish; "Twenty rooms above the Geirangerfjord." in an nb/en brief as Norwegian). Common
// words of the trade count too, and one clear point is enough when no other language scores any.
const LEXICON = {
  en: 'room rooms suite suites rooftop bar bicycles bicycle borrow pool cellar tastings tasting view views garden terrace breakfast free twenty twelve ten eight six five four three two one above under below beachfront beach resort horizon hot springs cedar baths tents tent edge vineyard vineyards mountains mountain house houses kept quietly well small family care clinic clinics doctor near quiet sea lake old town street walk walks open daily night nights wine estate lodge',
  es: 'habitación habitaciones doce diez ocho casona colonia bicicletas terraza piscina desayuno vistas playa cerca casa casas jardín bodega viñedos montaña noche noches clínica médico',
  fr: 'chambres chambre douze dix huit maison maisons terrasse piscine petit-déjeuner vue plage jardin vignes vignoble montagne nuit nuits clinique médecin lac',
  pt: 'quartos quarto doze dez casa casas terraço piscina café vista praia jardim vinhas montanha noite noites clínica médico',
  it: 'camere camera dodici dieci casa terrazza piscina colazione vista spiaggia giardino vigne montagna notte notti',
  de: 'zimmer zwölf zehn haus häuser terrasse frühstück blick strand garten berge nacht nächte praxis klinik',
  nl: 'kamers kamer twaalf tien huis huizen terras ontbijt uitzicht strand tuin nacht',
  nb: 'rom tjue tolv ti hus terrasse frokost utsikt strand hage fjell natt netter',
  af: 'kamers twaalf tien huis wingerde wynlandgoed berge nag',
  pl: 'pokoje pokój dwanaście dom taras śniadanie widok plaża ogród noc przychodnia lekarz',
};
const FW = Object.fromEntries(Object.entries(FUNCTION_WORDS).map(([k, v]) => [k, new Set([...v.split(' '), ...(LEXICON[k] || '').split(' ').filter(Boolean)])]));
FW.no = FW.nb; FW.nn = FW.nb;
// letters that point to one language among the site's Latin-script locales (half a point each, at most one point)
const LETTER_CUES = { es: /[ñ¿¡]/giu, pt: /[ãõ]/giu, de: /[ß]/giu, pl: /[ąćęłńśźż]/giu, nb: /[æøå]/giu, da: /[æøå]/giu, sv: /[åäö]/giu, tr: /[ğış]/giu };
/** The site locale (one of codes) a string is written in, or def when that is not clear. */
export function detectLang(text, codes = [], def = codes[0] || 'en') {
  const s = String(text || '');
  const counts = SCRIPTS.map(([k, re]) => [k, (s.match(re) || []).length]);
  const letters = counts.reduce((n, [, c]) => n + c, 0);
  if (!letters) return def;
  const jp = counts.find(([k]) => k === 'jpan')[1];
  let script = jp ? 'jpan' : counts.slice().sort((a, b) => b[1] - a[1])[0][0];
  const scriptOf = c => SCRIPT_OF_LANG[String(c).split('-')[0]] || 'latn';
  const fits = c => scriptOf(c) === script || (script === 'han' && scriptOf(c) === 'jpan');
  const cands = codes.filter(fits);
  if (!cands.length) return def;
  if (cands.length === 1) return cands[0];
  if (script !== 'latn') return cands.includes(def) ? def : cands[0];
  // several Latin-script locales: count function words; a clear winner (two or more, more than any other) wins
  const words = s.toLowerCase().match(/\p{L}+/gu) || [];
  const cue = c => { const re = LETTER_CUES[String(c).split('-')[0]]; return re ? Math.min(1, (s.match(re) || []).length * 0.5) : 0; };
  const score = c => words.filter(w => FW[String(c).split('-')[0]]?.has(w)).length + cue(c) + (String(c).startsWith('vi') ? (s.match(/[ăâđêôơư]/giu) || []).length : 0);
  const ranked = cands.map(c => [c, score(c)]).sort((a, b) => b[1] - a[1]);
  // a clear winner: two points ahead of nothing, or (round 8) one point when no other language scores at all
  if ((ranked[0][1] >= 2 && ranked[0][1] > ranked[1][1]) || (ranked[0][1] >= 1 && ranked[1][1] === 0)) return ranked[0][0];
  return cands.includes(def) ? def : ranked[0][0];
}
const regionName = (code, lang) => { try { return new Intl.DisplayNames([lang], { type: 'region' }).of(String(code).toUpperCase()) || code; } catch { return code; } };

// ── starter copy (en / fr / es) ──────────────────────────────────────────────────────────────────────────────────────
const PH = T('Placeholder image: {what}', 'Image provisoire : {what}', 'Imagen provisional: {what}');
// a var may itself be per-locale ({ en, fr, es }, e.g. the scene a picture shows): each locale takes its own
// (round 17: a per-locale var is looked up like a phrase; a locale where it is missing gets no alt, so it stays marked)
const alt = (what, vars, codes) => { const out0 = {}; for (const c of codes) { const v = Object.fromEntries(Object.entries(vars || {}).map(([k, x]) => [k, isObj(x) ? starterCell(x, c) : x])); if (Object.values(v).some(x => x === undefined)) continue; Object.assign(out0, phrase(what, v, [c])); } const w = out0; const out = {}; for (const c of codes) if (w[c] != null) out[c] = fill(phrase(PH, {}, [c])[c] ?? '', { what: w[c] }); return out; };

// what each setting's placeholder landscape shows (alt text matches the picture, not a stock sentence)
const SCENE = {
  alpine: T('a chalet below snow-capped mountains', 'un chalet au pied de montagnes enneigées', 'un chalet al pie de montañas nevadas'),
  coastal: T('a house above the sea, with cypress trees', 'une maison au-dessus de la mer, avec des cyprès', 'una casa sobre el mar, con cipreses'),
  city: T('a townhouse hotel on a city street', 'un hôtel de ville sur une rue animée', 'un hotel urbano en una calle de la ciudad'),
  desert: T('an adobe house among desert hills', 'une maison en adobe parmi les collines du désert', 'una casa de adobe entre colinas del desierto'),
  forest: T('a wooden lodge at the edge of a pine forest', 'un chalet en bois à l’orée d’une forêt de pins', 'un refugio de madera al borde de un pinar'),
  aegean: T('whitewashed houses and blue domes on a cliff above the sea', 'des maisons blanchies à la chaux et des dômes bleus sur une falaise au-dessus de la mer', 'casas encaladas y cúpulas azules sobre un acantilado junto al mar'),
  medina: T('an ochre riad with a minaret and date palms, mountains behind', 'un riad ocre avec un minaret et des palmiers dattiers, des montagnes à l’arrière-plan', 'un riad ocre con un alminar y palmeras datileras, con montañas al fondo'),
  canal: T('gabled canal houses along the water', 'des maisons à pignon au bord d’un canal', 'casas de canal con frontones junto al agua'),
  texture: T('soft light on plaster arches', 'une lumière douce sur des arches de plâtre', 'luz suave sobre arcos de yeso'),
  savanna: T('a canvas tent among acacia trees on a golden plain', 'une tente de toile parmi les acacias, sur une plaine dorée', 'una tienda de lona entre acacias, en una llanura dorada'),
  japan: T('a timber inn with a tiled roof, a red torii gate and maple trees', 'une auberge en bois au toit de tuiles, un torii rouge et des érables', 'una posada de madera con tejado de tejas, un torii rojo y arces'),
  eurocity: T('stone townhouses with iron balconies on a city street', 'des immeubles en pierre à balcons de fer forgé, sur une rue de la ville', 'casas de piedra con balcones de hierro en una calle de la ciudad'),
  // round 8
  vineyard: T('a white gabled farmhouse among rows of vines, mountains behind', 'une ferme blanche à pignon parmi les rangs de vigne, des montagnes à l’arrière-plan', 'una casa blanca con frontón entre hileras de viñas, con montañas al fondo'),
  fjord: T('a timber hotel above a fjord between steep cliffs, with a waterfall', 'un hôtel en bois au-dessus d’un fjord entre des falaises abruptes, avec une cascade', 'un hotel de madera sobre un fiordo entre acantilados, con una cascada'),
  // round 11
  heritage: T('ochre-walled houses with tiled roofs on a river, silk lanterns hanging over the water and wooden boats', 'des maisons aux murs ocre et aux toits de tuiles au bord d’une rivière, des lanternes de soie au-dessus de l’eau et des barques en bois', 'casas de muros ocres y tejados de tejas junto a un río, farolillos de seda sobre el agua y barcas de madera'),
  // round 9
  shore: T('a timber beach house above the sea, with dune grass and pines', 'une maison de plage en bois au-dessus de la mer, avec des oyats et des pins', 'una casa de playa de madera sobre el mar, con hierba de duna y pinos'),
  tropical: T('a thatched villa among palm trees and green rice terraces or a palm beach', 'une villa au toit de chaume parmi les cocotiers et les rizières en terrasses ou une plage de palmiers', 'una villa con techo de paja entre palmeras y arrozales en terrazas o una playa de palmeras'),
  volcanic: T('a turf-roofed hotel on a lava field, a steaming geothermal pool and a volcano behind', 'un hôtel au toit de gazon sur un champ de lave, un bassin géothermique fumant et un volcan à l’arrière-plan', 'un hotel con techo de césped sobre un campo de lava, una piscina geotérmica humeante y un volcán al fondo'),
  gulf: T('a beach resort with palms, glass towers on the skyline and a dhow on the water', 'un complexe en bord de plage avec des palmiers, des tours de verre à l’horizon et un boutre sur l’eau', 'un complejo junto a la playa con palmeras, torres de cristal en el horizonte y un dhow en el agua'),
};
const COMMON = {
  home: T('Home', 'Accueil', 'Inicio'),
  contactTitle: T('Contact', 'Contact', 'Contacto'),
  contactDesc: T('How to reach {brand}: address, telephone and email.', 'Comment joindre {brand} : adresse, téléphone et courriel.', 'Cómo contactar con {brand}: dirección, teléfono y correo electrónico.'),
  findUs: T('Find us', 'Nous trouver', 'Dónde estamos'),
  faq: T('Questions', 'Questions', 'Preguntas'),
  explore: T('Explore', 'Découvrir', 'Descubrir'),
};

const HOSP = {
  tagline: T('Small hotels, kept quietly well.', 'De petits hôtels, tenus avec soin et discrétion.', 'Pequeños hoteles, cuidados con discreción.'),
  subline: T('Hotels', 'Hôtels', 'Hoteles'),
  description: T('{brand} runs small hotels in {cities}.', '{brand} gère de petits hôtels à {cities}.', '{brand} gestiona pequeños hoteles en {cities}.'),
  homeDesc: T('{brand}: small hotels in {cities}. Rooms, suites and direct booking.', '{brand} : de petits hôtels à {cities}. Chambres, suites et réservation directe.', '{brand}: pequeños hoteles en {cities}. Habitaciones, suites y reserva directa.'),
  heroText: T('Choose a house, choose your dates, and we take care of the rest.', 'Choisissez une maison, vos dates, et nous nous occupons du reste.', 'Elija una casa y sus fechas; nosotros nos ocupamos del resto.'),
  heroCta: T('Check availability', 'Voir les disponibilités', 'Ver disponibilidad'),
  heroAlt: T('the terrace of a hotel above the sea at dusk', 'la terrasse d’un hôtel au-dessus de la mer au crépuscule', 'la terraza de un hotel sobre el mar al atardecer'),
  introTitle: T('A few houses, one way of keeping them', 'Quelques maisons, une même façon de les tenir', 'Pocas casas, una sola manera de cuidarlas'),
  introText: T('Each hotel is small enough that the people at the desk know your name. The rooms are quiet, the beds are good and breakfast is served until late.', 'Chaque hôtel est assez petit pour qu’on vous appelle par votre nom à la réception. Les chambres sont calmes, les lits confortables et le petit-déjeuner est servi tard.', 'Cada hotel es lo bastante pequeño para que en recepción sepan su nombre. Las habitaciones son tranquilas, las camas cómodas y el desayuno se sirve hasta tarde.'),
  hotelsTitle: T('Our hotels', 'Nos hôtels', 'Nuestros hoteles'),
  hotelsText: T('Book any of them directly, at the same rate as anywhere else.', 'Réservez chacun d’eux en direct, au même tarif qu’ailleurs.', 'Reserve cualquiera de ellos directamente, a la misma tarifa que en cualquier otro sitio.'),
  propertyText: T('A small hotel in {city}: {rooms} rooms and suites, breakfast and a quiet place to read.', 'Un petit hôtel à {city} : {rooms} chambres et suites, le petit-déjeuner et un endroit calme pour lire.', 'Un pequeño hotel en {city}: {rooms} habitaciones y suites, desayuno y un rincón tranquilo para leer.'),
  propertyAlt: T('the hotel in {city}, {scene}', 'l’hôtel de {city}, {scene}', 'el hotel de {city}, {scene}'),
  bookHere: T('Book this hotel', 'Réserver cet hôtel', 'Reservar este hotel'),
  roomsTitle: T('Rooms and suites', 'Chambres et suites', 'Habitaciones y suites'),
  roomsNav: T('Rooms', 'Chambres', 'Habitaciones'),
  roomsTeaser: T('A few of our rooms', 'Quelques-unes de nos chambres', 'Algunas de nuestras habitaciones'),
  roomsTeaserCta: T('All rooms and rates', 'Toutes les chambres et les tarifs', 'Todas las habitaciones y tarifas'),
  roomsDesc: T('Rooms and suites at {brand}: sizes, beds and rates from.', 'Chambres et suites de {brand} : surfaces, lits et tarifs à partir de.', 'Habitaciones y suites de {brand}: superficies, camas y tarifas desde.'),
  roomsHero: T('Where you will sleep', 'Où vous dormirez', 'Dónde dormirá'),
  roomsText: T('Every room has a good bed, blackout curtains and a desk. Rates are per room and night.', 'Chaque chambre a un bon lit, des rideaux occultants et un bureau. Les tarifs s’entendent par chambre et par nuit.', 'Todas las habitaciones tienen una buena cama, cortinas opacas y escritorio. Las tarifas son por habitación y noche.'),
  expTitle: T('Experiences', 'Expériences', 'Experiencias'),
  // round 8: names no amenity (R8: "Restaurante, spa y…" for a hotel with neither); the list on the page says what there is
  expDesc: T('What a stay at {brand} includes, and the small things that make it.', 'Ce que comprend un séjour chez {brand}, et les petites attentions qui le font.', 'Lo que incluye una estancia en {brand} y los pequeños detalles que la hacen.'),
  expHero: T('What you will find in every house', 'Ce que vous trouverez dans chaque maison', 'Lo que encontrará en cada casa'),
  amenTitle: T('In every hotel', 'Dans chaque hôtel', 'En todos los hoteles'),
  amen: [
    ['dining', T('Breakfast until late', 'Petit-déjeuner tardif', 'Desayuno hasta tarde'), T('Served until eleven, in the garden when the weather allows.', 'Servi jusqu’à onze heures, au jardin quand le temps le permet.', 'Se sirve hasta las once, en el jardín cuando el tiempo lo permite.')],
    ['spa', T('A small spa', 'Un petit spa', 'Un pequeño spa'), T('A treatment room and a sauna; book at the desk.', 'Une cabine de soins et un sauna ; réservez à la réception.', 'Una cabina de tratamientos y una sauna; reserve en recepción.')],
    ['concierge', T('A real concierge', 'Un vrai concierge', 'Un conserje de verdad'), T('Tables, boats and drivers, arranged before you arrive.', 'Tables, bateaux et chauffeurs, réservés avant votre arrivée.', 'Mesas, barcos y conductores, reservados antes de su llegada.')],
    ['wifi', T('Fast Wi-Fi', 'Wi-Fi rapide', 'Wi-Fi rápido'), T('In every room, at no charge.', 'Dans chaque chambre, sans supplément.', 'En todas las habitaciones, sin cargo.')],
  ],
  galleryTitle: T('A look inside', 'Un aperçu', 'Un vistazo'),
  galDining: T('a candle-lit dining room', 'une salle à manger aux chandelles', 'un comedor a la luz de las velas'),
  galSpa: T('an indoor pool in pale stone', 'une piscine intérieure en pierre claire', 'una piscina interior de piedra clara'),
  galRoom: T('a quiet room with a window onto the view', 'une chambre calme avec une fenêtre sur la vue', 'una habitación tranquila con una ventana a las vistas'),
  bookTitle: T('Book', 'Réserver', 'Reservar'),
  bookDesc: T('Check availability and book your stay at {brand}.', 'Vérifiez les disponibilités et réservez votre séjour chez {brand}.', 'Consulte la disponibilidad y reserve su estancia en {brand}.'),
  bookHero: T('Book your stay', 'Réservez votre séjour', 'Reserve su estancia'),
  bookSec: T('Choose a hotel and your dates', 'Choisissez un hôtel et vos dates', 'Elija un hotel y sus fechas'),
  bookSecOne: T('Choose your dates', 'Choisissez vos dates', 'Elija sus fechas'),
  bookNote: T('You will continue to our reservations partner to choose a rate. Nothing is charged on this page.', 'Vous continuerez chez notre partenaire de réservation pour choisir un tarif. Rien n’est débité sur cette page.', 'Continuará en la página de nuestro socio de reservas para elegir una tarifa. En esta página no se cobra nada.'),
  ctaTitle: T('Your dates, your house', 'Vos dates, votre maison', 'Sus fechas, su casa'),
  ctaText: T('The best rate is always the one on this site.', 'Le meilleur tarif est toujours celui de ce site.', 'La mejor tarifa es siempre la de esta web.'),
  faq: [
    [T('What time is check-in?', 'À quelle heure peut-on arriver ?', '¿A qué hora es la entrada?'), T('Rooms are ready from 3 pm; we keep your luggage if you arrive earlier.', 'Les chambres sont prêtes à partir de 15 h ; nous gardons vos bagages si vous arrivez plus tôt.', 'Las habitaciones están listas a partir de las 15:00; guardamos su equipaje si llega antes.')],
    [T('Can I cancel?', 'Puis-je annuler ?', '¿Puedo cancelar?'), T('Flexible rates can be cancelled free of charge until two days before arrival.', 'Les tarifs flexibles sont annulables sans frais jusqu’à deux jours avant l’arrivée.', 'Las tarifas flexibles se pueden cancelar sin coste hasta dos días antes de la llegada.')],
    [T('Are children welcome?', 'Les enfants sont-ils les bienvenus ?', '¿Se admiten niños?'), T('Yes. Cots are free; tell us their ages when you book.', 'Oui. Les lits bébé sont gratuits ; indiquez leur âge à la réservation.', 'Sí. Las cunas son gratuitas; indíquenos su edad al reservar.')],
  ],
  rooms: {
    classic: [T('Classic room', 'Chambre classique', 'Habitación clásica'), T('Calm and light, with a double or twin beds.', 'Calme et lumineuse, avec un grand lit ou deux lits.', 'Tranquila y luminosa, con cama doble o dos camas.'), 'room'],
    garden: [T('Garden room', 'Chambre côté jardin', 'Habitación al jardín'), T('Opens onto the garden; the quietest rooms in the house.', 'Ouvre sur le jardin ; les chambres les plus calmes de la maison.', 'Da al jardín; las habitaciones más tranquilas de la casa.'), 'garden'],
    // the sea is named only where the house is by the sea (seaSuite), else a plain suite
    suite: [T('Suite', 'Suite', 'Suite'), T('A bedroom and a separate sitting room.', 'Une chambre et un salon séparé.', 'Un dormitorio y un salón independiente.'), 'suite'],
    seaSuite: [T('Sea-view suite', 'Suite vue mer', 'Suite con vistas al mar'), T('A sitting room and a balcony over the water.', 'Un salon et un balcon au-dessus de l’eau.', 'Un salón y un balcón sobre el agua.'), 'suite'],
    city: [T('City suite', 'Suite côté ville', 'Suite con vistas a la ciudad'), T('A sitting room under the roofs, with a view of the old town.', 'Un salon sous les toits, avec vue sur la vieille ville.', 'Un salón bajo los tejados, con vistas al casco antiguo.'), 'suite'],
  },
  // round 6: a room type the brief names is kept as given (R6: "courtyard" became "Classic room"). Known words are
  // translated; any other word is title-cased in the brief's language and marked for translation elsewhere.
  roomWords: {
    courtyard: T('Courtyard room', 'Chambre côté patio', 'Habitación al patio'), superior: T('Superior room', 'Chambre supérieure', 'Habitación superior'),
    deluxe: T('Deluxe room', 'Chambre deluxe', 'Habitación deluxe'), standard: T('Standard room', 'Chambre standard', 'Habitación estándar'),
    double: T('Double room', 'Chambre double', 'Habitación doble'), twin: T('Twin room', 'Chambre à deux lits', 'Habitación con dos camas'),
    single: T('Single room', 'Chambre simple', 'Habitación individual'), family: T('Family room', 'Chambre familiale', 'Habitación familiar'),
    terrace: T('Terrace room', 'Chambre avec terrasse', 'Habitación con terraza'), balcony: T('Balcony room', 'Chambre avec balcon', 'Habitación con balcón'),
    'junior-suite': T('Junior suite', 'Suite junior', 'Junior suite'), 'sea-view': T('Sea-view room', 'Chambre vue mer', 'Habitación con vistas al mar'),
    pool: T('Pool room', 'Chambre côté piscine', 'Habitación junto a la piscina'), alpine: T('Alpine room', 'Chambre alpine', 'Habitación alpina'),
    loft: T('Loft', 'Loft', 'Loft'), studio: T('Studio', 'Studio', 'Estudio'), villa: T('Villa', 'Villa', 'Villa'), cave: T('Cave suite', 'Suite troglodyte', 'Suite cueva'),
    tent: T('Tent', 'Tente', 'Tienda'), 'family-tent': T('Family tent', 'Tente familiale', 'Tienda familiar'), tatami: T('Tatami room', 'Chambre tatami', 'Habitación de tatami'),
    'ocean-suite': T('Ocean suite', 'Suite océan', 'Suite océano'),
  },
  roomText: T('A room as described in the brief; add its beds, view and what makes it different.', 'Une chambre telle que décrite dans le brief ; précisez les lits, la vue et ce qui la distingue.', 'Una habitación tal como figura en el brief; añada las camas, las vistas y lo que la distingue.'),
  // round 6: one hotel is not "a few houses" (R6: Kyma, a single hotel, read "A few houses, one way of keeping them")
  one: {
    tagline: T('A small hotel, kept quietly well.', 'Un petit hôtel, tenu avec soin et discrétion.', 'Un pequeño hotel, cuidado con discreción.'),
    subline: T('Hotel', 'Hôtel', 'Hotel'),
    description: T('{brand} is a small hotel in {cities}.', '{brand} est un petit hôtel à {cities}.', '{brand} es un pequeño hotel en {cities}.'),
    descriptionNoCity: T('{brand} is a small hotel.', '{brand} est un petit hôtel.', '{brand} es un pequeño hotel.'),
    homeDesc: T('{brand}: a small hotel in {cities}. Rooms, suites and direct booking.', '{brand} : un petit hôtel à {cities}. Chambres, suites et réservation directe.', '{brand}: un pequeño hotel en {cities}. Habitaciones, suites y reserva directa.'),
    homeDescNoCity: T('{brand}: a small hotel. Rooms, suites and direct booking.', '{brand} : un petit hôtel. Chambres, suites et réservation directe.', '{brand}: un pequeño hotel. Habitaciones, suites y reserva directa.'),
    heroText: T('Choose your dates, and we take care of the rest.', 'Choisissez vos dates, et nous nous occupons du reste.', 'Elija sus fechas; nosotros nos ocupamos del resto.'),
    introTitle: T('One house, kept with care', 'Une maison, tenue avec soin', 'Una casa, cuidada con esmero'),
    introText: T('The hotel is small enough that the people at the desk know your name. The rooms are quiet, the beds are good and breakfast is served until late.', 'L’hôtel est assez petit pour qu’on vous appelle par votre nom à la réception. Les chambres sont calmes, les lits confortables et le petit-déjeuner est servi tard.', 'El hotel es lo bastante pequeño para que en recepción sepan su nombre. Las habitaciones son tranquilas, las camas cómodas y el desayuno se sirve hasta tarde.'),
    expHero: T('What you will find at the hotel', 'Ce que vous trouverez à l’hôtel', 'Lo que encontrará en el hotel'),
    amenTitle: T('At the hotel', 'À l’hôtel', 'En el hotel'),
    ctaTitle: T('Your dates, our house', 'Vos dates, notre maison', 'Sus fechas, nuestra casa'),
  },
  roomAlt: T('{room} at {property}', '{room} à {property}', '{room} en {property}'),
};

// Round 7: the kind of house decides its copy. The R7 audit found a Maasai Mara safari lodge described as a small hotel
// with "A small spa" and "Fast Wi-Fi". A safari camp, a ryokan and a spa each get their own sample copy (still marked
// placeholder where it states a fact), and no amenity is claimed unless the brief names it or the kind defines it as a
// sample to confirm: a spa or Wi-Fi only when the brief mentions one. brief.amenities (strings or { title, text,
// icon }) replaces the samples and is taken as given.
const KINDS = {
  safari: {
    subline: T('Safari camp', 'Camp de safari', 'Campamento de safari'),
    tagline: T('Days in the bush, nights under canvas.', 'Des journées dans la brousse, des nuits sous la toile.', 'Días en la sabana, noches bajo la lona.'),
    description: T('{brand} is a safari camp in {cities}.', '{brand} est un camp de safari à {cities}.', '{brand} es un campamento de safari en {cities}.'),
    descriptionNoCity: T('{brand} is a safari camp.', '{brand} est un camp de safari.', '{brand} es un campamento de safari.'),
    homeDesc: T('{brand}: a safari camp in {cities}. Where you stay, rates and direct booking.', '{brand} : un camp de safari à {cities}. Hébergement, tarifs et réservation directe.', '{brand}: un campamento de safari en {cities}. Alojamiento, tarifas y reserva directa.'),
    homeDescNoCity: T('{brand}: a safari camp. Where you stay, rates and direct booking.', '{brand} : un camp de safari. Hébergement, tarifs et réservation directe.', '{brand}: un campamento de safari. Alojamiento, tarifas y reserva directa.'),
    introTitle: T('A camp, not a hotel', 'Un camp, pas un hôtel', 'Un campamento, no un hotel'),
    introText: T('A small camp where the guides know the land and the people at camp know your name. Days follow the animals; evenings end by the fire.', 'Un petit camp où les guides connaissent le terrain et où l’équipe connaît votre nom. Les journées suivent les animaux ; les soirées se terminent près du feu.', 'Un campamento pequeño donde los guías conocen el terreno y el equipo sabe su nombre. Los días siguen a los animales; las noches terminan junto al fuego.'),
    roomsText: T('Each tent has a proper bed, its own bathroom and a veranda. Rates are per tent and night.', 'Chaque tente a un vrai lit, sa salle de bains et une véranda. Les tarifs s’entendent par tente et par nuit.', 'Cada tienda tiene una cama de verdad, baño propio y una terraza. Las tarifas son por tienda y noche.'),
    expDesc: T('What a day at {brand} looks like.', 'À quoi ressemble une journée chez {brand}.', 'Cómo es un día en {brand}.'),
    expHero: T('Your days at camp', 'Vos journées au camp', 'Sus días en el campamento'),
    amenTitle: T('At camp', 'Au camp', 'En el campamento'),
    amen: [
      ['car', T('Game drives with a guide', 'Safaris avec un guide', 'Safaris con guía'), T('Morning and afternoon drives in open vehicles.', 'Sorties le matin et l’après-midi en véhicule ouvert.', 'Salidas por la mañana y por la tarde en vehículo abierto.'), 'drives'],
      ['dining', T('Meals at camp', 'Repas au camp', 'Comidas en el campamento'), T('Breakfast, lunch and dinner, served in camp or out in the bush.', 'Petit-déjeuner, déjeuner et dîner, servis au camp ou dans la brousse.', 'Desayuno, comida y cena, en el campamento o en plena sabana.'), 'dining'],
      ['garden', T('Walks with a ranger', 'Marches avec un ranger', 'Caminatas con un guarda'), T('On foot with a ranger, to read tracks up close.', 'À pied avec un ranger, pour lire les traces de près.', 'A pie con un guarda, para leer las huellas de cerca.'), 'walks'],
      ['bar', T('Evenings by the fire', 'Soirées au coin du feu', 'Noches junto al fuego'), T('Drinks at sundown and stories from the day.', 'Un verre au coucher du soleil et les récits de la journée.', 'Una copa al atardecer y las historias del día.'), 'fire'],
    ],
    gallery: [['dining', T('a dining tent lit by lanterns', 'une tente-salle à manger éclairée aux lanternes', 'una tienda comedor iluminada con faroles')], ['exterior', T('the camp at the edge of the plain', 'le camp au bord de la plaine', 'el campamento al borde de la llanura')]],
    rooms: ['tent', 'family-tent'],
  },
  ryokan: {
    subline: T('Ryokan', 'Ryokan', 'Ryokan'),
    tagline: T('A ryokan, kept quietly well.', 'Un ryokan, tenu avec soin et discrétion.', 'Un ryokan, cuidado con discreción.'),
    description: T('{brand} is a ryokan in {cities}.', '{brand} est un ryokan à {cities}.', '{brand} es un ryokan en {cities}.'),
    descriptionNoCity: T('{brand} is a ryokan.', '{brand} est un ryokan.', '{brand} es un ryokan.'),
    homeDesc: T('{brand}: a ryokan in {cities}. Rooms, rates and direct booking.', '{brand} : un ryokan à {cities}. Chambres, tarifs et réservation directe.', '{brand}: un ryokan en {cities}. Habitaciones, tarifas y reserva directa.'),
    homeDescNoCity: T('{brand}: a ryokan. Rooms, rates and direct booking.', '{brand} : un ryokan. Chambres, tarifs et réservation directe.', '{brand}: un ryokan. Habitaciones, tarifas y reserva directa.'),
    introTitle: T('A Japanese inn, kept with care', 'Une auberge japonaise, tenue avec soin', 'Una posada japonesa, cuidada con esmero'),
    introText: T('The inn is small enough that the people who greet you know your name. Rooms are quiet, futons are laid out at night and dinner follows the season.', 'L’auberge est assez petite pour qu’on vous appelle par votre nom à l’accueil. Les chambres sont calmes, les futons sont installés le soir et le dîner suit la saison.', 'La posada es lo bastante pequeña para que quienes le reciben sepan su nombre. Las habitaciones son tranquilas, los futones se preparan por la noche y la cena sigue la temporada.'),
    roomsText: T('Rooms are laid out the Japanese way: tatami floors, futons made up in the evening and a low table. Rates are per room and night.', 'Les chambres sont aménagées à la japonaise : tatamis, futons préparés le soir et table basse. Les tarifs s’entendent par chambre et par nuit.', 'Las habitaciones son de estilo japonés: suelo de tatami, futones preparados por la noche y mesa baja. Las tarifas son por habitación y noche.'),
    expDesc: T('The inn, its rooms and the small things that make a stay at {brand}.', 'L’auberge, ses chambres et les petites attentions d’un séjour chez {brand}.', 'La posada, sus habitaciones y los pequeños detalles de una estancia en {brand}.'),
    expHero: T('What you will find at the inn', 'Ce que vous trouverez à l’auberge', 'Lo que encontrará en la posada'),
    amenTitle: T('At the inn', 'À l’auberge', 'En la posada'),
    amen: [
      ['spa', T('Hot-spring baths', 'Bains de source chaude', 'Baños termales'), T('Indoor and open-air baths; a private bath can be booked.', 'Bains intérieurs et en plein air ; un bain privé peut être réservé.', 'Baños interiores y al aire libre; se puede reservar un baño privado.'), 'onsen'],
      ['dining', T('Kaiseki dinner', 'Dîner kaiseki', 'Cena kaiseki'), T('Several small courses from the season, served in your room or the dining room.', 'Plusieurs petits plats de saison, servis en chambre ou en salle.', 'Varios platos pequeños de temporada, servidos en la habitación o en el comedor.'), 'dining'],
      ['key', T('Yukata and slippers', 'Yukata et chaussons', 'Yukata y zapatillas'), T('Laid out in your room for the baths and the evening.', 'Préparés dans votre chambre pour les bains et la soirée.', 'Preparados en su habitación para los baños y la noche.'), 'yukata'],
    ],
    gallery: [['dining', T('a low table set for a kaiseki dinner', 'une table basse dressée pour un dîner kaiseki', 'una mesa baja preparada para una cena kaiseki')], ['spa', T('a bath filled from a hot spring', 'un bain alimenté par une source chaude', 'un baño alimentado por una fuente termal')]],
    rooms: ['tatami', 'suite'],
  },
  // round 8: a wine estate with rooms (R8: a Franschhoek wine estate lodge was written as "Safari camp … Days follow the
  // animals"). Facts it cannot know (tastings, meals) are samples marked placeholder.
  wine: {
    subline: T('Wine estate', 'Domaine viticole', 'Finca vinícola'),
    tagline: T('Rooms among the vines.', 'Des chambres au milieu des vignes.', 'Habitaciones entre viñedos.'),
    description: T('{brand} is a wine estate with rooms in {cities}.', '{brand} est un domaine viticole avec chambres à {cities}.', '{brand} es una finca vinícola con habitaciones en {cities}.'),
    descriptionNoCity: T('{brand} is a wine estate with rooms.', '{brand} est un domaine viticole avec chambres.', '{brand} es una finca vinícola con habitaciones.'),
    homeDesc: T('{brand}: a wine estate with rooms in {cities}. Rooms, rates and direct booking.', '{brand} : un domaine viticole avec chambres à {cities}. Chambres, tarifs et réservation directe.', '{brand}: una finca vinícola con habitaciones en {cities}. Habitaciones, tarifas y reserva directa.'),
    homeDescNoCity: T('{brand}: a wine estate with rooms. Rooms, rates and direct booking.', '{brand} : un domaine viticole avec chambres. Chambres, tarifs et réservation directe.', '{brand}: una finca vinícola con habitaciones. Habitaciones, tarifas y reserva directa.'),
    introTitle: T('A working estate, a few rooms', 'Un domaine en activité, quelques chambres', 'Una finca en activo, pocas habitaciones'),
    introText: T('The rooms look over the vineyards, the people who make the wine are the people who welcome you, and the days follow the seasons of the vines.', 'Les chambres donnent sur les vignes, ceux qui font le vin sont ceux qui vous accueillent, et les journées suivent les saisons de la vigne.', 'Las habitaciones dan a los viñedos, quienes hacen el vino son quienes le reciben y los días siguen las estaciones de la viña.'),
    expDesc: T('The estate, the vines and the small things that make a stay at {brand}.', 'Le domaine, les vignes et les petites attentions d’un séjour chez {brand}.', 'La finca, las viñas y los pequeños detalles de una estancia en {brand}.'),
    expHero: T('Your days on the estate', 'Vos journées au domaine', 'Sus días en la finca'),
    amenTitle: T('On the estate', 'Au domaine', 'En la finca'),
    amen: [
      ['bar', T('Tastings in the cellar', 'Dégustations au chai', 'Catas en la bodega'), T('The estate’s wines, poured by the people who make them.', 'Les vins du domaine, servis par ceux qui les font.', 'Los vinos de la finca, servidos por quienes los elaboran.'), 'tastings'],
      ['garden', T('Walks through the vines', 'Promenades dans les vignes', 'Paseos entre las viñas'), T('Paths through the vineyards, with a map at the desk.', 'Des chemins à travers les vignes, avec une carte à l’accueil.', 'Senderos entre los viñedos, con un mapa en recepción.'), 'walks'],
      ['dining', T('Breakfast on the terrace', 'Petit-déjeuner en terrasse', 'Desayuno en la terraza'), T('Served looking over the vines when the weather allows.', 'Servi face aux vignes quand le temps le permet.', 'Se sirve frente a las viñas cuando el tiempo lo permite.'), 'breakfast'],
    ],
    gallery: [['dining', T('a long table set for a tasting', 'une longue table dressée pour une dégustation', 'una mesa larga preparada para una cata')], ['exterior', T('the estate among its vineyards', 'le domaine au milieu de ses vignes', 'la finca entre sus viñedos')]],
    rooms: ['garden', 'suite'],
  },
  spa: {
    subline: T('Spa', 'Spa', 'Spa'),
    description: T('{brand} is a spa in {cities}.', '{brand} est un spa à {cities}.', '{brand} es un spa en {cities}.'),
    descriptionNoCity: T('{brand} is a spa.', '{brand} est un spa.', '{brand} es un spa.'),
    homeDesc: T('{brand}: a spa in {cities}. Baths, treatments, rates and booking.', '{brand} : un spa à {cities}. Bains, soins, tarifs et réservation.', '{brand}: un spa en {cities}. Baños, tratamientos, tarifas y reserva.'),
    homeDescNoCity: T('{brand}: a spa. Baths, treatments, rates and booking.', '{brand} : un spa. Bains, soins, tarifs et réservation.', '{brand}: un spa. Baños, tratamientos, tarifas y reserva.'),
    introTitle: T('Warm, cold, rest', 'Chaud, froid, repos', 'Calor, frío, descanso'),
    introText: T('Move between hot baths, cold plunges and quiet rest areas at your own pace. The rooms are quiet and the day starts when you are ready.', 'Passez à votre rythme des bains chauds aux bains froids et aux aires de repos. Les chambres sont calmes et la journée commence quand vous êtes prêt.', 'Pase a su ritmo de los baños calientes a los fríos y a las zonas de descanso. Las habitaciones son tranquilas y el día empieza cuando usted quiera.'),
    expDesc: T('Baths, treatments and the small things that make a visit to {brand}.', 'Bains, soins et les petites attentions d’une visite chez {brand}.', 'Baños, tratamientos y los pequeños detalles de una visita a {brand}.'),
    amen: [
      ['spa', T('Hot and cold baths', 'Bains chauds et froids', 'Baños calientes y fríos'), T('Saunas, hot pools and cold plunges, open all day.', 'Saunas, bassins chauds et bains froids, ouverts toute la journée.', 'Saunas, piscinas calientes y baños fríos, abiertos todo el día.'), 'baths'],
      ['spa', T('Massages and treatments', 'Massages et soins', 'Masajes y tratamientos'), T('Book a treatment with your visit, or at the desk.', 'Réservez un soin avec votre visite ou à l’accueil.', 'Reserve un tratamiento con su visita o en recepción.'), 'treatments'],
      ['garden', T('Quiet rest areas', 'Aires de repos calmes', 'Zonas de descanso tranquilas'), T('Loungers, blankets and silence between the baths.', 'Chaises longues, plaids et silence entre deux bains.', 'Tumbonas, mantas y silencio entre baño y baño.'), 'rest'],
      ['dining', T('Light meals', 'Repas légers', 'Comidas ligeras'), T('Soups, salads and tea served through the day.', 'Soupes, salades et thé servis toute la journée.', 'Sopas, ensaladas y té durante todo el día.'), 'dining'],
    ],
  },
};
// keys phrased for one house: a group of safari camps keeps the group's copy for these
const KIND_ONE_ONLY = new Set(['tagline', 'description', 'descriptionNoCity', 'homeDesc', 'homeDescNoCity', 'introTitle', 'introText', 'expHero', 'amenTitle', 'subline']);
const textOfBrief = v => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? Object.values(v).map(textOfBrief).join(' ') : String(v));
/**
 * The kind of house a hospitality brief describes: 'safari', 'ryokan', 'wine', 'spa' or null (a hotel). brief.kind
 * wins. Round 8: every kind is scored over the brief (site-classify.js) and checked: safari copy only when the brief
 * says safari / game drive / wildlife (R8: a wine estate in South Africa became a "Safari camp"), spa only for a spa
 * not also called a hotel. The setting argument is no longer used (a savanna scene alone never makes a safari camp).
 */
export function hotelKind(brief = {}, _setting = null) { return pickKind(brief, scoreKinds(brief).scores); }

// round 9: the emergency line in the page's own language, always: the bundled phrase, else "<Emergency>: <number>"
// with the language's own word, else the number alone. Never an English sentence marked [EN] (R9: zh-SG and ms pages).
export const EMERGENCY_LABEL = { en: 'Emergency', fr: 'Urgence', es: 'Emergencia', de: 'Notruf', it: 'Emergenza', pt: 'Emergência', nl: 'Noodgeval', da: 'Nødopkald', sv: 'Nödnummer', nb: 'Nødnummer', no: 'Nødnummer', fi: 'Hätänumero', is: 'Neyðarnúmer', pl: 'Numer alarmowy', cs: 'Tísňová linka', hu: 'Segélyhívó', ro: 'Urgențe', el: 'Έκτακτη ανάγκη', tr: 'Acil', ar: 'الطوارئ', he: 'חירום', fa: 'اورژانس', ru: 'Экстренный вызов', uk: 'Екстрений виклик', zh: '紧急电话', 'zh-Hant': '緊急電話', ja: '緊急通報', ko: '응급 전화', vi: 'Cấp cứu', th: 'เหตุฉุกเฉิน', ms: 'Kecemasan', id: 'Darurat', tl: 'Tawag pang-emergency', fil: 'Tawag pang-emergency', ka: 'გადაუდებელი დახმარება', hi: 'आपातकाल', sw: 'Dharura', af: 'Noodgeval', ht: 'Ijans' };
export function emergencyLine(p, lang, number) {
  const tpl = pickLocale(p, lang);
  if (tpl != null) return fill(tpl, { emergency: number });
  const label = pickLocale(EMERGENCY_LABEL, lang);
  if (label) return `${label}: ${number}`;
  // round 18: never a bare number ("☎ 117" on the R18 fil pages said nothing about what the number is for). A language
  // with neither a phrase nor a label gets the English line marked untranslated: the preview shows it as [EN] and
  // publishing waits until a person (or the model pool) writes that language's line.
  return { text: p?.en != null ? fill(p.en, { emergency: number }) : `${EMERGENCY_LABEL.en}: ${number}`, needsTranslation: true, from: 'en' };
}
// round 9: sample prices in the brief's currency. The R9 audit found "Rp 240 / Rp 480 per night" for Bali villas: the
// starter's EUR-scale sample numbers were printed in IDR (about US$0.015). A sample price is now an EUR reference amount
// converted with an APPROXIMATE units-per-euro table (hand-written 2026-12-08 from typical recent rates, for sizing
// placeholder numbers only — never a quote) and rounded to two significant figures. A currency not in the table keeps
// the EUR number and the build report says so (samplePriceNote). Samples stay marked as such; publishing still waits.
export const UNITS_PER_EUR = { EUR: 1, USD: 1.08, GBP: 0.85, CHF: 0.95, JPY: 160, CNY: 7.8, HKD: 8.4, TWD: 35, KRW: 1450, SGD: 1.45, MYR: 5, IDR: 17000, THB: 38, VND: 27000, PHP: 62, INR: 90, LKR: 330, NPR: 145, AUD: 1.65, NZD: 1.8, CAD: 1.48, MXN: 19, BRL: 5.8, ARS: 1100, CLP: 1000, COP: 4300, PEN: 4, CRC: 560, DOP: 65, JMD: 170, XCD: 2.9, BBD: 2.16, BSD: 1.08, ZAR: 20, KES: 140, TZS: 2800, UGX: 4000, RWF: 1450, BWP: 14.7, NAD: 20, MAD: 10.8, EGP: 52, TND: 3.4, AED: 4, SAR: 4.05, QAR: 3.95, OMR: 0.42, BHD: 0.41, KWD: 0.33, JOD: 0.77, ILS: 4, TRY: 37, ISK: 150, NOK: 11.7, SEK: 11.4, DKK: 7.46, PLN: 4.3, CZK: 25, HUF: 395, RON: 5, BGN: 1.96, MVR: 16.6, SCR: 15, MUR: 50, FJD: 2.45, XPF: 119 };
const twoSig = n => { if (!(n > 0)) return n; const m = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1); return Math.round(n / m) * m; };
/** A sample amount given in EUR, in `currency` (approximate, rounded); unknown currencies keep the EUR number. */
export function samplePrice(eur, currency = 'EUR') {
  const rate = UNITS_PER_EUR[String(currency || 'EUR').toUpperCase()];
  return rate ? twoSig(eur * rate) : eur;
}
const CLINIC = {
  subline: T('Clinics', 'Centres de santé', 'Clínicas'),
  tagline: T('Care close to home, in {cityList}.', 'Des soins près de chez vous, à {cityList}.', 'Atención cerca de casa, en {cityList}.'),
  description: T('{brand} runs community clinics in {cityList}.', '{brand} gère des centres de santé à {cityList}.', '{brand} tiene clínicas comunitarias en {cityList}.'),
  homeDesc: T('{brand}: find a clinic, meet our clinicians and request an appointment.', '{brand} : trouvez un centre, découvrez nos praticiens et demandez un rendez-vous.', '{brand}: busque una clínica, conozca a nuestros profesionales y pida una cita.'),
  heroTitle: T('Care close to home', 'Des soins près de chez vous', 'Atención cerca de casa'),
  heroText: T('Family medicine, pediatrics and more, in {langList}.', 'Médecine générale, pédiatrie et plus, en {langList}.', 'Medicina familiar, pediatría y más, en {langList}.'),
  heroTextSvc: T('{services}, in {langList}.', '{services}, en {langList}.', '{services}, en {langList}.'),
  // round 8: with no services in the brief the hero names none (R8: a dermatology group read "Family medicine,
  // pediatrics and more"); the services a clinic offers come only from the brief
  heroTextNone: T('Appointments in {langList}.', 'Rendez-vous en {langList}.', 'Citas en {langList}.'),
  heroAlt: T('a clinic building on a sunny street', 'un centre de santé dans une rue ensoleillée', 'un edificio de clínica en una calle soleada'),
  request: T('Request an appointment', 'Demander un rendez-vous', 'Pedir una cita'),
  // plural forms per locale (Intl.PluralRules categories): R6 found "Un equipo, 1 clínicas"
  introTitle: { en: { one: 'One team, one clinic', other: 'One team, {n} clinics' }, fr: { one: 'Une équipe, un centre', other: 'Une équipe, {n} centres' }, es: { one: 'Un equipo, una clínica', other: 'Un equipo, {n} clínicas' }, ...CLINIC_COUNT },
  introText: T('Your record follows you between our clinics, so you can visit whichever is closest.', 'Votre dossier vous suit d’un centre à l’autre : allez dans celui qui est le plus proche.', 'Su expediente le acompaña entre nuestras clínicas, así que puede ir a la que le quede más cerca.'),
  introTextOne: T('Your record stays with the team that knows you, so each visit picks up where the last one left off.', 'Votre dossier reste auprès de l’équipe qui vous connaît : chaque visite reprend là où la précédente s’est arrêtée.', 'Su expediente se queda con el equipo que le conoce, así cada visita continúa donde terminó la anterior.'),
  findClinic: T('Find a clinic', 'Trouver un centre', 'Buscar una clínica'),
  findSlug: T('find-a-clinic', 'trouver-un-centre', 'buscar-clinica'),
  findDesc: T('Addresses, opening hours and services of every {brand} clinic. Sort them by distance from your ZIP code.', 'Adresses, horaires et services de chaque centre {brand}. Triez-les par distance depuis votre code postal.', 'Direcciones, horarios y servicios de todas las clínicas de {brand}. Ordénelas por distancia desde su código postal.'),
  findDescPostal: T('Addresses, opening hours and services of every {brand} clinic. Sort them by distance from your postal code.', 'Adresses, horaires et services de chaque centre {brand}. Triez-les par distance depuis votre code postal.', 'Direcciones, horarios y servicios de todas las clínicas de {brand}. Ordénelas por distancia desde su código postal.'),
  findDescNoSort: T('Addresses, opening hours and services of every {brand} clinic.', 'Adresses, horaires et services de chaque centre {brand}.', 'Direcciones, horarios y servicios de todas las clínicas de {brand}.'),
  ourClinics: T('Our clinics', 'Nos centres', 'Nuestras clínicas'),
  clinicsTeaser: T('Our clinics and opening hours', 'Nos centres et leurs horaires', 'Nuestras clínicas y sus horarios'),
  allClinics: T('Addresses, services and directions', 'Adresses, services et itinéraires', 'Direcciones, servicios y cómo llegar'),
  teamTeaser: T('Some of our clinicians', 'Quelques-uns de nos praticiens', 'Algunos de nuestros profesionales'),
  allClinicians: T('Meet the whole team', 'Toute l’équipe', 'Todo el equipo'),
  clinicAlt: T('the {name} clinic', 'le centre {name}', 'la clínica {name}'),
  hereCta: T('Request an appointment here', 'Prendre rendez-vous ici', 'Pedir cita aquí'),
  clinicians: T('Our clinicians', 'Nos praticiens', 'Nuestros profesionales'),
  cliniciansSlug: T('our-clinicians', 'nos-praticiens', 'profesionales'),
  cliniciansDesc: T('Meet the doctors and nurse practitioners of {brand}: specialties, languages and clinics.', 'Découvrez les médecins et infirmiers de {brand} : spécialités, langues et centres.', 'Conozca a los médicos y enfermeros de {brand}: especialidades, idiomas y clínicas.'),
  team: T('Meet the team', 'L’équipe', 'Conozca al equipo'),
  portraitAlt: T('the initials of {name}', 'les initiales de {name}', 'las iniciales de {name}'),
  withCta: T('Request a visit with {name}', 'Demander un rendez-vous avec {name}', 'Pedir cita con {name}'),
  requestSlug: T('request-an-appointment', 'demander-un-rendez-vous', 'pedir-una-cita'),
  requestDesc: T('Ask {brand} for an appointment. We reply within one working day.', 'Demandez un rendez-vous à {brand}. Nous répondons sous un jour ouvré.', 'Pida una cita a {brand}. Respondemos en un día hábil.'),
  requestSec: T('Tell us how to reach you', 'Dites-nous comment vous joindre', 'Díganos cómo contactarle'),
  requestText: T('We will call or email you to agree a time.', 'Nous vous appellerons ou vous écrirons pour convenir d’un horaire.', 'Le llamaremos o escribiremos para acordar una hora.'),
  notice: { de: 'Bitte nennen Sie keine Symptome, Diagnosen oder andere medizinische Angaben. Wir verwenden Ihre Angaben nur, um Ihren Besuch zu planen; unser Terminteam antwortet innerhalb eines Werktags. Im Notfall rufen Sie {emergency} an.', pt: 'Não inclua sintomas, diagnósticos ou outros dados médicos. Usamos o que envia apenas para marcar a sua consulta; a nossa equipa de marcações responde no prazo de um dia útil. Em caso de emergência, ligue {emergency}.', it: 'Non indichi sintomi, diagnosi o altri dati medici. Usiamo ciò che invia solo per organizzare la visita; il nostro team appuntamenti risponde entro un giorno lavorativo. In caso di emergenza, chiami il {emergency}.', nl: 'Vermeld geen klachten, diagnoses of andere medische gegevens. We gebruiken wat u stuurt alleen om uw bezoek te plannen; ons afsprakenteam reageert binnen één werkdag. Bel bij een noodgeval {emergency}.', ...T('Please do not include symptoms, diagnoses or other medical details. We use what you send only to arrange your visit, and our scheduling team replies within one working day. In an emergency, call {emergency}.', 'N’indiquez ni symptômes, ni diagnostic, ni autre information médicale. Nous utilisons ces informations uniquement pour organiser votre visite ; notre équipe répond sous un jour ouvré. En cas d’urgence, appelez le {emergency}.', 'No incluya síntomas, diagnósticos ni otros datos médicos. Usamos lo que envía solo para organizar su visita; nuestro equipo de citas responde en un día hábil. En caso de emergencia, llame al {emergency}.'), zh: '请勿填写症状、诊断或其他医疗信息。您提交的内容仅用于安排就诊；我们的预约团队会在一个工作日内回复。如遇紧急情况，请拨打 {emergency}。', 'zh-Hant': '請勿填寫症狀、診斷或其他醫療資訊。您送出的內容僅用於安排看診；我們的預約團隊會在一個工作天內回覆。如遇緊急情況，請撥打 {emergency}。', ms: 'Jangan sertakan simptom, diagnosis atau butiran perubatan lain. Kami menggunakan maklumat yang anda hantar hanya untuk mengatur lawatan anda; pasukan temu janji kami akan membalas dalam satu hari bekerja. Jika ini kecemasan, hubungi {emergency}.', id: 'Jangan cantumkan gejala, diagnosis, atau informasi medis lainnya. Kami hanya menggunakan data yang Anda kirim untuk mengatur kunjungan Anda; tim janji temu kami akan membalas dalam satu hari kerja. Dalam keadaan darurat, hubungi {emergency}.', is: 'Vinsamlegast tilgreindu ekki einkenni, greiningar eða aðrar læknisfræðilegar upplýsingar. Við notum það sem þú sendir eingöngu til að skipuleggja heimsóknina; tímabókunarteymið okkar svarar innan eins virks dags. Í neyðartilvikum skaltu hringja í {emergency}.', ja: '症状、診断、その他の医療情報は記入しないでください。送信された内容は予約の調整にのみ使用し、予約担当が1営業日以内にご連絡します。緊急の場合は {emergency} に電話してください。', ko: '증상, 진단 또는 기타 의료 정보는 적지 마세요. 보내 주신 내용은 진료 일정을 잡는 데에만 사용하며, 예약 담당자가 영업일 기준 1일 이내에 답변드립니다. 응급 상황이면 {emergency}번으로 전화하세요.', ar: 'يُرجى عدم ذكر الأعراض أو التشخيصات أو أي معلومات طبية أخرى. نستخدم ما ترسله فقط لترتيب زيارتك، ويرد فريق المواعيد خلال يوم عمل واحد. في حالة الطوارئ، اتصل بالرقم {emergency}.', tr: 'Lütfen belirti, teşhis veya başka tıbbi bilgi yazmayın. Gönderdiklerinizi yalnızca ziyaretinizi planlamak için kullanırız; randevu ekibimiz bir iş günü içinde yanıt verir. Acil bir durumda {emergency} numarasını arayın.', sw: 'Tafadhali usiandike dalili, utambuzi au taarifa nyingine za kitabibu. Tunatumia unachotuma kupanga ziara yako tu; timu yetu ya miadi itajibu ndani ya siku moja ya kazi. Ikiwa ni dharura, piga simu {emergency}.', vi: 'Vui lòng không ghi triệu chứng, chẩn đoán hay thông tin y tế khác. Chúng tôi chỉ dùng thông tin bạn gửi để sắp xếp lịch khám; nhóm đặt lịch sẽ phản hồi trong vòng một ngày làm việc. Trong trường hợp khẩn cấp, hãy gọi {emergency}.', el: 'Μην αναφέρετε συμπτώματα, διαγνώσεις ή άλλα ιατρικά στοιχεία. Χρησιμοποιούμε όσα στέλνετε μόνο για να κανονίσουμε την επίσκεψή σας· η ομάδα ραντεβού απαντά μέσα σε μία εργάσιμη ημέρα. Σε περίπτωση έκτακτης ανάγκης, καλέστε το {emergency}.', da: 'Skriv ikke symptomer, diagnoser eller andre helbredsoplysninger. Vi bruger det, du sender, udelukkende til at planlægge dit besøg; vores booking svarer inden for én hverdag. Ring {emergency} ved en nødsituation.', af: 'Moet asseblief nie simptome, diagnoses of ander mediese besonderhede insluit nie. Ons gebruik wat jy stuur net om jou besoek te reël; ons afsprakespan antwoord binne een werksdag. Bel {emergency} in ’n noodgeval.', ht: 'Tanpri pa mete sentòm, dyagnostik oswa lòt enfòmasyon medikal. Nou itilize sa ou voye a sèlman pou n òganize vizit ou; ekip randevou nou an ap reponn nan yon jou travay. Si se yon ijans, rele {emergency}.',
    // round 11: th, pl, uk, hi (to be read by a native speaker)
    th: 'โปรดอย่าระบุอาการ การวินิจฉัย หรือข้อมูลทางการแพทย์อื่น ๆ เราใช้ข้อมูลที่คุณส่งเพื่อจัดนัดหมายเท่านั้น และทีมนัดหมายของเราจะตอบกลับภายในหนึ่งวันทำการ หากเป็นเหตุฉุกเฉิน โทร {emergency}', pl: 'Nie podawaj objawów, diagnoz ani innych informacji medycznych. Dane, które wyślesz, wykorzystamy wyłącznie do zaplanowania wizyty; nasz zespół rejestracji odpowie w ciągu jednego dnia roboczego. W nagłym wypadku zadzwoń pod numer {emergency}.', uk: 'Не вказуйте симптоми, діагнози чи інші медичні дані. Ми використовуємо надіслане вами лише для планування візиту; наша команда запису відповість протягом одного робочого дня. У разі невідкладної ситуації телефонуйте за номером {emergency}.', hi: 'कृपया लक्षण, निदान या अन्य चिकित्सा जानकारी न लिखें। आप जो भेजते हैं उसका उपयोग हम केवल आपकी विज़िट तय करने के लिए करते हैं; हमारी अपॉइंटमेंट टीम एक कार्यदिवस के भीतर उत्तर देती है। आपात स्थिति में {emergency} पर कॉल करें।' },
  consent: T('I agree that {brand} may contact me about this request.', 'J’accepte que {brand} me contacte au sujet de cette demande.', 'Acepto que {brand} me contacte sobre esta solicitud.'),
  privacyTitle: T('Privacy notice', 'Politique de confidentialité', 'Aviso de privacidad'),
  privacySlug: T('privacy', 'confidentialite', 'privacidad'),
  privacyDesc: T('How {brand} uses what you send through this website.', 'Comment {brand} utilise ce que vous envoyez via ce site.', 'Cómo usa {brand} lo que envía a través de esta web.'),
  privacySec: T('What we collect and why', 'Ce que nous recueillons et pourquoi', 'Qué recogemos y por qué'),
  privacyBody: T('The appointment form collects your name, how to reach you and when you would like to come. We use it only to arrange your visit and delete requests that did not lead to a visit after 90 days.','Le formulaire de rendez-vous recueille votre nom, vos coordonnées et vos disponibilités. Nous les utilisons uniquement pour organiser votre visite et supprimons après 90 jours les demandes qui n’ont pas abouti.','El formulario de citas recoge su nombre, cómo contactarle y cuándo desea venir. Lo usamos solo para organizar su visita y borramos a los 90 días las solicitudes que no terminaron en cita.'),
  // round 7: the emergency line in more languages, so a visitor reads the right number in their own language without
  // a model (de, pt, it, nl written with confidence; ja, tr, sw, vi should be read by a native speaker)
  footerNote: { ...T('If this is an emergency, call {emergency}.', 'En cas d’urgence, appelez le {emergency}.', 'Si es una emergencia, llame al {emergency}.'), de: 'Im Notfall rufen Sie {emergency} an.', pt: 'Em caso de emergência, ligue {emergency}.', it: 'In caso di emergenza, chiami il {emergency}.', nl: 'Bel bij een noodgeval {emergency}.', ja: '緊急の場合は {emergency} に電話してください。', tr: 'Acil bir durumda {emergency} numarasını arayın.', sw: 'Ikiwa ni dharura, piga simu {emergency}.', vi: 'Trong trường hợp khẩn cấp, hãy gọi {emergency}.',
    // round 9: the R9 audit found "[EN] If this is an emergency, call 995." on zh-SG and ms pages. Every language with
    // interface strings now has the line (zh, ms, id, is, ar, ko, el, da, af, ht; ms, id, is, ht, af to be read by a
    // native speaker); any other language gets the number with a localized "Emergency" label (EMERGENCY_LABEL) or the
    // number alone, never English (emergencyLine below).
    zh: '如遇紧急情况，请拨打 {emergency}。', 'zh-Hant': '如遇緊急情況，請撥打 {emergency}。', ms: 'Jika ini kecemasan, hubungi {emergency}.', id: 'Dalam keadaan darurat, hubungi {emergency}.', is: 'Í neyðartilvikum skaltu hringja í {emergency}.',
    ar: 'في حالة الطوارئ، اتصل بالرقم {emergency}.', ko: '응급 상황이면 {emergency}번으로 전화하세요.', el: 'Σε περίπτωση έκτακτης ανάγκης, καλέστε το {emergency}.', da: 'Ring {emergency} ved en nødsituation.', af: 'Bel {emergency} in ’n noodgeval.', ht: 'Si se yon ijans, rele {emergency}.',
    // round 11: th, pl, uk, hi (to be read by a native speaker; see the note in site-ui-strings.js)
    th: 'หากเป็นเหตุฉุกเฉิน โทร {emergency}', pl: 'W nagłym wypadku zadzwoń pod numer {emergency}.', uk: 'У разі невідкладної ситуації телефонуйте за номером {emergency}.', hi: 'आपात स्थिति में {emergency} पर कॉल करें।' },
  services: {
    family: [T('Family medicine', 'Médecine générale', 'Medicina familiar'), 'PrimaryCare'],
    pediatrics: [T('Pediatrics', 'Pédiatrie', 'Pediatría'), 'Pediatric'],
    womens: [T('Women’s health', 'Santé des femmes', 'Salud de la mujer'), 'Gynecologic'],
    behavioral: [T('Behavioral health', 'Santé mentale', 'Salud mental'), 'Psychiatric'],
    vaccines: [T('Vaccinations', 'Vaccinations', 'Vacunas'), null],
    lab: [T('Lab tests', 'Analyses', 'Análisis clínicos'), 'LaboratoryScience'],
    dental: [T('Dental care', 'Soins dentaires', 'Odontología'), 'Dentistry'],
    dermatology: [T('Dermatology', 'Dermatologie', 'Dermatología'), 'Dermatology'],
  },
  bios: {
    family: T('Family clinician seeing patients of every age, with a special interest in preventive care.', 'Praticien de médecine générale qui suit des patients de tout âge, avec un intérêt particulier pour la prévention.', 'Profesional de medicina familiar que atiende a pacientes de todas las edades, con especial interés en la prevención.'),
    pediatrics: T('Pediatrician caring for children from birth to 18.', 'Pédiatre qui suit les enfants de la naissance à 18 ans.', 'Pediatra que atiende a niños desde el nacimiento hasta los 18 años.'),
    womens: T('Women’s health from adolescence to menopause, including prenatal care.', 'Santé des femmes de l’adolescence à la ménopause, y compris le suivi de grossesse.', 'Salud de la mujer desde la adolescencia hasta la menopausia, incluido el control prenatal.'),
    behavioral: T('Short-term therapy and help finding longer-term care.', 'Thérapie brève et aide pour trouver un suivi à plus long terme.', 'Terapia breve y ayuda para encontrar atención a largo plazo.'),
    dental: T('General dentistry for children and adults.', 'Soins dentaires pour enfants et adultes.', 'Odontología general para niños y adultos.'),
    dermatology: T('Dermatologist for skin, hair and nail conditions in adults and children.', 'Dermatologue pour les affections de la peau, des cheveux et des ongles, chez l’adulte et l’enfant.', 'Dermatóloga para afecciones de la piel, el cabello y las uñas en adultos y niños.'),
    lab: T('Runs the clinic laboratory.', 'Responsable du laboratoire du centre.', 'Responsable del laboratorio de la clínica.'),
    vaccines: T('Runs the vaccination clinic.', 'Responsable des vaccinations.', 'Responsable de vacunación.'),
  },
  faq: [
    [T('Do I need to be a patient already?', 'Faut-il déjà être patient ?', '¿Necesito ser paciente ya?'), T('No. Choose “{visitNew}” on the form and we will help you register.', 'Non. Choisissez « {visitNew} » dans le formulaire et nous vous aiderons à vous inscrire.', 'No. Elija «{visitNew}» en el formulario y le ayudaremos a registrarse.')],
    [T('Which languages do you speak?', 'Quelles langues parlez-vous ?', '¿Qué idiomas hablan?'), T('Every clinic can see you in {langList}. Each clinician’s languages are on their profile.', 'Chaque centre vous reçoit en {langList}. Les langues de chaque praticien figurent sur sa fiche.', 'Todas las clínicas le atienden en {langList}. Los idiomas de cada profesional aparecen en su ficha.')],
  ],
};
/** The clinic starter phrases (tests read the bundled footer line and request notice from it). */
export const CLINIC_STARTER = CLINIC;
// round 18: the emergency lines in Georgian, Russian and Filipino (R18: Tbilisi ka/ru, Manila fil)
Object.assign(CLINIC.footerNote, { ka: 'გადაუდებელი შემთხვევისას დარეკეთ {emergency}-ზე.', ru: 'В экстренном случае звоните {emergency}.', fil: 'Kung ito ay emergency, tumawag sa {emergency}.' });
Object.assign(CLINIC.notice, {
  ka: 'გთხოვთ, ნუ მიუთითებთ სიმპტომებს, დიაგნოზებს ან სხვა სამედიცინო ინფორმაციას. გამოგზავნილს მხოლოდ ვიზიტის მოსაწყობად ვიყენებთ; ჩვენი ჩაწერის გუნდი ერთი სამუშაო დღის განმავლობაში გიპასუხებთ. გადაუდებელი შემთხვევისას დარეკეთ {emergency}-ზე.',
  ru: 'Пожалуйста, не указывайте симптомы, диагнозы и другие медицинские сведения. Мы используем отправленное только для организации визита; наша команда записи ответит в течение одного рабочего дня. В экстренном случае звоните {emergency}.',
  fil: 'Huwag isama ang mga sintomas, diagnosis o iba pang detalyeng medikal. Ginagamit lang namin ang ipinadala mo para ayusin ang iyong pagbisita, at sumasagot ang aming scheduling team sa loob ng isang araw ng trabaho. Kung ito ay emergency, tumawag sa {emergency}.',
});
// round 20: the emergency lines in Hebrew, Tamil and isiZulu (af had them; written by the builder, native review
// recommended for all four)
Object.assign(CLINIC.footerNote, { he: 'במקרה חירום, יש להתקשר ל־{emergency}.', ta: 'அவசர நிலையில் {emergency} என்ற எண்ணை அழைக்கவும்.', zu: 'Uma kuyisimo esiphuthumayo, shayela {emergency}.' });
Object.assign(CLINIC.notice, {
  he: 'נא לא לכתוב תסמינים, אבחנות או פרטים רפואיים אחרים. אנחנו משתמשים במה שנשלח רק כדי לתאם את הביקור, וצוות התורים שלנו עונה בתוך יום עבודה אחד. במקרה חירום, יש להתקשר ל־{emergency}.',
  ta: 'அறிகுறிகள், நோயறிதல்கள் அல்லது பிற மருத்துவ விவரங்களைச் சேர்க்க வேண்டாம். நீங்கள் அனுப்புவதை உங்கள் வருகையை ஏற்பாடு செய்ய மட்டுமே பயன்படுத்துகிறோம்; எங்கள் சந்திப்புக் குழு ஒரு வேலை நாளுக்குள் பதிலளிக்கும். அவசர நிலையில் {emergency} என்ற எண்ணை அழைக்கவும்.',
  zu: 'Sicela ungafaki izimpawu, ukuxilongwa noma eminye imininingwane yezempilo. Lokho okuthumelayo sikusebenzisela kuphela ukuhlela ukuvakasha kwakho, futhi ithimba lethu lokubhuka liphendula phakathi kosuku olulodwa lokusebenza. Uma kuyisimo esiphuthumayo, shayela {emergency}.',
});
Object.assign(EMERGENCY_LABEL, { ta: 'அவசர உதவி', zu: 'Isimo esiphuthumayo' });
// Round 18: the emergency number check lives in emergency-numbers.js (shared with publishProblems, which re-runs it on
// the current clinics at publish time); re-exported here for callers of the starter.
export { checkEmergencyNumber };
// round 17: common spellings of the starter's service keys (R17: a brief's "vaccinations" was kept as literal text and
// shown as "[PT-PT] vaccinations" on the English page); anything else is still named as the brief wrote it
const SERVICE_ALIASES = { vaccination: 'vaccines', vaccinations: 'vaccines', immunizations: 'vaccines', immunisations: 'vaccines', pediatric: 'pediatrics', paediatrics: 'pediatrics', paediatric: 'pediatrics', women: 'womens', 'womens-health': 'womens', 'women’s-health': 'womens', "women's-health": 'womens', 'mental-health': 'behavioral', behavioural: 'behavioral', labs: 'lab', laboratory: 'lab', 'lab-tests': 'lab', dentistry: 'dental', 'family-medicine': 'family', 'primary-care': 'family', 'general-practice': 'family' };
export const serviceKeyOf = k => { if (typeof k !== 'string') return k; const n = k.toLowerCase().trim().replace(/[\s_]+/g, '-'); return CLINIC.services[n] ? n : SERVICE_ALIASES[n] || k; };
const HOURS = {
  weekdays: [{ days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '08:00', closes: '17:00' }],
  extended: [{ days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '07:00', closes: '19:00' }, { days: ['Saturday'], opens: '09:00', closes: '13:00' }],
  saturday: [{ days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '08:00', closes: '17:00' }, { days: ['Saturday'], opens: '09:00', closes: '13:00' }],
};

const REST = {
  subline: T('Restaurant', 'Restaurant', 'Restaurante'),
  tagline: T('Seasonal cooking in {city}.', 'Une cuisine de saison à {city}.', 'Cocina de temporada en {city}.'),
  description: T('{brand} is a restaurant in {city}.', '{brand} est un restaurant à {city}.', '{brand} es un restaurante en {city}.'),
  homeDesc: T('{brand}, {city}: seasonal menu, opening hours and reservations.', '{brand}, {city} : carte de saison, horaires et réservations.', '{brand}, {city}: carta de temporada, horarios y reservas.'),
  heroText: T('Lunch and dinner from Tuesday to Saturday.', 'Déjeuner et dîner du mardi au samedi.', 'Comidas y cenas de martes a sábado.'),
  reserve: T('Reserve a table', 'Réserver une table', 'Reservar mesa'),
  heroAlt: T('a candle-lit dining room', 'une salle à manger aux chandelles', 'un comedor a la luz de las velas'),
  introTitle: T('Cooked from what arrived this morning', 'Cuisiné avec ce qui est arrivé ce matin', 'Cocinado con lo que llegó esta mañana'),
  introText: T('The menu changes with the market. Tell us about allergies when you book and the kitchen will plan for you.', 'La carte change avec le marché. Signalez vos allergies à la réservation et la cuisine s’organisera pour vous.', 'La carta cambia con el mercado. Indíquenos sus alergias al reservar y la cocina se organizará para usted.'),
  menuTitle: T('Menu', 'Carte', 'Carta'),
  menuDesc: T('The current menu at {brand}: starters, mains and desserts.', 'La carte actuelle de {brand} : entrées, plats et desserts.', 'La carta actual de {brand}: entrantes, principales y postres.'),
  menuSec: T('This season', 'Cette saison', 'Esta temporada'),
  dishes: [
    [T('Starters', 'Entrées', 'Entrantes'), T('Vegetables from nearby farms, cured fish, bread baked here.', 'Légumes des fermes voisines, poisson mariné, pain cuit sur place.', 'Verduras de granjas cercanas, pescado curado, pan horneado aquí.')],
    [T('Mains', 'Plats', 'Principales'), T('Fish of the day, slow-cooked meat and a vegetarian dish.', 'Poisson du jour, viande mijotée et un plat végétarien.', 'Pescado del día, carne guisada a fuego lento y un plato vegetariano.')],
    [T('Desserts', 'Desserts', 'Postres'), T('Fruit of the season, chocolate and cheese.', 'Fruits de saison, chocolat et fromages.', 'Fruta de temporada, chocolate y quesos.')],
  ],
  visit: T('Visit', 'Venir', 'Visítenos'),
  visitDesc: T('Address, opening hours and how to reach {brand}.', 'Adresse, horaires et accès à {brand}.', 'Dirección, horarios y cómo llegar a {brand}.'),
  faq: [
    [T('Do you cater for allergies?', 'Tenez-vous compte des allergies ?', '¿Tienen en cuenta las alergias?'), T('Yes. Tell us when you book so the kitchen can plan.', 'Oui. Dites-le-nous à la réservation pour que la cuisine s’organise.', 'Sí. Indíquelo al reservar para que la cocina se organice.')],
    [T('Can I come without a booking?', 'Peut-on venir sans réserver ?', '¿Puedo ir sin reserva?'), T('We keep a few tables at the bar for walk-ins.', 'Nous gardons quelques places au comptoir pour les clients sans réservation.', 'Guardamos algunas plazas en la barra para quien llega sin reserva.')],
  ],
};

const PRO = {
  subline: T('Advisers', 'Conseil', 'Asesores'),
  tagline: T('Clear advice, on time, at an agreed fee.', 'Des conseils clairs, dans les délais, à un prix convenu.', 'Asesoramiento claro, a tiempo y con honorarios acordados.'),
  description: T('{brand} is a professional services firm in {city}.', '{brand} est un cabinet de conseil à {city}.', '{brand} es una firma de servicios profesionales en {city}.'),
  homeDesc: T('{brand}, {city}: what we do, who we are and how to reach us.', '{brand}, {city} : ce que nous faisons, qui nous sommes et comment nous joindre.', '{brand}, {city}: qué hacemos, quiénes somos y cómo contactarnos.'),
  heroAlt: T('a bright meeting room', 'une salle de réunion lumineuse', 'una sala de reuniones luminosa'),
  talk: T('Talk to us', 'Nous contacter', 'Hable con nosotros'),
  servicesTitle: T('Services', 'Services', 'Servicios'),
  servicesDesc: T('The services {brand} offers, and what each one includes.', 'Les services proposés par {brand}, et ce que chacun comprend.', 'Los servicios que ofrece {brand} y qué incluye cada uno.'),
  servicesSec: T('What we do', 'Ce que nous faisons', 'Qué hacemos'),
  items: [
    [T('Advice', 'Conseil', 'Asesoramiento'), T('A first meeting to understand the question, then a written answer with a fixed fee.', 'Un premier rendez-vous pour comprendre la question, puis une réponse écrite à prix fixe.', 'Una primera reunión para entender la cuestión y luego una respuesta por escrito con honorarios fijos.')],
    [T('Ongoing support', 'Accompagnement', 'Acompañamiento'), T('A named adviser and a monthly review.', 'Un conseiller attitré et un point mensuel.', 'Un asesor asignado y una revisión mensual.')],
    [T('Reviews and audits', 'Revues et audits', 'Revisiones y auditorías'), T('An independent look at what you already have, with a short report.', 'Un regard indépendant sur l’existant, avec un rapport court.', 'Una mirada independiente a lo que ya tiene, con un informe breve.')],
  ],
  aboutTitle: T('About us', 'À propos', 'Quiénes somos'),
  aboutDesc: T('Who works at {brand} and how we work.', 'Qui travaille chez {brand} et comment nous travaillons.', 'Quién trabaja en {brand} y cómo trabajamos.'),
  aboutSec: T('How we work', 'Notre façon de travailler', 'Cómo trabajamos'),
  aboutText: T('You always know who is working on your file, what it will cost and when you will hear from us.', 'Vous savez toujours qui suit votre dossier, ce qu’il coûtera et quand nous reviendrons vers vous.', 'Siempre sabe quién lleva su asunto, cuánto costará y cuándo tendrá noticias nuestras.'),
  faq: [[T('How much does a first meeting cost?', 'Combien coûte un premier rendez-vous ?', '¿Cuánto cuesta una primera reunión?'), T('The first thirty minutes are free; we quote a fixed fee before any work starts.', 'Les trente premières minutes sont gratuites ; nous chiffrons un prix fixe avant de commencer.', 'Los primeros treinta minutos son gratuitos; presupuestamos un precio fijo antes de empezar.')]],
};

const RETAIL = {
  subline: T('Shop', 'Boutique', 'Tienda'),
  tagline: T('Well-made things, chosen one by one.', 'Des objets bien faits, choisis un par un.', 'Objetos bien hechos, elegidos uno a uno.'),
  description: T('{brand} is a shop in {city}.', '{brand} est une boutique à {city}.', '{brand} es una tienda en {city}.'),
  homeDesc: T('{brand}, {city}: products, opening hours and where to find the shop.', '{brand}, {city} : produits, horaires et adresse de la boutique.', '{brand}, {city}: productos, horarios y dónde está la tienda.'),
  heroAlt: T('a shop interior with shelves of objects', 'l’intérieur d’une boutique avec des étagères d’objets', 'el interior de una tienda con estanterías de objetos'),
  visitCta: T('Visit the shop', 'Venir à la boutique', 'Visitar la tienda'),
  productsTitle: T('Products', 'Produits', 'Productos'),
  productsDesc: T('A selection of what {brand} sells, with prices.', 'Une sélection de ce que vend {brand}, avec les prix.', 'Una selección de lo que vende {brand}, con precios.'),
  productsSec: T('In the shop now', 'En boutique en ce moment', 'Ahora en la tienda'),
  items: [
    [T('Stoneware cup', 'Tasse en grès', 'Taza de gres'), T('Thrown by hand, safe in the dishwasher.', 'Tournée à la main, compatible lave-vaisselle.', 'Torneada a mano, apta para lavavajillas.'), 28],
    [T('Linen tea towel', 'Torchon en lin', 'Paño de lino'), T('Washed linen that dries quickly.', 'Lin lavé qui sèche vite.', 'Lino lavado que seca rápido.'), 18],
    [T('Oak board', 'Planche en chêne', 'Tabla de roble'), T('Oiled oak from a nearby workshop.', 'Chêne huilé d’un atelier voisin.', 'Roble aceitado de un taller cercano.'), 45],
  ],
  productAlt: T('{product} on a wooden table', '{product} sur une table en bois', '{product} sobre una mesa de madera'),
  visit: T('Visit', 'Venir', 'Visítenos'),
  visitDesc: T('Address and opening hours of {brand}.', 'Adresse et horaires de {brand}.', 'Dirección y horarios de {brand}.'),
  faq: [[T('Can I return something?', 'Puis-je rendre un article ?', '¿Puedo devolver algo?'), T('Yes, within 30 days with the receipt.', 'Oui, sous 30 jours avec le ticket.', 'Sí, en un plazo de 30 días con el tique.')]],
};

const PALETTES = {
  hospitality: { bg: '#f6f1e7', surface: '#ede4d3', text: '#1e1b16', muted: '#5a5246', accent: '#7a5a22', onAccent: '#ffffff', dark: '#15201c', onDark: '#f2ece0', mutedOnDark: '#bdb6a8', accentOnDark: '#d9b97a', line: '#8a8170' },
  clinic: { bg: '#f7f8f6', surface: '#e9efed', text: '#14211f', muted: '#4a5a57', accent: '#1f6f66', onAccent: '#ffffff', dark: '#12302c', onDark: '#f2f6f5', mutedOnDark: '#b9ccc8', accentOnDark: '#8fd3c8', line: '#6f7f7c' },
  restaurant: { bg: '#faf5ef', surface: '#f0e6d8', text: '#231a14', muted: '#5e4f43', accent: '#8a3b1f', onAccent: '#ffffff', dark: '#24150f', onDark: '#f6ede4', mutedOnDark: '#cdbfb1', accentOnDark: '#f0a37f', line: '#8b7b6c' },
  professional: { bg: '#f6f7f9', surface: '#e8ebf0', text: '#141a24', muted: '#4b5566', accent: '#2b4c7e', onAccent: '#ffffff', dark: '#111a2b', onDark: '#eef2f8', mutedOnDark: '#b8c2d3', accentOnDark: '#9cbcf0', line: '#788396' },
  retail: { bg: '#fbf8f3', surface: '#efe9df', text: '#1d1b18', muted: '#58524a', accent: '#5b4a8a', onAccent: '#ffffff', dark: '#1d1a26', onDark: '#f3f1f7', mutedOnDark: '#c3bfcf', accentOnDark: '#c4b5f5', line: '#857e74' },
};

// pages each vertical can make, in order; brief.pages picks a subset (home is always first)
export const VERTICAL_PAGES = {
  hospitality: ['home', 'rooms', 'experiences', 'contact', 'book'],
  clinic: ['home', 'clinics', 'providers', 'request', 'privacy'],
  restaurant: ['home', 'menu', 'visit'],
  professional: ['home', 'services', 'about', 'contact'],
  retail: ['home', 'products', 'visit'],
};
const REQUIRED_PAGES = { hospitality: ['book'], clinic: ['request', 'privacy'] };   // the form, and the page it links to

const titleCase = s => String(s).replace(/[-_]+/g, ' ').trim().replace(/\s+/g, ' ').replace(/^\p{L}/u, c => c.toLocaleUpperCase('en'));
/**
 * A room type from the brief → { title(P, def), text(P), subject }. The brief's type is never swapped for another
 * (round 6): a built-in type keeps its starter copy, a known word gets its translated title, and any other word is
 * title-cased ("courtyard" → "Courtyard room") with the other locales marked needsTranslation from English, so the
 * preview shows it with [EN] and publishing waits for a person (never "Classic room").
 */
export function roomKind(type, setting) {
  let k = String(type ?? 'classic').toLowerCase().trim().replace(/[\s_]+/g, '-') || 'classic';
  // round 17: "garden room" is the starter's garden room and "courtyard room" its courtyard room (R17: both were kept as
  // untranslated English); only a stem whose own title ends in "room", so a "city room" never becomes "City suite"
  { const stem = k.replace(/-room$/, ''), hit = stem !== k && ((stem !== 'seaSuite' && HOSP.rooms[stem]?.[0]) || HOSP.roomWords[stem]); if (hit && / room$/i.test(hit.en)) k = stem; }
  const coast = setting === 'coastal' || setting === 'aegean' || setting === 'shore';
  const builtIn = k === 'suite' && coast ? HOSP.rooms.seaSuite : HOSP.rooms[k] && k !== 'seaSuite' ? HOSP.rooms[k] : null;
  if (builtIn) return { known: true, title: P => P(builtIn[0]), text: P => P(builtIn[1]), subject: builtIn[2] };
  const word = HOSP.roomWords[k];
  const subject = /suite|villa|cave|loft/.test(k) ? 'suite' : /garden|courtyard|terrace|pool/.test(k) ? 'garden' : 'room';
  if (word) return { known: true, title: P => P(word), text: P => P(HOSP.roomText), subject };
  const en = titleCase(type) + (/\b(room|suite|villa|loft|studio|cabin|chalet|apartment|house|tent|bungalow|dorm)\b/i.test(String(type)) ? '' : ' room');
  return {
    known: false, subject, text: P => P(HOSP.roomText),
    // every site locale: English as given, the others waiting for a translation (translateSpec / the CMS)
    title: (P, def, codes = ['en']) => Object.fromEntries(codes.map(c => [c, c.split('-')[0] === 'en' ? en : { text: en, needsTranslation: true, from: 'en' }])),
  };
}

// ── the starter for one vertical ────────────────────────────────────────────────────────────────────────────────────
const CLINIC_ART_SOLO = 12, CLINIC_ART_POOL = 6;
async function starter(vertical, brief, { imageDir, codes, def, look: givenLook = null, photos = null }) {
  const name = clip(brief.brand?.name || brief.name, 80);
  const contact = brief.contact || {};
  const city = clip(brief.brand?.city || brief.city || contact.address?.city || '', 80);
  const P = (p, vars = {}) => phrase(p, { brand: name, city, ...vars }, codes);
  // placeholder art follows the brief's setting and season (site-art.js): each picture gets its own seed, so no two
  // items share a drawing; art records setting:subject:seed (the CMS lists placeholder art first: "add real photos")
  const look = givenLook || detectSetting(brief, vertical);
  let seed = (hashSeed(name) % 9000) + 1;
  // round 9: drawn in the brief's (or the property's) country, so a coast outside the Mediterranean is a 'shore'
  const homeCountry = String(contact.address?.country || brief.country || '').toUpperCase() || null;
  const shot = async (n, subject, setting = look.setting, size = {}, extra = {}) => {
    const s = seed++;
    const drawn = artSettingFor(setting, extra.country || homeCountry);
    await artPhoto(join(imageDir, `${n}.jpg`), { subject, setting: drawn, season: look.season, seed: s, accent: look.accent, w: size.width || 2400, h: size.height || 1600, country: homeCountry, ...extra });
    return { src: `${n}.jpg`, art: `${drawn}:${subject}:${s}` };
  };
  // round 9: with siteImages 'generated', hotel and clinic pictures (not portraits) are also queued for painting
  // (site-photos.js); the drawn art stays in place until a painted picture replaces it, and stays when none arrives
  const photoKind = vertical === 'hospitality' ? hotelKind(brief) : null;
  // round 10: every slot has a priority (0 first); the painter keeps the best that fit the per-build cap (site-photos.js)
  const enqueue = (image, n, subject, setting, { priority = 3, size = 'gallery', mobile = false, country = homeCountry, cityName = city } = {}) => {
    if (photos?.mode !== 'generated' || !(vertical === 'hospitality' || vertical === 'clinic') || subject === 'avatar') return;
    const clinicVert = vertical === 'clinic';
    photos.queue.push({ image, name: n, vertical: clinicVert ? 'clinic' : 'hospitality', subject: clinicVert ? (n === 'hero' ? 'hero' : subject === 'about' ? 'about' : 'clinic') : subject, setting, kind: photoKind, season: look.season, city: cityName, country, size, mobile, priority });
  };
  const img = async (n, subject, setting, what, vars, size, extra) => {
    const { priority, photoSubject, ...artExtra } = extra || {};
    extra = artExtra;
    const drawn = artSettingFor(setting, extra?.country || homeCountry);
    if (drawn !== setting) { if (what === SCENE[setting]) what = SCENE[drawn]; if (vars?.scene === SCENE[setting]) vars = { ...vars, scene: SCENE[drawn] }; }
    const { src, art } = await shot(n, subject, setting, size, extra);
    const image = { src, alt: alt(what, { brand: name, city, ...vars }, codes), art };
    enqueue(image, n, photoSubject || subject, drawn, { priority: priority ?? (n === 'hero' ? 0 : 3), size: n === 'hero' ? 'landscape' : 'gallery', mobile: n === 'hero', country: extra?.country || homeCountry, cityName: vars?.city || city });
    return image;
  };
  // placeholder facts: the fields of an object this starter had to invent (see placeholderList in site-builder.js)
  const ph = (obj, fields) => { const f = fields === true ? true : fields.filter(Boolean); return f === true || f.length ? { ...obj, placeholder: f } : obj; };
  const faqItems = list => list.map(([q, a]) => ph({ q: P(q), a: P(a) }, ['a']));
  const tagline = briefText(brief.brand?.tagline || brief.tagline, def, codes);
  const want = new Set([...(brief.pages?.length ? brief.pages : VERTICAL_PAGES[vertical]).filter(p => VERTICAL_PAGES[vertical].includes(p)), 'home', ...(REQUIRED_PAGES[vertical] || [])]);
  const pages = [];
  // the brand link is the way home, so the header row keeps its width for the pages people look for
  const page = (id, data) => { if (want.has(id)) pages.push({ id, ...(id === 'home' ? { nav: false } : {}), ...data }); };
  const base = { brand: { name }, locales: brief.locales, defaultLocale: def, baseUrl: brief.baseUrl || 'https://www.example.com', palette: { ...PALETTES[vertical], ...(brief.palette || {}) }, contact, footer: { exploreLabel: P(COMMON.explore), ...(brief.legalName ? { legalName: brief.legalName } : {}) }, copy: { industry: { hospitality: 'luxury hospitality', clinic: 'healthcare', restaurant: 'restaurant', professional: 'professional services', retail: 'independent retail' }[vertical] } };
  // home "find us" strip: the address beside a picture of the place (its own drawing, in the brief's setting)
  const outdoor = OUTDOOR_SETTINGS.includes(look.setting) ? look.setting : detectSetting({ ...brief, setting: null }, 'hospitality').setting;
  const locationStrip = async () => (contact.address?.city ? [{ type: 'location', title: P(COMMON.findUs), tone: 'surface', image: await img('location', 'exterior', outdoor, SCENE[outdoor], {}, { width: 1600, height: 1200 }, { priority: 5 }) }] : []);
  const contactPage = (id, extra = []) => page(id, { title: P(COMMON.contactTitle), description: P(COMMON.contactDesc), slug: P(T('contact', 'contact', 'contacto')), sections: [{ type: 'hero', title: P(COMMON.contactTitle) }, { type: 'location', title: P(COMMON.findUs) }, ...extra] });

  if (vertical === 'hospitality') {
    const props = (brief.properties || []).map((h, i) => ({ id: slug(h.id || h.name) || `hotel-${i + 1}`, ...h }));
    const group = props.length > 1;
    const cities = props.length ? [...new Set(props.map(h => h.city).filter(Boolean))] : [city].filter(Boolean);
    // round 23: each language lists the towns by the names given for it (cityNames), else by the one name
    const cityList = l => new Intl.ListFormat(l, { style: 'long', type: 'conjunction' }).format(props.length ? [...new Set(props.map(h => h.cityNames?.[l] || h.city).filter(Boolean))] : cities);
    const perLocale = (p, f) => Object.fromEntries(Object.entries(P(p)).map(([l, s]) => [l, f(s, l)]));
    // one hotel or a group: the copy says which (H = the group's phrase, or the single hotel's when there is one)
    const kind = hotelKind(brief, look.setting), KC = kind ? KINDS[kind] : {};
    const H = k => (KC[k] && (!group || !KIND_ONE_ONLY.has(k)) ? KC[k] : !group && HOSP.one[k] ? HOSP.one[k] : HOSP[k]);
    const noCity = !cities.length;
    Object.assign(base.brand, { schemaType: group ? 'Organization' : 'Hotel', subline: briefText(brief.brand?.subline, def, codes) || P(H('subline')), tagline: tagline || P(H('tagline')), description: perLocale(!group && noCity ? H('descriptionNoCity') : H('description'), (s, l) => fill(s, { cities: cityList(l) })) });
    base.booking = { engineUrl: brief.bookingUrl || 'https://booking.example.com/availability', note: P(HOSP.bookNote), ...(brief.booking || {}) };
    const scene = SCENE[look.setting] ? look.setting : 'texture';
    const hero = await img('hero', 'hero', scene, SCENE[scene], {});
    // each house is drawn in its own city's setting (a coastal house in an alpine group stays coastal); its country
    // decides when its city is not one the art knows
    const propSetting = h => propertySetting(h, scene);
    const propItems = [];
    for (const h of props) {
      const ps = propSetting(h);
      propItems.push({ id: h.id, name: h.name, bookingCode: h.bookingCode || h.id.toUpperCase().slice(0, 12), ...(h.aliases?.length ? { aliases: h.aliases } : {}), address: { street: h.street, city: h.cityNames || h.city, ...(h.district ? { district: h.districtNames || h.district } : {}), postalCode: h.postalCode, country: h.country, countryName: Object.fromEntries(codes.map(l => [l, regionName(h.country || 'IT', l)])) }, ...(h.phone ? { phone: h.phone } : {}), ...(h.stars ? { stars: h.stars } : {}), text: briefText(h.text, def, codes) || P(HOSP.propertyText, { city: h.city, rooms: h.rooms || 20 }), ...(h.text ? {} : { placeholder: ['text'] }), image: await img(`hotel-${h.id}`, 'exterior', ps, HOSP.propertyAlt, { city: h.city, scene: SCENE[ps] }, { width: 1600, height: 1200 }, { priority: 2, ...(h.country ? { country: String(h.country).toUpperCase() } : {}) }), cta: { label: P(HOSP.bookHere) } });
    }
    const propSec = props.length ? { type: 'properties', title: P(HOSP.hotelsTitle), text: P(HOSP.hotelsText), placeholder: ['text'], tone: 'surface', items: propItems } : null;
    page('home', { title: name, description: perLocale(!group && noCity ? H('homeDescNoCity') : H('homeDesc'), (s, l) => fill(s, { cities: cityList(l) })), sections: [
      { type: 'hero', title: tagline || P(H('tagline')), text: P(H('heroText')), image: hero, cta: { label: P(HOSP.heroCta) } },
      { type: 'intro', title: P(H('introTitle')), body: P(H('introText')), placeholder: ['body'], ...(photos?.mode === 'generated' ? { image: await img('about', 'exterior', scene, SCENE[scene], {}, { width: 1600, height: 1200 }, { priority: 2, photoSubject: 'about' }), flip: true } : {}) },
      ...(propSec ? [propSec] : []),
      // home summarises the site: a few rooms with their sample rates (marked as such), where to find us, then book
      ...(want.has('rooms') ? [{ type: 'teaser', of: 'rooms', title: P(HOSP.roomsTeaser), limit: 3, cta: { page: 'rooms', label: P(HOSP.roomsTeaserCta) } }] : []),
      ...(await locationStrip()),
      { type: 'cta', title: P(H('ctaTitle')), text: P(HOSP.ctaText), placeholder: ['text'], cta: { label: P(HOSP.heroCta) } }] });
    const [r1, r2] = KC.rooms || ['classic', 'suite'];
    const roomBrief = brief.rooms?.length ? brief.rooms : (props.length ? props : [{ id: null }]).flatMap(h => [{ type: r1, property: h.id, price: { from: samplePrice(240, brief.currency) } }, { type: r2, property: h.id, price: { from: samplePrice(480, brief.currency) } }]);
    const rooms = [];
    for (const [i, r] of roomBrief.entries()) {
      const h = props.find(x => x.id === r.property);
      const kind = roomKind(r.type, h ? propSetting(h) : scene);
      const title = r.title ? briefText(r.title, def, codes) : kind.title(P, def, codes);
      const invented = !brief.rooms?.length;
      rooms.push({ ...(invented ? { placeholder: true } : { placeholder: [r.text ? null : 'text', r.sleeps ? null : 'sleeps', r.sizeM2 ? null : 'sizeM2', r.price?.from ? null : 'price'].filter(Boolean) }), title, text: r.text ? briefText(r.text, def, codes) : kind.text(P), ...(h ? { property: h.id, meta: [h.name] } : {}), sleeps: r.sleeps || (r.type === 'suite' || r.type === 'city' ? 3 : 2), sizeM2: r.sizeM2 || (r.type === 'suite' || r.type === 'city' ? 45 : 24), price: { from: r.price?.from || samplePrice(220, r.price?.currency || brief.currency), currency: r.price?.currency || brief.currency || 'EUR' }, bookingCode: r.bookingCode || `${(h?.bookingCode || h?.id || 'R').toString().toUpperCase().slice(0, 6)}-${(r.type || 'room').toUpperCase()}-${i + 1}`, image: { ...(await shot(`room-${i + 1}`, kind.subject, h ? propSetting(h) : scene, { width: 1600, height: 1200 })), alt: withEnglish(Object.fromEntries(codes.filter(l => cellText(title[l] ?? title[def]) && !isUntranslated(title[l])).map(l => [l, fill(P(PH)[l] ?? '', { what: fill(P(HOSP.roomAlt)[l] ?? '', { room: cellText(title[l] ?? '').toLowerCase(), property: h?.name || name }) })])), codes, () => fill(PH.en, { what: fill(HOSP.roomAlt.en, { room: cellText(Object.values(title)[0]).toLowerCase(), property: h?.name || name }) })) } });
      // round 10: room cards are painted too (the first two matter most; each room's own kind: bedroom, suite or garden)
      { const rs = h ? propSetting(h) : scene, cc = h?.country ? String(h.country).toUpperCase() : homeCountry; enqueue(rooms.at(-1).image, `room-${i + 1}`, kind.subject, artSettingFor(rs, cc), { priority: i < 2 ? 1 : 4, country: cc, cityName: h?.city || city }); }
    }
    // amenities: the brief's own list (taken as given), else this kind's samples (each a placeholder to confirm). A spa
    // or Wi-Fi sample appears only when the brief mentions one (R7: "A small spa", "Fast Wi-Fi" at a safari camp).
    const briefWords = [brief.brand?.name, brief.brand?.tagline, brief.tagline, brief.description, brief.text, ...(brief.properties || []).map(h => textOfBrief(h.text))].map(textOfBrief).join(' ');
    const mentions = { spa: /\bspa\b|wellness|sauna|hammam/i, wifi: /wi-?fi|internet/i };
    const catalogue = KC.amen || HOSP.amen.filter(([key]) => !mentions[key] || mentions[key].test(briefWords));
    const known = [...(KC.amen || []), ...HOSP.amen];
    const amenities = Array.isArray(brief.amenities) && brief.amenities.length
      ? brief.amenities.map(a => { const k = typeof a === 'string' ? a.toLowerCase().trim() : null; const hit = k && known.find(([icon, , , key]) => (key || icon) === k); return hit ? { icon: hit[0], title: P(hit[1]), text: P(hit[2]) } : { icon: (isObj(a) && a.icon) || 'star', title: briefText(isObj(a) ? a.title : a, def, codes), ...(isObj(a) && a.text ? { text: briefText(a.text, def, codes) } : {}) }; })
      : catalogue.map(([icon, title, text]) => ({ icon, title: P(title), text: P(text), placeholder: true }));
    const spaInBrief = /\bspa\b|wellness|sauna|hammam|pool|piscine|piscina/i.test(briefWords) || (brief.amenities || []).some(a => /spa|pool|sauna/i.test(textOfBrief(a)));
    const gallery = KC.gallery || [['dining', HOSP.galDining], spaInBrief || kind === 'spa' ? ['spa', HOSP.galSpa] : ['suite', HOSP.galRoom]];
    page('rooms', { title: P(HOSP.roomsTitle), navLabel: P(HOSP.roomsNav), slug: P(T('rooms', 'chambres', 'habitaciones')), description: P(HOSP.roomsDesc), sections: [{ type: 'hero', title: P(HOSP.roomsHero), text: P(H('roomsText')), placeholder: ['text'] }, { type: 'cards', schema: 'rooms', title: P(HOSP.roomsTitle), items: rooms }] });
    page('experiences', { title: P(HOSP.expTitle), slug: P(T('experiences', 'experiences', 'experiencias')), description: P(H('expDesc')), sections: [
      { type: 'hero', title: P(H('expHero')) },
      { type: 'amenities', title: P(H('amenTitle')), items: amenities },
      { type: 'gallery', title: P(HOSP.galleryTitle), items: [{ image: await img('dining', gallery[0][0], scene, gallery[0][1], undefined, undefined, { priority: 3 }) }, { image: await img(gallery[1][0] === 'exterior' ? 'view' : gallery[1][0], gallery[1][0], scene, gallery[1][1], undefined, undefined, { priority: 3 }) },
        // round 9: generated pictures make a gallery of four (a room or the garden, and the landscape around the house)
        ...(photos?.mode === 'generated' ? [{ image: await img(gallery[1][0] === 'suite' ? 'garden' : 'room', gallery[1][0] === 'suite' ? 'garden' : 'room', scene, gallery[1][0] === 'suite' ? SCENE[scene] : HOSP.galRoom, undefined, undefined, { priority: 3 }) }, { image: await img('landscape', 'view', scene, SCENE[scene], undefined, undefined, { priority: 4 }) }] : [])] }] });
    contactPage('contact', [{ type: 'faq', title: P(COMMON.faq), items: faqItems(HOSP.faq) }]);
    page('book', { title: P(HOSP.bookTitle), slug: P(T('book', 'reserver', 'reservar')), nav: false, description: P(HOSP.bookDesc), sections: [{ type: 'hero', title: P(HOSP.bookHero) }, { type: 'booking', title: P(group ? HOSP.bookSec : HOSP.bookSecOne) }] });
  }

  if (vertical === 'clinic') {
    const langList = l => new Intl.ListFormat(l, { style: 'long', type: 'conjunction' }).format(codes.map(c => { try { return new Intl.DisplayNames([l], { type: 'language' }).of(c); } catch { return c; } }));
    // no clinics in the brief: the one clinic is the brand at the contact address (never an invented name such as
    // "Main", R6); its hours and services are samples (placeholder) until a person confirms them
    const clinicsIn = ((brief.clinics || []).length ? brief.clinics : [{ invented: true, id: slug(city) || 'clinic', name: '', street: contact.address?.street || '100 Main Street', city: city || 'Springfield', region: contact.address?.region, postalCode: contact.address?.postalCode, country: contact.address?.country, services: ['family', 'vaccines'] }]).map(c => (Array.isArray(c.services) ? { ...c, services: c.services.map(serviceKeyOf) } : c));
    const cityList = l => new Intl.ListFormat(l, { style: 'long', type: 'conjunction' }).format([...new Set(clinicsIn.map(c => c.cityNames?.[l] || c.city).filter(Boolean))]);
    const per = (p, vars) => Object.fromEntries(codes.map(l => [l, fill(P(p, vars)[l] ?? '', { cityList: cityList(l), langList: langList(l), visitNew: uiTable(l, brief.ui).visitNew || UI_STRINGS.en.visitNew })]).filter(([, v]) => v));
    // (round 17: the FAQ names the request form's own "new patient" option, {visitNew}, exactly as the form shows it)
    Object.assign(base.brand, { schemaType: 'MedicalOrganization', subline: briefText(brief.brand?.subline, def, codes) || P(CLINIC.subline), tagline: tagline || per(CLINIC.tagline), description: per(CLINIC.description) });
    base.copy = { industry: 'healthcare', voice: 'plain, warm and reassuring' };
    // round 7: the emergency number comes from each clinic's own country (emergency-numbers.js; R7 found "call 911" on
    // a Lisbon and a Berlin site). A group across countries names each country's number; an unknown country reads
    // "your local emergency number". Unless the brief gave the number, the line is a sample fact: publishing waits
    // until a person confirms it (footer placeholder 'note'; the request form's notice is a placeholder already).
    // round 18 review: a country written as a name or ISO alpha-3 ("Philippines", "PHL") is read as its ISO-2 code; one
    // that cannot be resolved stays as written (upper-cased) so the emergency check can name it and block publishing
    const rawCountry = c => (c.country || contact.address?.country || null);
    const clinicCountry = c => { const r = rawCountry(c); return countryCode(r) || (String(r || '').trim().toUpperCase() || null); };
    const countries = clinicsIn.map(clinicCountry);
    // round 19: a network across countries names each country's number from the table, even when the brief gave one
    // that the table accepts for all of them (R19: 50 German and 10 Austrian clinics showed only 112; Austria's 144,
    // listed first for AT, never appeared). A single country keeps the brief's own number; a number the table refuses
    // (the publish check blocks it) is shown as given in the preview.
    const distinct = [...new Set(countries.filter(Boolean))];
    const tableWins = !!brief.emergencyNumber && brief.emergencyNumberOverride !== true && distinct.length > 1 && !countries.some(c => !c) && distinct.every(c => emergencyNumbersFor(c))
      && !checkEmergencyNumber(brief.emergencyNumber, clinicsIn.map(rawCountry)).blocked;
    const emergencyIn = l => emergencyText(countries.some(c => !c) ? [] : countries, l, { given: tableWins ? null : brief.emergencyNumber }).text;
    const withEmergency = p => Object.fromEntries(codes.map(l => [l, emergencyLine(p, l, emergencyIn(l))]));
    base.footer.note = withEmergency(CLINIC.footerNote);
    if (!brief.emergencyNumber) base.footer.placeholder = ['note'];
    const emergencyCheck = checkEmergencyNumber(brief.emergencyNumber, clinicsIn.map(rawCountry), { override: brief.emergencyNumberOverride === true });
    if (emergencyCheck) base.emergency = emergencyCheck;
    // US clinics: en-US / es-US so dates read mm/dd/yyyy and dd/mm/aaaa the way the visitor's picker does
    base.locales = (brief.locales || ['en']).map(l => (typeof l === 'string' && (contact.address?.country || 'US') === 'US' && ['en', 'es'].includes(l) ? { code: l, og: `${l}_US` } : l));
    const svc = k => CLINIC.services[k] || [briefText(k, def, codes), null];
    const clinics = [];
    // round 19: a large network (R19: 60 clinics took 96–126 s and 4.8 MB, nearly all of it 60 separate placeholder
    // drawings, each resized to five widths) draws CLINIC_ART_POOL pictures per setting and reuses them, each with the
    // clinic's own alt text. They are placeholder art either way (the review list asks for real photos); a network of up
    // to CLINIC_ART_SOLO clinics still gets one drawing each. With painted photos (siteImages 'generated') nothing is shared.
    const artPool = clinicsIn.length > CLINIC_ART_SOLO && photos?.mode !== 'generated' ? new Map() : null;
    const clinicImage = async (c, id, cname) => {
      const setting = clinicSetting(c, look.setting);
      const list = artPool ? (artPool.get(setting) || artPool.set(setting, []).get(setting)) : null;
      if (list && list.length >= CLINIC_ART_POOL) { const b = list[(list.used = (list.used || 0) + 1) % CLINIC_ART_POOL]; return { src: b.src, alt: alt(CLINIC.clinicAlt, { brand: name, city, name: c.name || cname }, codes), art: b.art }; }
      const im = await img(`clinic-${id}`, 'clinic', setting, CLINIC.clinicAlt, { name: c.name || cname }, { width: 1600, height: 1200 }, { priority: 1 });
      if (list) list.push(im);
      return im;
    };
    for (const [i, c] of clinicsIn.entries()) {
      const id = slug(c.id || c.name) || `clinic-${i + 1}`;
      // round 20: the brand is put before the clinic name only when the name does not carry it already (R20: "Meridian
      // Health India Meridian Mumbai 1"); a name that contains the whole brand, or starts with its first word, is kept
      const brandFirst = String(name).trim().split(/\s+/)[0] || '';
      const carriesBrand = n => { const low = String(n).toLocaleLowerCase(); return !!n && (low.includes(String(name).toLocaleLowerCase()) || (brandFirst.length >= 3 && (low === brandFirst.toLocaleLowerCase() || low.startsWith(`${brandFirst.toLocaleLowerCase()} `)))); };
      const cname = carriesBrand(c.name) ? String(c.name).trim() : `${name} ${c.name || ''}`.trim();
      clinics.push({ ...(c.invented ? { placeholder: contact.address?.street && contact.address?.city ? ['hours', 'services'] : true } : { placeholder: [Array.isArray(c.hours) || HOURS[c.hours] ? null : 'hours', c.services ? null : 'services'].filter(Boolean) }), id, name: c.names ? c.names : cname, address: { street: c.street, city: c.cityNames || c.city, ...(c.district ? { district: c.districtNames || c.district } : {}), region: c.region, postalCode: c.postalCode, country: clinicCountry(c) || 'US' }, ...(c.aliases?.length ? { aliases: c.aliases } : {}), phone: c.phone || contact.phone, ...(c.geo ? { geo: c.geo } : {}), hours: Array.isArray(c.hours) ? c.hours : HOURS[c.hours] || HOURS.weekdays, services: (c.services || ['family']).map(k => (typeof k === 'string' && CLINIC.services[k] ? P(svc(k)[0]) : svc(k)[0])), schemaSpecialties: [...new Set((c.services || ['family']).map(k => svc(k)[1]).filter(Boolean))], ...(typeof c.acceptingNewPatients === 'boolean' ? { acceptingNewPatients: c.acceptingNewPatients } : {}), image: await clinicImage(c, id, cname), cta: { label: P(CLINIC.hereCta) } });
    }
    // the country each clinic was given in the brief, so publishProblems can re-run the check on the current clinics
    // (a CMS edit, a clinic added later) without mistaking the address default ('US') for a resolved country
    // round 19 re-review: the brief's declared home market (primaryCountry) breaks a finder tie between countries, openly
    if (brief.primaryCountry && countryCode(brief.primaryCountry)) base.primaryCountry = countryCode(brief.primaryCountry);
    if (base.emergency) base.emergency.clinics = clinics.map((c, i) => ({ id: c.id, raw: rawCountry(clinicsIn[i]), as: c.address.country }));
    const providers = [];
    for (const [i, v] of (brief.providers || []).entries()) {
      const id = slug(v.id || v.name) || `provider-${i + 1}`;
      const sp = serviceKeyOf(v.specialty || 'family');
      providers.push({ id, name: v.name, ...(v.credentials ? { credentials: v.credentials } : {}), specialties: [CLINIC.services[sp] ? P(CLINIC.services[sp][0]) : briefText(sp, def, codes)], ...(CLINIC.services[sp]?.[1] ? { schemaSpecialties: [CLINIC.services[sp][1]] } : {}), languages: v.languages || [def.split('-')[0]], ...(v.clinic ? { clinic: slug(v.clinic) } : {}), ...(typeof v.acceptingNewPatients === 'boolean' ? { acceptingNewPatients: v.acceptingNewPatients } : {}), bio: v.bio ? briefText(v.bio, def, codes) : P(CLINIC.bios[sp] || CLINIC.bios.family), ...(v.bio && v.specialty ? {} : { placeholder: [v.bio ? null : 'bio', v.specialty ? null : 'specialties'].filter(Boolean) }), image: await img(`provider-${id}`, 'avatar', look.setting, CLINIC.portraitAlt, { name: v.name }, { width: 960, height: 1200 }, { initials: initialsOf(v.name) }), cta: { label: P(CLINIC.withCta, { name: v.name }) } });
    }
    if (!providers.length) want.delete('providers');
    // round 7: the hero names the services the brief gave (a dental group is not "family medicine, pediatrics and
    // more"); with no services in the brief it stays the sample sentence, marked placeholder
    const svcKeys = brief.clinics?.some(c => c.services) ? [...new Set(clinicsIn.flatMap(c => c.services || []))] : [];
    // round 8: a service the starters do not know is named as the brief wrote it (English title case; the other
    // locales are translated from it, or marked for translation)
    const svcName = (k, l) => (typeof k === 'string' && CLINIC.services[k] ? P(CLINIC.services[k][0])[l] : l.split('-')[0] === 'en' ? titleCase(cellText(typeof k === 'string' ? k : Object.values(k || {})[0])) : isObj(k) ? cellText(k[l]) || null : null);
    const heroText = svcKeys.length ? Object.fromEntries(codes.map(l => {
      const names = svcKeys.map(k => svcName(k, l)), tpl = P(CLINIC.heroTextSvc)[l];
      if (!tpl || names.some(x => !x)) return [l, null];
      // round 18 review: a site with no English and no starter line for this language: the English sentence, marked
      if (isMarked(tpl) || names.some(isMarked)) {
        const en = svcKeys.map(k => (typeof k === 'string' && CLINIC.services[k] ? CLINIC.services[k][0].en : titleCase(cellText(typeof k === 'string' ? k : Object.values(k || {})[0]))));
        return [l, { text: fill(CLINIC.heroTextSvc.en, { services: new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(en.map((x, i) => (i ? x.toLocaleLowerCase('en') : x))), langList: langList('en') }), needsTranslation: true, from: 'en' }];
      }
      const list = new Intl.ListFormat(l, { style: 'long', type: 'conjunction' }).format(names.map((x, i) => (i && l.split('-')[0] !== 'de' ? x.toLocaleLowerCase(l) : x)));
      return [l, fill(tpl, { services: list, langList: langList(l) })];
    }).filter(([, v]) => v)) : null;
    // the finder's description promises sorting only where it can sort: "ZIP code" in the US, "postal code" elsewhere
    const sortTable = brief.zipSort === false || brief.nearby === false ? null : pickZipTable(brief.zipTable ? { table: brief.zipTable } : true, clinicsIn.map(c => c.postalCode), { countries: clinicsIn.map(c => clinicCountry(c) || 'US') });
    const findDesc = !sortTable ? CLINIC.findDescNoSort : clinicsIn.every(c => (clinicCountry(c) || 'US') === 'US') ? CLINIC.findDesc : CLINIC.findDescPostal;
    page('home', { title: name, description: P(CLINIC.homeDesc), sections: [
      { type: 'hero', title: P(CLINIC.heroTitle), text: heroText && Object.keys(heroText).length ? heroText : per(CLINIC.heroTextNone), image: await img('hero', 'clinic', clinicSetting(clinicsIn[0] || {}, look.setting), CLINIC.heroAlt), cta: { label: P(CLINIC.request) } },
      { type: 'intro', title: plural(CLINIC.introTitle, clinics.length, codes), text: P(clinics.length === 1 ? CLINIC.introTextOne : CLINIC.introText), placeholder: ['text'], ...(photos?.mode === 'generated' ? { image: await img('about', 'clinic', clinicSetting(clinicsIn[0] || {}, look.setting), CLINIC.clinicAlt, { name: name }, { width: 1600, height: 1200 }, { priority: 2, photoSubject: 'about' }), flip: true } : {}), cta: { page: want.has('clinics') ? 'clinics' : 'request', label: P(CLINIC.findClinic) } },
      // home summarises the site: every clinic with its hours, a few clinicians, then the request band
      ...(want.has('clinics') ? [{ type: 'teaser', of: 'clinics', title: P(CLINIC.clinicsTeaser), tone: 'surface', limit: 6, cta: { page: 'clinics', label: P(CLINIC.allClinics) } }] : []),
      ...(providers.length && want.has('providers') ? [{ type: 'teaser', of: 'providers', title: P(CLINIC.teamTeaser), limit: 3, cta: { page: 'providers', label: P(CLINIC.allClinicians) } }] : []),
      { type: 'cta', title: P(CLINIC.request), text: P(CLINIC.requestText), cta: { label: P(CLINIC.request) } },
      { type: 'faq', title: P(COMMON.faq), items: CLINIC.faq.map(([q, a]) => ({ q: per(q), a: per(a) })) }] });
    page('clinics', { title: P(CLINIC.findClinic), navLabel: P(T('Clinics', 'Centres', 'Clínicas')), slug: P(CLINIC.findSlug), description: P(findDesc), sections: [{ type: 'hero', title: P(CLINIC.findClinic) }, { type: 'clinicFinder', title: P(CLINIC.ourClinics), nearby: brief.zipSort === false || brief.nearby === false ? undefined : (brief.zipTable ? { table: brief.zipTable } : true), items: clinics }] });
    page('providers', { title: P(CLINIC.clinicians), navLabel: P(T('Clinicians', 'Praticiens', 'Profesionales')), slug: P(CLINIC.cliniciansSlug), description: P(CLINIC.cliniciansDesc), sections: [{ type: 'hero', title: P(CLINIC.clinicians) }, { type: 'providers', title: P(CLINIC.team), items: providers }] });
    page('request', { title: P(CLINIC.request), nav: false, slug: P(CLINIC.requestSlug), description: P(CLINIC.requestDesc), placeholder: ['description'], sections: [{ type: 'hero', title: P(CLINIC.request) }, { type: 'requestForm', title: P(CLINIC.requestSec), text: P(CLINIC.requestText), action: brief.requestUrl || 'https://scheduling.example.com/request', fields: ['name', 'phone', 'email', 'contactMethod', 'clinic', ...(providers.length ? ['provider'] : []), 'visitType', 'preferredDate', 'preferredTime'], notice: withEmergency(CLINIC.notice), placeholder: ['notice'], consent: P(CLINIC.consent), privacy: { page: 'privacy', label: P(CLINIC.privacyTitle) } }] });
    page('privacy', { title: P(CLINIC.privacyTitle), slug: P(CLINIC.privacySlug), nav: false, description: P(CLINIC.privacyDesc), sections: [{ type: 'hero', title: P(CLINIC.privacyTitle) }, { type: 'intro', title: P(CLINIC.privacySec), body: P(CLINIC.privacyBody), placeholder: ['body'], reviewNote: 'privacy' }] });
    // round 23: "this page is a starting point, have it reviewed before the site goes live" was the privacy text's second
    // paragraph, and it went live once the owner pressed Confirm (R23: on /bn/, /yo/ and /ha/ privacy pages of every
    // release). It is the Review line's advice now (reviewNote, never rendered), and it goes with the line on Confirm.
    // a clinic site with no clinics page lists them nowhere: keep the finder whenever providers name clinics
    if (!want.has('clinics') && providers.some(v => v.clinic)) for (const v of providers) delete v.clinic;
  }

  if (vertical === 'restaurant') {
    Object.assign(base.brand, { schemaType: 'Restaurant', subline: briefText(brief.brand?.subline, def, codes) || P(REST.subline), tagline: tagline || P(REST.tagline), description: P(REST.description) });
    const reserve = brief.reservationsUrl ? { href: brief.reservationsUrl, label: P(REST.reserve) } : contact.phone ? { href: `tel:${String(contact.phone).replace(/\s+/g, '')}`, label: P(REST.reserve) } : { page: 'visit', label: P(REST.visit) };
    page('home', { title: name, description: P(REST.homeDesc), sections: [
      { type: 'hero', title: tagline || P(REST.tagline), text: P(REST.heroText), placeholder: ['text'], image: await img('hero', 'dining', 'restaurant', REST.heroAlt), cta: reserve },
      { type: 'intro', title: P(REST.introTitle), body: P(REST.introText), placeholder: ['body'], ...(want.has('menu') ? { cta: { page: 'menu', label: P(REST.menuTitle) } } : {}) },
      ...(await locationStrip()),
      { type: 'cta', title: P(REST.reserve), cta: reserve }] });
    page('menu', { title: P(REST.menuTitle), slug: P(T('menu', 'carte', 'carta')), description: P(REST.menuDesc), sections: [{ type: 'hero', title: P(REST.menuTitle) }, { type: 'cards', title: P(REST.menuSec), items: REST.dishes.map(([title, text]) => ({ title: P(title), text: P(text), placeholder: true })) }] });
    page('visit', { title: P(REST.visit), slug: P(T('visit', 'venir', 'visitenos')), description: P(REST.visitDesc), sections: [{ type: 'hero', title: P(REST.visit) }, { type: 'location', title: P(COMMON.findUs) }, { type: 'faq', title: P(COMMON.faq), items: faqItems(REST.faq) }] });
  }

  if (vertical === 'professional') {
    Object.assign(base.brand, { schemaType: 'ProfessionalService', subline: briefText(brief.brand?.subline, def, codes) || P(PRO.subline), tagline: tagline || P(PRO.tagline), description: P(PRO.description) });
    const talk = contact.email ? { href: `mailto:${contact.email}`, label: P(PRO.talk) } : { page: 'contact', label: P(PRO.talk) };
    const services = (brief.services?.length ? brief.services.map(s => [briefText(s.title || s, def, codes), briefText(s.text || '', def, codes)]) : PRO.items.map(([a, b]) => [P(a), P(b)])).map(([title, text]) => ({ title, ...(text ? { text } : {}), ...(brief.services?.length ? {} : { placeholder: true }) }));
    page('home', { title: name, description: P(PRO.homeDesc), sections: [
      { type: 'hero', title: tagline || P(PRO.tagline), image: await img('hero', 'interior', 'studio', PRO.heroAlt), cta: talk },
      { type: 'cards', title: P(PRO.servicesSec), items: services, ...(want.has('services') ? { cta: { page: 'services', label: P(PRO.servicesTitle) } } : {}) },
      ...(await locationStrip()),
      { type: 'cta', title: P(PRO.talk), cta: talk }] });
    page('services', { title: P(PRO.servicesTitle), slug: P(T('services', 'services', 'servicios')), description: P(PRO.servicesDesc), sections: [{ type: 'hero', title: P(PRO.servicesTitle) }, { type: 'cards', title: P(PRO.servicesSec), items: services }] });
    page('about', { title: P(PRO.aboutTitle), slug: P(T('about', 'a-propos', 'quienes-somos')), description: P(PRO.aboutDesc), sections: [{ type: 'hero', title: P(PRO.aboutTitle) }, { type: 'intro', title: P(PRO.aboutSec), body: P(PRO.aboutText), placeholder: ['body'] }] });
    contactPage('contact', [{ type: 'faq', title: P(COMMON.faq), items: faqItems(PRO.faq) }]);
  }

  if (vertical === 'retail') {
    Object.assign(base.brand, { schemaType: 'Store', subline: briefText(brief.brand?.subline, def, codes) || P(RETAIL.subline), tagline: tagline || P(RETAIL.tagline), description: P(RETAIL.description) });
    const products = [];
    for (const [i, [title, text, price]] of (brief.products?.length ? brief.products.map(p => [briefText(p.title, def, codes), briefText(p.text || '', def, codes), p.price]) : RETAIL.items.map(([a, b, c]) => [P(a), P(b), samplePrice(c, brief.currency)])).entries()) {
      products.push({ ...(brief.products?.length ? {} : { placeholder: true }), title, ...(cellText(Object.values(text || {})[0]) ? { text } : {}), ...(price ? { price: { from: price, currency: brief.currency || 'EUR', per: 'none' } } : {}), image: { ...(await shot(`product-${i + 1}`, 'product', 'shop', { width: 1600, height: 1200 })), alt: Object.fromEntries(codes.filter(l => cellText(title[l])).map(l => [l, fill(P(PH)[l] ?? '', { what: fill(P(RETAIL.productAlt)[l] ?? '', { product: cellText(title[l]).toLowerCase() }) })])) } });
    }
    const visitCta = { page: want.has('visit') ? 'visit' : 'products', label: P(RETAIL.visitCta) };
    page('home', { title: name, description: P(RETAIL.homeDesc), sections: [
      { type: 'hero', title: tagline || P(RETAIL.tagline), image: await img('hero', 'interior', 'shop', RETAIL.heroAlt), cta: visitCta },
      { type: 'cards', title: P(RETAIL.productsSec), items: products.slice(0, 3) },
      ...(await locationStrip()),
      { type: 'cta', title: P(RETAIL.visitCta), cta: visitCta }] });
    page('products', { title: P(RETAIL.productsTitle), slug: P(T('products', 'produits', 'productos')), description: P(RETAIL.productsDesc), sections: [{ type: 'hero', title: P(RETAIL.productsTitle) }, { type: 'cards', title: P(RETAIL.productsSec), items: products }] });
    page('visit', { title: P(RETAIL.visit), slug: P(T('visit', 'venir', 'visitenos')), description: P(RETAIL.visitDesc), sections: [{ type: 'hero', title: P(RETAIL.visit) }, { type: 'location', title: P(COMMON.findUs) }, { type: 'faq', title: P(COMMON.faq), items: faqItems(RETAIL.faq) }] });
  }

  // the order the brief asked for (home first), and the brand's country name per locale for addresses
  const order = [...new Set(['home', ...(brief.pages || VERTICAL_PAGES[vertical]), ...VERTICAL_PAGES[vertical]])];
  base.pages = pages.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  if (contact.address?.country && !contact.address.countryName) base.contact = { ...contact, address: { ...contact.address, countryName: Object.fromEntries(codes.map(l => [l, regionName(contact.address.country, l)])) } };
  return base;
}

// ── model steps ─────────────────────────────────────────────────────────────────────────────────────────────────────
const COPY_KEYS = new Set(['title', 'text', 'body', 'eyebrow', 'description', 'tagline', 'q', 'a', 'bio', 'caption']);
const lastKey = path => path.replace(/\[\d+\]$/, '').split(/[.[\]]+/).filter(Boolean).filter(k => !/^\d+$/.test(k)).at(-1);
const parseJsonObject = reply => { try { const o = JSON.parse(String(reply).replace(/^[\s\S]*?(\{[\s\S]*\})[\s\S]*$/, '$1')); return isObj(o) ? o : null; } catch { return null; } };
const LANG_NAME = code => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; } };

/**
 * The model rewrites default-locale copy for this brand (same keys; no new facts; ≤ 1.5x + 80 chars). A rewritten value
 * drops its other-locale cells, which translateSpec then refills (marked needsReview). Never throws.
 */
export async function fillCopy(spec, chat, { brief = '', max = 60 } = {}) {
  if (typeof chat !== 'function') return { changed: 0, used: false };
  const def = spec.defaultLocale || (typeof spec.locales[0] === 'string' ? spec.locales[0] : spec.locales[0].code);
  const codes = new Set(spec.locales.map(l => (typeof l === 'string' ? l : l.code)));
  const targets = [];
  eachLocalised(spec, codes, (v, path) => { if (COPY_KEYS.has(lastKey(path)) && typeof v[def] === 'string' && v[def].trim() && targets.length < max) targets.push({ v, path }); });
  if (!targets.length) return { changed: 0, used: false };
  let out;
  try { out = parseJsonObject(await chat([{ role: 'system', content: copyPrompt(spec) }, { role: 'user', content: `${brief ? `Brief: ${clip(brief, 1500)}\n\n` : ''}${JSON.stringify(Object.fromEntries(targets.map((x, i) => [String(i), x.v[def]])), null, 1)}` }])); } catch { return { changed: 0, used: false }; }
  if (!out) return { changed: 0, used: false };
  let changed = 0;
  targets.forEach((x, i) => {
    const n = out[String(i)];
    if (typeof n !== 'string' || !n.trim() || n.trim() === x.v[def] || n.length > x.v[def].length * 1.5 + 80 || /[<>]/.test(n)) return;
    for (const k of Object.keys(x.v)) delete x.v[k];
    x.v[def] = n.trim();
    changed++;
  });
  return { changed, used: changed > 0 };
}

/**
 * Fill every missing locale cell by translating the default locale's text with the model, one request per locale.
 * Each translated cell becomes { text, needsReview: true }. Returns how many were filled and how many stay missing.
 */
export async function translateSpec(spec, chat, { from, batch = 80, markMissing = true } = {}) {
  const codes = spec.locales.map(l => (typeof l === 'string' ? l : l.code));
  const def = from || spec.defaultLocale || codes[0];
  const missing = new Map(codes.map(c => [c, []]));
  const isSrc = x => cellText(x) && !isUntranslated(x);
  eachLocalised(spec, new Set(codes), (v, path) => {
    let srcLoc = isSrc(v[def]) ? def : isSrc(v.en) ? 'en' : Object.keys(v).find(k => isSrc(v[k]));
    let src = srcLoc ? cellText(v[srcLoc]) : null;
    // round 18 review: a site with no English carries the starter's English as marked cells; translate from that
    if (!srcLoc) { const k = Object.keys(v).find(x => isUntranslated(v[x])); if (!k) return; srcLoc = v[k].from || 'en'; src = v[k].text; }
    // a cell still holding another language (an earlier pass had no model) is translated like a missing one
    for (const c of codes) if (!cellText(v[c]).trim() || isUntranslated(v[c])) missing.get(c).push({ v, path, src, srcLoc });
  });
  let translated = 0, untranslated = 0, used = false;
  for (const [code, list] of missing) {
    for (let i = 0; i < list.length; i += batch) {
      const part = list.slice(i, i + batch);
      let out = null;
      if (typeof chat === 'function') {
        try {
          out = parseJsonObject(await chat([
            { role: 'system', content: `You translate website copy into ${LANG_NAME(code)} (${code}). Translate the values of the JSON object: same keys, same meaning, natural ${LANG_NAME(code)} for a ${spec.copy?.industry || 'business'} website. Keep names, numbers, URLs and {placeholders} unchanged. No additions. Reply with the JSON object only.` },
            { role: 'user', content: JSON.stringify(Object.fromEntries(part.map((x, k) => [String(k), x.src])), null, 1) },
          ]));
        } catch { out = null; }
      }
      part.forEach((x, k) => {
        const s = out?.[String(k)];
        if (typeof s === 'string' && s.trim() && s.length <= x.src.length * 2.5 + 80 && !/[<>]/.test(s)) { x.v[code] = { text: s.trim(), needsReview: true }; translated++; used = true; }
        else {
          untranslated++;
          // no model (or a bad answer): the preview shows the source text marked [EN] and publishing refuses it until a
          // person types this locale's text (round 4: an English-only tagline stopped the whole build)
          if (markMissing) x.v[code] = { text: x.src, needsTranslation: true, from: x.srcLoc };
        }
      });
    }
  }
  return { translated, untranslated, used };
}

/**
 * The interface strings (menu, buttons, form labels) for a locale no table bundles, from the model, in the same
 * request shape as translateSpec. Returns the full table, or null when any key is missing, too long, holds markup or
 * lost one of its {placeholders} (the caller then keeps the English copies and marks the locale uiNeedsTranslation).
 */
export async function translateUi(code, have = {}, chat, industry = 'business') {
  if (typeof chat !== 'function') return null;
  const en = UI_STRINGS.en, keys = Object.keys(en).filter(k => typeof have[k] !== 'string');
  let out = null;
  try {
    out = parseJsonObject(await chat([
      { role: 'system', content: `You translate website copy into ${LANG_NAME(code)} (${code}). Translate the values of the JSON object: same keys, same meaning, natural ${LANG_NAME(code)} for a ${industry} website's menus, buttons and form labels. Keep names, numbers, URLs and {placeholders} unchanged. No additions. Reply with the JSON object only.` },
      { role: 'user', content: JSON.stringify(Object.fromEntries(keys.map(k => [k, en[k]])), null, 1) },
    ]));
  } catch { return null; }
  if (!out) return null;
  const table = { ...have };
  for (const k of keys) {
    const v = out[k], src = en[k];
    if (typeof v !== 'string' || !v.trim() || v.length > src.length * 3 + 40 || /[<>]/.test(v)) return null;
    if ((src.match(/\{\w+\}/g) || []).some(ph => !v.includes(ph))) return null;
    table[k] = v.trim();
  }
  return table;
}

// ── brief → spec ────────────────────────────────────────────────────────────────────────────────────────────────────
/** Validate a brief; returns a list of problems (empty when it can be turned into a spec). */
/**
 * Round 20 review: a brief problem as the site owner reads it (no field names such as brand.name, no "brief"); the
 * developer line stays in SiteBuildError.problems.
 */
export function plainBriefProblem(x) {
  const t = String(x);
  if (/^vertical must be one of/.test(t)) return `Choose what kind of business this is (${VERTICALS.join(', ')}).`;
  if (/^brand\.name is required/.test(t)) return 'Give the business a name.';
  if (/^locales must be/.test(t)) return 'Choose at least one language for the site.';
  if (/^pages /.test(t)) return 'Choose the pages of the site from the list for this kind of business.';
  if (/^siteImages must be/.test(t)) return 'Choose how the site gets its pictures.';
  const url = /^(bookingUrl|requestUrl|reservationsUrl) must be/.exec(t);
  if (url) return `The ${url[1] === 'requestUrl' ? 'appointment request' : url[1] === 'bookingUrl' ? 'booking' : 'reservations'} address must be a full secure web address starting with https://.`;
  if (/^a brief must be an object/.test(t)) return 'No details were given for the site.';
  const site = /^siteUrl (".*?"): siteUrl/.exec(t);
  if (site) { let u = ''; try { u = JSON.parse(site[1]); } catch { /* keep empty */ } return `The site address cannot be used: ${siteUrlPlain(u) || 'it is not a public secure (https) web address'}. Enter the address your site will live at (it starts with https://), or leave it empty and set it later in Site settings.`; }
  if (/hidden character/.test(t)) return t;
  // round 23: a town or district per language, or other names, that cannot be read (R23: a raw TypeError)
  const place = /^(clinics|properties)\[\d+\] (".*?"): (city|district|aliases) \((\w+)\)/.exec(t);
  if (place) {
    let who = ''; try { who = JSON.parse(place[2]); } catch { /* keep empty */ }
    const of = `the ${place[1] === 'clinics' ? 'clinic' : 'hotel'} "${who}"`;
    if (place[3] === 'aliases') return `The other names of ${of} must be a list of names (at most 20, each up to 80 characters), for example Chittagong for Chattogram.`;
    const what = place[3] === 'city' ? 'town' : 'district';
    if (place[4] === 'tooLong') return `The ${what} of ${of} is too long: 80 characters at most.`;
    if (place[4] === 'empty') return `The ${what} of ${of} has an empty name. Type the name, or leave that language out.`;
    return `The ${what} of ${of} must be written as one name, or as one name for each language of the site (for example Dhaka in English and ঢাকা in Bangla).`;
  }
  return 'Some details for the site are missing or not valid. Ask your web team to check them.';
}
export function briefProblems(brief) {
  const p = [];
  if (!brief || typeof brief !== 'object') return ['a brief must be an object'];
  if (!normaliseVertical(brief.vertical || brief.industry)) p.push(`vertical must be one of ${VERTICALS.join(', ')} (got ${JSON.stringify(brief.vertical || brief.industry || null)})`);
  if (!(brief.brand?.name || brief.name)) p.push('brand.name is required');
  if (brief.locales != null && (!Array.isArray(brief.locales) || !brief.locales.length)) p.push('locales must be a non-empty array like ["en", "fr"]');
  if (brief.pages != null && !Array.isArray(brief.pages)) p.push('pages must be an array of page ids');
  if (brief.siteImages != null && !SITE_IMAGE_MODES.includes(brief.siteImages)) p.push(`siteImages must be one of ${SITE_IMAGE_MODES.join(', ')}`);
  const v = normaliseVertical(brief.vertical || brief.industry);
  if (v && Array.isArray(brief.pages)) { const bad = brief.pages.filter(x => !VERTICAL_PAGES[v].includes(x)); if (bad.length) p.push(`pages ${bad.join(', ')} are not ${v} pages (have: ${VERTICAL_PAGES[v].join(', ')})`); }
  for (const k of ['bookingUrl', 'requestUrl', 'reservationsUrl']) if (brief[k] != null) { try { if (new URL(brief[k]).protocol !== 'https:') p.push(`${k} must be https`); } catch { p.push(`${k} must be an absolute https URL`); } }
  // round 20: a bidirectional control character in a name or title (R20: U+202E in the brand reversed the text on
  // every page, <title> included); the message is the owner's sentence (it is also SiteBuildError.messages)
  for (const f of bidiFields(brief)) p.push(bidiMessage(f, /^(brand\.name|name)$/.test(f.path) ? 'business name' : null));
  // round 22: the site's public address from the brief wizard (siteUrl); the older baseUrl key is passed through and
  // publishing waits while it is a reserved or placeholder name
  if (brief.siteUrl != null && String(brief.siteUrl).trim() && siteUrlProblem(brief.siteUrl)) p.push(`siteUrl ${JSON.stringify(String(brief.siteUrl).slice(0, 200))}: ${siteUrlProblem(brief.siteUrl)}`);
  // round 23: a clinic's or hotel's town and district are a name or { <language>: name }, its other names (aliases) a
  // list of names (R23: city: { bn, en } crashed briefToSpec with "Iterable yielded #<Object> which is not a string")
  for (const list of ['clinics', 'properties']) if (Array.isArray(brief[list])) brief[list].forEach((c, i) => {
    if (!isObj(c)) return;
    const nm = typeof c.name === 'string' ? c.name : isObj(c.name) ? Object.values(c.name).find(x => typeof x === 'string') : null;
    const who = JSON.stringify(String(nm || c.id || `${list === 'clinics' ? 'clinic' : 'hotel'} ${i + 1}`).slice(0, 80));
    for (const f of ['city', 'district']) for (const why of placeNameProblems(c[f])) p.push(`${list}[${i}] ${who}: ${f} (${why}) must be a name or { <language>: name } with names up to 80 characters`);
    for (const why of aliasProblems(c.aliases)) p.push(`${list}[${i}] ${who}: aliases (${why}) must be a list of up to 20 names of up to 80 characters`);
  });
  return p;
}

/**
 * Round 23: a clinic's or hotel's town and district per site language. The starter keeps writing its sentences with the
 * default-language name (city: string); the per-language names travel as cityNames / districtNames (null when every
 * language has the same name), names given for languages the site does not have join the other names (aliases).
 */
function placeNamesInBrief(brief, codes, def) {
  const one = c => {
    if (!isObj(c)) return c;
    const city = placeNames(c.city, codes, def), district = placeNames(c.district, codes, def);
    const aliases = [...new Set([...(c.aliases || []), ...city.extra, ...district.extra].map(x => String(x).trim()).filter(Boolean))];
    return { ...c, city: city.text, ...(city.names ? { cityNames: city.names } : {}), ...(c.district != null ? { district: district.text } : {}), ...(district.names ? { districtNames: district.names } : {}), ...(aliases.length ? { aliases } : { aliases: undefined }) };
  };
  return { ...brief, ...(Array.isArray(brief.clinics) ? { clinics: brief.clinics.map(one) } : {}), ...(Array.isArray(brief.properties) ? { properties: brief.properties.map(one) } : {}) };
}

/**
 * A short brief → a complete spec. options: imageDir (required: placeholder photos are written there), chat (the model;
 * or useModel: true for the model pool), translate (default true when a model is available), strictTranslations.
 */
/**
 * The claims a brief makes (round 8): every claim word in its own text (spa, restaurant, pool, gym, wifi, safari, a
 * clinic service), the services its clinics and clinicians list, and what the kind of business implies (a restaurant
 * serves meals; a spa has baths; a safari camp, only named as one, has game drives). claimProblems (site-builder.js)
 * refuses any other claim that is not marked placeholder.
 */
export function briefClaims(brief = {}, vertical = normaliseVertical(brief.vertical || brief.industry), kind = null) {
  const out = new Set();
  const SKIP = new Set(['generated', 'mobile', 'bookingUrl', 'requestUrl', 'reservationsUrl', 'baseUrl', 'siteUrl', 'email', 'phone', 'palette', 'ui', 'locales', 'defaultLocale', 'currency', 'zipTable', 'geo', 'emergencyNumber', 'emergencyNumberOverride', 'machineTranslationLater', 'translation', 'pages', 'vertical', 'industry', 'kind', 'setting', 'season']);
  const walk = v => { if (typeof v === 'string') { for (const c of claimsIn(v)) out.add(c.key); return; } if (Array.isArray(v)) return v.forEach(walk); if (isObj(v)) for (const [k, x] of Object.entries(v)) if (!SKIP.has(k)) walk(x); };
  walk(brief);
  for (const c of brief.clinics || []) for (const k of c.services || []) if (typeof k === 'string') out.add(`svc:${k}`);
  for (const v of brief.providers || []) if (typeof v.specialty === 'string') out.add(`svc:${v.specialty}`);
  if (vertical === 'restaurant') out.add('restaurant');
  if (kind === 'spa') out.add('spa');
  return [...out].sort();
}

/**
 * Round 22: digits typed in any script in the brief's number fields (emergency number, phones, postcodes) as ASCII
 * digits (R22: the wizard took "۱۱۵" and publishing then said it did not match 115). A copy; the brief is not changed.
 */
const BRIEF_DIGIT_KEYS = new Set(['emergencyNumber', 'phone', 'fax', 'postalCode', 'postcode', 'zip']);
export function foldBriefDigits(brief) {
  const walk = (v, on) => (typeof v === 'string' ? (on ? foldDigits(v) : v) : Array.isArray(v) ? v.map(x => walk(x, on)) : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, on || BRIEF_DIGIT_KEYS.has(k))])) : v);
  return isObj(brief) ? walk(brief, false) : brief;
}

export async function briefToSpec(brief, { imageDir, chat = null, useModel = 'auto', translate = true, strictTranslations = false, probe = modelAvailable, chatFactory = poolChatFn, embed = 'auto', siteImages = null, photoPainter = null, photoWaitMs = undefined, mapSource = null } = {}) {
  brief = foldBriefDigits(brief);
  if (isObj(brief) && brief.siteUrl != null && siteUrlNormal(brief.siteUrl)) brief = { ...brief, baseUrl: siteUrlNormal(brief.siteUrl) };
  const problems = briefProblems(brief);
  // round 20: messages are the same problems without the developer prefix, for a person (the Site CMS shows those)
  if (problems.length) throw Object.assign(new SiteBuildError(problems.map(x => `brief: ${x}`)), { messages: problems.map(plainBriefProblem) });
  if (!imageDir) throw new Error('imageDir is required (placeholder photos are written there)');
  const vertical = normaliseVertical(brief.vertical || brief.industry);
  // round 8: locale codes are compared in lower case everywhere (pt-BR and pt-br are one locale; R8 found "no text for
  // pt-br" on every string because the starter keyed cells pt-br and the translator pt-BR). The builder writes the
  // canonical tag (pt-BR) into <html lang>, hreflang and the switcher; strings come from the base language (pt).
  const locales = (brief.locales?.length ? brief.locales : ['en']).map(l => (typeof l === 'string' ? l.toLowerCase() : { ...l, code: String(l.code).toLowerCase() }));
  const codes = locales.map(l => String(typeof l === 'string' ? l : l.code).toLowerCase());
  const def = String(brief.defaultLocale || codes[0]).toLowerCase();
  brief = placeNamesInBrief(brief, codes, def);
  // round 6: the model runs by default when one answers (useModel 'auto'); with none, strings stay marked [EN] and
  // publishing waits for a person. 'auto' only probes when the site has a locale the starters cannot write.
  let auto = false;
  if (useModel === 'auto' && !chat) {
    const starterLangs = new Set(['en', 'fr', 'es']);
    const needs = codes.some(c => !starterLangs.has(c.split('-')[0]));
    auto = needs && autoModelAllowed() && (await probe().catch(() => false)) === true;
    useModel = auto;
  }
  if (useModel && !chat) chat = await chatFactory();
  const t0 = Date.now();
  // round 8: the scene and the kind of house from the brief's meaning (site-classify.js): every label scored over the
  // brief, with the local embedding model's bounded evidence when one answers (never under tests or with
  // CHANDRA_SITE_MODEL=off), then checked. The scores and evidence go into report.look.
  const emb = embed === 'auto' ? (useModel === false ? null : await localEmbedder()) : embed;
  const meaning = [brief.brand?.name || brief.name, brief.brand?.tagline || brief.tagline, brief.description, brief.text, brief.contact?.address?.city, ...(brief.rooms || []).map(r => r.type), ...(brief.amenities || []).map(textOfBrief), ...(brief.properties || []).map(h => `${h.name || ''} ${h.city || ''}`)].map(textOfBrief).filter(Boolean).join('. ');
  const extra = emb && vertical === 'hospitality' ? await embeddingEvidence(meaning, emb) : null;
  const look = detectSetting({ ...brief, locales }, vertical, { extra, explain: true });
  const kind = vertical === 'hospitality' ? hotelKind(brief) : null;
  // round 9: opt-in generated pictures (site-photos.js); 'art' (the default) keeps the drawn placeholders only
  const imageMode = SITE_IMAGE_MODES.includes(siteImages || brief.siteImages) ? (siteImages || brief.siteImages) : 'art';
  const photos = imageMode === 'generated' ? { mode: 'generated', queue: [] } : null;
  const noEnglish = !codes.some(c => String(c).toLowerCase().split('-')[0] === 'en');
  const spec = await NO_ENGLISH.run(noEnglish, () => starter(vertical, { ...brief, locales }, { imageDir, codes, def, look, photos }));
  let imagesReport = { mode: imageMode };
  if (photos) {
    try { imagesReport = await applyGeneratedPhotos(photos.queue, { imageDir, max: Number(brief.maxSitePhotos) > 0 ? Math.min(40, Math.floor(Number(brief.maxSitePhotos))) : undefined, painter: photoPainter || workerPainter({ waitMs: photoWaitMs, outDir: join(imageDir, '..', 'painted') }) }); }
    catch (e) { imagesReport = { mode: 'generated', requested: photos.queue.length, generated: 0, fallback: [{ image: '*', reason: String(e.message).slice(0, 200) }] }; }
  }
  // round 10: the "Find us" card is drawn by the builder from the coordinates (site-map.js), always offline. Opt-in
  // brief.siteMap = 'offline' draws the real roads and water around the point from an offline map archive on this
  // network when one covers it (never the public internet); any failure leaves the card
  let mapReport = { mode: 'card', geo: !!validGeo(spec.contact?.geo) };
  if (brief.siteMap === 'offline' || mapSource) {
    const geo = validGeo(spec.contact?.geo);
    if (!geo) mapReport = { mode: 'card', geo: false, why: 'no contact.geo coordinates' };
    else {
      const got = await (mapSource || offlineMapArt)(geo).catch(e => ({ art: null, why: String(e.message).slice(0, 200) }));
      if (got?.art) { for (const pg of spec.pages) for (const sec of pg.sections) if (sec.type === 'location') sec.mapArt = got.art; mapReport = { mode: 'offline', geo: true, source: got.source || null, tiles: got.tiles || 0 }; }
      else mapReport = { mode: 'card', geo: true, why: got?.why || 'no offline map' };
    }
  }
  spec.claims = { allowed: briefClaims(brief, vertical, kind) };
  if (strictTranslations) spec.strictTranslations = true;
  // round 18: the owner may publish starter copy in the source language and let the model pool translate it later
  if (brief.machineTranslationLater === true || brief.translation === 'machine-later') spec.machineTranslationLater = true;
  const copy = chat && !auto ? await fillCopy(spec, chat, { brief: [brief.text, brief.description].filter(Boolean).join('\n') }) : { changed: 0, used: false };
  const tr = translate ? await translateSpec(spec, chat, { from: def }) : { translated: 0, untranslated: 0, used: false };
  // a locale with no built-in interface strings (menu, buttons, form labels): the preview uses English copies, listed
  // in uiNeedsTranslation, and publishing refuses them until spec.ui.<code> is translated
  if (brief.ui) spec.ui = JSON.parse(JSON.stringify(brief.ui));
  // round 7: with a model, the missing interface strings are translated too (listed in uiNeedsReview for a person to
  // read; every {placeholder} must survive, else English copies stay and publishing waits)
  for (const c of codes) if (missingUiStrings(c, spec.ui).length) {
    const done = chat ? await translateUi(c, spec.ui?.[c] || {}, chat, spec.copy?.industry) : null;
    if (done) { spec.ui = { ...(spec.ui || {}), [c]: done }; spec.uiNeedsReview = [...new Set([...(spec.uiNeedsReview || []), c])]; continue; }
    spec.ui = { ...(spec.ui || {}), [c]: { ...UI_STRINGS.en, ...(spec.ui?.[c] || {}) } };
    spec.uiNeedsTranslation = [...new Set([...(spec.uiNeedsTranslation || []), c])];
  }
  let needsReview = 0, needsTranslation = 0;
  eachLocalised(spec, new Set(codes), v => { for (const c of codes) { if (isUntranslated(v[c])) needsTranslation++; else if (isObj(v[c]) && v[c].needsReview) needsReview++; } });
  const placeholders = placeholderList(spec);
  return { spec, report: { images: imagesReport, map: mapReport, vertical, locales: codes, defaultLocale: def, pages: spec.pages.map(p => p.id), look: { setting: look.setting, kind, method: extra ? 'tokens+embedding' : 'tokens', scores: look.scores, evidence: look.evidence?.slice(0, 16), claims: spec.claims.allowed }, model: { copy: copy.changed, translated: tr.translated, used: copy.used || tr.used, auto }, untranslated: tr.untranslated, needsReview, needsTranslation, uiNeedsTranslation: spec.uiNeedsTranslation || [], uiNeedsReview: spec.uiNeedsReview || [], ...(spec.emergency ? { emergency: spec.emergency } : {}), ...(spec.machineTranslationLater ? { machineTranslationLater: true } : {}), placeholders: { count: placeholders.length, list: placeholders }, ms: Date.now() - t0 } };
}

/** Whether 'auto' may look for a model: not under the test runner (NODE_TEST_CONTEXT) and not CHANDRA_SITE_MODEL=off. */
export const autoModelAllowed = (env = process.env) => env.CHANDRA_SITE_MODEL !== 'off' && !env.NODE_TEST_CONTEXT;
/** A model answers: the local Ollama lists its models within 1.5 s, or a remote pool machine is healthy. */
export async function modelAvailable() {
  try { const { OLLAMA_URL } = await import('../config.js'); const r = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(1500) }); if (r.ok) return true; } catch { /* not answering */ }
  try { const { modelPoolStatus } = await import('../intelligence/model-pool.js'); return modelPoolStatus().hosts.some(h => !h.local && h.healthy); } catch { return false; }
}
/** The model pool as a chat function (null when it cannot be loaded). Used when asked (useModel) or when one answers ('auto'). */
async function poolChatFn() {
  try {
    const { chatOllama } = await import('../commerce/shared.js');
    return msgs => chatOllama(msgs, { priority: 'goal', label: 'site-spec', temperature: 0.3, maxTokens: 4000, format: 'json', timeoutMs: 120_000 });
  } catch { return null; }
}

/** briefToSpec → buildSite (→ runQualityGate when gate is truthy). Returns { spec, report, build, gate }. */
export async function buildFromBrief(brief, { outDir, imageDir, chat, useModel, strictTranslations, gate = false, gateOptions = {} } = {}) {
  const { spec, report } = await briefToSpec(brief, { imageDir, chat, useModel, strictTranslations });
  const build = await buildSite(spec, { outDir, baseDir: imageDir, strictTranslations });
  const g = gate ? await runQualityGate(outDir, gateOptions) : null;
  return { spec, report, build, gate: g };
}
