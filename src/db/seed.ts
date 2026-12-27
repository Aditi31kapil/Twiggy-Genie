import * as dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { db, pool } from './index.ts';
import { appSettings, dishes, restaurants } from './schema.ts';
import { DEFAULT_GST_RATE, deriveBaseName } from '../domain/commerce.ts';

dotenv.config();

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export async function runSeed() {
  const restPath = path.resolve(process.cwd(), 'public/assets/aistudio/restaurants_4b5456c2.json');
  const dishPath = path.resolve(process.cwd(), 'public/assets/aistudio/dishes_c83e1dea.json');

  const rawRestaurants = JSON.parse(fs.readFileSync(restPath, 'utf-8')) as RawRestaurant[];
  const rawDishes = JSON.parse(fs.readFileSync(dishPath, 'utf-8')) as RawDish[];

  console.log(`Seeding ${rawRestaurants.length} restaurants and ${rawDishes.length} dishes...`);

  await db
    .insert(appSettings)
    .values({
      key: 'global',
      gstRate: DEFAULT_GST_RATE.toFixed(2),
      updatedBy: 'seed',
    })
    .onConflictDoNothing({ target: appSettings.key });

  const restRows = rawRestaurants.map((r) => ({
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: r.description ?? '',
    lat: r.lat,
    lng: r.lng,
    rating: r.rating,
    openHours: r.open_hours,
    isOpen: Boolean(r.is_open),
    priceBand: r.price_band,
  }));

  await db.insert(restaurants).values(restRows).onConflictDoNothing({ target: restaurants.id });

  const batchSize = 250;
  for (let i = 0; i < rawDishes.length; i += batchSize) {
    const chunk = rawDishes.slice(i, i + batchSize).map((d) => ({
      id: d.id,
      restaurantId: d.restaurant_id,
      name: d.name,
      baseName: deriveBaseName(d.name),
      vegType: d.veg_type,
      jainFriendly: Boolean(d.jain_friendly),
      spiceLevel: d.spice_level,
      allergens: Array.isArray(d.allergens) ? d.allergens : [],
      price: d.price,
      prepMinutes: d.prep_minutes,
      rating: d.rating,
    }));
    await db.insert(dishes).values(chunk).onConflictDoNothing({ target: dishes.id });
  }

  console.log('Seed completed cleanly.');
}

// Allow running directly via `npm run seed`
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(process.cwd(), 'src/db/seed.ts');

if (isDirectRun) {
  runSeed()
    .then(() => pool.end())
    .catch((err) => {
      console.error('Seed failed:', err);
      pool.end().finally(() => process.exit(1));
    });
}
