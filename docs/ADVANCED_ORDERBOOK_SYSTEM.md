# Advanced /orderbook System — Polymarket Price Formation, Factor Engine & Panel Redesign

> Status: implementation spec · Target: `pages/orderbook.tsx`, `src/components/OrderbookDashboard.tsx`, `src/components/LiveProbabilityCurve.tsx`, `src/engines/*`
> Framework note: this repo runs Next 16 (pages router). Before writing code, read the relevant guide in `node_modules/next/dist/docs/` (see `AGENTS.md`).

---

## 0. TL;DR — verdict on every panel

| Panel | Keep? | Verdict | Most important change |
|---|---|---|---|
| **Probability curve** | Keep | Core view | Show one line per outcome plus a **fair-value band**. Drop the two mirrored imbalance lines; replace them with a single "microprice − mid" (in ¢) and markers for game events / feed lag |
| **Live Verdict** | Keep, rework | Useful but uses **two different fair values** at once (badge says +13.4¢, net edge says +0.59¢) | One fair value from the Truth Engine (§4); fees read from the market; VPIN gate replaced by **markout toxicity**; check the in-play order delay |
| **Event Action Matrix** | Keep, **rewrite** | **Broken right now.** It says "TAKER SELL @ 99.9¢, +98.4¢ edge" on *round* handicap markets because of a regex bug | Typed market parser, a joint series/round model, a filter for resolved markets, a sanity cap on edge, and "SELL" shown as "BUY NO" |
| **Whale Intelligence** | Keep, rebuild | Today it looks at trade size, not skill | Wallet skill (CLV, Brier, PnL by category), fresh-wallet/insider flags, wallet clusters, position change. Matters most **pre-match and in news markets**, much less in live esports |
| **Live Microstructure & Liquidity** | Keep a **slim** version | 8 factors is too many. VPIN sits at ~96% on thin books (it's saturated, not a real signal) | Show 5 numbers: spread, depth at touch, microprice skew, clean OFI, 5s markout. Move the rest into a dev drawer that is **gated by an IC test** (§9) |

**Main point:** order-book imbalance does **not** decide the Polymarket price. It is a **short-term, easy-to-fake predictor of the next midpoint tick**. The price itself comes from (1) the **information state** (game score/economy, sharp outside odds, news), (2) **how a few market makers quote** (their reference price, inventory, how fast they pull quotes, liquidity-reward farming), and (3) **aggressive order flow**. You can't know the weights in advance. You **measure** them on your own recorded data (§5, the Factor Attribution Engine).

---

## 1. How the Polymarket curve is actually built (mechanics first)

Get the mechanics right before modelling. Most "signals" that fail do so because they ignore one of these rules.

### 1.1 The displayed price is a rule, not a probability
- Polymarket shows the **midpoint** `(bestBid + bestAsk) / 2`.
- If the **spread is wider than 10¢**, it shows the **last trade price** instead.
  - So when the spread is wide, a single tiny trade can **paint the chart**. Any feature computed from the displayed price must check whether `spread > 0.10`, and use the mid or microprice, never last trade.
- So the curve moves in only **three** ways:
  1. A maker re-prices, cancels, or adds an order **at the touch** (most moves happen here).
  2. A taker **sweeps** a level, so the touch moves.
  3. A new order improves the price **inside the spread**.

$$
\Delta \text{mid}_t = \tfrac12\left(\Delta b_t + \Delta a_t\right),\qquad
\Delta b_t = f(\text{bid adds, bid cancels, sell market orders})
$$

### 1.2 One book, two tokens (the complement)
- YES + NO = 1 USDC, through CTF split/merge. A **NO bid at 0.30 is a YES ask at 0.70**.
- The CLOB matches three ways:
  - **NORMAL**: buy YES vs sell YES.
  - **MINT**: buy YES + buy NO → split.
  - **MERGE**: sell YES + sell NO → merge.
- Consequences:
  - YES and NO imbalances are **mirror images**. Showing both (like the blue/red dotted lines in the screenshots, `+31% · -37%`) **counts the same thing twice**. Always use the **complement-merged** book (`mergeComplementBook` already exists in `quant-alpha.ts`).
  - Trade flow is split across both tokens. **Buying NO at x is selling YES at 1−x.** VPIN/OFI/whale flow computed on one token alone misses about half the flow, so merge the tapes with sign flips.

### 1.3 Market frictions that change the maths
| Friction | Why it matters | Where to get it (don't hardcode) |
|---|---|---|
| **Taker fee**: `fee = shares × feeRate × p × (1−p)`. Highest at 50¢, near zero at the extremes; maker fee 0 | Your hurdle depends on price and **category**. `estimateTakerFeeCents()` hardcodes `100bps × min(p,1−p)`, which is the wrong shape and the wrong rate for many markets | `fee_rate_bps` on `last_trade_price` WS frames (already parsed in `clob-ws.ts:326`) and market metadata |
| **In-play order delay** on live sports/esports | Marketable orders wait a few seconds and **can't be cancelled** while they wait. Makers can pull their quotes in that time. **"Snipe the stale ask FOK/IOC" mostly fails** | Market metadata (e.g. `seconds_delay`, `game_start_time`). Treat it as a model input |
| **Tick size** 0.01 → 0.001 near the extremes (`tick_size_change`) | Microprice and imbalance behave differently at 0.001 ticks. The "spread = 1 tick" logic must use the current tick | WS `tick_size_change` (handled) |
| **Liquidity rewards**: score = `((v − s)/v)² × size` within max spread `v` of an adjusted mid. Two-sided quoting is required near the extremes | A lot of depth inside the reward band is **reward farming, not opinion**. It is cancelled the moment the price moves, so it **inflates imbalance** | Rewards config per market (max spread, min size) |
| **Resolution** (UMA optimistic oracle, dispute window) | 99¢ isn't 99%. It prices **time value + dispute risk**. Resolved-but-unsettled markets trade at 99.x | Gamma `closed`, `umaResolutionStatus`, end date |
| **Min order size / USDC precision** | Small edges at the extremes can't be filled | Market metadata |

### 1.4 Who actually sets the price
In almost every live sports/esports book, **2–5 professional makers** hold the touch. They quote around their own **reference price**:
- For sports: de-vigged sharp sportsbook / exchange odds (Pinnacle, Betfair, the Kalshi mirror).
- For esports: their own round/economy model on a **low-latency data feed** (GRID / official scorebots).
- For crypto Up/Down markets: Binance/Coinbase spot.

They skew by inventory and pull quotes when information arrives. **Retail takers mostly lose to these makers.** So the most valuable question is not "which side is the book heavy on?" but:

> **"Is my information faster or better than the makers' reference price, and by how many cents after fees and delay?"**

---

## 2. What really drives the price — ranked factor map

Horizons: **τ₁** = sub-second to 5s, **τ₂** = 5s to 2min, **τ₃** = minutes to the end of the game, **τ₄** = days (pre-match / politics).

| # | Factor | Layer | Horizon | Live esports weight* | Notes / Polymarket specifics |
|---|---|---|---|---|---|
| 1 | **Game-state model** (round score, map score, side, **economy**, man-advantage, bomb plant, map veto) | Information | τ₁–τ₃ | ★★★★★ | Moves the makers' reference. Worthless if your feed is slower than theirs (§6.3) |
| 2 | **Sharp outside reference** (de-vigged Pinnacle/Betfair/sportsbook consensus, Kalshi) | Information | τ₁–τ₄ | ★★★★☆ | The best single predictor for traditional sports. Polymarket makers often hedge against these venues |
| 3 | **Maker quote behaviour**: cancel/replace rate, quote fade, inventory skew | Liquidity | τ₁ | ★★★★☆ | A pulled touch **comes before** the mid move. `cancelSkew` captures part of this |
| 4 | **Aggressor flow / OFI** (Cont–Kukanov–Stoikov) on the merged book | Order flow | τ₁–τ₂ | ★★★☆☆ | Fairly robust; it counts *events at the touch*, not resting size |
| 5 | **Microprice − mid** (Stoikov) | Liquidity | τ₁ | ★★★☆☆ | The right way to turn imbalance into **cents** |
| 6 | **Depth imbalance** (your factor) | Liquidity | τ₁ | ★★☆☆☆ | Easy to fake. Filter it by persistence (§3) |
| 7 | **Structural coupling** (match ↔ maps ↔ handicaps ↔ totals; negRisk sums; YES+NO) | Constraint | τ₂–τ₃ | ★★★★☆ | The cleanest edge **if the model is right**. Currently broken (§7.2) |
| 8 | **Wallet-skill-weighted flow** (CLV-proven wallets, fresh insiders) | Information | τ₂–τ₄ | ★★☆☆☆ live / ★★★★☆ pre-match | Weight by skill, not size |
| 9 | **Behavioural biases**: favourite–longshot, pistol/eco over-reaction, round-number anchoring, "momentum" chasing | Behavioural | τ₂–τ₃ | ★★★☆☆ | Must be measured per category; fades quickly |
| 10 | **Frictions**: fee curve, order delay, tick, rewards, resolution time value | Mechanical | all | Always a gate | Decides whether an edge is *tradeable* |
| 11 | **Volume-based toxicity** (VPIN, Hawkes, Kyle λ) | Order flow | τ₁–τ₂ | ★☆☆☆☆ on thin books | Saturates with few trades. Replace with **markouts** |

\*Prior weights for live CS2/Valorant. The Factor Attribution Engine (§5) replaces these with measured values for each category and regime.

---

## 3. Order-book imbalance done properly (hard to fool)

### 3.1 What imbalance really predicts
With a 1-tick spread, imbalance predicts the **direction of the next mid change**, for two reasons:
- The thin side runs out first.
- Informed makers add size on their own side.

It is **coincident** with maker beliefs, not a cause, and gives **no information about level** beyond a few seconds.

Turn it into cents with the microprice, not a %:

$$
I = \frac{V_b}{V_b + V_a},\qquad \text{micro} = a\cdot I + b\cdot(1-I)
$$

Better still, use Stoikov's learned adjustment `micro = mid + g(I, spread)`, with `g` fit on recorded data (bucket `I` into deciles and spread into ticks, then average the mid change over the next 1–5s).

### 3.2 How a desk fools naive imbalance on Polymarket
1. **Reward farming**: two-sided depth inside the max reward spread. It's real for reward scoring, but it is **cancelled as soon as the price moves**, so it says nothing about direction.
2. **Layering/spoofing**: big walls 2–5 ticks deep that disappear before they're hit. When the spread is > 10¢ they can also paint the displayed price.
3. **Quote fading**: makers show depth but pull it within milliseconds of a real event. Static depth looks huge right up to the move.
4. **Iceberg refills**: small visible size that keeps refilling at the same price. The real interest is hidden, so imbalance points the *wrong* way.
5. **Split-and-dump**: mint YES+NO, then sell one side. On one token this looks like pure selling pressure with no matching buy.
6. **Wash trading**: academic studies of Polymarket estimated that a large share of historical volume was wash. Volume-based features (VPIN, Hawkes, "whale count") get contaminated, so count **unique counterparties**, not trades.

### 3.3 Robust imbalance spec (`computeRobustImbalance`)
For every resting level in the **merged** book, give it a weight:

$$
w_\ell = \underbrace{e^{-d_\ell/\delta}}_{\text{distance}}\cdot
\underbrace{\min(1, \text{age}_\ell/T_{age})}_{\text{persistence}}\cdot
\underbrace{(1-p^{cancel}_\ell)}_{\text{survival}}\cdot
\underbrace{\rho_\ell}_{\text{reward discount}}\cdot
\underbrace{(1+\kappa\,\text{absorbed}_\ell)}_{\text{proven by fills}}
$$

- `d` = distance from mid in ticks; `δ` ≈ 2 ticks.
- `age` = time the level's size has stayed ≥ 80% of its current value. Track it with a per-price `firstSeen` map in `BookMicrostructureTracker`. `T_age` ≈ 3–5s.
- `p_cancel` = per-level cancel probability, learned online: cancels ÷ (cancels + fills) for levels at that distance.
- `ρ` = 0.4 for size inside the reward band that has a mirror order on the other side within 1 tick (looks like a farmer), otherwise 1.
- `absorbed` = USD this level has actually **filled** in the last 30s (it proved itself real).

Output `I_robust ∈ [−1, 1]`, plus `microRobust` in cents and a `trust ∈ [0,1]` score (the share of depth that passed the filters). **Only show imbalance on the curve when `trust ≥ 0.5`.**

### 3.4 OFI (better than static imbalance)
Multi-level OFI from Cont–Kukanov–Stoikov, summed over events in a window, on the merged book:

$$
e_n = \mathbb{1}[b_n \ge b_{n-1}]q^b_n - \mathbb{1}[b_n \le b_{n-1}]q^b_{n-1} - \mathbb{1}[a_n \le a_{n-1}]q^a_n + \mathbb{1}[a_n \ge a_{n-1}]q^a_{n-1}
$$

`computeMultiLevelOFI` already exists. Normalise by rolling depth, and **z-score it against this market's own history**, not with a fixed `[-1,1]` clamp.

---

## 4. The Truth Engine — one fair value for everything

Right now the curve, the Live Verdict, the "Model Dislocation" badge and the Event Matrix each compute their own fair value. In screenshot 3 they disagree inside the same panel. **Replace them with one estimator.**

### 4.1 State-space fusion in logit space
Hidden state `x_t = logit(p_true)`. Each source is a noisy measurement with its own lag:

| Source `k` | Measurement `z_k` | Noise `R_k` | Lag `L_k` |
|---|---|---|---|
| Game-state model (CS2/Val Markov + economy) | `logit(p_model)` | Learned from calibration residuals | Measured feed lag (§6.3) |
| Sharp outside reference (de-vigged) | `logit(p_ref)` | Small pre-match, larger live | Odds API poll lag |
| Robust microprice | `logit(micro)` | ∝ spread² / trust | ~0 |
| Last N trades VWAP (aggressor-signed) | `logit(vwap)` | Large | ~0 |
| Structural (implied from sibling markets) | `logit(p_struct)` | ∝ sibling spreads | ~0 |

- Process: random walk with **jump noise** `Q_t`, which spikes on game events (round end, bomb plant, kill feed) and on detected sweeps.
- Filter: **Kalman filter in logit space** (or a particle filter if you want jumps explicitly). Each measurement is delayed by its lag; apply out-of-sequence updates.
- Output:

```ts
// src/engines/truth-engine.ts
export interface TruthEstimate {
  fair: number            // p in (0,1)
  ci80: [number, number]  // credible band shown on the curve
  sources: Array<{ name: string; z: number; weight: number; lagMs: number; residualC: number }>
  regime: 'PRE_MATCH' | 'LIVE_CALM' | 'EVENT_SHOCK' | 'SETTLING' | 'RESOLVED'
  modelLeadsBook: boolean // true only when measured feed lag < book reaction lag
  updatedAt: number
}
```

### 4.2 Edge definition (what every panel shows)

$$
\text{EV}_{\text{¢}} = \underbrace{(\hat p - \text{VWAP}_{size})\cdot 100}_{\text{gross}} - \underbrace{\text{fee}(p)}_{\text{feeRate}\cdot p(1-p)} - \underbrace{\text{AS}_{h}}_{\text{markout}} - \underbrace{\text{DelayCost}}_{\sigma_{\text{delay}}\cdot z}
$$

- `AS_h` = **adverse selection**: the average markout of your fills at horizon h. It's measured, not assumed (§8.2).
- `DelayCost` = expected price drift against you during the in-play delay, conditioned on the regime. In `EVENT_SHOCK` this is often bigger than any edge, which means: **don't take, quote**.
- Trade only when `EV > k · σ_fair`, i.e. the edge is outside the 80% band. That one rule would have stopped the bad "Stale Bid Dump" call in screenshot 2: the model said 84.7%, the book said 91%, the book was right, and Falcons won.

### 4.3 Calibration loop (non-negotiable)
- Log every `TruthEstimate` and every source to SQLite (`snapshots`/`signals` tables already exist).
- Compute these nightly for each category and regime:
  - **Brier**, **log-loss**, **reliability curve**, and **CLV** (closing line value).
  - The source weights `R_k`: if the game model loses to the book on log-loss, its `R_k` goes up automatically.
- Show the result in the UI: "Model vs Market — last 200 disagreements: model right 41%". If that number is below ~55%, the Live Verdict should never say BUY/SELL from model dislocation.

---

## 5. Factor Attribution Engine — "what is moving this price right now?"

This is how you find "exactly and accurately" which other factors matter: **regress, don't guess.**

### 5.1 Model
For each market category and regime, on recorded data (events, or 1s bars):

$$
\Delta \text{logit}(\text{mid})_{t\to t+h} = \beta_1 \Delta z^{game}_t + \beta_2 \Delta z^{ref}_t + \beta_3 \text{OFI}^{z}_t + \beta_4 (\text{micro}-\text{mid})_t + \beta_5 \text{CancelSkew}_t + \beta_6 \text{SmartFlow}_t + \beta_7 \text{StructGap}_t + \varepsilon
$$

- Horizons `h ∈ {1s, 5s, 30s, 2m}`.
- Fit with **ridge or elastic net**, using purged walk-forward CV (embargo ≥ h).
- Also fit **lead-lag**: cross-correlate each factor with `Δmid` at lags −10s…+10s. A factor whose peak correlation is at a *positive* lag (it **leads** the mid) is tradeable. A factor that peaks at lag ≤ 0 is just describing the past.

### 5.2 UI: "Price Drivers" strip (replaces the 8-factor diagnostics)
```
Last 60s move: +4.2¢   Explained 71%
  Game model  +2.6¢ ███████   (leads book by 1.8s)
  Ref odds    +0.9¢ ██
  Clean OFI   +0.6¢ █▌
  Cancel skew +0.3¢ ▌
  Unexplained +1.2¢ ███  ← unexplained move = possible private info / a feed you don't have
```
A large unexplained share is itself a signal: **someone knows something your inputs don't**. Stand aside, or follow the CLV-proven wallets (§7.3).

---

## 6. Esports model upgrades (the screenshots are CS2)

### 6.1 Bugs to fix now
| Location | Bug | Fix |
|---|---|---|
| `esports-connector.ts` `cs2WinProbability` | Sides swap **only when total rounds is exactly 12**. Every later state reverts to the starting side, because `aOnCT` is passed through the recursion unchanged | Pass the *current* side through the recursion and flip when crossing round 12. Fold the OT side logic into the state |
| same | `roundsToWin = 13` means 13–12 counts as a win. **CS2 has no 13–12**: at 12–12 it goes to MR3 overtime (first to 4 of 6, i.e. 16–x, then repeat) | Closed-form OT: `P_OT = P(win OT) / (1 − P(3–3))` per OT block |
| `esports-quant.ts` `sideAwareMr12Prob` | Uses Valorant win-by-2 OT for CS2. The 0.75/0.25 at a 1-round OT lead is a guess | Split into `cs2MapProb()` (MR3 OT) and `valorantMapProb()` (win by 2) |
| both | Each round is treated as an i.i.d. coin with only a side bias. **The economy is the main driver of CS2 round-win probability** | §6.2 |
| `rankEventOpportunities` | `pMapA` for a non-0-0 score is just the **series** probability used as a map probability | Keep pre-match per-map priors (§6.2) and condition on them |

### 6.2 Economy-aware round model (the biggest accuracy gain)
- **State**: `(scoreA, scoreB, sideA, moneyA, moneyB, lossBonusA, lossBonusB, equipA, equipB, roundInHalf)`.
- **Round-win probability by buy matchup**: full / force / eco / pistol for each side, plus the CT/T map bias. Start with rough priors (full vs eco ≈ 85–90%, full vs force ≈ 65–75%, full vs full ≈ side rate), then **fit** them on recorded rounds.
- **Transition**: the economy rules (win reward, loss bonus ladder, plant bonus) give the next state's money. Solve with **value iteration / memoised DP** over a discretised money grid (it's cheap; the state space is small).
- **Map prior**: per-team, per-map strength (Elo/Glicko per map from HLTV/bo3 history) plus the veto (pick vs decider), and **invert the 0–0 match-winner market** to anchor the overall level.
- **Live round intra-state** (if the feed has it): players alive, bomb planted, time left. This gives the big in-round swings that the book prices within 1–2s.
- **Data**: the repo uses bo3.gg (`wss://updates.bo3.gg/ws`). Check whether it exposes economy/equipment; if not, GRID (official) or PandaScore are the professional options.

### 6.3 Feed-lag measurement (decides whether the model can ever "lead")
Today: bo3 push → refetch of `/api/esports` → compute → render. That's several hops.
- Timestamp every feed event at arrival (`t_feed`) and every book mid jump of more than 2¢ (`t_book`).
- Match each score change to the nearest book jump. Then `lag = t_book − t_feed`.
  - **Positive median lag** → your feed leads, and taker edges after the delay are possible.
  - **Negative median lag** (normal for free feeds) → the **book already knows**. The model can't produce taker edges. Use it only for (a) structural pricing of slow sibling markets and (b) passive quoting.
- Show the measured lag on the curve header ("Feed −2.3s behind book").

---

## 7. Panel-by-panel redesign

### 7.1 Live Verdict (keep, rework)
**Problems seen:**
- In screenshot 3, the badge says `MODEL DISLOCATION +13.4¢` while `NET EDGE +0.59¢` and `FAIR 0.8¢`: two fair values in one panel.
- `VPIN 96% → TOXIC TAKER ONLY` on a thin book is a saturation artefact. With about 12 buckets where most are one-sided, VPIN → 1.
- Fees are hardcoded and the in-play delay is ignored.

**New spec:**
| Field | Source |
|---|---|
| Fair ± 80% band | `TruthEstimate` |
| Best action | `TAKE`, `QUOTE` (price, size, expected fill probability) or `STAND ASIDE`, with the **single biggest reason** |
| EV ¢ and EV USD at chosen size | §4.2, including the market's fee rate, the markout, and the delay cost |
| Toxicity | **5s/30s markout percentile** for this market (§8.2) instead of raw VPIN |
| Model reliability | "Model right in 41% of the last 200 disagreements", from the calibration loop |
| Feed lag | §6.3 |
| Kelly | Fractional Kelly using `p̂` **shrunk toward the market** by reliability: `p_used = m + r·(p̂ − m)` |
| Exit plan | Take-profit = fair; stop = band edge; time stop = N rounds |

**Rule:** `MODEL DISLOCATION` may only appear when `modelLeadsBook === true` **or** the model's out-of-sample reliability is ≥ 55% in this regime.

### 7.2 Event Action Matrix (rewrite — currently produces false +98¢ edges)
**Root cause** (`esports-quant.ts:341-348`):
```ts
if (pMapA != null && /\b(-1\.5|2-0|2:0|handicap)\b/.test(q) && teamALower) {
  const pSweep = mA === 0 && mB === 0 ? pMapA * pMapA : mA === 1 && mB === 0 ? pMapA : 0.01
```
- The word `handicap` matches **"Map 1 Rounds Handicap: Team Falcons (−6.5)"**, which is a *round* handicap on one map, not the series −1.5.
- At map score 1–1, `pSweep = 0.01`. The book bid is 99.9¢ because Map 1 is **already decided** (Falcons covered). So the engine reports "+98.4¢ SELL edge" on a market that is already settled.
- Also, `\b` before `-` never matches the way you'd want.

**New design:**
1. **Typed market parser** → `MarketKind`:
   ```ts
   type MarketKind =
     | { k: 'MATCH_WINNER' }
     | { k: 'MAP_WINNER'; map: number }
     | { k: 'SERIES_HANDICAP'; line: number }                  // ±1.5 maps
     | { k: 'TOTAL_MAPS'; line: number }                       // O/U 2.5
     | { k: 'ROUND_HANDICAP'; map: number; team: string; line: number }
     | { k: 'TOTAL_ROUNDS'; map: number; line: number }
     | { k: 'FIRST_BLOOD' | 'PISTOL' | 'OTHER' }
   ```
   Parse from Gamma `groupItemTitle` / `sportsMarketType` when present. Only fall back to regex if needed, and make the regex fully anchored. Unknown kinds → **no structural fair**.
2. **Lifecycle filter**: drop markets whose map has finished, or where `bestBid ≥ 0.985` / `bestAsk ≤ 0.015`, or that are `closed` / in UMA resolution. Show them greyed as "settling".
3. **Joint model**: one engine produces **distributions**, not just win probabilities.
   - Per remaining map: the distribution of the final round score (from the §6.2 DP), which gives round-handicap and total-rounds prices.
   - Series: a tree over **map-specific** `p_i` (not one `p` shared by all maps) → match winner, ±1.5, O/U 2.5, map N winner.
   - Consistency check: `P(match) = Σ paths`. If the market violates this by more than fees, that's the real structural edge.
4. **Sanity cap**: any |edge| > 15¢ on a market with more than USD 500 of depth near the touch is flagged as `MODEL_SUSPECT`, not `TOP PICK`. The market is right far more often than the model is +98¢ right.
5. **Polymarket semantics**: you can't short. Show "SELL YES" as **"BUY NO @ (1 − bid)"** if you have no inventory, or "SELL (reduce)" if you hold it. Include the fee at that price.
6. **Ranking**: by `EV_USD × P(fill) × reliability(kind)`. `reliability(kind)` comes from the calibration of each market type; round handicaps start low.

### 7.3 Whale Intelligence (keep, rebuild around skill)
Big size ≠ smart. Polymarket whales are often market makers or hedgers, and flow is wash-contaminated.

**Data:**
- Data API `/trades` and `/activity` (wallet-attributed).
- RTDS activity stream for real-time fills.
- Polygon `OrderFilled` events from the CTF Exchange / NegRisk exchange, to get maker vs taker and the true aggressor.
- USDC transfer graph for clustering.

**Wallet features:**
| Feature | Meaning |
|---|---|
| **CLV** (entry price vs closing/pre-resolution price) | The best measure of skill, and it doesn't need resolution |
| Brier / log-loss by category | Is the wallet sharp in *esports* specifically? |
| Realized PnL, Sharpe, trade count | Stability |
| Maker share | High maker share means a liquidity provider, so their "buys" are not directional |
| Wallet age, funding source, first-trade size | **Fresh-wallet insider** pattern (new wallet, large one-sided bet, single market) |
| Cluster ID (common funder, co-timed trades) | Merges sybil splits; finds one actor behind many wallets |

**Signal:** `SmartFlow = Σ (signed taker USD × skill_w)` over a window. Show **"skill-weighted net flow"**, the top 3 wallets with their CLV, and a cluster alert.
- **Live esports**: low weight, because flow arrives after the book moves.
- **Pre-match / politics / news**: high weight.
- Backtest "follow wallet X with a 10s/60s delay", because you will always be late.

### 7.4 Live Microstructure & Liquidity (keep slim)
**Keep, visible:**
1. Spread (¢ and ticks) and "displayed price = mid / last trade" status.
2. Depth within ±2¢ (merged), with trust %.
3. Robust microprice − mid (¢).
4. Clean OFI z-score (30s).
5. Markout toxicity percentile (5s / 30s).
6. Cost ladder (already good: round-trip cost by size).

**Move to a dev drawer, behind the IC gate (§9):** VPIN, VSIP, Hawkes burst, Kyle λ, absorption, spoof scores. Promote each back only if it passes the admission test for that category.

**Why:** on Polymarket books with dozens, not thousands, of trades per minute:
- VPIN/Hawkes are mostly noise or saturated.
- Hiding them keeps users from acting on false certainty ("96% toxic").

### 7.5 Probability Curve (upgrade)
- Draw each outcome's **mid** (or microprice when spread > 10¢), and the **Truth Engine fair band** as a shaded ribbon.
- Replace the two mirrored imbalance lines with **one** sub-pane: robust micro − mid (¢) and an OFI z histogram.
- Event markers: round won (CT/T colour), bomb plant, map end, timeouts, and **detected maker pull** (touch removed more than 50% in under 500ms).
- Lag ruler: a feed event marker joined to the book reaction marker, labelled with the ms gap.
- Whale markers only for wallets with skill above a threshold. Size the marker by `USD × skill`, not by USD alone. The current "Whales (88)" counts noise.

---

## 8. New advanced modules

### 8.1 Event-sourced recorder & deterministic replay
- `book-recorder.ts` already records off the WS. Extend it to store **raw frames** (`book`, `price_change`, `last_trade_price`, `tick_size_change`) plus feed events, each with an arrival timestamp.
- Add a `ReplayClock` so **every engine runs unchanged on recorded data**. Backtests, the factor attribution fits (§5) and the calibration loop (§4.3) all depend on this.

### 8.2 Markout analytics (the real toxicity measure)
For every trade (yours and the market's), compute:

$$
\text{markout}_h = s\cdot(\text{mid}_{t+h} - p_{fill}),\quad s=\pm1
$$

at h ∈ {1s, 5s, 30s, 2m}, broken down by aggressor side, size bucket and wallet cluster.
- The **percentile of recent taker markouts** against this market's history = toxicity.
- Your own markouts tell you whether you're the informed side or the liquidity being picked off.

### 8.3 Maker engine with queue and reward awareness
- Fill probability from queue position: `P(fill | queue ahead Q, arrival rate λ, cancel rate μ)`.
- Avellaneda–Stoikov quotes around the **Truth Engine fair**, with an inventory skew. Add a **reward term**: quote inside the max reward spread when the expected reward plus spread capture beats adverse selection.
- Pull quotes on `EVENT_SHOCK` (feed event, or a book jump on a sibling market) **before** the round result reaches the slow players. With the in-play delay, **makers are the advantaged side**, so the system should lean toward quoting.
- `market-maker.ts` exists. Wire it to `TruthEstimate` and the markouts.

### 8.4 Cross-venue reference
- An odds aggregator (sportsbooks + Betfair + Pinnacle where you have access), **de-vigged** with Shin or power methods, plus Kalshi for the same events. `src/edge/alt-data/cross-venue.ts` is the place.
- Signal: Polymarket mid vs consensus fair, but only counted after fees and only when the consensus updates **before** Polymarket (lead-lag check).

### 8.5 Regime detector
States: `PRE_MATCH → LIVE_CALM ⇄ EVENT_SHOCK → SETTLING → RESOLVED`.
- Inputs: feed events, spread blowout, cancel bursts, sibling-market jumps.
- Every engine reads the regime. Examples: no taking in `EVENT_SHOCK` with delay > 0; no structural trades in `SETTLING`.

### 8.6 negRisk / multi-outcome consistency
- For negRisk events: `Σ bestAsk(YES_i) < 1 − fees` → buy the set. `Σ bestBid(YES_i) > 1 + fees` → use the convert route.
- Check that the adapter supports conversion for that event.

---

## 9. Feature admission test (stop adding factors that don't work)

A feature appears in the user UI or in a decision **only if**, on purged walk-forward replay for its category:
1. **IC** (Spearman of the feature vs the forward Δmid at its best horizon) is ≥ 0.03, with t-stat ≥ 3.
2. It **leads**: peak lead-lag correlation is at a positive lag.
3. **Incremental**: adding it to the ridge model improves out-of-sample R² or log-loss by a significant margin.
4. It stays stable across at least 3 separate weeks.

Show a "Feature Health" table in a dev route (`/orderbook?debug=1`): IC, lead (ms), incremental R², last-30-day trend. Features that fail drop out automatically.

---

## 10. Architecture

```mermaid
flowchart LR
  subgraph Ingest
    WS["CLOB WS market channel"]
    RT["RTDS activity / trades"]
    SP["Sports / esports feeds (bo3, GRID)"]
    OD["Odds APIs, Kalshi"]
    CH["Polygon OrderFilled + USDC transfers"]
    GM["Gamma metadata: fee, delay, tick, rewards, lifecycle"]
  end
  subgraph Core
    REC["Event-sourced recorder + ReplayClock"]
    BOOK["Merged complement book + robust imbalance + OFI"]
    GAME["Economy-aware game model"]
    WAL["Wallet skill + clusters"]
    REG["Regime detector"]
    TRUTH["Truth Engine (logit Kalman)"]
    ATTR["Factor attribution + lead-lag"]
    STRUCT["Joint series / round model"]
    MK["Markout analytics"]
  end
  subgraph Decide
    EV["EV calculator (fee, delay, markout)"]
    RISK["Risk gates (src/risk/gates.ts)"]
    UI["/orderbook panels"]
  end
  WS --> REC --> BOOK
  SP --> REC --> GAME
  RT --> WAL
  CH --> WAL
  OD --> TRUTH
  GM --> EV
  BOOK --> TRUTH
  GAME --> TRUTH
  STRUCT --> TRUTH
  WAL --> TRUTH
  REG --> TRUTH
  BOOK --> MK --> EV
  TRUTH --> EV --> RISK --> UI
  TRUTH --> ATTR --> UI
```

### File mapping
| New / changed | Purpose |
|---|---|
| `src/engines/truth-engine.ts` (new) | §4 fusion, `TruthEstimate` |
| `src/engines/factor-attribution.ts` (new) | §5 ridge + lead-lag, online and nightly |
| `src/engines/robust-imbalance.ts` (new) or extend `orderbook-microstructure.ts` | §3.3 persistence/survival/reward-discounted imbalance |
| `src/engines/markouts.ts` (new) | §8.2 |
| `src/engines/regime.ts` (new) | §8.5 |
| `src/engines/esports/cs2-model.ts`, `valorant-model.ts` (new) | §6 correct rules + economy DP; replace `cs2WinProbability` / `sideAwareMr12Prob` |
| `src/engines/esports/market-kind.ts` (new) | §7.2 typed parser |
| `src/engines/esports-quant.ts` | `rankEventOpportunities` → joint model + lifecycle filter + sanity cap |
| `src/engines/quant-alpha.ts` | `estimateTakerFeeCents(price, feeRate)` → `feeRate·p·(1−p)` from market data; `evaluateExecutionDecision` consumes `TruthEstimate`, markouts, delay |
| `src/engines/wallet-skill.ts` (new) + `smart-money-scorer.ts` | §7.3 CLV / Brier / clusters |
| `src/book-recorder.ts`, `src/store/db.ts` | Raw frames + feed events + `ReplayClock` |
| `src/components/OrderbookDashboard.tsx` | Panel changes in §7 |
| `src/components/LiveProbabilityCurve.tsx` | Fair band, single micro sub-pane, event and lag markers |

---

## 11. Roadmap & acceptance criteria

| Phase | Scope | Done when |
|---|---|---|
| **P0 — Stop the bleeding (1–2 days)** | Fix the Event Matrix regex/lifecycle/sanity cap; fees from market data; CS2 side-swap and OT rules; one fair source for the Live Verdict; hide raw VPIN | Unit tests: a "Map 1 Rounds Handicap" market never gets a series-sweep fair; a 12–12 CS2 state goes to OT; no edge > 15¢ shown as TOP PICK; screenshot-3 scenario → `NO TRADE / settling` |
| **P1 — Measurement (week 1)** | Raw-frame recorder + replay; markouts; feed-lag meter; calibration dashboard | 7 days of replayable data; feed lag shown; Brier/CLV reports run nightly |
| **P2 — Truth Engine (week 2)** | Logit Kalman fusion; fair band on the curve; EV with delay and markout | On replay, the Truth Engine beats the raw mid on log-loss at 30s, or the system reports that it doesn't |
| **P3 — Attribution + robust book (week 3)** | Robust imbalance, OFI z, factor attribution strip, feature admission gate | Price-Drivers strip live; features failing IC hidden automatically |
| **P4 — Esports depth (week 4)** | Economy DP, map-specific priors, joint series/round distributions | Round-handicap and totals fairs calibrated within ±3% per reliability bin on replay |
| **P5 — Whale & maker (week 5+)** | Wallet skill/clusters, maker engine with reward + queue model | Paper-trade maker PnL after markouts > 0 over 2 weeks |

**Test cases to add** (next to the existing `*.test.ts`):
- `market-kind.test.ts`: 30 real Polymarket esports titles → the expected `MarketKind`.
- `cs2-model.test.ts`: 12–12 → OT probability ≈ 0.5 for equal teams; 15–15 repeats; side swap applies to every round after 12.
- `truth-engine.test.ts`: with the game feed lagging the book by 2s, `modelLeadsBook === false` and no taker action.
- `event-matrix.test.ts`: the screenshot-3 fixture (map 1–1, Map 1 round handicap bid 99.9) → `settling`, no action.
- `fees.test.ts`: fee at p = 0.5 is the maximum and symmetric around it; it uses the market's own feeRate.

---

## 12. References (code & research)

**Polymarket official / community code**
- `Polymarket/clob-client` (TS), `Polymarket/py-clob-client`: order types, signing, fee fields.
- `Polymarket/real-time-data-client`: RTDS (activity, trades, crypto prices).
- `Polymarket/poly-market-maker`: reference keeper (bands / AMM strategies).
- `warproxxx/poly-maker`: open-source maker with reward-aware quoting, volatility/toxicity regime switching, kill switches.
- `Polymarket/agents`: data access patterns for Gamma/CLOB.
- Polymarket docs: CLOB WS channels (`book`, `price_change`, `last_trade_price`, `tick_size_change`), fees, liquidity rewards, negRisk adapter, sports market rules.

**Microstructure**
- Cont, Kukanov, Stoikov (2014), *The Price Impact of Order Book Events*: OFI.
- Stoikov (2018), *The Micro-Price*: imbalance → fair mid.
- Avellaneda & Stoikov (2008): inventory-aware market making.
- Easley, López de Prado, O'Hara (2012): VPIN (and its known failure on low-volume books).
- Kyle (1985): λ price impact; Hawkes-process order-flow literature.
- López de Prado, *Advances in Financial ML*: purged/embargoed CV, feature importance.

**Prediction-market specific**
- Wolfers & Zitzewitz: prediction-market prices as probabilities; favourite–longshot bias.
- Academic studies of wash trading on Polymarket (network/cluster detection of self-trading).
- Shin (1993) de-vigging for bookmaker odds; closing-line value as the skill metric in sports betting.

> **Rule of thumb:** a signal that can't be replayed, measured for lead-lag, and calibrated doesn't go in front of the user.
