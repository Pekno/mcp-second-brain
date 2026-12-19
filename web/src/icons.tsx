// One icon set for the DOM and the graph canvas: lucide's element lists flattened to a single SVG path,
// so <Icon> renders it as <path d> and the canvas strokes the same string through Path2D.
import {
  Archive, ArrowUpRight, Baby, Bike, BookOpen, Bookmark, Bot, Briefcase, Calendar, Camera, Car, ChartLine, ChefHat, ClipboardCheck,
  Code, Coffee, Dices, Dumbbell, FileStack, Film, Folder, FolderGit2, Gamepad2, Gift, GitBranch, Globe, GraduationCap, Hammer, Hash,
  HeartPulse, House, Images, Inbox, Landmark, Lightbulb, LocateFixed, Lock, MapPin, Maximize2, Minimize2, Music, Newspaper,
  NotebookPen, Palette, PawPrint, Plane, Plug, Receipt, Server, Shield, ShoppingCart, Sparkles, Sprout, Stethoscope, TrendingUp,
  TriangleAlert, Users, Utensils, Wallet, Wrench, X, type IconNode,
  Plus, ChevronRight, ArrowRight, ArrowDownRight, Play, LoaderCircle, Check, Pencil, RefreshCw, LogOut, Settings,
  Bell, CalendarClock, ListTodo, Eye, Flag, Trash2, ArchiveRestore,
  CircleCheck, CircleAlert, CircleX, CircleQuestionMark, Info, ScrollText,
} from 'lucide';
import type { TopicIcon } from './shared/topic-style';

const num = (a: Record<string, unknown>, k: string) => Number(a[k] ?? 0);

const NUM = String.raw`-?(?:\d+\.?\d*|\.\d+)`;
/** A path's leading relative `m` is absolute on its own but relative to the previous path once joined: make it `M`;
 *  the pairs that follow an `m` are relative line-tos, so they become an explicit `l`. */
function absoluteStart(d: string): string {
  const m = new RegExp(`^\\s*m\\s*(${NUM})[\\s,]*(${NUM})[\\s,]*`).exec(d);
  if (!m) return d;
  const rest = d.slice(m[0].length);
  return `M${m[1]} ${m[2]}${/^[-.\d]/.test(rest) ? 'l' : ''}${rest}`;
}

/** lucide's [tag, attrs] list → one path string (path, circle, ellipse, line, polyline, polygon, rect). */
export function toPath(node: IconNode): string {
  return node
    .map(([tag, a]) => {
      const n = (k: string) => num(a, k);
      switch (tag) {
        case 'path':
          return absoluteStart(String(a.d ?? ''));
        case 'circle':
        case 'ellipse': {
          const rx = tag === 'circle' ? n('r') : n('rx'), ry = tag === 'circle' ? n('r') : n('ry'), cx = n('cx'), cy = n('cy');
          return `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0`;
        }
        case 'line':
          return `M${n('x1')} ${n('y1')}L${n('x2')} ${n('y2')}`;
        case 'polyline':
        case 'polygon': {
          const p = String(a.points ?? '').trim().split(/[\s,]+/).map(Number);
          let d = '';
          for (let i = 0; i + 1 < p.length; i += 2) d += `${i ? 'L' : 'M'}${p[i]} ${p[i + 1]}`;
          return tag === 'polygon' ? `${d}Z` : d;
        }
        case 'rect': {
          const x = n('x'), y = n('y'), w = n('width'), h = n('height'), r = Math.min(n('rx') || n('ry'), w / 2, h / 2);
          if (!r) return `M${x} ${y}h${w}v${h}h${-w}Z`;
          return `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}Z`;
        }
        default:
          return '';
      }
    })
    .join('');
}

const SET = {
  // Topic icons: one per name in TOPIC_ICONS (the list agents pick from), enforced by the type below.
  folder: Folder, folderGit: FolderGit2, briefcase: Briefcase, house: House, users: Users, baby: Baby, heartPulse: HeartPulse,
  stethoscope: Stethoscope, pawPrint: PawPrint, wallet: Wallet, trendingUp: TrendingUp, receipt: Receipt, landmark: Landmark,
  chefHat: ChefHat, utensils: Utensils, coffee: Coffee, gamepad: Gamepad2, dices: Dices, music: Music, film: Film, book: BookOpen,
  camera: Camera, palette: Palette, plane: Plane, mapPin: MapPin, car: Car, bike: Bike, dumbbell: Dumbbell, sprout: Sprout,
  hammer: Hammer, wrench: Wrench, server: Server, code: Code, bot: Bot, lightbulb: Lightbulb, graduationCap: GraduationCap,
  newspaper: Newspaper, bookmark: Bookmark, inbox: Inbox, clipboardCheck: ClipboardCheck, calendar: Calendar,
  shoppingCart: ShoppingCart, gift: Gift, shield: Shield, archive: Archive, sparkles: Sparkles, globe: Globe,
  // Sources and UI.
  notebook: NotebookPen, fileStack: FileStack, gitBranch: GitBranch, images: Images, chartLine: ChartLine, plug: Plug, hash: Hash,
  lock: Lock, alert: TriangleAlert, arrowUpRight: ArrowUpRight, locate: LocateFixed, maximize: Maximize2, minimize: Minimize2, x: X,
  plus: Plus, chevronRight: ChevronRight, arrowRight: ArrowRight, arrowDownRight: ArrowDownRight, play: Play, loader: LoaderCircle, check: Check,
  pencil: Pencil, refresh: RefreshCw, logOut: LogOut, settings: Settings,
  bell: Bell, calendarClock: CalendarClock, listTodo: ListTodo, eye: Eye, flag: Flag, trash: Trash2, restore: ArchiveRestore,
  circleCheck: CircleCheck, circleAlert: CircleAlert, circleX: CircleX, circleHelp: CircleQuestionMark, info: Info, scrollText: ScrollText,
  // lucide has no brand icons: hand-written strokes.
  claude: [['path', { d: 'M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4' }]] as IconNode,
  instagram: [['rect', { x: 2, y: 2, width: 20, height: 20, rx: 5 }], ['circle', { cx: 12, cy: 12, r: 4 }], ['line', { x1: 17.5, y1: 6.5, x2: 17.51, y2: 6.5 }]] as IconNode,
} satisfies Record<TopicIcon, IconNode> & Record<string, IconNode>;
export type IconName = keyof typeof SET;
export const ICON_PATHS = Object.fromEntries(Object.entries(SET).map(([k, v]) => [k, toPath(v)])) as Record<IconName, string>;

export function Icon({ name, size = 16, className = '', title }: { name: IconName; size?: number; className?: string; title?: string }) {
  return (
    <svg
      viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
      className={`inline-block shrink-0 align-[-0.125em] ${className}`} role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true}
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}
