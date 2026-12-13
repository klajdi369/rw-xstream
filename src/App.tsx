import React from 'react';
import { Hud } from './components/Hud';
import { EpgGuide } from './components/EpgGuide';
import { OrderPrompt } from './components/OrderPrompt';
import { PlaybackDiagnostics } from './components/PlaybackDiagnostics';
import { SettingsOverlay } from './components/SettingsOverlay';
import { Sidebar } from './components/Sidebar';
import { useChannelOrder } from './hooks/useChannelOrder';
import { useEpg } from './hooks/useEpg';
import { useHud } from './hooks/useHud';
import { useKeyIndicator } from './hooks/useKeyIndicator';
import { usePlayback } from './hooks/usePlayback';
import { diagnosticErrorName, usePlaybackDiagnostics } from './hooks/usePlaybackDiagnostics';
import { useProxyMemory } from './hooks/useProxyMemory';
import { useToast } from './hooks/useToast';
import { Category, Channel, LastChannel } from './types/player';
import { readProxyMode } from './player/proxyMode';
import { isGuideToggle } from './epg/remote';
import type { Credentials } from './connectionProfiles';
import {
  CATEGORY_UNLOCK_PRESS_COUNT,
  CATEGORY_UNLOCK_WINDOW_MS,
  CHANNEL_ROW_JUMP,
  DEFAULT_EPG_URL,
  HIDE_CATEGORIES,
  LAST_CAT_KEY,
  LAST_KEY,
  SAVE_KEY,
} from './constants';
import { clamp, normServer } from './utils';

function providerApiUrl({ server, user, pass }: Credentials, params: Record<string, string>) {
  const url = new URL(`${normServer(server)}/player_api.php`);
  url.searchParams.set('username', user);
  url.searchParams.set('password', pass);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  return url.toString();
}

function describeApiError(error: unknown) {
  const message = (error as Error | null)?.message;
  if (message && /^HTTP [1-5]\d\d$/.test(message)) return message;
  const name = diagnosticErrorName(error);
  if (name === 'TypeError') return 'Network request failed';
  if (name === 'SyntaxError') return 'Invalid JSON response';
  return name;
}

export default function App() {
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const activeCatRef = React.useRef<string>('');
  const backendBaseRef = React.useRef(
    import.meta.env.DEV
      ? `${window.location.protocol}//${window.location.hostname}:3005`
      : window.location.origin,
  );

  // Read persisted settings once, synchronously, so the very first render already
  // holds the saved values. Seeding state from these (instead of patching them in
  // later via an effect) is what keeps startup auto-connect from running with —
  // and then re-saving — the hardcoded defaults, which used to clobber the URL a
  // user had saved.
  const savedSettingsRef = React.useRef<Record<string, unknown> | null>(null);
  if (savedSettingsRef.current === null) {
    try {
      const parsed = JSON.parse(localStorage.getItem(SAVE_KEY) || '{}');
      savedSettingsRef.current = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      savedSettingsRef.current = {};
    }
  }
  const saved = savedSettingsRef.current ?? {};

  // ── Overlays ────────────────────────────────────────────────────────────────
  const [sidebarOpen, setSidebarOpen] = React.useState(false);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [epgGuideOpen, setEpgGuideOpen] = React.useState(false);
  const [focus, setFocus] = React.useState<'categories' | 'channels'>('channels');

  // ── Connection credentials ───────────────────────────────────────────────────
  const [credentials, setCredentials] = React.useState<Credentials>(() => ({
    server: saved.server ? String(saved.server) : '',
    user: saved.user ? String(saved.user) : '',
    pass: saved.pass ? String(saved.pass) : '',
  }));
  const [draftCredentials, setDraftCredentials] = React.useState(credentials);
  const { server, user, pass } = credentials;
  const [fmt, setFmt] = React.useState(saved.fmt ? String(saved.fmt) : 'ts');
  const [epgUrl, setEpgUrl] = React.useState(
    Object.prototype.hasOwnProperty.call(saved, 'epgUrl') ? String(saved.epgUrl ?? '') : DEFAULT_EPG_URL,
  );
  const [remember, setRemember] = React.useState(saved.rememberChannel !== false);
  const [proxyMode, setProxyMode] = React.useState(() => readProxyMode(saved));
  const [rememberProxyMode, setRememberProxyMode] = React.useState(saved.rememberProxyMode !== false);
  // Off by default: costs a second (software) decode of the video.
  const [checkVideo, setCheckVideo] = React.useState(saved.checkVideo === true);
  const [nativeTs, setNativeTs] = React.useState(saved.nativeTs === true);

  // ── Settings form state ──────────────────────────────────────────────────────
  const [msg, setMsg] = React.useState('');
  const [msgIsError, setMsgIsError] = React.useState(false);
  const [settingsProgress, setSettingsProgress] = React.useState(0);
  const [resumeLabel, setResumeLabel] = React.useState('');

  // ── Connecting overlay ───────────────────────────────────────────────────────
  const [connecting, setConnecting] = React.useState(false);
  const connectingRef = React.useRef(false);
  const [connectMsg, setConnectMsg] = React.useState('Connecting…');
  const [connectProgress, setConnectProgress] = React.useState(0);

  // ── Categories / channels ────────────────────────────────────────────────────
  const [allCategories, setAllCategories] = React.useState<Category[]>([]);
  const [categories, setCategories] = React.useState<Category[]>([]);
  const [channels, setChannels] = React.useState<Channel[]>([]);
  const [activeCatName, setActiveCatName] = React.useState('Channels');
  const [showAllCategories, setShowAllCategories] = React.useState(false);
  const [selCat, setSelCat] = React.useState(0);
  const [selCh, setSelCh] = React.useState(0);
  const [catQuery, setCatQuery] = React.useState('');
  const [chQuery, setChQuery] = React.useState('');

  // ── Order prompt ─────────────────────────────────────────────────────────────
  const [orderPromptOpen, setOrderPromptOpen] = React.useState(false);
  const [orderPromptDigits, setOrderPromptDigits] = React.useState('');
  const [orderPromptReplaceOnDigit, setOrderPromptReplaceOnDigit] = React.useState(false);
  const [orderPromptTarget, setOrderPromptTarget] = React.useState<{ streamId: string; name: string; catId: string } | null>(null);
  const [orderPromptError, setOrderPromptError] = React.useState('');

  // ── Number zap ───────────────────────────────────────────────────────────────
  const [zapDigits, setZapDigits] = React.useState('');
  const zapTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const orderKeySeqRef = React.useRef<{ count: number; until: number }>({ count: 0, until: 0 });

  // ── Channel-surf tuning debounce ───────────────────────────────────────────────
  // On a TV remote arrow presses repeat and come in bursts. Tuning on every
  // keystroke fired a storm of playback attempts and made scrolling stutter.
  // Debounce the actual tune so the highlight + toast update instantly while
  // playback only starts once the user pauses on a channel.
  const tuneTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Composition cache ─────────────────────────────────────────────────────────
  const cacheRef = React.useRef<Map<string, Channel[]>>(new Map());

  // Sidebar search inputs — so ↑ at the top of a list can step up into search.
  const catSearchRef = React.useRef<HTMLInputElement>(null);
  const chSearchRef = React.useRef<HTMLInputElement>(null);

  // ── Custom hooks ──────────────────────────────────────────────────────────────
  const { hudTitle, setHudTitle, hudSub, setHudSub, hudHidden, wakeHud } = useHud({ sidebarOpen, settingsOpen });
  const { channelToast, showToast } = useToast();
  const { keyIndicator, showKeyIndicator } = useKeyIndicator();
  const { enabled: debugPlayback, entries: diagnostics, environment: diagnosticEnvironment, setDebugEnabled, reportDiagnostic } = usePlaybackDiagnostics();
  const {
    channelOrderMap,
    customOrderInList,
    readChannelOrderMap,
    writeChannelOrderMap,
    readChannelOrderMode,
    writeChannelOrderMode,
    sortWithCustomOrder,
    init: initChannelOrder,
  } = useChannelOrder();
  const { readChannelProxyMemory, writeChannelProxyMemory } = useProxyMemory();

  // ── API helpers ───────────────────────────────────────────────────────────────
  const apiUrl = React.useCallback((params: Record<string, string>) => (
    providerApiUrl(credentials, params)
  ), [credentials]);

  const jget = React.useCallback(async (url: string, diagnosticStage?: string): Promise<unknown> => {
    const getJson = async (target: string, route: 'Direct' | 'Proxy') => {
      const stage = debugPlayback && diagnosticStage ? `${diagnosticStage} · ${route}` : '';
      const startedAt = performance.now();
      const elapsed = () => `${Math.round(performance.now() - startedAt)}ms`;
      const timer = stage ? window.setTimeout(() => {
        reportDiagnostic(`${stage} · Still waiting after ${elapsed()}.`, 'error');
      }, 10000) : undefined;
      try {
        const response = await fetch(target, route === 'Proxy' ? { cache: 'no-store' } : undefined);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json();
        if (stage) {
          reportDiagnostic(`${stage} · HTTP ${response.status} · JSON received in ${elapsed()}${response.redirected ? ' after a redirect' : ''}.`);
        }
        return result;
      } catch (error) {
        if (stage) {
          const mixedContent = route === 'Direct' && window.location.protocol === 'https:' && /^http:/i.test(target);
          const hint = mixedContent ? ' · HTTP from an HTTPS page' : '';
          reportDiagnostic(`${stage} · ${describeApiError(error)} · ${elapsed()}${hint}`, 'error');
        }
        throw error;
      } finally {
        if (timer !== undefined) window.clearTimeout(timer);
      }
    };

    try {
      return await getJson(url, 'Direct');
    } catch (directErr) {
      // The provider API can fall back to our proxy when the TV cannot reach it directly.
      try {
        const proxied = `${backendBaseRef.current}/proxy?url=${encodeURIComponent(url)}&deint=0`;
        return await getJson(proxied, 'Proxy');
      } catch {
        throw directErr;
      }
    }
  }, [debugPlayback, reportDiagnostic]);

  // ── EPG ───────────────────────────────────────────────────────────────────────
  const { epg, fetchEpg, clearEpg, stopEpgRefresh, loadSchedule } = useEpg({
    apiUrl,
    jget,
    backendBaseUrl: backendBaseRef.current,
    epgUrl,
  });

  // ── Playback ──────────────────────────────────────────────────────────────────
  const { playingId, buffering, route: playbackRoute, playChannel, resetPlayback } = usePlayback({
    videoRef,
    backendBaseRef,
    activeCatRef,
    server,
    user,
    pass,
    fmt,
    proxyMode,
    rememberProxyMode,
    checkVideo,
    nativeTs,
    debugPlayback,
    reportDiagnostic,
    remember,
    fetchEpg,
    clearEpg,
    stopEpgRefresh,
    readChannelProxyMemory,
    writeChannelProxyMemory,
    setHudTitle,
    setHudSub,
    wakeHud,
  });

  // ── Derived channel list ──────────────────────────────────────────────────────
  // A single ordered list drives both the on-screen sidebar and the off-screen
  // (sidebar-closed) arrow/zap navigation, so `selCh` always indexes the same
  // thing — the highlight can't drift onto a different channel between modes.
  const channelList = React.useMemo(
    () => sortWithCustomOrder(channels, activeCatRef.current || '', customOrderInList),
    [channels, customOrderInList, sortWithCustomOrder],
  );

  // Search filters the sidebar, but the guide should always cover the complete
  // active category. The category cache retains that unfiltered source list.
  const guideChannels = React.useMemo(() => {
    const complete = cacheRef.current.get(activeCatRef.current || '') || channels;
    return sortWithCustomOrder(complete, activeCatRef.current || '', customOrderInList);
  }, [channels, customOrderInList, sortWithCustomOrder]);

  // ── Load a category ───────────────────────────────────────────────────────────
  const loadCategory = React.useCallback(async (
    cat: Category,
    resetSel = true,
    { requestUrl = apiUrl, query = chQuery } = {},
  ) => {
    const id = String(cat.category_id);
    activeCatRef.current = id;
    setActiveCatName(cat.category_name || 'Channels');

    const cache = cacheRef.current;
    let list = cache.get(id);
    if (!list) {
      try {
        const data = await jget(requestUrl({ action: 'get_live_streams', category_id: id }), 'Channel list');
        list = Array.isArray(data) ? (data as Channel[]) : [];
        list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
        cache.set(id, list);
        if (list.length && cacheRef.current === cache && activeCatRef.current === id) {
          reportDiagnostic(`Channel list · ${list.length} live channels received.`);
        }
      } catch (e) {
        if (cacheRef.current !== cache || activeCatRef.current !== id) return;
        // Don't leave the failure as an unhandled rejection — tell the user the
        // channel list couldn't load (the Server URL was unreachable even via
        // the proxy fallback) instead of silently showing nothing.
        setChannels([]);
        setHudTitle(cat.category_name || 'Channels');
        setHudSub(`Failed to load channels — ${(e as Error)?.message || 'connection error'}`);
        wakeHud();
        return;
      }
    }

    if (cacheRef.current !== cache || activeCatRef.current !== id) return;
    if (!list.length && !query) reportDiagnostic('Provider returned no channels in this category.', 'error');
    const q = query.trim().toLowerCase();
    const visible = q ? list.filter((c) => String(c.name || '').toLowerCase().includes(q)) : list;
    setChannels(visible);
    if (resetSel) setSelCh(0);

    setHudTitle(cat.category_name || 'Channels');
    setHudSub(`${visible.length} channels`);
    wakeHud();
  }, [apiUrl, chQuery, jget, reportDiagnostic, setHudSub, setHudTitle, wakeHud]);

  // Remember the category the user explicitly picked, so the next startup opens
  // it — even while the category list itself stays hidden (HIDE_CATEGORIES).
  const rememberCategory = React.useCallback((cat: Category) => {
    try { localStorage.setItem(LAST_CAT_KEY, String(cat.category_id)); } catch { /* storage unavailable */ }
  }, []);

  // ── Connect ───────────────────────────────────────────────────────────────────
  const connect = React.useCallback(async () => {
    if (connectingRef.current) return;
    const next = draftCredentials;
    if (!next.server.trim() || !next.user.trim() || !next.pass) {
      reportDiagnostic('Sign-in requires a server URL, username, and password.', 'error');
      setMsg('Fill all fields');
      setMsgIsError(true);
      return;
    }

    connectingRef.current = true;
    let stage = 'Sign-in';
    try {
      setConnecting(true);
      setConnectMsg('Connecting…');
      setConnectProgress(10);
      setMsg('Connecting…');
      setMsgIsError(false);
      setSettingsProgress(10);
      reportDiagnostic('Signing in to the provider…');

      const requestUrl = (params: Record<string, string>) => providerApiUrl(next, params);
      const auth = await jget(requestUrl({}), stage) as Record<string, unknown>;
      const authorized = (auth?.user_info as Record<string, unknown>)?.auth;
      if (!authorized || authorized === '0') throw new Error('Auth failed');
      reportDiagnostic('Provider accepted sign-in.');

      stage = 'Categories';
      setConnectMsg('Loading categories…');
      setConnectProgress(45);
      setSettingsProgress(45);

      const raw = await jget(requestUrl({ action: 'get_live_categories' }), stage);
      const all = (Array.isArray(raw) ? raw : []) as Category[];
      all.sort((a, b) => Number(a.category_id) - Number(b.category_id));
      const filtered = all.filter((c) => String(c.category_name || '').toUpperCase().includes('ALBANIA'));
      const scopedCategories = HIDE_CATEGORIES ? filtered.slice(0, 1) : filtered;
      if (!filtered.length) {
        reportDiagnostic(all.length ? 'No categories matched the Albania filter.' : 'Provider returned no live categories.', 'error');
      } else {
        reportDiagnostic(`Categories · ${filtered.length} of ${all.length} matched the Albania filter.`);
      }

      stage = 'Saving connection';
      const accountChanged = normServer(next.server) !== normServer(server) || next.user !== user || next.pass !== pass;
      if (accountChanged) {
        localStorage.removeItem(LAST_KEY);
        localStorage.removeItem(LAST_CAT_KEY);
      }

      localStorage.setItem(SAVE_KEY, JSON.stringify({
        ...next, fmt, epgUrl,
        rememberChannel: remember,
        proxyMode,
        rememberProxyMode,
        checkVideo,
        nativeTs,
      }));

      if (accountChanged) {
        if (tuneTimerRef.current) clearTimeout(tuneTimerRef.current);
        if (zapTimerRef.current) clearTimeout(zapTimerRef.current);
        tuneTimerRef.current = null;
        zapTimerRef.current = null;
        resetPlayback();
        setZapDigits('');
        setResumeLabel('');
      }
      setCredentials(next);
      cacheRef.current = new Map();
      activeCatRef.current = '';
      setAllCategories(filtered);
      setCategories(HIDE_CATEGORIES && !showAllCategories ? scopedCategories : filtered);
      setActiveCatName('Channels');
      setChannels([]);
      setSelCat(0);
      setSelCh(0);
      setCatQuery('');
      setChQuery('');

      stage = 'Channel list';
      setConnectMsg('Loading channels…');
      setConnectProgress(70);
      setSettingsProgress(70);

      const last: LastChannel | null = JSON.parse(localStorage.getItem(LAST_KEY) || 'null');

      // Start in the last category the user picked (falling back to the last
      // watched channel's category), looked up among *all* categories so a
      // category reached by unlocking the list is still restored. The list
      // itself stays hidden on startup — only its channels are shown.
      const rememberedCatId = remember ? (localStorage.getItem(LAST_CAT_KEY) || last?.catId || '') : '';
      const startCat = filtered.find((c) => String(c.category_id) === String(rememberedCatId)) || scopedCategories[0];
      if (startCat) await loadCategory(startCat, true, { requestUrl, query: '' });

      setConnectProgress(90);
      setSettingsProgress(90);

      if (startCat) {
        const visibleCats = HIDE_CATEGORIES && !showAllCategories ? scopedCategories : filtered;
        const catIdx = visibleCats.findIndex((c) => String(c.category_id) === String(startCat.category_id));
        setSelCat(catIdx >= 0 ? catIdx : 0);
      }

      let resumed = false;
      if (last && remember && startCat) {
        const list = cacheRef.current.get(String(startCat.category_id)) || [];
        const idx = list.findIndex((c) => String(c.stream_id) === String(last.streamId));
        if (idx >= 0) {
          setSelCh(idx);
          playChannel(list[idx]);
          resumed = true;
          setResumeLabel(`▶ Resuming: ${last.name}`);
          setTimeout(() => setResumeLabel(''), 3200);
        }
      }

      setConnectProgress(100);
      setSettingsProgress(100);
      setSettingsOpen(false);
      const visibleCount = HIDE_CATEGORIES && !showAllCategories ? scopedCategories.length : filtered.length;
      setMsg(`Connected! ${visibleCount} categories.`);
      setMsgIsError(false);
      // A resumed channel already set the HUD to its name and status.
      if (!resumed) {
        setHudTitle('Ready');
        setHudSub('OK to open channel list');
      }
      wakeHud();
    } catch (e: unknown) {
      reportDiagnostic((e as Error | null)?.message === 'Auth failed'
        ? 'Sign-in rejected by the provider.'
        : `${stage} failed (${diagnosticErrorName(e)}).`, 'error');
      const errMsg = `Failed: ${(e as Error)?.message || String(e)}`;
      setMsg(errMsg);
      setMsgIsError(true);
      setSettingsProgress(0);
      setSettingsOpen(true);
    } finally {
      connectingRef.current = false;
      setConnecting(false);
      setConnectProgress(0);
    }
  }, [checkVideo, nativeTs, draftCredentials, epgUrl, fmt, jget, loadCategory, pass, playChannel, proxyMode, remember, rememberProxyMode, reportDiagnostic, resetPlayback, server, setHudSub, setHudTitle, showAllCategories, user, wakeHud]);

  // ── Init from localStorage ────────────────────────────────────────────────────
  React.useEffect(() => {
    // Credentials were already seeded into state from `saved` above, so the
    // first-render `connect` closure captured here holds the saved values (not
    // the hardcoded defaults) — auto-connect and its localStorage write are
    // therefore consistent with what the user saved.

    // Store the timer so StrictMode's double-invoked effect (dev) can cancel
    // the first run's pending connect() and we don't fire duplicate auth/EPG
    // fetches.
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    if (saved.server && saved.user && saved.pass) connectTimer = setTimeout(() => connect(), 30);
    else setSettingsOpen(true);

    initChannelOrder();

    return () => {
      if (connectTimer) clearTimeout(connectTimer);
      resetPlayback();
      if (zapTimerRef.current) clearTimeout(zapTimerRef.current);
      if (tuneTimerRef.current) clearTimeout(tuneTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Category filter ───────────────────────────────────────────────────────────
  React.useEffect(() => {
    if (HIDE_CATEGORIES && !showAllCategories) {
      setCategories(allCategories.slice(0, 1));
      setSelCat(0);
      return;
    }
    const q = catQuery.trim().toLowerCase();
    const filtered = q ? allCategories.filter((c) => String(c.category_name || '').toLowerCase().includes(q)) : allCategories;
    setCategories(filtered);
    const activeIdx = filtered.findIndex((c) => String(c.category_id) === activeCatRef.current);
    setSelCat(activeIdx >= 0 ? activeIdx : 0);
  }, [allCategories, catQuery, showAllCategories]);

  // ── Channel filter on query change ────────────────────────────────────────────
  React.useEffect(() => {
    if (connectingRef.current) return;
    // Use the active category rather than categories[selCat]: while the list is
    // hidden `categories` only holds the first one, which may not be active.
    const cat = allCategories.find((c) => String(c.category_id) === activeCatRef.current) || categories[selCat];
    if (!cat) return;
    loadCategory(cat, false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chQuery]);

  // ── Debounced tuning helpers ───────────────────────────────────────────────────
  const cancelPendingTune = React.useCallback(() => {
    if (tuneTimerRef.current) {
      clearTimeout(tuneTimerRef.current);
      tuneTimerRef.current = null;
    }
  }, []);

  // Update the highlight/toast now, but defer the heavy playback start until the
  // arrow presses settle — so surfing through channels stays smooth on a TV.
  const tuneChannel = React.useCallback((ch: Channel | undefined) => {
    if (!ch) return;
    showToast(ch.name || 'Channel');
    wakeHud();
    cancelPendingTune();
    tuneTimerRef.current = setTimeout(() => {
      tuneTimerRef.current = null;
      playChannel(ch);
    }, 280);
  }, [cancelPendingTune, playChannel, showToast, wakeHud]);

  // Play right away and drop any queued debounce (explicit selections, zaps).
  const playNow = React.useCallback((ch: Channel | undefined) => {
    if (!ch) return;
    cancelPendingTune();
    playChannel(ch);
  }, [cancelPendingTune, playChannel]);

  // The guide can tune a channel that is outside the currently filtered
  // sidebar. Restore the complete list and move the shared cursor to the tuned
  // channel so the next Arrow press and the next guide opening start there.
  const playFromGuide = React.useCallback((ch: Channel | undefined) => {
    if (!ch) return;
    const channelIndex = guideChannels.findIndex((candidate) => (
      String(candidate.stream_id) === String(ch.stream_id)
    ));
    const completeList = cacheRef.current.get(activeCatRef.current || '');

    setChQuery('');
    if (completeList) setChannels(completeList);
    if (channelIndex >= 0) setSelCh(channelIndex);
    playNow(ch);
  }, [guideChannels, playNow]);

  // Arrow keys pressed while a sidebar search field is focused. The field blurs
  // itself first; here we just apply the resulting navigation so you can leave
  // the search box — and switch panels — without getting stuck typing.
  const onSidebarSearchNav = React.useCallback((dir: 'up' | 'down' | 'left' | 'right') => {
    const categoriesVisible = !HIDE_CATEGORIES || showAllCategories;
    if (dir === 'left' && categoriesVisible) setFocus('categories');
    else if (dir === 'right' && categoriesVisible) setFocus('channels');
    // up / down simply return control to the list; its highlight is already set.
  }, [showAllCategories]);

  // ── Number-zap: jump to channel by typed number ───────────────────────────────
  const executeZap = React.useCallback((digits: string) => {
    const num = parseInt(digits, 10);
    if (isNaN(num) || num < 1 || !channelList.length) return;
    const idx = clamp(num - 1, 0, channelList.length - 1);
    setSelCh(idx);
    const ch = channelList[idx];
    if (ch) {
      playNow(ch);
      showToast(ch.name || `Channel ${num}`);
    }
  }, [channelList, playNow, showToast]);

  const moveByChannelRow = React.useCallback((dir: 1 | -1) => {
    const step = CHANNEL_ROW_JUMP * dir;
    const n = clamp(selCh + step, 0, Math.max(0, channelList.length - 1));
    setSelCh(n);
    tuneChannel(channelList[n]);
  }, [channelList, selCh, tuneChannel]);

  // ── Keyboard handler ──────────────────────────────────────────────────────────
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Don't hijack keys destined for a focused text field (the sidebar search
      // boxes) — arrows must move the caret and Escape must belong to the input,
      // not navigate the channel list or close the sidebar.
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
        return;
      }

      showKeyIndicator(e.key);
      const isOrderButton = ['ColorF3Blue', 'Blue', 'Pause'].includes(e.key);

      // ── Order prompt mode ──
      if (orderPromptOpen) {
        if (e.key >= '0' && e.key <= '9') {
          e.preventDefault();
          setOrderPromptDigits((v) => (orderPromptReplaceOnDigit ? e.key : (v + e.key).slice(0, 4)));
          setOrderPromptReplaceOnDigit(false);
          if (orderPromptError) setOrderPromptError('');
          return;
        }
        if (e.key === 'Backspace') {
          e.preventDefault();
          if (orderPromptReplaceOnDigit) {
            setOrderPromptDigits('');
            setOrderPromptReplaceOnDigit(false);
            if (orderPromptError) setOrderPromptError('');
          } else {
            setOrderPromptDigits((v) => v.slice(0, -1));
            if (orderPromptError) setOrderPromptError('');
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setOrderPromptOpen(false);
          setOrderPromptDigits('');
          setOrderPromptReplaceOnDigit(false);
          setOrderPromptTarget(null);
          setOrderPromptError('');
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const order = parseInt(orderPromptDigits, 10);
          if (!isNaN(order) && order > 0 && orderPromptTarget) {
            const catId = orderPromptTarget.catId || activeCatRef.current || '';
            const catOrders = channelOrderMap[catId] || {};
            const duplicateEntry = Object.entries(catOrders).find(([streamId, pos]) => (
              String(streamId) !== orderPromptTarget.streamId && Number(pos) === order
            ));
            if (duplicateEntry) {
              setOrderPromptError('Enter another number');
              return;
            }
            const next = { ...channelOrderMap };
            next[catId] = { ...(next[catId] || {}), [orderPromptTarget.streamId]: order };
            writeChannelOrderMap(next);
            setHudSub(`Set ${orderPromptTarget.name} to order #${order}`);
            wakeHud();
          }
          setOrderPromptOpen(false);
          setOrderPromptDigits('');
          setOrderPromptReplaceOnDigit(false);
          setOrderPromptTarget(null);
          setOrderPromptError('');
          return;
        }
        // The order dialog owns the keyboard while it's open — swallow every
        // other key so arrows, Page/Channel keys, or Blue/Pause can't leak
        // through and navigate or reorder the channel list underneath it.
        e.preventDefault();
        return;
      }

      // ── Settings open ──
      // The SettingsOverlay owns its own keyboard navigation while open; the
      // live handler just stays out of the way.
      if (settingsOpen || connecting) return;

      // The full guide owns arrows, OK, page/channel keys, and its close key.
      // Its component handles those controls while this global player handler
      // stays idle, preventing a guide move from also tuning the background.
      if (epgGuideOpen) return;

      if ((e.key === '-' || e.key === '+') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const video = videoRef.current;
        if (!video) return;
        e.preventDefault();
        const step = e.key === '+' ? 5 : -5;
        video.volume = clamp(Math.round(video.volume * 100) + step, 0, 100) / 100;
        showToast(`Volume ${Math.round(video.volume * 100)}%`);
        return;
      }

      // Green / Guide opens the full schedule from either the player or list.
      if (isGuideToggle(e)) {
        e.preventDefault();
        setSidebarOpen(false);
        setEpgGuideOpen(true);
        return;
      }

      // ── Open Settings (works while watching or in the list) ──
      // The HUD's Settings button needs a pointer; a TV remote has none, so map
      // it to the Red colour button and the various "menu" keys remotes emit.
      if (['ColorF0Red', 'Red', 'ContextMenu', 'Menu', 'Tools', 'Settings', 'Info'].includes(e.key)) {
        e.preventDefault();
        setSidebarOpen(false);
        setSettingsOpen(true);
        return;
      }

      // ── Number zap (sidebar closed) ──
      if (!sidebarOpen && e.key >= '0' && e.key <= '9') {
        e.preventDefault();
        const newDigits = zapDigits + e.key;
        setZapDigits(newDigits);
        if (zapTimerRef.current) clearTimeout(zapTimerRef.current);
        zapTimerRef.current = setTimeout(() => {
          executeZap(newDigits);
          setZapDigits('');
        }, 3000);
        wakeHud();
        return;
      }

      wakeHud();

      // ── Order button ──
      if (isOrderButton) {
        e.preventDefault();

        if (HIDE_CATEGORIES && sidebarOpen && !settingsOpen && !orderPromptOpen) {
          const now = Date.now();
          const seq = orderKeySeqRef.current;
          const nextCount = now <= seq.until ? seq.count + 1 : 1;
          orderKeySeqRef.current = { count: nextCount, until: now + CATEGORY_UNLOCK_WINDOW_MS };

          if (nextCount >= CATEGORY_UNLOCK_PRESS_COUNT) {
            orderKeySeqRef.current = { count: 0, until: 0 };
            const unlocking = !showAllCategories;
            setShowAllCategories(unlocking);
            setHudSub(unlocking ? 'Category list unlocked' : 'Category list hidden');
            if (unlocking) {
              setFocus('categories');
            } else {
              setFocus('channels');
              setSelCat(0);
            }
            wakeHud();
            return;
          }
        }

        if (sidebarOpen && focus === 'channels') {
          const next = !customOrderInList;
          writeChannelOrderMode(next);
          setHudSub(next ? 'Channel list: custom order' : 'Channel list: default order');
          return;
        }

        const target = (sidebarOpen ? channelList[selCh] : null)
          || channels.find((c) => String(c.stream_id) === playingId)
          || channelList[selCh]
          || channelList[0];

        if (target) {
          const catId = activeCatRef.current || '';
          const prevOrder = channelOrderMap[catId]?.[String(target.stream_id)];
          setOrderPromptTarget({
            streamId: String(target.stream_id),
            name: target.name || 'Channel',
            catId,
          });
          setOrderPromptDigits(prevOrder ? String(prevOrder) : '');
          setOrderPromptReplaceOnDigit(Boolean(prevOrder));
          setOrderPromptError('');
          setOrderPromptOpen(true);
        }
        return;
      }

      // ── Sidebar closed navigation ──
      if (!sidebarOpen) {
        if (['PageUp', 'ChannelUp', 'MediaTrackPrevious'].includes(e.key)) {
          e.preventDefault();
          moveByChannelRow(-1);
          return;
        }
        if (['PageDown', 'ChannelDown', 'MediaTrackNext'].includes(e.key)) {
          e.preventDefault();
          moveByChannelRow(1);
          return;
        }
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (playingId && channelList.length) {
            const playIdx = channelList.findIndex((c) => String(c.stream_id) === playingId);
            if (playIdx >= 0) setSelCh(playIdx);
          }
          setSidebarOpen(true);
          setFocus('channels');
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          const n = clamp(selCh - 1, 0, Math.max(0, channelList.length - 1));
          setSelCh(n);
          tuneChannel(channelList[n]);
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          const n = clamp(selCh + 1, 0, Math.max(0, channelList.length - 1));
          setSelCh(n);
          tuneChannel(channelList[n]);
        }
        return;
      }

      // ── Sidebar open navigation ──
      // Categories can be switched to whenever they're actually on screen —
      // either always-shown, or unlocked via the category-unlock sequence.
      const categoriesVisible = !HIDE_CATEGORIES || showAllCategories;

      if (e.key === 'Escape' || e.key === 'Backspace') {
        e.preventDefault();
        if (categoriesVisible && focus === 'categories') setFocus('channels');
        else setSidebarOpen(false);
        return;
      }

      // '/' jumps straight to the focused panel's search box.
      if (e.key === '/') {
        e.preventDefault();
        (focus === 'categories' ? catSearchRef : chSearchRef).current?.focus();
        return;
      }

      if (categoriesVisible && e.key === 'ArrowLeft' && focus === 'channels') {
        e.preventDefault();
        setFocus('categories');
        return;
      }
      if (categoriesVisible && e.key === 'ArrowRight' && focus === 'categories') {
        e.preventDefault();
        setFocus('channels');
        return;
      }

      if (['PageUp', 'ChannelUp', 'MediaTrackPrevious'].includes(e.key)) {
        e.preventDefault();
        if (focus === 'categories') {
          setSelCat((v) => clamp(v - CHANNEL_ROW_JUMP, 0, Math.max(0, categories.length - 1)));
        } else {
          setSelCh((v) => clamp(v - CHANNEL_ROW_JUMP, 0, Math.max(0, channels.length - 1)));
        }
      }
      if (['PageDown', 'ChannelDown', 'MediaTrackNext'].includes(e.key)) {
        e.preventDefault();
        if (focus === 'categories') {
          setSelCat((v) => clamp(v + CHANNEL_ROW_JUMP, 0, Math.max(0, categories.length - 1)));
        } else {
          setSelCh((v) => clamp(v + CHANNEL_ROW_JUMP, 0, Math.max(0, channels.length - 1)));
        }
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (focus === 'categories') {
          // At the top of the list, step up into the search box.
          if (selCat === 0) catSearchRef.current?.focus();
          else setSelCat((v) => clamp(v - 1, 0, Math.max(0, categories.length - 1)));
        } else if (selCh === 0) {
          chSearchRef.current?.focus();
        } else {
          setSelCh((v) => clamp(v - 1, 0, Math.max(0, channelList.length - 1)));
        }
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (focus === 'categories') {
          setSelCat((v) => clamp(v + 1, 0, Math.max(0, categories.length - 1)));
        } else {
          setSelCh((v) => clamp(v + 1, 0, Math.max(0, channelList.length - 1)));
        }
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (focus === 'categories') {
          const cat = categories[selCat];
          if (cat) {
            rememberCategory(cat);
            loadCategory(cat, true);
          }
          setFocus('channels');
        } else if (channelList[selCh]) {
          playNow(channelList[selCh]);
          setSidebarOpen(false);
        }
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    categories, channelList, channelOrderMap, channels, connecting,
    customOrderInList, epgGuideOpen, executeZap, focus, loadCategory, moveByChannelRow, rememberCategory,
    orderPromptDigits, orderPromptError, orderPromptOpen, orderPromptReplaceOnDigit,
    orderPromptTarget, playNow, playingId, selCat, selCh, settingsOpen,
    showAllCategories, showKeyIndicator, showToast, sidebarOpen, wakeHud,
    writeChannelOrderMap, writeChannelOrderMode, setHudSub, zapDigits,
  ]);

  // ── Render ────────────────────────────────────────────────────────────────────
  return (
    <>
      <div id="videoLayer"><video id="video" ref={videoRef} playsInline preload="auto" /></div>

      <div id="bufferOverlay" className={buffering ? 'show' : ''}>
        <div className="bufferSpin" />
      </div>
      {debugPlayback && !settingsOpen && !sidebarOpen && !epgGuideOpen && <PlaybackDiagnostics entries={diagnostics} onPlayer />}

      <div id="resumeBadge" className={resumeLabel ? 'show' : ''}>{resumeLabel}</div>

      <div id="channelToast" className={channelToast ? 'show' : ''}>{channelToast}</div>

      <div id="zapOverlay" className={zapDigits ? 'show' : ''}>
        {zapDigits}
        <div className="zapSub">channel</div>
      </div>

      <div id="backdrop" className={sidebarOpen ? 'open' : ''} onClick={() => setSidebarOpen(false)} />

      <Sidebar
        open={sidebarOpen}
        focus={focus}
        categories={categories}
        showCategories={!HIDE_CATEGORIES || showAllCategories}
        channels={channelList}
        selectedCategory={selCat}
        selectedChannel={selCh}
        categoryQuery={catQuery}
        channelQuery={chQuery}
        playingId={playingId}
        activeCategoryName={activeCatName}
        channelOrderModeLabel={customOrderInList ? 'Custom' : 'Default'}
        categorySearchRef={catSearchRef}
        channelSearchRef={chSearchRef}
        onSearchNav={onSidebarSearchNav}
        onCategoryQuery={(value) => { if (!HIDE_CATEGORIES || showAllCategories) setCatQuery(value); }}
        onChannelQuery={setChQuery}
        onPickCategory={async (i) => {
          if (HIDE_CATEGORIES && !showAllCategories) return;
          setSelCat(i);
          const cat = categories[i];
          if (cat) {
            rememberCategory(cat);
            await loadCategory(cat, true);
          }
          setFocus('channels');
        }}
        onPickChannel={(i) => {
          setSelCh(i);
          if (channelList[i]) {
            playNow(channelList[i]);
            setSidebarOpen(false);
          }
        }}
      />

      <OrderPrompt
        open={orderPromptOpen}
        digits={orderPromptDigits}
        target={orderPromptTarget}
        error={orderPromptError}
      />

      <EpgGuide
        open={epgGuideOpen}
        channels={guideChannels}
        playingId={playingId}
        initialChannelId={channelList[selCh]?.stream_id != null ? String(channelList[selCh].stream_id) : playingId}
        categoryName={activeCatName}
        loadSchedule={loadSchedule}
        onTune={playFromGuide}
        onClose={() => setEpgGuideOpen(false)}
      />

      <Hud
        title={hudTitle}
        subtitle={hudSub}
        hidden={hudHidden || settingsOpen || epgGuideOpen}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenGuide={() => { setSidebarOpen(false); setEpgGuideOpen(true); }}
        keyIndicator={keyIndicator}
        epg={epg}
        route={playbackRoute}
      />

      <SettingsOverlay
        open={settingsOpen}
        connecting={connecting}
        credentials={draftCredentials}
        onCredentialsChange={setDraftCredentials}
        fmt={fmt}
        epgUrl={epgUrl}
        remember={remember}
        proxyMode={proxyMode}
        rememberProxyMode={rememberProxyMode}
        checkVideo={checkVideo}
        nativeTs={nativeTs}
        debugPlayback={debugPlayback}
        diagnostics={diagnostics}
        diagnosticEnvironment={diagnosticEnvironment}
        backendBaseUrl={backendBaseRef.current}
        message={msg}
        isError={msgIsError}
        progress={settingsProgress}
        onChange={(patch) => {
          if (patch.debugPlayback !== undefined) setDebugEnabled(patch.debugPlayback);
          if (patch.fmt !== undefined) setFmt(patch.fmt);
          if (patch.epgUrl !== undefined) setEpgUrl(patch.epgUrl);
          if (patch.remember !== undefined) setRemember(patch.remember);
          if (patch.proxyMode !== undefined) setProxyMode(patch.proxyMode);
          if (patch.rememberProxyMode !== undefined) setRememberProxyMode(patch.rememberProxyMode);
          if (patch.checkVideo !== undefined) setCheckVideo(patch.checkVideo);
          if (patch.nativeTs !== undefined) setNativeTs(patch.nativeTs);
          if (patch.proxyMode !== undefined || patch.checkVideo !== undefined || patch.rememberProxyMode !== undefined || patch.nativeTs !== undefined) {
            // These preferences apply on the next tune without reconnecting the account.
            try {
              const stored = JSON.parse(localStorage.getItem(SAVE_KEY) || '{}');
              localStorage.setItem(SAVE_KEY, JSON.stringify({
                ...stored,
                ...(patch.proxyMode !== undefined ? { proxyMode: patch.proxyMode } : {}),
                ...(patch.checkVideo !== undefined ? { checkVideo: patch.checkVideo } : {}),
                ...(patch.nativeTs !== undefined ? { nativeTs: patch.nativeTs } : {}),
                ...(patch.rememberProxyMode !== undefined ? { rememberProxyMode: patch.rememberProxyMode } : {}),
              }));
            } catch { /* storage unavailable */ }
          }
        }}
        onConnect={connect}
        onClose={() => setSettingsOpen(false)}
        onClear={() => {
          localStorage.removeItem(SAVE_KEY);
          localStorage.removeItem(LAST_KEY);
          localStorage.removeItem(LAST_CAT_KEY);
          setMsg('Last connection cleared');
          setMsgIsError(false);
          setSettingsProgress(0);
        }}
      />

      <div id="connectingScreen" className={connecting ? 'show' : ''}>
        <div className="bigSpin" />
        <div className="cMsg">{connectMsg}</div>
        <div className="progBar"><div className="progFill" style={{ width: `${connectProgress}%` }} /></div>
      </div>
    </>
  );
}
