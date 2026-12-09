// Asks the calibration gate whether it would accept a calibration report, for the judge the report was made with.
//
//   node scripts/gate-check.ts <calibration.json> <rubric.md> [--min-tpr 0.8] [--min-tnr 0.8]
//
// Recorded reports (calibrate --verdicts) are allowed here, as with judge.require_calibration.allow_recorded, so
// the answer is about the report's numbers. Exit 0 when the gate would accept it, 1 when it would refuse it.
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { loadCalibrationGate } from "../src/calibrate/gate.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "min-tpr": { type: "string" }, "min-tnr": { type: "string" } },
});
const [reportPath, rubricPath] = positionals;
if (reportPath === undefined || rubricPath === undefined) {
  process.stderr.write("usage: node scripts/gate-check.ts <calibration.json> <rubric.md> [--min-tpr 0.8] [--min-tnr 0.8]\n");
  process.exit(2);
}
const report = JSON.parse(readFileSync(reportPath, "utf8")) as { judge?: { id?: unknown } };
const judgeId = typeof report.judge?.id === "string" ? report.judge.id : "";
const req = {
  path: basename(reportPath),
  allowRecorded: true,
  ...(values["min-tpr"] === undefined ? {} : { minTpr: Number(values["min-tpr"]) }),
  ...(values["min-tnr"] === undefined ? {} : { minTnr: Number(values["min-tnr"]) }),
};
const answer = loadCalibrationGate(req, dirname(reportPath)).check({ text: readFileSync(rubricPath, "utf8") }, judgeId);
process.stdout.write(answer.ok ? "accepted\n" : `refused: ${answer.reason}\n`);
process.exit(answer.ok ? 0 : 1);
