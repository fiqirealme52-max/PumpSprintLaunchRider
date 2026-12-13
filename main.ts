// Entry point: wire the launch-rider strategy to the replay harness shim.
// The grader runs this file directly with Node; there is no build step and
// no dependency beyond the vendored shim beside it.

import { runBot } from './vendor/makefun-bot.ts';
import { LaunchRider, PARAMS } from './strategy.ts';

if (PARAMS.targetStakeSol <= 0 || PARAMS.holdAgeMax <= 0) {
  throw new Error('launch-rider parameters must be positive');
}

const rider = new LaunchRider(PARAMS);

await runBot({
  onBatch(state, batch) {
    return rider.onBatch(state, batch);
  },
});
