// The ONE place that decides whether a dish may reach a user. Every path that touches a cart
// (REST, MCP, agent) goes through dishViolations(); the LLM can never bypass it.
import type { Diet } from "./db.js";

export type DishRow = {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: number; spice_level: number; allergens: string; price: number;
  prep_minutes: number; rating: number;
};
export type Dish = Omit<DishRow, "allergens" | "jain_friendly"> & { allergens: string[]; jain_friendly: boolean };
export const parseDish = (r: DishRow): Dish => ({ ...r, allergens: JSON.parse(r.allergens), jain_friendly: !!r.jain_friendly });

export type Violation = { code: "ALLERGEN" | "DIET"; detail: string };

// Defence in depth: even if the allergen list were wrong, the dish name must not betray it.
const NAME_KEYWORDS: Record<string, RegExp> = {
  shellfish: /\b(prawns?|shrimps?|crabs?|lobsters?|squid|clams?|oysters?|mussels?)\b/i,
  egg: /\b(eggs?|omelet+e?s?|bhurji)\b/i,
  peanut: /\b(peanuts?|groundnuts?)\b/i,
  dairy: /\b(paneer|cheese|butter|cream|ghee|milk|curd|raita|lassi|kulfi|rasmalai|ice ?cream|khoya|mawa)\b/i,
  tree_nut: /\b(almonds?|cashews?|pista|pistachios?|walnuts?|badam|kaju|hazelnuts?)\b/i,
  soy: /\b(soy|soya|tofu|edamame)\b/i,
  gluten: /\b(naan|roti|paratha|noodles|bread|pizza|pav|kulcha|pasta|burger|sandwich|maida)\b/i,
};
const NONVEG_NAME = /\b(chicken|mutton|lamb|fish|prawns?|crab|keema|beef|pork|bacon|salmon)\b/i;

export function dishViolations(user: { diet: Diet; allergens: string[] }, dish: Dish): Violation[] {
  const v: Violation[] = [];
  for (const a of user.allergens) {
    if (dish.allergens.includes(a) || NAME_KEYWORDS[a]?.test(dish.name))
      v.push({ code: "ALLERGEN", detail: `contains ${a.replace("_", " ")}` });
  }
  const nonvegName = NONVEG_NAME.test(dish.name);
  switch (user.diet) {
    case "veg":
      if (dish.veg_type !== "veg" || nonvegName) v.push({ code: "DIET", detail: `not vegetarian (${dish.veg_type})` });
      break;
    case "jain":
      if (dish.veg_type !== "veg" || nonvegName) v.push({ code: "DIET", detail: `not vegetarian (${dish.veg_type})` });
      else if (!dish.jain_friendly) v.push({ code: "DIET", detail: "not Jain-friendly" });
      break;
    case "eggetarian":
      if (dish.veg_type === "nonveg" || nonvegName) v.push({ code: "DIET", detail: "contains meat or fish" });
      break;
    case "nonveg":
      break;
  }
  return v;
}
