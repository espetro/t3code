import * as Context from "effect/Context";

import type { ClaudeAgentSdkQueryRunnerShape } from "./ClaudeAdapterV2.ts";

export class ClaudeAgentSdkQueryRunner extends Context.Service<
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerShape
>()("t3/orchestration-v2/Adapters/ClaudeAdapterV2/ClaudeAgentSdkQueryRunner") {}
