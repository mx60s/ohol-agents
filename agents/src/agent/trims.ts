// OBS_TRIMS=1 (off by default): observe.ts selects the concise pilot facts, labels and history.
// These final wording changes affect only what the agent reads. Recorded history stays intact.
//
// - say "X" -> said "X"            -> say "X" -> said        (the echo is the same words in capitals; a cut-off or
//                                                              changed line keeps its full result)
// - -> kept; you forgot the oldest: "<note>"  -> -> kept; your oldest note was dropped
// - -> you let go of "<note>"      -> -> done
// - nothing happened (your arms are full: you're carrying baby #N NAME; put the baby down first)
//                                  -> nothing happened: your arms are full (baby #N)
//                                  (PERSON_NAMES: the baby as named, "(baby LIRA)", "(the baby boy with the red rose)")
// - you're full (food N/N), so you can't eat; to pick food to carry, empty your hands and forage or use bare hands
//                                  -> you're full (food N/N): not eaten
// - " (you don't know their name yet)" -> " (name unknown)"
// - JUST HAPPENED "- X spoke nearby" lines (the words and speakers are in HEARD) -> "- N people spoke nearby (see HEARD)"
// - the explanation line at the top of YOUR LAST ACTIONS moves to the system prompt (prompt.ts historyNoteLine)

export function trimLine(line: string): string {
  let m = /^(- [^:]+: say "([^"]*)"( \[[^\]]*\])?) -> said "([^"]*)"$/.exec(line);
  if (m && m[2].toUpperCase() === m[4]) return `${m[1]} -> said`;
  m = /^(.*) -> kept; you forgot the oldest: ".*"$/.exec(line);
  if (m) return `${m[1]} -> kept; your oldest note was dropped`;
  m = /^(.* -> )you let go of ".*"$/.exec(line);
  if (m) return `${m[1]}done`;
  m = /^(.*)nothing happened \(your arms are full: you're carrying baby (#\d+)[^)]*\)(.*)$/.exec(line);
  if (m) return `${m[1]}nothing happened: your arms are full (baby ${m[2]})${m[3]}`;
  // PERSON_NAMES: the baby as named there ("baby LIRA", "the baby boy with the red rose")
  m = /^(.*)nothing happened \(your arms are full: you're carrying ([^;#()]+); put the baby down first\)(.*)$/.exec(line);
  if (m) return `${m[1]}nothing happened: your arms are full (${m[2]})${m[3]}`;
  m = /^(.* -> )you're full \(food (\d+\/\d+)\), so you can't eat; to pick food to carry, empty your hands and forage or use bare hands$/.exec(line);
  if (m) return `${m[1]}you're full (food ${m[2]}): not eaten`;
  return line;
}

/** the whole observation, trimmed (see the header) */
export function trimObservation(text: string): string {
  const out: string[] = [];
  let section = "";
  let heard = "HEARD";
  let spoke = 0;
  const flushSpoke = () => {
    if (spoke) out.push(`- ${spoke} ${spoke === 1 ? "person" : "people"} spoke nearby (see ${heard})`);
    spoke = 0;
  };
  for (const raw of text.split("\n")) {
    const h = /^== (.+?) ==$/.exec(raw);
    if (h) {
      if (section === "JUST HAPPENED") flushSpoke();
      section = h[1];
      if (section === "HEARD RECENTLY") heard = section;
      out.push(raw);
      continue;
    }
    if (section.startsWith("YOUR LAST ACTIONS") && /^\(You see your last /.test(raw)) continue;
    const line = trimLine(raw).replaceAll(" (you don't know their name yet)", " (name unknown)");
    if (section === "JUST HAPPENED" && /^- .* spoke nearby$/.test(line)) {
      spoke++;
      continue;
    }
    if (section === "JUST HAPPENED" && !line.trim()) flushSpoke();
    out.push(line);
  }
  if (section === "JUST HAPPENED") flushSpoke();
  return out.join("\n");
}
