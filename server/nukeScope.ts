/**
 * What a Nuke detonation resets (WIPE) and what it leaves alone (KEEP). Every table the server creates must be in exactly
 * one list (tests/nuke.test.ts enforces this), so a new feature can't silently survive or silently get wiped.
 *
 * WIPE = per-player progress: emptying the table puts every account back in new-player state (a missing row is how the
 * game already represents a player who never started that activity). Each wiped table is copied into a backup schema
 * first, in the same transaction, so the wipe is fully restorable.
 *
 * KEEP = accounts and logins, moderation/admin data, the request board, chat, the city government (mayor, laws, treasury,
 * civic buildings), world market data (stock prices, price index), boot/migration markers and the nuke log + backups.
 * Tables that exist in the database but are in neither list are KEPT (fail safe) and named in the nuke log.
 */
export const NUKE_WIPE_TABLES = [
  // wallet + ledger
  'casino_players', 'wallet_transactions',
  // chess / arcade / casino progress, ratings and leaderboards
  'leaderboard', 'checkers_leaderboard', 'conquest_leaderboard', 'conquest_snapshots', 'chess_move_stats', 'room_snapshots',
  'arena_players', 'solitro_players', 'loot_match_daily', 'loot_match_scores', 'race_entries', 'race_laps', 'cigarette_buff',
  // player stats, skills, location, playtime, reports
  'player_skills', 'player_playtime', 'player_location', 'daily_reports', 'networth_history',
  // items, skins, inventories, storage, logistics
  'inventory_items', 'item_events', 'home_inventory', 'home_layout', 'building_inv', 'loc_stock', 'autosell_cfg', 'warehouse_sales',
  'freight_shipments', 'freight_arrivals', 'truck_owned', 'car_owned', 'fleet_owned', 'fleet_upkeep', 'trailer_lots',
  // real estate + businesses
  'properties', 'property_income', 'property_tax', 'property_trades', 'carbon_tax_arrears',
  'estate_players', 'estate_rigs', 'estate_sites', 'factory_v2', 'westchud_mill_jobs', 'westchud_ranches',
  'fortmc_state', 'fortmc_leases', 'fortmc_daily', 'chudbai_state', 'chudbai_leases', 'chudbai_daily',
  // farming, fishing, kitchens
  'farm_tiles', 'farm_soil', 'farm_fert', 'farm_machines', 'farm_upgrades', 'farm_auto', 'farm_daily', 'farm_templates',
  'fish_catches', 'fish_daily', 'fish_gear', 'fish_gear_equipped', 'fish_auto',
  'kitchen_cooks', 'kitchen_daily', 'kitchen_dishes', 'kitchen_fillets', 'kitchen_fish_used', 'kitchen_harvests',
  // mining
  'mine_items', 'mine_carried', 'mine_banks', 'mine_daily', 'mine_depth', 'mine_factories', 'mine_gear', 'mine_gear_equipped',
  'mine_jobs', 'mine_sales', 'mine_tools', 'mine_tool_equipped', 'mine_backpack_upgrades', 'mine_raid_rolls',
  // employment, co-op projects, contracts, weekly event
  'employ_workers', 'employ_log', 'coop_donations', 'coop_deliveries', 'coop_claims', 'supply_contracts', 'sc_events',
  'wev_claims', 'wev_contrib', 'wev_refs',
  // space program
  'space_contracts', 'space_contract_payouts', 'space_designs', 'space_launches', 'space_mappers', 'space_satellites',
  'space_science', 'space_survey', 'space_tech',
  // stocks owned by players, market, trades
  'stock_holdings', 'stock_trades', 'stk_fund_units', 'stk_options', 'stk_shorts', 'stk_portfolio_snap',
  'market_listings', 'market_stack_listings', 'market_requests', 'market_sales', 'trade_offers',
  // auctions bids (lots are the city's schedule), vanity + patronage purchases
  'auction_bids', 'vanity_titles', 'vanity_liveries', 'vanity_shouts', 'patronage_grants',
] as const;

export const NUKE_KEEP_TABLES = [
  // accounts, logins, preferences, alt detection
  'players', 'player_sessions', 'player_settings', 'account_seen',
  // moderation + admin
  'jail', 'arena_flags', 'admin_popups', 'launch_seen', 'backtax_admin_credit_gate',
  // request board, chat
  'change_requests', 'change_request_votes', 'change_request_endorsements', 'chat_messages',
  // city government + civic
  'city_buildings', 'city_projects', 'city_policies', 'city_levers', 'city_riot', 'city_approval', 'city_recalls',
  'city_recall_votes', 'city_treasury', 'city_treasury_ledger',
  'mayor_terms', 'mayor_votes', 'mayor_candidates', 'mayor_successions', 'mayor_actions', 'mayor_rates', 'mayor_rate_days',
  'mayor_bills', 'mayor_bill_drafts', 'mayor_bill_events', 'mayor_bill_review', 'mayor_bill_counter',
  // world market + economy history
  'stock_prices', 'stock_history', 'stock_meta', 'stock_news', 'stock_news_key', 'stk_claims', 'price_index', 'house_cap_index',
  'daily_economy', 'wealth_tax_days', 'chudbai_gold_px', 'auction_lots', 'race_paid',
  // boot / migration markers
  'inv_fence', 'loc_migrations', 'property_income_activation',
  // the nuke's own log
  'nuke_events', 'nuke_restores',
] as const;

const WIPE = new Set<string>(NUKE_WIPE_TABLES);
export const isWipeTable = (t: string) => WIPE.has(t);
