/** Native front door: never hand an unauthenticated caller to the fallback. */

export const allowFallbackHttp = (authorized: boolean): boolean => authorized;

export const allowFallbackWebSocket = (input: {
  readonly authorized: boolean;
  readonly isFallbackTicket: boolean;
  readonly fallbackActive: boolean;
  readonly hasNativeTicket: boolean;
}): boolean =>
  input.authorized && (input.isFallbackTicket || (input.fallbackActive && !input.hasNativeTicket));

export const hasNodeOrchestrationProjection = (
  projectCount: number,
  threadCount: number,
): boolean => projectCount > 0 || threadCount > 0;
