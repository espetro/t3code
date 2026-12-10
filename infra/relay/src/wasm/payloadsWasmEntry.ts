// Reactor entry for the payloads wasm module. Exports scalar/string-ABI wrappers
// around the pure sanitization logic; structured values cross as JSON strings.
import {
  sanitizeApnsNotificationPayload,
  truncateText,
} from "../agentActivity/agentActivityPayloads.ts";

export { truncateText };

export function sanitizeApnsPayloadJson(json: string): string {
  return JSON.stringify(sanitizeApnsNotificationPayload(JSON.parse(json)));
}
