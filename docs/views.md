# 3D graph screens

`pocket-graph/views` shows any PocketGraph as a ball of dots you turn with a finger.

| Built today | Planned (the design below) |
|---|---|
| Web, layers and groups layouts | Time axis, path and focus views |
| Turn, pinch to zoom, tap a dot, reset | Skia drawing for thousands of dots |
| Names that don't cover each other, light and dark, Reduce Motion, spoken labels | A plain list view, saved positions |

```tsx
import { GraphView3D, loadPicture } from 'pocket-graph/views';

const picture = await loadPicture(query, { scope: 'me', audience: 'device' }, { faint: ['mentioned with'] });
<GraphView3D picture={picture} layout="web" selected={id} onSelect={setId} />
```

It draws up to 150 dots by default and returns `hidden`, the number that did not fit. Private things are left out unless
you pass `showPrivate`. It needs react-native-gesture-handler 3, react-native-reanimated 4 and react-native-worklets, all
of which are in Expo Go. A working app is in [examples/expo-app](../examples/expo-app).

---

# The full design

Written before the screens above. Where they differ, the code and the section above are right.

## 0. In plain words

Any app that uses pocket-graph can show its graph as a picture you turn with a finger: the whole web, one plane
per kind, groups as bubbles, a time axis, one thing and its neighbors, and the "how we know this" chain. The app
passes its query layer and schema; the screens work out colors, shapes, legends and labels from the schema. The
same content is always available as a plain list, so nobody needs to see or spin anything to use it.

## 1. Package boundary

| Package | Holds | Depends on |
|---|---|---|
| `@pocket-graph/core` | unchanged; stays free of React Native | nothing |
| `@pocket-graph/views` (new, optional) | the screens, layouts, look, gestures, list view | core **types** only, plus peers: `react`, `react-native`, `@shopify/react-native-skia`, `react-native-reanimated`, `react-native-gesture-handler`, `react-native-worklets` |

- Views read the graph only through the frozen contracts: `GraphQuery`, `Schema` / `CompiledSchema`, `Path`,
  `Why`, plus one small read port for groups (below). Never through tables, so any `Sql` adapter works.
- Views never import a router. Navigation goes out through `onOpen`. The starter emits the route files (section 7).
- Inside views, a pure part (`model/`: layouts, look, dimensions, level of detail, label rules) has no React
  Native imports and is tested with bun. Only `render/` and `screens/` touch React Native.
- Same license as core (Apache-2.0). Same rules: no network, no telemetry, no app-domain words.
- Phase 1 (before extraction): `views/`, beside `adapters/`, with its own
  ESLint block (React Native and the four peers allowed; the app's `@/…` imports, routers and network refused).
  Later: `packages/views`.

### The main component

```tsx
<GraphView3D
  query={q}                 // GraphQuery
  schema={compiled}         // CompiledSchema (or Schema)
  scope={scope}
  audience="device"         // default 'device'; passed to every query call unchanged
  view={{ type: 'web' }}    // or 'layers' | 'groups' | 'time' | 'focus' | 'path' | 'facet' (section 3)
  groups={groupsRead}       // optional GroupsRead; the groups view is hidden without it
  look={look}               // optional overrides; otherwise worked out from the schema
  sensitive="hide"          // 'hide' (default) | 'dot' | 'show'
  marks={marks}             // optional: app badges per node id { tone: 'alert' | 'note'; text: string }
  words={words}             // optional: every string on screen, for the app's languages
  cache={positionCache}     // optional: saved positions (section 5)
  onOpen={(node) => …}      // tap "Open" on a selected node
/>
```

```ts
/** The only new read port. A helper in pocket-graph/groups builds it from a Sql (listGroups, groupText). */
export interface GroupsRead {
  list(scope: string, a: Ask): Promise<{ id: string; recipe: string; title: string; members: string[]; sensitive: boolean }[]>;
  text(id: string, a: Ask): Promise<string | null>;
}
```

### Privacy: labels follow the query rules

- Every read passes `{ scope, audience }` straight to the query layer, so `audience: 'cloud'` drops sensitive rows
  in SQL exactly like any other caller. Views add no second filter that could disagree.
- On top of that, for `audience: 'device'`, the `sensitive` prop decides what the screen shows for a sensitive node,
  edge or group: `'hide'` leaves it out (a count says "3 private items not shown"); `'dot'` draws a plain dot labeled
  "Private item", with no name, kind or links named; `'show'` shows it like any other. Group titles and summaries
  follow the group's own `sensitive` flag.
- Route params, deep links, logs and saved positions carry node ids only, never names or text.
- Views draw on the phone and send nothing anywhere. A screenshot is the person's own act; views do not export images.

## 2. Rendering choice

Facts checked against the SDK 58 docs on December 15, 2026: `@shopify/react-native-skia` (recommended 2.14.0) and
`expo-gl` (~58.0.4) are both included in Expo Go; `react-native-gesture-handler` and `react-native-reanimated` are too.
The expo-gl page says three.js and similar libraries do not run inside worklets, that some older Android phones lack
WebGL2, and that many WebGL2 methods are not implemented. react-native-wgpu needs the New Architecture,
React Native 0.81 or later, Android API 26 or later, and is not in Expo Go.

| Option | Smoothness on older phones | Size | Expo Go | Upkeep | License |
|---|---|---|---|---|---|
| **A. Skia, our own 3D projection** (recommended) | Drawing and the camera run on the UI thread (Reanimated worklets); the JS thread stays free for the app's own work | One native library; views' own JS is small | Yes | Small: the projection is ~40 lines, already proven in a plain-views version | MIT |
| B. expo-gl + three.js (or react-three-fiber native) | Real depth and lighting, but the render loop runs on the JS thread, so it competes with everything else the app does | three.js adds a large JS bundle (measure with `npx expo export`) | Yes | Two big moving libraries; WebGL2 gaps on older Android; react-three-fiber warns the iOS simulator's GL is unreliable | MIT |
| C. react-native-wgpu (WebGPU) | Fastest ceiling, modern GPU API | Dawn native binaries | No (dev build only) | Youngest option; raises Android minimum to API 26 | MIT |
| D. Plain views + Reanimated (one animated view per dot and line) | Smooth up to about 150 dots; each dot is a native view | No new library | Yes | Already works in one app | n/a |

**Recommendation: A.** A graph picture is dots, lines, a few translucent bubbles and planes, and up to a dozen
labels. It needs no lighting or meshes, so a real 3D engine buys little and costs the JS thread. Skia draws thousands
of dots per frame from a Reanimated value, works in Expo Go (so the field-notes example runs without a build), and
behaves the same on iPhone and Android.

How it draws: positions live in one shared array; the camera (yaw, pitch, zoom, pan) is a set of shared values; each
frame a worklet projects every point, sorts by depth, and records one Skia picture (lines behind, then dots, far ones
smaller and fainter). Labels are not drawn in Skia: at most 12 React Native `Text` views (the selected node, its
neighbors, the nearest dots) follow the projection through animated styles, so large text, every script and
right-to-left languages work for free. (Confirm the Skia 2.14 picture + Reanimated API in its docs before coding.)

**Fallbacks, in order:** the same Skia canvas in 2D (flat layout, pinch and pan, no spin); then the list view
(section 6), which is always one tap away. Option D stays only as a stopgap renderer if an app refuses Skia, capped at
150 dots. Option C can be added later behind the same `GraphView3D` props if a real need appears.

## 3. The views

Every view is built from the schema and the query layer; no app code is needed.

| View | What you see | Made from |
|---|---|---|
| **Web** | the whole graph as a ball; linked things pull together | `nodes()` per layer (paged) + `neighbors()`; 3D force layout |
| **Layers** | one plane per kind, stacked (things on top, then records, sources, groups, approved); links run between planes | `KindDef.layer` order, then kind order in the schema; 2D layout inside each plane; more than 8 kinds: small ones share an "other" plane |
| **Groups** | each group a translucent bubble sized by its members; tap to open it and see its members | `GroupsRead.list`; bubbles placed by shared members and edges between members; a node in several groups sits in the first, with faint lines to the others |
| **Time** | depth is time: each thing a rod from `first_on` to `ended`, each record a dot on its day; a cut plane for "as of" | `first_on`, `last_on`, `ended`, `valid_from`, `valid_until`; the "as of" plane runs `nodes({ when: { asOf } })`, so it agrees with queries. Partial days (`2024`, `2024-06`) are drawn as a span with soft ends. Undated things sit on a "no date" shelf |
| **Focus** | one thing in the middle, rings for 1, 2 and 3 hops (default 2) | `neighbors()` hop by hop; at most 40 per ring, then a "+12 more" bubble |
| **Path** | the "how we know this" chain as a gentle curve, each link named; other paths faint | `path()` / `paths({ k: 3 })`, or `why()` steps; tap a link for its proof quote (`proofOf`) |
| **Facet** ("by …") | split into planes, or color by, any dimension the schema has | `dimensionsOf(schema)` (below) |

**Dimensions found automatically** (`dimensionsOf`): always the core columns `layer`, `kind`, `state`, `suggested`,
origin type (provenance), `sensitive` (counts only when hidden); plus every indexed prop with an `enum` list. With the
starter's standard metadata that means certainty, status, polarity (said or denied), author, subject, sensitivity and
language, with no extra work. A prop on only some kinds puts the rest in "not set".

**Look worked out from the schema** (`lookOf(schema)`, deterministic, overridable by the `look` prop):
- Color per kind from a color-blind-safe palette of 8 (Okabe-Ito order), assigned in schema order, with light and dark
  variants checked for contrast.
- Shape per layer: thing circle, record square, source page, group ring, approved diamond.
- A one- or two-letter mark inside the dot from `KindDef.label`, and the legend from `KindDef.label` / `RelDef.label`.
- Standard metadata changes the stroke, never only the color: suggested is dashed, possible or suspected is hollow,
  denied is crossed out and its label reads "not …", ended is faded, sensitive carries a small lock.

## 4. Gestures

| Gesture | Does |
|---|---|
| one finger drag | rotate (yaw and pitch, pitch clamped so it never flips) |
| pinch | zoom toward the fingers |
| two finger drag | pan |
| tap | select: the dot rings, neighbors light up, a bottom sheet names it |
| double tap | focus: the camera flies to it and the view becomes Focus on it |
| long press | details sheet: kind, dates, props, links, "why" |
| reset button | back to the starting camera (always visible) |
| + / − buttons | zoom without pinching (for one hand, switch control and tests) |

- Built with gesture-handler v3's hook gestures (pan, pinch, tap, long press; tap and double tap exclusive, pan and
  pinch together). All math runs in worklets.
- Inertia: rotation and pan coast with a decay after the finger lifts and stop at the next touch.
- Hit testing runs in the same worklet: the nearest projected dot within 22 points of the finger, front-most first.
- No auto-spin ever starts by itself. With reduce motion on, the camera jumps instead of flying and there is no inertia.

## 5. Scale and performance

Target phones: an iPhone 11 (A13) and a 2020 mid-range Android, in a release build.

- **Frame budget:** the per-frame worklet (project, sort, record) gets 8 ms at 60 Hz. The JS thread does nothing per frame.
- **Limits (to confirm by measurement, section 8):** up to 2,000 dots and 4,000 lines at full detail; 12 labels.
- **Level of detail:** far dots shrink to points; lines fade with distance and are dropped first when over budget;
  above the dot limit, each group (or kind, without groups) far from the camera is drawn as one bubble with a count,
  and opens up as you zoom toward it.
- **Layout off the JS thread:** layouts are pure functions in `model/`, run on a background worklet runtime from
  react-native-worklets (check the 0.13 API), or else in chunks that give the thread back every 16 ms (the core's
  `tick`). Over 300 nodes the force layout uses an octree, not every pair. A progress line says what is happening
  ("Placing 1,240 dots…").
- **Cached positions:** keyed by scope, view, schema `rev` and a signature of node and edge ids. A small change keeps
  old positions and places new dots near their neighbors with a short settle, so the picture does not jump.
  `sqlPositionCache(sql)` stores them in `pg_view_positions` (ids and numbers only); `dropViewCache(sql, scope)` must
  be called on the same path as `dropScope`.
- **Automatic step down:** the first 60 frames are timed. Median over 20 ms: one level of detail down. Still slow:
  the 2D canvas, with a short note "Showing a flat map on this phone". The choice is remembered per device.
- **Startup:** views are imported only by the graph routes, never by the app's first screen.

## 6. Accessibility

- **A list view with the same content**, one tap away on every graph screen: grouped by the current view's split
  (by kind, by group, by year, by hop), each row a button with the name, kind and link count, opening the same
  details sheet. The flat 2D canvas is a second, visual alternative.
- **Screen readers:** the canvas itself is hidden from VoiceOver and TalkBack. Over it, a small layer of real
  elements: the selected node ("Oak by the river, plant, 5 links, selected"), then each lit neighbor with the link
  in words ("seen at North Meadow"). Actions: next link, focus, details, reset view. Changing the selection announces it.
- **Reduced motion:** follows the system setting by default (no auto-spin, no fly-to, no inertia).
- **Large text:** labels and sheets are React Native text and scale; with very large text fewer labels show and
  the sheet carries the names.
- **Color-blind safe:** Okabe-Ito palette, plus shape per layer and a letter mark per kind; every state also has a
  stroke style; the legend always shows shape, mark and word together. Nothing is shown by color alone.
- **Buttons:** reset, zoom and list are at least 44 points, labeled, and reachable with one thumb.

## 7. Pre-wiring

**From the starter.** `compileSpec(spec, { screens: true })` adds `starter.screens`: a list of `{ path, code }` text
files (the starter still imports nothing from React Native; it only writes text). A small CLI writes them into an
Expo Router app:

```
app/graph/_layout.tsx      stack for the graph screens
app/graph/index.tsx        whole graph: view switcher (Web, Layers, Groups, Time, By…) and List
app/graph/thing/[id].tsx   Focus on one node + its details
app/graph/path.tsx         Path between ?from=<id>&to=<id>
graph/look.ts              the look worked out from the schema, as editable code
graph/provider.tsx         one place the app hands over its GraphQuery, schema, scope and GroupsRead
```

Params are node ids only. The field-notes example app is generated this way and is the package's living demo.

**In the first host app.** Host-specific file paths are kept out of this page (it ships with the public package);
the host's own architecture docs list them.
1. Its map screen: the hand-made 3D map (one view per dot) is replaced by `GraphView3D` (web, layers, groups, focus),
   with its current group colors as a `look` and its badges as `marks`. Its 2D map stays the default first view;
   3D is one tap away. The old 3D component is deleted once the new one matches it.
2. Its thing pages: a small Focus view (1 hop) with "Open in map", which opens the Focus route.
3. Its answer path picture: the text chain stays first (it reads well and works with a screen reader); a
   "See it in 3D" button opens the Path view with the cited ids. It never opens by itself.

## 8. Test plan

- **Pure (bun, every commit):** layouts are the same for the same graph; `dimensionsOf` and `lookOf` on the
  field-notes schema with and without standard metadata; palette contrast in light and dark; level-of-detail choice
  at 1x, 10x and 30x generator data; label rules for every `sensitive` × `audience` pair (no sensitive name ever in
  'hide' or 'dot', none at all with 'cloud'); the octree layout matches the exact one closely at small sizes.
- **Performance (release builds, both target phones, 200 / 1,000 / 3,000 nodes):** 10 seconds of turning: p95 frame
  time (Xcode Instruments; `adb shell dumpsys gfxinfo` on Android), JS thread idle while turning, memory added, time
  to first picture with and without cached positions, and that the step down fires on a slowed phone. Results go in
  the package's benchmarks page; no regression over 10% without a note.
- **Gestures (Maestro, iOS and Android, on the field-notes example):** swipe rotates (a debug camera readout changes),
  tap selects (the selected element appears), double tap opens Focus, long press opens details, reset restores the
  readout, + and − zoom, list toggle shows the same names. If Maestro has no two-finger command, pinch and two-finger
  pan are covered by the + / − buttons and by unit tests of the gesture math.
- **Screenshots:** each view at a fixed camera with reduced motion, light and dark, default and largest text,
  right-to-left, both platforms; compared to saved images with a small tolerance.
- **Manual:** a VoiceOver and TalkBack script (select, hear neighbors, move along links, open details, use the list),
  signed off by an accessibility review.

## 9. Where it sits in the plan

Build 50, after 50-0 (the core additions) merges. It needs nothing new in core: the views read edge props, many codes
and `KindDef.measure` when present and do without them otherwise. It runs in parallel with the other build-50
packages and touches none of their files.

| WP | What | Owner | Files (only this package edits them in build 50) | Depends on |
|---|---|---|---|---|
| V0 Contracts | `GraphView3D` props, `GroupsRead`, `Look`, `Dimension`, `PositionCache` types; the groups read helper; the ESLint block; install Skia with `npx expo install` | architect | `views/types.ts`, `src/groups/read.ts` (new), `eslint.config.js` (views block only), `package.json` (one line) | 50-0 |
| V1 Model | layouts (web, layers, groups, time, focus, path), `dimensionsOf`, `lookOf`, level of detail, label rules, position cache | mobile-engineer | `views/model/**`, `scripts/pocket-graph-views-selftest.ts` | V0 |
| V2 Renderer and gestures | Skia canvas, worklet projection, hit testing, inertia, labels overlay, 2D fallback, step down | mobile-engineer + performance-engineer | `views/render/**` | V0, V1 |
| V3 Screens and access | view switcher, sheets, list view, screen-reader layer, words | mobile-engineer + accessibility-reviewer | `views/screens/**` | V2 |
| V4 Starter screens | `screens: true` in `compileSpec`, the CLI, field-notes example routes | architect | `src/starter/screens.ts` (new), `src/starter/compile.ts` (option only), `scripts/pocket-graph-screens.ts` (new) | V0 |
| V5 Host adoption | map screen, thing page focus card, "See it in 3D" in answers; delete the old 3D component | mobile-engineer + imagineer | host files listed in the host's docs | V3, and 50-2 for any shared map files |
| V6 Tests | Maestro flows, screenshots, phone benchmarks | qa-tester + performance-engineer | `.maestro/07-graph-*.yaml`, screenshot baselines | V3, V4 |

Done means: `npx tsc --noEmit`, `npx expo lint`, the views self-test and the contracts self-test pass; the
field-notes example runs in Expo Go; the phone benchmarks meet section 5 or the step down is shown to work.

## 10. Decisions (December 15, 2026)

1. **Renderer:** Skia with our own 3D math, as recommended in §2. Adding it to an app is a native change, so it
   needs a new store build, not an over-the-air update. Measure the app-size increase before merging.
2. **Private items:** `sensitive: 'hide'` is the default. They are not drawn at all.
3. **First view:** 3D opens first. It starts in 2D automatically when a screen reader is on, larger text or
   reduced motion is turned on, or the phone is too slow for the frame budget. The list view is always one
   tap away.
