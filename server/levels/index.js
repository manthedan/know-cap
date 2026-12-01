import { LEVELS_01_06 } from "./patterns-01-06.js";
import { LEVELS_07_12 } from "./patterns-07-12.js";
import { spreadForCaptions } from "../../public/layout.js";

/**
 * Level graphs are authored on a compact grid. Before they are served, each level's baseline and
 * reference layouts get the smallest shared spread at which every wire caption fits on its own
 * wire (positions only — ids, config and wiring are untouched, so evaluation is unaffected).
 */
function withReadableLayout(level) {
  const [starterGraph, solutionGraph] = spreadForCaptions([level.starterGraph, level.solutionGraph]);
  return { ...level, starterGraph, solutionGraph };
}

export const ALL_LEVELS = [...LEVELS_01_06, ...LEVELS_07_12].map(withReadableLayout);
export const LEVEL_BY_ID = new Map(ALL_LEVELS.map((l) => [l.id, l]));

export function getLevel(id) {
  return LEVEL_BY_ID.get(id) || ALL_LEVELS[0];
}
