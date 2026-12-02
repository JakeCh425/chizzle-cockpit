---
description: Audit a Chizzle Wealth swing setup or app feature against 4H/1H SMA and 2:1 R:R rules
---

Review the selected code, scanner output, or ticker data (`${selection}`) strictly against the rules in [copilot-instructions.md](../copilot-instructions.md).

Deliver a concise decision dashboard with:
1. **4H Regime Check:** Confirm whether the 4H 20 SMA > 4H 50 SMA (Green Cloud = Floors) or bearish (Red Cloud = Ceilings / Hard Block).
2. **1H Execution State:** Classify as `STANDBY_DAY`, `WAIT FOR RETEST`, `TESTING SMA`, or `CONFIRMED BOUNCE`, specifying which line (10, 20, or 50 SMA) is in play.
3. **2:1 R:R & Risk Math:** Verify exact Entry (1H close), Stop-Loss (below tested SMA), 2R Target, and share size for the active account tier. Flag `INVALIDATED - POOR R:R` if math fails.
4. **Catalyst & Confirmation Check:** Confirm `QQQ`/`SPY` alignment and flag any earnings or macro event risk.
5. **Code/Logic Gaps (if reviewing code):** Identify any bug that could allow chasing, mid-candle entries, or buying into a Red 4H Cloud.
