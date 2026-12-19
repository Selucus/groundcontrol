import fs from "node:fs";
import { DevdockClient, type EventSource } from "@devdock/shared";
import { parseConfig } from "./config/parse.js";
import { resolvePaths } from "./paths.js";

export interface ConnectInfo {
  baseUrl: string;
  token: string | null;
  apiPort: number;
  configFile: string;
  tokenFile: string;
}

/** Where core listens and the token to use, read from ~/.config/devdock. */
export function connectInfo(env: NodeJS.ProcessEnv = process.env): ConnectInfo {
  const paths = resolvePaths(env);
  let apiPort = 7777;
  try {
    const r = parseConfig(fs.readFileSync(paths.configFile, "utf8"));
    if (r.ok) apiPort = r.config.settings.apiPort;
  } catch {
    /* defaults */
  }
  if (env.DEVDOCK_API_PORT) apiPort = Number(env.DEVDOCK_API_PORT);
  let token: string | null = null;
  try {
    token = fs.readFileSync(paths.tokenFile, "utf8").trim() || null;
  } catch {
    /* not set up yet */
  }
  return { baseUrl: `http://127.0.0.1:${apiPort}`, token, apiPort, configFile: paths.configFile, tokenFile: paths.tokenFile };
}

export function clientFromEnv(source: EventSource): { client: DevdockClient; info: ConnectInfo } {
  const info = connectInfo();
  if (!info.token) {
    throw new Error(`No Devdock token at ${info.tokenFile}. Run \`devdock setup\` first.`);
  }
  return { client: new DevdockClient({ baseUrl: info.baseUrl, token: info.token, source }), info };
}
