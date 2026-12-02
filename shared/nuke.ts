/**
 * The Nuke: a 500,000,000-chip purchase that resets every player's progress to a brand-new account.
 * Accounts, logins, settings, the city government, the request board, chat and the changelog stay.
 * The server snapshots every table it resets before wiping, so a wipe can be rolled back by an admin.
 */
export const NUKE_PRICE = 500_000_000;
/** The buyer must type this word exactly (case-sensitive, surrounding spaces ignored). */
export const NUKE_CONFIRM_WORD = 'NUKE';
/** Time between the purchase and the detonation (everyone sees the countdown). */
export const NUKE_COUNTDOWN_MS = 20_000;
/** How long after a detonation the "world was reset" banner keeps showing to returning players. */
export const NUKE_AFTERMATH_MS = 24 * 60 * 60_000;

export const nukeConfirmed = (typed: unknown): boolean => typeof typed === 'string' && typed.trim() === NUKE_CONFIRM_WORD;

/** Player-facing summary of what a detonation resets and keeps (the server's exact table lists live in server/nukeScope.ts). */
export const NUKE_RESETS = [
  'Chips and the wallet history (everyone restarts with new-player chips)',
  'Houses, farms, ranches, properties, businesses, factories and rigs',
  'Items, skins, inventories, warehouses, trucks, cars, boats and jets',
  'Mines, fishing, kitchens, space program, employees and contracts',
  'Stock holdings, options, market listings and trade offers',
  'Leaderboards, ratings, skills, play stats and vanity titles',
];
export const NUKE_KEEPS = [
  'Your account name, password and settings',
  'The city government: mayor, laws, treasury and civic buildings',
  'Stock prices and the price index',
  'The request board, chat and the changelog',
];

export interface NukeStatusView {
  /** A nuke is in the air right now. */
  live: { id: string; by: string; armedAt: number; detonateAt: number } | null;
  /** The most recent finished detonation, if it happened within NUKE_AFTERMATH_MS. */
  last: { id: string; by: string; at: number } | null;
  price: number;
  enabled: boolean;
  now: number;
}
