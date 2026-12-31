import type { RunEvent } from "../api-types.ts";
import { cueLabel, cueOfSay } from "../shared/format.ts";
import type { SpeechBubble } from "./logic.ts";

// Deliberate gestures are confirmed actions. HOME and HOMESICK come from
// the server's +WORD+ cues. Neither is dialogue or a model's action note.
const glyphs = new Map(Object.entries({
  happy:"🙂", mad:"😠", angry:"😡", sad:"😢", devious:"😏", joy:"😄", blush:"😊",
  hubba:"😍", ill:"🤢", yoohoo:"🙋", hmph:"😤", love:"♥", oreally:"🤨", shock:"😮",
  point:"☞", wait:"✋", wave:"👋", here:"📍", upyours:"🖕",
}));
export function gesture(e: RunEvent): string | null {
  if (e.kind === "say") return cueOfSay(e.text);
  const key = (e.data as { emote?: unknown } | undefined)?.emote;
  return e.kind === "action" && typeof key === "string" && glyphs.has(key) && e.text === "emote " + key
    ? key.toUpperCase() : null;
}

export function gestureLabel(cue: string): string {
  const label = cue === "OREALLY" ? "oh really?" : cue === "UPYOURS" ? "up yours" : cueLabel(cue);
  const glyph = glyphs.get(cue.toLowerCase());
  return glyph ? glyph + " " + label : label;
}

// Keep one compact marker per speaker, independent of how much space the
// transcript needs. A gesture on the same turn gets its own badge.
export function speakerMarks(events: readonly RunEvent[], now: number): SpeechBubble[] {
  const marks: SpeechBubble[] = [];
  const seen = new Set<string>();
  for (let i=events.length-1; i>=0; i--) {
    const e=events[i];
    if (e.playerId == null || e.t > now || now-e.t > 10500) continue;
    const emote=gesture(e);
    if (emote ? now-e.t > 8000 : e.kind !== "say" || !e.text.trim()) continue;
    const k=e.playerId+(emote ? "-gesture" : "-voice");
    if (seen.has(k)) continue;
    seen.add(k);
    marks.push({key:String(e.seq),playerId:e.playerId,text:"",...(emote ? {emote} : {})});
  }
  return marks;
}
