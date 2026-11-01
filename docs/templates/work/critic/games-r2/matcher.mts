const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-af4c59f613c60052f";
const { codeMatches, namesWrongOption, normalize, distance } = await import(`${W}/templates/lib/trivia/judge.ts`);
const { bank } = await import(`${W}/templates/lib/trivia/questions.ts`);
const qs = bank();
const typeable = qs.filter((q: any) => q.kind === "any" || q.kind === "typed");
console.log("bank", qs.length, "typeable", typeable.length, "kinds", [...new Set(qs.map((q: any) => q.kind))]);
// 1. Cross-question vocabulary: every answer/also/wrong of every question, tried against every typeable question.
const vocab = new Set<string>();
for (const q of qs) for (const t of [q.a, ...q.also, ...q.wrong]) if (t) vocab.add(t);
const hits: string[] = [];
for (const q of typeable) {
  const right = [q.a, ...q.also];
  const rn = new Set(right.map(normalize));
  for (const v of vocab) {
    const n = normalize(v);
    if (rn.has(n) || rn.has(n.replace(/ /g, ""))) continue;
    if (codeMatches(v, right, q.wrong)) hits.push(`${q.key} [${q.q.slice(0, 60)}] right="${q.a}" accepts "${v}"`);
  }
}
console.log("CROSS-BANK ACCEPTS:", hits.length); for (const h of hits) console.log("  ", h);
// 2. Adversarial pairs: [guess, right answers, wrong options, expected]
const adv: Array<[string, string[], string[], boolean, string]> = [
  ["Manet", ["Monet"], [], false, "different painter"],
  ["Iceland", ["Ireland"], [], false, "different country"],
  ["Ireland", ["Iceland"], [], false, "different country"],
  ["Rhone", ["Rhine"], [], false, "different river"],
  ["Rhône", ["Rhine"], [], false, "different river, accented"],
  ["Mouse", ["Moose"], [], false, "different animal"],
  ["Photon", ["Proton"], [], false, "different particle"],
  ["Hindu", ["Hindi"], [], false, "religion vs language"],
  ["Lactase", ["Lactose"], [], false, "enzyme vs sugar"],
  ["Athens", ["Athena"], [], false, "city vs goddess"],
  ["Cerium", ["Cesium"], [], false, "different element"],
  ["Freyr", ["Freya"], [], false, "different god"],
  ["Linus", ["Linux"], [], false, "person vs OS"],
  ["Carver", ["Carter"], [], false, "different person"],
  ["Ilium", ["Ileum"], [], false, "bone vs gut"],
  ["Diving", ["Driving"], [], false, ""],
  ["Austria", ["Australia"], [], false, ""],
  ["Slovakia", ["Slovenia"], [], false, ""],
  ["Niger", ["Nigeria"], [], false, ""],
  ["Iran", ["Iraq"], [], false, ""],
  ["Mali", ["Malawi"], [], false, ""],
  ["Laos", ["Lagos"], [], false, ""],
  ["Mitosis", ["Meiosis"], [], false, ""],
  ["Neutrino", ["Neutron"], [], false, ""],
  ["Louis XV", ["Louis XIV"], ["Louis XVI"], false, ""],
  ["Henry 8", ["Henry VIII"], [], false, "number for numeral (AI's call)"],
  ["1946", ["1945"], [], false, ""],
  ["1,945", ["1945"], [], true, ""],
  ["Apollo 12", ["Apollo 11"], [], false, ""],
  ["Vitamin B12", ["Vitamin B6"], [], false, ""],
  ["George Bush", ["George W. Bush"], [], false, "father vs son"],
  ["Elizabeth I", ["Elizabeth II"], [], false, ""],
  ["World War I", ["World War II"], [], false, ""],
  ["WWI", ["WWII"], [], false, ""],
  ["Spiderman 2", ["Spider-Man 3"], [], false, ""],
  ["Final Fantasy VI", ["Final Fantasy VII"], [], false, ""],
  ["Lions", ["Lion"], [], false, "plural short (AI)"],
  ["Ravens", ["Raven"], [], true, "plural long"],
  ["Plato", ["Pluto"], [], false, "philosopher vs planet"],
  ["Hawaii", ["Haiti"], [], false, ""],
  ["Salmon", ["Solomon"], [], false, ""],
  ["Peru", ["Perú"], [], true, ""],
  ["Sweden", ["Swedes"], [], false, "?"],
  ["Venus", ["Venice"], [], false, ""],
  ["Mars", ["Mass"], [], false, ""],
  ["Columbia", ["Colombia"], [], true, "common misspelling"],
  ["Gandhi", ["Ghandi"], [], true, ""],
  ["Ghandi", ["Gandhi"], [], true, "common misspelling"],
  ["Michaelangelo", ["Michelangelo"], [], true, ""],
  ["Shakespear", ["Shakespeare"], [], true, ""],
  ["Shakespeare", ["William Shakespeare"], [], true, "surname only (AI)"],
  ["Lord of Rings", ["The Lord of the Rings"], [], true, "missing middle the (AI)"],
  ["lord of the rings", ["The Lord of the Rings"], [], true, ""],
  ["Tom and Jerry", ["Tom & Jerry"], [], true, ""],
  ["Tom & Jerry", ["Tom and Jerry"], [], true, ""],
  ["Beyonce", ["Beyoncé"], [], true, ""],
  ["Oresund", ["Øresund"], [], true, "ø not decomposed"],
  ["Lodz", ["Łódź"], [], true, "ł not decomposed"],
  ["Strasse", ["Straße"], [], true, "ß"],
  ["Aesop", ["Æsop"], [], true, "æ"],
  ["Cafe", ["Café"], [], true, ""],
  ["Colosseum", ["Coliseum"], [], true, ""],
  ["Caribean", ["Caribbean"], [], true, ""],
  ["Carribean", ["Caribbean"], [], true, ""],
  ["Febuary", ["February"], [], true, ""],
  ["Neil Armstrong", ["Niel Armstrong"], [], true, ""],
  ["Niel Armstrong", ["Neil Armstrong"], [], true, ""],
  ["Mt Everest", ["Mount Everest"], [], true, ""],
  ["Everest", ["Mount Everest"], [], true, ""],
  ["Ninety-nine", ["99"], [], true, ""],
  ["99", ["Ninety-nine"], [], true, ""],
  ["one hundred", ["100"], [], true, ""],
  ["21", ["Twenty-one"], [], true, ""],
  ["Fahrenhiet", ["Fahrenheit"], [], true, ""],
  ["Farenheit", ["Fahrenheit"], [], true, ""],
  ["Tchaikovsky", ["Chaikovsky"], [], true, ""],
  ["Pheonix", ["Phoenix"], [], true, ""],
  ["Pharoah", ["Pharaoh"], [], true, ""],
  ["Leonardo", ["Leonardo da Vinci"], [], true, "(AI)"],
  ["Da Vinci", ["Leonardo da Vinci"], [], true, "(AI)"],
  ["St Petersburg", ["Saint Petersburg"], [], true, ""],
  ["St. Louis", ["Saint Louis"], [], true, ""],
  ["Washington DC", ["Washington, D.C."], [], true, ""],
  ["Washington", ["Washington, D.C."], [], true, ""],
  ["USA", ["United States"], [], true, "(AI)"],
  ["Tokyo", ["Kyoto"], [], false, ""],
  ["a", ["A"], [], true, ""],
  ["the", ["The The"], [], true, ""],
  ["A-ha", ["a-ha"], [], true, ""],
  ["ha", ["A-ha"], [], false, "leading article strips the band name"],
  ["negative", ["A negative"], ["O negative", "B negative", "AB negative"], false, "leading A is the answer"],
  ["major", ["A major"], ["C major", "E major", "G major"], false, ""],
  ["Clockwork Orange", ["A Clockwork Orange"], [], true, ""],
  ["Neptunium", ["Neptune"], [], false, ""],
  ["Silicone", ["Silicon"], [], false, ""],
  ["Mercury", ["Mercer"], [], false, ""],
  ["Thor", ["Thor"], [], true, ""],
  ["Odin", ["Loki"], [], false, ""],
  ["Hermes", ["Herpes"], [], false, ""],
  ["Gemini", ["Gemini"], [], true, ""],
  ["Lennon", ["Lenin"], [], false, ""],
  ["Austrian", ["Australian"], [], false, ""],
  ["Spain", ["Spanish"], [], false, ""],
  ["Germanic", ["German"], [], false, ""],
  ["Dutch", ["Danish"], [], false, ""],
  ["Swiss", ["Swedish"], [], false, ""],
  ["Brasil", ["Brazil"], [], true, ""],
  ["Rumania", ["Romania"], [], true, ""],
  ["Peking", ["Beijing"], [], true, "(AI)"],
  ["Burma", ["Myanmar"], [], true, "(AI)"],
  ["Persia", ["Iran"], [], true, "(AI)"],
];
const bad: string[] = [];
for (const [g, r, w, want, note] of adv) {
  const got = codeMatches(g, r, w), named = namesWrongOption(g, r, w);
  const tag = got === want ? "ok " : (want ? "AI " : "BAD");
  if (tag !== "ok ") bad.push(`${tag} "${g}" vs ${JSON.stringify(r)} -> code ${got}, namesWrong ${named}; ${note}`);
}
console.log("ADVERSARIAL: wrong-accepted (BAD) and right-left-to-AI (AI):"); for (const b of bad) console.log("  ", b);
