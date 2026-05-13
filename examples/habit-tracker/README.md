# Habit Tracker

A single-screen Power Apps canvas app that demonstrates the YAML format PAVibeCode operates on. It does **not** depend on any data source — all state lives in an in-app collection (`colHabits`) populated in `OnVisible`.

## What it shows

| Feature | Where |
|---|---|
| In-memory collection seeded on first open | `OnVisible` of `scrHabits` |
| Time-aware greeting via `Switch` + `Hour(Now())` | `varGreeting` |
| Streak counter as a small card | `lblStreakValue` + `lblStreakIcon` |
| Add-new flow with disabled button until input has text | `btnAddHabit.DisplayMode` |
| Gallery bound to a collection | `galHabits` |
| Live "X of Y completed today" footer using `Filter` + `CountRows` | `lblFooterStats` |
| `ForAll` + `Patch` to reset all rows | `btnResetDay.OnSelect` |
| Toast notification via `Notify` | same |

## Running it locally

```bash
# from the repo root
node packages/daemon/dist/cli.js init ./hb-demo
cp -r examples/habit-tracker/Src/. ./hb-demo/Src/

# point the daemon at it
node packages/daemon/dist/cli.js sync --workspace ./hb-demo
```

Then in Power Apps Studio:

1. Create a new canvas app (blank).
2. Open the PAVibeCode extension popup; paste the daemon token and click **Save & connect**.
3. Click **Push Local → Studio**. The Habit Tracker screen appears.
4. Edit `hb-demo/Screens/scrHabits.fx.yaml` with your editor of choice (or hand it to Claude Code / Codex / OpenCode). Each save propagates to Studio.

## What it does NOT do

This is a deliberately *self-contained* example. To keep the YAML readable and the schema strict, it skips:

- External data sources (Dataverse, SharePoint, etc.)
- Components and ComponentDefinitions
- Multi-screen navigation
- App-level Properties (theming, OnStart)

Branch from it and add what you need — the YAML round-trips through `pac canvas pack/unpack`, so anything you add in Studio that doesn't fit our parser will round-trip via the binary `.msapp` instead.
