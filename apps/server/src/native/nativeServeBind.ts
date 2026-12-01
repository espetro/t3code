const DEFAULT_PORT = 13773;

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

export const resolveNativeServeBind = (input: {
  readonly hostFlag?: string | undefined;
  readonly portFlag?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly host: string; readonly port: number } => {
  const env = input.env ?? process.env;
  const host =
    input.hostFlag ??
    (env.T3CODE_HOST !== undefined && env.T3CODE_HOST.length > 0
      ? env.T3CODE_HOST
      : envFlag(env.T3CODE_LAN)
        ? "0.0.0.0"
        : "127.0.0.1");
  const port = parsePort(input.portFlag) ?? parsePort(env.T3CODE_PORT) ?? DEFAULT_PORT;
  return { host, port };
};
