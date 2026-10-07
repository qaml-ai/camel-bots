// Only an explicit, standalone publish instruction takes the app's publish path.
// Requests to edit source, quoted instructions and negation stay build requests.
export function isPublishRequest(text: string) {
  return /^(?:(?:can you|could you|would you)\s+)?(?:please\s+)?(?:deploy|publish)(?:\s+(?:it|this bot|the bot|my bot|this release|the release|the current release|the tested release))?(?:\s+(?:now|please|to discord|to the runner))?[.!?]*$/i.test(
    text.trim(),
  );
}
export function builderDeploymentGuidance(connected: boolean) {
  return `Source import is packaging, not activation: import_project does not create a deployed version or start replies. test_bot rehearses isolated data, not live Discord. Publishing uses the platform's Publish action (camel_publish_bot for MCP with explicit deployment confirmation); the app validates the tested immutable package, existing enrollment and runtime image. ${connected ? "This project already has a verified Discord channel selection. Reuse its existing installation and route; the publish action still checks current hosting authority. Do not request another installation simply because a source import is inactive." : "This project has no verified Discord channel selection recorded. Direct the user to Connect Discord before publishing; never request a token in chat."} Mention replies do not require slash-command registration. If asked to deploy through a coding request, direct the user to Publish rather than claiming you deployed or inventing an installation requirement.`;
}
