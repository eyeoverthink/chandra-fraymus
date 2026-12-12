// Round 17 (2026-12-11): the hotel and clinic starter copy in every language that has interface strings.
//
// The R17 audit built five briefs with the model off and found ar, ja, zh-TW, sw and pt-PT pages showing 61–71 "[EN]"
// strings each, menus included ("[EN] Rooms", "[EN] Hotels"), because the starters in site-spec.js are written in en /
// fr / es only. This table carries the same sample copy (same meaning, same {vars}) for ar, ja, zh-Hans, zh-Hant, sw,
// pt (European), pt-BR, de, it, nl, vi, th, pl, uk and hi; round 18 adds tr, id, ko, ka, ru and fil (tl reads fil); round 20
// adds he, ta, zu and af (written by the builder; native review recommended). phrase() in site-spec.js looks a starter phrase up here by its
// English text when the phrase itself has no cell for the locale. A string missing here, or one whose {vars} do not match
// the English, is left missing: the preview marks it "[EN]" and publishing waits, as before. It is still sample copy,
// so everything that was a placeholder stays one.
//
// Locale keys follow localeChain() in site-ui-strings.js: zh-TW / zh-HK / zh-Hant read zh-Hant, never zh (Simplified);
// pt-BR reads its own lines first, then pt (European Portuguese); every other regional tag reads its base language.
// Slugs: Latin-script languages get their own ASCII slug; he, ar, ta and hi (round 20 review) get native-script slugs,
// percent-encoded in links, with the old English slug kept as a redirect (site-builder.js NATIVE_SLUG_LOCALES); the other
// scripts keep the English slug.
//
// UNCERTAIN, have a native speaker read before a client launch: all of sw, th, hi and uk; the ar plural forms; vi room
// names; ja keigo level on the clinic pages. The others follow each language's usual web conventions (de Sie, nl u,
// it Lei, pt-PT você-less impersonal forms, pt-BR você, zh-Hant Taiwan usage, ja です/ます).
import { STARTER_A } from './site-starter-i18n-a.js';
import { STARTER_B } from './site-starter-i18n-b.js';
import { STARTER_C } from './site-starter-i18n-c.js';
import { STARTER_D } from './site-starter-i18n-d.js';
import { STARTER_E } from './site-starter-i18n-e.js';
// round 20: he, ta, zu, af — written by the builder; native review recommended (see site-starter-i18n-f.js)
import { STARTER_F } from './site-starter-i18n-f.js';

// id=English text, exactly as written in site-spec.js (the English is the lookup key)
const KEYS = String.raw`
c.home=Home
c.contact=Contact
c.contactDesc=How to reach {brand}: address, telephone and email.
c.findUs=Find us
c.faq=Questions
c.explore=Explore
s.contact=contact
s.rooms=rooms
s.experiences=experiences
s.book=book
ph=Placeholder image: {what}
sc.alpine=a chalet below snow-capped mountains
sc.coastal=a house above the sea, with cypress trees
sc.city=a townhouse hotel on a city street
sc.desert=an adobe house among desert hills
sc.forest=a wooden lodge at the edge of a pine forest
sc.aegean=whitewashed houses and blue domes on a cliff above the sea
sc.medina=an ochre riad with a minaret and date palms, mountains behind
sc.canal=gabled canal houses along the water
sc.texture=soft light on plaster arches
sc.savanna=a canvas tent among acacia trees on a golden plain
sc.japan=a timber inn with a tiled roof, a red torii gate and maple trees
sc.eurocity=stone townhouses with iron balconies on a city street
sc.vineyard=a white gabled farmhouse among rows of vines, mountains behind
sc.fjord=a timber hotel above a fjord between steep cliffs, with a waterfall
sc.heritage=ochre-walled houses with tiled roofs on a river, silk lanterns hanging over the water and wooden boats
sc.shore=a timber beach house above the sea, with dune grass and pines
sc.tropical=a thatched villa among palm trees and green rice terraces or a palm beach
sc.volcanic=a turf-roofed hotel on a lava field, a steaming geothermal pool and a volcano behind
sc.gulf=a beach resort with palms, glass towers on the skyline and a dhow on the water
h.tagline=Small hotels, kept quietly well.
h.subline=Hotels
h.description={brand} runs small hotels in {cities}.
h.homeDesc={brand}: small hotels in {cities}. Rooms, suites and direct booking.
h.heroText=Choose a house, choose your dates, and we take care of the rest.
h.heroCta=Check availability
h.heroAlt=the terrace of a hotel above the sea at dusk
h.introTitle=A few houses, one way of keeping them
h.introText=Each hotel is small enough that the people at the desk know your name. The rooms are quiet, the beds are good and breakfast is served until late.
h.hotelsTitle=Our hotels
h.hotelsText=Book any of them directly, at the same rate as anywhere else.
h.propertyText=A small hotel in {city}: {rooms} rooms and suites, breakfast and a quiet place to read.
h.propertyAlt=the hotel in {city}, {scene}
h.bookHere=Book this hotel
h.roomsTitle=Rooms and suites
h.roomsNav=Rooms
h.roomsTeaser=A few of our rooms
h.roomsTeaserCta=All rooms and rates
h.roomsDesc=Rooms and suites at {brand}: sizes, beds and rates from.
h.roomsHero=Where you will sleep
h.roomsText=Every room has a good bed, blackout curtains and a desk. Rates are per room and night.
h.expTitle=Experiences
h.expDesc=What a stay at {brand} includes, and the small things that make it.
h.expHero=What you will find in every house
h.amenTitle=In every hotel
a.dining=Breakfast until late
a.diningT=Served until eleven, in the garden when the weather allows.
a.spa=A small spa
a.spaT=A treatment room and a sauna; book at the desk.
a.concierge=A real concierge
a.conciergeT=Tables, boats and drivers, arranged before you arrive.
a.wifi=Fast Wi-Fi
a.wifiT=In every room, at no charge.
h.galleryTitle=A look inside
h.galDining=a candle-lit dining room
h.galSpa=an indoor pool in pale stone
h.galRoom=a quiet room with a window onto the view
h.bookTitle=Book
h.bookDesc=Check availability and book your stay at {brand}.
h.bookHero=Book your stay
h.bookSec=Choose a hotel and your dates
h.bookSecOne=Choose your dates
h.bookNote=You will continue to our reservations partner to choose a rate. Nothing is charged on this page.
h.ctaTitle=Your dates, your house
h.ctaText=The best rate is always the one on this site.
f.q1=What time is check-in?
f.a1=Rooms are ready from 3 pm; we keep your luggage if you arrive earlier.
f.q2=Can I cancel?
f.a2=Flexible rates can be cancelled free of charge until two days before arrival.
f.q3=Are children welcome?
f.a3=Yes. Cots are free; tell us their ages when you book.
r.classic=Classic room
r.classicT=Calm and light, with a double or twin beds.
r.garden=Garden room
r.gardenT=Opens onto the garden; the quietest rooms in the house.
r.suite=Suite
r.suiteT=A bedroom and a separate sitting room.
r.seaSuite=Sea-view suite
r.seaSuiteT=A sitting room and a balcony over the water.
r.city=City suite
r.cityT=A sitting room under the roofs, with a view of the old town.
w.courtyard=Courtyard room
w.superior=Superior room
w.deluxe=Deluxe room
w.standard=Standard room
w.double=Double room
w.twin=Twin room
w.single=Single room
w.family=Family room
w.terrace=Terrace room
w.balcony=Balcony room
w.junior=Junior suite
w.seaView=Sea-view room
w.pool=Pool room
w.alpine=Alpine room
w.loft=Loft
w.studio=Studio
w.villa=Villa
w.cave=Cave suite
w.tent=Tent
w.familyTent=Family tent
w.tatami=Tatami room
w.ocean=Ocean suite
h.roomText=A room as described in the brief; add its beds, view and what makes it different.
h.roomAlt={room} at {property}
o.tagline=A small hotel, kept quietly well.
o.subline=Hotel
o.description={brand} is a small hotel in {cities}.
o.descriptionNoCity={brand} is a small hotel.
o.homeDesc={brand}: a small hotel in {cities}. Rooms, suites and direct booking.
o.homeDescNoCity={brand}: a small hotel. Rooms, suites and direct booking.
o.heroText=Choose your dates, and we take care of the rest.
o.introTitle=One house, kept with care
o.introText=The hotel is small enough that the people at the desk know your name. The rooms are quiet, the beds are good and breakfast is served until late.
o.expHero=What you will find at the hotel
o.amenTitle=At the hotel
o.ctaTitle=Your dates, our house
k.subline=Clinics
k.navClinicians=Clinicians
k.tagline=Care close to home, in {cityList}.
k.description={brand} runs community clinics in {cityList}.
k.homeDesc={brand}: find a clinic, meet our clinicians and request an appointment.
k.heroTitle=Care close to home
k.heroText=Family medicine, pediatrics and more, in {langList}.
k.heroTextSvc={services}, in {langList}.
k.heroTextNone=Appointments in {langList}.
k.heroAlt=a clinic building on a sunny street
k.request=Request an appointment
k.introText=Your record follows you between our clinics, so you can visit whichever is closest.
k.introTextOne=Your record stays with the team that knows you, so each visit picks up where the last one left off.
k.findClinic=Find a clinic
k.findSlug=find-a-clinic
k.findDesc=Addresses, opening hours and services of every {brand} clinic. Sort them by distance from your ZIP code.
k.findDescPostal=Addresses, opening hours and services of every {brand} clinic. Sort them by distance from your postal code.
k.findDescNoSort=Addresses, opening hours and services of every {brand} clinic.
k.ourClinics=Our clinics
k.clinicsTeaser=Our clinics and opening hours
k.allClinics=Addresses, services and directions
k.teamTeaser=Some of our clinicians
k.allClinicians=Meet the whole team
k.clinicAlt=the {name} clinic
k.hereCta=Request an appointment here
k.clinicians=Our clinicians
k.cliniciansSlug=our-clinicians
k.cliniciansDesc=Meet the doctors and nurse practitioners of {brand}: specialties, languages and clinics.
k.team=Meet the team
k.portraitAlt=the initials of {name}
k.withCta=Request a visit with {name}
k.requestSlug=request-an-appointment
k.requestDesc=Ask {brand} for an appointment. We reply within one working day.
k.requestSec=Tell us how to reach you
k.requestText=We will call or email you to agree a time.
k.consent=I agree that {brand} may contact me about this request.
k.privacyTitle=Privacy notice
k.privacySlug=privacy
k.privacyDesc=How {brand} uses what you send through this website.
k.privacySec=What we collect and why
k.privacyBody=The appointment form collects your name, how to reach you and when you would like to come. We use it only to arrange your visit and delete requests that did not lead to a visit after 90 days.\n\nThis page is a starting point. Have it reviewed against your own obligations before the site goes live.
v.family=Family medicine
v.pediatrics=Pediatrics
v.womens=Women’s health
v.behavioral=Behavioral health
v.vaccines=Vaccinations
v.lab=Lab tests
v.dental=Dental care
v.dermatology=Dermatology
b.family=Family clinician seeing patients of every age, with a special interest in preventive care.
b.pediatrics=Pediatrician caring for children from birth to 18.
b.womens=Women’s health from adolescence to menopause, including prenatal care.
b.behavioral=Short-term therapy and help finding longer-term care.
b.dental=General dentistry for children and adults.
b.dermatology=Dermatologist for skin, hair and nail conditions in adults and children.
b.lab=Runs the clinic laboratory.
b.vaccines=Runs the vaccination clinic.
q.q1=Do I need to be a patient already?
q.a1=No. Choose “{visitNew}” on the form and we will help you register.
q.q2=Which languages do you speak?
q.a2=Every clinic can see you in {langList}. Each clinician’s languages are on their profile.
`;

/** "id=text" lines → Map(id → text); "\n" in a line is a paragraph break. */
export function parseLines(src) {
  const m = new Map();
  for (const line of String(src).split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    m.set(line.slice(0, i).trim(), line.slice(i + 1).trim().replace(/\\n/g, '\n'));
  }
  return m;
}
export const STARTER_KEYS = parseLines(KEYS);
const varsOf = s => [...String(s).matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort().join(',');

const RAW = { ...STARTER_A, ...STARTER_B, ...STARTER_C, ...STARTER_D, ...STARTER_E, ...STARTER_F };
/** Per locale: Map(id → text), as written (tests check coverage and {vars}). */
export const STARTER_LINES = Object.fromEntries(Object.entries(RAW).map(([loc, src]) => [loc, parseLines(src)]));
/** English text → { locale: text }. A line whose {vars} differ from the English is left out (stays [EN]). */
export const STARTER_I18N = {};
for (const [id, en] of STARTER_KEYS) {
  const row = {};
  for (const [loc, lines] of Object.entries(STARTER_LINES)) {
    const v = lines.get(id);
    if (v && varsOf(v) === varsOf(en)) row[loc] = v;
  }
  STARTER_I18N[en] = row;
}
/** Plural forms of "One team, {n} clinics" per locale (Intl.PluralRules categories; "other" is the fallback). */
export const CLINIC_COUNT = {
  ar: { zero: 'فريق واحد، {n} عيادة', one: 'فريق واحد، عيادة واحدة', two: 'فريق واحد، عيادتان', few: 'فريق واحد، {n} عيادات', many: 'فريق واحد، {n} عيادة', other: 'فريق واحد، {n} عيادة' },
  ja: { other: 'ひとつのチーム、{n}か所のクリニック' },
  'zh-Hans': { other: '一个团队，{n} 家诊所' },
  'zh-Hant': { other: '一個團隊，{n} 家診所' },
  sw: { one: 'Timu moja, kliniki moja', other: 'Timu moja, kliniki {n}' },
  pt: { one: 'Uma equipa, uma clínica', other: 'Uma equipa, {n} clínicas' },
  'pt-BR': { one: 'Uma equipe, uma clínica', other: 'Uma equipe, {n} clínicas' },
  de: { one: 'Ein Team, eine Praxis', other: 'Ein Team, {n} Praxen' },
  it: { one: 'Un solo team, un ambulatorio', other: 'Un solo team, {n} ambulatori' },
  nl: { one: 'Eén team, één praktijk', other: 'Eén team, {n} praktijken' },
  vi: { other: 'Một đội ngũ, {n} phòng khám' },
  th: { other: 'ทีมเดียว {n} คลินิก' },
  pl: { one: 'Jeden zespół, jedna przychodnia', few: 'Jeden zespół, {n} przychodnie', many: 'Jeden zespół, {n} przychodni', other: 'Jeden zespół, {n} przychodni' },
  uk: { one: 'Одна команда, {n} клініка', few: 'Одна команда, {n} клініки', many: 'Одна команда, {n} клінік', other: 'Одна команда, {n} клініки' },
  hi: { one: 'एक टीम, एक क्लिनिक', other: 'एक टीम, {n} क्लिनिक' },
  // round 18
  tr: { other: 'Tek ekip, {n} klinik' },
  id: { other: 'Satu tim, {n} klinik' },
  ko: { other: '하나의 팀, {n}곳의 클리닉' },
  ka: { one: 'ერთი გუნდი, ერთი კლინიკა', other: 'ერთი გუნდი, {n} კლინიკა' },
  ru: { one: 'Одна команда, {n} клиника', few: 'Одна команда, {n} клиники', many: 'Одна команда, {n} клиник', other: 'Одна команда, {n} клиники' },
  fil: { one: 'Iisang pangkat, isang klinika', other: 'Iisang pangkat, {n} klinika' },
  // round 20 (written by the builder; native review recommended)
  he: { one: 'צוות אחד, מרפאה אחת', two: 'צוות אחד, שתי מרפאות', other: 'צוות אחד, {n} מרפאות' },
  ta: { one: 'ஒரே குழு, ஒரு கிளினிக்', other: 'ஒரே குழு, {n} கிளினிக்குகள்' },
  zu: { one: 'Ithimba elilodwa, umtholampilo owodwa', other: 'Ithimba elilodwa, imitholampilo engu-{n}' },
  af: { one: 'Een span, een kliniek', other: 'Een span, {n} klinieke' },
};
/**
 * Round 18: the starter key a (filled) English starter line came from, or null. Used by publishProblems to name the
 * starter strings a served locale still shows in English. A template without {vars} must match exactly; one with vars
 * must keep at least 6 literal characters (so "{room} at {property}" does not claim any brief text with "at" in it).
 */
const TEMPLATES = [...STARTER_KEYS].map(([id, en]) => {
  const literal = en.replace(/\{\w+\}/g, '');
  if (en === literal) return { id, exact: en };
  if (literal.trim().length < 6) return null;
  const esc = part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${en.split(/(\{\w+\})/).map(part => (/^\{\w+\}$/.test(part) ? '[\\s\\S]+?' : esc(part))).join('')}$`);
  return { id, re };
}).filter(Boolean);
const EXACT = new Map(TEMPLATES.filter(t => t.exact != null).map(t => [t.exact, t.id]));
export function starterKeyOf(text) {
  const s = String(text ?? '');
  if (!s) return null;
  if (EXACT.has(s)) return EXACT.get(s);
  for (const t of TEMPLATES) if (t.re && t.re.test(s)) return t.id;
  return null;
}
