// The model provider's safety refusals (src/app/refusal.ts): told apart from our own failures by their error, whatever
// the provider or pi made of them; anything else is a failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerRefusal } from "../src/app/refusal.ts";

test("the provider's refusals are known by their words or stop reason", () => {
  for (const error of [
    "This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy. To request an adjustment, contact support.",
    "THIS REQUEST TRIGGERED RESTRICTIONS ON VIOLATIVE CONTENT",
    "The model refused to complete the request",
    "Provider stopped with: sensitive",
    "Provider stopped with: SAFETY",
    "Provider stopped with: PROHIBITED_CONTENT",
    "Provider finish_reason: content_filter",
    "Response incomplete: content_filter",
    "Provider content_filter (response resp_x, status failed, 1 output items, source=prompt, blocked=true)",
    "incomplete: content_filter",
    "Output blocked by content filtering policy",
    "400 {\"stop_reason\":\"refusal\"}",
    // Azure OpenAI's content filter (camelRun's azure/ models): its words, its codes in an HTTP 400's body, a stream's error event.
    "Azure OpenAI API error (400): The response was filtered due to the prompt triggering Azure OpenAI's content management policy. Please modify your prompt and retry.",
    "Azure OpenAI API error (400): {\"code\":\"content_filter\",\"status\":400,\"innererror\":{\"code\":\"ResponsibleAIPolicyViolation\",\"content_filter_result\":{\"violence\":{\"filtered\":true,\"severity\":\"medium\"}}}}",
    "400 {\"error\": {\"code\": \"content_filter\", \"param\": \"prompt\"}}",
    "Azure OpenAI API error: Error Code content_filter: The response was filtered",
    // DeepSeek's moderation (OpenRouter's deepseek/ models routed to DeepSeek): its 400, alone or in OpenRouter's body.
    "400 Content Exists Risk",
    "400 {\"error\":{\"message\":\"Provider returned error\",\"code\":400,\"metadata\":{\"raw\":\"{\\\"error\\\":{\\\"message\\\":\\\"Content Exists Risk\\\",\\\"type\\\":\\\"invalid_request_error\\\"}}\",\"provider_name\":\"DeepSeek\"}}}",
  ]) assert.equal(providerRefusal(error), true, error);
  assert.equal(providerRefusal(undefined, "refusal"), true);
});

test("anything else is a failure", () => {
  for (const error of [
    "529 overloaded_error: Overloaded",
    "Provider stopped with: MAX_TOKENS",
    "Provider stopped with: MALFORMED_FUNCTION_CALL",
    "Response incomplete: max_output_tokens",
    "fetch failed",
    "TypeError: refusal is not defined",
    // Azure's other failures: rate limited, a deployment missing, a server error whose body lists filter results.
    "Azure OpenAI API error (429): Requests to the Responses API have exceeded the rate limit.",
    "Azure OpenAI API error (404): DeploymentNotFound: The API deployment for this resource does not exist.",
    "No azure deployment is configured for azure/gpt-6-luna on this runtime",
    "400 Provider returned error: the risk of this content is unknown",
    "Azure OpenAI API error (500): {\"code\":\"InternalServerError\",\"content_filter_results\":{\"hate\":{\"filtered\":false}}}",
    "",
  ]) assert.equal(providerRefusal(error), false, error);
  assert.equal(providerRefusal(undefined), false);
  assert.equal(providerRefusal(null, "error"), false);
  assert.equal(providerRefusal({ message: "violative content" }), false);
});
