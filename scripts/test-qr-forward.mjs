// Unit test for the ticket-field parser used by the instant-QR forward (src/lib/gt/flotthive.ts).
// esbuild-bundles the TS and drives parseTicketFields with valid and invalid shapes.
// Run: node scripts/test-qr-forward.mjs
import * as esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = `export * from ${JSON.stringify(path.join(ROOT, "src/lib/gt/flotthive.ts"))};`;
const built = await esbuild.build({
  stdin: { contents: entry, resolveDir: ROOT, sourcefile: "entry.ts", loader: "ts" },
  bundle: true, write: false, format: "esm", platform: "node", target: "node22",
});
const lib = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const { parseTicketFields } = lib;

let pass = 0, fail = 0;
const assert = (c, m) => (c ? pass++ : (fail++, console.log(`FAIL: ${m}`)));

const token = "a".repeat(40); // 40 hex chars

// valid app.flotthive.com url
let r = parseTicketFields({ ticket_token: token, ticket_url: `https://app.flotthive.com/t/${token}` });
assert(r.ticketToken === token && r.ticketUrl === `https://app.flotthive.com/t/${token}`, "valid app.flotthive.com url accepted");

// valid hive.flottwomenscircle.com url
r = parseTicketFields({ ticket_token: token, ticket_url: `https://hive.flottwomenscircle.com/t/${token}` });
assert(r.ticketToken === token && r.ticketUrl === `https://hive.flottwomenscircle.com/t/${token}`, "valid hive url accepted");

// bad token (not 40 hex)
r = parseTicketFields({ ticket_token: "nothex", ticket_url: `https://app.flotthive.com/t/nothex` });
assert(Object.keys(r).length === 0, "bad token rejected");

// bad prefix
r = parseTicketFields({ ticket_token: token, ticket_url: `https://evil.example.com/t/${token}` });
assert(Object.keys(r).length === 0, "bad url prefix rejected");

// url does not contain the token
r = parseTicketFields({ ticket_token: token, ticket_url: `https://app.flotthive.com/t/${"b".repeat(40)}` });
assert(Object.keys(r).length === 0, "url not containing token rejected");

// non-object
assert(Object.keys(parseTicketFields(null)).length === 0, "null rejected");
assert(Object.keys(parseTicketFields("string")).length === 0, "string rejected");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
