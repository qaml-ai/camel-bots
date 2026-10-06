// Only this fixed trusted worker is executed by Node. Generated source stays in
// QuickJS, inside a required runsc container with no network or mounted state.
import { execute } from "../server/sandbox.ts";
let input = Buffer.alloc(0);
for await (const chunk of process.stdin) {
  input = Buffer.concat([input, chunk]);
  if (input.length > 32000) process.exit(1);
}
try {
  const { source, event, state } = JSON.parse(input.toString("utf8"));
  const result = await execute(source, event, state);
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
