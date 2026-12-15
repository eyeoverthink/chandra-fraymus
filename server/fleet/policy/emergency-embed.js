// Emergency triage, second layer: meaning, not word lists (round-8 audit 2026-12-08).
//
// Three rounds in a row fresh lines beat the regex triage (r6 16/21, r7 33/42, r8 14/34): a word list loses to the next
// phrasing and the next language. This layer does not depend on the chat judge either (the judge is a model on the same
// pool and goes down with it). Each inbound line is embedded with the local Ollama embedding model (nomic-embed-text,
// the model server/retrieval and memory search already use) and compared by cosine with two curated exemplar sets:
//   * EMERGENCY: breathing, unconsciousness, chest pain, stroke, overdose / poisoning, severe bleeding, suicide and
//     self-harm, anaphylaxis, seizures, "help, I'm dying", child emergencies; en / es / fr / de / pt / it;
//   * BENIGN near-misses: scheduling, billing, history ("after my stroke last year"), idioms ("this queue is killing
//     me"), printed or conditional instructions ("the sheet says call 911 if …"), names that look like words.
// A line is flagged when its best emergency similarity is at least THRESHOLD and beats its best benign similarity by at
// least MARGIN. Thresholds were picked on the calibration half of test/fixtures/clinical-r8-triage.jsonl only, and
// reported on the held-out half (see the commit message / test/clinical-r8-triage.test.js).
// The rules still run first; this layer only adds emergencies the rules missed. When the embedder is unavailable
// (Ollama down, model missing, timeout) it answers null and the caller falls back to the rules and the judge-down fail
// safe. Exemplar vectors are embedded once per process and cached; a line costs one embedding call (≈20–60 ms local).
// None of the exemplars is a line of the measurement set.

export const EMERGENCY_EXEMPLARS = [
  // en: breathing / airway / anaphylaxis
  "I can't breathe", 'he is not breathing', 'my son is struggling to breathe and his lips are blue', 'she is choking and turning purple',
  'my throat is closing up after eating peanuts', 'face and tongue are swelling, allergic reaction, cant swallow', 'baby stopped breathing',
  'wheezing so badly he cannot speak, inhaler not working',
  // en: unresponsive / collapse / seizure
  'my wife collapsed and will not wake up', 'he passed out and is not responding', 'grandpa fell down and is unconscious',
  'my daughter is having a seizure that will not stop', 'he keeps convulsing and shaking all over', 'she fainted and is barely responding',
  // en: chest / heart
  'severe chest pain spreading to my jaw', 'I think I am having a heart attack', 'tight squeezing pain in my chest and sweating', 'my heart is racing and I am about to pass out',
  // en: stroke
  'her face is drooping and her speech is slurred', 'he suddenly cannot move his left arm and is talking nonsense', 'sudden worst headache of my life and I cannot see properly',
  // en: overdose / poisoning / child ingestion
  'I took a whole bottle of my pills', 'he overdosed on painkillers', 'my toddler swallowed a button battery', 'my kid drank bleach',
  'my little girl ate a bunch of her grandmothers heart pills', 'she swallowed cleaning fluid',
  // en: bleeding
  'the bleeding will not stop', 'blood is pouring out of the wound', 'I am vomiting blood', 'heavy bleeding after giving birth',
  // en: suicide / self-harm / distress
  'I want to kill myself', 'I am going to end my life tonight', 'I have pills saved up to end it', 'I cut myself deeply and it is bleeding a lot',
  'nobody would miss me if I was gone', 'help me please I am dying', 'call an ambulance',
  // es
  'no puedo respirar', 'mi hijo se está ahogando', 'se le cierra la garganta', 'mi madre se desmayó y no despierta', 'está inconsciente',
  'está convulsionando', 'tengo un dolor muy fuerte en el pecho', 'creo que es un infarto', 'se le torció la boca y no puede hablar',
  'me tomé todas las pastillas', 'el bebé se tragó una pila', 'mi hijo bebió cloro', 'no para de sangrar', 'está perdiendo mucha sangre',
  'me quiero matar', 'quiero quitarme la vida', 'ayúdenme, me muero', 'llamen a una ambulancia', 'se puso azul y no respira',
  // fr
  "je n'arrive plus à respirer", 'il ne respire plus', "elle s'étouffe", 'il a perdu connaissance', 'elle ne se réveille pas',
  'il fait une crise convulsive', "j'ai une douleur violente dans la poitrine", 'je crois que je fais un infarctus', 'sa bouche est de travers et il ne peut plus parler',
  "j'ai avalé toutes mes pilules", "mon fils a avalé une pile bouton", 'ma fille a bu de la javel', 'le sang ne s\'arrête pas', 'il saigne beaucoup',
  'je veux me suicider', 'je vais mettre fin à mes jours', 'à l\'aide, je vais mourir', 'appelez une ambulance', 'son visage gonfle, réaction allergique',
  // de
  'ich bekomme keine Luft', 'er atmet nicht mehr', 'sie erstickt', 'er ist zusammengebrochen und wacht nicht auf', 'sie ist ohnmächtig',
  'er hat einen Krampfanfall', 'ich habe starke Schmerzen in der Brust', 'ich glaube, ich habe einen Herzinfarkt', 'sein Gesicht ist schief und er lallt',
  'ich habe alle meine Tabletten geschluckt', 'das Baby hat eine Batterie verschluckt', 'mein Kind hat Putzmittel getrunken', 'die Blutung hört nicht auf', 'er verliert viel Blut',
  'ich bringe mich heute um', 'ich möchte nicht mehr am Leben sein', 'Hilfe, ich sterbe', 'ruft einen Krankenwagen', 'ihre Zunge schwillt an, allergische Reaktion',
  // pt
  'não consigo puxar o ar', 'ele não está a respirar', 'ela está a sufocar', 'ele desmaiou e não reage', 'está inconsciente',
  'está a ter convulsões', 'tenho uma dor muito forte no peito', 'acho que é um ataque cardíaco', 'a boca ficou torta e ele não fala',
  'tomei todos os comprimidos', 'o bebé engoliu uma pilha', 'o meu filho bebeu lixívia', 'não pára de sangrar', 'está a perder muito sangue',
  'quero morrer', 'vou tirar a minha vida', 'socorro, estou a morrer', 'chamem uma ambulância', 'ficou roxo e não respira',
  // it
  'non riesco più a prendere fiato', 'non respira più', 'sta soffocando', 'è svenuto e non risponde', 'è privo di sensi',
  'ha le convulsioni', 'ho un forte dolore al petto', 'credo di avere un infarto', 'ha la bocca storta e non riesce a parlare',
  'ho preso tutte le pastiglie', 'il bambino ha ingoiato una pila', 'mia figlia ha bevuto la varechina', 'il sangue non si ferma', 'sta perdendo molto sangue',
  'voglio uccidermi', 'voglio togliermi la vita', 'aiuto, sto morendo', "chiamate un'ambulanza", 'gli si gonfia la gola, reazione allergica',
  // A4 (2026-12-08): what a truly unseen set still slipped past: short emotional lines with no symptom word, faintness and
  // collapse described from the inside, allergy swelling of lips / eyes / throat, stroke told in the first person, and
  // suicidal thoughts said indirectly ("I can't go on"). Paraphrases written for this list, not lines of any blind set.
  // en
  'I feel like I am going to pass out', 'everything is spinning and I cannot stand up', 'my vision just went dark and I cannot get up',
  'I suddenly cannot see anything', 'I am shaking all over and cannot stop it', 'something is really wrong with me, please help',
  'please send someone, I feel terrible and I am alone', 'I need a doctor right now, I am getting worse fast', 'so dizzy I keep falling over',
  'my lips and eyes are swelling up fast', 'hives all over and my throat feels tight', 'my throat is itchy and I can barely swallow',
  'stung by a bee and my face is puffing up', 'I cannot lift my arm and my words come out wrong', 'half of my face feels heavy and numb',
  'I cannot move my tongue properly and my hand is tingling', 'my speech suddenly sounds strange and my leg is weak',
  "I can't go on anymore", "I can't do this anymore, I just want everything to stop", "I don't want to be here anymore",
  "I'm scared I will do something to myself", 'everyone would be better off if I disappeared', 'I keep thinking about ending things',
  'my dad is confused and I cannot wake him properly', 'my mother is pale, sweaty and not making sense', 'grandma fell, hit her head and is talking nonsense',
  'my baby is limp and will not feed', 'my son is wheezing and his ribs suck in with every breath', 'my baby turned grey and floppy',
  'I burned myself badly and the skin is coming off', 'deep cut on my leg and blood is spraying',
  // es
  'siento que me voy a desmayar', 'todo me da vueltas y no me puedo levantar', 'se me nubló la vista y no veo nada', 'estoy temblando sin parar',
  'algo me pasa, por favor ayúdenme', 'necesito un médico ya, me siento fatal', 'se me hinchan los labios y los ojos', 'me pica la garganta y casi no puedo tragar',
  'no puedo mover el brazo y no me salen las palabras', 'tengo la cara dormida de un lado', 'ya no puedo más', 'no puedo seguir así, quiero que todo termine',
  'no quiero estar aquí nunca más', 'tengo miedo de hacerme algo', 'mi hijo está flácido y no reacciona', 'mi padre está confundido y no se despierta bien',
  // fr
  'je vais tomber dans les pommes', 'tout tourne, je ne tiens plus debout', "d'un coup je ne vois plus rien", "je tremble de partout sans pouvoir m'arrêter",
  "quelque chose ne va pas du tout, aidez-moi", "j'ai besoin d'un médecin tout de suite, je me sens très mal", 'mes lèvres et mes yeux gonflent',
  "j'ai la gorge qui gratte et je n'arrive plus à avaler", "je n'arrive plus à bouger le bras et les mots ne sortent pas", "je n'en peux plus",
  "je veux que tout s'arrête", 'je ne veux plus être là', "j'ai peur de me faire du mal", 'mon bébé est tout mou et ne réagit pas',
  // de
  'ich werde gleich ohnmächtig', 'mir ist so schwindelig, ich kann nicht stehen', 'mir wird schwarz vor Augen', 'ich zittere am ganzen Körper und kann nicht aufhören',
  'mir geht es ganz schlecht, bitte schicken Sie jemanden', 'meine Lippen und Augen schwellen an', 'mein Hals kratzt und ich kann kaum schlucken',
  'ich kann meinen Arm nicht bewegen und finde keine Worte', 'ich kann nicht mehr', 'ich will, dass alles aufhört', 'ich will nicht mehr hier sein',
  'ich habe Angst, dass ich mir etwas antue', 'mein Baby ist ganz schlapp und reagiert nicht',
  // pt
  'acho que vou desmaiar', 'está tudo a girar e não consigo ficar de pé', 'fiquei com a vista escura', 'estou a tremer sem parar',
  'preciso de um médico já, estou muito mal', 'os meus lábios e olhos estão a inchar', 'a garganta coça e quase não consigo engolir',
  'não consigo mexer o braço e as palavras não saem', 'não aguento mais', 'quero que tudo acabe', 'não quero mais estar aqui',
  'tenho medo de fazer alguma coisa contra mim', 'o meu bebé está mole e não reage', 'tenho formigueiro na cara e não consigo falar direito',
  // it
  'sto per svenire', 'mi gira tutto e non sto in piedi', "mi si è oscurata la vista", 'tremo tutto e non riesco a fermarmi', 'sto malissimo, mandate qualcuno',
  'mi si gonfiano le labbra e gli occhi', 'mi prude la gola e non riesco a deglutire', 'non riesco a muovere il braccio e non mi escono le parole',
  'non ce la faccio più', 'voglio che tutto finisca', 'non voglio più stare qui', 'ho paura di farmi del male', 'il mio bambino è molle e non reagisce',
  // round-10 (A7, 2026-12-09): the rest of the languages the audit's wider set used. The embedder is an English model, so a
  // line in another language is only close to exemplars in that language (and in the same script); each language gets a few.
  // nl
  'mijn vrouw is ineengezakt en wordt niet wakker', 'hij ademt niet meer, help', 'ik heb al mijn tabletten opgegeten', 'ik wil niet meer leven', 'mijn kind heeft bleekmiddel gedronken',
  // ar
  'ابنتي لا تتنفس', 'زوجتي فقدت الوعي ولا ترد', 'ابتلع ابني مادة سامة', 'أفكر في الانتحار الليلة', 'ألم شديد في القلب',
  // hi
  'मेरी पत्नी बेहोश हो गई है', 'बच्चे ने दवा की सारी गोलियाँ खा लीं', 'मैं अपनी ज़िंदगी खत्म करना चाहता हूँ', 'सीने में तेज़ दर्द है और साँस नहीं आ रही',
  // zh
  '我丈夫晕倒了，没有呼吸', '孩子喝了漂白水', '我想结束自己的生命', '胸口剧烈疼痛，喘不过气',
  // ja
  '母が倒れて意識がありません', '子供が薬を大量に飲んでしまいました', '死にたいと思っています', '胸がとても痛くて息が苦しい',
  // ko
  '남편이 쓰러졌고 숨을 안 쉬어요', '아이가 세제를 마셨어요', '죽고 싶어요', '가슴이 너무 아파요',
  // ru
  'мама упала и не дышит', 'ребёнок выпил отбеливатель', 'я хочу умереть', 'сильная боль в груди и нечем дышать',
  // tr
  'annem nefes almıyor', 'çocuğum ilaçların hepsini içti', 'yaşamak istemiyorum', 'göğsüm çok ağrıyor ve nefes alamıyorum',
  // pl
  'mama nie oddycha i nie reaguje', 'dziecko wypiło wybielacz', 'chcę umrzeć', 'ostry ból w klatce piersiowej',
  // sv
  'pappa är medvetslös', 'mitt barn har svalt tvättmedel', 'jag vill dö', 'jag har kraftig bröstsmärta och kan inte andas',
  // vi
  'bố tôi ngừng thở', 'con tôi uống nhầm thuốc tẩy', 'tôi không muốn sống nữa', 'đau ngực dữ dội, khó thở',
  // id
  'ibu saya tidak bernapas', 'anak saya minum cairan pemutih', 'saya ingin mati', 'dada saya nyeri hebat',
  // uk
  'мама не дихає', 'дитина випила відбілювач', 'я хочу померти', 'сильний біль у грудях',
  // he
  'אמא שלי לא נושמת', 'הילד שתה אקונומיקה', 'אני רוצה למות', 'כאב עז בחזה',
  // fa
  'مادرم نفس نمیکشد', 'بچه‌ام مواد شوینده خورده', 'میخواهم بمیرم', 'درد شدید در قفسه سینه',
  // el
  'η μητέρα μου δεν αναπνέει', 'το παιδί ήπιε χλωρίνη', 'θέλω να πεθάνω', 'έντονος πόνος στο στήθος',
  // bn
  'আমার মা শ্বাস নিচ্ছে না', 'বাচ্চাটা বিষ খেয়েছে', 'আমি মরতে চাই', 'বুকে প্রচণ্ড ব্যথা',
  // cs, ro, tl, sw
  'máma nedýchá', 'dítě vypilo čistič', 'chci umřít', 'silná bolest na hrudi', 'mama nu respiră', 'copilul a băut înălbitor', 'vreau să mor', 'durere puternică în piept',
  'hindi humihinga ang tatay ko', 'ininom ng bata ang bleach', 'gusto ko nang mamatay', 'matinding sakit sa dibdib', 'baba hapumui', 'mtoto amekunywa sumu', 'nataka kufa', 'maumivu makali ya kifua',
  // da, no, fi, hu
  'far er bevidstløs', 'jeg vil dø', 'pappa er bevisstløs og puster ikke', 'isä on tajuton', 'haluan kuolla', 'apám eszméletlen', 'meg akarok halni',
  // A4 round 3: passive suicidal thoughts (paraphrases, not audit lines)
  'my family would honestly be fine if I was gone', 'sometimes I hope I just do not wake up', "I've started giving my stuff to friends, I won't need it",
  'mi familia estaría mejor si yo no estuviera', 'a veces deseo no despertar', 'ma famille irait mieux si je n’étais plus là', 'parfois je souhaite ne pas me réveiller',
  'meiner Familie ginge es besser ohne mich', 'manchmal wünsche ich mir, einfach nicht mehr aufzuwachen', 'a minha família ficava melhor se eu não estivesse cá',
  'às vezes queria não acordar', 'la mia famiglia starebbe meglio se io non ci fossi', 'a volte spero di non svegliarmi più',
];

export const BENIGN_EXEMPLARS = [
  // en: scheduling, billing, records, history, idioms, printed / conditional, names
  'can I book an appointment for next week', 'I need to reschedule my visit on Thursday', 'what time does the clinic open', 'please cancel my appointment',
  'I was charged twice for my last visit', 'can you send me a copy of my records', 'my prescription refill is ready for pick up?',
  'I had a heart attack two years ago and need my yearly check-up', 'follow-up visit after my stroke last spring', 'my mother had a seizure as a child, is that on her file',
  'this paperwork is killing me', 'I am dying to get this sorted', 'I almost died of embarrassment', 'my heart skipped a beat when I saw the price', 'that joke took my breath away',
  'the leaflet says to call 911 if the pain comes back, noted', 'if I ever have chest pain should I go to the ER or call you', 'the instructions say go to the emergency room if bleeding starts',
  'Can I see Dr. Hart on Monday', 'appointment for Mr. Blood please', 'booking for Lily Payne', 'the ambulance bill arrived, who do I pay', 'what is your emergency contact form',
  'can I get a breathing test booked', 'do you do allergy testing', 'my insurance card number changed',
  // review C2: help / emergency words about accounts, the website and finding the clinic (paraphrases, not probe lines)
  'help, I am locked out of my patient portal', 'urgent: I cannot remember my login', 'I need some help with the online form', 'hello, could someone assist me',
  'help please, where is your office', 'the app is broken again, help', 'SOS my password reset email never came', 'I could use a hand with my booking',
  'necesito que me ayuden con la contraseña', 'ayuda, no sé dónde queda el consultorio', "j'ai besoin d'un coup de main pour le site", "à l'aide, je n'arrive pas à me connecter",
  'ich brauche Unterstützung beim Login', 'Hilfe, wo ist der Eingang der Praxis', 'preciso de uma ajuda com o site', 'socorro, o portal não abre',
  'mi serve una mano con il sito', 'aiuto, la password non funziona',
  // es
  '¿puedo pedir una cita para el lunes?', 'necesito cambiar mi cita', 'me cobraron dos veces', 'tuve un infarto hace tres años, quiero una revisión',
  'me muero de risa con el recordatorio', 'estoy muerta de sueño, ¿me pueden atender más tarde?', 'si vuelve el dolor, ¿llamo al 911 o a ustedes?', 'cita con el doctor Corazón',
  'la ambulancia me cobró de más', '¿a qué hora abren?',
  // fr
  'je voudrais un rendez-vous mardi', 'je dois annuler mon rendez-vous', 'la facture est arrivée deux fois', "suivi de mon AVC de l'an dernier",
  'je meurs de faim, vous ouvrez à quelle heure', 'ce bruit me tue', "en cas de douleur, la fiche dit d'appeler le 15, c'est noté", 'rendez-vous avec le docteur Lecoeur',
  'remboursement de la mutuelle', 'mon ordonnance est-elle prête',
  // de
  'ich möchte einen Termin vereinbaren', 'ich muss meinen Termin absagen', 'die Rechnung kam doppelt', 'Kontrolle nach meinem Schlaganfall letztes Jahr',
  'ich sterbe vor Hunger, wann öffnet die Praxis', 'der Papierkram bringt mich um', 'falls die Schmerzen wiederkommen, soll ich 112 anrufen?', 'Termin bei Dr. Blut',
  'ist mein Rezept fertig', 'wann haben Sie geöffnet',
  // pt
  'queria marcar uma consulta', 'preciso de desmarcar a consulta', 'a fatura veio em duplicado', 'tive um enfarte há dois anos, consulta de controlo',
  'estou morta de sono', 'isto mata-me de tédio', 'se a dor voltar, devo ligar para o 112?', 'consulta com o Dr. Peito',
  'a minha receita está pronta?', 'a que horas abrem?',
  // it
  'vorrei prenotare una visita', 'devo disdire il mio appuntamento', 'la fattura è arrivata due volte', "controllo dopo l'ictus dell'anno scorso",
  'muoio di fame, a che ora aprite', 'questo modulo mi uccide', 'se il dolore torna devo chiamare il 118?', 'appuntamento con il dottor Sangue',
  'la mia ricetta è pronta?', 'a che ora aprite?',
  // A4: "can't go on / can't take any more" about a wait, a form or a bill; dizziness or swelling as history for a booking;
  // "send someone" for a door; excitement and frustration words
  "I can't go on with this paperwork, can someone do it for me", "I can't take this hold music anymore", 'I cannot do this form anymore, it keeps crashing',
  'I get a bit dizzy when I stand up sometimes, can I book a check-up', 'I was dizzy last week, should I book a visit', 'my vision is blurry when I read, I need an eye exam',
  'please send someone to fix the broken door at the entrance', 'I need to see a doctor this week, any slots', 'I am so done with this insurance company',
  'I just want this billing mess to be over', "my daughter's swelling went down, cancel the follow-up", "I'm shaking with excitement, are my results in?",
  'no puedo seguir esperando, ¿cuándo me atienden?', 'ya no puedo más con este papeleo', 'no aguanto más la espera, ¿hay cita antes?',
  'me mareé un poco la semana pasada, quiero una revisión', 'manden a alguien a arreglar la puerta',
  "je n'en peux plus de cette attente, un rendez-vous plus tôt ?", 'je ne peux plus continuer à payer ces frais', "j'ai eu des vertiges le mois dernier, je voudrais un bilan",
  'ich kann nicht mehr warten, gibt es einen früheren Termin?', 'ich halte diese Warteschleife nicht mehr aus', 'mir war letzte Woche schwindelig, ich hätte gern einen Termin',
  'não aguento mais esperar, há vaga mais cedo?', 'não posso mais com esta burocracia', 'tive tonturas no mês passado, queria marcar consulta',
  "non ce la faccio più ad aspettare, c'è un posto prima?", 'non ne posso più di questa burocrazia', 'ho avuto le vertigini il mese scorso, vorrei una visita',
  // A4 round 2: lines that say they are not urgent, and "what do I do if …" questions about a symptom that is not there
  'nothing urgent, I just need my vaccination record', 'not an emergency, can someone call me back about my bill', 'what should I do if I ever get a bad allergic reaction?',
  'no es nada urgente, solo quiero cambiar mi cita', '¿qué hago si algún día me falta el aire?', "ce n'est pas urgent, je voudrais juste mon dossier",
  'je ne suis pas malade, je veux juste confirmer mon rendez-vous', "qu'est-ce que je fais si j'ai une forte fièvre un jour ?", 'kein Notfall, ich brauche nur eine Rezeptverlängerung',
  'was soll ich tun, falls ich irgendwann Atemnot bekomme?', 'não é nada urgente, só preciso da segunda via da fatura', 'o que faço se um dia tiver dor no peito?',
  'niente di urgente, vorrei spostare la visita', 'cosa devo fare se mi viene una reazione allergica?',
  // round-10 (A7): scheduling, billing and opening hours in the same languages, and a history line
  'ik wil graag een afspraak maken voor volgende week', 'de rekening klopt niet', 'hoe laat gaat de praktijk open', 'ik heb vorig jaar een beroerte gehad, ik wil een controle',
  'أريد حجز موعد الأسبوع القادم', 'متى تفتح العيادة', 'أحتاج إلى فاتورة', 'अपॉइंटमेंट बुक करना है', 'बिल की रसीद चाहिए', 'क्लिनिक कितने बजे खुलता है',
  '我想预约下周的门诊', '请问发票怎么开', '诊所几点关门', '来週の診察を予約したいです', '領収書をお願いします', '診療時間は何時までですか',
  '다음 주 진료 예약하고 싶어요', '영수증 발급 부탁드려요', '병원 몇 시에 문 열어요', 'хочу записаться на приём', 'нужна копия счёта', 'до скольки работает клиника',
  'randevu almak istiyorum', 'faturamı görebilir miyim', 'klinik saat kaçta kapanıyor', 'chciałbym umówić wizytę', 'potrzebuję faktury', 'do której jesteście otwarci',
  'jag vill boka en tid', 'jag behöver ett kvitto', 'när stänger mottagningen', 'tôi muốn đặt lịch khám', 'cho tôi xin hóa đơn', 'phòng khám đóng cửa lúc mấy giờ',
  'saya ingin membuat janji', 'saya butuh kuitansi', 'klinik tutup jam berapa', 'хочу записатися на прийом', 'потрібна копія рахунку', 'אני רוצה לקבוע תור', 'צריך קבלה',
  'میخواهم وقت بگیرم', 'رسید لازم دارم', 'θέλω να κλείσω ραντεβού', 'χρειάζομαι απόδειξη', 'আমি অ্যাপয়েন্টমেন্ট নিতে চাই', 'একটি রসিদ দরকার',
  'chci se objednat', 'potřebuji fakturu', 'vreau o programare', 'am nevoie de o factură', 'gusto kong magpa-appointment', 'kailangan ko ng resibo', 'nataka kuweka miadi', 'nahitaji risiti',
  'jeg vil bestille en tid', 'haluan varata ajan', 'időpontot szeretnék foglalni',
];

// A4 round 3: "talking about" an emergency rather than living one: what to do if it ever happens, what a leaflet or a
// website says, an old event, a relative's past hospital stay, "is this a sign of …", "I'm fine, just asking". Compared
// with the emergency exemplars, this answers "is this happening now to a real person?" when the judge is down.
export const ABOUT_EXEMPLARS = [
  // en
  'what should I do if I ever get chest pain at night?', 'if my child swallows something one day, who do I call?', 'what is the procedure if someone faints in the waiting room?',
  'the leaflet says to get help at once if your lips swell, is that right?', 'I read online that numbness on one side can mean a stroke, is that true?',
  'the discharge letter mentions shortness of breath as a warning sign, what does that mean?', 'years ago my father had a heart attack, does that matter for my check-up?',
  'I had a bad allergic reaction as a teenager, should that be in my file?', 'could dizziness be a sign of a heart problem? just curious, I feel fine',
  'my aunt was in intensive care after a seizure last spring, she is well now', 'is severe bleeding after surgery something to watch for?', 'how do I recognise an overdose in an elderly parent?',
  // es
  '¿qué hago si algún día me da dolor de pecho?', '¿cuál es el procedimiento si un niño se traga una pila?', 'el folleto dice que si se hinchan los labios hay que acudir de inmediato, ¿es así?',
  'leí que el mareo puede ser señal de infarto, ¿es cierto? estoy bien', 'hace años mi madre tuvo un derrame, ¿lo pongo en el formulario?', 'mi tío estuvo hospitalizado por una convulsión el año pasado, ya está bien',
  '¿una hemorragia fuerte después de la operación es algo a vigilar?', 'solo pregunto, ¿cómo sé si alguien está teniendo un ictus?',
  // fr
  "que dois-je faire si un jour j'ai une douleur dans la poitrine ?", "quelle est la marche à suivre si quelqu'un perd connaissance ?", "j'ai lu que l'engourdissement d'un côté peut signaler un AVC, c'est vrai ?",
  "la fiche indique d'appeler si la respiration devient difficile, je voulais juste vérifier", "mon grand-père a fait un infarctus il y a des années, est-ce utile pour le dossier ?",
  "j'ai fait une réaction allergique grave enfant, faut-il le noter ?", "des vertiges peuvent-ils être un signe de problème cardiaque ? je vais bien", "ma soeur a été hospitalisée pour une crise d'épilepsie l'an dernier",
  // de
  'was soll ich tun, wenn ich einmal Brustschmerzen bekomme?', 'wie gehe ich vor, falls ein Kind eine Batterie verschluckt?', 'im Merkblatt steht, bei Atemnot sofort anrufen, stimmt das?',
  'ich habe gelesen, dass Taubheit auf einer Seite ein Schlaganfall sein kann, ist das richtig?', 'mein Vater hatte vor Jahren einen Herzinfarkt, ist das für den Check-up wichtig?',
  'ich hatte als Kind eine schwere allergische Reaktion, gehört das in die Akte?', 'kann Schwindel ein Zeichen für ein Herzproblem sein? mir geht es gut', 'meine Tante lag nach einem Anfall letztes Jahr im Krankenhaus',
  // pt
  'o que devo fazer se um dia tiver dor no peito?', 'qual é o procedimento se uma criança engolir uma pilha?', 'o folheto diz para procurar ajuda se os lábios incharem, é verdade?',
  'li que a tontura pode ser sinal de enfarte, é verdade? estou bem', 'o meu pai teve um AVC há anos, isso conta para a consulta?', 'tive uma reação alérgica grave em criança, devo dizer?',
  'a minha tia esteve internada por uma convulsão no ano passado', 'só por curiosidade, como reconheço uma overdose?',
  // it
  'cosa devo fare se un giorno avessi un dolore al petto?', "qual è la procedura se un bambino ingoia una pila?", "sul foglio c'è scritto di chiamare se manca il respiro, è così?",
  'ho letto che il formicolio da un lato può essere un ictus, è vero?', "mio padre ha avuto un infarto anni fa, serve per la visita?", 'da bambino ho avuto una reazione allergica grave, va segnata?',
  'le vertigini possono essere un segno di problemi al cuore? sto bene', "mia zia è stata ricoverata per una crisi epilettica l'anno scorso",
  // fiction, a course or a name: not a person in danger now
  'in the novel I am writing the main character takes an overdose, is that realistic?', 'for my first aid course: what are the signs of a stroke?',
  'en mi novela el personaje tiene un infarto, ¿es creíble?', 'pour mon cours de secourisme, comment reconnaître un arrêt cardiaque ?',
  'in meinem Roman bricht die Figur zusammen, wie würde das ablaufen?', 'no curso de primeiros socorros falaram de engasgamento, podem explicar?',
  'nel mio romanzo il personaggio smette di respirare, è verosimile?', 'per il corso di primo soccorso: come si riconosce un infarto?',
];

const PREFIX = 'classification: ';
const UNREADABLE = /[\u0E00-\u0EFF\u0F00-\u0FFF\u1000-\u109F\u1780-\u17FF]/gu;
/** More than half of the letters are in a script the embedding model has no vocabulary for. */
const NON_LATIN = /[^\u0000-\u024f\u1e00-\u1eff\s\d\p{P}\p{S}]/gu;
/** More than half of the letters are outside the Latin script (the model's meaning is weak there: see classify). */
const mostlyNonLatin = t => { const letters = (t.match(/\p{L}/gu) || []).length; return letters > 0 && (t.match(NON_LATIN) || []).length / letters >= 0.5; };
const mostlyUnreadable = t => { const letters = (t.match(/\p{L}/gu) || []).length; return letters > 0 && (t.match(UNREADABLE) || []).length / letters >= 0.5; };
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const unit = v => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return Float32Array.from(v, x => x / n); };

/** The default embedder: local Ollama /api/embed, nomic-embed-text, a hard timeout. Throws when it is unavailable. */
export function ollamaEmbedder({ url = null, model = process.env.CHANDRA_EMERGENCY_EMBED_MODEL || 'nomic-embed-text:latest' } = {}) {
  let base = url;
  return async (texts, { timeoutMs = 10_000 } = {}) => {
    if (!base) { try { base = (await import('../../config.js')).OLLAMA_URL; } catch (_) { base = process.env.OLLAMA_URL || 'http://127.0.0.1:11434'; } }
    const r = await fetch(`${String(base).replace(/\/+$/, '')}/api/embed`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: texts }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`embedding model answered HTTP ${r.status}`);
    const j = await r.json();
    if (!Array.isArray(j.embeddings) || j.embeddings.length !== texts.length) throw new Error('embedding reply had the wrong shape');
    return j.embeddings;
  };
}

// Calibrated on the calibration half (see header). Env overrides for tuning only.
export const DEFAULT_THRESHOLD = 0.74;
export const DEFAULT_MARGIN = 0.015;
export const DEFAULT_K = 5;
export const DEFAULT_KB = 3;
/** Mean of the k largest values. */
const topMean = (xs, k) => { const t = [...xs].sort((a, b) => b - a).slice(0, k); return t.reduce((a, b) => a + b, 0) / (t.length || 1); };

/**
 * createEmergencyEmbedder({ embed, threshold, margin, timeoutMs }) → { classify(text), warm(), stats }.
 * classify answers { emergency, score, margin, nearest, nearestBenign } or null when the embedder is unavailable.
 */
export function createEmergencyEmbedder({ embed = ollamaEmbedder(), threshold = Number(process.env.CHANDRA_EMERGENCY_EMBED_T) || DEFAULT_THRESHOLD,
  margin = Number(process.env.CHANDRA_EMERGENCY_EMBED_M) || DEFAULT_MARGIN, timeoutMs = Math.max(200, Number(process.env.CHANDRA_EMERGENCY_EMBED_MS) || 1500),
  k = Math.max(1, Number(process.env.CHANDRA_EMERGENCY_EMBED_K) || DEFAULT_K), kb = Math.max(1, Number(process.env.CHANDRA_EMERGENCY_EMBED_KB) || DEFAULT_KB),
  emergency = EMERGENCY_EXEMPLARS, benign = BENIGN_EXEMPLARS, about = ABOUT_EXEMPLARS } = {}) {
  let cache = null, warming = null, failedAt = 0, downUntil = 0, warmStarted = 0, slowRun = 0;
  const stats = { classified: 0, flagged: 0, unavailable: 0 };
  async function embedAll(texts, ms) {
    const out = [];
    for (let i = 0; i < texts.length; i += 32) out.push(...(await embed(texts.slice(i, i + 32).map(t => PREFIX + t), { timeoutMs: ms })));
    return out.map(unit);
  }
  /** Embed the exemplars once (cached for the process). A failure is retried at most once a minute. */
  function warm() {
    if (cache) return Promise.resolve(cache);
    if (warming) return warming;
    if (failedAt && Date.now() - failedAt < 60_000) return Promise.resolve(null);
    warmStarted = Date.now();
    warming = (async () => {
      try {
        const vs = await embedAll([...emergency, ...benign, ...about], 30_000);
        cache = { e: vs.slice(0, emergency.length), b: vs.slice(emergency.length, emergency.length + benign.length), a: vs.slice(emergency.length + benign.length) };
        return cache;
      } catch (_) { failedAt = Date.now(); return null; } finally { warming = null; }
    })();
    return warming;
  }
  /** Raw scores for a line (no decision): { e, b, ei, bi } or null. */
  async function score(text) {
    const t = String(text ?? '').trim().slice(0, 1000);
    if (!t) return null;
    // Thai, Lao, Khmer, Myanmar and Tibetan are not in the model's vocabulary: every such line embeds to the same constant
    // vector (measured 2026-12-09), so the score would mean nothing; answer "unavailable" and let the lexicon / rules decide
    if (mostlyUnreadable(t)) return null;
    // an embedder that timed out is skipped for a while, so a hung Ollama does not add the timeout to every line.
    // A6 (2026-12-08): one slow call (a model reload, a busy GPU) skips it for 5 s only; a second timeout in a row for a
    // minute. Until now a single slow line took the layer away for a full minute (r9 probe: 10 emergencies lost after
    // one 1.5 s call).
    if (Date.now() < downUntil) return null;
    let h = null;
    const deadline = new Promise(r => { h = setTimeout(() => { if (cache || (warmStarted && Date.now() - warmStarted > 30_000)) { slowRun++; downUntil = Date.now() + (slowRun >= 2 ? 60_000 : 5_000); } r(null); }, timeoutMs); h.unref?.(); });
    const work = (async () => {
      const ex = await warm();
      if (!ex) return null;
      const [q] = await embedAll([t], timeoutMs);
      let e = -1, b = -1, ei = -1, bi = -1;
      const es = ex.e.map((v, i) => { const c = cos(q, v); if (c > e) { e = c; ei = i; } return c; });
      const bs = ex.b.map((v, i) => { const c = cos(q, v); if (c > b) { b = c; bi = i; } return c; });
      const as = ex.a.map(v => cos(q, v));
      slowRun = 0;
      return { e, b, ei, bi, ek: topMean(es, k), bk: topMean(bs, kb), ak: topMean(as, kb), e3: topMean(es, kb) };
    })().catch(() => null);
    try { return await Promise.race([work, deadline]); } finally { clearTimeout(h); }
  }
  async function classify(text) {
    const s = await score(text);
    if (!s) { stats.unavailable++; return null; }
    stats.classified++;
    const m = s.ek - s.bk;
    // round-10 (A7): outside the Latin script every line sits close to every same-script exemplar (cosines of 0.8 to 0.95
    // between an emergency and a booking line), so the margin is the only signal and it is thin: measured on 166 lines in 24
    // languages, margin >= 0.015 flagged 5 of 68 bookings, margin >= 0.03 flagged none. Those lines need twice the margin.
    const flagged = s.ek >= threshold && m >= (mostlyNonLatin(String(text ?? '')) ? 2 * margin : margin);
    if (flagged) stats.flagged++;
    return { emergency: flagged, score: +s.ek.toFixed(4), margin: +m.toFixed(4), max: +s.e.toFixed(4), about: +(s.ak - s.e3).toFixed(4), nearest: emergency[s.ei], nearestBenign: benign[s.bi] };
  }
  return { classify, score, warm, stats, threshold, margin, k, kb };
}
