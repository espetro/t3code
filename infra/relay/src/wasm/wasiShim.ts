// Minimal WASI Preview 1 shim for hosts that supply no WASI imports (workerd,
// browsers). Covers exactly the import surface of scriptc wasm reactors built
// from pure modules: no filesystem, empty environment, clock from Date.now.
// fd_write discards output; the modules here never print.

const ERRNO_SUCCESS = 0;

export function createWasiShim(memory: () => WebAssembly.Memory) {
  const writeUint32 = (ptr: number, value: number) => {
    new DataView(memory().buffer).setUint32(ptr, value >>> 0, true);
  };
  return {
    wasi_snapshot_preview1: {
      args_get: () => ERRNO_SUCCESS,
      args_sizes_get: (argcPtr: number, argvBufSizePtr: number) => {
        writeUint32(argcPtr, 0);
        writeUint32(argvBufSizePtr, 0);
        return ERRNO_SUCCESS;
      },
      environ_get: () => ERRNO_SUCCESS,
      environ_sizes_get: (countPtr: number, bufSizePtr: number) => {
        writeUint32(countPtr, 0);
        writeUint32(bufSizePtr, 0);
        return ERRNO_SUCCESS;
      },
      clock_time_get: (_clockId: number, _precision: number, resultPtr: number) => {
        const view = new DataView(memory().buffer);
        const nanos = BigInt(Date.now()) * 1_000_000n;
        view.setBigUint64(resultPtr, nanos, true);
        return ERRNO_SUCCESS;
      },
      fd_close: () => ERRNO_SUCCESS,
      fd_fdstat_get: (_fd: number, statPtr: number) => {
        new DataView(memory().buffer).setUint8(statPtr, 2);
        return ERRNO_SUCCESS;
      },
      fd_fdstat_set_flags: () => ERRNO_SUCCESS,
      fd_prestat_get: (_fd: number, prestatPtr: number) => {
        new DataView(memory().buffer).setUint8(prestatPtr, 0);
        writeUint32(prestatPtr + 4, 0);
        return ERRNO_SUCCESS;
      },
      fd_prestat_dir_name: () => ERRNO_SUCCESS,
      fd_read: (_fd: number, _iovecsPtr: number, _iovecsLen: number, readPtr: number) => {
        writeUint32(readPtr, 0);
        return ERRNO_SUCCESS;
      },
      path_open: () => 44,
      fd_seek: () => ERRNO_SUCCESS,
      fd_write: (fd: number, iovecsPtr: number, iovecsLen: number, writtenPtr: number) => {
        const view = new DataView(memory().buffer);
        let written = 0;
        for (let i = 0; i < iovecsLen; i++) {
          written += view.getUint32(iovecsPtr + i * 8 + 4, true);
        }
        writeUint32(writtenPtr, written);
        return ERRNO_SUCCESS;
      },
      proc_exit: (code: number) => {
        throw new Error(`wasi proc_exit(${code})`);
      },
    },
  };
}
