// How well does the checker do on the test sentences in eval/checker/?
//
//   node tools/eval_checker.mjs            what is caught, what is missed, false alarms
//
// It runs the contribution tool's live checker (tools/contribute/checker.js with
// data/checks.js) on every sentence with a mistake and on its corrected form.
// Exit code 1 when a corrected sentence is flagged, or when a rule named in
// rule_ids no longer fires: that is something that worked and broke.
//
// Only the split "test" says how good the checker is. The rules were written
// with the "dev" sentences in view, so those only show that nothing broke.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const checker = createRequire(import.meta.url)(join(root, "tools/contribute/checker.js"));
const sandbox = { window: {} };
vm.runInNewContext(readFileSync(join(root, "tools/contribute/data/checks.js"), "utf8"), sandbox);
const P = checker.prepare(sandbox.window.CONTRIB_CHECKS);
const findings = (text) => checker.check(text, P).map((f) => f.id);

const file = process.argv[2] || join(root, "eval/checker/sentences.tsv");
const [head, ...lines] = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => l.split("\t"));
const rows = lines.map((l) => Object.fromEntries(head.map((h, i) => [h, l[i] ?? ""]))).filter((r) => r.status !== "deprecated");

const broken = [], total = {}, caught = {}, missed = [];
for (const r of rows) {
  const found = findings(r.text), alarms = findings(r.expected), wanted = r.rule_ids ? r.rule_ids.split("; ") : [];
  total[r.split] = (total[r.split] || 0) + 1;
  if (found.length) caught[r.split] = (caught[r.split] || 0) + 1; else missed.push(`${r.id} ${r.text}`);
  if (alarms.length) broken.push(`${r.id}: false alarm on the corrected sentence ${JSON.stringify(r.expected)}: ${alarms.join(", ")}`);
  for (const id of wanted) if (!found.includes(id)) broken.push(`${r.id}: ${id} no longer fires on ${JSON.stringify(r.text)}`);
  if (found.length && !wanted.length) broken.push(`${r.id}: now caught by ${found.join(", ")}; write that in rule_ids`);
}

for (const split of ["test", "dev"]) {
  if (total[split]) console.log(`${split}: ${caught[split] || 0} of ${total[split]} mistakes caught${split === "dev" ? " (rules were written from these sentences)" : ""}`);
  else if (split === "test") console.log("test: no sentences yet, so there is no catch rate to report");
}
if (missed.length) console.log("missed:\n  " + missed.join("\n  "));
if (broken.length) { console.log("\n" + broken.join("\n")); process.exit(1); }
console.log(`false alarms: 0 on ${rows.length} corrected sentences`);
