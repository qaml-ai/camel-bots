import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { DiscordSnowflake } from "./bot-identity.ts";
import { PrivateBotToken } from "./byob-vault.ts";
import type { ByobIdentityService } from "./byob-service.ts";
import { ByobProfileInput, PROFILE_BODY_LIMIT } from "./byob-profile.ts";
type RouteMethod = "list" | "connect" | "rotate" | "disconnect" | "readiness";
// Root-owned remote services expose the same narrow lifecycle without creating
// a web-side vault/store or granting a generic credential transport.
export type ByobRouteService = {
  [Method in RouteMethod]: (
    ...args: Parameters<ByobIdentityService[Method]>
  ) =>
    | ReturnType<ByobIdentityService[Method]>
    | Promise<Awaited<ReturnType<ByobIdentityService[Method]>>>;
} & { profile?: ByobIdentityService["profile"] };
const Params = z.object({
  projectId: z.string().uuid(),
  identityId: z.string().uuid().optional(),
});
const Connect = z
  .object({
    applicationId: DiscordSnowflake,
    token: PrivateBotToken,
    consent: z.literal(true),
  })
  .strict();
const Rotate = z
  .object({ token: PrivateBotToken, consent: z.literal(true) })
  .strict();
const Selection = z
  .object({ guildId: DiscordSnowflake, channelId: DiscordSnowflake })
  .strict();
const safeHeaders = {
  "Cache-Control": "no-store, max-age=0",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
export function registerByobRoutes(
  app: FastifyInstance,
  options: {
    service: ByobRouteService;
    origin: string;
    fixture?: boolean;
    // Reuse the existing trusted session + CSRF helper. Never derive owner from
    // request JSON, identity metadata hints, headers or URL parameters.
    authorize(
      req: FastifyRequest,
      mutation: boolean,
    ): { owner: string; csrf: string };
  },
) {
  const origin = new URL(options.origin);
  if (
    origin.origin !== options.origin ||
    (!options.origin.startsWith("https://") &&
      !(
        options.fixture &&
        origin.protocol === "http:" &&
        origin.hostname === "127.0.0.1"
      ))
  )
    throw Error("Private intake requires an exact HTTPS origin");
  const root = "/api/bots/:projectId/byob";
  app.register(async function privateRoutes(routes) {
    routes.addHook("onRequest", async (req, reply) => {
      reply.headers(safeHeaders);
      if (req.method !== "GET" && req.headers.origin !== options.origin)
        throw Object.assign(Error("Invalid request origin"), {
          statusCode: 403,
        });
      if (
        req.headers["sec-fetch-site"] &&
        !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"]))
      )
        throw Object.assign(
          Error("Private intake requires same-origin access"),
          { statusCode: 403 },
        );
    });
    routes.setErrorHandler((error, req, reply) => {
      req.body = undefined;
      const status = (error as { statusCode?: number }).statusCode;
      reply
        .code(status === 401 || status === 403 || status === 429 ? status : 400)
        .send({
          error:
            "Private identity request could not be completed. Check access and retry.",
        });
    });
    const context = (req: FastifyRequest, mutation = false) => {
      const session = options.authorize(req, mutation),
        params = Params.parse(req.params);
      if (mutation && req.headers["x-csrf-token"] !== session.csrf)
        throw Object.assign(Error("CSRF verification failed"), {
          statusCode: 403,
        });
      return {
        context: { ownerId: session.owner, projectId: params.projectId },
        identityId: params.identityId,
        csrf: session.csrf,
      };
    };
    routes.get(root, async (req) => options.service.list(context(req).context));
    routes.post(
      root + "/:identityId/profile",
      {
        bodyLimit: PROFILE_BODY_LIMIT,
        logLevel: "silent",
        config: { telemetry: false, sessionExport: false },
      },
      async (req) => {
        const { context: ctx, identityId } = context(req, true);
        const body = req.body;
        req.body = undefined;
        const input = ByobProfileInput.parse(body);
        if (!options.service.profile) {
          // Still establish owner/project/identity authority for fallback requests.
          const identities = await options.service.list(ctx);
          if (
            !identities.some(
              (identity) =>
                identity.identityId === identityId &&
                identity.kind === "byob" &&
                identity.status === "ready",
            )
          )
            throw Error("Private identity unavailable");
          return { status: "unsupported" };
        }
        return options.service.profile(ctx, identityId!, input);
      },
    );
    routes.post(
      root,
      {
        bodyLimit: 8192,
        logLevel: "silent",
        config: {
          privateCredential: true,
          telemetry: false,
          sessionExport: false,
        },
      },
      async (req) => {
        const { context: ctx } = context(req, true);
        const body = req.body;
        req.body = undefined;
        const input = Connect.parse(body);
        try {
          return await options.service.connect(ctx, input);
        } finally {
          input.token = "";
        }
      },
    );
    routes.post(
      root + "/:identityId/rotate",
      {
        bodyLimit: 8192,
        logLevel: "silent",
        config: {
          privateCredential: true,
          telemetry: false,
          sessionExport: false,
        },
      },
      async (req) => {
        const { context: ctx, identityId } = context(req, true),
          body = req.body;
        req.body = undefined;
        const input = Rotate.parse(body);
        try {
          return await options.service.rotate(ctx, identityId!, input);
        } finally {
          input.token = "";
        }
      },
    );
    for (const action of ["disconnect", "delete"] as const)
      routes.post(root + "/:identityId/" + action, async (req) => {
        const { context: ctx, identityId } = context(req, true);
        z.object({ confirm: z.literal(true) })
          .strict()
          .parse(req.body);
        return options.service.disconnect(
          ctx,
          identityId!,
          action === "delete",
        );
      });
    routes.post(root + "/:identityId/readiness", async (req) => {
      const { context: ctx, identityId } = context(req, true),
        selection = Selection.parse(req.body);
      return options.service.readiness(
        ctx,
        identityId!,
        selection.guildId,
        selection.channelId,
      );
    });
    routes.get(root + "/private-entry", async (req, reply) => {
      const { context: ctx, csrf } = context(req);
      await options.service.list(ctx);
      if (!/^[a-f0-9]{48}$/.test(csrf)) throw Error("Invalid private session");
      // Separate document: parent React state, analytics, replay/session export
      // middleware and generic API helpers never receive the credential.
      const query = z
          .object({ identityId: z.string().uuid().optional() })
          .strict()
          .parse(req.query),
        nonce = randomBytes(24).toString("base64");
      reply.header(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`,
      );
      return reply.type("text/html").send(
        privateEntry({
          projectId: ctx.projectId,
          identityId: query.identityId,
          csrf,
          nonce,
        }),
      );
    });
  });
}
function privateEntry(config: {
  projectId: string;
  identityId?: string;
  csrf: string;
  nonce: string;
}) {
  const path =
    "/api/bots/" +
    config.projectId +
    "/byob" +
    (config.identityId ? "/" + config.identityId + "/rotate" : "");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Private Discord credential</title><style nonce="${config.nonce}">body{font:15px system-ui;background:#fff;color:#222;margin:16px}label{display:block;margin:12px 0}input{padding:8px;max-width:95%}button{padding:8px 14px}p{line-height:1.4}</style></head><body data-private data-no-analytics data-no-session-replay>
<p>Connect your own Discord bot. Its Discord name and avatar remain yours to manage in the Developer Portal. Camel reads them and does not edit your profile.</p>
<form id="private" autocomplete="off">${config.identityId ? "" : '<label>Discord application ID <input id="application" inputmode="numeric" pattern="[0-9]{17,20}" required maxlength="20"></label>'}
<label>Bot token <input id="token" type="password" autocomplete="new-password" required minlength="20" maxlength="4096" data-private data-lpignore="true" data-1p-ignore="true"></label>
<label><input id="consent" type="checkbox" required> I authorize Camel to store this bot credential privately and operate my Discord bot. I can disconnect it here and reset its token in Discord.</label>
<button>Save private credential</button></form><p role="status" id="status"></p>
<script nonce="${config.nonce}">const form=document.getElementById('private'),token=document.getElementById('token'),status=document.getElementById('status');addEventListener('pagehide',()=>{token.value='';form.reset()});form.addEventListener('submit',async event=>{event.preventDefault();const button=form.querySelector('button');button.disabled=true;status.textContent='Verifying…';let body;try{body=JSON.stringify({${config.identityId ? "" : "applicationId:document.getElementById('application').value,"}token:token.value,consent:document.getElementById('consent').checked});token.value='';const response=await fetch(${JSON.stringify(path)},{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json','X-CSRF-Token':${JSON.stringify(config.csrf)}},body});body='';if(!response.ok)throw Error();await response.json();status.textContent='Identity verified. Close this private form and refresh your identities.';form.reset();parent.postMessage({type:'camel-byob-updated'},location.origin);}catch{status.textContent='Connection could not be verified. Check your application, account and token, then retry.';}finally{body='';token.value='';button.disabled=false;}});</script></body></html>`;
}
