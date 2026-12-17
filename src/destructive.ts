import { blank, strip } from "./readonly";
import { splitStatements } from "./util";

/** Plain-language reasons why running this SQL deserves a second look. Empty when it looks routine. */
export function destructiveReasons(sql: string): string[] {
  const reasons = new Set<string>();
  for (const { start, end } of splitStatements(sql)) {
    const stmt = blank(strip(sql.slice(start, end))).replace(/;+\s*$/, "");
    const head = /^(\w+)/.exec(stmt)?.[1]?.toLowerCase();
    if (head === "drop") reasons.add("DROP removes objects and their data");
    else if (head === "truncate") reasons.add("TRUNCATE removes every row");
    else if (head === "alter" && /\bdrop\b/i.test(stmt)) reasons.add("ALTER ... DROP removes columns or constraints");
    else if (head === "delete" && !/\bwhere\b/i.test(stmt)) reasons.add("DELETE without WHERE removes every row");
    else if (head === "update" && !/\bwhere\b/i.test(stmt)) reasons.add("UPDATE without WHERE changes every row");
  }
  return [...reasons];
}
