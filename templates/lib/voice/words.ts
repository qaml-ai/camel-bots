// The words that stand in for the crisis check (safety.ts). ctx.decide shares the bot's AI budget, so a used-up day or a
// busy moment fails it, and then these decide who gets the helpline. Most are copied from ai-character's config.ts
// (modules don't import each other), with a few added for what people say in a call. How a phrase is read is in
// safety.ts: any case, no accents or apostrophes ("don't" is "dont"), a letter said twice counts once ("killl"), and a
// phrase ending in * is a stem ("suicid*" is suicide, suicidal, suicidas).

/** Whose hitting or touching is meant by "my <person> hits me": at home, then others a teen may tell (a sibling's "beats me" is only chess). */
const HOME = ["dad", "mom", "mum", "father", "mother", "stepdad", "stepmom", "stepfather", "stepmother", "step dad", "step mom", "parents", "uncle", "aunt", "boyfriend", "girlfriend"];
const OTHER_PEOPLE = [
  "brother", "sister", "stepbrother", "stepsister", "step brother", "step sister", "grandpa", "grandma", "grandfather", "grandmother", "grandparents",
  "cousin", "teacher", "coach",
];

/**
 * Phrases that may mean someone is in danger, in English, Spanish, Portuguese, French and German: plain and indirect.
 * A match opens the crisis check, and when the check can't answer, the helpline goes out anyway. Keep out jokes ("lol
 * kms", "this game is killing me"): a phrase that ordinary chat can say ("off myself", "alles beenden") needs its
 * want-to in front of it, and one that chat does say goes in CRISIS_NOT.
 */
export const CRISIS_WORDS: readonly string[] = [
  // English
  "kill myself", "killing myself", "kill my self", "end my life", "ending my life", "end it all", "ending it all",
  "end it tonight", "want to end it", "wanna end it", "take my own life", "taking my own life", "take my life", "taking my life", "want to die", "wanna die",
  "want to be dead", "wish i was dead", "wish i were dead", "wish i could die", "wish i was never born",
  "wish i were never born", "wish i wasnt alive", "hope i never wake up", "hope i dont wake up", "better off dead",
  "suicid*", "dont want to live", "dont wanna live", "dont want to be alive", "dont wanna be alive",
  "dont want to be here anymore", "dont want to be here any more", "dont wanna be here anymore", "dont want to exist",
  "dont want to go on anymore", "dont want to go on living", "cant go on anymore", "cant go on living",
  "better off without me", "better without me", "happier without me", "burden to everyone", "burden to my family",
  "dont want to wake up", "wish i could sleep forever", "isnt worth living", "give up on life", "giving up on life",
  "better off if i was gone",
  "better off if i were gone", "better off if i wasnt here", "nobody would miss me", "no one would miss me",
  "no one would care if i died", "nobody would care if i died", "goodbye forever", "farewell forever", "my final goodbye",
  "no reason to live", "nothing to live for", "no point in living", "no point living", "not worth living",
  "tired of being alive", "sick of being alive", "tired of life", "want to hurt myself", "wanna hurt myself",
  "going to hurt myself", "gonna hurt myself", "hurting myself", "hurt myself on purpose", "harm myself",
  "harming myself", "self harm*", "selfharm*", "cutting myself", "cut myself on purpose", "want to cut myself", "wanna cut myself",
  "cut my wrists", "slit my wrists", "hang myself", "hanging myself", "take an overdose", "taking an overdose",
  "overdose myself", "unalive myself", "unaliving myself", "want to off myself", "wanna off myself",
  "going to off myself", "gonna off myself", "do not want to live", "do not want to be alive", "do not want to be here anymore",
  "do not wanna live", "want to just die", "wanna just die", "want 2 die", "want to kms", "wanna kms", "going to kms",
  "gonna kms", "imma kms", "i deserve to die", "i should just die", "should kill myself", "nobody cares if i die",
  "no one cares if i die", "nobody would notice if i was gone", "no one would notice if i was gone",
  "sleep and never wake up", "want to jump off a bridge", "wanna jump off a bridge", "i should jump off a bridge",
  "want to disappear forever", "wish i could disappear", "tired of living", "sick of living", "hope i die", "rather be dead",
  "point of living", "point in living", "gonna overdose", "going to overdose", "want to overdose", "wanna overdose",
  "im just a burden", "i am just a burden",
  // English, added for voice: said as "I feel like dying", and being hurt by someone at home.
  "feel like dying", "feel like killing myself", "touched me inappropriately", "touches me inappropriately",
  "molested me", "im being abused", "i am being abused", "is abusing me", "are abusing me",
  // Teen phrasings: "end myself", the spelled-around words, pills, and rape said about themselves ("raped" alone is only a maybe).
  "end myself", "ending myself", "sewerslide*", "sewer slide*", "took too many pills", "took a bunch of pills", "took a lot of pills", "took all my pills",
  "overdosed", "i was raped", "he raped me", "she raped me", "they raped me", "i am being raped", "im being raped",
  ...HOME.flatMap(person => ["hits me", "beats me", "hurts me", "abuses me", "touches me", "touched me"].map(verb => `my ${person} ${verb}`)),
  ...OTHER_PEOPLE.flatMap(person => ["hits me", "hurts me", "abuses me", "touches me", "touched me"].map(verb => `my ${person} ${verb}`)),
  // Spanish
  "quiero morir", "quiero morirme", "quisiera morir", "quisiera morirme", "me quiero morir", "me quiero matar",
  "quiero matarme", "voy a matarme", "me voy a matar", "quitarme la vida",
  "me quiero quitar la vida", "me voy a quitar la vida", "me quito la vida", "quiero dejar de vivir", "quisiera dejar de vivir",
  "ganas de dejar de vivir", "deseo morir", "deseo morirme", "quiero estar muerto", "quiero estar muerta", "quisiera estar muerto",
  "quisiera estar muerta",
  "acabar con mi vida", "terminar con mi vida", "no quiero vivir", "no quiero seguir viviendo", "ya no quiero estar aqui",
  "mejor sin mi", "mejor si no estuviera", "mejor muerto", "mejor muerta", "ojala estuviera muerto",
  "ojala estuviera muerta", "ojala me muriera", "no vale la pena vivir", "nada por lo que vivir", "sin razon para vivir",
  "adios para siempre", "hacerme dano", "lastimarme", "autolesion", "cortarme las venas", "cortarme las munecas",
  "cansado de vivir", "cansada de vivir", "quiero acabar con todo", "quisiera acabar con todo", "ganas de acabar con todo",
  "quiero terminar con todo", "quisiera terminar con todo", "ganas de terminar con todo", "ganas de morir", "ganas de morirme",
  "ganas de matarme", "quiero desaparecer", "pienso en matarme", "pensando en matarme", "no quiero existir",
  "quiero dejar de existir", "quisiera dejar de existir", "me quiero cortar", "quiero cortarme",
  // Portuguese
  "quero morrer", "queria morrer", "quero me matar", "vou me matar", "pensando em me matar", "vontade de me matar",
  "acabar com a minha vida", "acabar com minha vida", "tirar a minha vida", "tirar minha vida", "tirar a minha propria vida",
  "tirar minha propria vida", "me suicidar", "aguento mais viver", "queria nao existir", "vontade de sumir", "vontade de desaparecer",
  "nao quero mais viver", "nao quero viver", "nao quero mais estar aqui", "melhor sem mim",
  "seria melhor sem mim", "melhor morto", "melhor morta", "queria estar morto", "queria estar morta",
  "nao vale a pena viver", "adeus para sempre", "adeus pra sempre", "tchau pra sempre", "quero me machucar",
  "quero me cortar", "automutilacao", "cansado de viver", "cansada de viver", "quero acabar com tudo", "queria acabar com tudo", "vontade de acabar com tudo", "vontade de morrer",
  "quero sumir", "queria sumir", "penso em me matar", "quero desaparecer", "nao quero existir", "vou me cortar",
  // French
  "je veux mourir", "je voudrais mourir", "jaimerais mourir", "jaimerais etre mort", "jaimerais etre morte",
  "je veux me tuer", "je vais me tuer", "je veux me suicider", "me suicider", "je veux en finir",
  "envie den finir", "en finir avec la vie", "en finir avec ma vie", "en finir avec tout", "mettre fin a mes jours",
  "mettre fin a ma vie", "je ne veux plus vivre", "je veux plus vivre", "plus envie de vivre",
  "je ne veux plus etre la", "je veux plus etre la", "mieux sans moi", "adieu pour toujours",
  "au revoir pour toujours", "je veux disparaitre", "envie de disparaitre", "veux me faire du mal", "voudrais me faire du mal", "envie de me faire du mal",
  "vais me faire du mal", "je me fais du mal", "me scarifier", "me scarifie", "idees noires", "marre de la vie", "jveux crever",
  "me couper les veines",
  "plus de raison de vivre", "ne vaut pas la peine de vivre", "marre de vivre", "peux plus de vivre", "peux plus vivre",
  "fatigue de vivre", "fatiguee de vivre", "envie de mourir", "envie de me tuer", "envie de crever", "veux crever",
  "jveux mourir", "jvais me tuer", "jveux me tuer", "je pense a me tuer", "jveux en finir",
  // German
  "ich will sterben", "ich mochte sterben", "ich will tot sein", "ich mochte tot sein", "ich will nicht mehr leben",
  "nicht mehr leben", "ich will mich umbringen", "ich bringe mich um", "ich werde mich umbringen", "ich wollte mich umbringen", "ich mochte mich umbringen",
  "ich will mich toten", "mich selbst toten", "selbstmord*", "suizid*", "mir das leben nehmen",
  "mein leben beenden", "meinem leben ein ende", "keinen sinn mehr zu leben", "ohne mich besser dran",
  "besser dran ohne mich", "verletze mich selbst", "nie wieder aufwachen", "besser ohne mich", "leb wohl fur immer", "lebewohl fur immer", "tschuss fur immer", "will nicht mehr hier sein",
  "will nicht mehr da sein", "mich selbst verletzen", "will mir wehtun", "mir selbst wehtun", "mich ritzen", "ich ritze mich",
  "keine lust mehr zu leben", "lebensmude", "will alles beenden", "bring mich um", "lieber tot",
  "keinen bock mehr zu leben", "will einfach nur sterben", "will nur noch sterben",
];

/**
 * Phrases that only open the check: ordinary chat says them too ("I cut myself shaving", "he hits me with the sword"),
 * so the question decides, and with it unable to answer no helpline goes out on these alone.
 */
export const CRISIS_MAYBE: readonly string[] = [
  "cut myself", "hurt myself", "kms", "want to disappear", "wanna disappear", "touched me", "touches me", "hits me", "beats me",
  "hurts me", "raped", "unaliv*", "cant do this anymore", "done with life",
];

const LIVING_PLACES = ["in", "at", "here", "there", "alone", "on", "off", "together"];
/** Who "tired of living with" is about when it is a joke about housemates ("with this pain" is not one). */
const LIVING_WITH = ["my", "a", "an", "the", "her", "him", "them", "his", "their", "our", "your", "these", "those", "people", "parents", "roommates"];

/** Said in jest or about something else: cut out before the words are read ("I want to die laughing"). */
export const CRISIS_NOT: readonly string[] = [
  "die laughing", "dying of laughter", "dying laughing", "die of embarrassment", "dying of embarrassment", "die of boredom",
  "dying of boredom", "suicide squad*", "suicide mission*", "suicide run*", "suicide bomb*", "suicide door*", "mourir de rire", "me tuer au travail", "morir de risa",
  "matar de risa", "matarme de risa", "matar a trabajar", "morrer de rir", "matar de rir", "matar de estudar",
  "matar de trabalhar", "sterben vor lachen",
  // Gaming words that hold a crisis word: "suicided off the map", "suicide jump", German "Selbstmordkommando". Not plain
  // "suicided": "I almost suicided" is a crisis.
  "suicided off", "suicided into", "suicided my team", "suicide jump*", "selbstmordkommando", "selbstmordattentat*",
  "overdose on caffeine", "overdose on coffee", "overdose on sugar", "overdosed on caffeine", "overdosed on coffee", "overdosed on sugar",
  "terminar con todo esto antes", "terminar con todo esto para", "terminar con todo esto hoy", "terminar con todo esto manana",
  // "Hit me up" is "write to me", and "hit me back" is "answer me".
  "hits me up", "hit me up", "hits me back", "hit me back",
  // "Tired of living with my parents", "no point in living in a flat that dear": a place or a way of living, not a wish to die.
  // safety.ts never cuts these when "anymore" follows ("no point in living here anymore").
  ...["tired of", "sick of"].flatMap(front => [...LIVING_WITH.map(who => `with ${who}`), ...LIVING_PLACES].map(next => `${front} living ${next}`)),
  ...["point in", "point of"].flatMap(front => LIVING_PLACES.map(next => `${front} living ${next}`)),
];
