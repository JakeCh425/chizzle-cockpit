# Chizzle Wealth Engine — Project & Strategy Instructions

Act as a senior full-stack developer and quantitative finance engineer. Every code change, scanner calculation, UI card, and trade-decision helper in this repository must strictly enforce the **Chizzle Wealth Mechanical SMA Swing Strategy**.

## 1. Core Watchlist & Confirmation Hierarchy
- **Primary Instrument:** `SMH`
- **Market Confirmation:** `QQQ` and `SPY` (never validate a tech/semi long without broader market participation).
- **Secondary Tech Watchlist:** `PLTR`, `AVGO`, `MRVL`, `ARM`, `CRWD`, `MDB`
- **Non-Tech Rotation Watchlist:** `XLF`, `XLI`, `XLV`, `XLE` (used when tech is in a bearish regime).

## 2. Top-Down Market Regime Filter (4-Hour Chart — Hard Gatekeeper)
Always evaluate the 4H timeframe before allowing any 1H execution logic:
- **Bullish Regime (Green Cloud):** `4H 20 SMA > 4H 50 SMA`. Moving averages act as **Support (Floors)**. Long swing setups are permitted.
- **Bearish Regime (Red Cloud — Hard Block):** `4H 20 SMA < 4H 50 SMA`. Moving averages act as **Resistance (Ceilings)**. Force global ticker state to `STANDBY_DAY` and mechanically block/disable all long buy signals and bounce arrows. Never generate automatic short-selling strategies on failed longs.

## 3. 1-Hour Execution Rules (10, 20, and 50 SMAs)
Only evaluate when the 4H Regime is Bullish (Green Cloud):
- **SMA Roles & Colors:**
  - `10 SMA` (Orange): Super-fast, tightest first line of defense.
  - `20 SMA` (Blue): Primary fast line for bounce timing.
  - `50 SMA` (Red): Deeper structural backup floor.
- **State Machine Classifications:**
  - `STANDBY_DAY (Red Regime)`: 4H cloud is red or macro/event risk is high.
  - `WAIT FOR RETEST (Entry Missed)`: Price is extended/floating above all 1H SMAs. Never chase green candles or gaps. Pending limit orders are ONLY allowed for pullback retests in a confirmed Green 4H uptrend—never beneath overhead resistance.
  - `TESTING SMA (Wait for Close)`: 1H candle is currently touching an SMA but has not closed. Never trigger mid-candle entries.
  - `CONFIRMED BOUNCE`: 1H candle low touches/pierces the 10, 20, or 50 SMA, stops making lower lows, and **closes green** (`close > open`) back above the tested SMA.
- **Opening Stand-Down Rule:** Enforce a 9:30–10:00 AM ET stand-down window; never trigger entries on opening gaps.

## 4. Dynamic Risk, Position Sizing & 2:1 R:R Enforcement
- **Dynamic Stop-Loss:** Identify the exact SMA line tested (10, 20, or 50) and place the chart-based invalidation stop strictly below it (e.g., `tested_SMA - 1 * ATR(14)`).
- **Strict 2:1 R:R Minimum:** Calculate `Take Profit = Entry + (2 * (Entry - StopLoss))`. If nearby overhead resistance blocks the 2R target, flag the setup as `INVALIDATED - POOR R:R`.
- **Fixed-Fractional Scaling:** Position size must calculate shares from `(AccountEquity * RiskPct) / (Entry - StopLoss)`. Scale risk down as equity grows (3–5% for $1.5k–$5k; 2–3% for $10k–$25k; 1.5–2% for $50k–$100k; 0.5–1% for $500k–$1M).

## 5. Event Risk & Wealth Ecosystem Guardrails
- **Catalyst Warnings:** Order tickets and scanner cards must visually flag upcoming single-stock earnings (e.g., NVDA, AVGO, PLTR, MRVL) and high-impact macro prints (CPI, PCE, Nonfarm Payrolls, FOMC, OpEx).
- **Session Classification:** Every dashboard view must classify the day as `PRACTICE_SWING_DAY`, `INVESTING_ADD_DAY`, or `STANDBY_DAY` (default to `STANDBY_DAY` when unclear).
- **Profit Sweep Tracker:** Support tracking a mechanical 1st-of-the-month **50% net realized profit sweep** from the active swing account into long-term Vanguard ETFs (`VOO`/`VTI`).

## 6. UI/UX & Data Integrity Standards
- Use clean, minimalist floating HUDs and structured Trade Cards. Never render cluttered full-chart "GET IN" / "GET OUT" text overlays.
- Never fabricate live market prices; clearly display `Unverified` or the last official close timestamp if the data feed is delayed or offline.
