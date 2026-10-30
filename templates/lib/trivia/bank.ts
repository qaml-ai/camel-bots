// The built-in question bank: 480 questions written for camelBots, 40 in each of 12 categories (16 easy, 16 medium,
// 8 hard; at most 5 hard in Video games, Anime and Music), each checked by an independent fact review. This file is
// data: search it (by id, like "sci07", or by words), never read it whole.
//
// One question a line, in one string (fast to load, parsed only when trivia needs a question):
//   id|category|difficulty|kind|question|answer|wrong1;wrong2;wrong3|other right answers;…|why
// - difficulty: e, m or h. kind: a (buttons or typed), c (buttons only), t (true or false: the answer is True or
//   False, and the one wrong option the other).
// - Other right answers are for typed rounds ("NYC;New York"). `why` is one checkable fact shown at the reveal.
// - No | or ; inside a field; a " is written \". Keep ids as they are (reports name them): a new one takes the next
//   free number. A question can't be edited safely after review: remove a wrong one and add a new one.
// - The test (tests/templates-trivia-bank.test.ts) checks the format, the counts, four distinct options, the answer not
//   the longest option too often, and no dated words.

/** Categories by code, as the bank and `trivia play` name them. Add one here, and lines with its code. */
export const CATEGORIES = {
  gen: "General", sci: "Science", his: "History", geo: "Geography", tv: "Film & TV", mus: "Music",
  vg: "Video games", ani: "Anime", spo: "Sports", food: "Food", nat: "Nature", word: "Words",
} as const;
export type CategoryCode = keyof typeof CATEGORIES;

/** A category code, "mixed" or "own" as people read it. */
export function categoryName(code: string): string {
  if (code === "mixed") return "Mixed";
  if (code === "own") return "Our questions";
  return CATEGORIES[code as CategoryCode] ?? code;
}

/** Words a `topic` may use for a category, so "movies" plays Film & TV from the bank (and costs no AI). */
const SYNONYMS: Readonly<Record<string, string>> = {
  general: "gen", "general knowledge": "gen", science: "sci", history: "his", geography: "geo", countries: "geo",
  "film & tv": "tv", "film and tv": "tv", film: "tv", films: "tv", movie: "tv", movies: "tv", tv: "tv", television: "tv",
  music: "mus", songs: "mus", "video games": "vg", "video game": "vg", games: "vg", gaming: "vg", anime: "ani",
  sports: "spo", sport: "spo", food: "food", cooking: "food", nature: "nat", animals: "nat", animal: "nat", words: "word",
  language: "word", mixed: "mixed", random: "mixed", ours: "own", our: "own", "our questions": "own", server: "own",
};

/** The category a typed topic names, or null for a topic of its own (written by AI). */
export function categoryFor(topic: string): string | null {
  return SYNONYMS[topic.trim().toLowerCase()] ?? null;
}

export const BANK = "\
gen01|gen|e|a|How many days are in a leap year?|366|365;365.25;364||A leap year adds February 29 to the usual 365 days.\n\
gen02|gen|e|a|How many sides does a hexagon have?|6|5;8;10|six|The prefix hexa- comes from the Greek word for six.\n\
gen03|gen|e|a|What color do you get when you mix blue and yellow paint?|Green|Purple;Orange;Brown||Blue and yellow paint mix to make green, as on a classic color wheel.\n\
gen04|gen|e|a|Which month has the fewest days?|February|April;June;September|Feb|February has 28 days, or 29 in a leap year.\n\
gen06|gen|e|a|In which city does the Eiffel Tower stand?|Paris|Lyon;Brussels;Rome||The Eiffel Tower was built in Paris for the 1889 World's Fair.\n\
gen07|gen|e|a|What shape is a stop sign in the United States?|Octagon|Hexagon;Circle;Triangle|octagonal|A US stop sign is a red octagon, a shape with eight sides.\n\
gen08|gen|e|a|How many cards are in a standard deck, not counting jokers?|52|54;48;56|fifty-two|Four suits of 13 cards each make 52 cards.\n\
gen09|gen|e|a|What color is the circle in the middle of Japan's flag?|Red|Blue;Black;Yellow||Japan's flag is a red disc on a plain white background.\n\
gen10|gen|e|a|Which chess piece moves in an L shape?|Knight|Bishop;Rook;Queen||A knight moves two squares one way, then one square to the side.\n\
gen11|gen|e|a|Which Italian city has a famous leaning bell tower?|Pisa|Florence;Venice;Milan||Pisa's tower began to tilt on soft ground while it was being built in the 1100s.\n\
gen13|gen|e|a|In the old saying, an apple a day keeps which person away?|Doctor|Dentist;Teacher;Neighbor|the doctor|The saying goes \"An apple a day keeps the doctor away.\"\n\
gen14|gen|e|a|Which US city is famous for the Golden Gate Bridge?|San Francisco|Los Angeles;Seattle;San Diego|SF;San Fran|The Golden Gate Bridge opened in 1937 across the strait called the Golden Gate.\n\
gen15|gen|e|a|Which country's flag has a red maple leaf in the middle?|Canada|Australia;Austria;Norway||Canada's red and white Maple Leaf flag was adopted in 1965.\n\
gen16|gen|e|c|Which three colors make up the flag of Italy?|Green, white and red|Blue, white and red;Green, yellow and red;Black, red and gold||Italy's flag has three upright stripes of green, white and red.\n\
gen18|gen|e|t|When solved, a classic Rubik's Cube shows a different color on each of its six faces.|True|False||A classic cube uses six colors, one for each face when it is solved.\n\
gen19|gen|m|a|Which Roman numeral stands for 1000?|M|D;C;X||In Roman numerals M is 1000, D is 500 and C is 100.\n\
gen20|gen|m|a|Which wedding anniversary marks 25 years of marriage?|Silver|Gold;Ruby;Diamond||A silver anniversary marks 25 years, and a golden one marks 50.\n\
gen21|gen|m|a|What is the name for the number 1 followed by 100 zeros?|Googol|Googolplex;Zillion;Centillion||A googol is 10 to the power of 100. A googolplex is far bigger.\n\
gen22|gen|m|a|How many months of the year have 31 days?|7|6;5;8|seven|January, March, May, July, August, October and December have 31 days.\n\
gen23|gen|m|a|Which month is named after Julius Caesar?|July|June;August;March||July honors Julius Caesar, and August honors the emperor Augustus.\n\
gen24|gen|m|a|Which day of the week is named after the Norse god Thor?|Thursday|Tuesday;Wednesday;Friday||Thursday comes from the Old English for \"Thor's day.\"\n\
gen25|gen|m|a|How many days are in a fortnight?|14|10;12;15|fourteen|A fortnight is two weeks. The word comes from \"fourteen nights.\"\n\
gen28|gen|m|a|The giant Christ the Redeemer statue looks over which city?|Rio de Janeiro|Sao Paulo;Buenos Aires;Montevideo|Rio|The statue stands on Corcovado mountain above Rio de Janeiro, Brazil.\n\
gen29|gen|m|a|Which country's flag is a red square with a white cross in the center?|Switzerland|Austria;Liechtenstein;Turkey||Switzerland and Vatican City are the only countries with square flags.\n\
gen30|gen|m|a|Which country's flag is green with a yellow diamond and a blue globe in the middle?|Brazil|Jamaica;Portugal;Colombia||Brazil's blue globe shows a starry sky and the motto Ordem e Progresso.\n\
gen31|gen|m|a|How many stripes are on the flag of the United States?|13|12;50;15|thirteen|The 13 stripes stand for the 13 original colonies.\n\
gen32|gen|e|a|Which brand of interlocking plastic toy bricks comes from Denmark?|LEGO|Mega Bloks;K'Nex;Meccano||The name LEGO comes from the Danish words \"leg godt,\" meaning \"play well.\"\n\
gen33|gen|m|a|What is the standard English keyboard layout called, after the first six letters on its top row?|QWERTY|AZERTY;QWERTZ;Dvorak||The QWERTY layout dates back to typewriters of the 1870s.\n\
gen34|gen|m|c|What do the letters \"a.m.\" stand for in a time like 9 a.m.?|Ante meridiem|After midnight;Anno meridiem;Ante matutinum||Ante meridiem is Latin for \"before midday.\"\n\
gen35|gen|m|a|How many feet are in a mile?|5280|5000;1760;3280|5,280|A mile is 5,280 feet, which is the same as 1,760 yards.\n\
gen36|gen|m|t|The Great Wall of China is easy to see from the Moon with the naked eye.|False|True||The wall is long but very narrow, and astronauts say it can't be seen from the Moon.\n\
gen37|gen|h|a|In Morse code, which letter is a single dot?|E|T;A;I||E is one dot and T is one dash, the shortest codes in Morse.\n\
gen38|gen|m|a|What do all the dots on a standard six-sided die add up to?|21|18;24;36|twenty-one|The faces show 1 to 6 dots, and 1+2+3+4+5+6 makes 21.\n\
gen39|gen|h|a|How many items make up a gross?|144|100;120;1000||A gross is a dozen dozens, or 12 times 12.\n\
gen40|gen|h|a|Which country has the only national flag that is not a rectangle or a square?|Nepal|Bhutan;Sri Lanka;Mongolia||Nepal's flag is two stacked red triangles with blue borders.\n\
gen41|gen|h|a|Gustave Eiffel designed the iron framework inside which famous statue?|Statue of Liberty|Christ the Redeemer;The Thinker;The Little Mermaid|Lady Liberty;Liberty|Eiffel's iron skeleton holds up the Statue of Liberty's thin copper skin.\n\
gen42|gen|h|a|Strictly speaking, the name Big Ben belongs to which part of London's famous clock tower?|The Great Bell|The four clock faces;The clock mechanism;The minute hand|bell;great bell;the bell|Big Ben is the nickname of the Great Bell. The tower is Elizabeth Tower.\n\
gen43|gen|h|a|How many years does a sesquicentennial celebrate?|150|125;175;250||Sesqui means one and a half, so it marks one and a half centuries.\n\
gen44|gen|h|a|The temple complex of Angkor Wat is in which country?|Cambodia|Thailand;Vietnam;Myanmar||Angkor Wat appears on the national flag of Cambodia.\n\
gen45|gen|h|a|Petra, the ancient city carved into rose-red cliffs, is in which country?|Jordan|Egypt;Lebanon;Syria||Petra lies in southern Jordan and was the capital of the Nabataeans.\n\
sci01|sci|e|a|What is the largest planet in our solar system?|Jupiter|Saturn;Neptune;Uranus||Jupiter has more than twice the mass of all the other planets combined.\n\
sci02|sci|e|a|Which planet is nicknamed the Red Planet?|Mars|Venus;Jupiter;Mercury||Rusty iron oxide in its dust gives Mars its reddish color.\n\
sci03|sci|e|a|Which gas do humans need to breathe in to stay alive?|Oxygen|Nitrogen;Helium;Carbon dioxide|O2|Our cells use oxygen to release energy from food.\n\
sci04|sci|e|a|What is the chemical formula for water?|H2O|CO2;HO2;H2O2||Each water molecule has two hydrogen atoms and one oxygen atom.\n\
sci05|sci|e|a|At what temperature in degrees Celsius does pure water freeze at sea level?|0|32;100;-10|zero;0 degrees|Water freezes at 0 degrees Celsius, which is 32 degrees Fahrenheit.\n\
sci06|sci|e|a|Which organ pumps blood around the human body?|Heart|Lungs;Liver;Kidneys|the heart|The heart is a muscle that pushes blood through the blood vessels.\n\
sci07|sci|e|a|What is the closest star to Earth?|The Sun|Proxima Centauri;Sirius;Polaris|Sun|The Sun is a star. The next closest one is Proxima Centauri.\n\
sci08|sci|e|a|Which planet is closest to the Sun?|Mercury|Venus;Mars;Jupiter||Mercury circles the Sun once every 88 days.\n\
sci10|sci|e|a|Which scientist came up with the theory of relativity?|Albert Einstein|Isaac Newton;Niels Bohr;Stephen Hawking|Einstein|Einstein's special relativity came in 1905 and general relativity in 1915.\n\
sci11|sci|e|a|Which scientist set out the three laws of motion?|Isaac Newton|Galileo Galilei;Albert Einstein;Nikola Tesla|Newton|Newton published his three laws of motion in 1687.\n\
sci13|sci|e|a|What is the name of the galaxy that our solar system is in?|Milky Way|Andromeda;Whirlpool;Large Magellanic Cloud|the Milky Way|The Sun is one of at least 100 billion stars in the Milky Way.\n\
sci14|sci|e|a|Which element comes first on the periodic table?|Hydrogen|Helium;Lithium;Beryllium|H|Hydrogen has atomic number 1, with one proton in each atom.\n\
sci15|sci|e|a|Who was the first person to walk on the Moon?|Neil Armstrong|Buzz Aldrin;Yuri Gagarin;Michael Collins|Armstrong|Armstrong stepped onto the Moon in July 1969 on the Apollo 11 mission.\n\
sci16|sci|e|a|Which two digits make up binary code?|0 and 1|1 and 2;0 and 9;1 and 10|1 and 0;zeros and ones;ones and zeros|Binary writes every number using only the digits 0 and 1.\n\
sci17|sci|e|t|Humans use only 10 percent of their brains.|False|True||Brain scans show activity in almost every part of the brain over a day.\n\
sci18|sci|e|a|What is the center of an atom called?|Nucleus|Electron;Molecule;Shell||The tiny nucleus holds the protons and neutrons, and electrons move around it.\n\
sci20|sci|m|a|In 2006, Pluto was reclassified as what kind of object?|Dwarf planet|Comet;Moon of Neptune;Gas giant||Astronomers made Pluto a dwarf planet because it has not cleared its orbit.\n\
sci21|sci|m|a|What is the largest organ of the human body?|Skin|Liver;Brain;Lungs|the skin|An adult's skin covers up to about 2 square meters.\n\
sci22|sci|m|a|What is the chemical symbol for gold?|Au|Ag;Gd;Go||Au comes from aurum, the Latin word for gold.\n\
sci24|sci|m|a|Which gas makes up most of the air in Earth's atmosphere?|Nitrogen|Oxygen;Carbon dioxide;Argon||Dry air is about 78 percent nitrogen and 21 percent oxygen.\n\
sci25|sci|m|c|About how fast does light travel in empty space?|300,000 km per second|3,000 km per second;30,000 km per second;3 million km per second||Light covers about 299,792 km every second in a vacuum.\n\
sci26|sci|m|a|Who discovered penicillin in 1928?|Alexander Fleming|Louis Pasteur;Marie Curie;Joseph Lister|Fleming|Fleming noticed that a mold on a lab dish was killing bacteria.\n\
sci27|sci|m|a|Which scientist won Nobel Prizes in both physics and chemistry?|Marie Curie|Albert Einstein;Niels Bohr;Rosalind Franklin|Curie|Curie won the physics prize in 1903 and the chemistry prize in 1911.\n\
sci28|sci|m|a|Which planet is tipped on its side, with a tilt of about 98 degrees?|Uranus|Neptune;Saturn;Mercury||Each pole of Uranus gets about 42 years of sunlight, then 42 years of dark.\n\
sci29|sci|m|a|What is the longest bone in the human body?|Femur|Tibia;Humerus;Fibula|thigh bone;thighbone|The femur is the thigh bone, running from the hip to the knee.\n\
sci30|sci|m|a|Which organ makes the hormone insulin?|Pancreas|Liver;Kidney;Gallbladder|the pancreas|Insulin from the pancreas helps control the sugar in your blood.\n\
sci31|sci|m|a|Who invented the World Wide Web in 1989?|Tim Berners-Lee|Bill Gates;Vint Cerf;Mark Zuckerberg|Berners-Lee|Berners-Lee proposed the Web while working at CERN in 1989.\n\
sci32|sci|m|a|Which scientist wrote On the Origin of Species in 1859?|Charles Darwin|Gregor Mendel;Galileo Galilei;Louis Pasteur|Darwin|Darwin's book explained evolution by natural selection.\n\
sci34|sci|m|a|Which part of a cell is nicknamed its powerhouse?|Mitochondria|Nucleus;Ribosome;Endoplasmic reticulum|mitochondrion|Mitochondria turn food into energy that the cell can use.\n\
sci35|sci|m|a|How many bits make up one byte?|8|4;16;10|eight|A byte is 8 bits, enough for 256 different values.\n\
sci36|sci|m|t|Diamonds and the graphite in pencils are both made of carbon.|True|False||Diamond and graphite are both pure carbon, with the atoms arranged differently.\n\
sci37|sci|h|a|What is the smallest bone in the human body?|Stapes|Incus;Malleus;Hyoid|stirrup|The stapes sits in the middle ear and is about 3 mm long.\n\
sci38|sci|m|a|Which blood type is the universal donor for red blood cells?|O negative|AB positive;A negative;B positive|O-;O neg|O negative red cells lack the A, B and Rh markers, so most people can take them.\n\
sci39|sci|h|a|Which mineral is the softest on the Mohs hardness scale, with a score of 1?|Talc|Gypsum;Quartz;Calcite||Talc is so soft that a fingernail can scratch it.\n\
sci40|sci|h|a|Which astronomer worked out the three laws of planetary motion?|Johannes Kepler|Galileo Galilei;Nicolaus Copernicus;Tycho Brahe|Kepler|Kepler showed that planets move in ellipses, not perfect circles.\n\
sci41|sci|h|a|Absolute zero is about how many degrees Celsius?|-273|-100;-459;-373|-273.15;minus 273|Absolute zero is 0 kelvin, which is -273.15 degrees Celsius.\n\
sci42|sci|h|a|What are the tiny air sacs in the lungs called?|Alveoli|Bronchi;Villi;Capillaries|alveolus|Oxygen passes into the blood through the thin walls of the alveoli.\n\
sci43|sci|h|a|Whose polio vaccine was announced as safe and effective in 1955?|Jonas Salk|Edward Jenner;Louis Pasteur;Robert Koch|Salk|The 1954 trial of Salk's vaccine involved more than a million US children.\n\
sci44|sci|h|a|Which chemist published a periodic table in 1869 that left gaps for elements not yet found?|Dmitri Mendeleev|Antoine Lavoisier;John Dalton;Robert Boyle|Mendeleev;Mendeleyev|Mendeleev predicted elements such as gallium before they were found.\n\
sci45|sci|m|a|What was the name of the first artificial satellite, launched in 1957?|Sputnik 1|Explorer 1;Vostok 1;Luna 1|Sputnik;Sputnik I|The Soviet Union launched Sputnik 1 in October 1957.\n\
his01|his|e|a|Who was the first President of the United States?|George Washington|Thomas Jefferson;Alexander Hamilton;John Adams|Washington|Washington served as the first US president from 1789 to 1797.\n\
his02|his|e|a|In which year did Christopher Columbus first reach the Americas?|1492|1488;1500;1519||His first voyage made landfall in the Bahamas in October 1492.\n\
his03|his|e|a|Which ancient people built the great pyramids at Giza?|Egyptians|Romans;Mesopotamians;Persians|Ancient Egyptians;Egypt|The Great Pyramid was built for the pharaoh Khufu about 4,500 years ago.\n\
his04|his|e|a|Which ocean liner sank in 1912 after hitting an iceberg on its first voyage?|Titanic|Lusitania;Britannic;Olympic|RMS Titanic;The Titanic|RMS Titanic sank in the North Atlantic on 15 April 1912.\n\
his06|his|e|a|In which year did World War II end?|1945|1944;1946;1939||Japan formally surrendered on 2 September 1945, ending the war.\n\
his07|his|e|a|In which year did World War I begin?|1914|1912;1916;1918||Austria-Hungary declared war on Serbia on 28 July 1914.\n\
his08|his|e|a|Which French military leader crowned himself Emperor of the French in 1804?|Napoleon|Louis XIV;Robespierre;Lafayette|Napoleon Bonaparte;Napoleon I;Bonaparte|Napoleon was crowned at Notre-Dame Cathedral in Paris in December 1804.\n\
his09|his|e|a|Who was the British Prime Minister for most of World War II?|Winston Churchill|Neville Chamberlain;Clement Attlee;Margaret Thatcher|Churchill|Churchill led Britain as Prime Minister from May 1940 to July 1945.\n\
his10|his|e|a|Which German city was split in two by a wall that fell in 1989?|Berlin|Munich;Hamburg;Frankfurt||The Berlin Wall divided the city from 1961 until it was opened in November 1989.\n\
his12|his|e|t|The United States Declaration of Independence was adopted in 1776.|True|False||The Continental Congress adopted it on 4 July 1776.\n\
his13|his|e|a|Who gave the famous \"I Have a Dream\" speech in 1963?|Martin Luther King Jr.|Malcolm X;Rosa Parks;John F. Kennedy|Martin Luther King;Martin Luther King Jr;MLK;MLK Jr;Dr King|King gave the speech at the March on Washington on 28 August 1963.\n\
his14|his|e|a|Which young pharaoh's nearly intact tomb did Howard Carter find in 1922?|Tutankhamun|Ramesses II;Cleopatra;Thutmose III|King Tut;Tutankhamen;Tutankhamon;Tut|Carter found the tomb in Egypt's Valley of the Kings in November 1922.\n\
his15|his|e|a|Which country gave the Statue of Liberty to the United States?|France|Britain;Spain;Italy||The statue was a gift from the people of France, dedicated in New York in 1886.\n\
his16|his|e|c|Which of these cities was buried by the eruption of Mount Vesuvius in AD 79?|Pompeii|Carthage;Troy;Alexandria||Ash from Vesuvius buried Pompeii and preserved much of the city.\n\
his17|his|e|a|Which brothers made the first powered airplane flights in 1903?|Wright brothers|Lumiere brothers;Montgolfier brothers;Grimm brothers|The Wright brothers;Wrights;Orville and Wilbur Wright|Orville Wright made the first flight near Kitty Hawk, North Carolina, in December 1903.\n\
his18|his|e|a|Who founded the Mongol Empire?|Genghis Khan|Kublai Khan;Attila the Hun;Tamerlane|Chinggis Khan;Temujin|Genghis Khan united the Mongol tribes and was proclaimed their ruler in 1206.\n\
his19|his|m|a|Who became the first emperor of Rome, in 27 BC?|Augustus|Julius Caesar;Nero;Caligula|Octavian;Caesar Augustus|Augustus was Julius Caesar's adopted heir and ruled Rome until AD 14.\n\
his20|his|m|a|Which English queen ruled when the Spanish Armada was defeated in 1588?|Elizabeth I|Mary I;Victoria;Catherine of Aragon|Elizabeth the First;Queen Elizabeth I;Elizabeth|The Spanish Armada was defeated in 1588 during the reign of Elizabeth I.\n\
his21|his|m|a|Who developed the movable-type printing press in Europe in the 1400s?|Johannes Gutenberg|William Caxton;Nicolaus Copernicus;Martin Luther|Gutenberg|Gutenberg's press in Mainz printed the famous Gutenberg Bible in the 1450s.\n\
his22|his|m|a|Leonidas, who fought at Thermopylae in 480 BC, was king of which Greek city-state?|Sparta|Athens;Corinth;Thebes|Lacedaemon;Spartans|Leonidas led a small Greek force, including 300 Spartans, at Thermopylae.\n\
his23|his|m|a|Which empire built the mountain city of Machu Picchu in Peru?|Inca|Aztec;Maya;Olmec|Incas;Inca Empire;Incan|Machu Picchu was built high in the Andes in the 1400s.\n\
his24|his|m|a|In which year did the French Revolution begin?|1789|1776;1799;1812||The Bastille in Paris was stormed on 14 July 1789.\n\
his25|his|m|a|Which charter did King John of England seal in 1215?|Magna Carta|Bill of Rights;Domesday Book;Act of Union|Magna Charta;Great Charter|King John sealed Magna Carta at Runnymede in June 1215 to limit royal power.\n\
his27|his|m|a|Which nurse was known as \"The Lady with the Lamp\"?|Florence Nightingale|Edith Cavell;Clara Barton;Elizabeth Garrett Anderson|Nightingale|She got the name from her night rounds among wounded soldiers in the Crimean War.\n\
his28|his|m|a|Which explorer led the first expedition to reach the South Pole?|Roald Amundsen|Robert Falcon Scott;Ernest Shackleton;Edmund Hillary|Amundsen|Amundsen's Norwegian team reached the South Pole on 14 December 1911.\n\
his30|his|m|a|In which country did the Industrial Revolution begin?|Great Britain|France;Germany;the Netherlands|Britain;England;United Kingdom;UK|It began in Britain in the 1700s with textile mills and steam power.\n\
his31|his|m|a|Which battle in 1066 made William the Conqueror king of England?|Hastings|Agincourt;Stamford Bridge;Bosworth|Battle of Hastings|William of Normandy defeated King Harold II at Hastings in October 1066.\n\
his32|his|m|t|The Hundred Years' War lasted exactly 100 years.|False|True||It ran from 1337 to 1453, which is 116 years.\n\
his33|his|m|t|Viking warriors wore helmets with horns in battle.|False|True||The horned look came from 1800s art and opera costumes, not from Viking finds.\n\
his34|his|m|a|Which Indian independence leader led the 1930 Salt March?|Mahatma Gandhi|Jawaharlal Nehru;Subhas Chandra Bose;Muhammad Ali Jinnah|Gandhi;Mohandas Gandhi;Mohandas Karamchand Gandhi|Gandhi marched to the sea to make salt, defying a British tax on salt.\n\
his35|his|m|a|Which ancient king was taught by the philosopher Aristotle as a teenager?|Alexander the Great|Philip II of Macedon;Darius the Great;Xerxes|Alexander;Alexander III of Macedon|Philip II of Macedon hired Aristotle to teach his son Alexander.\n\
his36|his|m|a|Which ancient script did the Rosetta Stone help Champollion decipher in 1822?|Hieroglyphs|Cuneiform;Linear B;Mayan glyphs|Egyptian hieroglyphs;Hieroglyphics;Egyptian hieroglyphics|The stone carries the same decree in hieroglyphs, Demotic and Greek.\n\
his37|his|h|a|Which Aztec capital city lies under modern Mexico City?|Tenochtitlan|Teotihuacan;Palenque;Chichen Itza|Tenochtitlán|The Aztecs built Tenochtitlan on an island in Lake Texcoco.\n\
his38|his|h|a|Who was the first emperor of a unified China?|Qin Shi Huang|Kublai Khan;Sun Yat-sen;Emperor Wu of Han|Qin Shihuang;Shi Huangdi;Ying Zheng|He unified China in 221 BC and was buried with the Terracotta Army.\n\
his40|his|h|a|Cyrus the Great founded which ancient empire?|Persian Empire|Assyrian Empire;Hittite Empire;Macedonian Empire|Achaemenid Empire;Persia;Achaemenid Persian Empire;Persian|Cyrus founded the Achaemenid Persian Empire in the 500s BC.\n\
his41|his|h|a|Which ancient people invented cuneiform, one of the first writing systems?|Sumerians|Egyptians;Phoenicians;Minoans|Sumer;Sumerian|The Sumerians of Mesopotamia pressed wedge-shaped marks into clay tablets.\n\
his42|his|h|t|Cleopatra lived closer in time to the Moon landing than to the building of the Great Pyramid.|True|False||She died in 30 BC, about 2,500 years after the Great Pyramid and 2,000 before Apollo 11.\n\
his43|his|h|a|Which explorer led the first voyage from Europe to India around Africa, in 1498?|Vasco da Gama|Bartolomeu Dias;Amerigo Vespucci;John Cabot|da Gama|Da Gama sailed around the Cape of Good Hope and reached Calicut in 1498.\n\
his44|his|h|a|Which Frankish king was crowned emperor by the pope on Christmas Day in 800?|Charlemagne|Clovis I;Otto I;Charles Martel|Charles the Great;Karl der Grosse|Pope Leo III crowned him in Rome on 25 December 800.\n\
his45|his|m|a|Which empire captured Constantinople in 1453?|Ottoman Empire|Mongol Empire;Holy Roman Empire;Russian Empire|Ottomans;Ottoman Turks;Ottoman|Sultan Mehmed II took the city in 1453, ending the Byzantine Empire.\n\
geo02|geo|e|a|What is the capital of Japan?|Tokyo|Kyoto;Osaka;Hiroshima||Tokyo, once called Edo, took over from Kyoto as Japan's capital in the 1860s.\n\
geo03|geo|e|a|What is the largest ocean on Earth?|Pacific Ocean|Atlantic Ocean;Indian Ocean;Arctic Ocean|Pacific;The Pacific|The Pacific covers about a third of Earth's surface.\n\
geo04|geo|e|a|Which is the largest continent by area?|Asia|Africa;North America;Europe||Asia covers about 30 percent of Earth's land area.\n\
geo05|geo|e|a|Which river flows north through Egypt into the Mediterranean Sea?|Nile|Congo;Niger;Tigris|River Nile;Nile River;The Nile|The Nile's waters made farming possible in Egypt's desert for thousands of years.\n\
geo06|geo|e|a|What is the capital of Italy?|Rome|Milan;Venice;Florence|Roma|Rome became the capital of a unified Italy in 1871.\n\
geo07|geo|e|a|On which continent is Kenya?|Africa|Asia;South America;Australia||Kenya lies on the equator in East Africa.\n\
geo09|geo|e|a|What is the highest mountain in the world above sea level?|Mount Everest|K2;Mount Kilimanjaro;Mont Blanc|Everest;Sagarmatha;Chomolungma|Everest stands in the Himalayas on the border of Nepal and China.\n\
geo10|geo|e|a|What is the largest hot desert in the world?|Sahara|Gobi;Kalahari;Arabian|Sahara Desert;The Sahara|The Sahara stretches across much of North Africa.\n\
geo11|geo|e|a|In which country is the Taj Mahal?|India|Pakistan;Iran;Bangladesh||The Taj Mahal in Agra was built by the emperor Shah Jahan in the 1600s.\n\
geo12|geo|e|a|What is the capital of Spain?|Madrid|Barcelona;Seville;Valencia||Madrid sits near the middle of the Iberian Peninsula.\n\
geo13|geo|e|a|Which river flows through London?|Thames|Seine;Severn;Shannon|River Thames;Thames River;The Thames|The Thames runs through London on its way to the North Sea.\n\
geo15|geo|e|a|Which imaginary line divides Earth into the Northern and Southern Hemispheres?|Equator|Prime Meridian;Tropic of Cancer;International Date Line|The Equator|The equator is the line of 0 degrees latitude.\n\
geo16|geo|e|a|Which famous waterfalls sit on the border between Canada and the United States?|Niagara Falls|Victoria Falls;Angel Falls;Iguazu Falls|Niagara|Niagara Falls is made up of three falls on the Niagara River.\n\
geo17|geo|e|t|The Amazon River flows into the Pacific Ocean.|False|True||The Amazon empties into the Atlantic Ocean on Brazil's north coast.\n\
geo18|geo|e|t|The city of Venice is built on a group of small islands in a lagoon.|True|False||Venice spreads over more than 100 small islands linked by bridges and canals.\n\
geo19|geo|m|a|What is the capital of Australia?|Canberra|Sydney;Melbourne;Perth||Canberra was built as the capital, a compromise between Sydney and Melbourne.\n\
geo20|geo|m|a|What is the capital of Canada?|Ottawa|Toronto;Vancouver;Montreal||Queen Victoria chose Ottawa as the capital in 1857.\n\
geo21|geo|m|a|What is the capital of Brazil?|Brasilia|Rio de Janeiro;Sao Paulo;Salvador|Brasília|Brasilia was built as a planned city and became the capital in 1960.\n\
geo22|geo|m|a|What is the capital of Turkey?|Ankara|Istanbul;Izmir;Antalya||Ankara has been Turkey's capital since 1923.\n\
geo23|geo|m|a|Which mountain range runs down the west side of South America?|Andes|Alps;Rockies;Himalayas|Andes Mountains;The Andes|The Andes stretch from Venezuela south to Chile and Argentina.\n\
geo24|geo|m|a|Which strait separates Spain from Morocco?|Gibraltar|Bosporus;Dardanelles;Hormuz|Strait of Gibraltar|The Strait of Gibraltar links the Atlantic Ocean and the Mediterranean Sea.\n\
geo25|geo|m|a|Which is the largest island in the world?|Greenland|New Guinea;Borneo;Madagascar||Greenland is the biggest island, since Australia counts as a continent.\n\
geo26|geo|m|a|In which country is Mount Kilimanjaro?|Tanzania|Kenya;Uganda;South Africa||Kilimanjaro, in northeastern Tanzania, is the highest mountain in Africa.\n\
geo27|geo|m|a|Which river flows through Paris?|Seine|Loire;Rhone;Garonne|River Seine;The Seine|The Seine flows through Paris and out to the English Channel.\n\
geo28|geo|m|a|What is the largest lake in Africa?|Lake Victoria|Lake Tanganyika;Lake Malawi;Lake Chad|Victoria|Lake Victoria is shared by Uganda, Kenya and Tanzania.\n\
geo29|geo|m|a|Which mountain range forms much of the border between France and Spain?|Pyrenees|Alps;Apennines;Carpathians|Pyrénées;The Pyrenees|The small country of Andorra sits high in the Pyrenees.\n\
geo30|geo|m|a|What is the capital of Thailand?|Bangkok|Phuket;Chiang Mai;Pattaya|Krung Thep|Bangkok has been Thailand's capital since 1782.\n\
geo31|geo|m|a|What is the capital of Norway?|Oslo|Bergen;Stockholm;Copenhagen||Oslo sits at the head of the Oslofjord in southern Norway.\n\
geo32|geo|m|a|What is the capital of New Zealand?|Wellington|Auckland;Christchurch;Queenstown||Wellington replaced Auckland as New Zealand's capital in 1865.\n\
geo33|geo|m|a|Which ocean trench holds the deepest known point on Earth?|Mariana Trench|Puerto Rico Trench;Java Trench;Tonga Trench|Marianas Trench;Mariana|Its Challenger Deep, in the western Pacific, is nearly 11 km deep.\n\
geo35|geo|m|t|Antarctica counts as a desert, the largest on Earth.|True|False||Deserts are defined by very low rainfall, and Antarctica gets very little.\n\
geo36|geo|m|t|Madagascar lies off the west coast of Africa.|False|True||Madagascar lies in the Indian Ocean, off Africa's southeast coast.\n\
geo37|geo|h|a|Which river flows through the city of Baghdad?|Tigris|Euphrates;Nile;Indus|Tigris River|Baghdad was founded on the banks of the Tigris in the 700s.\n\
geo38|geo|h|a|Into which sea does the Danube River flow?|Black Sea|Baltic Sea;North Sea;Adriatic Sea||The Danube ends in a large delta on the coast of Romania and Ukraine.\n\
geo39|geo|h|a|In which African country is the historic city of Timbuktu?|Mali|Chad;Sudan;Senegal||Timbuktu, near the Niger River, was a famous center of trade and learning.\n\
geo40|geo|h|a|What is the capital of Mongolia?|Ulaanbaatar|Ashgabat;Bishkek;Tashkent|Ulan Bator;Ulaan Baatar;Ulan Baatar|Ulaanbaatar means \"red hero\" in Mongolian.\n\
geo41|geo|h|a|Which country is completely surrounded by South Africa?|Lesotho|Eswatini;Botswana;Namibia|Kingdom of Lesotho|Lesotho is a mountain kingdom lying entirely inside South Africa.\n\
geo43|geo|h|a|What is the capital of Morocco?|Rabat|Casablanca;Marrakesh;Fez||Rabat became Morocco's capital in 1912 and stayed so after independence.\n\
geo44|geo|h|a|What is the longest river in Europe?|Volga|Danube;Rhine;Dnieper|Volga River|The Volga flows through Russia into the Caspian Sea.\n\
geo45|geo|h|a|What is the capital of Nigeria?|Abuja|Lagos;Kano;Ibadan||Abuja replaced Lagos as Nigeria's capital in 1991.\n\
tv01|tv|e|a|Who directed the 1993 film Jurassic Park?|Steven Spielberg|James Cameron;Christopher Nolan;George Lucas|Spielberg|Spielberg directed Jurassic Park, based on the novel by Michael Crichton.\n\
tv02|tv|e|a|What is the name of the wizarding school in the Harry Potter films?|Hogwarts|Durmstrang;Beauxbatons;Ilvermorny|Hogwarts School|Harry studies at Hogwarts School of Witchcraft and Wizardry.\n\
tv04|tv|e|a|In The Lion King (1994), what is the name of Simba's father?|Mufasa|Scar;Rafiki;Timon||Mufasa rules the Pride Lands until his brother Scar betrays him.\n\
tv05|tv|e|a|In Friends, what is the name of the coffee shop where the group hangs out?|Central Perk|Monk's Cafe;The Peach Pit;Cafe Nervosa||The friends often meet on the orange couch at Central Perk in Manhattan.\n\
tv06|tv|e|a|Which cartoon family lives at 742 Evergreen Terrace?|The Simpsons|The Griffins;The Belchers;The Flintstones|Simpsons;Simpson;Simpson family|Homer, Marge, Bart, Lisa and Maggie live at 742 Evergreen Terrace, Springfield.\n\
tv07|tv|e|a|Which planet is Superman originally from?|Krypton|Thanagar;Apokolips;Oa||Baby Kal-El was sent to Earth just before Krypton exploded.\n\
tv08|tv|e|a|What kind of creature is Shrek?|Ogre|Troll;Goblin;Giant||Shrek is a grumpy green ogre who lives alone in a swamp.\n\
tv09|tv|e|a|In Finding Nemo, what kind of fish is Nemo?|Clownfish|Blue tang;Pufferfish;Angelfish|clown fish;anemonefish|Nemo and his dad Marlin are clownfish, and Dory is a blue tang.\n\
tv10|tv|e|a|Which actor played Captain Jack Sparrow in Pirates of the Caribbean?|Johnny Depp|Orlando Bloom;Geoffrey Rush;Brad Pitt|Depp|Depp first played Jack Sparrow in The Curse of the Black Pearl (2003).\n\
tv11|tv|e|a|Which Marvel superhero is Tony Stark?|Iron Man|Captain America;Doctor Strange;Ant-Man|Ironman|Robert Downey Jr. first played Tony Stark in Iron Man (2008).\n\
tv12|tv|e|a|In SpongeBob SquarePants, which restaurant employs SpongeBob as its fry cook?|The Krusty Krab|The Salty Spitoon;Weenie Hut Jr's;Shady Shoals|Krusty Krab|SpongeBob flips Krabby Patties at the Krusty Krab, owned by Mr. Krabs.\n\
tv13|tv|e|a|Which actor played the title role in Forrest Gump (1994)?|Tom Hanks|Kevin Costner;Robin Williams;Jim Carrey|Hanks|Tom Hanks won the Best Actor Oscar for playing Forrest Gump.\n\
tv14|tv|e|a|In The Wizard of Oz (1939), what is the name of Dorothy's dog?|Toto|Spot;Buster;Rex||Dorothy and Toto are swept from Kansas to Oz by a tornado.\n\
tv15|tv|e|a|In Pixar's Up, what lifts Carl's house into the sky?|Balloons|Kites;Rockets;A tornado||Carl ties thousands of balloons to his house to fly to South America.\n\
tv16|tv|e|a|Which sitcom follows physicists Sheldon Cooper and Leonard Hofstadter?|The Big Bang Theory|How I Met Your Mother;Modern Family;Brooklyn Nine-Nine|Big Bang Theory|The Big Bang Theory ran for 12 seasons, from 2007 to 2019.\n\
tv18|tv|e|a|What is the name of the fictional African nation ruled by Black Panther in the Marvel films?|Wakanda|Zamunda;Genovia;Sokovia||T'Challa, the Black Panther, is the king and protector of Wakanda.\n\
tv19|tv|m|a|Who directed Pulp Fiction (1994)?|Quentin Tarantino|Martin Scorsese;Francis Ford Coppola;David Fincher|Tarantino|Pulp Fiction won the Palme d'Or at the Cannes Film Festival in 1994.\n\
tv20|tv|m|a|Which actor played the Joker in The Dark Knight (2008)?|Heath Ledger|Jared Leto;Joaquin Phoenix;Jack Nicholson|Ledger|Ledger won the Oscar for Best Supporting Actor for the role.\n\
tv21|tv|m|a|In which decade did the original Star Wars film come out?|1970s|1960s;1980s;1990s|70s;1970's;seventies;the 70s;the seventies|Star Wars, later titled A New Hope, opened in May 1977.\n\
tv22|tv|m|a|Which hobbit does Elijah Wood play in The Lord of the Rings films?|Frodo Baggins|Samwise Gamgee;Bilbo Baggins;Peregrin Took|Frodo|Frodo carries the One Ring to Mount Doom to destroy it.\n\
tv23|tv|m|a|In the US version of The Office, which company do Michael, Jim and Pam work for?|Dunder Mifflin|Wernham Hogg;Vance Refrigeration;Initech|Dunder Mifflin Paper Company|The show follows the Scranton branch of the paper company Dunder Mifflin.\n\
tv25|tv|m|a|In Back to the Future, which car does Doc Brown turn into a time machine?|DeLorean|Mustang;Thunderbird;Corvette|DeLorean DMC-12;DMC-12;Delorean|Doc Brown builds his time machine from a stainless steel DeLorean DMC-12.\n\
tv26|tv|m|a|Who played Vito Corleone in The Godfather (1972)?|Marlon Brando|Al Pacino;James Caan;Robert Duvall|Brando|Brando won the Best Actor Oscar for playing Vito Corleone.\n\
tv27|tv|m|a|What is the name of Captain Kirk's starship in Star Trek?|USS Enterprise|USS Voyager;Millennium Falcon;Serenity|Enterprise;The Enterprise;Starship Enterprise|Kirk commands the USS Enterprise, registry number NCC-1701.\n\
tv28|tv|m|a|In which country is The Sound of Music (1965) set?|Austria|Norway;Netherlands;Denmark||The von Trapp family lives in Salzburg, Austria.\n\
tv30|tv|m|a|Who created the Muppets, including Kermit the Frog?|Jim Henson|Frank Oz;Walt Disney;Fred Rogers|Henson|Henson made the first Kermit in 1955 from an old coat and ping-pong balls.\n\
tv31|tv|m|a|What is the name of the moon where Avatar (2009) takes place?|Pandora|Endor;Arrakis;Coruscant||The Na'vi live on Pandora, a moon of the gas giant Polyphemus.\n\
tv32|tv|m|a|Which 2019 South Korean film was the first non-English-language winner of the Oscar for Best Picture?|Parasite|Roma;Minari;Train to Busan||Bong Joon Ho's Parasite won four Oscars, including Best Picture.\n\
tv33|tv|m|a|Which film was the first feature-length film made entirely with computer animation?|Toy Story|A Bug's Life;Antz;Shrek||Pixar's Toy Story came out in 1995.\n\
tv34|tv|m|a|Which silent film star created the character the Little Tramp?|Charlie Chaplin|Buster Keaton;Douglas Fairbanks;Harold Lloyd|Chaplin;Charles Chaplin|Chaplin first played the Tramp, with bowler hat and cane, in 1914.\n\
tv35|tv|m|t|Darth Vader's exact line in The Empire Strikes Back is \"Luke, I am your father\".|False|True||The real line is \"No, I am your father.\"\n\
tv36|tv|m|t|Sean Connery played James Bond in the first Bond film, Dr. No (1962).|True|False||Dr. No, released in 1962, starred Sean Connery as agent 007.\n\
tv37|tv|h|a|Which Humphrey Bogart film contains the line \"Here's looking at you, kid\"?|Casablanca|The Maltese Falcon;The African Queen;The Big Sleep||Bogart's character Rick says the line to Ilsa, played by Ingrid Bergman.\n\
tv38|tv|h|a|In Citizen Kane (1941), what is the first word spoken in the film?|Rosebud|Xanadu;Charlie;Marigold||Kane whispers \"Rosebud\" at the start, and the film hunts for its meaning.\n\
tv40|tv|h|a|In Seinfeld, what is Kramer's first name?|Cosmo|Kevin;Calvin;Carl|Kosmo|Jerry's neighbor Cosmo Kramer was played by Michael Richards.\n\
tv41|tv|h|a|In Scooby-Doo, what is Shaggy's real first name?|Norville|Norman;Neville;Nathaniel||Shaggy's full name is Norville Rogers.\n\
tv42|tv|h|a|In E.T. the Extra-Terrestrial (1982), which candy does Elliott use to lure E.T.?|Reese's Pieces|M&M's;Jelly beans;Chocolate raisins|Reeses Pieces;Reese's;Reeses|Sales of Reese's Pieces jumped after the film came out.\n\
tv43|tv|h|a|Which studio made the Wallace & Gromit films?|Aardman Animations|Laika;Cartoon Saloon;Walt Disney Animation|Aardman;Aardman Studios|Aardman, based in Bristol, England, also made Chicken Run (2000).\n\
tv44|tv|h|a|Who directed the 1954 Japanese film Seven Samurai?|Akira Kurosawa|Yasujiro Ozu;Kenji Mizoguchi;Hayao Miyazaki|Kurosawa|Seven Samurai later inspired the Western The Magnificent Seven (1960).\n\
tv45|tv|h|a|What is the name of the high school in Grease (1978)?|Rydell High|Bayside High;East High;Sunnydale High|Rydell;Rydell High School|Danny and Sandy spend their senior year at Rydell High.\n\
mus02|mus|e|a|Which singer is often called the King of Pop?|Michael Jackson|Prince;Elvis Presley;Justin Timberlake|Jackson;MJ|Michael Jackson released his album Thriller in 1982.\n\
mus03|mus|e|a|Which singer lived at Graceland, a mansion in Memphis, Tennessee?|Elvis Presley|Johnny Cash;Buddy Holly;Jerry Lee Lewis|Elvis;Presley|Elvis Presley bought Graceland in 1957.\n\
mus04|mus|e|a|How many strings does a standard guitar have?|6|4;5;8|six|Standard tuning from low to high is E, A, D, G, B, E.\n\
mus06|mus|e|a|Which family of instruments does the trumpet belong to?|Brass|Woodwind;Percussion;Strings|brass family|Trumpet players make sound by buzzing their lips into a mouthpiece.\n\
mus07|mus|e|a|Which singer released the album 1989 in 2014?|Taylor Swift|Katy Perry;Ariana Grande;Selena Gomez|Swift|The album 1989 is named after the year Taylor Swift was born.\n\
mus08|mus|e|a|Which band released Bohemian Rhapsody in 1975?|Queen|Led Zeppelin;The Who;Pink Floyd||Freddie Mercury wrote Bohemian Rhapsody for Queen's album A Night at the Opera.\n\
mus09|mus|e|a|Which K-pop group's members are RM, Jin, Suga, J-Hope, Jimin, V and Jungkook?|BTS|EXO;Seventeen;Stray Kids|Bangtan Boys;Bangtan Sonyeondan|BTS debuted in South Korea in 2013.\n\
mus10|mus|e|a|Which K-pop girl group's members are Jisoo, Jennie, Rosé and Lisa?|BLACKPINK|Twice;Red Velvet;Aespa|Black Pink|BLACKPINK debuted under YG Entertainment in 2016.\n\
mus11|mus|e|a|Which rapper's real name is Marshall Mathers?|Eminem|Drake;Jay-Z;Kanye West|Slim Shady|Eminem also performs as his alter ego, Slim Shady.\n\
mus12|mus|e|a|Bob Marley made which Jamaican music genre famous around the world?|Reggae|Calypso;Salsa;Samba||Bob Marley and the Wailers spread reggae worldwide in the 1970s.\n\
mus13|mus|e|a|Which country did the pop group ABBA come from?|Sweden|Norway;Denmark;Finland||ABBA won the Eurovision Song Contest in 1974 with Waterloo.\n\
mus14|mus|e|a|Which singer released the albums 19, 21, 25 and 30?|Adele|Amy Winehouse;Duffy;Sam Smith||Adele named each of these albums after her age at the time.\n\
mus15|mus|e|a|Which singer had a hit in 2019 with the song Bad Guy?|Billie Eilish|Olivia Rodrigo;Lorde;Dua Lipa|Eilish|Bad Guy is on her debut album, made with her brother Finneas.\n\
mus16|mus|e|a|Which hit musical by Lin-Manuel Miranda is about a US founding father?|Hamilton|In the Heights;Rent;Dear Evan Hansen|Hamilton: An American Musical|Hamilton opened on Broadway in 2015.\n\
mus18|mus|e|a|Harry Styles first became famous in which boy band?|One Direction|The Wanted;Take That;5 Seconds of Summer|1D|One Direction was formed on the TV show The X Factor in 2010.\n\
mus19|mus|e|a|Which singer released the album Lemonade in 2016?|Beyoncé|Rihanna;Alicia Keys;Lizzo|Beyonce|Lemonade came with a full-length film made to go with the music.\n\
mus20|mus|e|c|What does it mean to sing a cappella?|Without instruments|With a full orchestra;In a foreign language;Very slowly||A cappella is Italian for \"in the manner of the chapel\".\n\
mus21|mus|m|a|Which bowed string instrument plays the highest notes in an orchestra?|Violin|Viola;Cello;Double bass|violins|The violin is the smallest member of the orchestra's string family.\n\
mus22|mus|m|a|Which composer wrote The Four Seasons?|Antonio Vivaldi|Johann Sebastian Bach;George Frideric Handel;Joseph Haydn|Vivaldi|The Four Seasons is a set of four violin concertos published in 1725.\n\
mus23|mus|m|a|Which composer wrote the opera The Magic Flute?|Mozart|Verdi;Wagner;Puccini|Wolfgang Amadeus Mozart;W. A. Mozart|The Magic Flute premiered in Vienna in 1791.\n\
mus24|mus|m|a|How many lines does a standard music staff have?|Five|Four;Six;Seven|5|Notes sit on the staff's five lines or in the four spaces between them.\n\
mus26|mus|m|t|The saxophone is a brass instrument because it is made of brass.|False|True||The saxophone uses a reed, so it belongs to the woodwind family.\n\
mus27|mus|m|t|A standard modern piano has 88 keys.|True|False||A standard piano has 52 white keys and 36 black keys.\n\
mus28|mus|m|a|Which singer is often called the Queen of Soul?|Aretha Franklin|Diana Ross;Whitney Houston;Tina Turner|Aretha;Franklin|Aretha Franklin's hit Respect came out in 1967.\n\
mus29|mus|m|a|How many semitones are there in one octave?|12|7;8;10|twelve|The chromatic scale has 12 different notes before it repeats.\n\
mus30|mus|m|a|Which Italian music term means gradually getting louder?|Crescendo|Diminuendo;Staccato;Legato||A crescendo is often shown as a widening hairpin sign.\n\
mus31|mus|m|a|Which instrument does Yo-Yo Ma play?|Cello|Violin;Viola;Double bass|violoncello|Yo-Yo Ma is a cellist who was born in Paris in 1955.\n\
mus32|mus|m|a|Which band released the album The Dark Side of the Moon in 1973?|Pink Floyd|Led Zeppelin;The Doors;Deep Purple|Floyd|The album's famous cover shows a beam of light passing through a prism.\n\
mus33|mus|m|a|Which band released the 1991 album Nevermind?|Nirvana|Pearl Jam;Soundgarden;Foo Fighters||Nevermind includes the hit Smells Like Teen Spirit.\n\
mus34|mus|m|a|Hip hop began in the 1970s in which New York City borough?|The Bronx|Brooklyn;Queens;Manhattan|Bronx|A 1973 party thrown by DJ Kool Herc in the Bronx is often called hip hop's birth.\n\
mus35|mus|m|a|Which composer wrote the music for the ballet The Nutcracker?|Tchaikovsky|Stravinsky;Prokofiev;Rachmaninoff|Pyotr Ilyich Tchaikovsky;Tchaikovski;Tschaikowsky|The Nutcracker premiered in St. Petersburg, Russia, in 1892.\n\
mus36|mus|m|a|Which musician starred in the 1984 film Purple Rain and recorded its album?|Prince|Stevie Wonder;Lionel Richie;George Michael||Purple Rain was both a hit album and a 1984 film starring Prince.\n\
mus37|mus|m|a|Which composer wrote the music for the original Star Wars (1977)?|John Williams|Hans Zimmer;Danny Elfman;Howard Shore|Williams|John Williams also wrote the music for Jaws, E.T. and Jurassic Park.\n\
mus38|mus|m|a|Which composer wrote the Moonlight Sonata?|Beethoven|Mozart;Mendelssohn;Schubert|Ludwig van Beethoven|Beethoven's Piano Sonata No. 14 got the nickname Moonlight after his death.\n\
mus39|mus|m|a|Which American city is often called the birthplace of jazz?|New Orleans|Nashville;Memphis;San Francisco||Louis Armstrong grew up in New Orleans, where jazz took shape around 1900.\n\
mus40|mus|h|a|Which composer wrote the six Brandenburg Concertos?|Johann Sebastian Bach|George Frideric Handel;Antonio Vivaldi;Georg Philipp Telemann|Bach;J. S. Bach;JS Bach|Bach presented the concertos to the Margrave of Brandenburg in 1721.\n\
mus42|mus|h|a|Which French composer wrote the opera Carmen?|Georges Bizet|Claude Debussy;Maurice Ravel;Hector Berlioz|Bizet|Carmen, set in Seville, Spain, premiered in Paris in 1875.\n\
mus43|mus|h|a|Which composer wrote The Blue Danube waltz?|Johann Strauss II|Franz Schubert;Franz Joseph Haydn;Franz Liszt|Strauss;Johann Strauss;Johann Strauss Jr.|The Blue Danube premiered in Vienna in 1867.\n\
mus44|mus|h|a|Robert Moog is famous for pioneering which electronic instrument?|Synthesizer|Drum machine;Electric guitar;Turntable|synth;synthesiser;Moog synthesizer|The Moog synthesizer shaped pop and electronic music in the 1960s and 1970s.\n\
mus45|mus|h|a|Which singer-songwriter won the Nobel Prize in Literature in 2016?|Bob Dylan|Leonard Cohen;Paul Simon;Bruce Springsteen|Dylan|Dylan was honored for new poetic expressions in the American song tradition.\n\
vg02|vg|e|a|In The Legend of Zelda games, what is the name of the hero who usually wears a green tunic?|Link|Zelda;Ganon;Navi||Zelda is the princess. The hero players control is Link.\n\
vg03|vg|e|a|Which company makes the PlayStation consoles?|Sony|Nintendo;Microsoft;Sega||The first PlayStation came out in Japan in December 1994.\n\
vg04|vg|e|a|Which Electric-type Pokémon is the mascot of the Pokémon series?|Pikachu|Raichu;Jigglypuff;Eevee||Pikachu is number 25 in the National Pokédex.\n\
vg05|vg|e|a|In Minecraft, which green mob sneaks up on players and explodes?|Creeper|Zombie;Enderman;Skeleton|Creepers|A Creeper hisses for a moment just before it explodes.\n\
vg06|vg|e|a|How many squares make up each falling piece in classic Tetris?|4|3;5;6|Four|Tetris pieces are tetrominoes, shapes made of four squares.\n\
vg07|vg|e|a|Which round yellow arcade hero eats dots while running from ghosts?|Pac-Man|Kirby;Dig Dug;Frogger|Pacman;Pac Man|Pac-Man first came out in Japanese arcades in 1980.\n\
vg08|vg|e|a|Which spiky-shelled king keeps kidnapping Princess Peach in the Mario games?|Bowser|Wario;Kamek;Ganondorf|King Koopa|Bowser is the king of the Koopas, the turtle-like foes in Mario games.\n\
vg09|vg|e|a|In Among Us, what are the players called who secretly try to sabotage the crew?|Impostors|Traitors;Spies;Double agents|Impostor;Imposter;Imposters|Impostors can hop into vents to move around the map unseen.\n\
vg10|vg|e|a|What is the name of the money players spend inside Roblox?|Robux|V-Bucks;Coins;Gems||Robux can be spent on avatar items and game passes.\n\
vg11|vg|e|a|Which pink Nintendo hero inhales enemies and copies their powers?|Kirby|Jigglypuff;Yoshi;Toad||Kirby first appeared in Kirby's Dream Land on the Game Boy in 1992.\n\
vg12|vg|e|a|Master Chief is the hero of which video game series?|Halo|Destiny;Gears of War;Call of Duty||Halo: Combat Evolved launched with the first Xbox in 2001.\n\
vg13|vg|e|a|Which Fire-type Pokémon can you pick as your first partner in Pokémon Red and Blue?|Charmander|Cyndaquil;Vulpix;Growlithe||Players choose Bulbasaur, Charmander or Squirtle from Professor Oak.\n\
vg14|vg|e|a|What is the name of Sonic's orange fox sidekick who can fly?|Tails|Knuckles;Shadow;Amy|Miles Prower|His real name is Miles Prower, a pun on miles per hour.\n\
vg16|vg|e|a|In Mario Kart, which item speeds ahead to hit the racer in first place?|Blue Shell|Banana;Green Shell;Bullet Bill|Spiny Shell;Spiny;Blue Spiny Shell|Its official name is the Spiny Shell, and it always goes after the leader.\n\
vg17|vg|e|a|In Angry Birds, which animals do the birds attack?|Pigs|Cats;Foxes;Snakes|Pig;Green pigs|The pigs stole the birds' eggs, so the birds fling themselves at them.\n\
vg18|vg|e|a|Which company makes Fortnite?|Epic Games|Activision;Riot Games;Valve|Epic|Fortnite's Battle Royale mode came out in September 2017.\n\
vg19|vg|e|t|Sonic the Hedgehog was created by Nintendo.|False|True||Sonic was created by Sega, Nintendo's big rival in the early 1990s.\n\
vg21|vg|m|a|In which fictional city is most of Grand Theft Auto V set?|Los Santos|Liberty City;Vice City;San Fierro||Los Santos is the GTA series' version of Los Angeles.\n\
vg22|vg|m|a|In Animal Crossing, which tanuki gives you a home loan to pay off?|Tom Nook|Isabelle;Blathers;K.K. Slider|Nook|Tom Nook is a tanuki, a Japanese raccoon dog.\n\
vg23|vg|m|a|Which Street Fighter hero wears a white gi and a red headband?|Ryu|Guile;Blanka;Zangief||Ryu was the hero of the very first Street Fighter in 1987.\n\
vg24|vg|m|a|What is the online nickname of Markus Persson, who created Minecraft?|Notch|Jeb;Dinnerbone;Herobrine||Persson released the first version of Minecraft in 2009.\n\
vg25|vg|m|a|Who is the main recurring villain of The Legend of Zelda series?|Ganondorf|Vaati;Ghirahim;Skull Kid|Ganon|Ganondorf often turns into a huge beast called Ganon.\n\
vg26|vg|m|a|Who is the spiky-haired hero of Final Fantasy VII?|Cloud Strife|Squall Leonhart;Tidus;Noctis|Cloud|Final Fantasy VII first came out on the PlayStation in 1997.\n\
vg27|vg|m|a|In Final Fantasy, what are the big yellow birds that players can ride called?|Chocobos|Moogles;Cactuars;Tonberries|Chocobo|Chocobos first appeared in Final Fantasy II in 1988.\n\
vg28|vg|m|a|What is the name of the AI that runs the test chambers in Portal?|GLaDOS|SHODAN;HAL 9000;EDI||GLaDOS promises the player cake as a reward for finishing the tests.\n\
vg30|vg|m|a|What is the name of Master Chief's AI partner in the Halo games?|Cortana|Jarvis;Nova;Andromeda||Microsoft later named its Windows voice assistant after Cortana.\n\
vg31|vg|m|a|Which Nintendo designer created both Mario and The Legend of Zelda?|Shigeru Miyamoto|Satoru Iwata;Hironobu Sakaguchi;Gunpei Yokoi|Miyamoto|Miyamoto made the first Legend of Zelda game in 1986.\n\
vg32|vg|m|a|In Pokémon, what does Magikarp evolve into?|Gyarados|Seaking;Milotic;Lapras||Magikarp evolves into Gyarados at level 20.\n\
vg33|vg|m|a|In Minecraft, which block is used to build a Nether portal frame?|Obsidian|Bedrock;Netherrack;Blackstone||Obsidian forms when flowing water touches a lava source block.\n\
vg34|vg|m|t|Mario first appeared in the arcade game Donkey Kong.|True|False||Donkey Kong came out in arcades in 1981, with Mario as the hero.\n\
vg35|vg|m|t|Master Chief's real first name is John.|True|False||He is Master Chief Petty Officer John-117.\n\
vg36|vg|m|t|In Among Us, the Impostors win by finishing all the tasks.|False|True||Impostors can only fake tasks. Finishing tasks is how Crewmates win.\n\
vg37|vg|m|a|What is the made-up language spoken in The Sims games?|Simlish|Simspeak;Simlingo;Plumbese||Real pop stars have recorded songs in Simlish for the games.\n\
vg38|vg|m|a|Which company made Pong, one of the first hit arcade games, in 1972?|Atari|Namco;Sega;Nintendo||Pong was designed by Allan Alcorn at Atari.\n\
vg39|vg|m|a|What is the name of the bounty hunter you play as in Metroid?|Samus Aran|Ridley;Fox McCloud;Captain Falcon|Samus|The 1986 Metroid revealed at its end that Samus is a woman.\n\
vg40|vg|h|a|In the original Super Mario Bros., which level holds the final castle?|8-4|9-4;8-3;7-4|World 8-4|World 8-4 is the last of the game's 32 levels.\n\
vg41|vg|h|a|What was the NES called in Japan?|Famicom|Super Famicom;Mega Drive;PC Engine|Family Computer|Famicom is short for Family Computer. Nintendo released it in 1983.\n\
vg42|vg|h|a|Which studio made the 1993 shooter Doom?|id Software|Valve;Epic MegaGames;Bungie|id|John Carmack and John Romero were two of Doom's lead creators.\n\
vg43|vg|m|a|Who created the Metal Gear series?|Hideo Kojima|Shinji Mikami;Hideki Kamiya;Yu Suzuki|Kojima|The first Metal Gear came out on the MSX2 computer in 1987.\n\
vg45|vg|h|a|Which small studio made Among Us?|Innersloth|Mojang;Supercell;Klei Entertainment|InnerSloth|Among Us came out in 2018 and became a huge hit in 2020.\n\
ani01|ani|e|a|Who is the main hero of the Dragon Ball series?|Goku|Vegeta;Krillin;Piccolo|Son Goku;Kakarot|Goku's Saiyan birth name is Kakarot.\n\
ani02|ani|e|a|In Naruto, what is the family name of Naruto, the hero ninja?|Uzumaki|Uchiha;Hatake;Haruno||Naruto Uzumaki dreams of becoming Hokage, the leader of his village.\n\
ani03|ani|e|a|Who is the captain of the Straw Hat Pirates in One Piece?|Luffy|Zoro;Sanji;Shanks|Monkey D. Luffy;Monkey D Luffy|As a boy, Luffy was entrusted with his straw hat by the pirate Shanks.\n\
ani05|ani|e|a|What is the name of the big, furry forest spirit in a famous 1988 Studio Ghibli film?|Totoro|Kodama;No-Face;Jiji||My Neighbor Totoro came out in Japan in 1988.\n\
ani06|ani|e|a|In Death Note, which student finds the notebook and starts using it?|Light Yagami|L;Near;Shuichi Aizawa|Light;Yagami;Raito;Raito Yagami;Kira|The notebook was dropped into the human world by the Shinigami Ryuk.\n\
ani08|ani|e|a|Who is the main character of Attack on Titan?|Eren Yeager|Armin Arlert;Reiner Braun;Jean Kirstein|Eren;Eren Jaeger|Eren grew up in the Shiganshina District with Mikasa and Armin.\n\
ani09|ani|e|a|In Demon Slayer, what is the name of Tanjiro's sister who is turned into a demon?|Nezuko|Kanao;Shinobu;Mitsuri|Nezuko Kamado|Nezuko is often shown with a bamboo muzzle in her mouth.\n\
ani10|ani|e|a|In My Hero Academia, what is Deku's real name?|Izuku Midoriya|Katsuki Bakugo;Shoto Todoroki;Tenya Iida|Izuku;Midoriya|Bakugo first called him Deku as an insult. Izuku later made it his hero name.\n\
ani11|ani|e|c|In Spy x Family, what secret power does Anya have?|She can read minds|She can turn invisible;She can stop time;She can move things with her mind||Anya was a lab test subject, and she hides her telepathy from Loid and Yor.\n\
ani12|ani|e|a|In Jujutsu Kaisen, whose cursed finger does Yuji Itadori swallow?|Sukuna|Gojo;Mahito;Jogo|Ryomen Sukuna|Swallowing the finger makes Yuji the vessel of the King of Curses.\n\
ani13|ani|e|a|Which Team Rocket Pokémon can talk like a human in the Pokémon anime?|Meowth|Ekans;Koffing;Wobbuffet||Meowth taught himself to speak human language to impress another Meowth.\n\
ani14|ani|e|a|What is the name of Goku's signature energy wave attack?|Kamehameha|Galick Gun;Masenko;Special Beam Cannon|Kamehameha Wave;Kamehame Ha|Goku learned the Kamehameha by copying Master Roshi.\n\
ani15|ani|e|a|In One Piece, which Straw Hat fights with three swords at once?|Zoro|Sanji;Usopp;Brook|Roronoa Zoro;Zolo|Zoro's three-sword style is called Santoryu.\n\
ani17|ani|e|a|In Death Note, what fruit does the Shinigami Ryuk love to eat?|Apples|Grapes;Oranges;Strawberries|Apple|Ryuk says apples from the human world are juicy.\n\
ani18|ani|e|a|In Haikyu!!, which sport do the characters play?|Volleyball|Basketball;Tennis;Baseball||Hinata dreams of greatness in volleyball even though he is short.\n\
ani19|ani|e|a|What is the name of the bald hero in One-Punch Man?|Saitama|Genos;King;Mumen Rider||Saitama can beat almost any enemy with a single punch.\n\
ani20|ani|e|t|In My Hero Academia, Deku is born with a powerful Quirk.|False|True||Deku is born Quirkless, which is rare in his world.\n\
ani21|ani|m|a|Which manga artist created Dragon Ball?|Akira Toriyama|Eiichiro Oda;Masashi Kishimoto;Tite Kubo|Toriyama|Toriyama also designed the characters of the Dragon Quest games.\n\
ani22|ani|m|a|In Naruto, what is the real name of the Nine-Tailed Fox sealed inside Naruto?|Kurama|Shukaku;Gyuki;Matatabi||The fox was sealed inside Naruto on the day he was born.\n\
ani23|ani|m|a|Which Attack on Titan soldier is known as humanity's strongest?|Levi|Erwin;Mikasa;Hange|Levi Ackerman;Captain Levi|Levi is a captain in the Survey Corps.\n\
ani24|ani|m|a|In My Hero Academia, what is the name of the Quirk All Might passes to Deku?|One For All|All For One;Explosion;Half-Cold Half-Hot||One For All grows stronger each time it passes to a new user.\n\
ani25|ani|m|a|In Fullmetal Alchemist, what is the name of Edward's younger brother whose soul is bound to armor?|Alphonse|Roy;Hohenheim;Scar|Al;Alphonse Elric|Alphonse lost his body when the brothers tried to bring their mother back.\n\
ani26|ani|m|a|Who is the main character of Cowboy Bebop?|Spike Spiegel|Vicious;Vash the Stampede;Kenshin Himura|Spike|Spike lives on the spaceship Bebop with his partner Jet Black.\n\
ani27|ani|m|a|In Neon Genesis Evangelion, which boy pilots Eva Unit-01?|Shinji Ikari|Toji Suzuhara;Kensuke Aida;Ryoji Kaji|Shinji|Shinji's father, Gendo Ikari, commands the agency NERV.\n\
ani28|ani|m|a|Who directed the 2016 anime film Your Name?|Makoto Shinkai|Mamoru Hosoda;Hayao Miyazaki;Satoshi Kon|Shinkai|Shinkai also directed Weathering with You and Suzume.\n\
ani29|ani|m|a|In Spy x Family, what is Loid Forger's spy code name?|Twilight|Nightfall;Phantom;Thorn Princess||Loid poses as a psychiatrist while working as a spy for WISE.\n\
ani30|ani|m|a|In Jujutsu Kaisen, which white-haired teacher covers his eyes with a blindfold?|Satoru Gojo|Kento Nanami;Suguru Geto;Masamichi Yaga|Gojo;Gojo Satoru|Gojo teaches first-years Yuji, Megumi and Nobara at Jujutsu High.\n\
ani31|ani|m|a|In Chainsaw Man, what is the name of Denji's dog-like Chainsaw Devil?|Pochita|Meowy;Kon;Kishibe||Pochita merges with Denji to save his life.\n\
ani32|ani|m|a|What is the real name of the heroine Sailor Moon?|Usagi Tsukino|Ami Mizuno;Rei Hino;Michiru Kaioh|Usagi;Serena;Serena Tsukino|In the first English dub, Usagi was renamed Serena.\n\
ani33|ani|m|a|Who directed the Studio Ghibli film Spirited Away?|Hayao Miyazaki|Isao Takahata;Mamoru Hosoda;Hiromasa Yonebayashi|Miyazaki|Spirited Away came out in Japan in 2001.\n\
ani34|ani|m|a|In Howl's Moving Castle, what is the name of the fire demon who powers the castle?|Calcifer|Jiji;Markl;Turnip Head||Calcifer made a deal with Howl, who gave him his heart.\n\
ani36|ani|m|t|In Naruto, Kakashi Hatake is the leader of Team 7.|True|False||Kakashi leads Team 7, made up of Naruto, Sasuke and Sakura.\n\
ani37|ani|m|t|In Demon Slayer, Tanjiro's family sells charcoal.|True|False||Tanjiro sold charcoal in town to help support his family.\n\
ani38|ani|m|t|In Attack on Titan, Mikasa is Eren's sister by birth.|False|True||Mikasa was raised by Eren's family after she lost her parents.\n\
ani39|ani|m|a|In Bleach, what kind of spirit warrior does Ichigo Kurosaki become?|Soul Reaper|Spirit Detective;Demon Slayer;Exorcist|Shinigami|Ichigo first gets his powers from the Soul Reaper Rukia Kuchiki.\n\
ani40|ani|h|a|Which manga artist created Sailor Moon?|Naoko Takeuchi|Rumiko Takahashi;CLAMP;Ai Yazawa|Takeuchi|Takeuchi's Sailor Moon manga ran in the girls' magazine Nakayoshi.\n\
ani41|ani|h|a|Who created the anime Neon Genesis Evangelion?|Hideaki Anno|Mamoru Oshii;Hayao Miyazaki;Shinichiro Watanabe|Anno|Anno directed the original 1995 series at Studio Gainax.\n\
ani42|ani|h|a|In JoJo's Bizarre Adventure Part 3, what is the name of Jotaro Kujo's Stand?|Star Platinum|The World;Silver Chariot;Hierophant Green||Star Platinum is famous for its rapid \"ORA ORA\" punches.\n\
ani43|ani|h|a|In Fullmetal Alchemist, what are Edward's metal prosthetic limbs called?|Automail|Steelwork;Ironlimb;Gearframe||Ed's mechanic friend Winry Rockbell builds and fixes his automail.\n\
ani45|ani|h|a|Which studio animated the Demon Slayer anime?|ufotable|MAPPA;Bones;Wit Studio||ufotable also animated the Fate/Zero anime series.\n\
spo01|spo|e|a|How many players does a soccer team have on the field at once?|11|9;10;12|Eleven|Each side fields ten outfield players and one goalkeeper.\n\
spo02|spo|e|a|How many players from one team are on a basketball court at a time?|5|4;6;7|Five|Each team plays with five players on the court.\n\
spo03|spo|e|a|In tennis, what word is used for a score of zero?|Love|Duck;Nil;Blank||A game's points are called love, 15, 30 and 40.\n\
spo04|spo|e|a|Which sport is played at the Wimbledon Championships?|Tennis|Golf;Cricket;Badminton|Lawn tennis|Wimbledon, first held in 1877, is the oldest tennis tournament.\n\
spo05|spo|e|a|How many rings are on the Olympic flag?|5|4;6;7|Five|The five rings stand for the union of the five continents.\n\
spo06|spo|e|a|Which sport is played with rackets and a shuttlecock?|Badminton|Tennis;Squash;Table tennis||A shuttlecock, also called a birdie, has feathers or a plastic skirt.\n\
spo07|spo|e|a|How many holes are played in a standard round of golf?|18|9;12;24|Eighteen|A standard round of golf covers 18 holes.\n\
spo08|spo|e|c|In which of these sports can a batter hit a home run?|Baseball|Cricket;Volleyball;Rugby||A home run lets the batter run around all the bases and score.\n\
spo09|spo|e|a|What color card does a soccer referee show to send a player off?|Red|Yellow;Blue;Green|Red card|A yellow card is a caution, and two yellows in one match also mean a red.\n\
spo10|spo|e|a|The Tour de France is a famous race in which sport?|Cycling|Running;Motor racing;Sailing|Bike racing;Road cycling;Bicycle racing|The Tour de France was first held in 1903.\n\
spo11|spo|e|a|Which sport is played on ice with sticks and a puck?|Ice hockey|Curling;Figure skating;Speed skating|Hockey|An ice hockey puck is a hard rubber disc about 7.6 cm (3 inches) across.\n\
spo12|spo|e|a|In a regular 5-on-5 basketball game, how many points is a shot from beyond the arc worth?|3|1;2;4|Three|Shots made from behind the three-point line score three points.\n\
spo13|spo|e|a|In ten-pin bowling, what is knocking down all ten pins with the first ball called?|Strike|Spare;Split;Gutter ball||Knocking all ten down using both balls of a frame is a spare instead.\n\
spo14|spo|e|a|How many players does each team have on the court in indoor volleyball?|6|5;7;8|Six|Indoor volleyball has six players a side, while beach volleyball has two.\n\
spo17|spo|e|a|Usain Bolt became famous in which sport?|Sprinting|Swimming;Speed skating;Boxing|Running;Athletics;Track;Track and field|Bolt won the Olympic 100 m in 2008, 2012 and 2016.\n\
spo18|spo|e|a|Which flag is waved when the winner crosses the finish line in motor racing?|Checkered flag|Green flag;Yellow flag;Red and yellow flag|Chequered flag;Checkered;Chequered|The checkered flag has a pattern of black and white squares.\n\
spo19|spo|m|a|How many points is a touchdown worth in American football?|6|3;7;5|Six|A touchdown scores 6 points, and the extra try can add 1 or 2 more.\n\
spo20|spo|m|a|To the nearest whole number, how many kilometres long is a marathon?|42|32;38;50|42.195;42.2|A marathon is 42.195 km, which is about 26.2 miles.\n\
spo21|spo|m|a|In which country did judo begin?|Japan|China;Korea;Thailand||Kano Jigoro founded judo in Tokyo in 1882.\n\
spo22|spo|m|a|Who invented basketball in 1891?|James Naismith|Walter Camp;Abner Doubleday;William Morgan|Naismith|Naismith made up the game in Springfield, Massachusetts, using peach baskets.\n\
spo23|spo|m|a|In cricket, what is the set of three stumps topped by two bails called?|Wicket|Crease;Boundary;Over|Stumps|The bowler tries to hit the wicket and knock the bails off.\n\
spo25|spo|m|a|In golf, what is a score of one under par on a hole called?|Birdie|Eagle;Bogey;Albatross||An eagle is two under par, and a bogey is one over par.\n\
spo27|spo|m|a|How many metres long is an Olympic swimming pool?|50|25;75;100|50 m;Fifty|Olympic swimming races are held in a 50 m long course pool.\n\
spo28|spo|m|a|Which country hosted the first FIFA World Cup in 1930?|Uruguay|Brazil;Italy;Argentina||Uruguay hosted the first World Cup and also won it.\n\
spo29|spo|m|a|In which sport do teams slide stones toward a target called the house?|Curling|Bowls;Bobsleigh;Shuffleboard||Curlers sweep the ice in front of the stone to help it travel farther.\n\
spo30|spo|m|a|Which Winter Olympic sport combines cross-country skiing and rifle shooting?|Biathlon|Triathlon;Decathlon;Pentathlon||Biathletes ski a course and stop at ranges to shoot at targets.\n\
spo31|spo|m|a|In baseball, how many balls does it take for a batter to walk to first base?|4|3;5;6|Four|Four pitches outside the strike zone, called balls, earn the batter a walk.\n\
spo32|spo|m|a|Which athlete won four gold medals at the 1936 Berlin Olympics?|Jesse Owens|Carl Lewis;Jim Thorpe;Emil Zatopek|Owens|Owens won the 100 m, 200 m, long jump and 4x100 m relay in Berlin.\n\
spo33|spo|m|t|Golf has been played on the Moon.|True|False||Astronaut Alan Shepard hit golf balls on the Moon during Apollo 14 in 1971.\n\
spo34|spo|m|t|In soccer, a goalkeeper may pick up the ball after a teammate deliberately kicks it back to them.|False|True||Since 1992, keepers may not handle a deliberate kick back from a teammate.\n\
spo35|spo|m|t|The first modern Olympic Games, in 1896, were held in Paris.|False|True||The 1896 Games were held in Athens, Greece.\n\
spo36|spo|m|t|The ancient Olympic Games were held at Olympia in Greece.|True|False||Olympia, a sanctuary of Zeus in the western Peloponnese, hosted the games.\n\
spo37|spo|h|a|Which gymnast scored the first perfect 10 in Olympic history, in 1976?|Nadia Comaneci|Olga Korbut;Simone Biles;Mary Lou Retton|Comaneci;Nadia Comăneci|Comaneci, aged 14, scored the perfect 10 on the uneven bars in Montreal.\n\
spo38|spo|h|a|In darts, what is the line a player must stand behind called?|Oche|Crease;Baseline;Hog line|Throw line;Toe line|The oche is 2.37 m from the face of the board in steel-tip darts.\n\
spo39|spo|h|a|In which year were the first Winter Olympic Games held?|1924|1908;1920;1936||The first Winter Games took place in Chamonix, France, in 1924.\n\
spo40|spo|h|a|In snooker, how many points is the black ball worth?|7|5;6;10|Seven|The colors score yellow 2, green 3, brown 4, blue 5, pink 6 and black 7.\n\
spo41|spo|h|a|How many players per team are in the water at once in water polo?|7|5;6;9|Seven|Each side has seven players in the pool, usually six field players and a goalkeeper.\n\
spo42|spo|h|c|Which of these is one of the three weapons used in Olympic fencing?|Sabre|Rapier;Katana;Cutlass|Saber|The three Olympic fencing weapons are the foil, the epee and the sabre.\n\
spo44|spo|h|a|In which athletics event did Dick Fosbury make his famous \"flop\" in 1968?|High jump|Pole vault;Long jump;Triple jump||Fosbury won Olympic gold in Mexico City by going over the bar backward.\n\
spo45|spo|h|a|In which year did women first compete at the modern Olympic Games?|1900|1896;1912;1928||Women first competed at the 1900 Paris Games, in sports such as tennis and golf.\n\
food01|food|e|a|Nigiri sushi, rice topped with fish, was first made in which country?|Japan|China;Korea;Thailand||Nigiri sushi took off as a fast food in Edo, the old name for Tokyo.\n\
food02|food|e|a|What is the main ingredient in guacamole?|Avocado|Cucumber;Green pea;Zucchini|avocados|Guacamole is a mashed avocado dip from Mexico.\n\
food03|food|e|a|Hummus is mainly made from which legume?|Chickpeas|Lentils;Fava beans;Black beans|chickpea;garbanzo beans;garbanzos;garbanzo|Hummus blends chickpeas with tahini, lemon juice and garlic.\n\
food04|food|e|c|Which fruit has its seeds on the outside?|Strawberry|Raspberry;Pomegranate;Blueberry|strawberries|Each tiny dot on a strawberry is a small fruit holding one seed.\n\
food05|food|e|a|Tofu is made from the milk of which bean?|Soybean|Kidney bean;Black bean;Coffee bean|soy;soya;soybeans;soya bean;soy bean|Tofu is made by curdling soy milk and pressing the curds into blocks.\n\
food06|food|e|c|What do the letters in a BLT sandwich stand for?|Bacon, lettuce and tomato|Beef, lettuce and tomato;Bacon, leek and turkey;Brisket, lettuce and tomato||A BLT is filled with bacon, lettuce and tomato.\n\
food08|food|e|a|Paella is a famous rice dish from which country?|Spain|Mexico;Italy;Portugal||Paella comes from the Valencia region on Spain's east coast.\n\
food09|food|e|a|Which fruit is dried to make raisins?|Grapes|Plums;Figs;Cherries|grape|Raisins are dried grapes, while dried plums are called prunes.\n\
food10|food|e|a|Which soft white cheese is used on a classic pizza Margherita?|Mozzarella|Cheddar;Feta;Monterey Jack||Pizza Margherita is a classic pizza from Naples, Italy.\n\
food11|food|e|a|Kimchi, spicy fermented vegetables, is a classic dish of which country?|Korea|Japan;China;Vietnam|South Korea;North Korea|Kimchi is fermented vegetables seasoned with chili, garlic and ginger.\n\
food12|food|e|a|What is the spicy green paste often served with sushi?|Wasabi|Miso;Matcha;Teriyaki||Real wasabi is grated from the stem of a plant in the cabbage family.\n\
food13|food|e|a|Which tiny living thing makes bread dough rise?|Yeast|Mold;Algae;Lichen|yeasts|Yeast feeds on sugar and gives off carbon dioxide gas, which puffs up the dough.\n\
food14|food|e|a|Chocolate is made from the beans of which tree?|Cacao|Coffee;Carob;Vanilla|cocoa;cacao tree;cocoa tree|Cacao beans are fermented, dried and roasted to make chocolate.\n\
food15|food|e|a|Which vegetable is often called a spud?|Potato|Carrot;Turnip;Onion|potatoes|Spud is an informal English word for a potato.\n\
food17|food|e|a|Oranges are famous for being rich in which vitamin?|Vitamin C|Vitamin A;Vitamin D;Vitamin K|C;Vit C|Sailors once ate citrus to prevent scurvy, caused by too little vitamin C.\n\
food18|food|e|t|Botanically, a tomato is a fruit.|True|False||Tomatoes grow from the flower and carry seeds, so botanists class them as fruit.\n\
food19|food|m|a|Which yellow spice gives many curries their golden color?|Turmeric|Cumin;Cinnamon;Paprika|tumeric|Turmeric comes from a plant in the ginger family.\n\
food20|food|m|a|Marzipan is a sweet paste made mainly from which ground nut?|Almonds|Walnuts;Hazelnuts;Cashews|almond|Marzipan is made from ground almonds mixed with sugar or honey.\n\
food21|food|m|a|Pho, a noodle soup often made with beef, comes from which country?|Vietnam|Thailand;China;Cambodia|Viet Nam|Pho comes from northern Vietnam, around Hanoi.\n\
food22|food|m|a|Which vegetable gives borscht its deep red color?|Beetroot|Carrot;Red pepper;Radish|beet;beets;beetroots|Borscht is a sour soup from Eastern Europe made with beetroot.\n\
food23|food|m|c|What does it mean when pasta is cooked al dente?|Firm to the bite|Very soft;Cooked in butter;Baked in the oven||Al dente is Italian for \"to the tooth\".\n\
food24|food|m|c|What does it mean to sauté food?|Fry it quickly in a little fat|Boil it gently in water;Cook it slowly in a covered pot in the oven;Steam it over boiling water||Sauté comes from the French verb sauter, to jump, as food is tossed in the pan.\n\
food27|food|m|a|Which drink is made from the leaves of the Camellia sinensis plant?|Tea|Coffee;Cocoa;Lemonade||Green, black and oolong teas all come from the same plant.\n\
food28|food|m|a|Which costly spice comes from the threads of a crocus flower?|Saffron|Turmeric;Paprika;Vanilla||Saffron threads are dried parts of the saffron crocus flower called stigmas.\n\
food29|food|m|a|Which spiky Southeast Asian fruit is famous for its very strong smell?|Durian|Jackfruit;Lychee;Rambutan||Durian is banned on Singapore's public trains because of its smell.\n\
food30|food|m|a|Besides yogurt, which vegetable is a main ingredient in Greek tzatziki?|Cucumber|Eggplant;Tomato;Spinach|cucumbers|Tzatziki mixes yogurt with cucumber, garlic and olive oil.\n\
food31|food|m|a|Feta cheese traditionally comes from which country?|Greece|Italy;Spain;France||In the EU, only cheese made in parts of Greece can be sold as feta.\n\
food33|food|m|a|Which US city is famous for deep-dish pizza?|Chicago|New York;Boston;Philadelphia||Chicago deep-dish pizza is baked in a tall pan with the sauce on top of the cheese.\n\
food34|food|m|a|What is the Mexican dish of corn dough steamed in a corn husk called?|Tamale|Enchilada;Quesadilla;Burrito|tamal;tamales|Tamales are wrapped in corn husks or banana leaves before steaming.\n\
food35|food|m|a|Which herb is the main ingredient in classic Genoese pesto?|Basil|Parsley;Mint;Coriander|sweet basil|Classic pesto blends basil, pine nuts, garlic, hard cheese and olive oil.\n\
food36|food|m|t|Peanuts grow on trees.|False|True||Peanut pods grow underground, on a low plant related to peas and beans.\n\
food37|food|h|a|Which pasta's name means little tongues in Italian?|Linguine|Fettuccine;Penne;Farfalle|linguini|Linguine comes from lingua, the Italian word for tongue.\n\
food38|food|h|a|A classic tarte Tatin is an upside-down tart made with which fruit?|Apples|Pears;Peaches;Cherries|apple|Tarte Tatin is named after the Tatin sisters, who ran a hotel in France.\n\
food39|food|h|a|Vanilla comes from the pods of which kind of flower?|Orchid|Magnolia;Tulip;Lotus|orchids;vanilla orchid|Most vanilla comes from Vanilla planifolia, a climbing orchid native to Mexico.\n\
food40|food|h|a|Which fruit was once sold as the Chinese gooseberry?|Kiwifruit|Lychee;Star fruit;Physalis|kiwi;kiwi fruit|New Zealand growers renamed it kiwifruit for export in the late 1950s.\n\
food41|food|h|a|Which sauce is made from butter, egg yolks and lemon juice?|Hollandaise|Béchamel;Velouté;Tartar sauce|hollandaise sauce|Hollandaise is the sauce poured over eggs Benedict.\n\
food42|food|h|a|Which type of pastry is used to make éclairs and profiteroles?|Choux pastry|Puff pastry;Filo pastry;Shortcrust pastry|choux;pate a choux;pâte à choux|Choux puffs up in the oven because its moisture turns to steam.\n\
food43|food|m|a|Which Japanese word names the savory fifth basic taste?|Umami|Mirin;Dashi;Shoyu||Chemist Kikunae Ikeda named umami in 1908.\n\
food44|food|h|c|What does it mean to julienne a vegetable?|Cut it into thin strips|Cut it into small even cubes;Grate it finely;Slice it into thin rings||Julienne strips are about the size of matchsticks.\n\
food45|food|m|a|In ceviche, raw fish is cured by soaking it in which kind of juice?|Citrus juice|Grape juice;Apple juice;Coconut water|lime juice;lemon juice;lime;citrus|The acid in lime or lemon juice firms the fish, much like heat does.\n\
nat01|nat|e|a|What is the fastest land animal?|Cheetah|Lion;Horse;Pronghorn||Cheetahs can reach about 100 km per hour, but only in short bursts.\n\
nat02|nat|e|a|What sweet food do bees make from the nectar of flowers?|Honey|Pollen;Syrup;Molasses||Bees store honey in wax combs to feed the hive.\n\
nat03|nat|e|a|How many legs does a spider have?|8|6;10;12|eight|All spiders have eight legs, while insects have six.\n\
nat04|nat|e|a|What is the largest animal living on Earth?|Blue whale|African elephant;Whale shark;Giant squid||A blue whale can grow to about 30 meters long.\n\
nat05|nat|e|a|What is a baby kangaroo called?|Joey|Cub;Kit;Calf||A newborn joey is tiny and grows inside its mother's pouch.\n\
nat06|nat|e|a|Which animal is the tallest in the world?|Giraffe|Elephant;Camel;Ostrich||Giraffes can grow over 5 meters tall, thanks largely to their long necks.\n\
nat07|nat|e|a|What is the only mammal that can truly fly?|Bat|Flying squirrel;Sugar glider;Colugo|bats|Bats flap their wings to fly, while flying squirrels can only glide.\n\
nat08|nat|e|a|What do giant pandas eat most of the time?|Bamboo|Eucalyptus;Fish;Berries||Bamboo makes up about 99 percent of a giant panda's diet.\n\
nat09|nat|e|a|What is a group of lions called?|Pride|Pack;Herd;Flock||A pride is usually a few related females, their cubs and a few males.\n\
nat10|nat|e|a|What is the name of the process plants use to make food from sunlight?|Photosynthesis|Pollination;Respiration;Germination||Plants use light to turn water and carbon dioxide into sugar and oxygen.\n\
nat12|nat|e|a|Which is the tallest and heaviest living bird?|Ostrich|Emu;Albatross;Condor||An ostrich can stand over 2.5 meters tall and weigh over 100 kg.\n\
nat13|nat|e|a|What kind of animal is a dolphin?|Mammal|Fish;Reptile;Amphibian|a mammal|Dolphins breathe air and feed their babies milk.\n\
nat15|nat|e|a|What is the long winter sleep of animals like hedgehogs called?|Hibernation|Migration;Metamorphosis;Camouflage||Hibernating animals slow their heartbeat and breathing to save energy.\n\
nat16|nat|e|a|What do you call a spinning column of air that reaches from a storm cloud down to the ground?|Tornado|Hurricane;Monsoon;Blizzard|twister|Tornadoes usually form under strong thunderstorms.\n\
nat17|nat|e|a|Which tree grows acorns?|Oak|Maple;Pine;Birch|oak tree|An acorn is the nut of an oak, with a seed for a new tree inside.\n\
nat18|nat|e|t|Penguins live in the wild around the North Pole.|False|True||Almost all wild penguins live in the Southern Hemisphere, far from the North Pole.\n\
nat19|nat|m|a|How many hearts does an octopus have?|3|1;2;8|three|Two hearts pump blood through the gills and one pumps it around the body.\n\
nat20|nat|m|a|A caterpillar turns into a butterfly inside what hard case?|Chrysalis|Larva;Nymph;Imago|pupa|Inside the chrysalis, the caterpillar's body is rebuilt into a butterfly.\n\
nat21|nat|m|a|Which is the largest species of wild cat?|Tiger|Lion;Jaguar;Leopard||Large male Siberian tigers can weigh well over 200 kg.\n\
nat24|nat|m|a|How many arms does a typical starfish have?|5|4;6;8|five|Most sea stars have five arms, though some kinds have many more.\n\
nat25|nat|m|a|Which bird is famous for being able to fly backward?|Hummingbird|Swallow;Woodpecker;Arctic tern||Hummingbirds can hover and fly backward by twisting their wings in a figure eight.\n\
nat26|nat|m|a|Which bird is the fastest animal on Earth when diving?|Peregrine falcon|Bald eagle;Barn owl;Wandering albatross|peregrine;falcon|In a steep dive, a peregrine falcon can go faster than 300 km per hour.\n\
nat27|nat|m|a|Which penguin species is the largest?|Emperor penguin|King penguin;Gentoo penguin;Macaroni penguin|emperor|Emperor penguins can weigh over 30 kg, more than any other penguin.\n\
nat28|nat|m|a|What is a baby swan called?|Cygnet|Gosling;Duckling;Eaglet||Mute swan cygnets are gray-brown before they grow white feathers.\n\
nat29|nat|m|a|Which tall, towering cloud type brings thunderstorms?|Cumulonimbus|Cirrus;Stratus;Cirrocumulus||Cumulonimbus clouds can tower more than 10 km into the sky.\n\
nat30|nat|m|a|What is the calm center of a hurricane called?|The eye|The heart;The funnel;The crown|eye|The eye is calm and often clear, ringed by the storm's strongest winds.\n\
nat31|nat|m|a|What is the largest coral reef system on Earth?|Great Barrier Reef|Belize Barrier Reef;Red Sea Coral Reef;Florida Reef|the Great Barrier Reef|The Great Barrier Reef stretches over 2,000 km along Australia's northeast coast.\n\
nat32|nat|m|a|What are animals with a backbone called?|Vertebrates|Arthropods;Mollusks;Invertebrates|vertebrate|Fish, amphibians, reptiles, birds and mammals are all vertebrates.\n\
nat33|nat|m|a|Which egg-laying mammal has a bill like a duck's?|Platypus|Echidna;Sea otter;Capybara|duck-billed platypus|The platypus lives in Australia and is one of the few mammals that lay eggs.\n\
nat34|nat|m|c|Which of these animals is a marsupial?|Koala|Panda;Sloth;Lemur||Koalas carry their young in a pouch, just like kangaroos.\n\
nat35|nat|m|a|Which part of a flower makes pollen?|Stamen|Pistil;Petal;Sepal|anther;stamens;anthers|Pollen forms in the anther, at the tip of the stamen.\n\
nat36|nat|m|t|A bolt of lightning is hotter than the surface of the Sun.|True|False||Lightning heats air to about 27,000 degrees C, around five times the Sun's surface.\n\
nat37|nat|h|a|How many eyes does a honeybee have?|5|2;4;8|five|Bees have two big compound eyes and three small simple eyes on top.\n\
nat39|nat|h|a|What is a baby echidna called?|Puggle|Kit;Cub;Pup||A puggle hatches from an egg and grows inside its mother's pouch.\n\
nat40|nat|h|a|Which animal has the densest fur in the world?|Sea otter|Polar bear;Beaver;Arctic fox|otter|Sea otters can have up to about a million hairs per square inch.\n\
nat41|nat|h|a|A narwhal's long spiral tusk is actually which body part?|Tooth|Horn;Bone;Antler|a tooth|The tusk is a long tooth that grows out through the narwhal's upper lip.\n\
nat42|nat|h|a|Which plant has the largest single flower in the world?|Rafflesia|Sunflower;Lotus;Giant water lily|Rafflesia arnoldii;corpse lily|Rafflesia flowers can be about 1 meter wide and smell bad to attract flies.\n\
nat43|nat|h|a|Tardigrades, tiny animals that can survive extreme conditions, are nicknamed what?|Water bears|Sea monkeys;Sand fleas;Mud puppies|water bear;moss piglets;moss piglet|Under a microscope, tardigrades look like chubby bears with eight legs.\n\
nat44|nat|h|a|The axolotl is a type of which animal?|Salamander|Lizard;Frog;Freshwater eel|amphibian|Axolotls are salamanders from Mexico that keep their gills as adults.\n\
nat45|nat|m|a|How many compartments does a cow's stomach have?|4|2;3;6|four|A cow's stomach has four parts, including the rumen where food ferments.\n\
word01|word|e|a|What is the opposite of \"maximum\"?|Minimum|Medium;Average;Optimum||Maximum is the most possible, and minimum is the least possible.\n\
word02|word|e|a|What is the plural of \"child\"?|Children|Childs;Childes;Childrens||Child is irregular. One child, two children.\n\
word04|word|e|a|What do you call a word that means the same as another word, like \"big\" and \"large\"?|Synonym|Antonym;Homonym;Acronym|Synonyms|A word with the opposite meaning is called an antonym.\n\
word05|word|e|a|What part of speech names a person, place or thing?|Noun|Verb;Adjective;Adverb|Nouns|Dog, city and table are all nouns.\n\
word06|word|e|a|What part of speech is \"quickly\" in \"She ran quickly\"?|Adverb|Adjective;Noun;Verb|Adverbs|Adverbs describe verbs, and many of them end in -ly.\n\
word07|word|e|c|If a task is \"a piece of cake\", what is it?|Very easy|Very tasty;Very messy;Very expensive||The idiom means something is simple to do.\n\
word08|word|e|c|If it is \"raining cats and dogs\", how is it raining?|Very heavily|Very lightly;Only at night;On and off||The idiom just means the rain is pouring down.\n\
word09|word|e|c|What does \"enormous\" mean?|Very large|Very ancient;Very noisy;Very rare||Huge, giant and gigantic are synonyms of enormous.\n\
word11|word|e|a|What does the prefix \"bi-\" mean, as in \"bicycle\"?|Two|One;Three;Many|2|A bicycle has two wheels, and a biped walks on two legs.\n\
word12|word|e|a|What are the letters A, E, I, O and U called?|Vowels|Consonants;Syllables;Digraphs|Vowel|Letters that are not vowels, like B and T, are consonants.\n\
word13|word|e|a|What is the past tense of \"go\"?|Went|Goed;Wented;Goes||Go is an irregular verb, so its past tense is not \"goed\".\n\
word14|word|e|a|Which letter is silent in the word \"lamb\"?|B|L;A;M||Lamb is said like \"lam\". Comb and thumb have a silent b too.\n\
word15|word|e|c|What does it mean to \"spill the beans\"?|To tell a secret|To make a mess;To waste money;To cook a meal badly||Spilling the beans means letting out something meant to stay hidden.\n\
word16|word|e|t|\"Their\", \"there\" and \"they're\" all mean the same thing.|False|True||Their shows ownership, there is a place, and they're means \"they are\".\n\
word17|word|e|t|The word \"queue\" sounds the same as the letter Q.|True|False||Queue is said \"kyoo\", just like the letter Q.\n\
word18|word|e|t|A decade is a period of 100 years.|False|True||A decade is 10 years. A period of 100 years is a century.\n\
word19|word|m|c|Which of these words is spelled correctly?|Necessary|Neccessary;Necesary;Neccesary||Necessary has one c and two s's.\n\
word20|word|m|a|How do you spell the number 40 in words?|Forty|Fourty;Fortie;Fourtey||Four has a u, but forty drops it.\n\
word21|word|m|c|What does \"nocturnal\" mean?|Active at night|Active in winter;Living underground;Eating only plants||Owls and bats are nocturnal. Animals active by day are diurnal.\n\
word23|word|m|a|What do you call a word made from the first letters of other words, like NASA?|Acronym|Synonym;Anagram;Homonym|Acronyms|NASA stands for National Aeronautics and Space Administration.\n\
word24|word|m|a|What do you call a word that reads the same forward and backward, like \"level\"?|Palindrome|Anagram;Homophone;Spoonerism|Palindromes|Racecar, noon and kayak are palindromes too.\n\
word26|word|m|a|What is the plural of \"crisis\"?|Crises|Crisises;Crisi;Crisae||Words ending in -is often change to -es, like thesis to theses.\n\
word27|word|m|c|What does \"ubiquitous\" mean?|Found everywhere|Very rare;Hard to understand;Extremely old||Something ubiquitous seems to turn up wherever you look.\n\
word29|word|m|a|What figure of speech compares two things using \"like\" or \"as\"?|Simile|Metaphor;Idiom;Pun|Similes|\"As brave as a lion\" is a simile. A metaphor skips the like or as.\n\
word30|word|m|a|What is the symbol & called?|Ampersand|Asterisk;Octothorpe;Tilde||The & began as a joined-up way of writing et, Latin for \"and\".\n\
word31|word|m|a|The word \"kindergarten\" comes from which language?|German|Dutch;French;Swedish||In German, kindergarten means \"children's garden\".\n\
word32|word|m|a|The word \"tsunami\" comes from which language?|Japanese|Chinese;Korean;Hawaiian||In Japanese, tsunami means \"harbor wave\".\n\
word33|word|m|a|What does the root \"tele\" mean in words like telephone and telescope?|Far|Sound;Near;Light|Far away;Distant|Tele comes from the Greek for far, so a telescope sees far away.\n\
word34|word|m|a|In the NATO phonetic alphabet, which word stands for the letter B?|Bravo|Baker;Beta;Boston||The NATO alphabet begins Alfa, Bravo, Charlie, Delta.\n\
word35|word|m|t|The word \"alphabet\" comes from alpha and beta, the first two Greek letters.|True|False||Alpha and beta are the first two letters of the Greek alphabet.\n\
word36|word|m|c|What does \"once in a blue moon\" mean?|Very rarely|Every month;Only at night;Never at all||The idiom describes something that almost never happens.\n\
word37|word|h|c|What does \"ephemeral\" mean?|Lasting a very short time|Lasting forever;Very heavy and solid;Shining with a bright light||It comes from a Greek word meaning \"lasting only a day\".\n\
word38|word|h|a|What is the small dot over a lowercase i or j called?|Tittle|Tilde;Cedilla;Speck||A tilde is the wavy mark over the n in Spanish words like señor.\n\
word39|word|m|c|What is the term for a word that imitates a sound, like \"buzz\" or \"sizzle\"?|Onomatopoeia|Alliteration;Hyperbole;Personification||It comes from Greek words meaning \"making a name\".\n\
word40|word|h|c|What is a portmanteau word, like \"smog\" or \"motel\"?|A blend of two words|A word borrowed from French;A word with no vowels;A word spelled backward||Smog blends smoke and fog, and motel blends motor and hotel.\n\
word41|word|h|a|The word \"robot\" first appeared in a 1920 play written in which language?|Czech|Russian;German;Polish||It comes from robota, a Czech word for forced labor.\n\
word42|word|h|a|How many letters are in the Greek alphabet?|24|22;26;28|Twenty-four;Twenty four|The Greek alphabet runs from alpha to omega.\n\
word43|word|m|c|In a mystery story, what is a \"red herring\"?|A false clue|A lucky charm;A hidden map;The real culprit||A red herring pulls attention away from the real answer.\n\
word44|word|h|a|The word \"dinosaur\" comes from Greek words meaning \"terrible\" what?|Lizard|Dragon;Beast;Giant|Lizards|In Greek, deinos means terrible and sauros means lizard.\n\
word45|word|h|a|Which letter appears in no U.S. state's name?|Q|J;X;Z||J is in New Jersey, X is in Texas, and Z is in Arizona.\n\
";
