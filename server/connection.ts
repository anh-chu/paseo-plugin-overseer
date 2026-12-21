// The plugin context has no standing connection at startup. Use the installed CLI's
// authenticated local connection setup, matching the host's custom home and credentials.
import { access, readFile, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { managedHelper, type CreateHelper } from "./provider";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];

type BridgeClient = {
  connect(): Promise<void>;
  close(): Promise<void>;
  removeProject?(projectId: string): Promise<unknown>;
};
type ClientSdk = {
  createPaseoApi(client: unknown): PaseoApi;
};
type NodeSdk = {
  createHostClient(connection: string, config: Record<string, unknown>): BridgeClient;
};

// `localCredential` is the 0.15 to 0.17 option name and `legacyLocalCredential` the 0.18+ one; each client ignores the other.
// Read the running daemon's listen address and local credential from its home
// directory. Both files are part of the daemon's on-disk contract, unlike the
// CLI's internal modules, which move between releases.
async function daemonTarget(home: string) {
  let listen: unknown;
  try { listen = (JSON.parse(await readFile(join(home, "paseo.pid"), "utf8")) as { listen?: unknown }).listen; }
  catch { throw new Error(`Cannot connect Overseer: no running Paseo daemon found in ${home}.`); }
  if (typeof listen !== "string" || !listen) throw new Error(`Cannot connect Overseer: the Paseo daemon in ${home} is not listening yet.`);
  const credential = await readFile(join(home, "local-credential"), "utf8").then(value => value.trim(), () => "");
  return { listen, credential: /^[A-Za-z0-9_-]{43}$/.test(credential) ? credential : undefined };
}

// Connect with the public @getpaseo/client SDK, resolved from the installed CLI so
// the client matches the daemon's version.
export async function connectBridgeDaemon(): Promise<{ paseo: PaseoApi; createHelper: CreateHelper; close(): Promise<void> }> {
  let executable: string | undefined;
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    const candidate = join(directory, process.platform === "win32" ? "paseo.cmd" : "paseo");
    try {
      await access(candidate, constants.X_OK);
      executable = await realpath(candidate);
      break;
    } catch { /* Try the next PATH entry. */ }
  }
  if (!executable) throw new Error("Cannot connect Overseer: the paseo CLI is not on PATH.");
  const requireFromCli = createRequire(join(dirname(dirname(executable)), "package.json"));
  const load = <T>(specifier: string) => import(pathToFileURL(requireFromCli.resolve(specifier)).href) as Promise<T>;
  const sdk = await load<ClientSdk>("@getpaseo/client");
  const node = await load<NodeSdk>("@getpaseo/client/node");
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  const { listen, credential } = await daemonTarget(home);
  const password = process.env.PASEO_PASSWORD?.trim();
  const client = node.createHostClient(listen, {
    clientId: `overseer-${randomUUID()}`, clientType: "cli", connectTimeoutMs: 5000, reconnect: { enabled: false },
    ...(password ? { password } : {}), ...(credential ? { localCredential: () => credential, legacyLocalCredential: credential } : {}),
  });
  try {
    await client.connect();
    const paseo = sdk.createPaseoApi(client);
    // Project removal is a low-level client call. If a daemon's client lacks it,
    // helper projects stay in the list but reviews still work.
    const removeProject = async (id: string) => { if (typeof client.removeProject === "function") await client.removeProject(id); };
    return { paseo, createHelper: managedHelper(paseo, removeProject), close: () => client.close() };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}
