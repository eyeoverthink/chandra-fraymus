// Brief → site spec. A short brief (vertical, brand, locales, pages wanted, a few facts) becomes a complete, valid
// spec for server/media/site-builder.js without anyone writing 200 lines of JSON.
//
//   briefToSpec(brief, { imageDir, chat, strictTranslations })  → { spec, report }
//   translateSpec(spec, chat, { from })                         → fills missing locales, each cell { text, needsReview }
//   buildFromBrief(brief, { outDir, imageDir, chat, gate })     → briefToSpec + buildSite (+ the quality gate)
//
// Deterministic first: each vertical (hospitality, clinic, restaurant, professional, retail) has a starter whose copy
// ships in English, French and Spanish, so a brief in those languages builds and passes the gate with no model at all.
// A model (the model pool, when one answers: pass chat, or useModel: true) only does two things, both checked:
//   1. fillCopy: rewrite the default-locale copy strings for this brand (same keys, length-bounded, no new facts);
//      a rewritten string drops its other-language cells, so they are re-translated rather than left stale;
//   2. translateSpec: fill every locale cell that is missing (another language, or brief text given in one language),
//      marking each { text, needsReview: true }. The build passes and reports them, the CMS shows a review badge, and
//      strictTranslations: true makes the build refuse them until a person has edited (reviewed) each one.
// Without a model, a locale the starters do not cover stays missing and the build fails with the list of strings —
// never an English fallback.
import { join } from 'node:path';
import { buildSite, copyPrompt, eachLocalised, cellText, isUntranslated, missingUiStrings, placeholderList, runQualityGate, SiteBuildError, UI_STRINGS } from './site-builder.js';
import { artPhoto, clinicSetting, detectSetting, initialsOf, OUTDOOR_SETTINGS, settingOf } from './site-art.js';

const hashSeed = s => { let h = 2166136261; for (const ch of String(s || '')) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0; return h; };

export const VERTICALS = ['hospitality', 'clinic', 'restaurant', 'professional', 'retail'];
const VERTICAL_ALIASES = { hotel: 'hospitality', hotels: 'hospitality', 'hotel-group': 'hospitality', lodging: 'hospitality', healthcare: 'clinic', medical: 'clinic', clinics: 'clinic', health: 'clinic', food: 'restaurant', cafe: 'restaurant', services: 'professional', 'professional-services': 'professional', consulting: 'professional', law: 'professional', accounting: 'professional', shop: 'retail', store: 'retail', product: 'retail', products: 'retail' };
export const normaliseVertical = v => { const k = String(v || '').toLowerCase().trim(); return VERTICALS.includes(k) ? k : VERTICAL_ALIASES[k] || null; };

// ── small helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const slug = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const T = (en, fr, es) => ({ en, fr, es });
const fill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
const clip = (s, n) => String(s ?? '').slice(0, n);

/** A starter phrase { en, fr, es } with {vars} filled, keeping only the site's locales (others are left missing). */
function phrase(p, vars, codes) {
  const out = {};
  for (const c of codes) { const base = c.split('-')[0]; const v = p[c] ?? p[base]; if (v != null) out[c] = fill(v, vars); }
  return out;
}
/**
 * A counted phrase { <locale>: { one, few, many, other… } } for n, per locale: Intl.PluralRules picks the category,
 * falling back to "other" (and to "one" when n is 1 and the locale has no "one" form of its own). {n} is filled.
 */
export function plural(forms, n, codes, vars = {}) {
  const out = {};
  for (const c of codes) {
    const base = c.split('-')[0], f = forms[c] ?? forms[base];
    if (!f) continue;
    let cat = 'other';
    try { cat = new Intl.PluralRules(c).select(n); } catch { /* unknown tag: other */ }
    const s = f[cat] ?? (n === 1 ? f.one : null) ?? f.other;
    if (s != null) out[c] = fill(s, { ...vars, n });
  }
  return out;
}
/** Brief text: a string is the default locale's text (others get translated), an object is per locale already. */
function briefText(v, def) {
  if (v == null || v === '') return null;
  if (isObj(v)) return { ...v };
  return { [def]: String(v) };
}
const regionName = (code, lang) => { try { return new Intl.DisplayNames([lang], { type: 'region' }).of(String(code).toUpperCase()) || code; } catch { return code; } };

// ── starter copy (en / fr / es) ──────────────────────────────────────────────────────────────────────────────────────
const PH = T('Placeholder image: {what}', 'Image provisoire : {what}', 'Imagen provisional: {what}');
// a var may itself be per-locale ({ en, fr, es }, e.g. the scene a picture shows): each locale takes its own
const alt = (what, vars, codes) => { const out0 = {}; for (const c of codes) { const v = Object.fromEntries(Object.entries(vars || {}).map(([k, x]) => [k, isObj(x) ? x[c] ?? x[c.split('-')[0]] : x])); Object.assign(out0, phrase(what, v, [c])); } const w = out0; const out = {}; for (const c of codes) if (w[c] != null) out[c] = fill(phrase(PH, {}, [c])[c] ?? '', { what: w[c] }); return out; };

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
  expDesc: T('Dining, spa and the small things that make a stay at {brand}.', 'Table, spa et les petites attentions d’un séjour chez {brand}.', 'Restaurante, spa y los pequeños detalles de una estancia en {brand}.'),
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

const CLINIC = {
  subline: T('Clinics', 'Centres de santé', 'Clínicas'),
  tagline: T('Care close to home, in {cityList}.', 'Des soins près de chez vous, à {cityList}.', 'Atención cerca de casa, en {cityList}.'),
  description: T('{brand} runs community clinics in {cityList}.', '{brand} gère des centres de santé à {cityList}.', '{brand} tiene clínicas comunitarias en {cityList}.'),
  homeDesc: T('{brand}: find a clinic, meet our clinicians and request an appointment.', '{brand} : trouvez un centre, découvrez nos praticiens et demandez un rendez-vous.', '{brand}: busque una clínica, conozca a nuestros profesionales y pida una cita.'),
  heroTitle: T('Care close to home', 'Des soins près de chez vous', 'Atención cerca de casa'),
  heroText: T('Family medicine, pediatrics and more, in {langList}.', 'Médecine générale, pédiatrie et plus, en {langList}.', 'Medicina familiar, pediatría y más, en {langList}.'),
  heroAlt: T('a clinic building on a sunny street', 'un centre de santé dans une rue ensoleillée', 'un edificio de clínica en una calle soleada'),
  request: T('Request an appointment', 'Demander un rendez-vous', 'Pedir una cita'),
  // plural forms per locale (Intl.PluralRules categories): R6 found "Un equipo, 1 clínicas"
  introTitle: { en: { one: 'One team, one clinic', other: 'One team, {n} clinics' }, fr: { one: 'Une équipe, un centre', other: 'Une équipe, {n} centres' }, es: { one: 'Un equipo, una clínica', other: 'Un equipo, {n} clínicas' } },
  introText: T('Your record follows you between our clinics, so you can visit whichever is closest.', 'Votre dossier vous suit d’un centre à l’autre : allez dans celui qui est le plus proche.', 'Su expediente le acompaña entre nuestras clínicas, así que puede ir a la que le quede más cerca.'),
  introTextOne: T('Your record stays with the team that knows you, so each visit picks up where the last one left off.', 'Votre dossier reste auprès de l’équipe qui vous connaît : chaque visite reprend là où la précédente s’est arrêtée.', 'Su expediente se queda con el equipo que le conoce, así cada visita continúa donde terminó la anterior.'),
  findClinic: T('Find a clinic', 'Trouver un centre', 'Buscar una clínica'),
  findSlug: T('find-a-clinic', 'trouver-un-centre', 'buscar-clinica'),
  findDesc: T('Addresses, opening hours and services of every {brand} clinic. Sort them by distance from your ZIP code.', 'Adresses, horaires et services de chaque centre {brand}. Triez-les par distance depuis votre code postal.', 'Direcciones, horarios y servicios de todas las clínicas de {brand}. Ordénelas por distancia desde su código postal.'),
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
  notice: T('Please do not include symptoms, diagnoses or other medical details. We use what you send only to arrange your visit, and our scheduling team replies within one working day. In an emergency, call {emergency}.', 'N’indiquez ni symptômes, ni diagnostic, ni autre information médicale. Nous utilisons ces informations uniquement pour organiser votre visite ; notre équipe répond sous un jour ouvré. En cas d’urgence, appelez le {emergency}.', 'No incluya síntomas, diagnósticos ni otros datos médicos. Usamos lo que envía solo para organizar su visita; nuestro equipo de citas responde en un día hábil. En caso de emergencia, llame al {emergency}.'),
  consent: T('I agree that {brand} may contact me about this request.', 'J’accepte que {brand} me contacte au sujet de cette demande.', 'Acepto que {brand} me contacte sobre esta solicitud.'),
  privacyTitle: T('Privacy notice', 'Politique de confidentialité', 'Aviso de privacidad'),
  privacySlug: T('privacy', 'confidentialite', 'privacidad'),
  privacyDesc: T('How {brand} uses what you send through this website.', 'Comment {brand} utilise ce que vous envoyez via ce site.', 'Cómo usa {brand} lo que envía a través de esta web.'),
  privacySec: T('What we collect and why', 'Ce que nous recueillons et pourquoi', 'Qué recogemos y por qué'),
  privacyBody: T('The appointment form collects your name, how to reach you and when you would like to come. We use it only to arrange your visit and delete requests that did not lead to a visit after 90 days.\n\nThis page is a starting point. Have it reviewed against your own obligations before the site goes live.', 'Le formulaire de rendez-vous recueille votre nom, vos coordonnées et vos disponibilités. Nous les utilisons uniquement pour organiser votre visite et supprimons après 90 jours les demandes qui n’ont pas abouti.\n\nCette page est un point de départ. Faites-la relire au regard de vos propres obligations avant la mise en ligne.', 'El formulario de citas recoge su nombre, cómo contactarle y cuándo desea venir. Lo usamos solo para organizar su visita y borramos a los 90 días las solicitudes que no terminaron en cita.\n\nEsta página es un punto de partida. Haga que la revisen según sus propias obligaciones antes de publicar la web.'),
  footerNote: T('If this is an emergency, call {emergency}.', 'En cas d’urgence, appelez le {emergency}.', 'Si es una emergencia, llame al {emergency}.'),
  services: {
    family: [T('Family medicine', 'Médecine générale', 'Medicina familiar'), 'PrimaryCare'],
    pediatrics: [T('Pediatrics', 'Pédiatrie', 'Pediatría'), 'Pediatric'],
    womens: [T('Women’s health', 'Santé des femmes', 'Salud de la mujer'), 'Gynecologic'],
    behavioral: [T('Behavioral health', 'Santé mentale', 'Salud mental'), 'Psychiatric'],
    vaccines: [T('Vaccinations', 'Vaccinations', 'Vacunas'), null],
    lab: [T('Lab tests', 'Analyses', 'Análisis clínicos'), 'LaboratoryScience'],
    dental: [T('Dental care', 'Soins dentaires', 'Odontología'), 'Dentistry'],
  },
  bios: {
    family: T('Family clinician seeing patients of every age, with a special interest in preventive care.', 'Praticien de médecine générale qui suit des patients de tout âge, avec un intérêt particulier pour la prévention.', 'Profesional de medicina familiar que atiende a pacientes de todas las edades, con especial interés en la prevención.'),
    pediatrics: T('Pediatrician caring for children from birth to 18.', 'Pédiatre qui suit les enfants de la naissance à 18 ans.', 'Pediatra que atiende a niños desde el nacimiento hasta los 18 años.'),
    womens: T('Women’s health from adolescence to menopause, including prenatal care.', 'Santé des femmes de l’adolescence à la ménopause, y compris le suivi de grossesse.', 'Salud de la mujer desde la adolescencia hasta la menopausia, incluido el control prenatal.'),
    behavioral: T('Short-term therapy and help finding longer-term care.', 'Thérapie brève et aide pour trouver un suivi à plus long terme.', 'Terapia breve y ayuda para encontrar atención a largo plazo.'),
    dental: T('General dentistry for children and adults.', 'Soins dentaires pour enfants et adultes.', 'Odontología general para niños y adultos.'),
    lab: T('Runs the clinic laboratory.', 'Responsable du laboratoire du centre.', 'Responsable del laboratorio de la clínica.'),
    vaccines: T('Runs the vaccination clinic.', 'Responsable des vaccinations.', 'Responsable de vacunación.'),
  },
  faq: [
    [T('Do I need to be a patient already?', 'Faut-il déjà être patient ?', '¿Necesito ser paciente ya?'), T('No. Choose “New patient” on the form and we will help you register.', 'Non. Choisissez « Nouveau patient » dans le formulaire et nous vous aiderons à vous inscrire.', 'No. Elija «Paciente nuevo» en el formulario y le ayudaremos a registrarse.')],
    [T('Which languages do you speak?', 'Quelles langues parlez-vous ?', '¿Qué idiomas hablan?'), T('Every clinic can see you in {langList}. Each clinician’s languages are on their profile.', 'Chaque centre vous reçoit en {langList}. Les langues de chaque praticien figurent sur sa fiche.', 'Todas las clínicas le atienden en {langList}. Los idiomas de cada profesional aparecen en su ficha.')],
  ],
};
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
  const k = String(type ?? 'classic').toLowerCase().trim().replace(/[\s_]+/g, '-') || 'classic';
  const coast = setting === 'coastal' || setting === 'aegean';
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
async function starter(vertical, brief, { imageDir, codes, def }) {
  const name = clip(brief.brand?.name || brief.name, 80);
  const contact = brief.contact || {};
  const city = clip(brief.brand?.city || brief.city || contact.address?.city || '', 80);
  const P = (p, vars = {}) => phrase(p, { brand: name, city, ...vars }, codes);
  // placeholder art follows the brief's setting and season (site-art.js): each picture gets its own seed, so no two
  // items share a drawing; art records setting:subject:seed (the CMS lists placeholder art first: "add real photos")
  const look = detectSetting(brief, vertical);
  let seed = (hashSeed(name) % 9000) + 1;
  const shot = async (n, subject, setting = look.setting, size = {}, extra = {}) => {
    const s = seed++;
    await artPhoto(join(imageDir, `${n}.jpg`), { subject, setting, season: look.season, seed: s, accent: look.accent, w: size.width || 2400, h: size.height || 1600, ...extra });
    return { src: `${n}.jpg`, art: `${setting}:${subject}:${s}` };
  };
  const img = async (n, subject, setting, what, vars, size, extra) => { const { src, art } = await shot(n, subject, setting, size, extra); return { src, alt: alt(what, { brand: name, city, ...vars }, codes), art }; };
  // placeholder facts: the fields of an object this starter had to invent (see placeholderList in site-builder.js)
  const ph = (obj, fields) => { const f = fields === true ? true : fields.filter(Boolean); return f === true || f.length ? { ...obj, placeholder: f } : obj; };
  const faqItems = list => list.map(([q, a]) => ph({ q: P(q), a: P(a) }, ['a']));
  const tagline = briefText(brief.brand?.tagline || brief.tagline, def);
  const want = new Set([...(brief.pages?.length ? brief.pages : VERTICAL_PAGES[vertical]).filter(p => VERTICAL_PAGES[vertical].includes(p)), 'home', ...(REQUIRED_PAGES[vertical] || [])]);
  const pages = [];
  // the brand link is the way home, so the header row keeps its width for the pages people look for
  const page = (id, data) => { if (want.has(id)) pages.push({ id, ...(id === 'home' ? { nav: false } : {}), ...data }); };
  const base = { brand: { name }, locales: brief.locales, defaultLocale: def, baseUrl: brief.baseUrl || 'https://www.example.com', palette: { ...PALETTES[vertical], ...(brief.palette || {}) }, contact, footer: { exploreLabel: P(COMMON.explore), ...(brief.legalName ? { legalName: brief.legalName } : {}) }, copy: { industry: { hospitality: 'luxury hospitality', clinic: 'healthcare', restaurant: 'restaurant', professional: 'professional services', retail: 'independent retail' }[vertical] } };
  // home "find us" strip: the address beside a picture of the place (its own drawing, in the brief's setting)
  const outdoor = OUTDOOR_SETTINGS.includes(look.setting) ? look.setting : detectSetting({ ...brief, setting: null }, 'hospitality').setting;
  const locationStrip = async () => (contact.address?.city ? [{ type: 'location', title: P(COMMON.findUs), tone: 'surface', image: await img('location', 'exterior', outdoor, SCENE[outdoor], {}, { width: 1600, height: 1200 }) }] : []);
  const contactPage = (id, extra = []) => page(id, { title: P(COMMON.contactTitle), description: P(COMMON.contactDesc), slug: P(T('contact', 'contact', 'contacto')), sections: [{ type: 'hero', title: P(COMMON.contactTitle) }, { type: 'location', title: P(COMMON.findUs) }, ...extra] });

  if (vertical === 'hospitality') {
    const props = (brief.properties || []).map((h, i) => ({ id: slug(h.id || h.name) || `hotel-${i + 1}`, ...h }));
    const group = props.length > 1;
    const cities = props.length ? [...new Set(props.map(h => h.city).filter(Boolean))] : [city].filter(Boolean);
    const cityList = l => new Intl.ListFormat(l, { style: 'long', type: 'conjunction' }).format(cities);
    const perLocale = (p, f) => Object.fromEntries(Object.entries(P(p)).map(([l, s]) => [l, f(s, l)]));
    // one hotel or a group: the copy says which (H = the group's phrase, or the single hotel's when there is one)
    const H = k => (!group && HOSP.one[k] ? HOSP.one[k] : HOSP[k]);
    const noCity = !cities.length;
    Object.assign(base.brand, { schemaType: group ? 'Organization' : 'Hotel', subline: briefText(brief.brand?.subline, def) || P(H('subline')), tagline: tagline || P(H('tagline')), description: perLocale(!group && noCity ? HOSP.one.descriptionNoCity : H('description'), (s, l) => fill(s, { cities: cityList(l) })) });
    base.booking = { engineUrl: brief.bookingUrl || 'https://booking.example.com/availability', note: P(HOSP.bookNote), ...(brief.booking || {}) };
    const scene = SCENE[look.setting] ? look.setting : 'texture';
    const hero = await img('hero', 'hero', scene, SCENE[scene], {});
    // each house is drawn in its own city's setting (a coastal house in an alpine group stays coastal); its country
    // decides when its city is not one the art knows
    const propSetting = h => settingOf(`${h.city || ''} ${h.name || ''} ${cellText(h.text) || ''}`, null, { country: h.country, region: h.region }) || scene;
    const propItems = [];
    for (const h of props) {
      const ps = propSetting(h);
      propItems.push({ id: h.id, name: h.name, bookingCode: h.bookingCode || h.id.toUpperCase().slice(0, 12), address: { street: h.street, city: h.city, postalCode: h.postalCode, country: h.country, countryName: Object.fromEntries(codes.map(l => [l, regionName(h.country || 'IT', l)])) }, ...(h.phone ? { phone: h.phone } : {}), ...(h.stars ? { stars: h.stars } : {}), text: briefText(h.text, def) || P(HOSP.propertyText, { city: h.city, rooms: h.rooms || 20 }), ...(h.text ? {} : { placeholder: ['text'] }), image: await img(`hotel-${h.id}`, 'exterior', ps, HOSP.propertyAlt, { city: h.city, scene: SCENE[ps] }, { width: 1600, height: 1200 }), cta: { label: P(HOSP.bookHere) } });
    }
    const propSec = props.length ? { type: 'properties', title: P(HOSP.hotelsTitle), text: P(HOSP.hotelsText), placeholder: ['text'], tone: 'surface', items: propItems } : null;
    page('home', { title: name, description: perLocale(!group && noCity ? HOSP.one.homeDescNoCity : H('homeDesc'), (s, l) => fill(s, { cities: cityList(l) })), sections: [
      { type: 'hero', title: tagline || P(H('tagline')), text: P(H('heroText')), image: hero, cta: { label: P(HOSP.heroCta) } },
      { type: 'intro', title: P(H('introTitle')), body: P(H('introText')), placeholder: ['body'] },
      ...(propSec ? [propSec] : []),
      // home summarises the site: a few rooms with their sample rates (marked as such), where to find us, then book
      ...(want.has('rooms') ? [{ type: 'teaser', of: 'rooms', title: P(HOSP.roomsTeaser), limit: 3, cta: { page: 'rooms', label: P(HOSP.roomsTeaserCta) } }] : []),
      ...(await locationStrip()),
      { type: 'cta', title: P(H('ctaTitle')), text: P(HOSP.ctaText), placeholder: ['text'], cta: { label: P(HOSP.heroCta) } }] });
    const roomBrief = brief.rooms?.length ? brief.rooms : (props.length ? props : [{ id: null }]).flatMap(h => [{ type: 'classic', property: h.id, price: { from: 240 } }, { type: 'suite', property: h.id, price: { from: 480 } }]);
    const rooms = [];
    for (const [i, r] of roomBrief.entries()) {
      const h = props.find(x => x.id === r.property);
      const kind = roomKind(r.type, h ? propSetting(h) : scene);
      const title = r.title ? briefText(r.title, def) : kind.title(P, def, codes);
      const invented = !brief.rooms?.length;
      rooms.push({ ...(invented ? { placeholder: true } : { placeholder: [r.text ? null : 'text', r.sleeps ? null : 'sleeps', r.sizeM2 ? null : 'sizeM2', r.price?.from ? null : 'price'].filter(Boolean) }), title, text: r.text ? briefText(r.text, def) : kind.text(P), ...(h ? { property: h.id, meta: [h.name] } : {}), sleeps: r.sleeps || (r.type === 'suite' || r.type === 'city' ? 3 : 2), sizeM2: r.sizeM2 || (r.type === 'suite' || r.type === 'city' ? 45 : 24), price: { from: r.price?.from || 220, currency: r.price?.currency || brief.currency || 'EUR' }, bookingCode: r.bookingCode || `${(h?.bookingCode || h?.id || 'R').toString().toUpperCase().slice(0, 6)}-${(r.type || 'room').toUpperCase()}-${i + 1}`, image: { ...(await shot(`room-${i + 1}`, kind.subject, h ? propSetting(h) : scene, { width: 1600, height: 1200 })), alt: Object.fromEntries(codes.filter(l => cellText(title[l] ?? title[def]) && !isUntranslated(title[l])).map(l => [l, fill(P(PH)[l] ?? '', { what: fill(P(HOSP.roomAlt)[l] ?? '', { room: cellText(title[l] ?? '').toLowerCase(), property: h?.name || name }) })])) } });
    }
    page('rooms', { title: P(HOSP.roomsTitle), navLabel: P(HOSP.roomsNav), slug: P(T('rooms', 'chambres', 'habitaciones')), description: P(HOSP.roomsDesc), sections: [{ type: 'hero', title: P(HOSP.roomsHero), text: P(HOSP.roomsText), placeholder: ['text'] }, { type: 'cards', schema: 'rooms', title: P(HOSP.roomsTitle), items: rooms }] });
    page('experiences', { title: P(HOSP.expTitle), slug: P(T('experiences', 'experiences', 'experiencias')), description: P(HOSP.expDesc), sections: [
      { type: 'hero', title: P(H('expHero')) },
      { type: 'amenities', title: P(H('amenTitle')), items: HOSP.amen.map(([icon, title, text]) => ({ icon, title: P(title), text: P(text), placeholder: true })) },
      { type: 'gallery', title: P(HOSP.galleryTitle), items: [{ image: await img('dining', 'dining', scene, HOSP.galDining) }, { image: await img('spa', 'spa', scene, HOSP.galSpa) }] }] });
    contactPage('contact', [{ type: 'faq', title: P(COMMON.faq), items: faqItems(HOSP.faq) }]);
    page('book', { title: P(HOSP.bookTitle), slug: P(T('book', 'reserver', 'reservar')), nav: false, description: P(HOSP.bookDesc), sections: [{ type: 'hero', title: P(HOSP.bookHero) }, { type: 'booking', title: P(group ? HOSP.bookSec : HOSP.bookSecOne) }] });
  }

  if (vertical === 'clinic') {
    const emergency = brief.emergencyNumber || '911';
    const langList = l => new Intl.ListFormat(l, { style: 'long', type: 'conjunction' }).format(codes.map(c => { try { return new Intl.DisplayNames([l], { type: 'language' }).of(c); } catch { return c; } }));
    // no clinics in the brief: the one clinic is the brand at the contact address (never an invented name such as
    // "Main", R6); its hours and services are samples (placeholder) until a person confirms them
    const clinicsIn = (brief.clinics || []).length ? brief.clinics : [{ invented: true, id: slug(city) || 'clinic', name: '', street: contact.address?.street || '100 Main Street', city: city || 'Springfield', region: contact.address?.region, postalCode: contact.address?.postalCode, country: contact.address?.country, services: ['family', 'vaccines'] }];
    const cities = [...new Set(clinicsIn.map(c => c.city).filter(Boolean))];
    const cityList = l => new Intl.ListFormat(l, { style: 'long', type: 'conjunction' }).format(cities);
    const per = (p, vars) => Object.fromEntries(codes.map(l => [l, fill(P(p, vars)[l] ?? '', { cityList: cityList(l), langList: langList(l) })]).filter(([, v]) => v));
    Object.assign(base.brand, { schemaType: 'MedicalOrganization', subline: briefText(brief.brand?.subline, def) || P(CLINIC.subline), tagline: tagline || per(CLINIC.tagline), description: per(CLINIC.description) });
    base.copy = { industry: 'healthcare', voice: 'plain, warm and reassuring' };
    base.footer.note = P(CLINIC.footerNote, { emergency });
    // US clinics: en-US / es-US so dates read mm/dd/yyyy and dd/mm/aaaa the way the visitor's picker does
    base.locales = (brief.locales || ['en']).map(l => (typeof l === 'string' && (contact.address?.country || 'US') === 'US' && ['en', 'es'].includes(l) ? { code: l, og: `${l}_US` } : l));
    const svc = k => CLINIC.services[k] || [briefText(k, def), null];
    const clinics = [];
    for (const [i, c] of clinicsIn.entries()) {
      const id = slug(c.id || c.name) || `clinic-${i + 1}`;
      const cname = `${name} ${c.name || ''}`.trim();
      clinics.push({ ...(c.invented ? { placeholder: contact.address?.street && contact.address?.city ? ['hours', 'services'] : true } : { placeholder: [Array.isArray(c.hours) || HOURS[c.hours] ? null : 'hours', c.services ? null : 'services'].filter(Boolean) }), id, name: c.names ? c.names : cname, address: { street: c.street, city: c.city, region: c.region, postalCode: c.postalCode, country: c.country || 'US' }, phone: c.phone || contact.phone, ...(c.geo ? { geo: c.geo } : {}), hours: Array.isArray(c.hours) ? c.hours : HOURS[c.hours] || HOURS.weekdays, services: (c.services || ['family']).map(k => (typeof k === 'string' && CLINIC.services[k] ? P(svc(k)[0]) : svc(k)[0])), schemaSpecialties: [...new Set((c.services || ['family']).map(k => svc(k)[1]).filter(Boolean))], ...(typeof c.acceptingNewPatients === 'boolean' ? { acceptingNewPatients: c.acceptingNewPatients } : {}), image: await img(`clinic-${id}`, 'clinic', clinicSetting(c, look.setting), CLINIC.clinicAlt, { name: c.name || cname }, { width: 1600, height: 1200 }), cta: { label: P(CLINIC.hereCta) } });
    }
    const providers = [];
    for (const [i, v] of (brief.providers || []).entries()) {
      const id = slug(v.id || v.name) || `provider-${i + 1}`;
      const sp = v.specialty || 'family';
      providers.push({ id, name: v.name, ...(v.credentials ? { credentials: v.credentials } : {}), specialties: [CLINIC.services[sp] ? P(CLINIC.services[sp][0]) : briefText(sp, def)], ...(CLINIC.services[sp]?.[1] ? { schemaSpecialties: [CLINIC.services[sp][1]] } : {}), languages: v.languages || [def.split('-')[0]], ...(v.clinic ? { clinic: slug(v.clinic) } : {}), ...(typeof v.acceptingNewPatients === 'boolean' ? { acceptingNewPatients: v.acceptingNewPatients } : {}), bio: v.bio ? briefText(v.bio, def) : P(CLINIC.bios[sp] || CLINIC.bios.family), ...(v.bio ? {} : { placeholder: ['bio'] }), image: await img(`provider-${id}`, 'avatar', look.setting, CLINIC.portraitAlt, { name: v.name }, { width: 960, height: 1200 }, { initials: initialsOf(v.name) }), cta: { label: P(CLINIC.withCta, { name: v.name }) } });
    }
    if (!providers.length) want.delete('providers');
    page('home', { title: name, description: P(CLINIC.homeDesc), sections: [
      { type: 'hero', title: P(CLINIC.heroTitle), text: per(CLINIC.heroText), ...(brief.clinics?.some(c => c.services) ? {} : { placeholder: ['text'] }), image: await img('hero', 'clinic', clinicSetting(clinicsIn[0] || {}, look.setting), CLINIC.heroAlt), cta: { label: P(CLINIC.request) } },
      { type: 'intro', title: plural(CLINIC.introTitle, clinics.length, codes), text: P(clinics.length === 1 ? CLINIC.introTextOne : CLINIC.introText), placeholder: ['text'], cta: { page: want.has('clinics') ? 'clinics' : 'request', label: P(CLINIC.findClinic) } },
      // home summarises the site: every clinic with its hours, a few clinicians, then the request band
      ...(want.has('clinics') ? [{ type: 'teaser', of: 'clinics', title: P(CLINIC.clinicsTeaser), tone: 'surface', limit: 6, cta: { page: 'clinics', label: P(CLINIC.allClinics) } }] : []),
      ...(providers.length && want.has('providers') ? [{ type: 'teaser', of: 'providers', title: P(CLINIC.teamTeaser), limit: 3, cta: { page: 'providers', label: P(CLINIC.allClinicians) } }] : []),
      { type: 'cta', title: P(CLINIC.request), text: P(CLINIC.requestText), cta: { label: P(CLINIC.request) } },
      { type: 'faq', title: P(COMMON.faq), items: CLINIC.faq.map(([q, a]) => ({ q: per(q), a: per(a) })) }] });
    page('clinics', { title: P(CLINIC.findClinic), navLabel: P(T('Clinics', 'Centres', 'Clínicas')), slug: P(CLINIC.findSlug), description: P(CLINIC.findDesc), sections: [{ type: 'hero', title: P(CLINIC.findClinic) }, { type: 'clinicFinder', title: P(CLINIC.ourClinics), nearby: brief.zipSort === false || brief.nearby === false ? undefined : (brief.zipTable ? { table: brief.zipTable } : true), items: clinics }] });
    page('providers', { title: P(CLINIC.clinicians), navLabel: P(T('Clinicians', 'Praticiens', 'Profesionales')), slug: P(CLINIC.cliniciansSlug), description: P(CLINIC.cliniciansDesc), sections: [{ type: 'hero', title: P(CLINIC.clinicians) }, { type: 'providers', title: P(CLINIC.team), items: providers }] });
    page('request', { title: P(CLINIC.request), nav: false, slug: P(CLINIC.requestSlug), description: P(CLINIC.requestDesc), placeholder: ['description'], sections: [{ type: 'hero', title: P(CLINIC.request) }, { type: 'requestForm', title: P(CLINIC.requestSec), text: P(CLINIC.requestText), action: brief.requestUrl || 'https://scheduling.example.com/request', fields: ['name', 'phone', 'email', 'contactMethod', 'clinic', ...(providers.length ? ['provider'] : []), 'visitType', 'preferredDate', 'preferredTime'], notice: P(CLINIC.notice, { emergency }), placeholder: ['notice'], consent: P(CLINIC.consent), privacy: { page: 'privacy', label: P(CLINIC.privacyTitle) } }] });
    page('privacy', { title: P(CLINIC.privacyTitle), slug: P(CLINIC.privacySlug), nav: false, description: P(CLINIC.privacyDesc), sections: [{ type: 'hero', title: P(CLINIC.privacyTitle) }, { type: 'intro', title: P(CLINIC.privacySec), body: P(CLINIC.privacyBody), placeholder: ['body'] }] });
    // a clinic site with no clinics page lists them nowhere: keep the finder whenever providers name clinics
    if (!want.has('clinics') && providers.some(v => v.clinic)) for (const v of providers) delete v.clinic;
  }

  if (vertical === 'restaurant') {
    Object.assign(base.brand, { schemaType: 'Restaurant', subline: briefText(brief.brand?.subline, def) || P(REST.subline), tagline: tagline || P(REST.tagline), description: P(REST.description) });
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
    Object.assign(base.brand, { schemaType: 'ProfessionalService', subline: briefText(brief.brand?.subline, def) || P(PRO.subline), tagline: tagline || P(PRO.tagline), description: P(PRO.description) });
    const talk = contact.email ? { href: `mailto:${contact.email}`, label: P(PRO.talk) } : { page: 'contact', label: P(PRO.talk) };
    const services = (brief.services?.length ? brief.services.map(s => [briefText(s.title || s, def), briefText(s.text || '', def)]) : PRO.items.map(([a, b]) => [P(a), P(b)])).map(([title, text]) => ({ title, ...(text ? { text } : {}), ...(brief.services?.length ? {} : { placeholder: true }) }));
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
    Object.assign(base.brand, { schemaType: 'Store', subline: briefText(brief.brand?.subline, def) || P(RETAIL.subline), tagline: tagline || P(RETAIL.tagline), description: P(RETAIL.description) });
    const products = [];
    for (const [i, [title, text, price]] of (brief.products?.length ? brief.products.map(p => [briefText(p.title, def), briefText(p.text || '', def), p.price]) : RETAIL.items.map(([a, b, c]) => [P(a), P(b), c])).entries()) {
      products.push({ ...(brief.products?.length ? {} : { placeholder: true }), title, ...(cellText(text?.[def]) ? { text } : {}), ...(price ? { price: { from: price, currency: brief.currency || 'EUR', per: 'none' } } : {}), image: { ...(await shot(`product-${i + 1}`, 'product', 'shop', { width: 1600, height: 1200 })), alt: Object.fromEntries(codes.filter(l => cellText(title[l])).map(l => [l, fill(P(PH)[l] ?? '', { what: fill(P(RETAIL.productAlt)[l] ?? '', { product: cellText(title[l]).toLowerCase() }) })])) } });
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
    const srcLoc = isSrc(v[def]) ? def : isSrc(v.en) ? 'en' : Object.keys(v).find(k => isSrc(v[k]));
    if (!srcLoc) return;
    const src = cellText(v[srcLoc]);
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

// ── brief → spec ────────────────────────────────────────────────────────────────────────────────────────────────────
/** Validate a brief; returns a list of problems (empty when it can be turned into a spec). */
export function briefProblems(brief) {
  const p = [];
  if (!brief || typeof brief !== 'object') return ['a brief must be an object'];
  if (!normaliseVertical(brief.vertical || brief.industry)) p.push(`vertical must be one of ${VERTICALS.join(', ')} (got ${JSON.stringify(brief.vertical || brief.industry || null)})`);
  if (!(brief.brand?.name || brief.name)) p.push('brand.name is required');
  if (brief.locales != null && (!Array.isArray(brief.locales) || !brief.locales.length)) p.push('locales must be a non-empty array like ["en", "fr"]');
  if (brief.pages != null && !Array.isArray(brief.pages)) p.push('pages must be an array of page ids');
  const v = normaliseVertical(brief.vertical || brief.industry);
  if (v && Array.isArray(brief.pages)) { const bad = brief.pages.filter(x => !VERTICAL_PAGES[v].includes(x)); if (bad.length) p.push(`pages ${bad.join(', ')} are not ${v} pages (have: ${VERTICAL_PAGES[v].join(', ')})`); }
  for (const k of ['bookingUrl', 'requestUrl', 'reservationsUrl']) if (brief[k] != null) { try { if (new URL(brief[k]).protocol !== 'https:') p.push(`${k} must be https`); } catch { p.push(`${k} must be an absolute https URL`); } }
  return p;
}

/**
 * A short brief → a complete spec. options: imageDir (required: placeholder photos are written there), chat (the model;
 * or useModel: true for the model pool), translate (default true when a model is available), strictTranslations.
 */
export async function briefToSpec(brief, { imageDir, chat = null, useModel = 'auto', translate = true, strictTranslations = false, probe = modelAvailable, chatFactory = poolChatFn } = {}) {
  const problems = briefProblems(brief);
  if (problems.length) throw new SiteBuildError(problems.map(x => `brief: ${x}`));
  if (!imageDir) throw new Error('imageDir is required (placeholder photos are written there)');
  const vertical = normaliseVertical(brief.vertical || brief.industry);
  const locales = brief.locales?.length ? brief.locales : ['en'];
  const codes = locales.map(l => String(typeof l === 'string' ? l : l.code).toLowerCase());
  const def = String(brief.defaultLocale || codes[0]).toLowerCase();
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
  const spec = await starter(vertical, { ...brief, locales }, { imageDir, codes, def });
  if (strictTranslations) spec.strictTranslations = true;
  const copy = chat && !auto ? await fillCopy(spec, chat, { brief: [brief.text, brief.description].filter(Boolean).join('\n') }) : { changed: 0, used: false };
  const tr = translate ? await translateSpec(spec, chat, { from: def }) : { translated: 0, untranslated: 0, used: false };
  // a locale with no built-in interface strings (menu, buttons, form labels): the preview uses English copies, listed
  // in uiNeedsTranslation, and publishing refuses them until spec.ui.<code> is translated
  if (brief.ui) spec.ui = JSON.parse(JSON.stringify(brief.ui));
  for (const c of codes) if (missingUiStrings(c, spec.ui).length) {
    spec.ui = { ...(spec.ui || {}), [c]: { ...UI_STRINGS.en, ...(spec.ui?.[c] || {}) } };
    spec.uiNeedsTranslation = [...new Set([...(spec.uiNeedsTranslation || []), c])];
  }
  let needsReview = 0, needsTranslation = 0;
  eachLocalised(spec, new Set(codes), v => { for (const c of codes) { if (isUntranslated(v[c])) needsTranslation++; else if (isObj(v[c]) && v[c].needsReview) needsReview++; } });
  const placeholders = placeholderList(spec);
  return { spec, report: { vertical, locales: codes, defaultLocale: def, pages: spec.pages.map(p => p.id), model: { copy: copy.changed, translated: tr.translated, used: copy.used || tr.used, auto }, untranslated: tr.untranslated, needsReview, needsTranslation, uiNeedsTranslation: spec.uiNeedsTranslation || [], placeholders: { count: placeholders.length, list: placeholders }, ms: Date.now() - t0 } };
}

/** Whether 'auto' may look for a model: not under the test runner (NODE_TEST_CONTEXT) and not CHANDRA_SITE_MODEL=off. */
export const autoModelAllowed = (env = process.env) => env.CHANDRA_SITE_MODEL !== 'off' && !env.NODE_TEST_CONTEXT;
/** A model answers: the local Ollama lists its models within 1.5 s, or a remote pool machine is healthy. */
export async function modelAvailable() {
  try { const { OLLAMA_URL } = await import('../config.js'); const r = await fetch(`/api/tags`, { signal: AbortSignal.timeout(1500) }); if (r.ok) return true; } catch { /* not answering */ }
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
