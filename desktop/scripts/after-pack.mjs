// Puts what "On this computer" runs in the packed app's resources folder, before
// code signing. By hand, because electron-builder's extraResources quietly leaves
// out every node_modules folder. It comes from scripts/prepare-server.mjs, which
// has already checked it.

import { cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const bundle = path.join(import.meta.dirname, "..", "build-server");

export default async function afterPack({ appOutDir, electronPlatformName, packager }) {
  if (!existsSync(path.join(bundle, "server", "server.js"))) throw new Error("There's no server to pack. Run scripts/prepare-server.mjs first.");
  // macOS keeps Resources inside Dossier.app/Contents; Linux and Windows use a
  // resources folder next to the executable.
  const resources =
    electronPlatformName === "darwin" || electronPlatformName === "mas"
      ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, "Contents", "Resources")
      : path.join(appOutDir, "resources");
  mkdirSync(resources, { recursive: true });
  cpSync(bundle, resources, { recursive: true });
}
