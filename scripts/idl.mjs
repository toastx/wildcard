// Regenerates idl/deal.json from the program via anchor-lang's idl-build
// feature, without the anchor CLI.
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const out = execSync(
  "cargo test -p deal --features idl-build __anchor_private_print_idl -- --show-output --quiet --test-threads=1",
  { encoding: "utf8", env: { ...process.env, ANCHOR_IDL_BUILD_PROGRAM_PATH: "programs/deal" }, stdio: ["ignore", "pipe", "inherit"] },
);
const program = out.match(/--- IDL begin program ---\r?\n([\s\S]*?)\r?\n--- IDL end program ---/);
if (!program) throw new Error("no program IDL in cargo output");
const address = out.match(/--- IDL begin address ---\r?\n(.+?)\r?\n/);
if (!address) throw new Error("no program address in cargo output");
const idl = { ...JSON.parse(program[1]), address: JSON.parse(address[1]) };
// Events, with the types only they use, are printed one block each.
idl.events = [];
for (const [, json] of out.matchAll(/--- IDL begin event ---\r?\n([\s\S]*?)\r?\n--- IDL end event ---/g)) {
  const { event, types } = JSON.parse(json);
  idl.events.push(event);
  idl.types.push(...types.filter((t) => !idl.types.some((known) => known.name === t.name)));
}
// Type names carry their module path. Drop it, so moving a file keeps the IDL.
const json = JSON.stringify(idl, null, 2).replace(/"deal::(?:\w+::)+(\w+)"/g, '"deal::$1"');
writeFileSync("idl/deal.json", json + "\n");
console.log(`wrote idl/deal.json (${idl.instructions.length} instructions)`);
