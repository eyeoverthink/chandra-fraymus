// What a brief describes: the scene its placeholder art shows (setting) and the kind of house its copy is written for
// (kind). Round 8, 2026-12-08.
//
// Why: three rounds in a row a fresh brief beat a keyword list (R7: a Kenyan lodge drawn as a pine forest, Kyoto and
// Paris drawn as alpine; R8: a Franschhoek wine estate drawn and written as a safari camp, "Roma Norte" in Mexico City
// read as Rome and drawn as Paris, Dubai drawn as an Italian villa, a fjord hotel drawn as a log cabin among pines).
// The first match in a fixed word order decided. Now every label gets a score from all of the brief's evidence, and the
// highest score wins:
//
//   setting labels  alpine, coastal, aegean, medina, canal, desert, savanna, japan, eurocity, vineyard, fjord, gulf,
//                   forest, city, texture (the neutral scene: a place we cannot draw truthfully)
//   kind labels     hotel, lodge, ryokan, safari, spa, wine
//
// Evidence, each with a weight (scoreLabels below):
//   1. subject words in the brand name, tagline, description, room types and amenities: "vineyard", "wine estate",
//      "fjord" (also inside a compound: Geirangerfjord, Fjordhotell), "beachfront", "riad", "ski"… in en/fr/es/de/it/
//      pt/nl/nb/af where the word differs;
//   2. place names from a small gazetteer, each with its country. A place counts only as a whole place name and only
//      when its country agrees with the brief's (or the property's) country: "Roma Norte, MX" is not Rome (IT), and
//      "Paris, Texas" is not Paris (FR). Big cities the art has no special scene for vote "city";
//   3. a weak prior from the country / US state (AE → gulf, NO → fjord, JP → japan …). It only decides when nothing
//      more specific is named (an unknown town in Greece is still aegean).
// With the local embedding model (nomic-embed-text, when one answers and the site model is allowed), the brief's text
// is also compared with a one-line description of each label and the similarity is added as one more, bounded piece
// of evidence (it can break a close call, it cannot outvote a named place). Under the test runner, with
// CHANDRA_SITE_MODEL=off, or with no model, the token scorer alone decides — deterministic and offline.
//
// Checks after scoring (a classifier is not trusted on its own):
//   - safari copy (kind 'safari') only when the brief itself says safari, game drive(s), game reserve or wildlife; a
//     savanna scene without those words still gets the plain hotel copy;
//   - spa kind only for a spa that is not also called a hotel / inn / resort ("Hôtel … & Spa" is a hotel with a spa);
//   - a label must reach MIN_SCORE, else the caller's fallback (big city → city, else the neutral texture).
// The scores and the evidence behind them go into the briefToSpec report (report.look), so a wrong pick is explainable.

const norm = s => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’']/g, "'");
const textOf = v => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? Object.values(v).map(textOf).join(' ') : String(v));

export const SETTING_LABELS = ['alpine', 'coastal', 'aegean', 'medina', 'canal', 'desert', 'savanna', 'japan', 'eurocity', 'heritage', 'vineyard', 'fjord', 'gulf', 'tropical', 'volcanic', 'forest', 'city', 'texture'];
export const KIND_LABELS = ['hotel', 'lodge', 'ryokan', 'safari', 'spa', 'wine'];
export const MIN_SCORE = 1.5;

// ── 1. subject words (regexes over accent-folded lower-case text) ─────────────────────────────────────────────────────
// weight 3: the word names the scene; 1.5: it suggests it
const W = (re, w = 3) => [re, w];
const SUBJECT = {
  vineyard: [W(/\b(vineyards?|wine ?(estates?|farms?|lodge|country|cellars?)|winery|wineries|wine|vines?|vintners?|grapes?|cellar door|tastings?|vendange\w*)\b/), W(/\b(vignobles?|vins?|vigne\w*|domaine|chais?)\b/, 2), W(/\b(vinedos?|vina|vinos?|bodegas?|vinicola|cantina|vigna\w*|vigneti?|azienda vinicola)\b/, 2), W(/\b(weingut|weinberg\w*|weine?|winzer\w*|wijngaard\w*|wijn|vingard\w*|vin)\b/, 2), W(/\b(wynlandgoed|wyn\w*|wingerd\w*|kelder\w*)\b/, 3), W(/\b(cellars?)\b/, 1)],
  fjord: [W(/fjord|fjell|fiord/)],
  gulf: [W(/\b(burj|dhows?|arabian gulf|persian gulf)\b/, 2)],
  // round 9: rice terraces and jungle (Bali), palm beaches of the Caribbean and the Indian Ocean
  tropical: [W(/\b(tropic\w*|rice (terraces?|fields?|paddies|paddy)|paddy fields?|paddies|sawah|jungle\w*|rain ?forests?|palm (beach\w*|trees?|groves?)|coconut\w*|caribbean|mangroves?|overwater|atolls?|banyan|frangipani)\b/), W(/\b(surf\w*|reef\w*|turquoise)\b/, 1)],
  // round 9: lava, geysers and hot springs (Iceland, the Azores, Rotorua, Hawaii's volcanoes)
  volcanic: [W(/\b(volcan\w*|vulkan\w*|lavas?|lava fields?|geotherm\w*|geysers?|geysir|hot springs?|steam vents?|fumarol\w*|craters?|basalt|calder(as)?)\b/), W(/\b(aurora|northern lights|thermal (pools?|baths?|springs?)|black sand)\b/, 1.5)],
  coastal: [W(/\b(sea|seaside|seafront|beach\w*|coast\w*|bay|harbou?r\w*|islands?|isla|ile|riviera|mediterran\w*|oceans?|ocean\w*|cove|sea[- ]?views?|playa|plage|mer|mar|praia|kust)\b/), W(/\b(marina|waterfront)\b/, 1.5), W(/\b(lagoons?)\b/, 0.5)],
  aegean: [W(/\b(aegean|cyclades|cycladic|caldera)\b/)],
  medina: [W(/\b(medina|riads?|kasbahs?|ksar|souks?)\b/)],
  canal: [W(/\b(canals?|grachten|gracht\w*|canal ?house)\b/)],
  alpine: [W(/\b(alps?|alpine|alpen|alpi|ski|skis|skiing|ski-in|chalets?|glaciers?|pistes?|snow\w*|peaks?|high atlas|mule treks?)\b/), W(/\b(mountains?|montagnes?|montanas?|berg\w*|atlas|himalaya\w*|andes|trek\w*)\b/, 1.5)],
  desert: [W(/\b(deserts?|desierto|dunes?|canyons?|cactus|saguaro)\b/), W(/\b(mesas?)\b/, 1.5)],
  savanna: [W(/\b(safari|savann?ah?|game drives?|game lodge|game reserve|bush ?camp|tented camp|big five|wildlife)\b/)],
  japan: [W(/\b(ryokan|onsen|torii|minshuku|kaiseki|tatami|machiya)\b|旅館|温泉|鳥居/)],
  eurocity: [W(/\b(old town|altstadt|vieille ville|casco antiguo|centro storico)\b/, 1.5)],
  // round 11: an old town or heritage quarter on a river (Hoi An, Hue, Luang Prabang, Malacca, Gion): lanterns, ochre walls,
  // tiled roofs, wooden boats. Generic words, not a probe: the strong phrases name the thing, the weak ones need company
  // ("old town" alone is as likely Prague, which stays eurocity: Europe's own countries skip these words, see EUROPE)
  heritage: [W(/\b(ancient town|old quarter|historic (quarter|town|centre|center|district)|heritage (town|quarter|district|house|houses|shophouses?|city|site)|merchant (house|houses)|shophouses?|unesco)\b/), W(/\b(old town|heritage)\b/, 1.5), W(/\b(lanterns?|quarter)\b/, 1)],
  forest: [W(/\b(forests?|foret|bosque|wald|woods?|woodland|pines?|black forest|schwarzwald|redwoods?|taiga)\b/), W(/\b(lodges?|cabins?|lakeside|lake|lac|lago|highlands)\b/, 1.5)],
  city: [W(/\b(downtown|city centre|city center|centro|centre-ville|innenstadt|townhouse)\b/, 1.5)],
};
const KIND_SUBJECT = {
  safari: [W(/\b(safari|game drives?|game lodge|game reserve|wildlife|big five|bush ?camp|tented camp)\b/)],
  ryokan: [W(/\b(ryokan|onsen|minshuku)\b|旅館|温泉/)],
  spa: [W(/\b(spa|thermal|therme|terme|termas|bains|baths|hammam|nordic|nordique|nordiques|sauna)\b/)],
  wine: SUBJECT.vineyard,
  lodge: [W(/\b(lodge|lodges)\b/, 1.5)],
  hotel: [W(/\b(h[oô]tel|hotels?|hotell|hostal|albergo|pousada|inn|resort)\b/, 1)],
};
const HOTEL_WORDS = /\b(hotel|hotels|hotell|inn|resort)\b/;   // "Hôtel Les Écrins & Spa" is a hotel with a spa
// round 18: places to stay that are not called a hotel (R18: "Jungle villas over the Ayung river gorge … and a spa above
// the river" was classed as a spa: nav "Spa", "is a spa in Ubud", invented "hot baths and cold plunges" copy)
const STAY_WORDS = /\b(villas?|lodges?|guest ?houses?|boutique|bungalows?|cottages?|chalets?|riads?|ryokans?|b ?& ?b|bed and breakfast|homestays?|suites?)\b/;
const SAFARI_WORDS = KIND_SUBJECT.safari[0][0];

// ── 2. gazetteer: setting → "name|name:CC; …" (names accent-folded; CC = ISO country the place is in) ─────────────────
const GAZ = {
  alpine: 'zermatt|st moritz|st. moritz|davos|verbier|gstaad|saas-fee|saas fee|grindelwald|interlaken|wengen|engadin|engadine|arosa|klosters|laax|andermatt:CH; chamonix|chamonix-mont-blanc|courchevel|megeve|val d\'isere|val thorens|meribel|tignes|les arcs:FR; cortina|cortina d\'ampezzo|dolomites|dolomiti|madonna di campiglio|val gardena|alta badia|livigno|bormio|courmayeur:IT; lech|lech am arlberg|zurs|arlberg|kitzbuhel|innsbruck|ischgl|st. anton|st anton|solden|obergurgl|tirol|tyrol|zell am see|saalbach:AT; aspen|vail|telluride|jackson hole|park city|big sky|sun valley|steamboat|breckenridge:US; whistler|banff|lake louise|jasper:CA; niseko|hakuba|furano:JP; queenstown|wanaka:NZ; atlas mountains|high atlas|toubkal|imlil|aremd|armed|ourika|oukaimeden|setti fatma|ait bougmez:MA; kathmandu valley|pokhara|namche bazaar|annapurna:NP; cusco|machu picchu|sacred valley:PE; el chalten|bariloche:AR; torres del paine:CL',
  coastal: 'amalfi|positano|capri|sorrento|portofino|ravello|cinque terre|taormina|sardinia|sardegna|puglia|polignano a mare:IT; nice|cannes|antibes|saint-tropez|st-tropez|biarritz|menton|cap ferrat|corsica|corse|saint-malo|cote d\'azur:FR; ibiza|mallorca|majorca|menorca|deia|marbella|cadiz|san sebastian|donostia|tenerife|lanzarote|costa brava|sitges:ES; algarve|cascais|comporta|lagos|madeira:PT; malibu|nantucket|cape cod|martha\'s vineyard|montauk|key west|carmel-by-the-sea|carmel|santa barbara|big sur:US; dubrovnik|hvar|split|rovinj|korcula:HR; cape town|camps bay|hermanus|plettenberg bay:ZA; brighton|cornwall|st ives|padstow|whitstable:GB; los cabos|cabo san lucas|puerto vallarta:MX; byron bay|noosa:AU; mykonos:GR; outer banks:US',
  aegean: 'santorini|thira|oia|fira|imerovigli|mykonos|paros|naxos|milos|ios|sifnos|folegandros|tinos|syros|amorgos|hydra|spetses|kythira|patmos|kos|rhodes|rodos|lindos|crete|chania|rethymno|heraklion|elounda|corfu|kerkyra|zakynthos|kefalonia|lefkada|skiathos|skopelos|cyclades:GR; bodrum|kas|kalkan:TR',
  medina: 'marrakech|marrakesh|marrakesch|fes|fez|essaouira|chefchaouen|tangier|tanger|rabat|meknes|ouarzazate|agafay|merzouga|zagora|taroudant:MA; tunis|sidi bou said|djerba|kairouan|hammamet:TN; ghardaia:DZ; muscat|nizwa:OM; petra|wadi rum:JO; luxor|aswan|siwa|cairo:EG; alula|al ula:SA',
  gulf: 'dubai|jumeirah|palm jumeirah|burj al arab|burj khalifa|dubai marina|abu dhabi|saadiyat|yas island|sharjah|ajman|ras al khaimah|fujairah:AE; doha|lusail|the pearl:QA; manama:BH; kuwait city:KW; jeddah|riyadh:SA',
  canal: 'amsterdam|utrecht|delft|leiden|haarlem|giethoorn:NL; bruges|brugge|ghent|gent:BE; venice|venezia|burano:IT; annecy:FR',
  savanna: 'maasai mara|masai mara|mara|serengeti|ngorongoro|tarangire|manyara|selous|nyerere|ruaha|arusha:TZ+KE; amboseli|tsavo|samburu|laikipia|narok|ol pejeta:KE; okavango|chobe|moremi|kalahari|maun:BW; etosha|damaraland:NA; kruger|sabi sand|timbavati|madikwe|pilanesberg|phinda:ZA; south luangwa:ZM; hwange|mana pools:ZW; bwindi:UG; akagera:RW',
  japan: 'kyoto|hakone|nara|nikko|kanazawa|takayama|kamakura|beppu|kinosaki|miyajima|shirakawa-go|shirakawago|yufuin|kusatsu|atami|izu|koyasan|matsumoto|hida:JP',
  heritage: 'hoi an|hue|hue city:VN; luang prabang:LA; malacca|melaka|george town|georgetown:MY; lijiang|wuzhen|zhouzhuang|tongli:CN; kyoto gion|gion|pontocho|higashiyama:JP',
  eurocity: 'paris|lyon|bordeaux|strasbourg:FR; rome|roma|milan|milano|turin|torino|bologna|florence|firenze|verona|siena:IT; vienna|wien|salzburg:AT; prague|praha:CZ; budapest:HU; brussels|bruxelles:BE; madrid|barcelona|seville|sevilla|granada:ES; lisbon|lisboa|porto:PT; krakow:PL; ljubljana:SI; edinburgh:GB; dublin:IE; copenhagen|kobenhavn:DK; tallinn:EE; riga:LV',
  vineyard: 'franschhoek|stellenbosch|paarl|constantia|robertson|swartland|hemel-en-aarde:ZA; napa|napa valley|sonoma|healdsburg|willamette|walla walla|finger lakes|paso robles:US; barossa|barossa valley|margaret river|mclaren vale|yarra valley|hunter valley:AU; marlborough|central otago|martinborough:NZ; mendoza|cafayate:AR; casablanca valley|colchagua:CL; douro|douro valley|alentejo:PT; rioja|la rioja|ribera del duero|priorat|jerez:ES; chianti|montalcino|montepulciano|langhe|barolo|franciacorta|valpolicella:IT; champagne|epernay|reims|bourgogne|burgundy|beaune|saint-emilion|cognac|provence|chateauneuf-du-pape|alsace:FR; mosel|rheingau|pfalz:DE; wachau:AT; tokaj:HU; okanagan|niagara-on-the-lake:CA',
  fjord: 'geiranger|geirangerfjord|flam|aurland|balestrand|bergen|alesund|lofoten|hardanger|sognefjord|naeroyfjord|stavanger|lysefjord|tromso|olden|loen|ulvik|undredal|molde|andalsnes:NO; milford sound|fiordland:NZ; westfjords|isafjordur:IS',
  desert: 'phoenix|scottsdale|tucson|sedona|palm springs|las vegas|joshua tree|santa fe|albuquerque|el paso|death valley|moab:US; atacama|san pedro de atacama:CL; uluru|alice springs:AU',
  forest: 'black forest|schwarzwald:DE; lake district:GB; redwoods:US',
  tropical: 'bali|ubud|canggu|seminyak|uluwatu|jimbaran|sanur|nusa dua|tegallalang|sidemen|munduk|lombok|gili|gili trawangan|komodo|labuan bajo|raja ampat:ID; phuket|koh samui|krabi|koh phangan|koh lanta|khao lak|koh tao:TH; langkawi|penang|tioman:MY; boracay|palawan|el nido|siargao|coron:PH; galle|mirissa|bentota|tangalle|ella|sigiriya|kandy:LK; phu quoc|nha trang:VN; siem reap:KH; tulum|cancun|playa del carmen|holbox|bacalar|cozumel:MX; negril|montego bay|ocho rios|port antonio:JM; punta cana|samana|las terrenas:DO; soufriere|marigot bay|rodney bay:LC; grace bay|providenciales:TC; english harbour:AG; nevis|st kitts:KN; tamarindo|nosara|manuel antonio|arenal|monteverde|santa teresa:CR; bocas del toro:PA; zanzibar|stone town|nungwi|paje:TZ; honolulu|waikiki|maui|kauai|lahaina|wailea|kona|oahu:US; bora bora|moorea|tahiti:PF; seychelles|la digue|praslin|mahe:SC; maldives|male:MV',
  volcanic: 'myvatn|reykjahlid|blue lagoon|grindavik|landmannalaugar|hekla|thorsmork|vik|hveragerdi|geysir|reykholt|snaefellsnes:IS; azores|acores|sao miguel|furnas|sete cidades|ponta delgada|faial|pico|terceira:PT; rotorua|taupo|tongariro:NZ; kilauea|hawaii volcanoes|volcano village|hilo:US; lanzarote|timanfaya:ES; etna|stromboli:IT; arenal volcano:CR; bromo|ijen|kintamani|batur:ID',
  city: 'new york|manhattan|brooklyn|chicago|los angeles|san francisco|seattle|boston|houston|dallas|atlanta|miami|philadelphia|washington|portland|denver|minneapolis|detroit|new orleans:US; toronto|montreal|vancouver|quebec|ottawa|calgary:CA; london|manchester|birmingham|glasgow|liverpool|bristol:GB; berlin|munchen|munich|hamburg|frankfurt|cologne|koln|dusseldorf:DE; marseille:FR; zurich|geneva|geneve|basel:CH; stockholm|gothenburg:SE; oslo:NO; helsinki:FI; tokyo|osaka|yokohama:JP; seoul|busan:KR; singapore:SG; hong kong:HK; shanghai|beijing:CN; sydney|melbourne:AU; mexico city|ciudad de mexico|guadalajara|monterrey:MX; sao paulo|rio de janeiro:BR; buenos aires:AR; napoli|naples|venice:IT; valencia|bilbao:ES; warsaw|warszawa:PL; istanbul:TR; bangkok:TH; nairobi:KE; johannesburg:ZA; tel aviv:IL; taipei:TW',
};
const PLACES = [];
for (const [setting, spec] of Object.entries(GAZ)) for (const part of spec.split(';')) {
  const [names, cc] = part.trim().split(':');
  const countries = cc.split('+');
  for (const name of names.split('|')) PLACES.push({ setting, name, countries, re: new RegExp(`(?:^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u') });
}
// longer names first, so "maasai mara" claims its words before "mara" and "cortina d'ampezzo" before "cortina"
PLACES.sort((a, b) => b.name.length - a.name.length);
/** Big cities the art has no special scene for (a street of townhouses, or an urban clinic). */
export const BIG_CITIES = new RegExp(`\\b(${PLACES.filter(p => p.setting === 'city' || p.setting === 'eurocity').map(p => p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
/** Whether a city is a big city (one with a street scene), read in its own country when one is given. */
export const isBigCity = (city, country) => { const n = norm(city), cc = String(country || '').toUpperCase().trim(); return !!n.trim() && PLACES.some(p => (p.setting === 'city' || p.setting === 'eurocity') && (!cc || p.countries.includes(cc)) && p.re.test(n)); };

// ── 3. country / region priors ───────────────────────────────────────────────────────────────────────────────────────
// ISO 3166-1 alpha-2 → the scene a hotel there gets when nothing more specific is named. Only countries whose look is
// safe to assume are listed. Round 8: AE/QA/BH/KW are the Gulf coast (towers, beach, dhow), not a medina; NO is fjord
// country; ZA is no longer savanna by default (a Franschhoek wine estate is not a safari camp: the bush needs its words).
export const COUNTRY_SETTING = {
  GR: 'aegean', CY: 'aegean',
  MA: 'medina', TN: 'medina', DZ: 'medina', LY: 'medina', EG: 'medina', JO: 'medina', OM: 'medina', SA: 'medina', YE: 'medina', MR: 'medina',
  AE: 'gulf', QA: 'gulf', BH: 'gulf', KW: 'gulf',
  NL: 'canal',
  CH: 'alpine', AT: 'alpine', LI: 'alpine', AD: 'alpine', NP: 'alpine', BT: 'alpine',
  MT: 'coastal', HR: 'coastal', ME: 'coastal',
  // round 9: tropical islands and coasts (palms, rice terraces, jungle); Iceland is volcanic (lava, steam, hot pools)
  MV: 'tropical', SC: 'tropical', MU: 'tropical', FJ: 'tropical', BS: 'tropical', BB: 'tropical', ID: 'tropical', TH: 'tropical', MY: 'tropical',
  PH: 'tropical', LK: 'tropical', KH: 'tropical', JM: 'tropical', DO: 'tropical', LC: 'tropical', AG: 'tropical', KN: 'tropical', TC: 'tropical',
  VC: 'tropical', GD: 'tropical', DM: 'tropical', AW: 'tropical', CW: 'tropical', KY: 'tropical', VG: 'tropical', VI: 'tropical', PR: 'tropical',
  CR: 'tropical', BZ: 'tropical', PA: 'tropical', PF: 'tropical', WS: 'tropical', TO: 'tropical', VU: 'tropical', CK: 'tropical',
  NO: 'fjord', IS: 'volcanic', FI: 'forest', SE: 'forest',
  KE: 'savanna', TZ: 'savanna', BW: 'savanna', NA: 'savanna', ZM: 'savanna', ZW: 'savanna', UG: 'savanna', RW: 'savanna',
  JP: 'japan',
};
export const REGION_SETTING = { US: { AZ: 'desert', NM: 'desert', NV: 'desert', HI: 'tropical' }, PT: { AZORES: 'volcanic', ACORES: 'volcanic', 'AÇORES': 'volcanic' }, ES: { CN: 'coastal' }, CA: { YT: 'forest', NT: 'forest', NU: 'forest' } };
export function countrySetting(country, region) {
  const c = String(country || '').toUpperCase().trim(), r = String(region || '').toUpperCase().trim();
  return REGION_SETTING[c]?.[r] || COUNTRY_SETTING[c] || null;
}

const PLACE_W = 5, PRIOR_W = 2, REGION_W = 2.5;
// a heritage town named outright is stronger than the country prior and the generic subject words around it (Hoi An's
// "rice fields" and "beach", Kyoto's machiya)
const PLACE_WEIGHT = { heritage: 8 };
// Europe's own old towns are the eurocity scene (stone townhouses); the heritage words only count outside Europe
const EUROPE = new Set('AL AD AT BY BE BA BG HR CY CZ DK EE FI FR DE GR HU IS IE IT XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB UK VA'.split(' '));
const COMMON_WORD_PLACES = new Set(['nice', 'split', 'mara', 'kas', 'lagos', 'olden', 'loen', 'carmel', 'reims', 'provence', 'champagne', 'cognac', 'gion', 'izu', 'nara', 'robertson', 'riga', 'portland', 'washington', 'jasper', 'phoenix', 'ella', 'vik', 'pico', 'male', 'armed', 'nevis', 'kona', 'gili', 'hue']);
/**
 * Score every setting label for a set of text parts. parts: [{ text, weight }]; country / region: where the place is
 * (a place name from another country does not count). Returns { scores, evidence }.
 */
export function scoreSettings(parts, { country, region } = {}) {
  const cc = String(country || '').toUpperCase().trim() || null;
  const scores = Object.fromEntries(SETTING_LABELS.map(l => [l, 0])), evidence = [];
  const add = (label, w, why) => { scores[label] += w; evidence.push(`${label} +${Math.round(w * 10) / 10} ${why}`); };
  const prior = countrySetting(cc, region);
  // desert words inside the Gulf or North Africa describe that place's own desert, not the American Southwest's cacti
  const desertTo = prior === 'gulf' || prior === 'medina' ? prior : 'desert';
  for (const { text, weight = 1 } of parts) {
    let n = norm(textOf(text));
    if (!n.trim()) continue;
    const cased = String(textOf(text)).normalize('NFKD').replace(/[̀-ͯ]/g, '');
    // places first (longest names first); a matched place's words are removed so they are not read twice
    for (const p of PLACES) {
      if (!p.re.test(n)) continue;
      // a place name that is also an everyday word ("nice", "split", "mara") counts only when written as a name
      if (COMMON_WORD_PLACES.has(p.name) && !new RegExp(`(?:^|[^\\p{L}])${p.name.charAt(0).toUpperCase()}${p.name.slice(1)}(?![\\p{L}])`, 'u').test(cased)) continue;
      if (cc && !p.countries.includes(cc)) { evidence.push(`(${p.name}: a ${p.countries.join('/')} place, not counted in ${cc})`); n = n.replace(p.re, ' '); continue; }
      add(p.setting, (PLACE_WEIGHT[p.setting] || PLACE_W) * Math.max(weight, 0.8), `place "${p.name}"`);
      n = n.replace(p.re, ' ');
    }
    for (const [label, feats] of Object.entries(SUBJECT)) for (const [re, w] of feats) {
      if (label === 'heritage' && cc && EUROPE.has(cc)) continue;
      const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
      const hits = n.match(g);
      if (hits) add(label === 'desert' ? desertTo : label, w * weight * Math.min(2, hits.length), `"${hits[0].trim()}"`);
    }
  }
  if (prior) add(prior, region && REGION_SETTING[cc]?.[String(region).toUpperCase()] ? REGION_W : PRIOR_W, `country ${cc}${region ? `/${region}` : ''}`);
  return { scores, evidence };
}
/** The winning label of a score table (ties: the earlier label in SETTING_LABELS / the order given), or null below MIN_SCORE. */
export function topLabel(scores, order = SETTING_LABELS, min = MIN_SCORE) {
  let best = null;
  for (const l of order) if ((scores[l] || 0) >= min && (!best || scores[l] > scores[best])) best = l;
  return best;
}

/** The text parts of a brief, with how much each says about the place (the name and tagline say most). */
export function briefParts(brief = {}, { withProperties = true } = {}) {
  const addr = brief.contact?.address || {};
  return [
    { text: brief.brand?.name || brief.name, weight: 1.2 }, { text: brief.brand?.tagline || brief.tagline, weight: 1 },
    { text: brief.brand?.subline, weight: 1 }, { text: brief.brand?.description || brief.description, weight: 1 }, { text: brief.text, weight: 1 },
    { text: [brief.brand?.city, brief.city, addr.city].filter(Boolean).join(' , '), weight: 1 }, { text: addr.street, weight: 0.6 },
    ...(brief.rooms || []).map(r => ({ text: [r.type, r.title, r.text].map(textOf).join(' '), weight: 0.7 })),
    ...(brief.amenities || []).map(a => ({ text: textOf(a), weight: 0.5 })),
    ...(withProperties ? (brief.properties || []).map(h => ({ text: [h.name, h.city, textOf(h.text)].join(' , '), weight: 1 })) : []),
  ];
}

/** Score the kind of house a hospitality brief describes (all labels). */
export function scoreKinds(brief = {}) {
  const parts = briefParts(brief).filter(p => p.weight >= 0.6);   // amenities alone do not make a wine estate
  const scores = Object.fromEntries(KIND_LABELS.map(l => [l, 0])), evidence = [];
  for (const { text, weight } of parts) {
    const n = norm(textOf(text));
    if (!n.trim()) continue;
    for (const [label, feats] of Object.entries(KIND_SUBJECT)) for (const [re, w] of feats) {
      const hits = n.match(new RegExp(re.source, re.flags + 'g'));
      if (hits) { scores[label] += w * weight * Math.min(2, hits.length); evidence.push(`${label} +${Math.round(w * weight * 10) / 10} "${hits[0].trim()}"`); }
    }
  }
  // the vineyard places (Franschhoek, Napa…) also say "wine country"
  for (const p of PLACES.filter(x => x.setting === 'vineyard')) if (parts.some(x => p.re.test(norm(textOf(x.text))))) { scores.wine += 2; evidence.push(`wine +2 place "${p.name}"`); break; }
  return { scores, evidence };
}
/**
 * The kind after the checks: safari only with the brief's own safari words; spa only when the house is not also
 * called a hotel; wine only with 3+ points of wine evidence. null means a plain hotel. brief.kind wins.
 */
export function pickKind(brief = {}, scores = scoreKinds(brief).scores) {
  const given = String(brief.kind || '').toLowerCase();
  if (KIND_LABELS.includes(given)) return given === 'hotel' ? null : given;
  if (given) return null;
  const all = norm(briefParts(brief).filter(p => p.weight >= 0.6).map(p => textOf(p.text)).join(' '));
  const ok = {
    safari: SAFARI_WORDS.test(all) && scores.safari >= 3,
    ryokan: scores.ryokan >= 3,
    spa: scores.spa >= 3 && !HOTEL_WORDS.test(all) && spaIsPrimary(brief, all),
    wine: scores.wine >= 3 && wineIsPrimary(brief),
    lodge: scores.lodge >= 1.5,
  };
  // order of precedence among the passing kinds: the more specific wins (a "safari lodge", a "wine estate lodge")
  for (const k of ['safari', 'ryokan', 'wine', 'spa']) if (ok[k]) return k;
  return null;
}

/**
 * Round 18: a spa is the kind only when the spa is the primary offer: spa words in the name, tagline or subline (the
 * "Bains Nordiques du Lac"), or no word anywhere for a place to stay (villas, lodge, guesthouse, boutique, suites…). A
 * villa or boutique hotel that also has a spa stays a hotel.
 */
function spaIsPrimary(brief, all) {
  const head = norm([brief.brand?.name || brief.name, brief.brand?.tagline || brief.tagline, brief.brand?.subline].map(textOf).join(' '));
  if (KIND_SUBJECT.spa.some(([re]) => re.test(head))) return true;
  return !STAY_WORDS.test(all);
}

/**
 * Round 18: a wine estate only when wine is what the house is: wine words in the name, tagline or subline, or a wine
 * region named (Franschhoek, Napa…). R18: "Sulfur baths and wine cellars a short walk from the Old Town house" made an
 * old-town house and a mountain lodge in Georgia a wine estate ("Walks through the vines").
 */
function wineIsPrimary(brief) {
  const head = norm([brief.brand?.name || brief.name, brief.brand?.tagline || brief.tagline, brief.brand?.subline].map(textOf).join(' '));
  if (KIND_SUBJECT.wine.some(([re]) => new RegExp(re.source, re.flags).test(head))) return true;
  const parts = briefParts(brief).filter(p => p.weight >= 0.6).map(p => norm(textOf(p.text)));
  return PLACES.some(x => x.setting === 'vineyard' && parts.some(t => x.re.test(t)));
}

// ── optional: meaning from the local embedding model ─────────────────────────────────────────────────────────────────
// One line per label (nomic-embed-text's search_document / search_query prefixes). The similarity of the brief's text to
// each line is turned into a z-score over the labels and added with weight EMB_W, clamped to [-1, 2] × EMB_W: enough to
// break a close call between two weak signals, never enough to beat a named place (PLACE_W).
const PROTOTYPE = {
  alpine: 'a chalet hotel among snowy alpine mountains, ski slopes and peaks', coastal: 'a villa hotel above the sea on a Mediterranean coast, beach and harbour',
  aegean: 'whitewashed Greek island houses with blue domes above the Aegean sea', medina: 'a riad in a North African medina with courtyards, souks and palms',
  canal: 'gabled canal houses along the water in a Dutch or Flemish city', desert: 'an adobe house among cacti and red rock desert of the American Southwest',
  savanna: 'a tented safari camp on the African savanna with game drives and wildlife', japan: 'a Japanese ryokan inn with onsen hot springs, tatami and a torii gate',
  eurocity: 'stone townhouses with iron balconies in an old European city', heritage: 'a merchant house hotel in a lantern-lit old town beside a river with wooden boats, ochre walls and tiled roofs', vineyard: 'a wine estate among vineyards with cellar tastings and rows of vines',
  fjord: 'a hotel above a Norwegian fjord with steep cliffs, deep water and waterfalls', gulf: 'a modern beach resort on the Arabian Gulf with glass towers, dunes and dhows',
  tropical: 'a villa among palm trees, rice terraces and jungle on a tropical island beach', volcanic: 'a hotel on a black lava field with volcanoes, steaming geothermal pools and the northern lights',
  forest: 'a wooden lodge in a pine forest by a lake', city: 'a hotel in a busy modern city centre', texture: 'a small hotel',
};
const EMB_W = 1.5;
const cosine = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? d / Math.sqrt(x * y) : 0; };
let protoCache = null;
/** Bounded embedding evidence per setting label: { label: points }, or null when no embedder is given or it fails. */
export async function embeddingEvidence(text, embed) {
  if (typeof embed !== 'function' || !String(text || '').trim()) return null;
  try {
    const labels = Object.keys(PROTOTYPE);
    if (!protoCache) protoCache = await embed(labels.map(l => `search_document: ${PROTOTYPE[l]}`));
    const [q] = await embed([`search_query: ${String(text).slice(0, 1200)}`]);
    const sims = labels.map((l, i) => cosine(q, protoCache[i]));
    const mean = sims.reduce((a, b) => a + b, 0) / sims.length, sd = Math.sqrt(sims.reduce((a, b) => a + (b - mean) ** 2, 0) / sims.length) || 1;
    return Object.fromEntries(labels.map((l, i) => [l, Math.round(Math.max(-1, Math.min(2, (sims[i] - mean) / sd)) * EMB_W * 100) / 100]));
  } catch { protoCache = null; return null; }
}
/** The local nomic-embed-text as an embed(texts) function, or null (no model, tests, CHANDRA_SITE_MODEL=off). */
export async function localEmbedder({ env = process.env, timeoutMs = 4000 } = {}) {
  if (env.CHANDRA_SITE_MODEL === 'off' || env.NODE_TEST_CONTEXT || env.CHANDRA_SITE_EMBED === 'off') return null;
  try {
    const { OLLAMA_URL } = await import('../config.js');
    const model = env.MEMORY_EMBED_MODEL || 'nomic-embed-text:latest';
    const tags = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(1500) }).then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (!tags?.models?.some(m => m.name === model || m.model === model)) return null;
    return async texts => {
      const r = await fetch(`${OLLAMA_URL}/api/embed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, input: texts }), signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`embed HTTP ${r.status}`);
      const j = await r.json();
      if (!Array.isArray(j.embeddings) || j.embeddings.length !== texts.length) throw new Error('embed shape');
      return j.embeddings;
    };
  } catch { return null; }
}
