// One channel, one shared adventure. Evaluated only inside the trusted Worker.
const chapters = [
  {
    name: "The keeper's map",
    story:
      "A brass map washes ashore. Its ink is gone, but three scratches remain: north, night, and a star that barely moves.",
    question:
      "Which star helps a traveler find north in the Northern Hemisphere?",
    choices: ["Polaris", "Sirius", "Betelgeuse"],
    answer: 0,
    hint: "Look for the North Star. Brightest does not always mean most useful.",
    found:
      "The map glows. A winding path appears through the salt grass. You have found the keeper's compass.",
  },
  {
    name: "The glass garden",
    story:
      "Beyond the dunes, a greenhouse hums with sleeping color. The keeper's lens is split into a rainbow.",
    question:
      "What is the bending of light as it moves between air and glass called?",
    choices: ["Reflection", "Refraction", "Evaporation"],
    answer: 1,
    hint: "Reflection bounces. This one bends. The lens needs the bending kind.",
    found:
      "The colors fold into a single beam. Somewhere above you, the lighthouse turns for the first time in a hundred years.",
  },
  {
    name: "The quiet engine",
    story:
      "The engine room is still. A copper coil waits beside a hand crank. One last spark will bring the beacon home.",
    question: "Which device converts mechanical energy into electrical energy?",
    choices: ["A battery", "A telescope", "A generator"],
    answer: 2,
    hint: "Give it motion, and it gives you electricity. Turn the crank.",
    found:
      "The coil sings. Windows light up along the harbor. The last light is no longer the last: your crew has made a constellation.",
  },
];

function render(event, state, crew, note = "") {
  const solved = state.stage >= 3;
  const chapter = chapters[Math.min(state.stage, 2)];
  const route =
    state.route === "stars"
      ? "Under the stars"
      : state.route === "tide"
        ? "Along the tide"
        : "Not chosen yet";
  const description = solved
    ? `${note ? note + "\n\n" : ""}The beacon is lit. Ships are finding their way home. ${state.route === "tide" ? "Every wave carries a little of your light." : "There is a new star above the harbor tonight."}\n\nThis story belongs to everyone who helped.`
    : `${note ? note + "\n\n" : ""}${state.route ? chapter.story : "For a hundred years, the harbor has been dark. Tonight a small crew arrives with a simple promise: bring the light back. Choose your path, then solve three little mysteries together."}${state.route ? "\n\n" + chapter.question : ""}`;
  const crewText = crew.length
    ? crew
        .map(
          (p) =>
            `${p.name} · ${p.sparks} ${p.sparks === 1 ? "spark" : "sparks"}`,
        )
        .join("\n")
    : "Your crew's first spark is still to come.";
  const buttons = solved
    ? [{ key: "quest", label: "Read our story" }]
    : !state.route
      ? [
          { key: `r${state.epoch}_stars`, label: "Follow the stars" },
          { key: `r${state.epoch}_tide`, label: "Walk the shoreline" },
        ]
      : [
          ...chapter.choices.map((label, i) => ({
            key: `q${state.epoch}_${state.stage}_${i}`,
            label,
          })),
          { key: "hint", label: "Ask the keeper" },
        ];
  const fields = [
    {
      name: "Beacon",
      value: `${Math.min(state.stage, 3)} / 3 sparks`,
      inline: true,
    },
    { name: "Path", value: route, inline: true },
    { name: "Crew", value: crewText.slice(0, 490) },
  ];
  const title = solved
    ? "A harbor full of light"
    : !state.route
      ? "The Last Light"
      : `Chapter ${state.stage + 1} · ${chapter.name}`;
  if (event.version === 1) {
    const options = solved
      ? ""
      : !state.route
        ? "\nSay @bot stars or @bot tide to choose a path."
        : "\n" +
          chapter.choices.map((x, i) => `${i + 1}. ${x}`).join(" · ") +
          "\nSay @bot 1, 2, or 3. Need a hand? Say @bot hint.";
    return {
      actions: [
        {
          type: "reply",
          text: `${title}\n\n${description}\n\nBeacon: ${Math.min(state.stage, 3)}/3 · ${route}\n${crewText}${options}`,
        },
      ],
    };
  }
  return {
    actions: [
      {
        type: "reply",
        response: {
          text: solved
            ? "You brought the light back. ✨"
            : "A little adventure for your whole server.",
          embeds: [
            { title, description, color: solved ? 0xffcf7b : 0xb5a4fb, fields },
          ],
          buttons,
        },
      },
    ],
  };
}

export function handle(event, storage) {
  if (
    (event.kind === "discord.message" && !event.mentioned) ||
    !["discord.message", "discord.command", "discord.button"].includes(
      event.kind,
    )
  )
    return { actions: [] };
  const input =
    event.kind === "discord.button"
      ? event.button
      : event.kind === "discord.command"
        ? event.command
        : event.text
            .replace(/^\s*<@!?\d{17,20}>\s*/, "")
            .replace(/^\s*@(?:bot|light)\s*/i, "")
            .replace(/^\/[a-z][a-z0-9-]+\s+/, "")
            .trim()
            .toLowerCase();
  if (event.kind === "discord.command" && !["quest", "hint"].includes(input))
    return { actions: [] };
  const scope = `${event.guildId}:${event.channelId}`;
  const actor =
    event.version === 2 ? event.authorId : `rehearsal:${event.author}`;
  return storage.transactionSync(() => {
    storage.sql.exec(
      "INSERT OR IGNORE INTO lighthouse(scope,stage,route,epoch) VALUES(?,0,'',1)",
      scope,
    );
    let state = storage.sql
      .exec("SELECT stage,route,epoch FROM lighthouse WHERE scope=?", scope)
      .one();
    const replay = storage.sql
      .exec(
        "SELECT result FROM light_receipts WHERE scope=? AND event_id=?",
        scope,
        event.id,
      )
      .toArray()[0];
    if (replay) return JSON.parse(replay.result);
    let note = "";
    const routeKey = /^r(\d+)_(stars|tide)$/.exec(input);
    const answerKey = /^q(\d+)_(\d+)_(\d+)$/.exec(input);
    const route =
      routeKey?.[2] || (["stars", "tide"].includes(input) ? input : "");
    if (route) {
      if (routeKey && Number(routeKey[1]) !== state.epoch)
        note =
          "That choice belongs to an older adventure. Here is your crew's current chapter.";
      else if (state.route)
        note =
          "Your crew has already chosen a path. You are right on time for the next mystery.";
      else {
        storage.sql.exec(
          "UPDATE lighthouse SET route=? WHERE scope=?",
          route,
          scope,
        );
        note =
          route === "stars"
            ? "Your crew follows a silver trail across the dunes."
            : "Your crew follows the tide, where the sea has left its secrets.";
      }
    } else if (input === "hint") {
      note =
        state.route && state.stage < 3
          ? chapters[state.stage].hint
          : "First choose a path. No wrong turns here.";
    } else if (answerKey || /^[123]$/.test(input)) {
      const answer = answerKey ? Number(answerKey[3]) : Number(input) - 1;
      if (!state.route)
        note = "First choose a path. Your crew needs a place to begin.";
      else if (
        answerKey &&
        (Number(answerKey[1]) !== state.epoch ||
          Number(answerKey[2]) !== state.stage)
      )
        note =
          "Your crew is already past that choice. Here is the chapter you are on now.";
      else if (state.stage >= 3)
        note = "Every spark is already home. Take a moment to enjoy the light.";
      else if (answer !== chapters[state.stage].answer)
        note = `A good guess. The keeper leaves you a clue: ${chapters[state.stage].hint}`;
      else {
        note = chapters[state.stage].found;
        const known = storage.sql
          .exec(
            "SELECT actor FROM light_crew WHERE scope=? AND actor=?",
            scope,
            actor,
          )
          .toArray().length;
        const count = storage.sql
          .exec("SELECT COUNT(*) AS n FROM light_crew WHERE scope=?", scope)
          .one().n;
        // At most three successful chapters can award a spark; no grinding.
        if (known || count < 3)
          storage.sql.exec(
            "INSERT INTO light_crew(scope,actor,name,sparks) VALUES(?,?,?,1) ON CONFLICT(scope,actor) DO UPDATE SET sparks=sparks+1",
            scope,
            actor,
            event.author.replace(/[@<>`\n\r]/g, "").slice(0, 40) ||
              "A traveler",
          );
        storage.sql.exec(
          "UPDATE lighthouse SET stage=stage+1 WHERE scope=?",
          scope,
        );
      }
    } else if (!["quest", "hello", "start", "status", ""].includes(input)) {
      note =
        "Say @bot quest to rejoin, @bot hint for a clue, or pick a choice below.";
    }
    state = storage.sql
      .exec("SELECT stage,route,epoch FROM lighthouse WHERE scope=?", scope)
      .one();
    const crew = storage.sql
      .exec(
        "SELECT name,sparks FROM light_crew WHERE scope=? ORDER BY sparks DESC,actor LIMIT 3",
        scope,
      )
      .toArray();
    const result = render(event, state, crew, note);
    storage.sql.exec(
      "INSERT INTO light_receipts(scope,event_id,result) VALUES(?,?,?)",
      scope,
      event.id,
      JSON.stringify(result),
    );
    storage.sql.exec(
      "DELETE FROM light_receipts WHERE scope=? AND rowid NOT IN (SELECT rowid FROM light_receipts WHERE scope=? ORDER BY rowid DESC LIMIT 64)",
      scope,
      scope,
    );
    return result;
  });
}
