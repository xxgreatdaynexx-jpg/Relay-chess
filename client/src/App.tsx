import { FactoryViewer } from '@/components/FactoryViewer';
import { JailScreen } from './components/JailScreen';
import PlayerProfile from './components/PlayerProfile';
import { useEffect, useRef, useState } from 'react';
import { SkinsPanel } from '@/components/SkinsPanel';
import { ResourceInventory } from '@/components/ResourceSell';
import { HomeScreen } from '@/components/HomeScreen';
import { LeaderboardScreen } from '@/components/Leaderboard';
import { RoomScreen } from '@/components/RoomScreen';
import { AnalysisScreen } from '@/components/AnalysisScreen';
import { CheckersAnalysisScreen } from '@/components/CheckersAnalysisScreen';
import { loadLastGame, saveLastGame, snapshotGame, type FinishedGame } from '@/lib/lastGame';
import { VolumeControl } from '@/components/VolumeControl';
import { SolitairePanel } from '@/components/SolitairePanel';
import { LootMatchPanel } from '@/components/LootMatchPanel';
import { BlackjackPanel } from '@/components/BlackjackPanel';
import { RoulettePanel } from '@/components/RoulettePanel';
import { TopTab, TopTabs } from '@/components/TopTabs';
import { PokerPanel } from '@/components/PokerPanel';
import { SlotsPanel } from '@/components/SlotsPanel';
import { ArenaPanel } from '@/components/ArenaPanel';
import { HockeyPanel } from '@/components/HockeyPanel';
import { MinesPanel } from '@/components/MinesPanel';
import { FactoryPanel } from '@/components/FactoryPanel';
import { BuildingWindowDock } from '@/components/BuildingWindowDock';
import { MarketPage } from '@/components/MarketPage';
import { StocksPage } from '@/components/StocksPage';
import { HubSleepOverlay } from '@/components/HubSleepOverlay';
import { MillionairePrelaunchOverlay } from '@/components/MillionairePrelaunchOverlay';
import { ChatDrawer } from '@/components/ChatDrawer';
import { ConquestPanel } from '@/components/ConquestPanel';
import { AccountButton, AccountPanel } from '@/components/AccountPanel';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { socket } from '@/lib/net';
import { WorldMap } from '@/components/WorldMap';
import { WalletButton } from '@/components/WalletButton';
import { AdminPopup, PlayTimeBeat } from '@/components/AdminPopup';
import { LaunchPopup } from '@/components/LaunchPopup';
import { JetSeatsDock } from '@/components/JetSeatsDock';
import { OceanDock } from '@/components/OceanDock';
import { SkillsPanel } from '@/components/Skills';
import { TournamentScreen } from '@/components/TournamentScreen';
import { NightlyEventBanner } from '@/components/NightlyEventBanner';
import { NukeHost } from '@/components/Nuke';
import { TournamentPing } from '@/components/TournamentPing';
import TrailerPopup from '@/components/TrailerPopup';
import { tournamentFromLocation } from '@/lib/tournament';
import { clearSession, clearSpectate, codeFromLocation, loadSession, loadSpectate } from '@/lib/session';
import type { PublicState } from '../../shared/types';
import { HomesHost } from '@/components/Homes';

export function App() {
  const saved = loadSession();
  const initialCode = codeFromLocation();
  const watchingCode = loadSpectate();
  const shouldRejoin = Boolean(
    initialCode && ((saved && initialCode === saved.code) || watchingCode === initialCode),
  );
  const [state, setState] = useState<PublicState | null>(null);
  const [booting, setBooting] = useState(shouldRejoin);
  const [homeError, setHomeError] = useState('');
  const [toast, setToast] = useState('');
  const [online, setOnline] = useState(true);
  const [homeKey, setHomeKey] = useState(0);
  const [path, setPath] = useState(() => window.location.pathname);
  const inflight = useRef(false);
  const [lastGame, setLastGame] = useState<FinishedGame | null>(() => loadLastGame());
  const [analyzeHidden, setAnalyzeHidden] = useState(false);
  useEffect(() => {
    setAnalyzeHidden(false);
    if (!lastGame) return;
    const t = window.setTimeout(() => setAnalyzeHidden(true), 8000);
    return () => window.clearTimeout(t);
  }, [lastGame]);
  const [analysis, setAnalysis] = useState<FinishedGame | null>(null);

  // Keep the finished game client-side so analysis works after the room closes.
  useEffect(() => {
    if (!state || state.status !== 'ended') return;
    const snap = snapshotGame(state);
    if (!snap) return;
    setLastGame((prev) => {
      if (prev && prev.code === snap.code && prev.moves.length === snap.moves.length && prev.headline === snap.headline) return prev;
      saveLastGame(snap);
      return snap;
    });
  }, [state]);

  function leaveRoom() {
    if (!state) return;
    inflight.current = true;
    socket.emit('leave_table', {}, () => {
      inflight.current = false;
    });
    if (state.spectating) clearSpectate();
    else clearSession();
    setState(null);
    setHomeKey((value) => value + 1);
    window.history.pushState({}, '', '/');
    setPath('/');
  }

  function openLeaderboard() {
    window.history.pushState({}, '', '/leaderboard');
    setPath('/leaderboard');
  }

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(''), 3400);
    return () => window.clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    function onState(next: PublicState) {
      if (next.spectating) {
        if (loadSpectate() !== next.code) return;
      } else {
        const session = loadSession();
        if (!session || session.code !== next.code) return;
      }
      if (codeFromLocation() && codeFromLocation() !== next.code) return;
      setState(next);
      setBooting(false);
    }
    function onConnect() {
      setOnline(true);
      if (inflight.current) return;
      const spectating = loadSpectate();
      const urlNow = codeFromLocation();
      if (spectating && (!urlNow || urlNow === spectating)) {
        socket.timeout(8000).emit('spectate', { code: spectating }, (error: Error | null, ack?: { ok: boolean; error?: string }) => {
          if (error || !ack?.ok) {
            clearSpectate();
            setState(null);
            setBooting(false);
            setHomeError(ack?.error || 'That table is no longer available.');
            setHomeKey((value) => value + 1);
          }
        });
        return;
      }
      const session = loadSession();
      const urlCode = codeFromLocation();
      if (!session || (urlCode && urlCode !== session.code)) return;
      socket.timeout(8000).emit('rejoin', { code: session.code, token: session.token }, (error: Error | null, ack?: { ok: boolean; error?: string }) => {
        if (error || !ack?.ok) {
          clearSession();
          setState(null);
          setBooting(false);
          setHomeError(ack?.error || 'That table is no longer available.');
          setHomeKey((value) => value + 1);
        }
      });
    }
    function onDisconnect() {
      setOnline(false);
    }
    function onGameError(payload: { message?: string; fatal?: boolean }) {
      if (payload.fatal) {
        if (loadSpectate()) clearSpectate();
        else clearSession();
        setState(null);
        setBooting(false);
        setHomeError(payload.message || 'This table expired.');
        setHomeKey((value) => value + 1);
        window.history.pushState({}, '', '/');
        return;
      }
      if (payload.message) setToast(payload.message);
    }
    socket.on('state', onState);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('game_error', onGameError);
    if (shouldRejoin) socket.connect();
    return () => {
      socket.off('state', onState);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('game_error', onGameError);
    };
  }, [shouldRejoin]);

  useEffect(() => {
    function onPop() {
      setPath(window.location.pathname);
      if (window.location.pathname === '/leaderboard') return;
      const session = loadSession();
      if (session && state && !state.spectating && codeFromLocation() !== session.code && window.location.pathname === '/') {
        window.history.pushState({}, '', `/r/${session.code}`);
      }
    }
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [state]);

  const leaderboard = path === '/leaderboard';
  const tournamentCode = path.startsWith('/t/') ? tournamentFromLocation() : '';
  // The 3D city is the landing screen on a plain visit to '/'. Deep links (?play, ?conquest, /r/<code>, /t/...) skip it.
  const [world, setWorld] = useState(() => window.location.pathname === '/' && !window.location.search && !initialCode);
  const onHome = path === '/' && !state && !analysis && !booting;
  const showWorld = world && onHome;
  // The city is home: whenever we come back to '/' from a room, tournament, analysis or the leaderboard, show it.
  const wasHome = useRef(onHome);
  useEffect(() => { if (onHome && !wasHome.current) setWorld(true); wasHome.current = onHome; }, [onHome]);
  const goHome = () => {
    window.history.pushState({}, '', '/');
    setPath('/');
    setHomeKey((value) => value + 1);
  };
  const enteredRoom = () => {
    setPath(window.location.pathname);
    socket.connect();
  };

  return (
    <>
      <MillionairePrelaunchOverlay />
      <HubSleepOverlay />
      <TopTabs />
      <NightlyEventBanner />
      <NukeHost />
      <JailScreen />
      <VolumeControl />
      <div className="app-panels">
        <BlackjackPanel />
        <RoulettePanel />
        <PokerPanel />
        <SlotsPanel />
        <SolitairePanel />
        <LootMatchPanel />
        <ArenaPanel />
        <HockeyPanel />
        <MinesPanel />
        <FactoryPanel />
        <MarketPage />
        <StocksPage />
        <SkillsPanel />
        <SkinsPanel />
        <ResourceInventory />
        <ConquestPanel />
      </div>
      <BuildingWindowDock />
      <ErrorBoundary where="account-panel" kind="panel"><AccountPanel /></ErrorBoundary>
      <ChatDrawer />
      <ErrorBoundary where="player-profile" kind="panel"><PlayerProfile /></ErrorBoundary>
      <TrailerPopup />
      <FactoryViewer />
      <TopTab id="wallet"><WalletButton /></TopTab>
      <TopTab id="account"><AccountButton /></TopTab>
      {showWorld ? (
        <WorldMap onClose={() => setWorld(false)} onLeaderboard={() => { setWorld(false); openLeaderboard(); }} />
      ) : onHome && (
        <button type="button" className="world-map-btn" onClick={() => setWorld(true)} data-testid="world-map-btn">← Back to city</button>
      )}
      {leaderboard ? (
        <LeaderboardScreen
          onBack={() => {
            window.history.back();
          }}
          onMainMenu={() => {
            window.history.pushState({}, '', '/');
            setPath('/');
          }}
        />
      ) : tournamentCode && !state ? (
        <TournamentScreen key={tournamentCode} code={tournamentCode} onHome={goHome} onEnterRoom={enteredRoom} />
      ) : booting && !state ? (
        <div className="grid min-h-dvh place-items-center px-6 text-center">
          <div>
            <p className="font-serif text-3xl italic">Returning to your seat…</p>
            <p className="mt-2 text-sm text-cream-dim">The table is still here if the server is.</p>
          </div>
        </div>
      ) : analysis && analysis.gameType === 'checkers' ? (
        <CheckersAnalysisScreen game={analysis} onBack={() => setAnalysis(null)} onMainMenu={() => { setAnalysis(null); if (state) leaveRoom(); }} />
      ) : analysis ? (
        <AnalysisScreen
          game={analysis}
          inRoom={Boolean(state)}
          onBack={() => setAnalysis(null)}
          onMainMenu={() => {
            setAnalysis(null);
            if (state) leaveRoom();
          }}
        />
      ) : state ? (
        <RoomScreen
          state={state}
          online={online}
          onToast={setToast}
          onLeave={leaveRoom}
          onLeaderboard={openLeaderboard}
          onAnalyze={() => {
            const snap = snapshotGame(state);
            if (snap) setAnalysis(snap);
          }}
        />
      ) : showWorld ? null : (
        <HomeScreen
          key={homeKey}
          initialCode={initialCode}
          error={homeError}
          onEnter={() => {
            socket.connect();
          }}
          onLeaderboard={openLeaderboard}
          onTournament={(code) => {
            window.history.pushState({}, '', `/t/${code}`);
            setPath(`/t/${code}`);
          }}
        />
      )}
      <TournamentPing
        currentRoom={state?.code ?? null}
        onBracket={(code) => {
          if (state) leaveRoom();
          window.history.pushState({}, '', `/t/${code}`);
          setPath(`/t/${code}`);
        }}
        onEnterRoom={() => {
          setState(null);
          enteredRoom();
        }}
      />
      {!state && !analysis && !leaderboard && !booting && lastGame && !analyzeHidden && (
        <div className="fixed right-4 bottom-4 z-40 hidden max-w-[22rem] items-center gap-1 rounded-full border border-white/15 bg-panel/90 py-1 pr-1 pl-4 text-sm text-cream shadow-lg md:flex" data-testid="analyze-last-toast">
          <button className="truncate py-1 text-left hover:underline" onClick={() => setAnalysis(lastGame)} data-testid="analyze-last">
            Analyze last game ({lastGame.mode} · {lastGame.headline})
          </button>
          <button className="grid h-7 w-7 shrink-0 place-items-center rounded-full hover:bg-white/10" aria-label="Dismiss" onClick={() => setAnalyzeHidden(true)} data-testid="analyze-last-close">✕</button>
        </div>
      )}
      {toast && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 z-50 max-w-[90vw] -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-sm text-cream shadow-lg"
        >
          {toast}
        </div>
      )}
      <AdminPopup />
      <LaunchPopup />
      <JetSeatsDock />
      <OceanDock />
      <HomesHost />
      <PlayTimeBeat />
    </>
  );
}
