import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { envName, expandEnvRefs, missingEnvKeysNow as missingEnvKeys } from "../src/project/envfiles.js";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-env-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("missingEnvKeys", () => {
  it("is null without a template", async () => {
    expect(await missingEnvKeys(dir)).toBeNull();
  });

  it("lists template keys no env file (or configured env) defines", async () => {
    fs.writeFileSync(path.join(dir, ".env.example"), "# comment\nDATABASE_URL=\nexport STRIPE_KEY=sk_test\nAPI_URL=http://x\nGROUNDCONTROL_TEST_UNSET_ZZ=1\n");
    fs.writeFileSync(path.join(dir, ".env.local"), "DATABASE_URL=postgres://\n");
    expect(await missingEnvKeys(dir, { API_URL: "x" })).toEqual(["GROUNDCONTROL_TEST_UNSET_ZZ", "STRIPE_KEY"]);
  });

  it("notices when the .env file changes", async () => {
    fs.writeFileSync(path.join(dir, ".env.example"), "A=\n");
    expect(await missingEnvKeys(dir)).toEqual(["A"]);
    fs.writeFileSync(path.join(dir, ".env"), "A=1\n");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, ".env"), later, later);
    expect(await missingEnvKeys(dir)).toEqual([]);
  });
});

describe("env wiring", () => {
  it("names env vars after project ids", () => {
    expect(envName("my-api")).toBe("MY_API");
    expect(envName("weather.station-api")).toBe("WEATHER_STATION_API");
  });

  it("expands ${id.url|port|direct} and leaves unknown refs alone", () => {
    const lookup = (id: string) => (id === "api" ? { url: "https://api.localhost:8443", port: 4101, direct: "http://127.0.0.1:4101" } : null);
    expect(
      expandEnvRefs({ VITE_API: "${api.url}/v1", P: "${api.port}", D: "${api.direct}", X: "${nope.url}", Y: "plain $HOME" }, lookup),
    ).toEqual({ VITE_API: "https://api.localhost:8443/v1", P: "4101", D: "http://127.0.0.1:4101", X: "${nope.url}", Y: "plain $HOME" });
  });
});
