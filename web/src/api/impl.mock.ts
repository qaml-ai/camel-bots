import { mockApi } from "./mock";

// The end-to-end tests reach the mock server from inside the page as `window.api` (e2e/mock-discord.ts: MockWindow).
(window as unknown as { api: typeof mockApi }).api = mockApi;

export { mockApi as impl };
