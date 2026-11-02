// Economy's founder decisions (docs/templates/decisions.md), one line each: flipping one later is a one-line change.

/** Decision 5: coin flip and slots are on in a new server, with virtual coins only. Staff turn them off in /settings. */
export const CASINO_ON = true;

/**
 * Decisions 9 and 10: coins never buy what costs real money (Nitro, gift cards, Robux, crypto), and game currency sold
 * for money is refused (shop.ts checks every new item). Items inside a game the server plays are fine ("a sword in our
 * Roblox game"). false refuses those too.
 */
export const IN_GAME_ITEMS_OK = true;
