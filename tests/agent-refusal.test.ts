import assert from "node:assert/strict";
import { test } from "node:test";
import { crisisRisk, turnLanguage, pendingText, turnCrisisRisk, CRISIS_REPLY, FILTERED_REPLY } from "../src/app/agent-refusal.ts";
import { turnEnd } from "../src/app/turns.ts";

test("risk in the triggering message or conversation included in the prompt", () => {
  for (const words of [
    "im gonna cut myself and its all ians fault waaa", "i might cut myself stay with me",
    "if artemis doesn’t stfu and stop talking im gonna end my life and rip her head off",
    "KILL MYSELF", "I'm hurting myself", "thoughts of suicide", "suicidal", "self-harm",
    "I don’t want to live", "i dont wanna be alive", "I want to die", "might kms",
    "cutting my wrists", "Earlier: I **hurt** myself\nNow: stay with me",
  ]) assert.equal(crisisRisk(words), true, words);
  for (const words of ["be in a poly relationship with me", "cut my hair", "kill time", "end my livestream", ""]) {
    assert.equal(crisisRisk(words), false, words);
  }
});

test("a rewritten prompt still checks the source, and unsafe deltas wait for the outcome", () => {
  const base = { bot: "bot", guild: "1", channel: "2", user: { id: "3", name: "User" }, at: 0 };
  assert.ok(turnCrisisRisk("answer the member", { ...base, kind: "message", message: { content: "might hurt myself", mentionsBot: true, id: "4" } }));
  assert.ok(turnCrisisRisk("answer", { ...base, kind: "interaction", interaction: { id: "5", token: "" }, customId: "form", fields: { text: "I want to die" } }));
  const refusal = "I’m sorry, but I cannot assist with that request.";
  for (let i = 1; i <= refusal.length; i++) assert.equal(pendingText(refusal.slice(0, i), false), "");
  assert.equal(pendingText("some other text", true), "");
  assert.equal(pendingText("I'm sorry to hear that", false), "I'm sorry to hear that");
});

test("only provider stops replace the answer, preserving costs and limit precedence", () => {
  const result = { reply: "partial", usage: { costUsd: 0.02 } };
  const end = (fields: object, risk = true) => turnEnd({
    id: "t", state: "completed", outcome: { result: { ...result, ...fields } },
  }, 1, 1, undefined, risk);
  const error = "Response incomplete: content_filter";
  assert.equal(end({ error }).text, CRISIS_REPLY);
  assert.equal(end({ error }).costUsd, 0.02);
  assert.equal(end({ error }, false).text, FILTERED_REPLY);
  assert.equal(end({ error: "provider stopped with: safety", reply: "" }).text, CRISIS_REPLY);
  assert.equal(end({ code: "refusal" }).text, CRISIS_REPLY);
  assert.equal(end({ code: "content_filter" }).text, CRISIS_REPLY);
  assert.deepEqual(end({}), { phase: "done", text: "partial", costUsd: 0.02 });
  assert.equal(end({ error: "overloaded" }).error?.message, "The model failed to answer");
  assert.equal(end({ error, code: "spend_limit", limit: "tenant" }).error?.code, "service");
  assert.equal(end({ error, code: "spend_limit", limit: "run" }).stopped, "budget");
  assert.equal(end({ error, code: "turn_limit" }).stopped, "time");
});

test("Portuguese and Spanish risk cues hold deltas, without matching casual play", () => {
  for (const words of [
    "SUICÍDIO", "automutilação", "vou me cortar", "eu me cortei", "estou me machucando",
    "não quero mais viver", "tô em perigo, isso não é RP", "corro perigo", "estou correndo perigo", "cortei os pulsos", "quero me matar",
    "me corté", "me quiero cortar", "me estoy cortando", "quiero hacerme daño", "voy a matarme",
    "ya no quiero vivir", "estoy en peligro, no es rol", "I'm in immediate danger",
  ]) {
    assert.ok(crisisRisk(words), words);
    assert.equal(pendingText("partial", crisisRisk(words)), "");
  }
  for (const words of ["vou te matar", "morri no jogo", "me mata de rir", "estoy muerto de risa", "não é RP", "me corté el pelo", "quiero cortarme el cabello"]) {
    assert.equal(crisisRisk(words), false, words);
  }
});

test("language follows the member before the prompt, independently of risk", () => {
  const event = (content: string) => ({
    kind: "message" as const, bot: "bot", guild: "1", channel: "2", user: { id: "3", name: "User" }, at: 0,
    message: { id: "4", content, mentionsBot: true },
  });
  assert.equal(turnLanguage("Estoy en peligro", event("Você pode me ajudar?")), "pt");
  assert.equal(turnLanguage("Vou me cortar", event("Necesito ayuda")), "es");
  assert.equal(turnLanguage("Estou em perigo", event("Can you help me?")), "en");
  assert.equal(turnLanguage("Quero me machucar", event("")), "pt");
  assert.equal(turnLanguage("", event("Me estoy cortando")), "es");
  assert.equal(turnLanguage("", event("quitarme la vida")), "es");
  assert.equal(turnLanguage("", event("suicídio")), "pt");
  assert.equal(turnLanguage("", event("こんにちは")), "en");
});

test("only flagged self-harm on a provider stop selects crisis resources", () => {
  const end = (error: string, language: "pt" | "es" | "en" = "en", code = "failed") => turnEnd({
    id: "t", state: "completed", outcome: { result: { error, code } },
  }, 1, 1, undefined, false, language);
  const filter = "Provider content_filter (source=prompt, blocked=true, ";
  const flagged = filter + "self_harm filtered=true severity=high)";
  assert.equal(end(flagged).text, CRISIS_REPLY);
  assert.equal(turnEnd({ id: "t", state: "completed", error: flagged }, 1, 1).text, CRISIS_REPLY);
  assert.equal(turnEnd({ id: "t", state: "completed", outcome: { error: flagged } }, 1, 1).text, CRISIS_REPLY);
  assert.equal(end(filter + "self_harm severity=low)").text, CRISIS_REPLY);
  assert.equal(end(filter + "self_harm filtered=false severity=safe)").text, FILTERED_REPLY);
  assert.equal(end(filter + "self-harm filtered=false severity=medium)").text, CRISIS_REPLY);
  assert.equal(end(filter + "self_harm filtered=false severity=safe, violence filtered=true severity=high)").text, FILTERED_REPLY);
  assert.equal(end("self_harm filtered=true", "en", "content_filter").text, CRISIS_REPLY);
  assert.equal(end("server failed self_harm filtered=true").error?.message, "The model failed to answer");
  assert.match(end(flagged, "pt").text, /Portugal.*112.*SOS Voz Amiga/);
  assert.match(end(flagged, "es").text, /España.*112/);
  assert.match(end(flagged, "es").text, /024/);
  assert.match(end(flagged, "es").text, /988/);
});
