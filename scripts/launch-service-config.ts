import { parseEnv } from "node:util";
import { type LaunchApproval, assertLaunchWebConfig } from "./launch-config.ts";
import { validateServiceConfig } from "./preview-service-config.ts";
export function validateLaunchServiceConfig(
  a: LaunchApproval,
  webText: string,
  runnerText: string,
  allowances: unknown,
) {
  const web = parseEnv(webText),
    runner = parseEnv(runnerText);
  assertLaunchWebConfig(a, web);
  if (JSON.stringify(allowances) !== JSON.stringify(a.routes))
    throw Error("Discord routes differ from exact launch approval");
  if (
    web.APP_LAUNCH_APPROVAL !==
      "/run/credentials/camel-bots-web.service/launch.json" ||
    runner.APP_LAUNCH_APPROVAL !==
      "/run/credentials/camel-bots-runner.service/launch.json" ||
    runner.PRODUCT_MODE !== "launch" ||
    runner.GATEWAY_MODE !== "discord" ||
    runner.DISCORD_SYSTEMD_CREDENTIAL !== "true" ||
    runner.CAMELRUN_SYSTEMD_CREDENTIAL ||
    runner.DISCORD_OAUTH_SYSTEMD_CREDENTIAL
  )
    throw Error("Launch credentials must stay with their owning services");
  const normalizedWeb = {
      ...web,
      BUILDER_MODE: "fixture",
      SOURCE_WORKSPACE_MODE: "disabled",
      SOURCE_OBJECT_STORE: "",
      SOURCE_S3_BUCKET: "",
    },
    normalizedRunner = { ...runner, GATEWAY_MODE: "disabled" };
  const serialize = (values: Record<string, string>) =>
    Object.entries(values)
      .map(([k, v]) => k + "=" + v)
      .join("\n");
  validateServiceConfig(
    a.host,
    serialize(normalizedWeb),
    serialize(normalizedRunner),
    allowances,
  );
}
export function sourceMount() {
  return {
    name: "source",
    target: "/var/lib/camel-bots-source",
    bytes: 64 * 1024 * 1024,
    inodes: 1024,
    user: "camel-source",
    image: "/var/lib/camel-bots-mounts/source.ext4",
  };
}
export function slotMounts(a: LaunchApproval) {
  return Array.from({ length: a.enrollment.slots }, (_, i) => ({
    name: `slot-${i}`,
    target: `/var/lib/camel-bots-runner/slots/slot-${i}`,
    bytes: 8 * 1024 * 1024,
    inodes: 1024,
    user: "camel-runner",
    image: `/var/lib/camel-bots-mounts/slot-${i}.ext4`,
  }));
}
