import {
  CRICKET_TOOL_DECLARATIONS,
  HISTORICAL_TOOL_DECLARATIONS,
  type GeminiFunctionDeclaration,
} from './cricketTools.js';

export type CricketIntent =
  | 'live_match'
  | 'season_stats'
  | 'historical_records'
  | 'player_stats'
  | 'team_stats'
  | 'match_results'
  | 'rules_general'
  | 'ambiguous_insufficient';

export interface IntentPlan {
  intent: CricketIntent;
  allowedToolNames: string[];
  allowedTools: GeminiFunctionDeclaration[];
  maxToolRounds: number;
  needsExternalResearch: boolean;
  cacheTtlSeconds: number;
  systemGuidance: string;
  requiredEvidence: string;
  missingDataGuidance: string;
}

const TOOL_BY_NAME = new Map<string, GeminiFunctionDeclaration>(
  [...CRICKET_TOOL_DECLARATIONS, ...HISTORICAL_TOOL_DECLARATIONS].map((t) => [t.name, t])
);

function pickTools(names: string[]): GeminiFunctionDeclaration[] {
  return names
    .map((n) => TOOL_BY_NAME.get(n))
    .filter((t): t is GeminiFunctionDeclaration => Boolean(t));
}

const RULES_GENERAL_RX =
  /\b(explain|what is|what are|define|difference between|how does|rules? of|law(?:s)? of|meaning of)\b.*\b(lbw|wide|no.?ball|free.?hit|powerplay|dls|duckworth|lewis|stern|follow.?on|super.?over|drs|yorker|bouncer|googly|doosra|reverse swing|hat.?trick|maiden|economy|strike rate|net run rate|nrr|test|odi|t20|t10|wicket|run.?out|stumped|catch|bye|leg.?bye|dead ball|innings|over|cricket)\b|\b(duckworth.?lewis|dls method|lbw rule|powerplay rules|no.?ball rule|wide rule)\b/i;

const HISTORICAL_RX =
  /\b(all.?time|in ipl history|ipl history|cricket history|test history|odi history|t20i? history|world cup history|ever in|most centuries|most hundreds|most 100s|most wickets in (?:ipl|test|odi|t20i?|cricket)(?: history)?|most runs in (?:ipl|test|odi|t20i?|cricket)(?: history)?|holds? (?:the )?(?:record|most)|highest individual score in history|19\d{2}|20[01]\d|world cup 201[0-9]|world cup 200[0-9]|ashes 202[0-3])\b/i;

const SEASON_STATS_RX =
  /\b(202[4-9]|this year|this season|current season|season.?wise|year.?by.?year|most runs in international|most wickets in international|leading run scorer|leading wicket taker|top \d+ (?:run|wicket|batter|bowler)|orange cap|purple cap|icc ranking|rankings?|standings|points table|highest (?:available )?run(?:s| totals?)?)\b/i;

const PLAYER_COMPARE_RX =
  /\b(compare|versus|vs\.?|better between|career\s+(?:(?:t20i?|odi|test|ipl)\s+)?(?:stats?|statistics)|batting average|bowling average|player profile|stats? for)\b/i;

const LIVE_MATCH_RX =
  /\b(current score|live score|currently live|live match(?:es)?|matches? (?:is|are) live|latest.*score.*this match|who is leading|who is batting|who is bowling|current batter|current bowler|on strike|last ball|latest ball|latest delivery|last over|previous over|recent commentary|recent overs|this match|this innings|target|required run rate|rrr|crr)\b/i;

const TEAM_STATS_RX =
  /\b(which teams are playing|team stats?|team statistics|win.?loss|head.?to.?head|matches? for (?:india|australia|england|pakistan|south africa|new zealand|sri lanka|bangladesh|west indies|afghanistan))\b/i;

const MATCH_RESULTS_RX =
  /\b(result(?:s)? of|who won|completed match(?:es)?|upcoming match(?:es)?|upcoming fixtures?|schedule|scorecard|match details?|series|tournament)\b/i;

const CRICKET_DOMAIN_RX =
  /\b(cricket|match|score|runs?|wickets?|overs?|innings?|batter|batsman|bowler|bowling|batting|team|player|series|tournament|cup|ipl|bbl|psl|cpl|ashes|t20|odi|test|dls|lbw|wide|no.?ball|kohli|rohit|sharma|bumrah|starc|cummins|root|smith|tendulkar|dhoni|babar|azam|fixture|standings|commentary|century|centuries|fifty|fifties|economy|strike rate|wicketkeeper|umpire|pitch|crease)\b/i;

/**
 * Deterministic, zero-API-cost cricket question router.
 * Selects the minimal relevant tool subset, bounded round limit, caching policy,
 * and answer-first instruction for each of the 8 supported question categories.
 */
export function classifyCricketIntent(
  prompt: string,
  options: { hasActiveMatchId?: boolean; hasHistoryDb?: boolean } = {}
): IntentPlan {
  const q = prompt.trim();
  const words = q.split(/\s+/).filter(Boolean);
  const hasMatch = Boolean(options.hasActiveMatchId);
  const hasHistory = Boolean(options.hasHistoryDb);

  // 0. Active match-specific live questions take priority even if a year like "2026" is mentioned
  if (hasMatch && /\b(this match|this innings|current score|latest.*score|last over|previous over|last ball|latest ball|who is batting|who is bowling|current batter|current bowler)\b/i.test(q)) {
    const names = ['getLiveScore', 'getMatchDetails', 'getRecentCommentary'];
    return {
      intent: 'live_match',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 2,
      needsExternalResearch: false,
      cacheTtlSeconds: 0,
      requiredEvidence: 'Fresh Krikbuzz D1 match state, live score, or recent deliveries.',
      systemGuidance: [
        'INTENT: Live match information.',
        'Lead directly with the current status, score, overs, and teams from Krikbuzz D1 tools.',
        'Clearly distinguish simulated demo matches from real synced/admin matches.',
      ].join('\n'),
      missingDataGuidance: 'No live match data is currently available in the Krikbuzz database.',
    };
  }

  // 1. Rules & general cricket knowledge (0 tools, fast 1-call answer, cacheable)
  if (
    RULES_GENERAL_RX.test(q) &&
    !hasMatch &&
    !HISTORICAL_RX.test(q) &&
    !SEASON_STATS_RX.test(q) &&
    !PLAYER_COMPARE_RX.test(q)
  ) {
    const names: string[] = [];
    return {
      intent: 'rules_general',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 1,
      needsExternalResearch: false,
      cacheTtlSeconds: 300,
      requiredEvidence: 'General cricket laws/terminology (no live DB records required).',
      systemGuidance: [
        'INTENT: Cricket rules & general knowledge.',
        'Start directly with a clear, concise answer. Use bullet points or a short formula/table only when it improves clarity.',
        'Do NOT add unnecessary disclaimers about missing database records.',
      ].join('\n'),
      missingDataGuidance: '',
    };
  }

  // 2. Historical / all-time cricket records
  if (HISTORICAL_RX.test(q) && !/\bseason.?wise|year.?by.?year\b/i.test(q)) {
    const names = hasHistory
      ? ['getHistoricalRecords', 'getHistoricalPlayerStats']
      : [];
    return {
      intent: 'historical_records',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: hasHistory ? 2 : 1,
      needsExternalResearch: !hasHistory,
      cacheTtlSeconds: hasHistory ? 60 : 120,
      requiredEvidence: hasHistory
        ? 'Cricsheet historical database (2001-2026) via read-only historical tools.'
        : 'Verified external historical dataset / Google Search grounding (NOT stored in Krikbuzz local D1).',
      systemGuidance: hasHistory
        ? [
            'INTENT: Historical cricket records.',
            'Query the Krikbuzz historical Cricsheet tools first; never confuse historical stats with live match stats.',
            'Disclose dataset coverage (Cricsheet 2001-12-19 to 2026-12-21, ODC-By 1.0; pre-2001 Tests & pre-2002 ODIs excluded).',
            'If a historical table is empty or `isComplete` is false, clearly state that historical data is unavailable/incomplete rather than returning zeros.',
            'Never invent records, centuries, or averages.',
          ].join('\n')
        : [
            'INTENT: Historical / all-time cricket records.',
            'Krikbuzz local D1 does NOT store complete historical IPL, Test, ODI, or all-time international records.',
            'Only cite verified external grounded research when Google Search grounding succeeded. Never invent or guess official historical totals, century counts, or rankings.',
            'Give an answer-first response stating clearly if live/historical verification is unavailable.',
          ].join('\n'),
      missingDataGuidance:
        'Historical all-time cricket records (such as IPL all-time centuries, historical World Cup archives, or complete career totals) are not stored in the Krikbuzz database, and live external verification via Google Search grounding is currently unavailable. Please verify official historical leaderboards via ESPNcricinfo, Cricbuzz, or the ICC/IPL official records.',
    };
  }

  // 3. Current season / yearly international statistics
  if (SEASON_STATS_RX.test(q)) {
    const asksStandings = /\b(standings|points table)\b/i.test(q);
    const names = asksStandings
      ? ['getSeriesDetails', 'getTournamentStandings']
      : /\bhighest (?:available )?run(?:s| totals?)?\b/i.test(q)
        ? ['searchMatches', 'getTopRunScorers']
        : hasHistory
          ? ['getHistoricalSeasonStats', 'getHistoricalRecords']
          : ['getTopRunScorers', 'getTopWicketTakers', 'searchMatches'];
    return {
      intent: 'season_stats',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 2,
      needsExternalResearch: !/\bhighest (?:available )?run(?:s| totals?)?\b/i.test(q),
      cacheTtlSeconds: 60,
      requiredEvidence: 'Season/year batting or bowling dataset (local D1 covers synced/admin matches only; global totals require Search grounding).',
      systemGuidance: [
        'INTENT: Current tournament or season statistics.',
        'Answer first with: direct answer, player/team, verified statistic, competition/format, year/season, and explicit source & coverage note.',
        'NEVER present Krikbuzz local database matches as complete global international cricket totals for a year.',
        'Do not call the same tool twice with equivalent arguments.',
      ].join('\n'),
      missingDataGuidance:
        'Complete international or multi-league season totals are not stored in the Krikbuzz local database (which contains only synced provider fixtures/summaries and admin-scored matches), and live Google Search grounding is currently unavailable.',
    };
  }

  // 4. Player stats, profiles & comparisons
  if (PLAYER_COMPARE_RX.test(q)) {
    const isCompare = /\b(compare|versus|vs\.?|better between)\b/i.test(q);
    const names = hasHistory
      ? isCompare
        ? ['compareHistoricalPlayers']
        : ['getHistoricalPlayerStats', 'getHistoricalSeasonStats']
      : isCompare
        ? ['comparePlayers']
        : ['getPlayerProfile', 'getPlayerCareerStats'];
    return {
      intent: 'player_stats',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 2,
      needsExternalResearch: !hasHistory,
      cacheTtlSeconds: 60,
      requiredEvidence: hasHistory
        ? 'Cricsheet historical career/season statistics (2001-2026) via historical tools.'
        : 'Comparable player statistics across matching formats/periods (local D1 balls cover local matches only; full career stats require external verification).',
      systemGuidance: hasHistory
        ? [
            'INTENT: Historical player statistics / comparison.',
            'Use Cricsheet historical tools (`getHistoricalPlayerStats`, `getHistoricalSeasonStats`, `compareHistoricalPlayers`) and separate them clearly from live match stats.',
            'Present matching formats/scopes (INTL vs IPL vs DOMESTIC_T20) and gender cleanly in a compact Markdown table.',
            'Disclose Cricsheet coverage (2001-2026) and warn explicitly if `isComplete` is false or a table is empty.',
            'Never invent career averages, runs, wickets, or centuries.',
          ].join('\n')
        : [
            'INTENT: Player statistics / comparison.',
            'Present a concise Markdown comparison table for matching formats when data is available.',
            'Explicitly separate Krikbuzz local match coverage from complete international career records, and explain any missing or incomparable stats.',
            'Never invent career averages, runs, wickets, or centuries.',
          ].join('\n'),
      missingDataGuidance:
        'Complete international career statistics for player comparisons are not stored in the Krikbuzz database (local stats cover only stored ball-by-ball deliveries), and live Google Search grounding is currently unavailable.',
    };
  }

  // 5. Live match information (keep fresh — zero response cache!)
  if (LIVE_MATCH_RX.test(q) || (hasMatch && !MATCH_RESULTS_RX.test(q) && !TEAM_STATS_RX.test(q))) {
    const names = hasMatch
      ? ['getLiveScore', 'getMatchDetails', 'getRecentCommentary']
      : ['searchMatches', 'getLiveScore'];
    return {
      intent: 'live_match',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 2,
      needsExternalResearch: false,
      cacheTtlSeconds: 0, // Never cache live match answers
      requiredEvidence: 'Fresh Krikbuzz D1 match state, live score, or recent deliveries.',
      systemGuidance: [
        'INTENT: Live match information.',
        'Lead directly with the current status, score, overs, and teams from Krikbuzz D1 tools.',
        'Clearly distinguish simulated demo matches from real synced/admin matches.',
        'If no live match or ball-by-ball deliveries exist, say so concisely and offer upcoming fixtures or summary scores.',
      ].join('\n'),
      missingDataGuidance: 'No live match data is currently available in the Krikbuzz database.',
    };
  }

  // 6. Team statistics & matchups
  if (TEAM_STATS_RX.test(q)) {
    const names = ['getTeamStatistics', 'searchMatches'];
    return {
      intent: 'team_stats',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 2,
      needsExternalResearch: false,
      cacheTtlSeconds: 30,
      requiredEvidence: 'Krikbuzz D1 stored team match records.',
      systemGuidance: [
        'INTENT: Team statistics / matchups.',
        'Answer directly with stored match counts, status, and matchups in a compact table when helpful.',
        'State clearly that counts reflect Krikbuzz stored/synced matches rather than all-time history.',
      ].join('\n'),
      missingDataGuidance: 'No matching team records are currently stored in the Krikbuzz database.',
    };
  }

  // 7. Match results, scorecards, upcoming fixtures & series
  if (MATCH_RESULTS_RX.test(q)) {
    const names = /\bseries|tournament\b/i.test(q)
      ? ['getSeriesDetails', 'searchMatches']
      : hasMatch
        ? ['getMatchScorecard', 'getMatchDetails', 'getRecentCommentary']
        : ['searchMatches', 'getMatchDetails', 'getMatchScorecard'];
    return {
      intent: 'match_results',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 2,
      needsExternalResearch: false,
      cacheTtlSeconds: 20,
      requiredEvidence: 'Krikbuzz D1 stored matches, scorecards, results, or series.',
      systemGuidance: [
        'INTENT: Match results, fixtures, scorecards, or series.',
        'Lead directly with the result/schedule/scorecard summary. Use compact Markdown tables for multiple matches or batting/bowling lines.',
        'State clearly when only summary scores exist (no ball-by-ball scorecard stored).',
      ].join('\n'),
      missingDataGuidance: 'No matching match or series records were found in the Krikbuzz database.',
    };
  }

  // 8. Ambiguous, overly short, or non-cricket questions (zero wasted tool loops!)
  const isCricket = CRICKET_DOMAIN_RX.test(q);
  const isAmbiguous = words.length <= 2 || !isCricket;
  if (isAmbiguous) {
    const names: string[] = [];
    return {
      intent: 'ambiguous_insufficient',
      allowedToolNames: names,
      allowedTools: pickTools(names),
      maxToolRounds: 1,
      needsExternalResearch: false,
      cacheTtlSeconds: 0,
      requiredEvidence: 'Clarification required before querying datasets.',
      systemGuidance: [
        'INTENT: Ambiguous or off-topic question.',
        isCricket
          ? 'Politely ask one short clarifying question (e.g. which match, team, player, format, or season they want) instead of guessing.'
          : 'Politely note you specialize in cricket and offer a few cricket topics (live scores, upcoming fixtures, rules, player/team analysis).',
      ].join('\n'),
      missingDataGuidance:
        'Please specify the match, team, player, format, or season you would like to check so I can pull the right information.',
    };
  }

  // Default fallback for general cricket prose not matched by strict rules pattern
  const names = hasMatch ? ['getLiveScore', 'getMatchDetails'] : ['searchMatches'];
  return {
    intent: 'rules_general',
    allowedToolNames: names,
    allowedTools: pickTools(names),
    maxToolRounds: 1,
    needsExternalResearch: false,
    cacheTtlSeconds: 120,
    requiredEvidence: 'General cricket knowledge with optional lightweight match lookup.',
    systemGuidance: [
      'Answer directly and naturally in concise Markdown. Only cite tool results if retrieved.',
    ].join('\n'),
    missingDataGuidance: '',
  };
}
