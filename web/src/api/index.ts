import { impl } from "@api-impl";
import type { Api } from "./contract";

/**
 * The one API the app uses. Which one is decided at build time (vite.config.ts): `VITE_API=mock|real`, mock by
 * default in dev and real in a build, so a real build carries no mock code.
 */
export const api: Api = impl;

export type { Api, BuilderChat, BuilderSnapshot } from "./contract";
export * from "./types";
