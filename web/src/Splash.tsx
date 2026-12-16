import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Logo } from './Logo';

const KEY = 'brain.splash';

/** Splash plays once per browser session; `?nosplash` skips it in dev builds only. */
export function shouldSplash(reduced: boolean): boolean {
  if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('nosplash')) return false;
  return !reduced && !sessionStorage.getItem(KEY);
}

export const markSplashSeen = (): void => sessionStorage.setItem(KEY, '1');

// Logo box is 160px, centred; the rail's own logo sits at (48,48) with size 32.
export const LOGO_TARGET = { x: 48, y: 48, size: 32 };

/** Dark screen, logo draws itself, then shrinks to the top-left corner. Calls onFlown when it lands. */
export function Splash({ onFlown }: { onFlown: () => void }) {
  const [fly, setFly] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setFly(true), 2000); // draw (~1.4 s) + caption, then fly
    return () => clearTimeout(t);
  }, []);
  const dx = LOGO_TARGET.x - window.innerWidth / 2;
  const dy = LOGO_TARGET.y - window.innerHeight / 2;
  return (
    <div
      data-testid="splash"
      className="fixed inset-0 z-0 grid place-items-center text-mint-300"
      style={{ background: 'radial-gradient(60% 60% at 50% 45%, #1d5a45 0%, #0f3d2e 55%, #0a2a1f 100%)' }}
    >
      <div className="flex flex-col items-center gap-6">
        <motion.div
          style={{ width: 160, height: 160 }}
          animate={fly ? { x: dx, y: dy + 0, scale: LOGO_TARGET.size / 160 } : { x: 0, y: 0, scale: 1 }}
          transition={{ duration: 0.9, ease: [0.7, 0, 0.2, 1] }}
          onAnimationComplete={() => fly && onFlown()}
        >
          <Logo draw size={160} />
        </motion.div>
        <motion.p
          className="text-xs uppercase tracking-[0.4em] text-mint-300/80"
          initial={{ opacity: 0 }}
          animate={{ opacity: fly ? 0 : 1 }}
          transition={{ delay: fly ? 0 : 1.2, duration: 0.4 }}
        >
          Second Brain
        </motion.p>
      </div>
    </div>
  );
}
