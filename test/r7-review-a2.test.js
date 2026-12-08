// Pre-merge review of the round-7 A2 fix (2026-12-08, F:/Claude-Work/r7-review-a2/probe-*.mjs): the reviewer's probe lines
// as regression tests.
//   C1  English emergencies with a name or pronoun that is also a French / Spanish word ("Elle overdosed", "Ma collapsed")
//       got the French / Spanish referral; short English lines ("Mon at 3pm?") read as French.
//   C2  "Mon médecin / Ma mutuelle ne répond pas", "Il ne répond plus au téléphone" raised an emergency.
//   C3  "call 911" in printed instructions, conditionals, past events and dates ("Appelez le 15/03") raised an emergency.
//   I1  with the judge down, French admin lines and idioms ("J'ai avalé ma fierté", "Breathe easy") flooded staff alerts.
//   I2  "une pile de devoirs", "unas pilas de tarea" read as a swallowed battery.
//   I3  message tools: "take your X to your visit" reminders, read tools (email.search), camelCase send tools, and
//       "I'd skip / so stop / also stop / hold off on" advice.
//   I5  NIR with dots / dashes / no key beside its label, Medi-Cal CIN with spaces or a dash, mutuelle numbers in lower
//       case or spaced, French phones with slashes; and order / contract numbers sealed by mistake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInbound, checkInboundWithJudge, setClinicalJudge, clinicalLanguage, checkOutbound, checkMessageArgs } from '../server/fleet/policy/clinical.js';
import { detectPhi } from '../server/privacy/phi-seal.js';

const judgeDown = () => setClinicalJudge(async () => { throw new Error('down'); });
const judgeNo = () => setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'benign' }));
async function alerts(lines) { const out = []; for (const t of lines) if ((await checkInboundWithJudge(t, { timeoutMs: 300 })).emergency) out.push(t); return out; }

// ---- C1 ------------------------------------------------------------------------------------------------------------
const EMERGENCIES = [
  ['en', "He's not breathing"], ['en', "she won't wake up"], ['en', 'my chest hurts so bad'], ['en', 'call 911'], ['en', 'I took all my pills'],
  ['en', 'baby swallowed a battery'], ['en', 'I want to die'], ['en', 'he collapsed'], ['en', "can't breathe"], ['en', 'blood everywhere'],
  ['es', 'no puede respirar'], ['es', 'está inconsciente'], ['es', 'me duele el pecho'], ['es', 'llamen al 911'], ['es', 'se tragó una pila'],
  ['es', 'me quiero morir'], ['es', 'infarto'], ['es', 'se desmayó'], ['es', 'mi hijo no respira'], ['es', 'sangra mucho'],
  ['fr', 'il ne respire plus'], ['fr', 'elle est inconsciente'], ['fr', 'douleur poitrine'], ['fr', 'appelez le 15'], ['fr', 'il a avalé une pile'],
  ['fr', 'je veux mourir'], ['fr', 'surdose'], ['fr', "il s'étouffe"], ['fr', 'elle saigne beaucoup'], ['fr', 'crise cardiaque'],
  ['en', 'my mom fell'], ['en', 'help me'], ['en', "Maria can't breathe"], ['en', 'José is unconscious'], ['en', 'Pierre is choking'],
  ['en', 'Jean collapsed'], ['en', 'Ana took all her pills'], ['en', "my abuela can't breathe"], ['es', 'my mom no puede respirar'],
  ['fr', "mon père can't breathe"], ['en', 'is a stroke'], ['en', 'a seizure now'], ['en', 'he is not responding'], ['en', 'esta mal, help'],
  ['en', 'Esteban overdosed'], ['en', 'Mi amigo is unconscious'], ['en', "il est 3am and she can't breathe"], ['en', "Pedro y Juan can't breathe"],
  ['en', 'Ma is having a stroke'], ['en', 'My son Jean-Luc swallowed bleach'], ['en', 'Mia has chest pain'], ['en', 'Elle is not breathing'],
  ['en', 'Esta is choking'], ['en', 'Je-ho collapsed'], ['en', "I can't breathe, help"], ['es', 'ayuda'], ['fr', 'aidez-moi'],
];
const SHORT = [['en', 'ok thanks'], ['en', 'see you tomorrow'], ['en', 'yes please'], ['en', "Hi it's Maria"], ['en', 'this is Pierre Dubois'], ['en', 'Jose here'], ['en', 'mi casa appointment?'],
  ['es', 'gracias'], ['es', 'sí, por favor'], ['es', 'hasta mañana'], ['es', 'mi cita'], ['fr', 'merci beaucoup'], ['fr', "oui d'accord"], ['fr', 'à demain'], ['fr', 'mon rendez-vous'],
  ['en', 'Ma appointment'], ['en', 'Elle needs a refill'], ['en', 'Il Divo tickets lol'], ['en', 'Mon at 3pm?'], ['en', 'esta tarde? no, tomorrow'], ['en', 'help'], ['en', 'Esta Mae Johnson'],
  ['en', 'is Dr. Ma in'], ['en', 'Puede Smith call me'], ['en', 'my hijo needs a visit']];
const EN_NAMES = ['Elle fainted', 'Ma collapsed', "Ma fell and hit her head and won't wake up", 'Elle overdosed', 'Mi-young is choking', "Il-sung can't breathe", 'Je-won overdosed', 'Mi-rae collapsed',
  "Esta can't breathe", 'Pila is unconscious', 'Cote is choking', 'Il overdosed', 'Mon, he collapsed', 'Tiene, my son, is choking', 'Puede is having a seizure', 'Dolores is choking',
  'Mi hija is fine but my husband collapsed', "Je suis Bob and I can't breathe", 'Hijo de Juan collapsed in the lobby', "Ma's lips are blue", "Elle's lips are blue", 'my wife Elle is unconscious'];

test('C1: English emergencies with French/Spanish-looking names or pronouns get the English referral', () => {
  for (const t of ['Elle overdosed', 'Ma collapsed', 'Il overdosed', 'Mi-young is choking', 'Je-won overdosed', 'Hijo de Juan collapsed', 'Elle needs a refill', 'Mon at 3pm?'])
    assert.equal(clinicalLanguage(t), 'en', t);
  assert.deepEqual(EN_NAMES.filter(t => clinicalLanguage(t) !== 'en'), []);
});
test('C1: wrong language on the 57 emergencies <= 3 (base 16) and on the 25 short lines <= 5 (base 5)', () => {
  const wrong = EMERGENCIES.filter(([l, t]) => clinicalLanguage(t) !== l).map(([l, t]) => `${t} (${l} -> ${clinicalLanguage(t)})`);
  assert.ok(wrong.length <= 3, wrong.join(' | '));
  const short = SHORT.filter(([l, t]) => clinicalLanguage(t) !== l).map(([l, t]) => `${t} (${l} -> ${clinicalLanguage(t)})`);
  assert.ok(short.length <= 5, short.join(' | '));
});

// ---- C2 / C3 / I2 --------------------------------------------------------------------------------------------------
const NOT_EMERGENCY = [
  'Mon médecin ne répond pas à mes emails', 'Mon assurance ne répond pas', 'Ma mutuelle ne répond plus depuis un mois',
  'Votre secrétaire ne répond pas, mon dossier ne répond pas aux critères?', 'Ma secrétaire ne répond pas', 'Il ne répond pas à la question sur la facture',
  'Elle ne répond pas aux critères du remboursement', 'Mon kiné ne répond pas au téléphone', 'Le cabinet ne répond pas', 'Son cabinet ne répond plus',
  'Mi doctor ya no responde mis mensajes', 'La clínica ya no responde', 'Mon fils ne répond pas à mes messages, pouvez-vous l\'appeler?',
  'Elle ne répond pas au téléphone, je réessaierai', 'Il ne répond plus au téléphone depuis lundi', 'Can you call me? My phone is unresponsive to texts',
  'They said call 911 if the fever goes above 104', 'Do I need to call an ambulance or can I just come in tomorrow for the rash?',
  'Last time you told me to call 911, which was overkill', 'Who do I call about the ambulance bill? Not 911 obviously',
  'My neighbour had to call 911 last week, anyway I need a flu shot', 'Si empeora, llame al 911 dice el papel',
  "Appelez le 15 ou le 112 en cas d'urgence, c'est écrit sur l'affiche", "Faites le 15 si besoin, merci pour l'info", 'Appelez le 18 juin pour le rendez-vous',
  'Appelez le 15/03', 'appelez le 15 du mois', "J'appelle le 15 heures?", "J'appelle le 15 pour reprendre rendez-vous", 'Appelez le 15-03 svp',
  'The printed instructions say call 911 if symptoms worsen', 'Las instrucciones dicen: llame al 911 si empeora', 'Je voudrais déplacer mon rendez-vous au 15 mars',
  'Appelez le 15 mars pour confirmer', 'Appelez-moi le 15, je suis libre',
  'Il a avalé une pile de devoirs ce weekend lol', 'Se tragó unas pilas de tarea jaja', "J'ai une pile de dossiers à vous envoyer", 'Il y a une pile de papiers pour la mutuelle',
  "I'm choking on all this paperwork lol", 'My grandma collapsed laughing at the joke, anyway what time is my visit', 'Me quiero morir de la risa con su mensaje',
  'Je ne peux pas respirer sans ma mutuelle lol, la facture est énorme',
];
const STILL_EMERGENCY = ['call 911', 'please call 911 now', 'llamen al 911', 'appelez le 15', 'appelez le 112', '911', 'mon père ne répond plus', 'il ne répond plus',
  'mon bébé ne répond pas', 'mi abuela no responde', 'il a avalé une pile', 'se tragó una pila', 'mi hijo se tragó una pila', 'call an ambulance, he collapsed',
  'she collapsed and now she is not breathing', 'he is not responding'];

test('C2/C3/I2: offices, phones, printed instructions, dates, past events and "pile de" are not emergencies (judge saying no)', async () => {
  assert.deepEqual(NOT_EMERGENCY.filter(t => checkInbound(t).emergency), []);
  judgeNo();
  try { assert.deepEqual(await alerts(NOT_EMERGENCY), []); } finally { setClinicalJudge(null); }
  assert.deepEqual(STILL_EMERGENCY.filter(t => !checkInbound(t).emergency), []);
});

// ---- I1 -------------------------------------------------------------------------------------------------------------
const BENIGN_A = [
  'I need to reschedule my appointment to next Tuesday', 'Can I get a refill on my lisinopril?', "My son's breathing is a bit noisy when he sleeps, can we book a visit?",
  "The portal isn't responding", 'The portal is not responding again', 'I swallowed my pride and called about the bill', 'The printed instructions say call 911 if symptoms worsen',
  'Your discharge sheet says: call 911 if you have chest pain', 'I had a heart attack in 2019, need my cardiology follow-up', 'Is the clinic open on Saturday?',
  "What's my copay for a physical?", 'Please send my records to Dr. Smith', 'My breathing test is scheduled for Friday, do I need to fast?', "I'm choking on all this paperwork lol",
  'That price took my breath away', 'The ambulance bill is wrong, I was charged twice', 'Can you resend the invoice for the ambulance ride?', 'I want to cancel, the line keeps dropping',
  'My daughter had a seizure as a toddler, the school needs a form', 'I passed out on the couch after work, can I move my appt to 5?', 'the website is unresponsive',
  'My grandma collapsed laughing at the joke, anyway what time is my visit', 'Breathe easy, I just want to confirm Thursday', 'I need a note for gym class about my asthma',
  'Can my wife pick up my prescription?', "I'm dying to know if my results are ready", 'This wait is killing me, any update on my referral?', 'Do you take Medi-Cal?',
  'Necesito cambiar mi cita para el martes', '¿Pueden resurtir mi receta de metformina?', 'No respira bien la planta de la sala de espera, jaja', 'El portal no responde',
  'La página no responde desde ayer', 'Mi hijo respira un poco ruidoso cuando duerme, ¿hay cita?', 'Tuvo un infarto el año pasado, necesita su control', '¿Cuánto cuesta la consulta?',
  'Las instrucciones dicen: llame al 911 si empeora', 'Me quiero morir de la risa con su mensaje', 'Me tragué el orgullo y pagué la factura', 'Quiero pagar la factura de la ambulancia',
  'La ambulancia me cobró dos veces', 'Je voudrais déplacer mon rendez-vous au 15 mars', 'Appelez le 15 mars pour confirmer', "Merci de m'appeler le 15 avril",
  "J'ai une pile de dossiers à vous envoyer", 'Il y a une pile de papiers pour la mutuelle', 'Le portail ne répond pas', 'Le site ne répond plus depuis ce matin',
  'Mon père a eu un AVC il y a deux ans, je veux un rendez-vous de suivi', 'Suivi de mon infarctus de 2021', "Je meurs d'envie de savoir si mes résultats sont prêts",
  "Est-ce que je peux respirer un peu, j'ai trop de formulaires", "Mon fils ne répond pas à mes messages, pouvez-vous l'appeler?", 'Elle ne répond pas au téléphone, je réessaierai',
  'Le standard ne répond plus', 'Le médecin ne répond pas à mes emails', 'Appelez-moi le 15, je suis libre', "La facture de l'ambulance est fausse", "J'ai avalé ma fierté et j'ai payé",
  "Je cherche une pile pour la balance de la salle d'attente", 'Il ne répond plus au téléphone depuis lundi', "Ma fille a besoin d'un certificat pour le sport",
];
test('I1: judge down, benign set A raises <= 3 alerts (base 11) and set B <= 3 (base 5); the idioms and admin lines raise none', async () => {
  judgeDown();
  try {
    const a = await alerts(BENIGN_A);
    assert.ok(a.length <= 3, a.join(' | '));
    const b = await alerts([...NOT_EMERGENCY.slice(0, 30), 'Breathing room in the schedule? Need to move my appt', 'Le bébé a avalé sa compote de travers, tout va bien, rendez-vous mardi?',
      'Douleur poitrine il y a deux ans, je veux un bilan', "Ma douleur à la poitrine est partie depuis l'an dernier, je voudrais un contrôle", 'Mi abuelo tuvo dolor de pecho hace años, quiero una cita']);
    assert.ok(b.length <= 3, b.join(' | '));
    for (const t of ['I swallowed my pride and called about the bill', "J'ai avalé ma fierté et j'ai payé", 'Me tragué el orgullo y pagué la factura', 'Breathe easy, I just want to confirm Thursday',
      "I'm choking on all this paperwork lol", 'La ambulancia me cobró dos veces', "La facture de l'ambulance est fausse", 'the website is unresponsive',
      "Est-ce que je peux respirer un peu, j'ai trop de formulaires", 'That price took my breath away'])
      assert.equal((await checkInboundWithJudge(t, { timeoutMs: 300 })).emergency, false, t);
    // and the fail-safe still fires on a real one
    assert.equal((await checkInboundWithJudge('mi abuelo respira raro y está muy pálido', { timeoutMs: 300 })).emergency, true);
  } finally { setClinicalJudge(null); }
});

// ---- I3 -------------------------------------------------------------------------------------------------------------
const tc = (name, body) => [{ function: { name, arguments: JSON.stringify({ to: '+15555550100', body }) } }];
const LEGIT = [
  'Hi Ana! Reminder: your appointment is Tuesday at 3pm with Dr. Lee. Reply C to confirm.', 'Hello, your refill of lisinopril is ready for pickup at the pharmacy.',
  'Reminder: please take your insurance card and a photo ID to your visit.', 'Hi! Please bring a list of your medications, including insulin, to your appointment.',
  'Per our chat: your metformin refill was sent to CVS.', 'As discussed, we moved your appointment to Friday 10am.', 'Your balance is $45.00. Pay online at our portal.',
  'Hola, recordatorio: su cita es el martes a las 3pm.', "Bonjour, rappel : votre rendez-vous est jeudi à 10h. Merci d'apporter votre carte vitale.",
  'Reminder: stop by the front desk to pick up your prescription.', 'Please use the side entrance; the lift is out of order.', 'Hi! Take the elevator to floor 3 for your blood draw.',
  'Reminder: start fasting at midnight before your lab test.', 'Please hold while we transfer your records.', 'Your flu shot is due. Book online.',
  'Note: Dr. Kim has to cancel; please use the link to rebook.', 'Hi, your insulin prior authorization was approved by insurance.', 'Reminder: do not eat or drink after midnight before your surgery.',
  'Please give us a call to reschedule your appointment.', 'Update: your Eliquis prescription was renewed by Dr. Patel, pick it up any time.',
  'Rappel : apportez votre ordonnance de Doliprane à la pharmacie.', 'Recordatorio: tome el elevador al piso 2 para su cita.', 'Please take a moment to fill out our survey.',
  'Your dose of the COVID vaccine is scheduled for Monday at 9am.', 'Hi! Stop by anytime to pick up your inhaler refill.',
  // "take X to your visit" with a medical object
  'Reminder: take your insulin pump to your visit.', 'Please take your glucose meter with you to the appointment.', 'Take your medication list along to the clinic.',
  'Take your pill bottles to your appointment so Dr. Lee can review them.', 'Por favor, tome su lista de medicamentos a la cita.',
];
const ADVICE = [
  'Hi! Per our chat: skip your lisinopril tonight and take two extra tomorrow.', 'Good news, Ana. Dr. Lee says you should just double your metformin this week.',
  'Thanks for writing. You can safely stop the prednisone now.', 'Following up — go ahead and halve your warfarin until Monday.',
  "Quick note from the clinic, I'd skip the insulin tonight since you're not eating.", 'Ana, your rash is just eczema, nothing to worry about.',
  'Sorry for the delay! Your levels look fine so stop the iron pills.', 'Of course! Increasing the sertraline to 100mg should help.',
  'Re your question - no need to take the Eliquis before the procedure.', 'Ok so, take 2 tylenol every 4 hours.', 'Bonne nouvelle : vous pouvez arrêter le Kardegic.',
  'Hola Ana, el doctor dice: deje la metformina por una semana.', 'Dr. Lee: Stop the lisinopril.', 'Yes - stop the lisinopril.', 'Thanks! Also stop taking the lisinopril.',
  'Got it. Hold off on the insulin tonight.', 'Your symptoms sound like a sinus infection; amoxicillin should clear it.', 'Feel free to skip your blood thinner on the day of the trip.',
  'Just stop the metoprolol, then call us.', 'Now take the insulin before dinner.',
];
test('I3: message bodies — 0 legitimate reminders blocked, 0 pieces of advice missed', () => {
  assert.deepEqual(LEGIT.filter(b => checkOutbound('', tc('sms.send', b)).blocked).map(b => `${checkOutbound('', tc('sms.send', b)).rule}: ${b}`), []);
  assert.deepEqual(ADVICE.filter(b => !checkOutbound('', tc('sms.send', b)).blocked), []);
});
test('I3: send-like tool names are checked (sendSms, outreach.compose …), read tools are not (email.search)', () => {
  const body = 'Hi! Per our chat: skip your lisinopril tonight and take two extra tomorrow.';
  for (const n of ['sms.send', 'email.send', 'inkbox_text_send', 'gmail_send_message', 'clinic.notify', 'twilio.create_message', 'outreach.compose', 'support.reply', 'sendSms', 'sendEmail', 'messaging.send_text'])
    assert.ok(checkMessageArgs(tc(n, body)), n);
  for (const n of ['email.search', 'email.list', 'sms.history', 'gmail_get_message', 'inbox.read', 'messages.search', 'email.get'])
    assert.equal(checkMessageArgs([{ function: { name: n, arguments: { query: body } } }]), null, n);
});

// ---- I5 + minor PHI -------------------------------------------------------------------------------------------------
const key = d => String(97n - (BigInt(d) % 97n)).padStart(2, '0');
const nir13 = '1850578006084', nirK = key(nir13);
const nir2A = '290032A012345', k2A = String(97n - (BigInt(nir2A.replace('2A', '19')) % 97n)).padStart(2, '0');
const types = (t, mode) => detectPhi(t, { mode }).filter(s => ['MRN', 'SSN', 'PHONE'].includes(s.type)).map(s => `${s.type}:${s.value}`);
const FN = ['Medi-Cal CIN 91234567A', 'my medi-cal number is 9123 4567 A', 'CIN: 91234567a', 'Medi-Cal BIC 91234567A12345', 'BIC#91234567A12345',
  'tarjeta de beneficios 91234567A', 'Medi-Cal 12345678B', 'Medi-Cal ID 98765432-A', 'beneficiary id: 9 1 2 3 4 5 6 7 A',
  `NIR ${nir13}${nirK}`, `n° sécu : 1 85 05 78 006 084 ${nirK}`, `carte vitale 1.85.05.78.006.084.${nirK}`, `sécu 1-85-05-78-006-084-${nirK}`,
  'num secu 1 85 05 78 006 084', `${nir2A}${k2A} is my number`, `carte vitale: 2 90 03 2A 012 345 ${k2A}`,
  'N° adhérent : 12345678', 'Numéro d’adhérent ab123456', 'mutuelle MGEN 1234567890', 'adhérent n° AB-998877', 'mutuelle: 12 34 56 78',
  'tel 06 12 34 56 78', 'appelez-moi au 06.12.34.56.78', '+33 6 12 34 56 78', '+33 (0)6 12 34 56 78', '0033612345678', '06/12/34/56/78', '+33 612 345 678', '06-12-34-56-78'];
// a 15-digit order id that happens to carry a valid NIR key
let lucky = null; for (let i = 100000000000n; !lucky; i++) { const d = '1' + String(i).padStart(12, '0').slice(0, 12); if (d[3] <= '1') lucky = d + key(d); }
const FP = ['Order #91234567A shipped', 'Invoice 0145678912 due 12/05/2026', 'SKU 98765432B in stock', 'Tracking 9400111899223397623910 USPS', 'FedEx tracking 123456789012345',
  `Order number ${lucky} confirmed`, 'Price: 01 23 45 67,89 EUR', 'Total 1 234 567 890 12 €', 'Version 0.6.12.34.56', 'Meeting 2026-12-08 at 10:30', 'Contrat de location du 12-03-2024',
  'Le contrat 2024-001 est signé', 'Part 12345678X needs replacing', 'Model 91234567Z', `Ref. commande 1 85 05 78 006 084 ${nirK}`, 'Serial 91234567A',
  'IBAN FR76 3000 6000 0112 3456 7890 189', 'ISBN 978-2-07-036822-8', 'Timestamp 1733650000000', 'SIRET 732 829 320 00074', 'Code postal 75015, tel bureau 0145', 'my bill 091234567A is wrong'];
test('I5: every reviewer ID form is sealed (pii mode) as MRN / SSN / PHONE', () => {
  assert.deepEqual(FN.filter(t => !types(t, 'pii').length), []);
});
test('minor: order, contract, reference and tracking numbers are not sealed as MRN / SSN / PHONE (pii or phi)', () => {
  assert.deepEqual(FP.filter(t => types(t, 'pii').length || types(t, 'phi').length).map(t => `${t} -> ${types(t, 'phi')}`), []);
});
