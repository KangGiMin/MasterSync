import { z } from "zod";
import { bridgeSecretSchema } from "shared/browser-bridge";
import { PathNormalizer } from "shared/path-normalizer";
import { BrowserBridge } from "./collectors/BrowserBridge.js";

async function main() {
  const token = bridgeSecretSchema.safeParse(process.env.BROWSER_BRIDGE_TOKEN);
  if (!token.success)
    throw new Error("BROWSER_BRIDGE_TOKEN must be a 32-byte Base64URL token");
  const config = process.env.BROWSER_BRIDGE_ROOTS;
  let pathNormalizer: PathNormalizer | undefined;
  if (config) {
    try {
      pathNormalizer = new PathNormalizer(
        z.record(z.string(), z.string()).parse(JSON.parse(config)),
      );
    } catch {
      throw new Error(
        "BROWSER_BRIDGE_ROOTS must contain valid local root mappings",
      );
    }
  }
  const bridge = new BrowserBridge({ token: token.data, pathNormalizer });
  const port = await bridge.start();
  console.info(`Browser bridge listening on 127.0.0.1:${port}`);
  const close = () => {
    void bridge.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}   

await main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "Browser bridge startup failed",
  );
  process.exitCode = 1;
});
