// Fixed root receiver: stdin/SSM output is never echoed. Parameters are decrypted
// only inside this process and written to private files on encrypted root disk.
import {
  readFileSync,
  writeFileSync,
  renameSync,
  chmodSync,
  lstatSync,
} from "node:fs";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import {
  Approval,
  prefix,
  privateFile,
  safeValue,
  cli,
  type Cli,
} from "./secure-aws-handoff.ts";
export function receiveAwsSecrets(
  raw: unknown,
  paths: { web: string; runner: string },
  invoke: Cli = cli,
) {
  try {
    const a = Approval.parse(raw);
    if (Date.parse(a.expiresAt) <= Date.now()) throw Error("Expired");
    const identity = JSON.parse(
      invoke(["sts", "get-caller-identity", "--output", "json"]),
    );
    if (
      identity.Account !== a.account ||
      !identity.Arn?.endsWith("/" + a.instanceId)
    )
      throw Error("Wrong receiver instance");
    const values: Record<string, string> = {};
    for (const key of ["camel", "discord", "password"]) {
      const result = JSON.parse(
        invoke([
          "ssm",
          "get-parameter",
          "--region",
          a.region,
          "--name",
          prefix(a) + "/" + key,
          "--with-decryption",
          "--output",
          "json",
        ]),
      );
      if (
        result.Parameter?.Name !== prefix(a) + "/" + key ||
        !safeValue(result.Parameter.Value)
      )
        throw Error("Invalid parameter");
      values[key] = result.Parameter.Value;
    }
    if (values.password.length < 12) throw Error("Password readiness missing");
    const update = (path: string, additions: Record<string, string>) => {
      privateFile(path);
      const env = { ...parseEnv(readFileSync(path, "utf8")), ...additions };
      // Existing trusted config values are retained verbatim as quoted systemd
      // values. Existing templates contain no shell execution; never eval them.
      const content =
        Object.entries(env)
          .map(([key, value]) => {
            if (
              typeof value !== "string" ||
              !/^[A-Z_]+$/.test(key) ||
              /[\r\n"\\]/.test(value)
            )
              throw Error("Unsafe environment format");
            return key + '="' + value + '"';
          })
          .join("\n") + "\n";
      const temporary = path + ".handoff";
      writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
      chmodSync(temporary, 0o600);
      renameSync(temporary, path);
    };
    update(paths.web, {
      CAMELAI_API_KEY: values.camel,
      AUTH_PASSWORD: values.password,
    });
    update(paths.runner, { DISCORD_TOKEN: values.discord });
    return {
      camelRunKeyEntered: true,
      discordTokenEntered: true,
      ownerPasswordEntered: true,
      privateFiles: [paths.web, paths.runner].every(
        (p) => (lstatSync(p).mode & 0o777) === 0o600,
      ),
    };
  } catch {
    throw Error("Secure receiver failed; credentials not displayed");
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (
      process.getuid?.() !== 0 ||
      process.argv[2] !== "/etc/camel-bots/approval.json"
    )
      throw Error("Root approval file required");
    console.log(
      JSON.stringify(
        receiveAwsSecrets(JSON.parse(privateFile(process.argv[2])), {
          web: "/etc/camel-bots/web.env",
          runner: "/etc/camel-bots/runner.env",
        }),
      ),
    );
  } catch {
    console.error(
      "Secure receiver did not complete; inspect readiness privately.",
    );
    process.exitCode = 1;
  }
}
