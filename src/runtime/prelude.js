// The runtime's side of an event, inside the sandbox (run.ts sends it with the event): it loads the bot's bundle,
// builds `ctx` over the bridge's tools (the host's side is `bridge` in run.ts), calls the handler and returns what
// happened. Without a handler name it returns the bundle's manifest and which of `handlerNames` (the runtime's
// handlers, HANDLERS in types.ts) it has instead (bundleBot).
//
// It has no less-than sign anywhere: v8-exec runs code with one through its TypeScript stripper first, and this is
// plain JavaScript (tests/runtime.test.ts checks). Globals here are v8-exec's: `tools`, `text` and the built-ins.
(async function (event, source, handlerName, limits, handlerNames, secrets, commandPrefix, config, othersServer) {
  "use strict";
  // Every call the bot makes, so the handler's end can wait for those it did not await (v8-exec fails an execution
  // that returns with calls in flight, and a forgotten `await ctx.reply(...)` is an easy mistake).
  const calls = [];
  // The bridge takes a call's arguments up to 128 KB of JSON; past that it throws a bare "Sandbox bridge string exceeds
  // size limit". Say which call, and what to do, instead.
  const ARGUMENT_CHARS = 128 * 1024;
  const CTX_NAMES = { sql_exec: "ctx.sql.exec (or ctx.kv.set)", sql_query: "ctx.sql.query (or ctx.kv)", sql_batch: "ctx.sql.batch", discord_send: "ctx.discord.send", reply: "ctx.reply", discord_edit: "ctx.discord.edit", ai: "ctx.ai", fetch: "ctx.fetch", decide: "ctx.decide", images_render_svg: "ctx.images.renderSvg", images_encode_png: "ctx.images.encodePng" };
  const deadlineAt = Date.now() + (typeof limits.wallBudgetMs === "number" ? limits.wallBudgetMs : limits.wallMs);
  const CREDIT_CALLS = new Set(["ai", "decide", "images_generate", "transcribe", "agent_send", "voice_join", "voice_say"]);
  const call = (name, args) => {
    const size = (JSON.stringify(args) ?? "").length;
    if (size > ARGUMENT_CHARS) {
      return Promise.reject(new RangeError(`${CTX_NAMES[name] ?? name} was given ${size} characters; one call takes at most ${ARGUMENT_CHARS} (128 KB). Pass less at once: split a big value or row into several, keep long text in a file, or trim what goes to the model.`));
    }
    const called = tools[name](args);
    const promise = CREDIT_CALLS.has(name) ? called.catch(async error => {
      // Host errors cross as words alone. Only failed AI calls need the run's credit metadata.
      try {
        const info = await tools.error_info({ message: error.message });
        if (info?.limit === "day") {
          error.limit = "day";
          if (typeof info.backAt === "number") error.backAt = info.backAt;
        }
      } catch {} // A lookup failure must never replace the original error or its words.
      throw error;
    }) : called;
    calls.push(promise);
    return promise;
  };

  // SQL values cross the bridge as JSON: bytes and bigints are tagged.
  const encode = value => typeof value === "bigint" ? { $bigint: String(value) }
    : value instanceof Uint8Array ? { $bytes: value.toBase64() }
    : value instanceof ArrayBuffer ? { $bytes: new Uint8Array(value).toBase64() }
    : value === undefined ? null : value;
  const decode = value => value !== null && typeof value === "object"
    ? (typeof value.$bigint === "string" ? BigInt(value.$bigint) : Uint8Array.fromBase64(value.$bytes))
    : value;
  const decodeRow = row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, decode(value)]));

  let logs = 0;
  let logRoom = limits.logCharacters;
  let logsCut = false;
  const show = value => {
    if (typeof value === "string") return value;
    if (value instanceof Error) {
      const header = String(value);
      const stack = typeof value.stack === "string" ? value.stack.trimEnd() : "";
      if (!stack) return header;
      return stack.startsWith(header) ? stack : `${header}\n${stack}`;
    }
    try { return JSON.stringify(value, (_, inner) => typeof inner === "bigint" ? String(inner) : inner) ?? String(value); }
    catch { return String(value); }
  };
  // Logs go out as they are made (v8-exec's output events), so those before a CPU or wall limit are kept.
  const log = (level, values) => {
    if (logsCut) return;
    let message = values.map(show).join(" ");
    if (message.length > limits.logLength) message = message.slice(0, limits.logLength) + "…";
    // Counted as sent, escapes included: the output budget is the logs' room plus what the result needs.
    const line = JSON.stringify({ level, message });
    if (logs >= limits.logs || line.length > logRoom) {
      logsCut = true;
      return text(JSON.stringify({ level: "warn", message: "Log limit reached: later logs of this event were dropped" }));
    }
    logs++;
    logRoom -= line.length;
    text(line);
  };
  const console = Object.freeze({
    log: (...values) => log("info", values), info: (...values) => log("info", values), debug: (...values) => log("info", values),
    warn: (...values) => log("warn", values), error: (...values) => log("error", values),
  });

  const storage = shared => {
    const storageCall = (name, args) => call(name, { ...args, shared });
    let kvTable = false;
    // A page's data handler (limits.readOnly) only reads: it can't create the kv table, so a bot without one reads none.
    let kvMissing = false;
    // The innermost open ctx.sql.transaction's depth (0: none), and whether one is beginning now.
    let transactions = 0;
    let beginning = false;
    const kvReady = async () => {
      if (!kvTable) {
        if (limits.readOnly) kvMissing = !(await sql.query("select name from sqlite_schema where type = 'table' and name = 'kv'")).length;
        else await sql.exec("create table if not exists kv (key text primary key not null, value text not null)");
      }
      kvTable = true;
    };
    const key = value => {
      if (typeof value !== "string") throw new TypeError("kv keys are strings");
      return value;
    };
    const sql = Object.freeze({
      exec: (statement, ...params) => storageCall("sql_exec", { sql: statement, params: params.map(encode) }),
      query: async (statement, ...params) => (await storageCall("sql_query", { sql: statement, params: params.map(encode) })).map(decodeRow),
      batch: async statements => {
        if (!Array.isArray(statements)) throw new TypeError("ctx.sql.batch takes an array of { sql, params? } statements");
        const encoded = statements.map((entry, index) => {
          if (!entry || typeof entry !== "object" || typeof entry.sql !== "string") throw new TypeError(`ctx.sql.batch: statements[${index}] must be { sql: string, params?: [...] }`);
          if (entry.params !== undefined && !Array.isArray(entry.params)) throw new TypeError(`ctx.sql.batch: statements[${index}].params must be an array`);
          return { sql: entry.sql, params: (entry.params ?? []).map(encode) };
        });
        const results = await storageCall("sql_batch", { statements: encoded });
        return results.map(entry => ({
          rows: (entry.rows ?? []).map(decodeRow),
          changes: entry.changes ?? 0,
          lastInsertRowid: entry.lastInsertRowid ?? null,
        }));
      },
      // Transactions nest: one begun inside another's function is a savepoint, whose throw undoes only its own writes.
      // Each is ended by its depth, and must end before the one around it. One begun while another is still beginning
      // (a Promise.all) is side by side: refused, as their statements would land in each other's.
      transaction: async fn => {
        if (beginning) throw new Error("ctx.sql.transaction: two started side by side (a Promise.all?): run them one after another, each awaited");
        beginning = true;
        let depth;
        try { depth = (await storageCall("sql_begin", {})) ?? transactions + 1; } finally { beginning = false; }
        transactions = depth;
        let result;
        try { result = await fn(sql); }
        catch (error) {
          // The kv table may have been created in it.
          kvTable = false;
          transactions = depth - 1;
          await storageCall("sql_rollback", { depth }).catch(() => {});
          throw error;
        }
        if (transactions !== depth) {
          // One begun inside it is still open (not awaited): this one can't end around it. Undone, with that one.
          transactions = depth - 1;
          await storageCall("sql_rollback", { depth }).catch(() => {});
          throw new Error("ctx.sql.transaction: it ended while one begun inside it was still open (not awaited): await each transaction");
        }
        transactions = depth - 1;
        await storageCall("sql_commit", { depth });
        return result;
      },
    });
    const kv = Object.freeze({
      get: async name => {
        await kvReady();
        if (kvMissing) return undefined;
        const [row] = await sql.query("select value from kv where key = ?", key(name));
        return row ? JSON.parse(row.value) : undefined;
      },
      set: async (name, value) => {
        const json = JSON.stringify(value);
        if (json === undefined) throw new TypeError("kv values are JSON: use kv.delete to remove a key");
        if (limits.readOnly) throw new Error("ctx.kv.set: data handlers only read; do this in a method");
        await kvReady();
        await sql.exec("insert into kv (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key(name), json);
      },
      delete: async name => {
        if (limits.readOnly) throw new Error("ctx.kv.delete: data handlers only read; do this in a method");
        await kvReady();
        await sql.exec("delete from kv where key = ?", key(name));
      },
      list: async (prefix = "", limit = 1000) => {
        await kvReady();
        if (kvMissing) return [];
        const rows = await sql.query("select key, value from kv where key >= ?1 and substr(key, 1, length(?1)) = ?1 order by key limit ?2", key(prefix), limit);
        return rows.map(row => ({ key: row.key, value: JSON.parse(row.value) }));
      },
    });

    return Object.freeze({ sql, kv });
  };
  const { sql, kv } = storage(false);
  // Both names must share transaction depth when the host uses one database.
  const shared = limits.separateSharedStorage ? storage(true) : Object.freeze({ sql, kv });

  // A file's bytes cross the bridge as base64 in chunks under its 128 KB a call (a multiple of 4 characters), and the
  // host holds them for the event under a handle, which messages and image edits name instead.
  const CHUNK = 96 * 1024;
  const BYTE_CHUNK = 72 * 1024;
  const TEXT_CHUNK = 16 * 1024;
  const upload = async data => {
    if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength > 20 * 1024 * 1024) throw new TypeError("a file is 20 MiB at most");
      let handle = null;
      for (let at = 0; at === 0 || bytes.byteLength > at; at += BYTE_CHUNK) {
        handle = await call("file_put", { handle, data: bytes.subarray(at, at + BYTE_CHUNK).toBase64() });
      }
      return handle;
    }
    const base64 = typeof data === "string" ? data.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "") : null;
    if (base64 === null) throw new TypeError("a file's data is a Uint8Array or a base64 string");
    let handle = null;
    for (let at = 0; at === 0 || base64.length > at; at += CHUNK) handle = await call("file_put", { handle, data: base64.slice(at, at + CHUNK) });
    return handle;
  };
  const uploadText = async value => {
    let handle = null;
    let at = 0;
    while (at === 0 || value.length > at) {
      let end = Math.min(value.length, at + TEXT_CHUNK);
      if (end !== value.length && value.charCodeAt(end - 1) >= 0xd800 && 0xdc00 > value.charCodeAt(end - 1)) end--;
      handle = await call("file_put", { handle, text: value.slice(at, end) });
      at = end;
    }
    return handle;
  };
  const openedUrls = new Map();
  // A file to read on the host (ctx.files): its handle; an attachment fetched first (kept as a file, even text);
  // bytes the bot has already, as they are.
  const opened = async (file, name) => {
    if (file && typeof file === "object" && typeof file.handle === "string") return { handle: file.handle };
    if (file && typeof file === "object" && file.data instanceof Uint8Array) return { bytes: file.data };
    if (file && typeof file === "object" && typeof file.data === "string") return { bytes: Uint8Array.fromBase64(file.data.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "")) };
    if (file && typeof file === "object" && typeof file.url === "string") {
      const url = file.url;
      let pending = openedUrls.get(url);
      if (pending === undefined) {
        pending = call("fetch", { url, init: {}, file: true }).then(response => {
          if (!(response.status >= 200 && 300 > response.status)) {
            if (openedUrls.get(url) === pending) openedUrls.delete(url);
            return { status: response.status };
          }
          return { handle: response.file.handle };
        }, error => {
          if (openedUrls.get(url) === pending) openedUrls.delete(url);
          throw error;
        });
        openedUrls.set(url, pending);
      }
      const got = await pending;
      if (got.handle === undefined) throw new Error(`${name}: fetching ${file.name ?? file.url} answered HTTP ${got.status}`);
      return { handle: got.handle };
    }
    throw new TypeError(`${name} takes an attachment, or a file of this event (ctx.fetch's \`file\`, an image ctx.images made)`);
  };
  // A file as the bridge takes it: by handle (an image the bot made, or bytes uploaded first), with its name and type.
  const fileRef = async file => {
    if (!file || typeof file !== "object") return file;
    if (file.data !== undefined && file.handle === undefined) return { handle: await upload(file.data), name: file.name, contentType: file.contentType };
    if (file.handle !== undefined) return { handle: file.handle, name: file.name, contentType: file.contentType };
    return file;
  };
  const fileRefs = async list => {
    if (!Array.isArray(list)) return list;
    const refs = [];
    for (const file of list) refs.push(await fileRef(file));
    return refs;
  };
  // A message with files uploads them first; one without is called at once, so calls keep the order they were made in.
  const withMessage = (name, args, message) => {
    if (!message || typeof message !== "object" || message.files === undefined) return call(name, { ...args, message });
    const sent = fileRefs(message.files).then(files => call(name, { ...args, message: { ...message, files } }));
    calls.push(sent);
    return sent;
  };

  if (event?.kind === "webhook") {
    event.rawBody = Uint8Array.fromBase64(event.rawBody);
    event.body = "";
    let offset = 0;
    while (true) {
      const part = await call("webhook_body", { offset });
      event.body += part;
      if (part.length !== 16384) break;
      offset += 16384;
    }
  }
  let hmacId = 0;
  // An emoji's or sticker's image with bytes uploads them first, as a message's files do.
  const withImage = (name, options) => {
    const image = options && typeof options === "object" ? options.image : undefined;
    if (!image || typeof image !== "object" || image.data === undefined || image.handle !== undefined) return call(name, { options });
    const made = fileRef(image).then(file => call(name, { options: { ...options, image: file } }));
    calls.push(made);
    return made;
  };
  // A scheduled event's times: a Date crosses as its ISO time.
  const eventTimes = value => {
    if (!value || typeof value !== "object") return value;
    const out = { ...value };
    for (const key of ["start", "end"]) if (out[key] instanceof Date) out[key] = out[key].toISOString();
    return out;
  };

  const ctx = Object.freeze({
    commandPrefix,
    // Whether this server is someone else's: reached through the bot's public link, or a stranger's on its own app (run.ts reads it from the host).
    othersServer: othersServer === true,
    reply: message => withMessage("reply", {}, message),
    discord: Object.freeze({
      send: (channel, message) => withMessage("discord_send", { channel }, message),
      edit: (messageId, message, channel) => withMessage("discord_edit", { messageId, channel }, message),
      delete: (messageId, channel) => call("discord_delete_message", { messageId, channel }),
      deleteMessage: (messageId, channel, options) => call("discord_delete_any_message", { messageId, channel, options }),
      deleteMessages: (messageIds, channel, options) => call("discord_delete_messages", { messageIds, channel, options }),
      dm: (user, message, options) => withMessage("discord_dm", { user, options }, message),
      react: (emoji, messageId, channel) => call("discord_react", { emoji, messageId, channel }),
      // A forum post's first message may have files: uploaded first, as a message's.
      createThread: (channel, options) => {
        const post = options && typeof options === "object" ? options.post : undefined;
        if (!post || typeof post !== "object" || post.files === undefined) return call("discord_create_thread", { channel, options });
        const made = fileRefs(post.files).then(files => call("discord_create_thread", { channel, options: { ...options, post: { ...post, files } } }));
        calls.push(made);
        return made;
      },
      createChannel: options => call("discord_create_channel", { options }),
      addMember: (channel, user) => call("discord_add_member", { channel, user }),
      removeMember: (channel, user) => call("discord_remove_member", { channel, user }),
      editThread: (thread, edit) => call("discord_edit_thread", { thread, edit }),
      deleteChannel: (channel, options) => call("discord_delete_channel", { channel, options }),
      getChannel: channel => call("discord_get_channel", { channel }),
      editChannel: (channel, edit, options) => call("discord_edit_channel", { channel, edit, options }),
      lockChannel: (channel, options) => call("discord_channel_everyone", { channel, change: "lock", options }),
      unlockChannel: (channel, options) => call("discord_channel_everyone", { channel, change: "unlock", options }),
      hideChannel: (channel, options) => call("discord_channel_everyone", { channel, change: "hide", options }),
      unhideChannel: (channel, options) => call("discord_channel_everyone", { channel, change: "unhide", options }),
      cloneChannel: (channel, options) => call("discord_clone_channel", { channel, options }),
      fetchMessages: (channel, options) => call("discord_fetch_messages", { channel, options }),
      setPermissions: (channel, target, permissions, options) => call("discord_set_permissions", { channel, target, permissions: permissions ?? null, options }),
      kick: (guild, user, options) => call("discord_kick", { guild, user, options }),
      ban: (guild, user, options) => call("discord_ban", { guild, user, options }),
      unban: (guild, user, options) => call("discord_unban", { guild, user, options }),
      timeout: (guild, user, until, options) => call("discord_timeout", { guild, user, until: until instanceof Date ? until.toISOString() : until ?? null, options }),
      setNickname: (guild, user, nick, options) => call("discord_set_nickname", { guild, user, nick: nick ?? null, options }),
      addRole: (guild, user, role, options) => call("discord_add_role", { guild, user, role, options }),
      removeRole: (guild, user, role, options) => call("discord_remove_role", { guild, user, role, options }),
      createRole: options => call("discord_create_role", { options }),
      editRole: (role, edit) => call("discord_edit_role", { role, edit }),
      deleteRole: role => call("discord_delete_role", { role }),
      listRoles: guild => call("discord_list_roles", { guild }),
      botRole: guild => call("discord_bot_role", { guild }),
      getRole: (guild, role) => call("discord_get_role", { guild, role }),
      fetchMember: (guild, user) => call("discord_fetch_member", { guild, user }),
      memberPermissions: (guild, user, channel) => call("discord_member_permissions", { guild, user, channel }),
      listChannels: guild => call("discord_list_channels", { guild }),
      getServer: guild => call("discord_get_server", { guild }),
      listMembers: (guild, options) => call("discord_list_members", { guild, options }),
      getPresence: (user, guild) => call("discord_get_presence", { user, guild }),
      listInvites: guild => call("discord_list_invites", { guild }),
      fetchAuditLog: (guild, options) => call("discord_fetch_audit_log", { guild, options }),
      authorizeLink: options => call("discord_authorize_link", { options }),
      addToServer: (guild, user, options) => call("discord_add_to_server", { guild, user, options }),
      leaveServer: guild => call("discord_leave_server", { guild }),
      setServerCommands: commands => call("discord_set_server_commands", { commands }),
      setServerForms: forms => call("discord_set_server_forms", { forms }),
      moveMember: (guild, user, channel, options) => call("discord_move_member", { guild, user, channel: channel ?? null, options }),
      pin: (messageId, channel, options) => call("discord_pin", { messageId, channel, options }),
      unpin: (messageId, channel, options) => call("discord_unpin", { messageId, channel, options }),
      listPins: (channel, options) => call("discord_list_pins", { channel, options: options && options.before instanceof Date ? { ...options, before: options.before.getTime() } : options }),
      listEmojis: guild => call("discord_list_emojis", { guild }),
      createEmoji: options => withImage("discord_create_emoji", options),
      deleteEmoji: (emoji, options) => call("discord_delete_emoji", { emoji, options }),
      listStickers: guild => call("discord_list_stickers", { guild }),
      createSticker: options => withImage("discord_create_sticker", options),
      deleteSticker: (sticker, options) => call("discord_delete_sticker", { sticker, options }),
      listScheduledEvents: guild => call("discord_list_events", { guild }),
      createScheduledEvent: options => call("discord_create_event", { options: eventTimes(options) }),
      editScheduledEvent: (event, edit) => call("discord_edit_event", { event, edit: eventTimes(edit) }),
      deleteScheduledEvent: event => call("discord_delete_event", { event }),
    }),
    sql,
    kv,
    shared,
    games: Object.freeze({ status: options => call("games_status", { options }) }),
    fetch: async (url, init = {}) => {
      const response = await call("fetch", { url: String(url), init: { method: init.method, headers: init.headers, body: init.body } });
      return Object.freeze({
        ...response,
        ok: response.status >= 200 && 300 > response.status,
        text: async () => response.body,
        json: async () => JSON.parse(response.body),
      });
    },
    ai: request => {
      if (!request || typeof request !== "object" || request.images === undefined) return call("ai", typeof request === "string" ? { prompt: request } : request);
      // Its images' bytes upload first, as a message's files do.
      const sent = fileRefs(request.images).then(images => call("ai", { ...request, images }));
      calls.push(sent);
      return sent;
    },
    transcribe: (attachment, options = {}) => call("transcribe", { audio: attachment, options }),
    // A batch over the bridge's 128 KB goes as several calls (camelRun requests, at once), its results joined in order.
    decide: request => {
      if (!request || typeof request !== "object" || !Array.isArray(request.items) || request.items.length > 100) return call("decide", { request });
      const chunks = [[]];
      let size = 0;
      for (const item of request.items) {
        const length = (JSON.stringify(item) ?? "").length + 1;
        if (chunks.at(-1).length && size + length > ARGUMENT_CHARS - 4096) { chunks.push([]); size = 0; }
        chunks.at(-1).push(item);
        size += length;
      }
      if (chunks.length === 1) return call("decide", { request });
      const answered = Promise.all(chunks.map(items => call("decide", { request: { items } })))
        .then(parts => ({ results: parts.flatMap(part => part.results) }));
      calls.push(answered);
      return answered;
    },
    // A file's bytes in the bot's code, and a picture's size: read on the host, by handle. An attachment is fetched
    // first (as ctx.fetch: its rate, its 20 MiB), its bytes kept as a file of the event.
    files: Object.freeze({
      read: file => {
        const read = opened(file, "ctx.files.read").then(async ({ handle, bytes }) => {
          if (bytes) return bytes;
          let all = null;
          for (let at = 0; ;) {
            const chunk = await call("file_read", { handle, at });
            all ??= new Uint8Array(chunk.size);
            const part = Uint8Array.fromBase64(chunk.data);
            all.set(part, at);
            at += part.length;
            if (at >= chunk.size || part.length === 0) return all;
          }
        });
        calls.push(read);
        return read;
      },
      info: file => {
        // Bytes the bot has go up first.
        const info = opened(file, "ctx.files.info").then(async ({ handle, bytes }) => {
          const found = await call("file_info", { handle: handle ?? await upload(bytes) });
          return Object.freeze({ ...found, name: found.name ?? file.name ?? null, contentType: found.contentType ?? file.contentType ?? null });
        });
        calls.push(info);
        return info;
      },
    }),
    images: Object.freeze({
      generate: (request = {}) => {
        // Its images' bytes upload first, as ctx.ai's do: the event waits for both, awaited or not. Bad input (null) is a
        // rejected promise, never a throw.
        const made = fileRefs(request?.images).then(async images => Object.freeze(await call("images_generate", {
          prompt: request.prompt, size: request.size, quality: request.quality, images,
        })));
        calls.push(made);
        return made;
      },
      renderSvg: (svg, options) => {
        const made = Promise.resolve().then(async () => {
          const args = options === undefined ? { svg } : { svg, options };
          if (typeof svg === "string" && (JSON.stringify(args) ?? "").length > ARGUMENT_CHARS) {
            const handle = await uploadText(svg);
            return Object.freeze(await call("images_render_svg", options === undefined ? { handle } : { handle, options }));
          }
          return Object.freeze(await call("images_render_svg", args));
        });
        calls.push(made);
        return made;
      },
      encodePng: input => {
        const made = Promise.resolve().then(async () => {
          if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("encodePng takes { width, height, rgba, name? }");
          const rgba = input.rgba;
          if (!(rgba instanceof Uint8Array) && !(rgba instanceof ArrayBuffer)) throw new TypeError("rgba must be a Uint8Array or ArrayBuffer");
          const handle = await upload(rgba);
          return Object.freeze(await call("images_encode_png", {
            width: input.width, height: input.height, handle, ...(input.name === undefined ? {} : { name: input.name }),
          }));
        });
        calls.push(made);
        return made;
      },
    }),
    webhooks: Object.freeze({
      create: name => call("webhook_create", { name }),
      list: () => call("webhook_list", {}),
      rotate: name => call("webhook_rotate", { name }),
      remove: name => call("webhook_remove", { name }),
    }),
    crypto: Object.freeze({
      hmac: async (algorithm, key, data) => {
        if (typeof data !== "string" && !(data instanceof Uint8Array)) throw new TypeError("HMAC data must be text or Uint8Array");
        const id = String(++hmacId);
        await call("crypto_hmac", { id, algorithm, key: encode(key) });
        let offset = 0;
        while (data.length > offset) {
          let end = Math.min(data.length, offset + 8192);
          // Keep a UTF-16 surrogate pair in one UTF-8 chunk.
          if (typeof data === "string" && end !== data.length && data.charCodeAt(end - 1) >= 0xd800 && 0xdc00 > data.charCodeAt(end - 1)) end--;
          await call("crypto_hmac", { id, data: encode(data.slice(offset, end)) });
          offset = end;
        }
        return call("crypto_hmac", { id, finish: true });
      },
      timingSafeEqual: (a, b) => call("crypto_equal", { a: encode(a), b: encode(b) }),
    }),
    feeds: Object.freeze({
      watch: (url, name) => call("feeds_watch", { url, name }),
      unwatch: url => call("feeds_unwatch", { url }),
      list: () => call("feeds_list", {}),
      read: url => call("feeds_read", { url }),
    }),
    schedule: Object.freeze({
      every: (name, spec, data) => call("schedule_every", { name, spec, data }),
      // A Date crosses as its ISO string (an invalid one throws here).
      at: (name, when, data) => call("schedule_at", { name, when: when instanceof Date ? when.toISOString() : when, data }),
      cancel: name => call("schedule_cancel", { name }),
    }),
    // Twitch through camel's Twitch app: reads, and the channels whose going live and offline its twitch handler hears.
    twitch: Object.freeze({
      channel: login => call("twitch_channel", { login }),
      stream: login => call("twitch_stream", { login }),
      clips: (login, options) => call("twitch_clips", { login, options: options ?? {} }),
      videos: (login, options) => call("twitch_videos", { login, options: options ?? {} }),
      follow: login => call("twitch_follow", { login }),
      unfollow: login => call("twitch_unfollow", { login }),
      following: () => call("twitch_following", {}),
    }),
    // Voice channels it talks in (`listen: true`), through a realtime voice model: what people say there comes as `speech` events, transcripts.
    voice: Object.freeze({
      // Without a channel: the voice channel the event's person is in ("join me").
      join: (channel, options) => call("voice_join", { channel: channel ?? null, ...(options === undefined ? {} : { options }) }),
      channelOf: (user, guild) => call("voice_channel_of", { user, guild: guild ?? null }),
      leave: guild => call("voice_leave", { guild: guild ?? null }),
      // Cuts off what its realtime voice model is saying.
      stop: guild => call("voice_stop", { guild: guild ?? null }),
      list: () => call("voice_list", {}),
      // Recording the call (`recordVoice: true`): camel tells the channel; the files are this event's (attach, transcribe).
      record: Object.freeze({
        start: options => call("voice_record_start", options === undefined ? {} : { options }),
        stop: guild => call("voice_record_stop", { guild: guild ?? null }),
        get: id => call("voice_record_get", { id }),
        delete: id => call("voice_record_delete", { id }),
      }),
      // Words said in its voice, word for word; or its voice model speaking up on its own.
      say: (text, options) => call("voice_say", { text, ...(options === undefined ? {} : { options }) }),
      prompt: (instructions, options) => call("voice_prompt", { instructions, ...(options === undefined ? {} : { options }) }),
      // Audio played in its call (`playAudio`): an https URL, an attachment, or a file (its bytes uploaded first).
      play: (source, options) => {
        const sent = fileRef(source).then(ref => call("voice_play", { source: ref, ...(options === undefined ? {} : { options }) }));
        calls.push(sent);
        return sent;
      },
      audio: Object.freeze({
        state: guild => call("voice_audio", { action: "state", guild: guild ?? null }),
        pause: guild => call("voice_audio", { action: "pause", guild: guild ?? null }),
        resume: guild => call("voice_audio", { action: "resume", guild: guild ?? null }),
        skip: guild => call("voice_audio", { action: "skip", guild: guild ?? null }),
        stop: guild => call("voice_audio", { action: "stop", guild: guild ?? null }),
        volume: (volume, guild) => call("voice_audio", { action: "volume", volume, guild: guild ?? null }),
      }),
      // Removed with realtime voice (the model asks the agent itself): it fails, saying what to do instead.
      converse: () => call("voice_removed", { api: "converse" }),
    }),
    // Roblox's public data (cached by camel), the Roblox accounts people linked on camel's page, and rank changes.
    roblox: Object.freeze({
      user: idOrName => call("roblox_user", { user: idOrName }),
      users: ids => call("roblox_users", { ids }),
      avatar: (user, options) => call("roblox_avatar", { user, options: options ?? {} }),
      groups: user => call("roblox_groups", { user }),
      // Their role in one group, from their groups: null when they aren't in it.
      rank: async (user, group) => {
        const found = (await call("roblox_groups", { user })).find(entry => entry.group.id === Number(group));
        return found ? found.role : null;
      },
      group: group => call("roblox_group", { group }),
      game: (game, options) => call("roblox_game", { game, options: options ?? {} }),
      // A Discord user: an id, or event.user or a member (anything with an id).
      linked: user => call("roblox_linked", { user: user && typeof user === "object" ? user.id : user }),
      linkUrl: () => call("roblox_link_url", {}),
      setRank: (group, user, role, options) => call("roblox_set_rank", { group, user, role, options: options ?? {} }),
      // An ER:LC private server, its key in the bot's secret `secret` (the manifest's erlc.secret, else ERLC_SERVER_KEY).
      erlc: secret => {
        const part = name => call("roblox_erlc", { secret: secret ?? null, part: name });
        const logs = type => part("logs").then(entries => entries.filter(entry => entry.type === type || (type === "join" && entry.type === "leave")));
        return Object.freeze({
          server: () => part("server"),
          players: () => part("players"),
          queue: () => part("queue"),
          staff: () => part("staff"),
          vehicles: () => part("vehicles"),
          logs: () => part("logs"),
          joinLogs: () => logs("join"),
          killLogs: () => logs("kill"),
          commandLogs: () => logs("command"),
          modCalls: () => logs("modcall"),
          emergencyCalls: () => logs("emergency"),
          command: (command, options) => call("roblox_erlc_command", { secret: secret ?? null, command, options: options ?? {} }),
        });
      },
    }),
    // A handle on one of the bot's agents: nothing is called until it is used. `name` is a manifest agent.
    agent: (key, name) => Object.freeze({
      send: (text, options = {}) => {
        if (!options || typeof options !== "object" || options.images === undefined) return call("agent_send", { key, name, text, options });
        // Its images' bytes upload first, as ctx.ai's do.
        const sent = fileRefs(options.images).then(images => call("agent_send", { key, name, text, options: { ...options, images } }));
        calls.push(sent);
        return sent;
      },
      stop: () => call("agent_stop", { key, name }),
      reset: () => call("agent_reset", { key, name }),
    }),
    log: (...values) => log("info", values),
    timeLeftMs: () => Math.max(0, deadlineAt - Date.now()),
    // The bot's secrets, by name: stand-ins that ctx.fetch alone turns into their values (src/runtime/secrets.ts).
    secrets: Object.freeze({ ...secrets }),
    // A channels or roles value is an array: frozen too, so no handler changes what the next one reads.
    config: Object.freeze(Object.fromEntries(Object.entries(config ?? {}).map(([key, value]) => [key, Array.isArray(value) ? Object.freeze([...value]) : value]))),
  });

  // The tools export as data: each tool's description, input schema and limits, never its function.
  const describeTools = tools => {
    if (tools === undefined || tools === null) return null;
    if (typeof tools !== "object") return { invalid: "the tools export must be an object of tools" };
    const described = {};
    for (const [name, spec] of Object.entries(tools)) {
      if (!spec || typeof spec !== "object" || typeof spec.run !== "function") return { invalid: `tools.${name} must be an object with a run function` };
      described[name] = { description: spec.description, input: spec.input, timeoutMs: spec.timeoutMs, cpuMs: spec.cpuMs, working: spec.working };
    }
    return described;
  };

  // The ui export as data: each page data's and method's access and schemas, never its function (src/shared/bot-ui.ts
  // checks them).
  const describeUi = ui => {
    if (ui === undefined || ui === null) return null;
    if (typeof ui !== "object" || Array.isArray(ui)) return { invalid: "ui: the export must be an object: export const ui = { data: {...}, methods: {...} }" };
    const described = {};
    for (const [op, items] of Object.entries(ui)) {
      if (op !== "data" && op !== "methods") { described[op] = null; continue; }
      if (!items || typeof items !== "object" || Array.isArray(items)) return { invalid: `ui.${op} must be an object of { access, input, output, run }` };
      described[op] = {};
      for (const [name, spec] of Object.entries(items)) {
        if (!spec || typeof spec !== "object" || typeof spec.run !== "function") return { invalid: `ui.${op}.${name} must be an object with a run function` };
        const entry = {};
        for (const field of Object.keys(spec)) if (field !== "run" && spec[field] !== undefined) entry[field] = spec[field];
        described[op][name] = entry;
      }
    }
    return described;
  };
  // A page handler's result as plain JSON (#677's check): no cycles, getters, symbols, class instances or non-finite
  // numbers, and at most 32 levels deep.
  const plainJson = (value, depth = 0, seen = new Set()) => {
    if (depth > 32) throw new Error("A page result must be at most 32 levels deep");
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (!value || typeof value !== "object" || seen.has(value)) throw new Error("A page result must be finite, plain JSON without cycles");
    if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("A page result must be plain JSON objects (no Dates or class instances: return their values)");
    if (Object.getOwnPropertySymbols(value).length) throw new Error("A page result cannot contain symbol keys");
    seen.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const read = key => {
      const descriptor = descriptors[key];
      if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new Error("A page result cannot contain getters or sparse arrays");
      return plainJson(descriptor.value, depth + 1, seen);
    };
    const copy = Array.isArray(value) ? Array.from({ length: value.length }, (_, index) => read(index))
      : Object.fromEntries(Object.keys(value).filter(key => !(Object.hasOwn(descriptors[key], "value") && descriptors[key].value === undefined)).map(key => [key, read(key)]));
    seen.delete(value);
    return copy;
  };
  const frozen = value => {
    if (value && typeof value === "object") { for (const inner of Object.values(value)) frozen(inner); Object.freeze(value); }
    return value;
  };

  // Only the bot's frames: the prelude's and v8-exec's say nothing to its author.
  const failure = error => {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : show(error);
    const lines = error instanceof Error && typeof error.stack === "string"
      ? error.stack.split("\n").filter(line => line.includes("bot.js")).slice(0, 10) : [];
    // Whole lines within 4,000 characters, so no place in the script (bot.js:LINE:COL) is cut: the host maps each one
    // to the bot's file and line (source-map.ts). One line alone past it (a very long name) is cut with "…", which the
    // host never reads a place through.
    while (lines.length > 1 && lines.join("\n").length > 4000) lines.pop();
    const stack = lines.join("\n");
    return { ok: false, error: { message: message.slice(0, 2000), stack: stack.length > 4000 ? `${stack.slice(0, 3999)}…` : stack } };
  };
  // call.refuse(words): the bot's own "no" to a page call, in words for whoever pressed. It throws, so nothing after it
  // runs and the method's writes are rolled back as for any failure. The catch below knows a refusal by the thrown
  // object itself, which only this closure makes: an error merely named or shaped like one, or one wrapping it, is a
  // crash as before. No stack goes with it, and the host cleans and cuts the words (refusalWords in run.ts).
  let refusal = null;
  const refuse = Object.freeze(words => {
    if (typeof words !== "string") throw new TypeError('call.refuse takes the words to show, as text: call.refuse("You need Ban Members")');
    refusal = { error: new Error(words), words };
    throw refusal.error;
  });
  // Calls still settling, including any made while waiting for others.
  const settle = async () => {
    for (let settled = 0; calls.length > settled;) {
      const batch = calls.slice(settled);
      settled = calls.length;
      await Promise.allSettled(batch);
    }
  };

  let outcome = { ok: true, handled: false };
  try {
    // The bundle is a script that sets `__bot` to the module's exports (bundleBot); its top level runs here too.
    const bot = new Function("console", `${source}\nreturn __bot;\n//# sourceURL=bot.js`)(console);
    const handlers = bot.default ?? {};
    if (handlerName === null) {
      // The runtime's handlers it has, found as an event finds them (inherited methods count), and a few of its other
      // functions, which no event calls (so "No handlers" can say what it found).
      const functions = name => typeof handlers[name] === "function";
      const others = typeof handlers === "object" ? Object.keys(handlers).filter(name => functions(name) && !handlerNames.includes(name)).slice(0, 10) : [];
      outcome = { ok: true, manifest: bot.manifest ?? null, handlers: handlerNames.filter(functions), others, tools: describeTools(bot.tools), ui: describeUi(bot.ui) };
    } else if (handlerName === "tool") {
      // A tool call: its result is what `run` returned, as JSON.
      const tool = bot.tools ? bot.tools[event.name] : undefined;
      if (!tool || typeof tool.run !== "function") throw new Error(`This bot has no tool ${event.name}`);
      outcome.handled = true;
      const result = await tool.run(event.args, ctx, Object.freeze({ ...event.call, guild: event.guild, channel: event.channel, user: event.user }));
      outcome.result = result === undefined ? null : JSON.parse(JSON.stringify(result));
    } else if (handlerName === "page") {
      // A page's data or method: its result is what `run` returned, as plain JSON. `call` is the server's, frozen.
      const items = bot.ui && typeof bot.ui === "object" ? (event.op === "data" ? bot.ui.data : bot.ui.methods) : undefined;
      const spec = items && typeof items === "object" && Object.hasOwn(items, event.name) ? items[event.name] : undefined;
      if (!spec || typeof spec.run !== "function") throw new Error(`This bot has no ui.${event.op === "data" ? "data" : "methods"}.${event.name}`);
      outcome.handled = true;
      // `refuse` is not one of the call's fields: a handler that returns or copies `call` gets what it got before.
      Object.defineProperty(event.call, "refuse", { value: refuse });
      const result = await spec.run(event.args, ctx, frozen(event.call));
      outcome.result = result === undefined ? null : plainJson(result);
    } else if (typeof handlers[handlerName] === "function") {
      outcome.handled = true;
      await handlers[handlerName](event, ctx);
    }
  } catch (error) {
    outcome = refusal && error === refusal.error ? { ok: false, refused: refusal.words.slice(0, 2000), error: { message: "call.refuse", stack: "" } } : failure(error);
  }
  await settle();
  return outcome;
})
