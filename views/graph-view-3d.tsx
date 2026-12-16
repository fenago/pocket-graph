import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { GestureDetector, GestureHandlerRootView, usePanGesture, usePinchGesture, useSimultaneousGestures } from 'react-native-gesture-handler';
import Animated, { cancelAnimation, useAnimatedStyle, useReducedMotion, useSharedValue, withDecay, withTiming, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { placeLabels } from './labels';
import { groups3dLayout, layered3dLayout, layeredLayout, web3dLayout, type XYZ } from './layout';
import type { Dot, Picture } from './picture';

/**
 * The graph as a ball of dots you turn with a finger (pinch to zoom). The layout is worked out once; turning runs
 * on the UI thread. Dots in front are bigger, brighter and on top. Every dot is a button with a spoken label, and
 * nothing keeps moving when Reduce Motion is on.
 */
export type GraphLayout = 'web' | 'layers' | 'groups';
export type ViewColors = { text: string; faint: string; line: string; background: string; accent: string; kind: Record<string, string> };
export type GraphView3DProps = {
  picture: Picture;
  layout?: GraphLayout;
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  /** The dot in the middle (for example, the person). It links to everything lightly. */
  center?: string;
  /** Show names on the front half, not only on the tapped dot and its neighbors. Default true. */
  names?: boolean;
  dark?: boolean;
  colors?: Partial<ViewColors>;
  /** True while a finger is on the view, so the page around it can stop scrolling. */
  onTouching?: (on: boolean) => void;
  /** The words on screen, for other languages. */
  words?: { reset?: string; describe?: (dots: number) => string; dot?: (d: Dot, links: number) => string };
};

type Cam = { yaw: SharedValue<number>; pitch: SharedValue<number>; zoom: SharedValue<number>; R: number; cx: number; cy: number };
type LabelBox = { dx: number; dy: number; w: number; h: number };
const PITCH_MAX = 1.4;
const LIGHT = ['#2a78d6', '#1baa78', '#b8730a', '#5b4bc4', '#c8455f', '#0f7f8f', '#7a6a00', '#8a3fa0'];
const DARK = ['#6aa9f5', '#3fd0a0', '#f0b040', '#a79bf5', '#f58ba0', '#4fc6d6', '#d6c444', '#d08be6'];

/** One color per kind, in the order the kinds are given. */
export const kindColors = (kinds: readonly string[], dark = false): Record<string, string> => Object.fromEntries(kinds.map((k, i) => [k, (dark ? DARK : LIGHT)[i % LIGHT.length]]));

/** Turn a point by yaw, then pitch, and put it in perspective. z > 0 is toward you. */
function project(p: XYZ, yaw: number, pitch: number) {
  'worklet';
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x1 = p.x * cy + p.z * sy;
  const z1 = -p.x * sy + p.z * cy;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const y2 = p.y * cp - z1 * sp;
  const z2 = p.y * sp + z1 * cp;
  const k = 4 / (4 - z2);
  return { x: x1 * k, y: y2 * k, z: z2, k };
}
const clamp = (v: number, lo: number, hi: number) => {
  'worklet';
  return Math.min(hi, Math.max(lo, v));
};

/** A light outline of the ball, so it reads as something you can turn. */
function Rim({ v, color }: { v: Cam; color: string }) {
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: v.cx }, { translateY: v.cy }, { scale: v.zoom.get() }] }));
  const d = v.R * 2.1;
  return <Animated.View pointerEvents="none" style={[{ position: 'absolute', left: -d / 2, top: -d / 2, width: d, height: d, borderRadius: d / 2, borderWidth: 1, borderColor: color, opacity: 0.22 }, style]} />;
}

function Line3({ a, b, v, color, on, dimmed, faint }: { a: XYZ; b: XYZ; v: Cam; color: string; on: boolean; dimmed: boolean; faint: boolean }) {
  const style = useAnimatedStyle(() => {
    const p = project(a, v.yaw.get(), v.pitch.get());
    const q = project(b, v.yaw.get(), v.pitch.get());
    const s = v.R * v.zoom.get();
    const x1 = v.cx + p.x * s;
    const y1 = v.cy + p.y * s;
    const x2 = v.cx + q.x * s;
    const y2 = v.cy + q.y * s;
    const len = Math.max(0.01, Math.hypot(x2 - x1, y2 - y1));
    const depth = (p.z + q.z) / 2;
    return {
      opacity: (on ? 0.95 : faint ? (dimmed ? 0.12 : 0.35) : dimmed ? 0.06 : 0.55) * clamp(0.45 + depth * 0.35, on ? 0.8 : 0.15, 1),
      zIndex: Math.round((depth + 1) * 1000),
      transform: [{ translateX: (x1 + x2) / 2 }, { translateY: (y1 + y2) / 2 }, { rotate: `${Math.atan2(y2 - y1, x2 - x1)}rad` }, { scaleX: len / 100 }],
    };
  });
  return <Animated.View pointerEvents="none" style={[{ position: 'absolute', left: -50, top: on ? -1.25 : -0.75, width: 100, height: on ? 2.5 : 1.5, backgroundColor: color }, style]} />;
}

function Dot3({ id, p, v, size, children, onPress, label, selected, dim, lit }: { id: string; p: XYZ; v: Cam; size: number; children: React.ReactNode; onPress: () => void; label: string; selected: boolean; dim: boolean; lit: boolean }) {
  const style = useAnimatedStyle(() => {
    const q = project(p, v.yaw.get(), v.pitch.get());
    const s = v.R * v.zoom.get();
    return {
      opacity: (dim ? 0.25 : 1) * clamp(0.55 + q.z * 0.45, lit ? 0.85 : 0.25, 1),
      zIndex: Math.round((q.z + 1) * 1000) + 1,
      transform: [{ translateX: v.cx + q.x * s }, { translateY: v.cy + q.y * s }, { scale: clamp(q.k * (0.7 + 0.3 * v.zoom.get()), 0.5, 2) }],
    };
  });
  return (
    <Animated.View style={[{ position: 'absolute', left: -size / 2, top: -size / 2 }, style]}>
      <Pressable testID={`graph3d-${id}`} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }} hitSlop={12} onPress={onPress}>
        {children}
      </Pressable>
    </Animated.View>
  );
}

function Label3({ p, v, text, always, bold, color, bg, box }: { p: XYZ; v: Cam; text: string; always: boolean; bold: boolean; color: string; bg: string; box: LabelBox }) {
  const style = useAnimatedStyle(() => {
    const q = project(p, v.yaw.get(), v.pitch.get());
    const s = v.R * v.zoom.get();
    return {
      opacity: always ? clamp(0.5 + q.z * 0.5, 0.9, 1) : clamp(q.z * 2.5, 0, 1),
      zIndex: Math.round((q.z + 1) * 1000) + 2,
      transform: [{ translateX: v.cx + q.x * s + box.dx }, { translateY: v.cy + q.y * s + box.dy }],
    };
  });
  return (
    <Animated.View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={[{ position: 'absolute', left: 0, top: 0, width: box.w, alignItems: 'center' }, style]}>
      <Text allowFontScaling={false} numberOfLines={box.h > 14 ? 2 : 1} style={{ fontSize: 10.5, lineHeight: 12.5, fontWeight: bold ? '700' : '500', color, textAlign: 'center', backgroundColor: bg, borderRadius: 4, overflow: 'hidden', paddingHorizontal: 2 }}>
        {text}
      </Text>
    </Animated.View>
  );
}

export function GraphView3D({ picture, layout = 'web', selected = null, onSelect, center, names = true, dark = false, colors, onTouching, words }: GraphView3DProps) {
  const { dots, lines } = picture;
  const kinds = useMemo(() => [...new Set(dots.map((d) => d.kind))].sort(), [dots]);
  const c: ViewColors = {
    text: dark ? '#f5f5f2' : '#1f1f1d',
    faint: dark ? '#4a4a46' : '#d4d2ca',
    line: dark ? '#a8a69e' : '#6b6a64',
    background: dark ? '#161614' : '#ffffff',
    accent: dark ? '#6aa9f5' : '#1d5fb4',
    ...colors,
    kind: { ...kindColors(kinds, dark), ...colors?.kind },
  };
  const still = useReducedMotion();
  const [w, setW] = useState(0);
  const h = w * 1.05;
  const yaw = useSharedValue(0.5);
  const pitch = useSharedValue(-0.25);
  const zoom = useSharedValue(1);
  const zoomAtStart = useSharedValue(1);
  const mid = center && dots.some((d) => d.id === center) ? center : null;

  const pos = useMemo(() => {
    const rest = dots.filter((d) => d.id !== mid);
    if (layout === 'groups') return groups3dLayout(mid ?? '', rest.map((d) => ({ ref: d.id, group: d.kind })), kinds);
    if (layout === 'layers') {
      const kindAt = new Map(dots.map((d) => [d.id, kinds.indexOf(d.kind)]));
      return layered3dLayout(layeredLayout(rest.map((d) => d.id), lines, { order: (r) => kindAt.get(r) ?? 0 }).pos, mid ?? '');
    }
    return web3dLayout(dots.map((d) => d.id), lines, { pinned: mid ?? undefined });
  }, [dots, lines, kinds, mid, layout]);

  const v: Cam = { yaw, pitch, zoom, R: w * 0.38, cx: w / 2, cy: h / 2 };
  const linked = new Set(selected ? lines.filter((l) => l.a === selected || l.b === selected).flatMap((l) => [l.a, l.b]) : []);
  const degree = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of lines) for (const id of [l.a, l.b]) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [lines]);
  const sizeOf = (d: Dot) => (d.id === mid ? 32 : 14 + Math.min(8, (degree.get(d.id) ?? 0) * 1.2));

  // Names are placed so none cover each other, each time the ball stands still. While it turns they ride along.
  const [boxes, setBoxes] = useState<Map<string, LabelBox>>(new Map());
  const relabel = () => {
    if (!w) return;
    const s = v.R * zoom.get();
    const at = new Map(
      dots.flatMap((d) => {
        const p = pos.get(d.id);
        if (!p) return [];
        const q = project(p, yaw.get(), pitch.get());
        return [[d.id, { x: v.cx + q.x * s, y: v.cy + q.y * s, z: q.z, k: q.k }] as const];
      }),
    );
    const items = dots.flatMap((d) => {
      const a = at.get(d.id);
      const prio = selected === d.id ? 0 : d.marked || linked.has(d.id) ? 2 : names && !selected && a && a.z > 0 ? 3 : -1;
      if (!a || prio < 0 || a.x < 0 || a.y < 0 || a.x > w || a.y > h) return [];
      return [{ ref: d.id, x: a.x, y: a.y, r: (sizeOf(d) * Math.min(2, a.k)) / 2, text: d.label, prio }];
    });
    const front = dots.flatMap((d) => {
      const a = at.get(d.id);
      return a && a.z > -0.2 ? [{ ref: d.id, x: a.x, y: a.y, r: (sizeOf(d) * a.k) / 2 }] : [];
    });
    const out = new Map<string, LabelBox>();
    for (const [id, b] of placeLabels(items, { w, h }, front)) {
      const a = at.get(id)!;
      out.set(id, { dx: b.x - a.x, dy: b.y - a.y, w: b.w, h: b.h });
    }
    setBoxes(out);
  };
  const relabelRef = useRef(relabel);
  useLayoutEffect(() => {
    relabelRef.current = relabel;
  });
  const relabelNow = useCallback(() => relabelRef.current(), []);
  useEffect(() => {
    relabelRef.current();
  }, [w, picture, pos, selected, names]);

  const touching = (on: boolean) => onTouching?.(on);
  const pan = usePanGesture({
    minDistance: 4,
    onBegin: () => {
      'worklet';
      cancelAnimation(yaw);
      cancelAnimation(pitch);
      scheduleOnRN(touching, true);
    },
    onUpdate: (e) => {
      'worklet';
      yaw.set(yaw.get() + e.changeX * 0.012);
      pitch.set(clamp(pitch.get() - e.changeY * 0.012, -PITCH_MAX, PITCH_MAX));
    },
    onDeactivate: (e) => {
      'worklet';
      if (still) return;
      yaw.set(
        withDecay({ velocity: e.velocityX * 0.012, deceleration: 0.995 }, (done) => {
          if (done) scheduleOnRN(relabelNow);
        }),
      );
      pitch.set(withDecay({ velocity: -e.velocityY * 0.012, deceleration: 0.995, clamp: [-PITCH_MAX, PITCH_MAX] }));
    },
    onFinalize: () => {
      'worklet';
      scheduleOnRN(touching, false);
      if (still) scheduleOnRN(relabelNow);
    },
  });
  const pinch = usePinchGesture({
    onBegin: () => {
      'worklet';
      zoomAtStart.set(zoom.get());
    },
    onUpdate: (e) => {
      'worklet';
      zoom.set(clamp(zoomAtStart.get() * e.scale, 0.6, 3));
    },
    onFinalize: () => {
      'worklet';
      scheduleOnRN(relabelNow);
    },
  });
  const gesture = useSimultaneousGestures(pan, pinch);
  const reset = () => {
    const d = still ? 0 : 400;
    yaw.set(withTiming(0.5, { duration: d }));
    pitch.set(withTiming(-0.25, { duration: d }));
    zoom.set(
      withTiming(1, { duration: d }, (done) => {
        if (done) scheduleOnRN(relabelNow);
      }),
    );
  };
  const resetWord = words?.reset ?? 'Reset view';

  return (
    <View>
      <GestureHandlerRootView style={{ width: '100%' }}>
        <GestureDetector gesture={gesture}>
          <View onLayout={(e) => setW(e.nativeEvent.layout.width)} accessibilityLabel={words?.describe?.(dots.length) ?? `Graph with ${dots.length} things`} style={{ width: '100%', height: h || 320, overflow: 'hidden' }}>
            {w > 0 ? (
              <>
                <Rim v={v} color={c.line} />
                {mid
                  ? dots.map((d) => {
                      const a = pos.get(mid);
                      const b = pos.get(d.id);
                      return d.id === mid || !a || !b ? null : <Line3 key={`s-${d.id}`} a={a} b={b} v={v} color={c.kind[d.kind]} on={false} dimmed faint />;
                    })
                  : null}
                {lines.map((l) => {
                  const a = pos.get(l.a);
                  const b = pos.get(l.b);
                  if (!a || !b) return null;
                  const on = selected === l.a || selected === l.b;
                  return <Line3 key={`l-${l.a}-${l.rel}-${l.b}`} a={a} b={b} v={v} color={on ? c.accent : c.line} on={on} dimmed={!!selected && !on} faint={!on && !!(l.faint || l.suggested)} />;
                })}
                {dots.map((d) => {
                  const p = pos.get(d.id);
                  if (!p) return null;
                  const size = sizeOf(d);
                  const on = selected === d.id;
                  const n = degree.get(d.id) ?? 0;
                  return (
                    <Dot3 key={d.id} id={d.id} p={p} v={v} size={size} selected={on} lit={on || linked.has(d.id)} dim={!!selected && !on && !linked.has(d.id)} label={words?.dot?.(d, n) ?? `${d.label}, ${d.kind}, ${n} ${n === 1 ? 'link' : 'links'}`} onPress={() => onSelect?.(on ? null : d.id)}>
                      <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: c.kind[d.kind], borderWidth: on || d.marked ? 3 : 0, borderColor: on ? c.text : c.accent }} />
                    </Dot3>
                  );
                })}
                {dots.map((d) => {
                  const p = pos.get(d.id);
                  const box = boxes.get(d.id);
                  if (!p || !box) return null;
                  const on = selected === d.id;
                  return <Label3 key={`t-${d.id}`} p={p} v={v} text={d.label} always={on || !!d.marked || linked.has(d.id)} bold={on} color={c.text} bg={c.background} box={box} />;
                })}
              </>
            ) : null}
          </View>
        </GestureDetector>
      </GestureHandlerRootView>
      <Pressable accessibilityRole="button" accessibilityLabel={resetWord} onPress={reset} hitSlop={10} style={{ position: 'absolute', right: 4, top: 4, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 16, backgroundColor: c.faint, zIndex: 5000 }}>
        <Text style={{ fontSize: 13, fontWeight: '700', color: c.text }}>{resetWord}</Text>
      </Pressable>
    </View>
  );
}
