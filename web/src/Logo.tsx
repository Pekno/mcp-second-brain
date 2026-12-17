import { motion } from 'motion/react';

// Original mark: a ring of five nodes joined by a hub, drawn stroke by stroke.
const PATHS = [
  'M32 8 L54 24 L46 50 L18 50 L10 24 Z', // outer ring
  'M32 8 L32 32', // spokes to the hub
  'M54 24 L32 32',
  'M46 50 L32 32',
  'M18 50 L32 32',
  'M10 24 L32 32',
];
const NODES: Array<[number, number]> = [[32, 8], [54, 24], [46, 50], [18, 50], [10, 24], [32, 32]];

export function Logo({ draw = false, size = 32, className }: { draw?: boolean; size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill="none" className={className} aria-hidden>
      <g stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
        {PATHS.map((d, i) =>
          draw ? (
            <motion.path
              key={i}
              d={d}
              initial={{ pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.5, delay: i * 0.18, ease: 'easeInOut' }}
            />
          ) : (
            <path key={i} d={d} />
          ),
        )}
      </g>
      {NODES.map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r={i === 5 ? 4 : 2.8} fill="currentColor" />
      ))}
    </svg>
  );
}
