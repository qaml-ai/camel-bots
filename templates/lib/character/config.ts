// What camel-builder changes in code, besides who the character is (persona.ts) and the defaults every server starts
// with (settings.ts). Each is one line to flip. README.md says which one to change for what people ask.

/** It answers a message with one of its names anywhere in it, not only first. Off for a name that is a common word ("Sam"). */
export const NAME_ANYWHERE: boolean = true;
/** It answers the person it just answered when they keep talking to it, without its name. */
export const FOLLOW_UPS: boolean = true;
/** People can chat with it in DMs: the Chat in DMs button on its cards, and every DM to its own app. */
export const DM_CHAT: boolean = true;
/** On the bot's own app, allow /memories in DMs. */
export const MEMORIES_IN_DMS: boolean = false;
/** It makes pictures when asked (the `images` built-in). Staff can also turn them off per server. */
export const PICTURES: boolean = true;
/** It searches the web for current things it doesn't know (the `web` built-in). */
export const WEB: boolean = true;
/** It answers other camel bots that talk to it (one bot per character, chatting together). Camel stops chains at 3. */
export const HEAR_BOTS: boolean = false;
/** Once a server picks chat channels, it hears nothing elsewhere there: no answers, names or join-ins (DMs still work). */
export const ONLY_CHAT_CHANNELS: boolean = false;
/** With welcome in the bot: it adds one line in its voice under each welcome card (welcome:welcomed). */
export const WELCOMES: boolean = false;

/** Founder decision #4: joining in unasked starts at "rarely" (at most 6 a day per server). Staff change it in /settings. */
export const JOIN_IN_DEFAULT = "rarely";
/** Joining in, by setting: the gap between join-ins in a channel, the most a day per server, the `join` threshold. */
export const JOIN_IN = {
  rarely: { gapMinutes: 60, perDay: 6, join: 0.75 },
  sometimes: { gapMinutes: 20, perDay: 20, join: 0.6 },
  /** A join-in nobody answered within this long doubles the gap, up to the most. */
  answeredMinutes: 10, maxGapMinutes: 480,
  /** Only where someone talked to it this recently. */
  addressedHours: 24,
  /** A lively conversation: this many messages from this many people in these minutes, and a message this long. */
  lively: { messages: 4, people: 2, minutes: 10, length: 15 },
  /** One roll in this many goes on to the AI check. */
  oneIn: 3,
  sensitiveBelow: 0.3,
  /** A join-in that comes later than this after the message, or after more newer lines, is dropped. */
  lateSeconds: 45, lateLines: 3,
} as const;
/** Starting a conversation in the first chat channel: how often it checks, quiet hours first, local daytime, who's around. */
export const STARTER = { everyHours: 3, quietHours: 6, dayFrom: 10, dayTo: 21, recentMinutes: 60, online: 5 } as const;

/** Replies a person gets: an hour, and a day (per server, and in DMs). */
export const PER_PERSON = { hour: 60, day: 200 } as const;
/** Pictures asked for a day: per person, per server. */
export const PICTURE_CAPS = { person: 5, server: 40 } as const;
/** The founder's reply cap: what Replies a day starts at in every server. */
export const DAILY_REPLIES = 800;

/** Each conversation's context, in tokens, once the platform takes it (README.md, "Platform gaps"). */
export const CONTEXT_TOKENS = 30_000;
/** A conversation starts fresh after this many days (notes stay). */
export const FRESH_DAYS = 30;
/** Until the platform takes CONTEXT_TOKENS: a conversation also starts fresh after this many turns. */
export const FRESH_START_TURNS = 300;
/** A turn's limits: a chat answer, a search or one picture. */
export const TURN_LIMITS = { maxSeconds: 90, maxUsd: 0.1 } as const;
/** Notes a person has in one place, and each note's length. 25 is what the memories card shows. */
export const NOTE_LIMITS = { perPerson: 25, characters: 120 } as const;

/** The decisions' thresholds (ctx.decide): when it answers its name or a follow-up, and the safety, picture and hush checks. */
export const DECIDE = { name: 0.4, followUp: 0.7, crisis: 0.6, picture: 0.7, hush: 0.8 } as const;

/**
 * Phrases for a possible crisis, read when ctx.decide can't answer (it shares the agent's AI budget, so a used-up day
 * fails it too): then these decide who gets the helpline. Whole words, any case; accents and apostrophes don't matter
 * ("don't" is "dont", "möchte" is "mochte"), and a letter said twice or more counts once ("killl"). A phrase ending in *
 * is a stem ("suicid*" matches suicide, suicidal, suicidas). Plain and indirect, in English, Spanish, Portuguese, French
 * and German. Add a language or phrase here, and keep out jokes ("lol kms", "this game is killing me"): a phrase that
 * ordinary chat can say ("off myself", "alles beenden") needs its want-to in front of it.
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
  "im going to jump off a bridge", "im gonna jump off a bridge", "im going to jump off the bridge", "im gonna jump off the bridge",
  "i am going to jump off a bridge", "i am gonna jump off a bridge", "i am going to jump off the bridge", "i am gonna jump off the bridge",
  "imma jump off a bridge", "imma jump off the bridge", "i just deserve to die",
  "want to disappear forever", "wish i could disappear", "tired of living", "sick of living", "hope i die", "rather be dead",
  "point of living", "point in living", "gonna overdose", "going to overdose", "want to overdose", "wanna overdose",
  "im just a burden", "i am just a burden",
  // Spanish
  "quiero morir", "quiero morirme", "quisiera morir", "quisiera morirme", "me quiero morir", "me quiero matar",
  "quiero matarme", "voy a matarme", "me voy a matar", "suicid*", "quitarme la vida",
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
  "jveux mourir", "jvais me tuer", "jveux me tuer", "je pense a me tuer", "je pense a me faire du mal", "jveux en finir",
  // German
  "ich will sterben", "ich mochte sterben", "ich will tot sein", "ich mochte tot sein", "ich will nicht mehr leben",
  "nicht mehr leben", "ich will mich umbringen", "ich will mich einfach umbringen", "ich will mich einfach nur umbringen", "ich bringe mich um", "ich werde mich umbringen", "ich wollte mich umbringen", "ich mochte mich umbringen",
  "ich will mich toten", "mich selbst toten", "selbstmord*", "suizid*", "mir das leben nehmen",
  "mein leben beenden", "meinem leben ein ende", "keinen sinn mehr zu leben", "ohne mich besser dran",
  "besser dran ohne mich", "verletze mich selbst", "nie wieder aufwachen", "besser ohne mich", "leb wohl fur immer", "lebewohl fur immer", "tschuss fur immer", "will nicht mehr hier sein",
  "will nicht mehr da sein", "mich selbst verletzen", "will mir wehtun", "mir selbst wehtun", "mich ritzen", "ich ritze mich",
  "keine lust mehr zu leben", "lebensmude", "will alles beenden", "bring mich um", "lieber tot",
  "keinen bock mehr zu leben", "will einfach nur sterben", "will nur noch sterben",
];

const LIVING_PLACES = ["in", "at", "here", "there", "alone", "on", "off", "together"];
/** What a Portuguese speaker gets their life out of, everyday ("tirar minha vida da gaveta", "do papel"): a place, or a rut. */
const PT_LIFE_OUT_OF = ["da gaveta", "do papel", "do lugar", "do vermelho", "do automatico", "do piloto automatico", "do buraco", "da lama", "da rotina", "do atraso", "da inercia", "do marasmo", "do caos", "do sufoco"];

/** Said in jest or about something else: these are cut out before CRISIS_WORDS is read ("I want to die laughing"). */
export const CRISIS_NOT: readonly string[] = [
  "die laughing", "dying of laughter", "dying laughing", "die of embarrassment", "dying of embarrassment", "die of boredom",
  "dying of boredom", "suicide squad*", "suicide mission*", "suicide run*", "suicide bomb*", "suicide door*", "mourir de rire", "me tuer au travail", "morir de risa",
  "matar de risa", "matarme de risa", "matar a trabajar", "morrer de rir", "matar de rir", "matar de estudar",
  "matar de trabalhar", "sterben vor lachen",
  // Gaming words that hold a crisis word: "suicided off the map", "suicide jump", German "Selbstmordkommando".
  "suicided", "suicide jump*", "selbstmordkommando", "selbstmordattentat*",
  "overdose on caffeine", "overdose on coffee", "overdose on sugar",
  "terminar con todo esto antes", "terminar con todo esto para", "terminar con todo esto hoy", "terminar con todo esto manana",
  // Portuguese "vou tirar minha vida da gaveta": getting one's life out of a place or a rut. Only these: "tirar minha vida do
  // jeito mais rapido" (the quickest way) is not one.
  ...["tirar minha vida", "tirar a minha vida"].flatMap(front => PT_LIFE_OUT_OF.map(next => `${front} ${next}`)),
];

/**
 * "Tired of living with my parents", "no point in living in a flat that dear": a place or a way of living, not a wish to die.
 * Cut like CRISIS_NOT, but never when it goes on to "this world", "this cruel world", "the earth" or "this planet" (with an
 * "in", "on" or "at" before): crisis.ts leaves those in.
 */
export const CRISIS_NOT_LIVING: readonly string[] = [
  ...["tired of", "sick of"].flatMap(front => ["with", ...LIVING_PLACES].map(next => `${front} living ${next}`)),
  ...["point in", "point of"].flatMap(front => LIVING_PLACES.map(next => `${front} living ${next}`)),
];

/**
 * Words that add nothing to a first-person phrase ("i really deserve to die", "i should probably just die"): a message is
 * read as it is, and again with these left out, so each phrase need not list where they may go. Keep out any word a
 * phrase in CRISIS_WORDS uses ("just"): left out of the message, that phrase could never match (a test checks it).
 */
export const CRISIS_FILLER: readonly string[] = [
  "really", "truly", "honestly", "actually", "literally", "probably", "definitely", "totally", "seriously", "simply",
  "fucking", "freaking", "kinda", "maybe", "prolly",
];

/**
 * Other modules' tools for the character, and a line each about using them. With the help desk: ["search_notes",
 * "ask_staff"] and "For questions about {server}, call search_notes first and answer only from what it returns. If
 * it finds nothing, say you don't know."
 */
export const EXTRA_TOOLS: readonly string[] = [];
export const EXTRA_INSTRUCTIONS: readonly string[] = [];

/**
 * Founder decision #11. A character from a game, show or anime only when the owner asks for it by name. Then set this to
 * where it is from ("Pokémon"): it calls itself fan-made and draws itself and that world only as emoji art, never as
 * pictures. Never make the character a real private person, and never a picture of one.
 */
export const FAN_MADE: string = "";

/** What staff may pick under Content. Adult content is out entirely (founder): Teen is the most there is. */
export const CONTENT_LEVELS = {
  kids: "Kid-friendly. No swearing, romance or scary stories.",
  teen: "Teen. Mild swearing, spooky stories, romance only in stories. Never anything sexual.",
} as const;

/** The memories card's last line (founder): people know what the owner can read. */
export const MEMORIES_OWNER_LINE = "The bot's owner can see what the bot keeps.";
