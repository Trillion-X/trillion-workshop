// tools/ui/show/living-face/blink.mjs
// The blink weight at time t: 0 eyes open, 1 shut, on a timeline that starts at first_sec and repeats every
// interval_sec, each blink lasting duration_sec. Pure, with no Node API, so the render and the stage page share it.
export function blinkWeight(t, { first_sec, interval_sec, duration_sec }) {
  if (t < first_sec) return 0;
  const phase = (t - first_sec) % interval_sec;
  if (phase > duration_sec) return 0;
  return 1 - Math.abs((2 * phase) / duration_sec - 1);
}
