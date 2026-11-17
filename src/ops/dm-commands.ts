import { z } from "zod";
import { isSnowflake } from "../discord/api.ts";

const app = z.string().refine(value => value === "camel" || isSnowflake(value), "Use camel or the Discord application id");
export const dmPauseInput = z.object({ app, reason: z.string().trim().min(1).max(1000) }).strict();
export const dmResumeInput = z.object({ app, note: z.string().trim().max(1000).optional() }).strict();
