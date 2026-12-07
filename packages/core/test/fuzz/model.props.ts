// The same engine properties, run on the fuzz model (model.ts): proves the harness end to end without core.
import { engineProps } from "./engine.props.ts";
import { createModelEngine } from "./model.ts";

export const modelStats = engineProps("model-", createModelEngine);
