// oxlint-disable effecttsgo/node-builtin-import -- Island provisioning copies package files before Effect services load.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Copies a pure-JS dependency shipped beside a scriptc binary into its island extraction. */
export const provisionIslandModule = (name: string): boolean => {
  const nodeModules = NodePath.resolve(import.meta.dirname, "..");
  const target = NodePath.join(nodeModules, name);
  if (NodeFS.existsSync(NodePath.join(target, "package.json"))) return true;
  const source = NodePath.join(NodePath.dirname(process.execPath), "island-deps", name);
  if (!NodeFS.existsSync(NodePath.join(source, "package.json"))) return false;
  NodeFS.rmSync(target, { recursive: true, force: true });
  NodeFS.cpSync(source, target, { recursive: true });
  return true;
};
