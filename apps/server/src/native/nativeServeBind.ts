const DEFAULT_PORT = 13773;

export const NATIVE_SERVE_VALUE_FLAGS = [
  "--base-dir",
  "--host",
  "--port",
  "--mode",
  "--dev-url",
  "--log-level",
] as const;

export const NATIVE_SERVE_BOOL_FLAGS = ["--no-browser", "--no-open", "--lan"] as const;

const envFlag = (value: string | undefined): boolean => {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
};

const parsePort = (value: string | undefined): number | undefined => {
  if (value === undefined || value.length === 0) return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return port;
};

export const canRunServeNatively = (args: ReadonlyArray<string>): boolean => {
  const values = new Set<string>(NATIVE_SERVE_VALUE_FLAGS);
  const bools = new Set<string>(NATIVE_SERVE_BOOL_FLAGS);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined || !arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (values.has(name)) {
      if (eq < 0) index++;
      continue;
    }
    if (bools.has(name)) continue;
    return false;
  }
  return true;
};

export const resolveNativeServeBind = (input: {
  readonly hostFlag?: string | undefined;
  readonly portFlag?: string | undefined;
  readonly lanFlag?: boolean | undefined;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly host: string; readonly port: number } => {
  const env = input.env ?? process.env;
  const host =
    input.hostFlag ??
    (env.T3CODE_HOST !== undefined && env.T3CODE_HOST.length > 0
      ? env.T3CODE_HOST
      : envFlag(env.T3CODE_LAN) || input.lanFlag === true
        ? "0.0.0.0"
        : "127.0.0.1");
  const port = parsePort(input.portFlag) ?? parsePort(env.T3CODE_PORT) ?? DEFAULT_PORT;
  return { host, port };
};
