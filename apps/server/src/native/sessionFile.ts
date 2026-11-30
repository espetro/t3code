// @effect-diagnostics nodeBuiltinImport:off -- Path helper binds node:path directly.
import * as NodePath from "node:path";

export const sqlitePath = (baseDir: string) => NodePath.join(baseDir, "userdata", "statev2.sqlite");
