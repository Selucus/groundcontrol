import fs from "node:fs";
import { GroundControlClient, type EventSource } from "@groundcontrol/shared";
import { parseConfig } from "./config/parse.js";
import { resolvePaths, type GroundControlPaths } from "./paths.js";

export interface ConnectInfo {
  baseUrl: string;
  token: string | null;
  apiPort: number;
  configFile: string;
  tokenFile: string;
}

/** Where core listens and the token to use, read from ~/.config/groundcontrol. */
export function connectInfo(env: NodeJS.ProcessEnv = process.env): ConnectInfo {
  return connectInfoFor(resolvePaths(env), env);
}

/** connectInfo for a given set of paths (e.g. a Devdock-era install being migrated). */
export function connectInfoFor(paths: GroundControlPaths, env: NodeJS.ProcessEnv = process.env): ConnectInfo {
  let apiPort = 7777;
  try {
    const r = parseConfig(fs.readFileSync(paths.configFile, "utf8"));
    if (r.ok) apiPort = r.config.settings.apiPort;
  } catch {
    /* defaults */
  }
  if (env.GROUNDCONTROL_API_PORT) apiPort = Number(env.GROUNDCONTROL_API_PORT);
  let token: string | null = null;
  try {
    token = fs.readFileSync(paths.tokenFile, "utf8").trim() || null;
  } catch {
    /* not set up yet */
  }
  return { baseUrl: `http://127.0.0.1:${apiPort}`, token, apiPort, configFile: paths.configFile, tokenFile: paths.tokenFile };
}

export function clientFromEnv(source: EventSource): { client: GroundControlClient; info: ConnectInfo } {
  const info = connectInfo();
  if (!info.token) {
    throw new Error(`No Ground Control token at ${info.tokenFile}. Run \`gctl setup\` first.`);
  }
  return { client: new GroundControlClient({ baseUrl: info.baseUrl, token: info.token, source }), info };
}
