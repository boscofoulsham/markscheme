import { events, users } from "./data.js";

export function dailyActive(day) {
  const ids = events.filter((e) => e.at.slice(0, 10) === day).map((e) => e.user);
  return new Set(ids.filter((id) => !users[id]?.includes("ourapp.example"))).size;
}
