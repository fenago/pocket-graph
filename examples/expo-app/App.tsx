import * as SQLite from 'expo-sqlite';
import { StatusBar } from 'expo-status-bar';
import { createDecisions, createGraphQuery, defineSchema, graphStore, syncGraph, type GraphQuery } from 'pocket-graph';
import { expoSql } from 'pocket-graph/adapters/expo-sqlite';
import { GraphView3D, loadPicture, type GraphLayout, type Picture } from 'pocket-graph/views';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, useColorScheme, View } from 'react-native';

import { plugin, rows, schema } from './garden';

const scope = 'me';
const ask = { scope, audience: 'device' } as const;
const LAYOUTS: { id: GraphLayout; name: string }[] = [{ id: 'web', name: 'Web' }, { id: 'layers', name: 'Layers' }, { id: 'groups', name: 'Groups' }];
type Open = { query: GraphQuery; decisions: ReturnType<typeof createDecisions> };
type Fact = { key: string; text: string; proof: string };

let opening: Promise<Open> | null = null;
/** Opens the database and brings the graph up to date with the rows. */
const openGraph = () =>
  (opening ??= (async () => {
    const sql = expoSql(await SQLite.openDatabaseAsync('garden.db'));
    const store = graphStore(sql);
    await store.ensure();
    const compiled = defineSchema(schema);
    const build = async () => (await syncGraph(store, plugin, rows, scope, { schema: compiled, decisions: await decisions.active(scope) })).graph;
    const decisions = createDecisions({ sql, schema: compiled, rebuild: build });
    await build();
    return { query: createGraphQuery(sql), decisions };
  })());

export default function App() {
  const dark = useColorScheme() === 'dark';
  const [picture, setPicture] = useState<Picture | null>(null);
  const [layout, setLayout] = useState<GraphLayout>('web');
  const [selected, setSelected] = useState<string | null>(null);
  const [facts, setFacts] = useState<Fact[]>([]);
  const [merged, setMerged] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turning, setTurning] = useState(false);
  const text = { color: dark ? '#f5f5f2' : '#1f1f1d' };
  const panel = dark ? '#2a2a27' : '#f1efe8';

  const load = async () => setPicture(await loadPicture((await openGraph()).query, ask, { faint: ['mentioned with'] }));
  const attempt = (f: () => Promise<void>) => f().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => {
    void attempt(async () => {
      await load();
      // A fix made last time is still in force: show its undo.
      setMerged((await (await openGraph()).decisions.list(scope)).find((d) => d.kind === 'merge')?.id ?? null);
    });
  }, []);

  const select = (id: string | null) => {
    setSelected(id);
    setFacts([]);
    if (!id) return;
    void attempt(async () => {
      const { query } = await openGraph();
      const steps = await query.neighbors(id, { layer: 'thing', rel: ['grows in', 'planted by'] }, ask);
      const name = picture?.dots.find((d) => d.id === id)?.label ?? '';
      setFacts(
        await Promise.all(
          steps.map(async (s) => ({
            key: s.edge.id,
            text: s.edge.a === id ? `${name} ${s.edge.rel} ${s.node.name}` : `${s.node.name} ${s.edge.rel} ${name}`,
            proof: (await query.proofOf(s.edge.id, ask))[0]?.quote ?? '',
          })),
        ),
      );
    });
  };
  const fix = () =>
    attempt(async () => {
      const { decisions } = await openGraph();
      if (merged != null) {
        await decisions.undo(merged);
        setMerged(null);
      } else setMerged((await decisions.decide(scope, { kind: 'merge', into: 'plant:ashbell', from: 'plant:ash bell' })).id);
      setSelected(null);
      setFacts([]);
      await load();
    });

  return (
    <ScrollView scrollEnabled={!turning} style={{ flex: 1, backgroundColor: dark ? '#161614' : '#ffffff' }} contentContainerStyle={{ padding: 16, paddingTop: 72, gap: 14 }}>
      <StatusBar style="auto" />
      <Text accessibilityRole="header" style={[text, { fontSize: 28, fontWeight: '700' }]}>Garden graph</Text>
      {error ? <Text selectable style={{ color: dark ? '#f58ba0' : '#b3261e', fontSize: 16 }}>Something went wrong: {error}</Text> : null}
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {LAYOUTS.map((l) => (
          <Pressable key={l.id} accessibilityRole="button" accessibilityState={{ selected: layout === l.id }} onPress={() => setLayout(l.id)} style={{ paddingHorizontal: 16, paddingVertical: 12, borderRadius: 22, backgroundColor: layout === l.id ? '#1d5fb4' : panel }}>
            <Text style={[{ fontSize: 16, fontWeight: '600' }, layout === l.id ? { color: '#ffffff' } : text]}>{l.name}</Text>
          </Pressable>
        ))}
      </View>
      {picture ? <GraphView3D picture={picture} layout={layout} selected={selected} onSelect={select} dark={dark} onTouching={setTurning} /> : error ? null : <Text style={[text, { fontSize: 16 }]}>Building the graph…</Text>}
      {facts.length ? (
        facts.map((f) => (
          <View key={f.key} style={{ backgroundColor: panel, borderRadius: 12, padding: 12, gap: 2 }}>
            <Text style={[text, { fontSize: 16, fontWeight: '600' }]}>{f.text}</Text>
            <Text style={[text, { fontSize: 14, opacity: 0.8 }]}>Proof: “{f.proof}”</Text>
          </View>
        ))
      ) : (
        <Text style={[text, { fontSize: 16 }]}>Drag to turn. Pinch to zoom. Tap a dot to see its links and the words that prove them.</Text>
      )}
      <Pressable accessibilityRole="button" onPress={fix} style={{ backgroundColor: panel, borderRadius: 12, padding: 14 }}>
        <Text style={[text, { fontSize: 16, fontWeight: '600' }]}>{merged != null ? 'Undo: these are two plants' : '“Ash bell” and “Ashbell” are the same plant'}</Text>
      </Pressable>
    </ScrollView>
  );
}
