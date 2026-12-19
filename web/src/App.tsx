import { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useApi, type Me } from './api';
import { Rail } from './Rail';
import { Splash, LOGO_TARGET, markSplashSeen, shouldSplash } from './Splash';
import { useRoute } from './router';
import { AgendaScreen } from './screens/Agenda';
import { GraphScreen } from './screens/Graph';
import { JobsScreen } from './screens/Jobs';
import { PortfolioScreen } from './screens/Portfolio';
import { StatusScreen } from './screens/Status';
import { VeilleScreen } from './screens/Veille';

function Screen({ route, me, meFailed }: { route: string; me: Me | null; meFailed: boolean }) {
  if (route === '/agenda') return <AgendaScreen />;
  if (route === '/graph') return <GraphScreen />;
  if (route === '/jobs') return <JobsScreen me={me} meFailed={meFailed} />;
  if (route === '/portfolio') return <PortfolioScreen me={me} meFailed={meFailed} />;
  if (route === '/status') return <StatusScreen me={me} meFailed={meFailed} />;
  return <VeilleScreen canTrash={me?.unscoped === true} canReingest={me?.runner === true} />;
}

function Dashboard() {
  const route = useRoute();
  const reduce = useReducedMotion();
  const { data: me, error: meError } = useApi<Me>('/ui/api/me');
  const blur = reduce ? '' : 'blur(8px)';
  return (
    <div className="min-h-screen pl-28 pr-6 py-8">
      <Rail route={route} runner={me?.runner === true} status={me?.unscoped === true} />
      <div className={`relative mx-auto ${route === '/' ? 'max-w-screen-2xl' : route === '/graph' ? 'max-w-7xl' : route === '/status' || route === '/jobs' || route === '/portfolio' ? 'max-w-6xl' : 'max-w-4xl'}`}>
        <AnimatePresence mode="popLayout" initial={false}>
          {/* Old page blurs and fades while the new one enters (~0.4 s). */}
          <motion.main
            key={route}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: { duration: 0.4 } }}
            exit={{ opacity: 0, filter: blur || 'none', transition: { duration: 0.4 } }}
          >
            <Screen route={route} me={me} meFailed={meError !== null} />
          </motion.main>
        </AnimatePresence>
      </div>
    </div>
  );
}

export function App() {
  const reduce = useReducedMotion() === true;
  const [phase, setPhase] = useState<'splash' | 'reveal' | 'done'>(() => (shouldSplash(reduce) ? 'splash' : 'done'));
  useEffect(markSplashSeen, []); // later mounts and navigations never replay it
  const origin = `${LOGO_TARGET.x}px ${LOGO_TARGET.y}px`;
  return (
    <>
      {phase !== 'done' && <Splash onFlown={() => setPhase('reveal')} />}
      {phase !== 'splash' && (
        // Growing circle from the corner where the logo landed (skipped when there was no splash).
        <motion.div
          className="app-bg relative z-10 min-h-screen"
          initial={phase === 'reveal' ? { clipPath: `circle(0px at ${origin})` } : false}
          // The circle is sized to the viewport: left in place it cuts a long page off, so it is dropped once grown.
          animate={{ clipPath: `circle(150vmax at ${origin})`, transitionEnd: { clipPath: 'none' } }}
          transition={{ duration: 0.7, ease: 'easeInOut' }}
          onAnimationComplete={() => setPhase('done')}
        >
          <Dashboard />
        </motion.div>
      )}
    </>
  );
}
