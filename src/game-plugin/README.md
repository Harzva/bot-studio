# @openbot/dsh-game-space 0.1.0

A standard DSH bundle (`cordis.patch.yml`) exposing `game_play`. Bot Studio's
reviewed game host supplies the Bot identity, unique turn reference and legal
action IDs in a per-turn profile. `game_play` returns an acknowledged action;
the authoritative host checks it and advances the deterministic engine.

This is an original MIT implementation. It depends only on DSH's `tools`
service. The plugin does not open files, accounts, network listeners or other
Bots' private contexts. An arbitrary install without the game host cannot start
a game. The accompanying `engine.cjs` is a pure rules engine used by that host.

## Pinned casual rules

Doudizhu: 54 cards, three seats, 17 each plus three bottom cards. Sequential
0/1/2/3 bidding; 3 closes bidding, otherwise highest wins; all pass assigns the
rotating dealer at base 1. Singles/pairs/triples, triple with single/pair,
straights (5+), pair runs (3+), triple runs (2+), airplanes with wings, four
with two singles/two pairs, bombs and rocket. Runs exclude 2/jokers. Airplane
single wings may form pairs but never triples, and exclude core ranks. Two
passes return lead to the last player. Bomb/rocket and spring double stakes;
landlord +/-2 units, farmers -/+1 each. Units are local scores only.

Mahjong: 136 tiles, three suits and seven honors, no flowers/wildcards. Four
sets plus one pair, or seven distinct pairs in a closed hand. Supports chow
(next seat only), pung, concealed/exposed kong, self-draw and discard win.
Claim priority: win, kong/pung, chow; ties clockwise, single winner. No added
kong, robbing a kong, regional fan tables or special winning hands other than
seven pairs. Replacement tiles use the same deterministic wall. Empty wall is
a draw. Self-draw +3/-1/-1/-1, discard win +1/-1 between winner and discarder.

The host owns persistence, cancellation, membership validation and replay.
Game seeds/wall/opponent hands are excluded from player observations. Rules
mode uses a deterministic policy; model mode uses the selected workspace Bot's
API model only. Model failures pause without a silent fallback.
