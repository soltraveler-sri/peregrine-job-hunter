export * from "./types";
export * from "./deterministic";
export * from "./model.server";

import type { RouterContext, SteeringRoute } from "./types";
import { routeDeterministic } from "./deterministic";
import { routeWithModel } from "./model.server";

export async function routeSteeringIntent(
  utterance: string,
  ctx: RouterContext,
): Promise<SteeringRoute> {
  return routeDeterministic(utterance, ctx) ?? routeWithModel(utterance, ctx);
}
