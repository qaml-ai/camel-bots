using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
 v8Flags = ["--max-old-space-size=48", "--stack-size=256"],
 services = [
  (name = "main", worker = (
   modules = [(name = "entry.mjs", esModule = embed "entry.mjs"), (name = "safe.mjs", esModule = embed "safe.mjs"), (name = "capability.mjs", esModule = embed "capability.mjs"), (name = "tenant.mjs", esModule = embed "tenant.mjs")],
   compatibilityDate = "2026-10-01", compatibilityFlags = [], globalOutbound = "deny-network",
   bindings = [(name = "BOT", durableObjectNamespace = (className = "BotRuntime"))],
   durableObjectNamespaces = [(className = "BotRuntime", uniqueKey = "@scope@", enableSql = true)],
   durableObjectStorage = (localDisk = "data"), containerEngine = (none = void)
  )),
  (name = "deny-network", network = (allow = [], deny = ["0.0.0.0/0", "::/0"])),
  (name = "data", disk = (path = "/data", writable = true))
 ],
 sockets = [(name = "event", http = (), service = "main")]
);
