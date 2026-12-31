# Roundabout

**Try it: https://roundabout-nsw.vercel.app**

Finds walks, stroller-friendly walks and rides that start and finish at the same point in NSW, with few road crossings and little climbing, and shows them on 3D terrain. Routes can be loops or out-and-back, but never laps of the same circuit. Sliders set how much crossings, traffic lights, hills, quiet paths and a different way home matter.

```bash
npm install
npm run dev
```

There are no API keys and no server: everything runs in the browser. `npm run build` produces a static site in `dist/` that can be hosted anywhere.

## How it decides

1. **Data.** Paths, roads, crossings and traffic lights come from OpenStreetMap (Overpass API). Suburbs and aerial photos come from NSW Spatial Services. Heights come from Mapterhorn LiDAR, checked against SRTM and the NSW 5 m model.
2. **Graph** (`src/engine/graph.ts`). For walking, each side of a road is separate and each junction is split into its street corners, so a lap of a block is zero crossings and changing sides is one. For cycling, crossings come from turns: left turns are free, right turns across traffic and crossing equal or bigger roads count.
3. **Search** (`src/engine/loops.ts`). Prices thousands of possible loops, then repeatedly cuts a stretch out of the best ones and re-solves it. The best three that differ by at least half are shown (a little less if the area has few options), including a true loop where one exists.

What each slider position means is in `src/engine/priorities.ts`. The base trade-offs (what a crossing or a rough surface is "worth" in metres) are in `src/engine/rules.ts`.

Sliders never override safety: unprotected crossings of main roads stay off limits at every setting.

## Good to know

- Primary and trunk roads are only crossed at lights or marked crossings. Bridges and underpasses don't count as crossings.
- Two halves of a divided road, crossed together, count as one crossing.
- Stroller routes leave out stairs, stiles, narrow gates, sand and rough tracks, stay off roads with no footpath, and pay extra for anything steeper than 6%. They only know what's in OpenStreetMap, so an unmapped step or high kerb can still turn up.
- Bike routes avoid ordinary footpaths, because adults can't ride on them in NSW.
- Many suburban footpaths aren't in OpenStreetMap. The app still uses those streets, and shows how much of a walk has no confirmed footpath.

## Commands

| Command | Purpose |
|---|---|
| `npm test` | Engine tests |
| `node scripts/try-area.ts walk 151.18 -33.896 5000 hills=4,quiet=3` | Run a real search in the terminal |
| `npm run suburbs` | Refresh the suburb list |
| `node scripts/build-terrain-fixes.ts` | Rebuild the Sydney terrain corrections (about 15 minutes, resumable) |

## Data credits

- Paths and roads © OpenStreetMap contributors, under the [ODbL](https://www.openstreetmap.org/copyright). Basemap by OpenFreeMap and OpenMapTiles.
- Suburbs, aerial imagery and the 5 m elevation model © State of New South Wales (Spatial Services).
- Terrain from Mapterhorn and NASA SRTM. `public/terrain-fixes.png` is derived from these and the NSW elevation model.
