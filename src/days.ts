export const DAY = 86_400;
export const dayStart = (day: string): number => Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
export const dayOf = (ts: number): string => new Date(ts * 1000).toISOString().slice(0, 10);
export const isoMinute = (ts: number): string => new Date(ts * 1000).toISOString().slice(0, 16);
export const addDays = (day: string, n: number): string => dayOf(dayStart(day) + n * DAY);
