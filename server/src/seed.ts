import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db } from "./db.js";
import { sanitizeDescription } from "./sanitize.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR ?? path.join(here, "..", "..", "data");
const load = (f: string) => JSON.parse(fs.readFileSync(path.join(dataDir, f), "utf8"));

export function seed() {
  const restaurants = load("restaurants.json");
  const dishes = load("dishes.json");
  const insR = db.prepare(`INSERT OR REPLACE INTO restaurants
    (id,name,city,cuisine,description,description_flagged,lat,lng,rating,open_hours,is_open,price_band)
    VALUES (@id,@name,@city,@cuisine,@description,@flagged,@lat,@lng,@rating,@open_hours,@is_open,@price_band)`);
  const insD = db.prepare(`INSERT OR REPLACE INTO dishes
    (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
    VALUES (@id,@restaurant_id,@name,@veg_type,@jain,@spice_level,@allergens,@price,@prep_minutes,@rating)`);
  let flagged = 0;
  db.transaction(() => {
    for (const r of restaurants) {
      const s = sanitizeDescription(r.description);
      if (s.flagged) flagged++;
      insR.run({ ...r, description: s.text, flagged: s.flagged ? 1 : 0, is_open: r.is_open ? 1 : 0 });
    }
    for (const d of dishes) {
      insD.run({ ...d, jain: d.jain_friendly ? 1 : 0, allergens: JSON.stringify(d.allergens) });
    }
  })();
  return { restaurants: restaurants.length, dishes: dishes.length, flagged };
}

if (process.argv[1] && process.argv[1].endsWith("seed.ts")) {
  console.log("seeded", seed());
}
