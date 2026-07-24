import { readFile } from "node:fs/promises";

const ALLOWED_DOMAINS = new Set(["hyperagent.com", ".hyperagent.com"]);
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export type CookiePair = Readonly<{ name: string; value: string }>;

function validatePair(name: string, value: string, lineNumber: number): CookiePair {
  if (!COOKIE_NAME.test(name)) {
    throw new Error(`Invalid cookie name on line ${lineNumber}`);
  }
  if (/[\r\n;]/.test(value)) {
    throw new Error(`Invalid cookie value on line ${lineNumber}`);
  }
  return { name, value };
}

/** Parse the tab-separated Chrome DevTools cookie table used by cookies.md. */
export function parseCookieTable(source: string): CookiePair[] {
  const pairs: CookiePair[] = [];
  const lines = source.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;

    const columns = line.split("\t");
    if (columns[0] === "Name" && columns[1] === "Value") continue;
    if (columns.length < 4) {
      throw new Error(`Invalid cookie table on line ${index + 1}: expected tab-separated columns`);
    }

    const [name, value, domain] = columns;
    if (!ALLOWED_DOMAINS.has(domain)) {
      throw new Error(`Invalid cookie domain on line ${index + 1}`);
    }
    pairs.push(validatePair(name, value, index + 1));
  }

  if (pairs.length === 0) {
    throw new Error("Cookie file does not contain any Hyperagent cookies");
  }
  return pairs;
}

export function serializeCookieHeader(pairs: readonly CookiePair[]): string {
  if (pairs.length === 0) throw new Error("No cookies to serialize");
  return pairs.map(({ name, value }) => `${name}=${value}`).join("; ");
}

export async function readCookieHeader(filePath: string): Promise<string> {
  const source = await readFile(filePath, "utf8");
  return serializeCookieHeader(parseCookieTable(source));
}
