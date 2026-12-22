import { useEffect, useState } from "react";

// One pane at a time below this width: a phone, or a foldable's folded cover screen. Keep
// in step with the `max-width` of the `.app--compact` rules in app.css.
export const COMPACT_LAYOUT_QUERY = "(max-width: 700px)";

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [query]);
  return matches;
}
