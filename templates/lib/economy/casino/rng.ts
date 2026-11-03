// The casino's one source of chance. Math.random is fine for coins that have no value (bots get no crypto-strength
// random numbers). Tests swap this file for one with fixed draws.

/** A number from 0 (included) to 1 (not). */
export function random(): number {
  return Math.random();
}
