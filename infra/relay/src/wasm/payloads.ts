// Host loader for the payloads wasm reactor: instantiates the module with the
// WASI shim, then exposes typed wrappers that marshal strings across the memory
// boundary. Pure probe wiring — the wasm path is opt-in and measured against
// the TypeScript implementation it mirrors.
import { createWasiShim } from "./wasiShim.ts";

interface PayloadsApi extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  payloads_init: () => void;
  payloads_reset: () => void;
  payloads_truncate: (
    inPtr: number,
    inLen: number,
    maxLength: number,
    outPtrSlot: number,
    outLenSlot: number,
  ) => void;
  payloads_sanitize_apns: (
    inPtr: number,
    inLen: number,
    outPtrSlot: number,
    outLenSlot: number,
  ) => void;
  scriptc_alloc: (size: number) => number;
  scriptc_free: (ptr: number) => void;
}

export interface PayloadsWasm {
  truncateText: (value: string, maxLength: number) => string;
  sanitizeApnsPayloadJson: (json: string) => string;
}

export async function instantiatePayloadsWasm(moduleBytes: BufferSource): Promise<PayloadsWasm> {
  let memory: WebAssembly.Memory;
  const shim = createWasiShim(() => memory);
  let api: PayloadsApi;
  const compiled = await WebAssembly.compile(moduleBytes);
  const instance = await WebAssembly.instantiate(compiled, {
    ...shim,
    scriptc: {
      panic: (ptr: number, len: number) => {
        const bytes = new Uint8Array(api.memory.buffer, ptr, len);
        throw new Error(`payloads wasm panic: ${new TextDecoder().decode(bytes)}`);
      },
    },
  });
  api = instance.exports as unknown as PayloadsApi;
  memory = api.memory;
  // WASI command initialization does not apply to reactors; the profile init
  // symbol reevaluates module state.
  api.payloads_init();

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const callStringExport = (
    fn: (inPtr: number, inLen: number, outPtrSlot: number, outLenSlot: number) => void,
    input: string,
  ): string => {
    const inputBytes = encoder.encode(input);
    const inPtr = api.scriptc_alloc(inputBytes.length);
    const slotsPtr = api.scriptc_alloc(8);
    try {
      new Uint8Array(api.memory.buffer, inPtr, inputBytes.length).set(inputBytes);
      fn(inPtr, inputBytes.length, slotsPtr, slotsPtr + 4);
      const view = new DataView(api.memory.buffer);
      const resPtr = view.getUint32(slotsPtr, true);
      const resLen = view.getUint32(slotsPtr + 4, true);
      return decoder.decode(new Uint8Array(api.memory.buffer, resPtr, resLen));
    } finally {
      api.scriptc_free(inPtr);
      api.scriptc_free(slotsPtr);
    }
  };

  return {
    truncateText: (value, maxLength) =>
      callStringExport(
        (inPtr, inLen, outPtrSlot, outLenSlot) =>
          api.payloads_truncate(inPtr, inLen, maxLength, outPtrSlot, outLenSlot),
        value,
      ),
    sanitizeApnsPayloadJson: (json) =>
      callStringExport(
        (inPtr, inLen, outPtrSlot, outLenSlot) =>
          api.payloads_sanitize_apns(inPtr, inLen, outPtrSlot, outLenSlot),
        json,
      ),
  };
}
