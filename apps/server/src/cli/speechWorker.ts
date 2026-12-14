import * as Effect from "effect/Effect";
import { Argument, Command } from "effect/cli";

export const speechWorkerCommand = Command.make("__speech-worker", {
  mode: Argument.Literals("mode", ["discover", "model", "synthesis"]),
  moduleUrl: Argument.String("module-url").pipe(Argument.optional),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ mode, moduleUrl }) =>
    // Lazy like claudeHistoryCommand: an interrupt during the import never
    // starts the worker, and compiled binaries skip the speech module graph
    // until the subcommand actually runs.
    Effect.promise(() =>
      mode === "synthesis"
        ? import("../speech/localSynthesisWorker.ts").then(({ runLocalSynthesisWorker }) =>
            runLocalSynthesisWorker(),
          )
        : import("../speech/native.ts").then(({ runNativeSpeechWorker }) =>
            runNativeSpeechWorker(mode, moduleUrl._tag === "Some" ? moduleUrl.value : undefined),
          ),
    ),
  ),
);
