// oxlint-disable -- benchmark validation utility, not product code
import * as NodeFS from "node:fs";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

const [schemaPath, resultPath] = process.argv.slice(2);
if (!schemaPath || !resultPath) {
  throw new Error("usage: validate-matrix.ts <schema.json> <result.json>");
}

const schema = JSON.parse(NodeFS.readFileSync(schemaPath, "utf8"));
const result = JSON.parse(NodeFS.readFileSync(resultPath, "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);
if (!validate(result)) {
  console.error(JSON.stringify(validate.errors, null, 2));
  process.exit(1);
}
console.log(`valid ${resultPath} schemaVersion=${result.schemaVersion}`);
