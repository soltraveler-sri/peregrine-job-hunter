import { registerAdapter, getAdapter, listAdapters } from "./registry";
import {
  registerFeedAdapter,
  getFeedAdapter,
  listFeedAdapters,
} from "./feed-registry";
import { greenhouseAdapter } from "./greenhouse";
import { leverAdapter } from "./lever";
import { ashbyAdapter } from "./ashby";
import { breezyAdapter } from "./breezy";
import { smartrecruitersAdapter } from "./smartrecruiters";
import { workdayAdapter } from "./workday";
import { theirstackAdapter } from "./theirstack";
import { hiringcafeAdapter } from "./hiringcafe";
import { jobicyAdapter } from "./jobicy";
import { remoterocketshipAdapter } from "./remoterocketship";

/**
 * Adapter registration (docs/history/DESIGN.md §5, DESIGN-V2 §5.1). Import this module (not
 * ./registry) anywhere the full adapter set is needed; registration happens
 * once. Board adapters (greenhouse/lever/ashby) and feed adapters (theirstack)
 * live in parallel registries keyed by id.
 */

let registered = false;

export function ensureAdaptersRegistered(): void {
  if (registered) return;
  registerAdapter(greenhouseAdapter);
  registerAdapter(leverAdapter);
  registerAdapter(ashbyAdapter);
  registerAdapter(breezyAdapter);
  registerAdapter(smartrecruitersAdapter);
  registerAdapter(workdayAdapter);
  ensureFeedAdaptersRegistered();
  registered = true;
}

let feedsRegistered = false;

export function ensureFeedAdaptersRegistered(): void {
  if (feedsRegistered) return;
  registerFeedAdapter(theirstackAdapter);
  registerFeedAdapter(hiringcafeAdapter);
  registerFeedAdapter(jobicyAdapter);
  registerFeedAdapter(remoterocketshipAdapter);
  feedsRegistered = true;
}

ensureAdaptersRegistered();

export { getAdapter, listAdapters, getFeedAdapter, listFeedAdapters };
export {
  greenhouseAdapter,
  leverAdapter,
  ashbyAdapter,
  breezyAdapter,
  smartrecruitersAdapter,
  workdayAdapter,
  theirstackAdapter,
  hiringcafeAdapter,
  jobicyAdapter,
  remoterocketshipAdapter,
};
