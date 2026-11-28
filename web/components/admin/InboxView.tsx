'use client';

/**
 * Mayor's inbox: citizen messages with folders (drag a message onto a folder,
 * or use the dropdown on touch screens), free-text tags, search and filters.
 *
 * v2.2 — automatic sorting. Citizens never pick a topic; this browser suggests
 * a folder and topic tags with a small multilingual model (lib/inboxModel.ts,
 * decisions in lib/inboxAi.ts), and marks the area and urgent messages without
 * any AI. No message leaves the device — only the model files are downloaded.
 *   solid chip            — the mayor's own choice (folder_id / tags)
 *   dashed, lighter, ✨   — a suggestion (ai_folder_id / ai_tags) until ✓ or ✕
 *   red «!»               — urgent, in every folder
 * Filing a message yourself (drag, or the folder menu) is a human choice and
 * replaces the suggestion.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Folder, FolderPlus, Inbox, Mail, MailOpen, MapPin, Plus, Search, Settings2, Sparkles, Tag, Trash2, User, EyeOff, X } from 'lucide-react';
import { getSupabase } from '@/lib/supabase';
import { municipalUnits } from '@/data/about';
import {
  DEFAULT_FOLDER_DESCRIPTIONS, DEFAULT_TOPICS, DEFAULT_URGENT_WORDS, MODEL, REJECTED_FOLDER,
  buildPlaces, chooseBlend, folderDescription, matchAreas, suggest, urgentWords,
  type Example, type Topic, type Vec,
} from '@/lib/inboxAi';
import { embed, loadModel, type Progress } from '@/lib/inboxModel';
import { Card, GhostBtn, inputCls } from './AdminShell';

export interface FolderRow {
  id: string;
  name: string;
  color: string;
  scope: 'messages' | 'applications';
  position: number;
  /** v2.2: what the folder is for, in the sorter's words (null = default text). */
  description?: string | null;
}

interface AiConfidence {
  model: string;
  at: string;
  folder?: number;
  tags?: Record<string, number>;
}

interface MessageRow {
  id: string;
  created_at: string;
  body: string;
  anonymous: boolean;
  sender_name: string | null;
  sender_email: string | null;
  folder_id: string | null;
  tags: string[];
  read: boolean;
  // v2.2 (absent until schema.sql v2.2 is applied)
  ai_folder_id?: string | null;
  ai_tags?: string[];
  ai_confidence?: AiConfidence | null;
  area?: string | null;
  urgent?: boolean;
  ai_rejected?: string[];
}

const FOLDER_COLORS = ['#DC2626', '#E4802C', '#C4963C', '#16A34A', '#0D5EAF', '#6D44C8', '#BE3478', '#6B7280'];

const PLACES = buildPlaces(municipalUnits);

const AI_FLAG = 'lefkada_admin_inbox_ai';

export function fmtDate(iso: string): string {
  return new Date(iso).toLocaleString('el-GR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

const pct = (p?: number) => (typeof p === 'number' ? `${Math.round(p * 100)}%` : '');
const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 dark:focus-visible:ring-offset-[#141929]';

// ── Chips ────────────────────────────────────────────────────────────────────

/** A human choice: solid outline. */
function HumanChip({ label, color, icon }: { label: string; color?: string; icon?: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full border border-solid text-gray-800 dark:text-gray-100 bg-gray-100 dark:bg-[#252A3A] border-gray-300 dark:border-[#3A4155]"
      style={color ? { backgroundColor: color + '24', borderColor: color } : undefined}
      title="Δική σας επιλογή" data-kind="human">
      {icon}{label}
    </span>
  );
}

/** A suggestion: lighter, dashed outline, sparkle — with ✓ (accept) and ✕ (reject). */
function AiChip({ label, color, p, onAccept, onReject, icon }: {
  label: string; color?: string; p?: number; onAccept: () => void; onReject: () => void; icon?: React.ReactNode;
}) {
  return (
    <span className="flex items-center gap-1 text-[11px] font-semibold pl-2 pr-0.5 py-0.5 rounded-full border border-dashed text-gray-500 dark:text-gray-400 bg-white/60 dark:bg-white/[0.03] border-gray-400 dark:border-gray-500"
      style={color ? { borderColor: color + 'b3' } : undefined}
      title={`Πρόταση της αυτόματης ταξινόμησης${p !== undefined ? ` · βεβαιότητα ${pct(p)}` : ''}`} data-kind="ai">
      <Sparkles size={11} aria-hidden style={color ? { color } : undefined} />
      {icon}<span>{label}</span>
      <button type="button" onClick={onAccept} aria-label={`Αποδοχή πρότασης: ${label}`}
        className={`p-0.5 rounded-full text-green-600 dark:text-green-400 hover:bg-green-50 dark:hover:bg-green-900/30 ${focusRing}`}>
        <Check size={13} />
      </button>
      <button type="button" onClick={onReject} aria-label={`Απόρριψη πρότασης: ${label}`}
        className={`p-0.5 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#252A3A] ${focusRing}`}>
        <X size={13} />
      </button>
    </span>
  );
}

// ── Folder bar (shared with Candidates) ──────────────────────────────────────

export function FolderBar({
  folders, active, counts, onSelect, onCreate, onDelete, onDropMessage, allLabel, unfiledLabel, aiCounts, reviewCount,
}: {
  folders: FolderRow[];
  active: string; // 'all' | 'none' | 'review' | folder id
  counts: Record<string, number>;
  onSelect: (id: string) => void;
  onCreate: (name: string, color: string) => void;
  onDelete: (id: string) => void;
  onDropMessage: (msgId: string, folderId: string | null) => void;
  allLabel: string;
  unfiledLabel: string;
  /** v2.2: messages the sorter suggests for each folder (not yet confirmed). */
  aiCounts?: Record<string, number>;
  /** v2.2: shows the «Χρειάζεται έλεγχο» filter. */
  reviewCount?: number;
}) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [color, setColor] = useState(FOLDER_COLORS[4]);
  const [dragOver, setDragOver] = useState<string | null>(null);

  const chip = (id: string, label: string, chipColor?: string, count?: number, deletable?: boolean, droppable?: boolean, ai?: boolean) => {
    const isActive = active === id;
    const aiCount = aiCounts?.[id] ?? 0;
    return (
      <div
        key={id}
        onDragOver={droppable ? (e) => { e.preventDefault(); setDragOver(id); } : undefined}
        onDragLeave={droppable ? () => setDragOver((d) => (d === id ? null : d)) : undefined}
        onDrop={droppable ? (e) => {
          e.preventDefault(); setDragOver(null);
          const msgId = e.dataTransfer.getData('text/plain');
          if (msgId) onDropMessage(msgId, id === 'none' ? null : id);
        } : undefined}
        className={`group flex-shrink-0 flex items-center rounded-full border transition-all ${ai ? 'border-dashed' : ''} ${
          dragOver === id ? 'ring-2 ring-primary scale-105' : ''
        } ${isActive ? 'text-white border-transparent' : 'bg-white dark:bg-[#141929] text-gray-600 dark:text-gray-300 border-gray-200 dark:border-[#252A3A]'}`}
        style={isActive ? { backgroundColor: chipColor ?? '#0D5EAF' } : undefined}
      >
        <button onClick={() => onSelect(id)} aria-pressed={isActive}
          className={`flex items-center gap-1.5 pl-3 pr-2 py-1.5 text-xs font-semibold rounded-full ${focusRing}`}>
          {ai ? <Sparkles size={11} aria-hidden /> : chipColor && !isActive && <span className="w-2 h-2 rounded-full" style={{ backgroundColor: chipColor }} />}
          {label}
          {count !== undefined && (
            <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${isActive ? 'bg-white/25' : 'bg-gray-100 dark:bg-[#252A3A]'}`}>{count}</span>
          )}
          {aiCount > 0 && (
            <span title={`${aiCount} προτεινόμενα από την αυτόματη ταξινόμηση`} aria-label={`και ${aiCount} προτεινόμενα`}
              className={`flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded-full border border-dashed ${isActive ? 'border-white/60' : 'border-gray-400 dark:border-gray-500 text-gray-400'}`}>
              <Sparkles size={8} aria-hidden />{aiCount}
            </span>
          )}
        </button>
        {deletable && (
          <button
            onClick={() => { if (confirm(`Διαγραφή φακέλου «${label}»; Τα μηνύματά του δεν διαγράφονται.`)) onDelete(id); }}
            aria-label={`Διαγραφή φακέλου ${label}`}
            className={`pr-2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity rounded-full ${focusRing} ${isActive ? 'text-white/80' : 'text-gray-400'}`}>
            <X size={12} />
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="flex gap-2 items-center overflow-x-auto pb-1" style={{ scrollbarWidth: 'none' }}>
      {chip('all', allLabel, undefined, counts['all'])}
      {chip('none', unfiledLabel, '#9CA3AF', counts['none'], false, true)}
      {reviewCount !== undefined && chip('review', 'Χρειάζεται έλεγχο', '#6D44C8', reviewCount, false, false, true)}
      {folders.map((f) => chip(f.id, f.name, f.color, counts[f.id] ?? 0, true, true))}
      {adding ? (
        <form
          className="flex items-center gap-1.5 flex-shrink-0"
          onSubmit={(e) => { e.preventDefault(); if (name.trim()) { onCreate(name.trim(), color); setName(''); setAdding(false); } }}>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Όνομα φακέλου" aria-label="Όνομα φακέλου"
            className="w-32 px-3 py-1.5 rounded-full text-xs bg-white dark:bg-[#141929] border border-gray-200 dark:border-[#3A4155] focus:outline-none focus:border-primary" />
          <div className="flex gap-1">
            {FOLDER_COLORS.map((c) => (
              <button key={c} type="button" onClick={() => setColor(c)} aria-label={`Χρώμα ${c}`} aria-pressed={color === c}
                className={`w-4 h-4 rounded-full ${focusRing} ${color === c ? 'ring-2 ring-offset-1 ring-gray-400' : ''}`}
                style={{ backgroundColor: c }} />
            ))}
          </div>
          <button type="submit" className={`px-2.5 py-1.5 rounded-full bg-primary text-white text-xs font-bold ${focusRing}`}>ΟΚ</button>
          <button type="button" onClick={() => setAdding(false)} aria-label="Άκυρο" className={`text-gray-400 rounded-full ${focusRing}`}><X size={14} /></button>
        </form>
      ) : (
        <button onClick={() => setAdding(true)}
          className={`flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold text-primary dark:text-primary-300 border border-dashed border-primary/40 hover:bg-primary-50 dark:hover:bg-primary-900/20 ${focusRing}`}>
          <FolderPlus size={13} /> Νέος φάκελος
        </button>
      )}
    </div>
  );
}

/** Hook shared by Inbox/Candidates for the folder CRUD. */
export function useFolders(scope: 'messages' | 'applications') {
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const load = useCallback(async () => {
    const sb = getSupabase();
    if (!sb) return;
    const { data } = await sb.from('folders').select('*').eq('scope', scope).order('position').order('created_at');
    setFolders((data as FolderRow[]) ?? []);
  }, [scope]);
  useEffect(() => { load(); }, [load]);

  const create = async (name: string, color: string) => {
    const sb = getSupabase();
    if (!sb) return;
    await sb.from('folders').insert({ name, color, scope, position: folders.length });
    load();
  };
  const remove = async (id: string) => {
    await getSupabase()?.from('folders').delete().eq('id', id);
    load();
  };
  return { folders, create, remove, reload: load };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const isPending = (m: MessageRow) => (!m.folder_id && !!m.ai_folder_id) || (m.ai_tags ?? []).length > 0;

interface Settings { topics: Topic[]; urgent: string[] }
type AiPhase = 'off' | 'idle' | 'loading' | 'sorting' | 'error';

export default function InboxView() {
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [activeFolder, setActiveFolder] = useState('all');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const { folders, create, remove, reload: reloadFolders } = useFolders('messages');
  const [settings, setSettings] = useState<Settings>({ topics: DEFAULT_TOPICS, urgent: DEFAULT_URGENT_WORDS });
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [schemaReady, setSchemaReady] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [ai, setAi] = useState<{ phase: AiPhase; note: string; progress?: Progress }>({ phase: 'off', note: '' });
  const vectors = useRef(new Map<string, Vec>());
  const started = useRef(false);

  const load = useCallback(async () => {
    const sb = getSupabase();
    if (!sb) return;
    const { data } = await sb.from('messages').select('*').order('created_at', { ascending: false });
    setMessages((data as MessageRow[]) ?? []);
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const sb = getSupabase();
    if (!sb) return;
    sb.from('inbox_settings').select('*').eq('id', 1).maybeSingle().then(({ data, error }) => {
      if (error) setSchemaReady(false);
      const row = data as { topics: Topic[] | null; urgent_words: string[] | null } | null;
      setSettings({ topics: row?.topics?.length ? row.topics : DEFAULT_TOPICS, urgent: row?.urgent_words ?? DEFAULT_URGENT_WORDS });
      setSettingsLoaded(true);
    });
  }, []);

  const patch = async (id: string, fields: Partial<MessageRow>) => {
    setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, ...fields } : m)));
    await getSupabase()?.from('messages').update(fields).eq('id', id);
  };
  const removeMessage = async (id: string) => {
    if (!confirm('Οριστική διαγραφή μηνύματος;')) return;
    setMessages((ms) => ms.filter((m) => m.id !== id));
    await getSupabase()?.from('messages').delete().eq('id', id);
  };

  // ── Human choices (the sorter never overrides them) ──────────────────────
  /** Filing yourself — drag or menu. A different suggestion counts as turned down. */
  const moveTo = (m: MessageRow, folderId: string | null) => {
    const fields: Partial<MessageRow> = { folder_id: folderId };
    if (m.ai_folder_id) {
      fields.ai_folder_id = null;
      if (m.ai_folder_id !== folderId) fields.ai_rejected = [...(m.ai_rejected ?? []), REJECTED_FOLDER + m.ai_folder_id];
    }
    patch(m.id, fields);
  };
  const setTags = (m: MessageRow, tags: string[]) => {
    const dropped = m.tags.filter((t) => !tags.includes(t));
    const added = tags.filter((t) => !m.tags.includes(t));
    const fields: Partial<MessageRow> = { tags };
    if (dropped.length) fields.ai_rejected = [...(m.ai_rejected ?? []), ...dropped];
    if (added.some((t) => (m.ai_tags ?? []).includes(t))) fields.ai_tags = (m.ai_tags ?? []).filter((t) => !added.includes(t));
    patch(m.id, fields);
  };
  const acceptFolder = (m: MessageRow) => m.ai_folder_id && patch(m.id, { folder_id: m.ai_folder_id, ai_folder_id: null });
  const rejectFolder = (m: MessageRow) =>
    m.ai_folder_id && patch(m.id, { ai_folder_id: null, ai_rejected: [...(m.ai_rejected ?? []), REJECTED_FOLDER + m.ai_folder_id] });
  const acceptTag = (m: MessageRow, t: string) =>
    patch(m.id, { tags: m.tags.includes(t) ? m.tags : [...m.tags, t], ai_tags: (m.ai_tags ?? []).filter((x) => x !== t) });
  const rejectTag = (m: MessageRow, t: string) =>
    patch(m.id, { ai_tags: (m.ai_tags ?? []).filter((x) => x !== t), ai_rejected: [...(m.ai_rejected ?? []), t] });

  // ── Area and urgent: no AI, always ──────────────────────────────────────
  const markAreas = useCallback(async (msgs: MessageRow[], urgentList: string[]) => {
    if (!msgs.length || !('urgent' in msgs[0])) return;
    const changes: { id: string; fields: Partial<MessageRow> }[] = [];
    for (const m of msgs) {
      const area = matchAreas(m.body, PLACES).slice(0, 3).join(', ') || null;
      const urgent = urgentWords(m.body, urgentList).length > 0;
      if (area !== (m.area ?? null) || urgent !== !!m.urgent) changes.push({ id: m.id, fields: { area, urgent } });
    }
    if (!changes.length) return;
    const byId = new Map(changes.map((c) => [c.id, c.fields]));
    setMessages((ms) => ms.map((m) => (byId.has(m.id) ? { ...m, ...byId.get(m.id) } : m)));
    await pool(changes, 6, async (c) => { await getSupabase()?.from('messages').update(c.fields).eq('id', c.id); });
  }, []);

  // ── Suggestions: the model, in this browser ─────────────────────────────
  const runAi = useCallback(async (msgs: MessageRow[], all: boolean) => {
    const sb = getSupabase();
    if (!sb || !msgs.length) return;
    if (!('ai_confidence' in msgs[0])) { setSchemaReady(false); return; }
    const targets = all ? msgs : msgs.filter((m) => !m.ai_confidence);
    if (!targets.length) { setAi({ phase: 'idle', note: 'Όλα τα μηνύματα έχουν ταξινομηθεί.' }); return; }
    try {
      setAi({ phase: 'loading', note: 'Φόρτωση μοντέλου…' });
      await loadModel((progress) => setAi({ phase: 'loading', note: 'Λήψη μοντέλου', progress }));
      setAi({ phase: 'sorting', note: `Ταξινόμηση ${targets.length} ${targets.length === 1 ? 'μηνύματος' : 'μηνυμάτων'}…` });

      const topicNames = settings.topics.map((t) => t.name);
      // What the mayor has confirmed (own tags or folder): the newest 150 teach it.
      const confirmed = msgs.filter((m) => m.folder_id || m.tags.some((t) => topicNames.includes(t))).slice(0, 150);
      const need = [...targets, ...confirmed].filter((m) => !vectors.current.has(m.id));
      const unique = need.filter((m, i) => need.findIndex((x) => x.id === m.id) === i);
      const got = await embed(unique.map((m) => m.body));
      unique.forEach((m, i) => vectors.current.set(m.id, got[i]));
      const tv = await embed(settings.topics.map((t) => t.description || t.name));
      const fv = await embed(folders.map(folderDescription));
      const topics = settings.topics.map((t, i) => ({ name: t.name, vec: tv[i] }));
      const fvecs = folders.map((f, i) => ({ id: f.id, vec: fv[i] }));
      const exampleOf = (m: MessageRow): Example => ({ vec: vectors.current.get(m.id)!, tags: m.tags, folder: m.folder_id });
      const blend = chooseBlend(topics, confirmed.map(exampleOf));

      const at = new Date().toISOString();
      const changes = targets.map((m) => {
        const s = suggest({
          vec: vectors.current.get(m.id)!, topics, folders: fvecs,
          examples: confirmed.filter((c) => c.id !== m.id).map(exampleOf), blend,
          humanFolder: m.folder_id, humanTags: m.tags, rejected: m.ai_rejected ?? [],
        });
        const conf: AiConfidence = { model: `${MODEL.label}@${MODEL.revision.slice(0, 7)}`, at };
        if (s.folder) conf.folder = +s.folder.p.toFixed(3);
        if (s.tags.length) conf.tags = Object.fromEntries(s.tags.map((t) => [t.name, +t.p.toFixed(3)]));
        return { id: m.id, fields: { ai_folder_id: s.folder?.id ?? null, ai_tags: s.tags.map((t) => t.name), ai_confidence: conf } };
      });
      await pool(changes, 6, async (c) => {
        const { error } = await sb.from('messages').update(c.fields).eq('id', c.id);
        if (error) throw error;
      });
      const byId = new Map(changes.map((c) => [c.id, c.fields]));
      setMessages((ms) => ms.map((m) => (byId.has(m.id) ? { ...m, ...byId.get(m.id) } : m)));
      const withSomething = changes.filter((c) => c.fields.ai_folder_id || c.fields.ai_tags.length).length;
      setAi({ phase: 'idle', note: `Ταξινομήθηκαν ${changes.length} · ${withSomething} με πρόταση${blend ? ' · μαθαίνει και από τις επιβεβαιώσεις σας' : ''}.` });
    } catch (e) {
      setAi({ phase: 'error', note: `Η αυτόματη ταξινόμηση δεν ολοκληρώθηκε: ${(e as { message?: string })?.message ?? e}` });
    }
  }, [settings, folders]);

  // Once messages, folders and settings are in: areas/urgent always; suggestions if switched on.
  useEffect(() => {
    if (loading || !settingsLoaded || started.current) return;
    started.current = true;
    markAreas(messages, settings.urgent);
    let on = false;
    try { on = localStorage.getItem(AI_FLAG) === '1'; } catch { /* private mode */ }
    if (on) runAi(messages, false); else setAi({ phase: 'off', note: '' });
  }, [loading, settingsLoaded, messages, settings, markAreas, runAi]);

  const enableAi = () => {
    try { localStorage.setItem(AI_FLAG, '1'); } catch { /* private mode */ }
    runAi(messages, false);
  };

  const saveSettings = async (next: Settings, descriptions: Record<string, string>) => {
    const sb = getSupabase();
    if (!sb) return;
    const isDefault = JSON.stringify(next.topics) === JSON.stringify(DEFAULT_TOPICS);
    await sb.from('inbox_settings').upsert({
      id: 1, topics: isDefault ? null : next.topics,
      urgent_words: sameList(next.urgent, DEFAULT_URGENT_WORDS) ? null : next.urgent, updated_at: new Date().toISOString(),
    });
    for (const f of folders) {
      const d = (descriptions[f.id] ?? '').trim();
      const stored = (f.description ?? '').trim();
      const value = !d || d === DEFAULT_FOLDER_DESCRIPTIONS[f.name] ? null : d;
      if ((value ?? '') !== stored) await sb.from('folders').update({ description: value }).eq('id', f.id);
    }
    setSettings(next);
    setShowSettings(false);
    await reloadFolders();
    markAreas(messages, next.urgent);
    if (ai.phase !== 'off') setAi({ phase: 'idle', note: 'Αποθηκεύτηκε. Πατήστε «Ταξινόμηση ξανά» για να ισχύσουν τα νέα θέματα και περιγραφές.' });
  };

  // ── Views ───────────────────────────────────────────────────────────────
  const { counts, aiCounts } = useMemo(() => {
    const c: Record<string, number> = { all: messages.length, none: 0, review: 0 };
    const aiC: Record<string, number> = {};
    for (const m of messages) {
      if (m.folder_id) c[m.folder_id] = (c[m.folder_id] ?? 0) + 1;
      else if (m.ai_folder_id) aiC[m.ai_folder_id] = (aiC[m.ai_folder_id] ?? 0) + 1;
      else c.none++;
      if (isPending(m)) c.review++;
    }
    return { counts: c, aiCounts: aiC };
  }, [messages]);

  const allTags = useMemo(() => {
    const mine = Array.from(new Set(messages.flatMap((m) => m.tags))).sort();
    const sug = Array.from(new Set(messages.flatMap((m) => m.ai_tags ?? []))).filter((t) => !mine.includes(t)).sort();
    return [...mine.map((t) => ({ t, ai: false })), ...sug.map((t) => ({ t, ai: true }))];
  }, [messages]);

  const filtered = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return messages.filter((m) => {
      if (activeFolder === 'none' && (m.folder_id || m.ai_folder_id)) return false;
      if (activeFolder === 'review' && !isPending(m)) return false;
      if (!['all', 'none', 'review'].includes(activeFolder)
        && m.folder_id !== activeFolder && !(!m.folder_id && m.ai_folder_id === activeFolder)) return false;
      if (activeTag && !m.tags.includes(activeTag) && !(m.ai_tags ?? []).includes(activeTag)) return false;
      if (words.length) {
        const hay = `${m.body} ${m.sender_name ?? ''} ${m.sender_email ?? ''} ${m.tags.join(' ')} ${(m.ai_tags ?? []).join(' ')} ${m.area ?? ''}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) return false;
      }
      return true;
    });
  }, [messages, query, activeFolder, activeTag]);

  const unread = messages.filter((m) => !m.read).length;
  const busy = ai.phase === 'loading' || ai.phase === 'sorting';
  const progressPct = ai.progress?.total ? Math.round((100 * ai.progress.loaded) / ai.progress.total) : null;

  return (
    <div className="max-w-3xl mx-auto px-4 py-5 space-y-4">
      <div className="flex items-center gap-2">
        <Inbox size={18} className="text-primary dark:text-primary-300" />
        <h2 className="font-black text-lg">Μηνύματα προς τον Δήμαρχο</h2>
        {unread > 0 && <span className="px-2 py-0.5 rounded-full bg-red-600 text-white text-[11px] font-black">{unread} νέα</span>}
      </div>

      <div className="relative">
        <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden />
        <input value={query} onChange={(e) => setQuery(e.target.value)} type="search" aria-label="Αναζήτηση"
          placeholder="Αναζήτηση σε μηνύματα, αποστολείς, ετικέτες, περιοχές…" className={`${inputCls} pl-10`} />
      </div>

      <FolderBar
        folders={folders} active={activeFolder} counts={counts} aiCounts={aiCounts} reviewCount={counts.review}
        onSelect={setActiveFolder} onCreate={create} onDelete={async (id) => { await remove(id); load(); }}
        onDropMessage={(msgId, folderId) => { const m = messages.find((x) => x.id === msgId); if (m) moveTo(m, folderId); }}
        allLabel="Όλα" unfiledLabel="Χωρίς φάκελο"
      />

      {/* The sorter: what the looks mean, what it does with the data, its state. */}
      <Card className="p-3 space-y-2">
        <div className="flex items-center gap-2 flex-wrap text-[11px]">
          <HumanChip label="δική σας επιλογή" icon={<Folder size={10} aria-hidden />} />
          <span className="flex items-center gap-1 font-semibold px-2 py-0.5 rounded-full border border-dashed text-gray-500 dark:text-gray-400 border-gray-400 dark:border-gray-500">
            <Sparkles size={11} aria-hidden /> πρόταση AI
          </span>
          <span className="flex items-center gap-1 font-semibold text-gray-500 dark:text-gray-400">
            <span className="w-4 h-4 rounded-full bg-red-600 text-white text-[10px] font-black flex items-center justify-center" aria-hidden>!</span> επείγον
          </span>
          <span className="flex-1" />
          {ai.phase !== 'off' && (
            <button type="button" onClick={() => runAi(messages, true)} disabled={busy || !schemaReady}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-full font-bold border border-dashed border-primary/40 text-primary dark:text-primary-300 disabled:opacity-40 ${focusRing}`}>
              <Sparkles size={11} aria-hidden /> Ταξινόμηση ξανά
            </button>
          )}
          <button type="button" onClick={() => setShowSettings((s) => !s)} aria-expanded={showSettings} disabled={!schemaReady}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-full font-bold text-gray-500 dark:text-gray-400 border border-gray-200 dark:border-[#3A4155] disabled:opacity-40 ${focusRing}`}>
            <Settings2 size={11} aria-hidden /> Ρυθμίσεις ταξινόμησης
          </button>
        </div>
        <p className="text-[11px] text-gray-500 dark:text-gray-400 leading-relaxed">
          Η ταξινόμηση γίνεται <b>σε αυτή τη συσκευή</b>: κανένα μήνυμα δεν στέλνεται πουθενά. Κατεβαίνει μόνο το μοντέλο
          ({MODEL.label}, ~{MODEL.sizeMb} MB, μία φορά) από το Hugging Face. Περιοχή και «επείγον» βγαίνουν χωρίς AI.
        </p>
        {!schemaReady && (
          <p role="status" className="text-[12px] font-semibold text-red-600 dark:text-red-400">
            Για την αυτόματη ταξινόμηση εκτελέστε ξανά το supabase/schema.sql (v2.2) στο Supabase.
          </p>
        )}
        {schemaReady && ai.phase === 'off' && (
          <button type="button" onClick={enableAi}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-[12px] font-bold bg-primary text-white ${focusRing}`}>
            <Sparkles size={13} aria-hidden /> Ενεργοποίηση αυτόματης ταξινόμησης (λήψη ~{MODEL.sizeMb} MB)
          </button>
        )}
        <div aria-live="polite" className="text-[12px] font-semibold">
          {ai.note && (
            <p className={ai.phase === 'error' ? 'text-red-600 dark:text-red-400' : 'text-primary dark:text-primary-300'}>
              ✨ {ai.note}{progressPct !== null && ai.phase === 'loading' ? ` ${progressPct}%` : ''}
            </p>
          )}
          {progressPct !== null && ai.phase === 'loading' && (
            <div className="mt-1 h-1.5 rounded-full bg-gray-100 dark:bg-[#252A3A] overflow-hidden" role="progressbar"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPct} aria-label="Λήψη μοντέλου">
              <div className="h-full bg-primary transition-all" style={{ width: `${progressPct}%` }} />
            </div>
          )}
        </div>
        {showSettings && (
          <SortSettings settings={settings} folders={folders} onCancel={() => setShowSettings(false)} onSave={saveSettings} />
        )}
      </Card>

      {allTags.length > 0 && (
        <div className="flex gap-1.5 items-center overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
          <Tag size={12} className="text-gray-400 flex-shrink-0" aria-hidden />
          {allTags.map(({ t: tg, ai: isAi }) => (
            <button key={tg} onClick={() => setActiveTag(activeTag === tg ? null : tg)} aria-pressed={activeTag === tg}
              title={isAi ? 'Θέμα που προτείνει η αυτόματη ταξινόμηση' : undefined}
              className={`flex-shrink-0 flex items-center gap-0.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${isAi ? 'border-dashed' : ''} ${focusRing} ${
                activeTag === tg ? 'bg-primary text-white border-primary'
                  : isAi ? 'bg-white dark:bg-[#141929] text-gray-400 dark:text-gray-500 border-gray-400 dark:border-gray-500'
                    : 'bg-white dark:bg-[#141929] text-gray-600 dark:text-gray-300 border-gray-300 dark:border-[#3A4155]'}`}>
              {isAi ? <Sparkles size={9} aria-hidden /> : '#'}{tg}
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <p className="text-center text-gray-400 py-10 text-sm">Φόρτωση…</p>
      ) : filtered.length === 0 ? (
        <p className="text-center text-gray-400 py-10 text-sm">Δεν υπάρχουν μηνύματα εδώ.</p>
      ) : (
        <div className="space-y-2.5">
          {filtered.map((m) => (
            <MessageCard key={m.id} m={m} folders={folders} urgentList={settings.urgent}
              expanded={expanded === m.id}
              onToggle={() => {
                setExpanded(expanded === m.id ? null : m.id);
                if (!m.read) patch(m.id, { read: true });
              }}
              onMove={(fid) => moveTo(m, fid)}
              onTags={(tags) => setTags(m, tags)}
              onAcceptFolder={() => acceptFolder(m)}
              onRejectFolder={() => rejectFolder(m)}
              onAcceptTag={(t) => acceptTag(m, t)}
              onRejectTag={(t) => rejectTag(m, t)}
              onDelete={() => removeMessage(m.id)}
            />
          ))}
        </div>
      )}
      <p className="text-[11px] text-gray-400 text-center pb-4">
        Σύρετε ένα μήνυμα πάνω σε φάκελο για να το αρχειοθετήσετε — ή χρησιμοποιήστε το μενού «Φάκελος».
        Ό,τι επιλέγετε εσείς δεν το αλλάζει ποτέ η αυτόματη ταξινόμηση.
      </p>
    </div>
  );
}

function MessageCard({ m, folders, urgentList, expanded, onToggle, onMove, onTags, onAcceptFolder, onRejectFolder, onAcceptTag, onRejectTag, onDelete }: {
  m: MessageRow;
  folders: FolderRow[];
  urgentList: string[];
  expanded: boolean;
  onToggle: () => void;
  onMove: (folderId: string | null) => void;
  onTags: (tags: string[]) => void;
  onAcceptFolder: () => void;
  onRejectFolder: () => void;
  onAcceptTag: (t: string) => void;
  onRejectTag: (t: string) => void;
  onDelete: () => void;
}) {
  const [tagInput, setTagInput] = useState('');
  const folder = folders.find((f) => f.id === m.folder_id);
  const aiFolder = !m.folder_id && m.ai_folder_id ? folders.find((f) => f.id === m.ai_folder_id) : undefined;
  const aiTags = m.ai_tags ?? [];
  const conf = m.ai_confidence;
  const found = m.urgent ? urgentWords(m.body, urgentList) : [];
  const hasChips = !!folder || !!aiFolder || m.tags.length > 0 || aiTags.length > 0 || !!m.area;

  const addTag = (e: React.FormEvent) => {
    e.preventDefault();
    const tg = tagInput.trim().replace(/^#/, '');
    if (tg && !m.tags.includes(tg)) onTags([...m.tags, tg]);
    setTagInput('');
  };

  return (
    <Card className={`overflow-hidden ${!m.read ? 'border-l-4 border-l-primary' : ''}`}>
      <div
        draggable
        onDragStart={(e) => { e.dataTransfer.setData('text/plain', m.id); e.dataTransfer.effectAllowed = 'move'; }}
        onClick={onToggle}
        role="button" tabIndex={0} aria-expanded={expanded}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}
        className={`px-4 pt-4 pb-2 cursor-pointer select-none rounded-t-2xl ${focusRing}`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap mb-1">
              {m.urgent && (
                <span className="w-5 h-5 rounded-full bg-red-600 text-white text-[12px] font-black flex items-center justify-center flex-shrink-0"
                  role="img" aria-label="Επείγον" title={`Επείγον${found.length ? `: ${found.join(', ')}` : ''}`}>!</span>
              )}
              {m.read ? <MailOpen size={13} className="text-gray-300 dark:text-gray-600" aria-label="Διαβασμένο" /> : <Mail size={13} className="text-primary" aria-label="Νέο" />}
              {m.anonymous ? (
                <span className="flex items-center gap-1 text-[11px] font-bold text-gray-400"><EyeOff size={11} aria-hidden /> Ανώνυμο</span>
              ) : (
                <span className="flex items-center gap-1 text-[11px] font-bold text-primary dark:text-primary-300">
                  <User size={11} aria-hidden /> {m.sender_name || '—'}{m.sender_email ? ` · ${m.sender_email}` : ''}
                </span>
              )}
            </div>
            <p className={`text-[13.5px] leading-relaxed text-gray-700 dark:text-gray-300 ${expanded ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>
              {m.body}
            </p>
          </div>
          <span className="text-[11px] text-gray-400 flex-shrink-0 whitespace-nowrap">{fmtDate(m.created_at)}</span>
        </div>
      </div>

      {hasChips && (
        <div className="px-4 pb-3 flex items-center gap-1.5 flex-wrap">
          {folder && <HumanChip label={folder.name} color={folder.color} icon={<Folder size={10} aria-hidden />} />}
          {aiFolder && (
            <AiChip label={aiFolder.name} color={aiFolder.color} p={conf?.folder} icon={<Folder size={10} aria-hidden />}
              onAccept={onAcceptFolder} onReject={onRejectFolder} />
          )}
          {m.tags.map((tg) => <HumanChip key={tg} label={`#${tg}`} />)}
          {aiTags.map((tg) => (
            <AiChip key={'ai-' + tg} label={`#${tg}`} p={conf?.tags?.[tg]} onAccept={() => onAcceptTag(tg)} onReject={() => onRejectTag(tg)} />
          ))}
          {m.area && (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-gray-500 dark:text-gray-400 px-1.5" title="Περιοχή (από τα ονόματα των οικισμών, χωρίς AI)">
              <MapPin size={11} aria-hidden /> {m.area}
            </span>
          )}
        </div>
      )}

      {expanded && (
        <div className="px-4 pb-3 pt-2 border-t border-gray-100 dark:border-[#1E2D4E] flex items-center gap-2 flex-wrap">
          <select
            value={m.folder_id ?? ''}
            onChange={(e) => onMove(e.target.value || null)}
            aria-label="Φάκελος"
            className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-gray-50 dark:bg-[#0F1219] border border-gray-200 dark:border-[#3A4155] ${focusRing}`}>
            <option value="">Φάκελος: κανένας</option>
            {folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <form onSubmit={addTag} className="flex items-center gap-1">
            <input value={tagInput} onChange={(e) => setTagInput(e.target.value)} placeholder="+ ετικέτα" aria-label="Νέα ετικέτα"
              className="w-24 px-2.5 py-1.5 rounded-lg text-xs bg-gray-50 dark:bg-[#0F1219] border border-gray-200 dark:border-[#3A4155] focus:outline-none focus:border-primary" />
          </form>
          {m.tags.map((tg) => (
            <button key={tg} onClick={() => onTags(m.tags.filter((x) => x !== tg))} aria-label={`Αφαίρεση ετικέτας ${tg}`}
              className={`flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold bg-gray-100 dark:bg-[#252A3A] text-gray-500 dark:text-gray-300 ${focusRing}`}>
              #{tg} <X size={10} aria-hidden />
            </button>
          ))}
          {!m.anonymous && m.sender_email && (
            <a href={`mailto:${m.sender_email}`} className={`text-xs font-bold text-primary dark:text-primary-300 px-2 py-1.5 rounded ${focusRing}`}>
              Απάντηση ✉
            </a>
          )}
          <div className="ml-auto">
            <GhostBtn danger onClick={onDelete} title="Διαγραφή"><Trash2 size={14} /></GhostBtn>
          </div>
        </div>
      )}
    </Card>
  );
}

/** The mayor's editable lists: topics (with what each covers), urgent words, folder descriptions. */
function SortSettings({ settings, folders, onSave, onCancel }: {
  settings: Settings;
  folders: FolderRow[];
  onSave: (s: Settings, folderDescriptions: Record<string, string>) => void;
  onCancel: () => void;
}) {
  const [topics, setTopics] = useState<Topic[]>(settings.topics.map((t) => ({ ...t })));
  const [urgent, setUrgent] = useState(settings.urgent.join(', '));
  const [descs, setDescs] = useState<Record<string, string>>(
    Object.fromEntries(folders.map((f) => [f.id, folderDescription(f)])),
  );
  const field = 'w-full px-2.5 py-1.5 rounded-lg text-[12px] bg-gray-50 dark:bg-[#0F1219] border border-gray-200 dark:border-[#3A4155] text-gray-900 dark:text-gray-100 focus:outline-none focus:border-primary';
  const save = () => {
    const clean = topics.map((t) => ({ name: t.name.trim(), description: t.description.trim() })).filter((t) => t.name);
    const words = urgent.split(/[,\n]/).map((w) => w.trim()).filter(Boolean);
    onSave({ topics: clean.length ? clean : DEFAULT_TOPICS, urgent: words }, descs);
  };
  return (
    <div className="pt-2 border-t border-gray-100 dark:border-[#1E2D4E] space-y-4" role="region" aria-label="Ρυθμίσεις ταξινόμησης">
      <section className="space-y-2">
        <h3 className="text-[12px] font-black text-gray-700 dark:text-gray-200">Θέματα (ετικέτες που προτείνονται)</h3>
        <p className="text-[11px] text-gray-500 dark:text-gray-400">Η περιγραφή είναι αυτό με το οποίο συγκρίνεται κάθε μήνυμα — γράψτε λέξεις που χρησιμοποιούν οι πολίτες.</p>
        {topics.map((t, i) => (
          <div key={i} className="flex gap-2 items-start">
            <input value={t.name} onChange={(e) => setTopics(topics.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
              aria-label={`Όνομα θέματος ${i + 1}`} className={`${field} w-40 flex-shrink-0 font-semibold`} />
            <textarea value={t.description} rows={2}
              onChange={(e) => setTopics(topics.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))}
              aria-label={`Περιγραφή θέματος ${t.name || i + 1}`} className={field} />
            <button type="button" onClick={() => setTopics(topics.filter((_, j) => j !== i))} aria-label={`Αφαίρεση θέματος ${t.name}`}
              className={`p-1.5 text-gray-400 hover:text-red-500 rounded ${focusRing}`}><Trash2 size={14} /></button>
          </div>
        ))}
        <button type="button" onClick={() => setTopics([...topics, { name: '', description: '' }])}
          className={`flex items-center gap-1 text-[12px] font-bold text-primary dark:text-primary-300 rounded ${focusRing}`}>
          <Plus size={13} aria-hidden /> Νέο θέμα
        </button>
      </section>
      <section className="space-y-1">
        <label className="block text-[12px] font-black text-gray-700 dark:text-gray-200" htmlFor="urgent-words">Λέξεις για «επείγον» (χωρισμένες με κόμμα)</label>
        <textarea id="urgent-words" value={urgent} onChange={(e) => setUrgent(e.target.value)} rows={2} className={field} />
      </section>
      <section className="space-y-2">
        <h3 className="text-[12px] font-black text-gray-700 dark:text-gray-200">Τι μπαίνει σε κάθε φάκελο</h3>
        {folders.map((f) => (
          <label key={f.id} className="block">
            <span className="flex items-center gap-1.5 text-[11px] font-bold text-gray-600 dark:text-gray-300 mb-0.5">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: f.color }} aria-hidden /> {f.name}
            </span>
            <textarea value={descs[f.id] ?? ''} rows={2} onChange={(e) => setDescs({ ...descs, [f.id]: e.target.value })} className={field} />
          </label>
        ))}
      </section>
      <div className="flex gap-2 flex-wrap">
        <button type="button" onClick={save} className={`px-3 py-1.5 rounded-lg text-[12px] font-bold bg-primary text-white ${focusRing}`}>Αποθήκευση</button>
        <button type="button" onClick={() => {
          setTopics(DEFAULT_TOPICS.map((t) => ({ ...t }))); setUrgent(DEFAULT_URGENT_WORDS.join(', '));
          setDescs(Object.fromEntries(folders.map((f) => [f.id, DEFAULT_FOLDER_DESCRIPTIONS[f.name] ?? f.name])));
        }} className={`px-3 py-1.5 rounded-lg text-[12px] font-bold text-gray-500 dark:text-gray-400 border border-gray-200 dark:border-[#3A4155] ${focusRing}`}>
          Επαναφορά προεπιλογών
        </button>
        <button type="button" onClick={onCancel} className={`px-3 py-1.5 rounded-lg text-[12px] font-bold text-gray-500 dark:text-gray-400 ${focusRing}`}>Κλείσιμο</button>
      </div>
    </div>
  );
}
