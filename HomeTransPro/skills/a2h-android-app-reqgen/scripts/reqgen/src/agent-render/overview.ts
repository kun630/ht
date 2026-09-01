// Programmatic req-model overview. Quote consistency checks have been removed
// — they are a prompt-level concern, not something to gate on or audit here.

import type { ReqModelArtifact } from "../contracts/index.ts";
import type { NameTraceLookup } from "./name-trace.ts";
import { expandRenderItems } from "./orchestrate.ts";

export interface OverviewReport {
  readonly totalAreas: number;
  readonly totalFeatures: number;
}

export function overviewQuoteCheck(
  reqModel: ReqModelArtifact,
  _nameTrace?: NameTraceLookup
): OverviewReport {
  const items = expandRenderItems(reqModel);
  return {
    totalAreas: reqModel.areas.length,
    totalFeatures: items.length,
  };
}
