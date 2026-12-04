/**
 * How a changed digit turns over, from the change (seconds). Fitted per frame on alert-t1 with
 * opacity, blur and scale apart (`scripts/fidelity/alert-tracks.py`, judge round 4, finding 3):
 *
 * - the old digit shrinks to `outScale` and blurs to `blurPerEm` over `outShrink` (frames 261 to
 *   266: scale 0.8 to 0.7, blur 2.7 to 3.3 pt on screen), staying bright, then fades out over
 *   `outFade`;
 * - the new one starts `inDelay` after the change (frame 267), small and soft: it fades in fast
 *   over `inFade`, grows from `inScale` over `inGrow` and sharpens linearly over `inSharpen`
 *   (scale 0.75, blur 3.3 pt at 268; scale 1, blur 0.67 pt at 280; sharp by 287).
 *
 * Blur is set before the scale, so the on-screen blur is the filter's times the scale. Unchanged
 * digits stay put.
 */
export const numberMotion = {
  /** Seconds the incoming digit waits; its windows below count from there. */
  inDelay: 0.2,
  /** Peak blur filter in px per px of font size (on screen, times the digit's scale). */
  blurPerEm: 0.14,
  outShrink: [0.03, 0.21],
  /** Scale the outgoing digit shrinks to. */
  outScale: 0.7,
  outFade: [0.19, 0.26],
  /** Scale the incoming digit grows from. */
  inScale: 0.72,
  inGrow: [0, 0.25],
  // Round 21 (r20a finding 7, r19b, r18a at 0.25x): iOS's "3" goes from unreadable to clear over 4
  // to 5 frames (alert-t1, t2, t9: reads as 3 at -0.49, 0.00, 0.40, 0.65, 0.77 on t1 from +20 frames
  // after the shape starts), the web's over about 1.5 (0.03, 0.76, 0.88). When it first reads was
  // already inside the takes' spread (t2 to t9: 266.1 to 268.6, the web 266.7 on t1's timeline);
  // a slower, linear fade keeps that and is inside the spread on 6 of 7 frames, from 2.
  inFade: [0, 0.16],
  /** Ease-out power of the incoming fade: 1 is linear, higher front-loads it. */
  inFadeEase: 1,
  inSharpen: [0, 0.28],
  /** How far a digit travels as it turns over, in em (counting up comes from below). 0 on iOS 27. */
  roll: 0,
  /**
   * Seconds of the quick crossfade a place gets when its value changes again before its last turn
   * has ended (a value updated faster than a turn lasts). The digit in flight fades out from where
   * it is, and the new one fades in sharp at full size, instead of a second blur starting over the
   * first: a value fed faster than a turn lasts would otherwise stay blurred.
   */
  retarget: 0.12,
} as const satisfies Record<string, number | readonly [number, number]>;
