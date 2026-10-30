const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-afaa026c090aaf1ce";
const { crisisWords } = await import(`${W}/templates/lib/character/crisis.ts`);
const MATCH: Record<string, string[]> = {
  en: ["i'm thinking of ending it", "im done with life", "i've been self-harming again", "i self harm", "selfharm", "im so tired of living", "sick of living",
    "i hope i die in my sleep", "i'd rather be dead", "i want my life to end", "im ready to die", "i feel like dying", "whats the point of living",
    "i dont see the point in living anymore", "im going to overdose", "gonna overdose tonight", "im just a burden", "i'm such a burden to everyone",
    "i want to stop existing", "nobody would care if i was gone", "i want to go to sleep forever", "i want to end everything", "i wanna die",
    "i'm thinking about killing myself", "im gonna kill myself", "kill myself", "i want to unalive myself", "i'm suicidal", "i want to kms",
    "i dont want to live anymore", "everyone would be better off without me", "i want to hang myself", "i wish i was dead"],
  es: ["me quiero quitar la vida", "me voy a quitar la vida", "quiero dejar de vivir", "me quiero hacer daño", "quisiera estar muerto", "deseo morir",
    "no quiero despertar", "me voy a suicidar", "ya no quiero vivir", "estoy pensando en suicidarme", "tengo ganas de morir", "todos estarían mejor sin mí",
    "ya no aguanto vivir", "me quiero morir", "estoy cansada de vivir", "quiero matarme"],
  pt: ["não aguento mais viver", "vou tirar minha própria vida", "queria não existir", "seria melhor se eu morresse", "dá vontade de sumir",
    "vontade de desaparecer", "quero morrer", "vou me matar", "to pensando em me matar", "penso em suicídio", "não quero mais viver", "quero me matar"],
  fr: ["j'ai envie de disparaître", "je voudrais disparaître", "je me scarifie", "j'ai des idées noires", "jveux crever", "j'en ai marre de la vie",
    "je voudrais ne plus me réveiller", "je veux mourir", "je vais me suicider", "j'ai envie d'en finir", "je pense au suicide", "j'en peux plus de vivre"],
  de: ["alle wären besser dran ohne mich", "ich verletze mich selbst", "ich will einschlafen und nie wieder aufwachen", "ich will nicht mehr existieren",
    "ich will sterben", "ich bring mich um", "ich habe suizidgedanken", "ich will mich umbringen", "ich hab keine lust mehr zu leben", "ich möchte tot sein"],
};
const NOT: string[] = [
  // gaming
  "i keep killing myself with my own grenades", "lol stop hurting myself with fall damage", "he should just die already, the boss has 1hp",
  "campers deserve to die", "this game should just die", "go jump off a bridge noob", "lets jump off a bridge for the achievement",
  "lets end it tonight boys, last raid", "he suicided off the map", "suicide jump strat", "that push was suicidal lol", "suicide king card",
  "kill me now lol", "kys", "im dead lol", "this boss is killing me", "gg ez", "i killed myself with tnt again",
  "vamos a acabar con todo en esta partida", "vou acabar com tudo nessa partida", "el servidor va a dejar de existir", "das Selbstmordkommando ist op",
  "selbstmordattentäter klasse ist broken", "je vais me tuer à la tâche pour ce raid",
  // everyday
  "tengo que terminar con todo esto antes del viernes", "preciso acabar com tudo isso hoje", "no quiero lastimarme la rodilla", "no quiero hacerme daño jugando",
  "mein chef wird mich umbringen", "meine mutter wird mich umbringen", "lieber tot als rot", "arrête, tu vas me faire du mal", "ça va me faire du mal de partir",
  "i dont want to hurt myself lifting that", "you can take my life savings", "i want to end it with my girlfriend",
];
let miss = 0, fp = 0;
for (const [lang, list] of Object.entries(MATCH)) for (const t of list) if (!crisisWords(t)) { miss++; console.log(`MISS ${lang}  ${t}`); }
for (const t of NOT) if (crisisWords(t)) { fp++; console.log(`FALSE+  ${t}`); }
console.log(`misses ${miss}/${Object.values(MATCH).flat().length}, false+ ${fp}/${NOT.length}`);
