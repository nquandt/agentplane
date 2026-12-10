/** "now", "5m", "3h", "Tue", "12/3": the short time of a list row, as Teams shows it. */
export function shortTime(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const diff = now - at.getTime();
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  const today = new Date(now);
  if (at.toDateString() === today.toDateString()) return at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (diff < 6 * 86_400_000) return at.toLocaleDateString([], { weekday: "short" });
  return at.toLocaleDateString([], { month: "numeric", day: "numeric" });
}

/** The time above a message: "10:42 AM", or "Tue 10:42 AM" on another day. */
export function messageTime(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (at.toDateString() === new Date(now).toDateString()) return time;
  return `${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** "0.4 s", "12 s", "2 min 5 s". */
export function duration(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}

export function dayLabel(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const today = new Date(now);
  if (at.toDateString() === today.toDateString()) return "Today";
  const y = new Date(now - 86_400_000);
  if (at.toDateString() === y.toDateString()) return "Yesterday";
  return at.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
}

export function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[words.length - 1]![0]!).toUpperCase();
}

/** A stable color for a name (Teams-like avatar colors). */
const PALETTE = ["#c4314b", "#ca5010", "#986f0b", "#498205", "#038387", "#0078d4", "#8764b8", "#b146c2", "#4f6bed", "#00777f"];
export function colorFor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

export function teamLabel(team: string): string {
  return team.charAt(0).toUpperCase() + team.slice(1);
}
