// The yard layout. Edit this file to change columns, slots and colours.
// A zone with `list: true` is an open list (no fixed slots, grows as containers arrive).
// A zone without it has fixed slots; `capacity` limits how many containers fit in one slot.

export type SlotDef = { id: string; label: string };
export type ZoneDef = {
  id: string;
  name: string;
  list?: boolean; // open list, shows only what is there
  slots: SlotDef[]; // for a list zone, its sections (usually one)
  capacity?: number; // max containers per slot (e.g. a dock holds one)
  slim?: boolean; // one-line slots when empty
  side?: 'import' | 'export'; // which half of the yard flow the column belongs to (not used for container status)
};
export type BoardDef = { id: string; name: string; colourTags: boolean; dayCounts: boolean; note?: string; zones: ZoneDef[] };

const s = (...labels: string[]): SlotDef[] => labels.map((l) => ({ id: l.toLowerCase().replace(/[^a-z0-9]+/g, '-'), label: l }));

// The physical yard (Bays, Docks, Asphalt, At Customer). Both boards show these, and a spot holds the same
// containers whichever board they're on (a full dock is full on both).
const CORE_ZONES: ZoneDef[] = [
  // Matches the yard layout on the Bunker daily operations sheet.
  { id: 'import', side: 'import', name: 'Import', slots: [
    { id: 'bay-1', label: 'Bay 1' },
    { id: 'bay-2', label: 'Bay 2 · Export full' },
    { id: 'bay-3', label: 'Bay 3 · Import full' },
  ] },
  { id: 'dock', side: 'import', name: 'Dock', slots: s('Dock 1', 'Dock 2', 'Dock 3', 'Dock 4', 'Dock 5'), capacity: 1, slim: true },
  { id: 'asphalt', side: 'import', name: 'Empty', slots: s('Asphalt 1', 'Asphalt 2') }, // M/T on the Bunker sheet
  { id: 'at-customer', side: 'import', name: 'At Customer', list: true, slots: [{ id: 'geofabrics', label: 'GEO' }, { id: 'linfox', label: 'Linfox' }] },
];

export const BOARDS: BoardDef[] = [
  {
    id: 'import-export',
    name: 'Import/Export Containers',
    colourTags: true,
    dayCounts: true,
    zones: [
      { id: 'on-vessel', side: 'import', name: 'On Vessel', list: true, slots: s('Not yet at MIT') },
      { id: 'mit', side: 'import', name: 'MIT', list: true, slots: s('At MIT') },
      ...CORE_ZONES,
      { id: 'export', side: 'export', name: 'Export', list: true, slots: s('Packed') },
      { id: 'mit-exports', side: 'export', name: 'MIT Exports', list: true, slots: s('At MIT') },
      { id: 'vessel', side: 'export', name: 'Vessel', list: true, slots: s('Loaded') },
    ],
  },
  {
    id: 'interstate',
    name: 'Interstate/Rail Containers',
    colourTags: false,
    dayCounts: false,
    zones: [
      // Containers on their way in. Not a physical spot, so it isn't shared with the other board.
      { id: 'expected', name: 'Expected Arrivals', list: true, slots: [{ id: 'arrivals', label: 'Expected' }] },
      ...CORE_ZONES.map((z) => ({ ...z, side: undefined })),
      // From the Bunker sheet: QUBU (GEO) containers in Bay 1, and Visy 20', are interstate.
      // Shown as "Outbound"; the id stays 'visy' so existing containers and the sheet import keep working.
      { id: 'visy', name: 'Outbound', list: true, slots: [{ id: 'visy-20', label: 'Outbound' }] },
    ],
  },
];

// Full or empty. Set on the container; if it isn't set, anything in the Empty (asphalt) column counts as empty
// and everything else as full.
export const LOADS = {
  full: { label: 'Full', colour: '#e65100' },
  empty: { label: 'Empty', colour: '#78909c' },
} as const;
export type LoadKey = keyof typeof LOADS;
export function loadOf(c: { load?: LoadKey | null; zone: string }): LoadKey {
  return c.load ?? (c.zone === 'asphalt' ? 'empty' : 'full');
}

// Loading colours (from the spreadsheet). Text colour chosen for contrast.
export const TAGS = {
  this: { label: 'This week', bg: '#E0A82E', fg: '#141414' },
  next: { label: 'Next week', bg: '#26783A', fg: '#FFFFFF' },
} as const;
export type TagKey = keyof typeof TAGS;
// A tag the board still shows (old Last week / Dehire tags are ignored).
export const isTag = (t: unknown): t is TagKey => typeof t === 'string' && t in TAGS;

// Quick picks when gating out. Anything else typed in is remembered from the log too.
export const TRUCKS = ['Gipps', 'Amrik', 'Raj']; // drivers
// Empty (tare) weight in tonnes, used for the "Empty" weight button. TODO(Tom): 20ft empty weight.
export const EMPTY_WEIGHT: Partial<Record<'20' | '40', number>> = { '40': 3.8 };

export const DESTINATIONS = ['Somerton', 'Lathar', 'Westlink', 'CCIS', 'DPW'];

export const CUSTOMERS = ['Mars', 'GEO'] as const;

// Free days, counted from the ETA. GEO containers always get 7.
export const FREE_DAYS_BY_LINE: Record<string, number> = { OOCL: 28, MAERSK: 21, ANL: 21, 'CMA CGM': 21 };
export function freeDays(line: string | null, customer: string | null): number | null {
  if (customer === 'GEO') return 7;
  if (!line) return null;
  return FREE_DAYS_BY_LINE[line.toUpperCase()] ?? null;
}

export const SHIPPING_LINES = ['OOCL', 'MAERSK', 'CMA CGM', 'ANL', 'HAPAG', 'MSC', 'COSCO', 'ONE', 'HMM', 'ZIM', 'PIL', 'YML', 'TSL'];

// Containers with no slot yet (just gated in, or imported without a known spot) sit in this tray.
export const TRAY = { zone: 'tray', slot: 'tray' };

export function findBoard(id: string) {
  return BOARDS.find((b) => b.id === id);
}
export function findZone(board: string, zone: string) {
  return findBoard(board)?.zones.find((z) => z.id === zone);
}
export function placeLabel(board: string, zone: string | null, slot: string | null): string {
  if (!zone || zone === TRAY.zone) return 'To place';
  const z = findZone(board, zone);
  if (!z) return zone;
  const sl = z.slots.find((x) => x.id === slot);
  if (z.list && z.slots.length === 1) return z.name;
  if (!sl) return z.name;
  return sl.label.startsWith(z.name) ? sl.label : `${z.name} · ${sl.label}`;
}
export function isValidPlace(board: string, zone: string, slot: string) {
  if (zone === TRAY.zone && slot === TRAY.slot) return !!findBoard(board);
  const z = findZone(board, zone);
  return !!z && z.slots.some((x) => x.id === slot);
}
