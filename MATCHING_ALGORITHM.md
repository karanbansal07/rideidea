# Matching Algorithm (`MATCHING_ALGORITHM.md`)

Implemented in [src/services/geo.js](./src/services/geo.js) and [src/services/matching.js](./src/services/matching.js).

## 1. Geographic Pre-Filtering (Avoiding O(N²) Scans)
Every ride with coordinates is indexed into discrete spatial grid cells (`toGridCell(lat, lng, cellSizeDeg)`):
- Default cell size: `0.015°` (~1.65 km latitude).
- When searching matches for a ride, `getNeighborGridCells()` computes only the bounding grid cells covering `maxPickupDistanceKm` and `maxDestinationDistanceKm`.
- SQLite filters candidates using indexed `pickup_cell IN (...)`, `dest_cell IN (...)`, and `ABS(departure_time - ?) <= windowMs`.
- Measured on 500 rides / 200 users (`npm run bench`): **97.8% reduction in evaluated candidates** (11 vs 499).

## 2. Pairwise Compatibility Checks
Before scoring, pairs are rejected if any hard constraint fails:
1. Departure time difference > `maxDepartureDiffMinutes` (default `20` min)
2. Pickup Haversine distance > `maxPickupDistanceKm` (default `1.5` km)
3. Destination Haversine distance > `maxDestinationDistanceKm` (default `2.5` km)
4. Travel bearing cosine < `minBearingCosine` (default `0.1`, rejects opposite/reverse trips)
5. Combined route detour ratio > `maxDetourRatio` (default `1.45`)
6. Mutual user block exists between participants

Road distance is estimated using urban circuity factor (`ROAD_DISTANCE_FACTOR=1.28`) when no external routing API is configured.

## 3. Normalized Scoring Formula (`[0, 1]`)
```text
MATCH_SCORE =
    pickup_weight      * pickup_score +
    destination_weight * destination_score +
    time_weight        * time_score +
    route_weight       * route_score
```
Default normalized weights (configurable via env vars):
- `MATCH_WEIGHT_PICKUP=0.30`
- `MATCH_WEIGHT_DESTINATION=0.30`
- `MATCH_WEIGHT_TIME=0.20`
- `MATCH_WEIGHT_ROUTE=0.20`

Where:
- `pickup_score = clamp01(1 - pickupDistKm / maxPickupDistanceKm)`
- `destination_score = clamp01(1 - destDistKm / maxDestinationDistanceKm)`
- `time_score = clamp01(1 - timeDiffMin / maxDepartureDiffMinutes)`
- `route_score = clamp01(0.45 * overlapRatio + 0.35 * directionScore + 0.20 * detourScore)`

Minimum acceptance threshold: `MIN_MATCH_SCORE=0.45`.

## 4. Optimal Group Formation (2 or 3 Passengers)
`selectOptimalGroups()` evaluates both 2-passenger and feasible 3-passenger combinations:
- Strictly enforces every member's `maxFellows` capacity (a 2-fellow rider is never placed into a 3-person group).
- Verifies triangle proximity between passenger B and passenger C for 3-person groups.
- Ranks groups by: `objective = avgScore - 0.04 * maxDetourKm - 0.008 * maxWaitMinutes + (groupSize === 3 ? 0.05 : 0)`.
- Computes exact fare breakdown via the independent fare engine (`src/services/fare.js`).

## 5. Concurrency Safety
- Proposal creation deduplicates active pending proposals for the exact same member set inside a `BEGIN IMMEDIATE` transaction.
- Accepting a proposal verifies the user is not already confirmed in another active ride (`CONFIRMED`, `READY`, or `IN_PROGRESS`), preventing double-booking.
- Direct ride joins/accepts verify `acceptedCount < max_fellows` inside `BEGIN IMMEDIATE`, guaranteeing capacity is never exceeded under simultaneous requests.
