const $ = (id) => document.getElementById(id);
let state,
  busy = false,
  lastStage = 0;
const actor = () => $("actor").value;
function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    $("toast").hidden = true;
  }, 6500);
}
async function api(path, payload) {
  if (busy) return;
  busy = true;
  $("saved").textContent = "The keeper is listening…";
  document.querySelectorAll("button").forEach((b) => {
    b.disabled = true;
  });
  try {
    const response = await fetch(
      path,
      payload
        ? {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Rehearsal-Token": state.token,
            },
            body: JSON.stringify(payload),
          }
        : {},
    );
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    state = result;
    render();
    return true;
  } catch (error) {
    toast(error.message);
    $("saved").textContent = "Send failed · progress retained";
    return false;
  } finally {
    busy = false;
    document.querySelectorAll("button").forEach((b) => {
      b.disabled = false;
    });
  }
}
async function send(text) {
  return api("/api/event", { actor: actor(), text });
}
function message(name, text, bot = false, privateReply = false, time) {
  const entry = node("div", undefined, "entry");
  entry.append(
    node("div", bot ? "✦" : name[0], `avatar ${bot ? "bot" : name}`),
  );
  const body = node("div", undefined, "entry-body");
  const heading = node("div", undefined, "entry-heading");
  heading.append(node("span", name));
  if (bot) heading.append(node("span", "BOT", "bot-tag"));
  if (privateReply)
    heading.append(node("span", "Only you can see this", "private-tag"));
  if (time)
    heading.append(
      node(
        "span",
        new Date(time).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
        "timestamp",
      ),
    );
  body.append(heading);
  if (text) body.append(node("p", text, "message-text"));
  entry.append(body);
  $("chat").append(entry);
  return body;
}
function render() {
  const chat = $("chat");
  chat.replaceChildren();
  const latest = state.entries.at(-1);
  // Read progress from the actual validated Worker proposal, never a parallel game engine.
  const embed = latest?.proposal.actions[0]?.response.embeds?.[0];
  const fields = embed?.fields || [];
  const stage = Number(
    fields.find((f) => f.name === "Beacon")?.value.match(/^\d+/)?.[0] || 0,
  );
  const route =
    fields.find((f) => f.name === "Path")?.value || "A choice still to come";
  $("chapter-count").textContent = `${String(stage).padStart(2, "0")} / 03`;
  $("progress-text").textContent = `${stage} of 3 sparks`;
  $("path-text").textContent = route;
  document
    .querySelectorAll(".segments i")
    .forEach((s, i) => s.classList.toggle("on", i < stage));
  document.querySelectorAll(".chapters li").forEach((li, i) => {
    li.classList.toggle("current", i === stage);
    li.classList.toggle("done", i < stage);
    li.querySelector("b").textContent = i < stage ? "✓" : "○";
  });
  $("scene").classList.toggle("lit", stage === 3);
  $("scene").classList.toggle("warming", stage > 0);
  $("scene").setAttribute(
    "aria-label",
    stage === 3
      ? "A glowing lighthouse guiding ships home"
      : `Lighthouse restoration: ${stage} of 3 sparks`,
  );
  $("scene-caption").textContent =
    stage === 3
      ? "A harbor full of light."
      : stage > 0
        ? "Something is waking up."
        : "The harbor is waiting.";
  $("keeper-note").textContent =
    stage === 3
      ? "A server is just a room until people leave a little of themselves in it. This light is yours."
      : "No timer. No penalty. Just a small reason to do something together.";
  if (stage === 3 && lastStage < 3) {
    document.body.classList.add("celebrate");
    toast("The harbor is home. Your crew made this light. ✨");
  }
  if (stage === 0) document.body.classList.remove("celebrate");
  lastStage = stage;
  const crew = fields.find((f) => f.name === "Crew")?.value || "";
  $("crew-list").replaceChildren();
  if (stage && crew)
    crew.split("\n").forEach((line) => {
      const [name, sparks] = line.split(" · ");
      const row = node("div", undefined, "crew-member");
      row.append(
        node("div", name[0], `avatar ${name}`),
        node("strong", name),
        node("span", `✧ ${sparks}`),
      );
      $("crew-list").append(row);
    });
  else $("crew-list").append(node("p", "The first spark could be yours."));
  if (!state.entries.length) {
    const welcome = node("div", undefined, "empty-note");
    welcome.append(
      node("strong", "A message in a bottle, for you."),
      node(
        "span",
        "The lighthouse has been dark for a hundred years. Your crew can change that.",
      ),
    );
    const start = node("button", "✦ Meet the keeper");
    start.onclick = () => send("@bot quest");
    welcome.append(start);
    chat.append(welcome);
  }
  state.entries.forEach((entry, index) => {
    // The fixture shows only this participant's private interaction results.
    if (entry.private && entry.actor !== actor()) return;
    if (!entry.private)
      message(entry.actor, entry.input, false, false, entry.time);
    else message(entry.actor, entry.input, false, true, entry.time);
    entry.proposal.actions.forEach((action) => {
      const body = message(
        "The Keeper",
        action.response.text,
        true,
        entry.private,
        entry.time,
      );
      for (const e of action.response.embeds || []) {
        const card = node(
          "div",
          undefined,
          `embed ${e.title === "A harbor full of light" ? "completed" : ""}`,
        );
        card.append(node("h3", e.title), node("p", e.description));
        const fs = node("div", undefined, "embed-fields");
        for (const f of e.fields || []) {
          const field = node("div");
          field.append(node("strong", f.name), node("p", f.value));
          fs.append(field);
        }
        card.append(fs);
        body.append(card);
      }
      if (index === state.entries.length - 1 && state.buttons.length) {
        if (entry.actor === actor()) {
          const choices = node("div", undefined, "choices");
          for (const button of state.buttons) {
            const b = node("button", button.label);
            b.onclick = () =>
              api("/api/event", {
                actor: actor(),
                component: button.id,
                label: button.label,
              });
            choices.append(b);
          }
          body.append(choices);
        } else
          body.append(
            node(
              "p",
              `These choices belong to ${entry.actor}. Rejoin for your own card.`,
              "privacy-note",
            ),
          );
      }
    });
  });
  $("saved").textContent = `Saved · rehearsal ${state.generation + 1}`;
  $("details").textContent =
    `${state.mode}. ${state.runtime}. Source release: ${state.release}. State: a separate native SQLite generation; retained across browser and server restarts. Button transport: simulated 15-minute actor-scoped claims, regenerated on reload. Server binds only to 127.0.0.1 and checks Origin + request token. This fixture does not validate live Discord or Linux gVisor.`;
  chat.scrollTop = chat.scrollHeight;
}
$("send").onclick = async () => {
  const value = $("message").value.trim();
  if (value && (await send(value))) $("message").value = "";
};
$("message").onkeydown = (event) => {
  if (event.key === "Enter") $("send").click();
};
$("hint").onclick = () => send("@bot hint");
$("rejoin").onclick = () => send("@bot quest");
$("actor").onchange = () => {
  if (state) render();
  toast(`Rehearsing as ${actor()}. Rejoin to get your own choices.`);
};
$("reset").onclick = () => {
  $("confirmation").value = "";
  $("reset-dialog").showModal();
};
$("confirm-reset").onclick = async () => {
  if ($("confirmation").value !== "THE LAST LIGHT") {
    toast("Type THE LAST LIGHT to confirm this local reset.");
    return;
  }
  const success = await api("/api/reset", {
    confirm: $("confirmation").value,
    operationId: crypto.randomUUID(),
  });
  if (success) {
    $("reset-dialog").close();
    toast(
      "Fresh rehearsal ready. Your previous generation is retained locally.",
    );
  }
};
$("details-toggle").onclick = () => {
  $("details").hidden = !$("details").hidden;
};
await api("/api/state");
